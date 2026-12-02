/**
 * Shipping API v2 (Amazon Shipping) — a stateful mock of the buy-a-label lifecycle and the
 * account / manifest / tracking surfaces around it.
 *
 * The spine is the flow a self-fulfilling (MFN) seller actually walks: getRates returns a set
 * of carrier rates against a stored requestToken; purchaseShipment (or the single-call
 * oneClickShipment / directPurchaseShipment) turns a chosen rateId into a shipment with
 * printable label documents and a tracking id; getTracking then advances that shipment's event
 * history one step per poll (PreTransit → InTransit → OutForDelivery → Delivered), poll-count
 * driven and terminal at Delivered, exactly like the Reports mock advances a report on read.
 *
 * Around that spine: carrier-account linking (getCarrierAccounts / linkCarrierAccount /
 * unlinkCarrierAccount), end-of-day manifesting (getUnmanifestedShipments → generateCollectionForm
 * → getCollectionForm / getCollectionFormHistory, where generating a form marks its shipments
 * manifested exactly once), access-point lookup, NDR feedback, and claims.
 *
 * Response envelopes are the model's and differ per operation on purpose: the shipment/rate/
 * tracking/documents/accessPoints operations wrap their body in { payload: … }; the account,
 * collection-form, unmanifested, and claim operations return their object at the top level.
 * Internal bookkeeping (_trackStep, manifested, collectionFormId) never leaks into a response.
 */

import { json, sendError } from "../lib/http.js";
import { token, trackingId } from "../lib/ids.js";

const BASE = "/shipping/v2";

/** The carriers the mock quotes. Deterministic so a rate set is reproducible per boot. */
const CARRIERS = [
  { carrierId: "AMZN_US", carrierName: "Amazon Shipping", serviceId: "AMZN_US_PREMIUM", serviceName: "Amazon Shipping Premium", days: 2, base: 8.49 },
  { carrierId: "UPS", carrierName: "United Parcel Service", serviceId: "UPS_GROUND", serviceName: "UPS Ground", days: 4, base: 11.75 },
  { carrierId: "USPS", carrierName: "United States Postal Service", serviceId: "USPS_PRIORITY", serviceName: "USPS Priority Mail", days: 3, base: 9.95 },
];

/** The forward-tracking lifecycle a shipment walks, one step per getTracking read. */
const TRACK_SEQUENCE = [
  { eventCode: "ReadyForReceive", status: "PreTransit", hoursAfter: 0 },
  { eventCode: "PickupDone", status: "InTransit", hoursAfter: 3 },
  { eventCode: "Departed", status: "InTransit", hoursAfter: 14 },
  { eventCode: "ArrivedAtCarrierFacility", status: "InTransit", hoursAfter: 30 },
  { eventCode: "OutForDelivery", status: "OutForDelivery", hoursAfter: 48 },
  { eventCode: "Delivered", status: "Delivered", hoursAfter: 54 },
];

const ADDRESS_REQUIRED = ["name", "addressLine1", "stateOrRegion", "city", "countryCode", "postalCode"];
const NDR_ACTIONS = new Set(["RESCHEDULE", "REATTEMPT", "RTO"]);
const CLAIM_REASONS = new Set(["LOST_IN_TRANSIT", "DAMAGED_IN_TRANSIT", "DELIVERED_NOT_RECEIVED", "ITEM_MISSING_SWITCHEROO", "COD_ABUSE"]);
const SETTLEMENT_TYPES = new Set(["REFUND", "CERTIFICATE_OF_FACT"]);
const DOC_FORMATS = new Set(["PDF", "PNG", "ZPL"]);

/** The Address model's required fields — the missing ones, or null when the address is valid. */
function missingAddressFields(addr) {
  if (!addr || typeof addr !== "object") return ADDRESS_REQUIRED;
  const missing = ADDRESS_REQUIRED.filter((k) => !addr[k]);
  return missing.length ? missing : null;
}

/** A single package's synthetic label/document set, in the requested format. */
function packageDocuments(format, types) {
  const docTypes = Array.isArray(types) && types.length ? types : ["LABEL"];
  return docTypes.map((type) => ({
    type,
    format,
    // Not a real label — a recognizable base64 blob the app can persist and "print".
    contents: Buffer.from(`MOCK ${type} ${format} — Amazon Shipping sandbox`, "utf8").toString("base64"),
  }));
}

/** One SupportedDocumentSpecification entry — what a rate says it can print. */
function supportedDocumentSpecifications() {
  return [
    {
      format: "PDF",
      size: { width: 4, length: 6, unit: "INCH" },
      printOptions: [
        {
          supportedDPIs: [203, 300],
          supportedPageLayouts: ["DEFAULT"],
          supportedFileJoiningOptions: [false, true],
          supportedDocumentDetails: [
            { name: "LABEL", isMandatory: true },
            { name: "RECEIPT", isMandatory: false },
          ],
        },
      ],
    },
  ];
}

/** A delivery/pickup promise `days` out from now (handler wall-clock, like the other mocks). */
function promiseFor(days) {
  const now = Date.now();
  const hour = 3600 * 1000;
  const deliveryStart = now + days * 24 * hour;
  return {
    pickupWindow: { start: new Date(now + hour).toISOString(), end: new Date(now + 5 * hour).toISOString() },
    deliveryWindow: { start: new Date(deliveryStart).toISOString(), end: new Date(deliveryStart + 8 * hour).toISOString() },
  };
}

/** Build a rate set for a request and persist its context so purchase can honor the rateId. */
function quoteRates(store, req) {
  const requestToken = token(store.rng, 32);
  const rates = CARRIERS.map((c) => ({
    rateId: token(store.rng, 24),
    carrierId: c.carrierId,
    carrierName: c.carrierName,
    serviceId: c.serviceId,
    serviceName: c.serviceName,
    billedWeight: { unit: "POUND", value: 2 },
    totalCharge: { value: c.base, unit: "USD" },
    promise: promiseFor(c.days),
    supportedDocumentSpecifications: supportedDocumentSpecifications(),
    requiresAdditionalInputs: false,
  }));
  // Store only what purchase needs to reconstruct the chosen shipment — keyed by requestToken.
  store.put("shippingRates", requestToken, {
    requestToken,
    createdAt: new Date().toISOString(),
    shipTo: req.shipTo,
    shipFrom: req.shipFrom,
    packages: req.packages,
    channelDetails: req.channelDetails,
    rates: rates.map((r) => ({
      rateId: r.rateId,
      carrierId: r.carrierId,
      carrierName: r.carrierName,
      serviceId: r.serviceId,
      serviceName: r.serviceName,
      totalCharge: r.totalCharge,
      promise: r.promise,
    })),
  });
  return { requestToken, rates };
}

/**
 * Materialize a shipment from a chosen carrier + package list and persist it. Shared by
 * purchaseShipment, oneClickShipment, and directPurchaseShipment — the three ways to buy.
 */
function createShipment(store, { carrier, packages, format, docTypes, shipTo, shipFrom }) {
  const shipmentId = token(store.rng, 30);
  const pkgs = (packages && packages.length ? packages : [{ packageClientReferenceId: "1" }]).map((p, i) => ({
    packageClientReferenceId: p.packageClientReferenceId || String(i + 1),
    trackingId: trackingId(store.rng),
    documents: packageDocuments(format || "PDF", docTypes),
  }));
  const record = {
    shipmentId,
    carrierId: carrier.carrierId,
    carrierName: carrier.carrierName,
    serviceId: carrier.serviceId,
    serviceName: carrier.serviceName,
    totalCharge: carrier.totalCharge || { value: carrier.base ?? 8.49, unit: "USD" },
    promise: carrier.promise || promiseFor(carrier.days ?? 3),
    status: "PURCHASED",
    manifested: false,
    collectionFormId: null,
    shipTo: shipTo || null,
    shipFrom: shipFrom || null,
    packages: pkgs,
    trackingId: pkgs[0].trackingId,
    purchasedAt: new Date().toISOString(),
    _trackStep: 0,
  };
  store.put("shippingShipments", shipmentId, record);
  return record;
}

/** Project a shipment's packages to the PackageDocumentDetail model shape. */
function packageDocumentDetails(shipment) {
  return shipment.packages.map((p) => ({
    packageClientReferenceId: p.packageClientReferenceId,
    packageDocuments: p.documents,
    trackingId: p.trackingId,
  }));
}

/** Find the CARRIERS entry whose serviceId (or carrierId) matches, else the default. */
function resolveCarrier({ serviceId, carrierId } = {}) {
  return (
    CARRIERS.find((c) => c.serviceId === serviceId) ||
    CARRIERS.find((c) => c.carrierId === carrierId) ||
    CARRIERS[0]
  );
}

export function registerShippingV2(router, { store }) {
  // --- Rates & purchase -------------------------------------------------

  // POST /shipments/rates — getRates. Quotes carriers and mints a requestToken for purchase.
  router.post(`${BASE}/shipments/rates`, ({ res, body }) => {
    const req = body || {};
    if (!req.channelDetails || !req.channelDetails.channelType) {
      return sendError(res, 400, "InvalidInput", "channelDetails.channelType is required.");
    }
    if (!Array.isArray(req.packages) || req.packages.length === 0) {
      return sendError(res, 400, "InvalidInput", "At least one package is required.");
    }
    const missing = missingAddressFields(req.shipFrom);
    if (missing) return sendError(res, 400, "InvalidInput", `shipFrom is missing ${missing.join(", ")}.`);

    const { requestToken, rates } = quoteRates(store, req);
    json(res, 200, { payload: { requestToken, rates, ineligibleRates: [] } });
  });

  // POST /shipments — purchaseShipment. Turns a (requestToken, rateId) into a shipment.
  router.post(`${BASE}/shipments`, ({ res, body }) => {
    const req = body || {};
    if (!req.requestToken || !req.rateId || !req.requestedDocumentSpecification) {
      return sendError(res, 400, "InvalidInput", "requestToken, rateId, and requestedDocumentSpecification are required.");
    }
    const spec = req.requestedDocumentSpecification;
    if (!DOC_FORMATS.has(spec.format)) {
      return sendError(res, 400, "InvalidInput", `requestedDocumentSpecification.format "${spec.format}" is not one of PDF, PNG, ZPL.`);
    }
    const ctx = store.get("shippingRates", req.requestToken);
    if (!ctx) return sendError(res, 400, "InvalidInput", "requestToken is not valid or has expired. Call getRates again.");
    const rate = ctx.rates.find((r) => r.rateId === req.rateId);
    if (!rate) return sendError(res, 400, "InvalidInput", `rateId "${req.rateId}" is not a rate from this requestToken.`);

    const shipment = createShipment(store, {
      carrier: rate,
      packages: ctx.packages,
      format: spec.format,
      docTypes: spec.requestedDocumentTypes,
      shipTo: ctx.shipTo,
      shipFrom: ctx.shipFrom,
    });
    json(res, 200, {
      payload: {
        shipmentId: shipment.shipmentId,
        packageDocumentDetails: packageDocumentDetails(shipment),
        promise: shipment.promise,
      },
    });
  });

  // POST /oneClickShipment — oneClickShipment. Rates + purchase in a single call.
  router.post(`${BASE}/oneClickShipment`, ({ res, body }) => {
    const req = body || {};
    if (!req.channelDetails || !Array.isArray(req.packages) || !req.shipFrom || !req.labelSpecifications || !req.serviceSelection) {
      return sendError(res, 400, "InvalidInput", "channelDetails, packages, shipFrom, labelSpecifications, and serviceSelection are required.");
    }
    const missing = missingAddressFields(req.shipFrom);
    if (missing) return sendError(res, 400, "InvalidInput", `shipFrom is missing ${missing.join(", ")}.`);
    const chosenServiceId = (req.serviceSelection.serviceId || [])[0];
    const base = resolveCarrier({ serviceId: chosenServiceId });
    const carrier = { ...base, totalCharge: { value: base.base, unit: "USD" }, promise: promiseFor(base.days) };

    const shipment = createShipment(store, {
      carrier,
      packages: req.packages,
      format: req.labelSpecifications.format,
      docTypes: req.labelSpecifications.requestedDocumentTypes,
      shipTo: req.shipTo,
      shipFrom: req.shipFrom,
    });
    json(res, 200, {
      payload: {
        shipmentId: shipment.shipmentId,
        packageDocumentDetails: packageDocumentDetails(shipment),
        promise: shipment.promise,
        carrier: { id: carrier.carrierId, name: carrier.carrierName },
        service: { id: carrier.serviceId, name: carrier.serviceName },
        totalCharge: carrier.totalCharge,
      },
    });
  });

  // POST /shipments/directPurchase — directPurchaseShipment. Buys with a linked account's default.
  router.post(`${BASE}/shipments/directPurchase`, ({ res, body }) => {
    const req = body || {};
    if (!req.channelDetails || !req.channelDetails.channelType) {
      return sendError(res, 400, "InvalidInput", "channelDetails.channelType is required.");
    }
    const carrier = resolveCarrier({ carrierId: (req.carrierAccountDetails || [])[0]?.carrierId });
    const shipment = createShipment(store, {
      carrier: { ...carrier, totalCharge: { value: carrier.base, unit: "USD" }, promise: promiseFor(carrier.days) },
      packages: req.packages,
      format: (req.labelSpecification && req.labelSpecification.format) || "PDF",
      docTypes: req.labelSpecification && req.labelSpecification.requestedDocumentTypes,
      shipTo: req.shipTo,
      shipFrom: req.shipFrom,
    });
    json(res, 200, {
      payload: {
        shipmentId: shipment.shipmentId,
        packageDocumentDetailList: packageDocumentDetails(shipment),
      },
    });
  });

  // GET /shipments/additionalInputs/schema — getAdditionalInputs. A JSON schema for extra fields.
  router.get(`${BASE}/shipments/additionalInputs/schema`, ({ res, query }) => {
    if (!query.requestToken || !query.rateId) {
      return sendError(res, 400, "InvalidInput", "requestToken and rateId are required.");
    }
    // These rates never require additional inputs (requiresAdditionalInputs: false), so the
    // schema is an empty object — faithful to a rate that asks for nothing more.
    json(res, 200, { payload: { type: "object", properties: {}, required: [] } });
  });

  // --- Documents, tracking, cancel --------------------------------------

  // GET /shipments/{shipmentId}/documents — getShipmentDocuments for one package.
  router.get(`${BASE}/shipments/{shipmentId}/documents`, ({ res, params, query }) => {
    if (!query.packageClientReferenceId) {
      return sendError(res, 400, "InvalidInput", "packageClientReferenceId is a required request parameter.");
    }
    const shipment = store.get("shippingShipments", params.shipmentId);
    if (!shipment) return sendError(res, 404, "NotFound", `No shipment with id ${params.shipmentId}.`);
    const pkg = shipment.packages.find((p) => p.packageClientReferenceId === query.packageClientReferenceId);
    if (!pkg) return sendError(res, 404, "NotFound", `Shipment ${params.shipmentId} has no package ${query.packageClientReferenceId}.`);
    json(res, 200, {
      payload: {
        shipmentId: shipment.shipmentId,
        packageDocumentDetail: {
          packageClientReferenceId: pkg.packageClientReferenceId,
          packageDocuments: pkg.documents,
          trackingId: pkg.trackingId,
        },
      },
    });
  });

  // GET /tracking — getTracking. Advances the shipment's event history one step per read.
  router.get(`${BASE}/tracking`, ({ res, query }) => {
    if (!query.trackingId || !query.carrierId) {
      return sendError(res, 400, "InvalidInput", "trackingId and carrierId are required request parameters.");
    }
    const shipment = store
      .values("shippingShipments")
      .find((s) => s.trackingId === query.trackingId || s.packages.some((p) => p.trackingId === query.trackingId));
    if (!shipment) return sendError(res, 404, "NotFound", `No shipment for trackingId ${query.trackingId}.`);

    const step = shipment._trackStep || 0;
    const base = Date.parse(shipment.purchasedAt) || Date.now();
    const location = {
      city: shipment.shipTo?.city || "Seattle",
      stateOrRegion: shipment.shipTo?.stateOrRegion || "WA",
      countryCode: shipment.shipTo?.countryCode || "US",
      postalCode: shipment.shipTo?.postalCode || "98109",
    };
    const eventHistory = TRACK_SEQUENCE.slice(0, step + 1).map((e) => ({
      eventCode: e.eventCode,
      location,
      eventTime: new Date(base + e.hoursAfter * 3600 * 1000).toISOString(),
      shipmentType: "FORWARD",
    }));
    const current = TRACK_SEQUENCE[step];

    // Advance for the next poll, terminal at Delivered — poll-count driven, no wall-clock.
    if (step < TRACK_SEQUENCE.length - 1) {
      shipment._trackStep = step + 1;
      store.put("shippingShipments", shipment.shipmentId, shipment);
    }

    json(res, 200, {
      payload: {
        trackingId: query.trackingId,
        alternateLegTrackingId: shipment.alternateLegTrackingId || "",
        eventHistory,
        promisedDeliveryDate: shipment.promise?.deliveryWindow?.end || new Date(base + 3 * 24 * 3600 * 1000).toISOString(),
        summary: { status: current.status, trackingDetailCodes: { forward: [], returns: [] } },
      },
    });
  });

  // PUT /shipments/{shipmentId}/cancel — cancelShipment.
  router.put(`${BASE}/shipments/{shipmentId}/cancel`, ({ res, params }) => {
    const shipment = store.get("shippingShipments", params.shipmentId);
    if (!shipment) return sendError(res, 404, "NotFound", `No shipment with id ${params.shipmentId}.`);
    if (shipment.manifested) {
      return sendError(res, 400, "InvalidInput", `Shipment ${params.shipmentId} is already on a collection form and cannot be cancelled.`);
    }
    shipment.status = "CANCELLED";
    store.put("shippingShipments", shipment.shipmentId, shipment);
    json(res, 200, { payload: {} });
  });

  // --- Carrier accounts -------------------------------------------------

  // GET /carrierAccountFormInputs — getCarrierAccountFormInputs. Which carriers can be linked.
  router.get(`${BASE}/carrierAccountFormInputs`, ({ res }) => {
    json(res, 200, {
      linkableCarriersList: [
        { carrierId: "UPS", linkableAccountTypes: [{ accountType: "SHIPPER_ACCOUNT" }] },
        { carrierId: "USPS", linkableAccountTypes: [{ accountType: "SHIPPER_ACCOUNT" }] },
      ],
    });
  });

  // PUT /carrierAccounts — getCarrierAccounts. The seller's linked (active) accounts.
  router.put(`${BASE}/carrierAccounts`, ({ res }) => {
    json(res, 200, {
      activeAccounts: store.values("carrierAccounts").map((a) => ({ accountId: a.accountId, carrierId: a.carrierId })),
    });
  });

  // PUT|POST /carrierAccounts/{carrierId} — linkCarrierAccount.
  const linkCarrierAccount = ({ res, params, body }) => {
    const req = body || {};
    if (!req.carrierAccountType || !Array.isArray(req.carrierAccountAttributes)) {
      return sendError(res, 400, "InvalidInput", "carrierAccountType and carrierAccountAttributes are required.");
    }
    // One linked account per carrier; re-linking replaces it (Amazon keys the account by carrier).
    const existing = store.values("carrierAccounts").find((a) => a.carrierId === params.carrierId);
    const accountId = existing ? existing.accountId : token(store.rng, 20);
    store.put("carrierAccounts", accountId, {
      accountId,
      carrierId: params.carrierId,
      carrierAccountType: req.carrierAccountType,
      registrationStatus: "ACTIVE",
    });
    json(res, 200, { registrationStatus: "ACTIVE", accountId });
  };
  router.put(`${BASE}/carrierAccounts/{carrierId}`, linkCarrierAccount);
  router.post(`${BASE}/carrierAccounts/{carrierId}`, linkCarrierAccount);

  // PUT /carrierAccounts/{carrierId}/unlink — unlinkCarrierAccount.
  router.put(`${BASE}/carrierAccounts/{carrierId}/unlink`, ({ res, params, body }) => {
    const wantAccountId = body && body.accountId;
    const matches = store
      .values("carrierAccounts")
      .filter((a) => a.carrierId === params.carrierId && (!wantAccountId || a.accountId === wantAccountId));
    for (const a of matches) store.remove("carrierAccounts", a.accountId);
    json(res, 200, { isUnlinked: matches.length > 0 });
  });

  // --- Manifesting (collection forms) -----------------------------------

  // POST /collectionForms — generateCollectionForm. Manifests a carrier's open shipments.
  router.post(`${BASE}/collectionForms`, ({ res, body }) => {
    const req = body || {};
    if (!req.carrierId) return sendError(res, 400, "InvalidInput", "carrierId is required.");
    const carrier = CARRIERS.find((c) => c.carrierId === req.carrierId) || { carrierId: req.carrierId, carrierName: req.carrierId };
    const open = store
      .values("shippingShipments")
      .filter((s) => s.carrierId === req.carrierId && s.status === "PURCHASED" && !s.manifested);

    const collectionFormId = token(store.rng, 24);
    store.put("collectionForms", collectionFormId, {
      collectionFormId,
      carrierId: carrier.carrierId,
      carrierName: carrier.carrierName,
      creationDate: new Date().toISOString(),
      generationStatus: "Completed",
      shipFromAddress: req.shipFromAddress || open[0]?.shipFrom || null,
      shipmentIds: open.map((s) => s.shipmentId),
    });
    // Manifesting marks each shipment exactly once — they drop off getUnmanifestedShipments.
    for (const s of open) {
      s.manifested = true;
      s.collectionFormId = collectionFormId;
      store.put("shippingShipments", s.shipmentId, s);
    }
    json(res, 200, {
      collectionsFormDocument: {
        documentFormat: "PDF",
        base64EncodedContent: Buffer.from(`MOCK COLLECTION FORM ${collectionFormId} — ${open.length} shipment(s)`, "utf8").toString("base64"),
      },
    });
  });

  // GET /collectionForms/{collectionFormId} — getCollectionForm.
  router.get(`${BASE}/collectionForms/{collectionFormId}`, ({ res, params }) => {
    const form = store.get("collectionForms", params.collectionFormId);
    if (!form) return sendError(res, 404, "NotFound", `No collection form with id ${params.collectionFormId}.`);
    json(res, 200, {
      collectionsFormDocument: {
        documentFormat: "PDF",
        base64EncodedContent: Buffer.from(`MOCK COLLECTION FORM ${form.collectionFormId} — ${(form.shipmentIds || []).length} shipment(s)`, "utf8").toString("base64"),
      },
    });
  });

  // PUT /collectionForms/history — getCollectionFormHistory.
  router.put(`${BASE}/collectionForms/history`, ({ res, body }) => {
    const req = body || {};
    const wantCarrier = req.carrierId;
    const records = store
      .values("collectionForms")
      .filter((f) => !wantCarrier || f.carrierId === wantCarrier)
      .sort((a, b) => String(b.creationDate).localeCompare(String(a.creationDate)))
      .map((f) => ({
        collectionFormId: f.collectionFormId,
        carrierName: f.carrierName,
        creationDate: f.creationDate,
        generationStatus: f.generationStatus,
        ...(f.shipFromAddress ? { shipFromAddress: f.shipFromAddress } : {}),
      }));
    json(res, 200, { collectionFormsHistoryRecordList: records, lastRefreshedDate: new Date().toISOString() });
  });

  // PUT /unmanifestedShipments — getUnmanifestedShipments. Open shipments grouped by carrier.
  router.put(`${BASE}/unmanifestedShipments`, ({ res }) => {
    const open = store.values("shippingShipments").filter((s) => s.status === "PURCHASED" && !s.manifested);
    const byCarrier = new Map();
    for (const s of open) {
      if (!byCarrier.has(s.carrierId)) {
        byCarrier.set(s.carrierId, { carrierId: s.carrierId, carrierName: s.carrierName, unmanifestedShipmentLocationList: [] });
      }
      byCarrier.get(s.carrierId).unmanifestedShipmentLocationList.push({
        ...(s.shipFrom ? { address: s.shipFrom } : {}),
        lastManifestDate: new Date().toISOString(),
      });
    }
    json(res, 200, { unmanifestedCarrierInformationList: [...byCarrier.values()] });
  });

  // --- Access points, NDR feedback, claims ------------------------------

  // GET /accessPoints — getAccessPoints. Pickup/dropoff points for a postal code.
  router.get(`${BASE}/accessPoints`, ({ res, query }) => {
    if (!query.accessPointTypes || !query.countryCode || !query.postalCode) {
      return sendError(res, 400, "InvalidInput", "accessPointTypes, countryCode, and postalCode are required.");
    }
    const types = Array.isArray(query.accessPointTypes) ? query.accessPointTypes : String(query.accessPointTypes).split(",");
    const accessPointsMap = {};
    for (const type of types.map((t) => t.trim()).filter(Boolean)) {
      accessPointsMap[type] = [
        {
          accessPointId: token(store.rng, 12).toUpperCase(),
          name: `${type} — ${query.postalCode}`,
          timezone: "America/Los_Angeles",
          type,
          address: {
            name: "Amazon Hub",
            addressLine1: "410 Terry Ave N",
            city: "Seattle",
            stateOrRegion: "WA",
            postalCode: String(query.postalCode),
            countryCode: String(query.countryCode),
          },
        },
      ];
    }
    json(res, 200, { payload: { accessPointsMap } });
  });

  // POST /ndrFeedback — submitNdrFeedback. 204, no body.
  router.post(`${BASE}/ndrFeedback`, ({ res, body }) => {
    const req = body || {};
    if (!req.trackingId || !req.ndrAction) {
      return sendError(res, 400, "InvalidInput", "trackingId and ndrAction are required.");
    }
    if (!NDR_ACTIONS.has(req.ndrAction)) {
      return sendError(res, 400, "InvalidInput", `ndrAction "${req.ndrAction}" is not one of RESCHEDULE, REATTEMPT, RTO.`);
    }
    res.writeHead(204).end();
  });

  // POST /claims — createClaim. 201 with the new claimId.
  router.post(`${BASE}/claims`, ({ res, body }) => {
    const req = body || {};
    if (!req.trackingId || !req.claimReason || !req.settlementType) {
      return sendError(res, 400, "InvalidInput", "trackingId, claimReason, and settlementType are required.");
    }
    if (!CLAIM_REASONS.has(req.claimReason)) {
      return sendError(res, 400, "InvalidInput", `claimReason "${req.claimReason}" is not a valid ClaimReason.`);
    }
    if (!SETTLEMENT_TYPES.has(req.settlementType)) {
      return sendError(res, 400, "InvalidInput", `settlementType "${req.settlementType}" is not REFUND or CERTIFICATE_OF_FACT.`);
    }
    const claimId = token(store.rng, 20);
    store.put("claims", claimId, {
      claimId,
      trackingId: req.trackingId,
      claimReason: req.claimReason,
      settlementType: req.settlementType,
      createdAt: new Date().toISOString(),
    });
    json(res, 201, { claimId });
  });
}

export { BASE as SHIPPING_V2_BASE };

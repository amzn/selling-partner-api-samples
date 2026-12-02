/**
 * Shipping API v2 endpoint behavior: the getRates → purchaseShipment lifecycle and the
 * document / tracking / cancel / carrier-account / manifest / access-point / claim surfaces
 * around it. Responses are validated against the shippingV2 models where a named definition
 * exists, and the stateful transitions (tracking advance, manifesting) are exercised end to end.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { startMock } from "./mock-helpers.js";
import { def, defs, responseSchema } from "../sandbox/lib/models.js";
import { validate } from "../sandbox/lib/schema.js";

const BASE = "/shipping/v2";
let mock;
before(async () => (mock = await startMock()));
after(() => mock.close());

/** A valid GetRatesRequest body. */
function ratesRequest() {
  const address = (name) => ({
    name,
    addressLine1: "500 Logistics Way",
    city: "Reno",
    stateOrRegion: "NV",
    postalCode: "89501",
    countryCode: "US",
  });
  return {
    shipTo: { ...address("Amazon Customer"), city: "Seattle", stateOrRegion: "WA", postalCode: "98109" },
    shipFrom: address("Acme Fulfillment"),
    packages: [
      {
        dimensions: { length: 10, width: 6, height: 4, unit: "INCH" },
        weight: { unit: "POUND", value: 2 },
        insuredValue: { value: 25, unit: "USD" },
        packageClientReferenceId: "1",
        items: [{ quantity: 1 }],
      },
    ],
    channelDetails: { channelType: "EXTERNAL" },
  };
}

/** Walk getRates → purchaseShipment and return { rates, purchase, trackingId, shipmentId }. */
async function purchaseAShipment() {
  const rates = await mock.post(`${BASE}/shipments/rates`, ratesRequest());
  const { requestToken, rates: rateList } = rates.json.payload;
  const purchase = await mock.post(`${BASE}/shipments`, {
    requestToken,
    rateId: rateList[0].rateId,
    requestedDocumentSpecification: {
      format: "PDF",
      size: { width: 4, length: 6, unit: "INCH" },
      needFileJoining: false,
      requestedDocumentTypes: ["LABEL"],
    },
  });
  const detail = purchase.json.payload.packageDocumentDetails[0];
  return { rates, purchase, trackingId: detail.trackingId, shipmentId: purchase.json.payload.shipmentId };
}

test("getRates returns a requestToken and model-valid rates", async () => {
  const res = await mock.post(`${BASE}/shipments/rates`, ratesRequest());
  assert.equal(res.status, 200);
  assert.ok(res.json.payload.requestToken, "a requestToken is minted");
  assert.ok(res.json.payload.rates.length >= 1);
  for (const rate of res.json.payload.rates) {
    assert.deepEqual(validate(rate, def("shipping", "Rate"), defs("shipping")), []);
  }
});

test("getRates requires shipFrom and at least one package", async () => {
  const noFrom = await mock.post(`${BASE}/shipments/rates`, { ...ratesRequest(), shipFrom: undefined });
  assert.equal(noFrom.status, 400);
  assert.equal(noFrom.json.errors[0].code, "InvalidInput");

  const noPkg = await mock.post(`${BASE}/shipments/rates`, { ...ratesRequest(), packages: [] });
  assert.equal(noPkg.status, 400);
});

test("purchaseShipment turns a rateId into a shipment with model-valid documents", async () => {
  const { purchase, shipmentId } = await purchaseAShipment();
  assert.equal(purchase.status, 200);
  assert.ok(shipmentId, "a shipmentId is returned");
  assert.ok(purchase.json.payload.packageDocumentDetails.length >= 1);
  for (const detail of purchase.json.payload.packageDocumentDetails) {
    assert.deepEqual(validate(detail, def("shipping", "PackageDocumentDetail"), defs("shipping")), []);
    assert.equal(detail.packageDocuments[0].format, "PDF");
    assert.ok(detail.packageDocuments[0].contents, "the label carries base64 contents");
  }
});

test("purchaseShipment rejects an invalid requestToken or rateId", async () => {
  const badToken = await mock.post(`${BASE}/shipments`, {
    requestToken: "not-a-real-token",
    rateId: "x",
    requestedDocumentSpecification: { format: "PDF", size: { width: 4, length: 6, unit: "INCH" }, needFileJoining: false, requestedDocumentTypes: ["LABEL"] },
  });
  assert.equal(badToken.status, 400);

  const rates = await mock.post(`${BASE}/shipments/rates`, ratesRequest());
  const badRate = await mock.post(`${BASE}/shipments`, {
    requestToken: rates.json.payload.requestToken,
    rateId: "not-a-rate",
    requestedDocumentSpecification: { format: "PDF", size: { width: 4, length: 6, unit: "INCH" }, needFileJoining: false, requestedDocumentTypes: ["LABEL"] },
  });
  assert.equal(badRate.status, 400);
});

test("getShipmentDocuments returns the label for a package and 404s an unknown shipment", async () => {
  const { shipmentId } = await purchaseAShipment();
  const res = await mock.get(`${BASE}/shipments/${shipmentId}/documents?packageClientReferenceId=1`);
  assert.equal(res.status, 200);
  assert.equal(res.json.payload.packageDocumentDetail.packageClientReferenceId, "1");
  assert.ok(res.json.payload.packageDocumentDetail.packageDocuments.length >= 1);

  const missingParam = await mock.get(`${BASE}/shipments/${shipmentId}/documents`);
  assert.equal(missingParam.status, 400);

  const unknown = await mock.get(`${BASE}/shipments/nope/documents?packageClientReferenceId=1`);
  assert.equal(unknown.status, 404);
});

test("getTracking advances the event history one step per poll to Delivered", async () => {
  const { trackingId } = await purchaseAShipment();
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const res = await mock.get(`${BASE}/tracking?trackingId=${trackingId}&carrierId=AMZN_US`);
    assert.equal(res.status, 200);
    statuses.push(res.json.payload.summary.status);
  }
  assert.equal(statuses[0], "PreTransit", "a freshly purchased shipment starts PreTransit");
  assert.equal(statuses.at(-1), "Delivered", "polling drives it to Delivered");
  assert.ok(statuses.includes("InTransit") && statuses.includes("OutForDelivery"), "it passes through transit");

  const missing = await mock.get(`${BASE}/tracking?trackingId=${trackingId}`);
  assert.equal(missing.status, 400, "carrierId is required");
  const unknown = await mock.get(`${BASE}/tracking?trackingId=TBA000000000000&carrierId=AMZN_US`);
  assert.equal(unknown.status, 404);
});

test("cancelShipment cancels a purchased shipment", async () => {
  const { shipmentId } = await purchaseAShipment();
  const res = await mock.put(`${BASE}/shipments/${shipmentId}/cancel`, {});
  assert.equal(res.status, 200);
  const unknown = await mock.put(`${BASE}/shipments/nope/cancel`, {});
  assert.equal(unknown.status, 404);
});

test("oneClickShipment rates and purchases in a single call", async () => {
  const req = ratesRequest();
  const res = await mock.post(`${BASE}/oneClickShipment`, {
    ...req,
    labelSpecifications: { format: "PDF", size: { width: 4, length: 6, unit: "INCH" }, needFileJoining: false, requestedDocumentTypes: ["LABEL"] },
    serviceSelection: { serviceId: ["UPS_GROUND"] },
  });
  assert.equal(res.status, 200);
  assert.ok(res.json.payload.shipmentId);
  assert.equal(res.json.payload.carrier.id, "UPS", "the selected service picks its carrier");
  assert.ok(res.json.payload.totalCharge.value > 0);
  for (const detail of res.json.payload.packageDocumentDetails) {
    assert.deepEqual(validate(detail, def("shipping", "PackageDocumentDetail"), defs("shipping")), []);
  }
});

test("carrier accounts: seeded account lists, link and unlink round-trip", async () => {
  const initial = await mock.put(`${BASE}/carrierAccounts`, {});
  assert.equal(initial.status, 200);
  const seededCount = initial.json.activeAccounts.length;
  assert.ok(seededCount >= 1, "the seed links one carrier account");
  for (const acct of initial.json.activeAccounts) {
    assert.deepEqual(validate(acct, def("shipping", "ActiveAccount"), defs("shipping")), []);
  }

  const link = await mock.put(`${BASE}/carrierAccounts/USPS`, {
    carrierAccountType: "SHIPPER_ACCOUNT",
    carrierAccountAttributes: [{ attributeName: "accountNumber", value: "12345" }],
  });
  assert.equal(link.status, 200);
  assert.equal(link.json.registrationStatus, "ACTIVE");
  assert.ok(link.json.accountId);

  const afterLink = await mock.put(`${BASE}/carrierAccounts`, {});
  assert.ok(afterLink.json.activeAccounts.some((a) => a.carrierId === "USPS"));

  const unlink = await mock.put(`${BASE}/carrierAccounts/USPS/unlink`, { accountId: link.json.accountId });
  assert.equal(unlink.status, 200);
  assert.equal(unlink.json.isUnlinked, true);
  const afterUnlink = await mock.put(`${BASE}/carrierAccounts`, {});
  assert.ok(!afterUnlink.json.activeAccounts.some((a) => a.carrierId === "USPS"));

  // Linking requires the account type + attributes.
  const bad = await mock.put(`${BASE}/carrierAccounts/USPS`, {});
  assert.equal(bad.status, 400);
});

test("manifesting: generateCollectionForm moves shipments off the unmanifested list", async () => {
  // Purchase an AMZN_US shipment so there is something to manifest for that carrier.
  await purchaseAShipment();
  const before = await mock.put(`${BASE}/unmanifestedShipments`, {});
  const amzn = before.json.unmanifestedCarrierInformationList.find((c) => c.carrierId === "AMZN_US");
  assert.ok(amzn && amzn.unmanifestedShipmentLocationList.length >= 1, "AMZN_US has open shipments");

  const gen = await mock.post(`${BASE}/collectionForms`, { carrierId: "AMZN_US" });
  assert.equal(gen.status, 200);
  assert.ok(gen.json.collectionsFormDocument.base64EncodedContent);

  const history = await mock.put(`${BASE}/collectionForms/history`, { carrierId: "AMZN_US" });
  assert.equal(history.status, 200);
  assert.ok(history.json.collectionFormsHistoryRecordList.length >= 1);
  const formId = history.json.collectionFormsHistoryRecordList[0].collectionFormId;

  const form = await mock.get(`${BASE}/collectionForms/${formId}`);
  assert.equal(form.status, 200);
  assert.ok(form.json.collectionsFormDocument.base64EncodedContent);

  const after = await mock.put(`${BASE}/unmanifestedShipments`, {});
  const amznAfter = after.json.unmanifestedCarrierInformationList.find((c) => c.carrierId === "AMZN_US");
  assert.ok(!amznAfter, "AMZN_US shipments are manifested and no longer listed");

  const unknownForm = await mock.get(`${BASE}/collectionForms/nope`);
  assert.equal(unknownForm.status, 404);
});

test("getAccessPoints returns model-valid access points keyed by type", async () => {
  const res = await mock.get(`${BASE}/accessPoints?accessPointTypes=CAMPUS_LOCKER&countryCode=US&postalCode=98109`);
  assert.equal(res.status, 200);
  const list = res.json.payload.accessPointsMap.CAMPUS_LOCKER;
  assert.ok(Array.isArray(list) && list.length >= 1);
  for (const ap of list) {
    assert.deepEqual(validate(ap, def("shipping", "AccessPoint"), defs("shipping")), []);
  }

  const missing = await mock.get(`${BASE}/accessPoints?accessPointTypes=CAMPUS_LOCKER&countryCode=US`);
  assert.equal(missing.status, 400);
});

test("submitNdrFeedback validates the action and returns 204", async () => {
  const ok = await mock.post(`${BASE}/ndrFeedback`, { trackingId: "TBA1", ndrAction: "REATTEMPT" });
  assert.equal(ok.status, 204);
  const bad = await mock.post(`${BASE}/ndrFeedback`, { trackingId: "TBA1", ndrAction: "NONSENSE" });
  assert.equal(bad.status, 400);
});

test("createClaim validates reason/settlement and returns a claimId", async () => {
  const ok = await mock.post(`${BASE}/claims`, {
    trackingId: "TBA1",
    claimReason: "LOST_IN_TRANSIT",
    settlementType: "REFUND",
  });
  assert.equal(ok.status, 201);
  assert.ok(ok.json.claimId);

  const bad = await mock.post(`${BASE}/claims`, { trackingId: "TBA1", claimReason: "MADE_UP", settlementType: "REFUND" });
  assert.equal(bad.status, 400);
});

test("getAdditionalInputs returns an (empty) schema for a rate", async () => {
  const rates = await mock.post(`${BASE}/shipments/rates`, ratesRequest());
  const res = await mock.get(
    `${BASE}/shipments/additionalInputs/schema?requestToken=${rates.json.payload.requestToken}&rateId=${rates.json.payload.rates[0].rateId}`
  );
  assert.equal(res.status, 200);
  assert.equal(typeof res.json.payload, "object");
});

// Every response-returning operation's *full envelope* must validate against the operationId's
// declared response schema in the shippingV2 model — not just the nested types checked above.
// This is the guard that caught getCarrierAccountFormInputs returning a non-enum accountType.
test("every operation's response validates against its model response schema", async () => {
  const D = defs("shipping");
  const errors = [];
  const check = (opId, code, payload) => {
    const schema = responseSchema("shipping", opId, code);
    assert.ok(schema, `${opId} has a ${code} response schema in the model`);
    const e = validate(payload, schema, D);
    if (e.length) errors.push(`${opId}: ${e.join("; ")}`);
  };

  const rates = await mock.post(`${BASE}/shipments/rates`, ratesRequest());
  check("getRates", "200", rates.json);
  const { requestToken, rates: rateList } = rates.json.payload;

  const spec = { format: "PDF", size: { width: 4, length: 6, unit: "INCH" }, needFileJoining: false, requestedDocumentTypes: ["LABEL"] };
  const purchase = await mock.post(`${BASE}/shipments`, { requestToken, rateId: rateList[0].rateId, requestedDocumentSpecification: spec });
  check("purchaseShipment", "200", purchase.json);
  const { shipmentId } = purchase.json.payload;
  const trackingId = purchase.json.payload.packageDocumentDetails[0].trackingId;

  const oneClick = await mock.post(`${BASE}/oneClickShipment`, { ...ratesRequest(), labelSpecifications: spec, serviceSelection: { serviceId: ["UPS_GROUND"] } });
  check("oneClickShipment", "200", oneClick.json);

  const direct = await mock.post(`${BASE}/shipments/directPurchase`, { ...ratesRequest(), labelSpecification: spec });
  check("directPurchaseShipment", "200", direct.json);

  check("getShipmentDocuments", "200", (await mock.get(`${BASE}/shipments/${shipmentId}/documents?packageClientReferenceId=1`)).json);
  check("getTracking", "200", (await mock.get(`${BASE}/tracking?trackingId=${trackingId}&carrierId=AMZN_US`)).json);
  check("getAdditionalInputs", "200", (await mock.get(`${BASE}/shipments/additionalInputs/schema?requestToken=${requestToken}&rateId=${rateList[0].rateId}`)).json);
  check("getCarrierAccountFormInputs", "200", (await mock.get(`${BASE}/carrierAccountFormInputs`)).json);
  check("getCarrierAccounts", "200", (await mock.put(`${BASE}/carrierAccounts`, {})).json);

  const link = await mock.put(`${BASE}/carrierAccounts/USPS`, { carrierAccountType: "SHIPPER_ACCOUNT", carrierAccountAttributes: [{ attributeName: "a", value: "1" }] });
  check("linkCarrierAccount", "200", link.json);
  check("unlinkCarrierAccount", "200", (await mock.put(`${BASE}/carrierAccounts/USPS/unlink`, { accountId: link.json.accountId })).json);

  check("generateCollectionForm", "200", (await mock.post(`${BASE}/collectionForms`, { carrierId: "AMZN_US" })).json);
  const history = await mock.put(`${BASE}/collectionForms/history`, { carrierId: "AMZN_US" });
  check("getCollectionFormHistory", "200", history.json);
  check("getCollectionForm", "200", (await mock.get(`${BASE}/collectionForms/${history.json.collectionFormsHistoryRecordList[0].collectionFormId}`)).json);
  check("getUnmanifestedShipments", "200", (await mock.put(`${BASE}/unmanifestedShipments`, {})).json);
  check("getAccessPoints", "200", (await mock.get(`${BASE}/accessPoints?accessPointTypes=CAMPUS_LOCKER&countryCode=US&postalCode=98109`)).json);
  check("createClaim", "201", (await mock.post(`${BASE}/claims`, { trackingId, claimReason: "LOST_IN_TRANSIT", settlementType: "REFUND" })).json);
  check("cancelShipment", "200", (await mock.put(`${BASE}/shipments/${shipmentId}/cancel`, {})).json);

  assert.deepEqual(errors, [], `responses violate their model schemas:\n${errors.join("\n")}`);
});

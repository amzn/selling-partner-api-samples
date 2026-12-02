/**
 * Fulfillment Inbound API v2024-03-20 — a stateful mock of the whole inbound workflow.
 *
 * This models the full "Send to Amazon" state machine, not just its first steps:
 *
 *   createInboundPlan
 *     → generatePackingOptions → listPackingOptions → confirmPackingOption
 *     → setPackingInformation
 *     → generatePlacementOptions → listPlacementOptions → confirmPlacementOption  (creates shipments)
 *     → generateTransportationOptions → listTransportationOptions → confirmTransportationOptions
 *     → generateDeliveryWindowOptions → listDeliveryWindowOptions → confirmDeliveryWindowOptions
 *     → getShipment / listShipment{Items,Boxes,Pallets}
 *
 * plus the item-level (labels, compliance, prep), self-ship appointment, content-update
 * preview, box/pallet listing, name-update, and cancel operations — every operation the
 * model defines. Anything the model defines but we have not implemented would 501; there is
 * nothing left in this API's surface that does.
 *
 * The defining trait of v2024-03-20 is that every write is asynchronous: the POST/PUT
 * returns an `operationId`, and the caller polls getInboundOperationStatus until SUCCESS.
 * That is reproduced exactly:
 *   - A write creates an operation that starts IN_PROGRESS and carries a data-only `_effect`
 *     descriptor (data, not a closure, so it survives persistence).
 *   - getInboundOperationStatus advances one step per read — first read IN_PROGRESS, second
 *     SUCCESS — deterministically, so a poll loop always terminates.
 *   - The write's side effect (packing options becoming listable, shipments being created,
 *     …) is applied exactly once, on the transition to SUCCESS. A client that lists too early
 *     correctly sees nothing.
 *
 * Every projected resource is shaped to its model definition; the test-suite validates them.
 */

import { json, sendError } from "../lib/http.js";
import { paginate } from "../lib/pagination.js";
import { fbaId, inboundPlanId, operationId, shipmentConfirmationId, token } from "../lib/ids.js";
import { US_MARKETPLACE } from "../state/seed.js";

const BASE = "/inbound/fba/2024-03-20";

// --- small builders -----------------------------------------------------

/** ISO timestamp `days` from now (negative = past). */
function plusDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

/** A Currency value ({ amount, code }). */
function currency(amount, code = "USD") {
  return { amount, code };
}

/** An Incentive (fee/discount) line. */
function incentive(description, type, amount) {
  return { description, target: "Inbound", type, value: currency(amount) };
}

// --- async operations ---------------------------------------------------

/**
 * Create an async operation record. `effect` (optional) is a plain data descriptor applied
 * exactly once when the operation reaches SUCCESS — this is how a write's result becomes
 * visible. Returns the operationId.
 */
function createOperation(store, operationName, effect = null) {
  const id = operationId(store.rng);
  store.put("operations", id, {
    operationId: id,
    operation: operationName,
    operationStatus: "IN_PROGRESS",
    operationProblems: [],
    _reads: 0,
    _effect: effect,
    _applied: false,
  });
  return id;
}

/** Advance an operation one step on read; apply its effect on the transition to SUCCESS. */
function advanceOperation(store, op) {
  if (op.operationStatus === "SUCCESS" || op.operationStatus === "FAILED") return op;
  op._reads = (op._reads || 0) + 1;
  if (op._reads >= 2) {
    op.operationStatus = "SUCCESS";
    if (!op._applied) {
      applyEffect(store, op._effect);
      op._applied = true;
    }
  }
  store.put("operations", op.operationId, op);
  return op;
}

/** Apply a completed operation's side effect against the store, once. */
function applyEffect(store, effect) {
  if (!effect) return;
  const plan = effect.planId ? store.get("inboundPlans", effect.planId) : null;
  const touchPlan = () => {
    if (plan) {
      plan.lastUpdatedAt = new Date().toISOString();
      store.put("inboundPlans", plan.inboundPlanId, plan);
    }
  };

  switch (effect.type) {
    case "generatePackingOptions": {
      if (!plan) return;
      const items = store.get("planItems", effect.planId) || [];
      const groupId = fbaId(store.rng);
      store.put("packingGroups", effect.planId, [{ packingGroupId: groupId, items }]);
      const option = {
        packingOptionId: fbaId(store.rng),
        status: "OFFERED",
        packingGroups: [groupId],
        discounts: [],
        fees: [incentive("Packing service fee", "FEE", 0)],
        supportedConfigurations: [],
        supportedShippingConfigurations: [],
      };
      store.put("packingOptions", effect.planId, [option]);
      touchPlan();
      return;
    }
    case "confirmPackingOption": {
      const options = store.get("packingOptions", effect.planId) || [];
      for (const opt of options) {
        opt.status = opt.packingOptionId === effect.packingOptionId ? "ACCEPTED" : "OFFERED";
      }
      store.put("packingOptions", effect.planId, options);
      touchPlan();
      return;
    }
    case "setPackingInformation": {
      // The request's box items are ItemInputs (msku + quantity); the Box model requires full
      // Items, so resolve each against the plan's items by msku to project a conformant box.
      const byMsku = new Map((store.get("planItems", effect.planId) || []).map((it) => [it.msku, it]));
      const boxes = [];
      for (const grouping of effect.packageGroupings || []) {
        for (const box of grouping.boxes || []) {
          const items = (box.items || []).map((bi) => {
            const base = byMsku.get(bi.msku);
            return base
              ? { ...base, quantity: Number(bi.quantity) || base.quantity }
              : {
                  msku: bi.msku,
                  asin: `B0${token(store.rng, 8).toUpperCase()}`,
                  fnsku: `X00${token(store.rng, 7).toUpperCase()}`,
                  labelOwner: bi.labelOwner || "SELLER",
                  prepInstructions: [{ prepType: "ITEM_NO_PREP", prepOwner: bi.prepOwner || "SELLER" }],
                  quantity: Number(bi.quantity) || 1,
                };
          });
          boxes.push({
            packageId: fbaId(store.rng),
            boxId: `BX${token(store.rng, 8).toUpperCase()}`,
            contentInformationSource: box.contentInformationSource,
            dimensions: box.dimensions,
            weight: box.weight,
            quantity: box.quantity,
            items,
            _packingGroupId: grouping.packingGroupId || null,
            _shipmentId: grouping.shipmentId || null,
          });
        }
      }
      store.put("boxes", effect.planId, boxes);
      touchPlan();
      return;
    }
    case "generatePlacementOptions": {
      if (!plan) return;
      const items = store.get("planItems", effect.planId) || [];
      const shipmentId = fbaId(store.rng);
      store.put("shipments", shipmentId, {
        _planId: effect.planId,
        shipmentId,
        placementOptionId: effect.placementOptionId,
        status: "WORKING",
        name: `${plan.name} — Shipment 1`,
        source: { sourceType: "SELLER_FACILITY", address: plan.sourceAddress },
        destination: { destinationType: "AMAZON_OPTIMIZED", warehouseId: `US${token(store.rng, 6).toUpperCase()}` },
        items,
      });
      const option = {
        placementOptionId: effect.placementOptionId,
        status: "OFFERED",
        shipmentIds: [shipmentId],
        discounts: [],
        fees: [incentive("Inbound placement service fee", "FEE", 12.5)],
      };
      store.put("placementOptions", effect.planId, [option]);
      touchPlan();
      return;
    }
    case "confirmPlacementOption": {
      const options = store.get("placementOptions", effect.planId) || [];
      const chosen = options.find((o) => o.placementOptionId === effect.placementOptionId);
      for (const opt of options) {
        opt.status = opt.placementOptionId === effect.placementOptionId ? "ACCEPTED" : "OFFERED";
      }
      store.put("placementOptions", effect.planId, options);
      // Confirming placement finalizes the shipments: they get a confirmation id + ref id.
      for (const shipmentId of chosen?.shipmentIds || []) {
        const shipment = store.get("shipments", shipmentId);
        if (!shipment) continue;
        shipment.status = "READY_TO_SHIP";
        shipment.shipmentConfirmationId = shipmentConfirmationId(store.rng);
        shipment.amazonReferenceId = token(store.rng, 10).toUpperCase();
        store.put("shipments", shipmentId, shipment);
      }
      touchPlan();
      return;
    }
    case "generateTransportationOptions": {
      const options = [];
      for (const config of effect.shipmentTransportationConfigurations || []) {
        // Partnered small-parcel option — booked directly, no precondition.
        options.push({
          transportationOptionId: fbaId(store.rng),
          shipmentId: config.shipmentId,
          shippingSolution: "AMAZON_PARTNERED_CARRIER",
          shippingMode: "GROUND_SMALL_PARCEL",
          carrier: { alphaCode: "UPSN", name: "United Parcel Service" },
          preconditions: [],
          quote: { cost: currency(42.75), expiration: plusDays(7) },
        });
        // Non-partnered LTL option (use your own carrier). Per the docs this option carries a
        // CONFIRMED_DELIVERY_WINDOW precondition: the delivery window must be confirmed before the
        // transportation option can be confirmed. Emitting it lets the UI exercise that ordering.
        options.push({
          transportationOptionId: fbaId(store.rng),
          shipmentId: config.shipmentId,
          shippingSolution: "USE_YOUR_OWN_CARRIER",
          shippingMode: "FREIGHT_LTL",
          carrier: { alphaCode: "ABCD", name: "Your LTL Carrier" },
          preconditions: ["CONFIRMED_DELIVERY_WINDOW"],
        });
        // Freight/pallet configs materialize pallets so listShipmentPallets returns them.
        if (Array.isArray(config.pallets) && config.pallets.length) {
          const existing = store.get("pallets", effect.planId) || [];
          for (const pallet of config.pallets) {
            existing.push({
              packageId: fbaId(store.rng),
              quantity: pallet.quantity,
              dimensions: pallet.dimensions,
              weight: pallet.weight,
              stackability: pallet.stackability,
              _shipmentId: config.shipmentId,
            });
          }
          store.put("pallets", effect.planId, existing);
        }
      }
      store.put("transportationOptions", effect.planId, options);
      touchPlan();
      return;
    }
    case "confirmTransportationOptions": {
      for (const selection of effect.transportationSelections || []) {
        const shipment = store.get("shipments", selection.shipmentId);
        if (!shipment) continue;
        shipment.selectedTransportationOptionId = selection.transportationOptionId;
        store.put("shipments", selection.shipmentId, shipment);
      }
      touchPlan();
      return;
    }
    case "generateDeliveryWindowOptions": {
      const option = {
        deliveryWindowOptionId: fbaId(store.rng),
        availabilityType: "AVAILABLE",
        startDate: plusDays(3),
        endDate: plusDays(5),
        validUntil: plusDays(2),
      };
      store.put("deliveryWindowOptions", effect.shipmentId, [option]);
      touchPlan();
      return;
    }
    case "confirmDeliveryWindowOptions": {
      const shipment = store.get("shipments", effect.shipmentId);
      const options = store.get("deliveryWindowOptions", effect.shipmentId) || [];
      const chosen = options.find((o) => o.deliveryWindowOptionId === effect.deliveryWindowOptionId);
      if (shipment && chosen) {
        shipment.selectedDeliveryWindow = {
          deliveryWindowOptionId: chosen.deliveryWindowOptionId,
          availabilityType: chosen.availabilityType,
          startDate: chosen.startDate,
          endDate: chosen.endDate,
          editableUntil: chosen.validUntil,
        };
        store.put("shipments", effect.shipmentId, shipment);
      }
      touchPlan();
      return;
    }
    case "generateShipmentContentUpdatePreviews": {
      const preview = {
        contentUpdatePreviewId: fbaId(store.rng),
        expiration: plusDays(1),
        requestedUpdates: { boxes: effect.boxes || [], items: effect.items || [] },
        transportationOption: {
          transportationOptionId: fbaId(store.rng),
          shipmentId: effect.shipmentId,
          shippingSolution: "AMAZON_PARTNERED_CARRIER",
          shippingMode: "GROUND_SMALL_PARCEL",
          carrier: { alphaCode: "UPSN", name: "United Parcel Service" },
          preconditions: [],
          quote: { cost: currency(44.1), expiration: plusDays(7) },
        },
      };
      store.put("contentUpdatePreviews", effect.shipmentId, [preview]);
      touchPlan();
      return;
    }
    case "confirmShipmentContentUpdatePreview": {
      // Applying a preview would rewrite box/item content; the mock just clears the preview.
      store.put("contentUpdatePreviews", effect.shipmentId, []);
      touchPlan();
      return;
    }
    case "generateSelfShipAppointmentSlots": {
      store.put("appointmentSlots", effect.shipmentId, {
        expiresAt: plusDays(2),
        slots: [
          { slotId: fbaId(store.rng), slotTime: { startTime: plusDays(2), endTime: plusDays(2) } },
          { slotId: fbaId(store.rng), slotTime: { startTime: plusDays(3), endTime: plusDays(3) } },
        ],
      });
      return;
    }
    case "cancelSelfShipAppointment": {
      const shipment = store.get("shipments", effect.shipmentId);
      if (shipment) {
        delete shipment.selfShipAppointmentDetails;
        store.put("shipments", effect.shipmentId, shipment);
      }
      return;
    }
    case "updateShipmentSourceAddress": {
      const shipment = store.get("shipments", effect.shipmentId);
      if (shipment) {
        shipment.source = { sourceType: "SELLER_FACILITY", address: effect.address };
        store.put("shipments", effect.shipmentId, shipment);
      }
      return;
    }
    case "updateShipmentTrackingDetails": {
      const shipment = store.get("shipments", effect.shipmentId);
      if (shipment) {
        shipment.trackingDetails = effect.trackingDetails;
        store.put("shipments", effect.shipmentId, shipment);
      }
      return;
    }
    case "updateItemComplianceDetails": {
      store.put("complianceDetails", effect.msku, {
        msku: effect.msku,
        taxDetails: effect.taxDetails,
      });
      return;
    }
    case "setPrepDetails": {
      for (const detail of effect.mskuPrepDetails || []) {
        store.put("prepDetails", detail.msku, {
          msku: detail.msku,
          prepCategory: detail.prepCategory,
          prepTypes: detail.prepTypes || [],
        });
      }
      return;
    }
    case "cancelInboundPlan": {
      if (plan) {
        plan.status = "VOIDED";
        touchPlan();
      }
      return;
    }
    default:
      return;
  }
}

// --- projections --------------------------------------------------------

const SUMMARY_FIELDS = ["createdAt", "inboundPlanId", "lastUpdatedAt", "marketplaceIds", "name", "sourceAddress", "status"];

/** InboundPlanSummary (listInboundPlans). */
function projectSummary(plan) {
  const out = {};
  for (const k of SUMMARY_FIELDS) out[k] = plan[k];
  return out;
}

/** InboundPlan (getInboundPlan) — summary plus option/shipment summaries. */
function projectPlan(plan, store) {
  const packing = (store.get("packingOptions", plan.inboundPlanId) || []).map((o) => ({
    packingOptionId: o.packingOptionId,
    status: o.status,
  }));
  const placement = (store.get("placementOptions", plan.inboundPlanId) || []).map((o) => ({
    placementOptionId: o.placementOptionId,
    status: o.status,
  }));
  const shipments = planShipments(store, plan.inboundPlanId).map((s) => ({
    shipmentId: s.shipmentId,
    status: s.status || "WORKING",
  }));
  return { ...projectSummary(plan), packingOptions: packing, placementOptions: placement, shipments };
}

/** InboundOperationStatus. */
function projectOperation(op) {
  return {
    operationId: op.operationId,
    operation: op.operation,
    operationStatus: op.operationStatus,
    operationProblems: op.operationProblems || [],
  };
}

/** Shipment — strips internal bookkeeping (_planId). */
function projectShipment(s) {
  const { _planId, ...rest } = s;
  return rest;
}

/** Box/Pallet — strips the internal grouping tags. */
function projectPackage(p) {
  const { _packingGroupId, _shipmentId, ...rest } = p;
  return rest;
}

/** All shipments belonging to a plan. */
function planShipments(store, planId) {
  return store.values("shipments").filter((s) => s._planId === planId);
}

// --- generic list helper ------------------------------------------------

/** Read a query value that may arrive as a repeated param (array) or a comma list. */
function asList(value) {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Send a paginated list response under `field`, wrapping the token as { pagination }. */
function sendList(res, field, items, { query, key }) {
  const { pageItems, nextToken } = paginate(items, {
    pageSize: query.pageSize,
    token: query.paginationToken,
    key,
  });
  json(res, 200, { [field]: pageItems, ...(nextToken ? { pagination: { nextToken } } : {}) });
}

export function registerFbaInbound(router, { store }) {
  /** Resolve a plan or send a 404; returns the plan or null (after responding). */
  const requirePlan = (res, planId) => {
    const plan = store.get("inboundPlans", planId);
    if (!plan) {
      sendError(res, 404, "NotFound", `No inbound plan with id ${planId}.`);
      return null;
    }
    return plan;
  };

  /** Resolve a shipment scoped to its plan, or send a 404. */
  const requireShipment = (res, planId, shipmentId) => {
    const shipment = store.get("shipments", shipmentId);
    if (!shipment || shipment._planId !== planId) {
      sendError(res, 404, "NotFound", `No shipment ${shipmentId} on plan ${planId}.`);
      return null;
    }
    return shipment;
  };

  // === Inbound plans =====================================================

  // POST /inboundPlans — createInboundPlan (async). Plan is created immediately ACTIVE.
  router.post(`${BASE}/inboundPlans`, ({ res, body }) => {
    const spec = body || {};
    if (!Array.isArray(spec.items) || spec.items.length === 0) {
      return sendError(res, 400, "InvalidInput", "items is required and must be non-empty.");
    }
    if (!spec.sourceAddress) {
      return sendError(res, 400, "InvalidInput", "sourceAddress is required.");
    }
    const id = inboundPlanId(store.rng);
    const now = new Date().toISOString();
    store.put("inboundPlans", id, {
      inboundPlanId: id,
      name: spec.name || `Inbound plan ${id.slice(0, 10)}`,
      status: "ACTIVE",
      marketplaceIds: spec.destinationMarketplaces || [US_MARKETPLACE],
      sourceAddress: spec.sourceAddress,
      createdAt: now,
      lastUpdatedAt: now,
    });
    store.put(
      "planItems",
      id,
      spec.items.map((it) => ({
        msku: it.msku,
        // createInboundPlan input carries only the msku; Amazon resolves fnsku/asin. The mock
        // synthesizes them so listed items satisfy the Item model (asin/fnsku are required).
        fnsku: it.fnsku || `X00${token(store.rng, 7).toUpperCase()}`,
        asin: it.asin || `B0${token(store.rng, 8).toUpperCase()}`,
        labelOwner: it.labelOwner || "SELLER",
        prepInstructions: [{ prepType: "ITEM_NO_PREP", prepOwner: it.prepOwner || "SELLER" }],
        quantity: Number(it.quantity) || 1,
        ...(it.expiration ? { expiration: it.expiration } : {}),
      }))
    );
    const opId = createOperation(store, "createInboundPlan");
    json(res, 202, { inboundPlanId: id, operationId: opId });
  });

  // GET /inboundPlans — listInboundPlans, filtered by status, with pagination.
  router.get(`${BASE}/inboundPlans`, ({ res, query }) => {
    const status = query.status;
    let plans = store.values("inboundPlans").filter((p) => !status || p.status === status);
    const dir = String(query.sortOrder).toUpperCase() === "ASC" ? 1 : -1;
    plans.sort((a, b) => dir * String(a.lastUpdatedAt).localeCompare(String(b.lastUpdatedAt)));
    const { pageItems, nextToken } = paginate(plans, {
      pageSize: query.pageSize,
      token: query.paginationToken,
      key: "inboundPlans",
      ctx: { status, sortOrder: query.sortOrder },
    });
    json(res, 200, {
      inboundPlans: pageItems.map(projectSummary),
      ...(nextToken ? { pagination: { nextToken } } : {}),
    });
  });

  // GET /inboundPlans/{inboundPlanId} — getInboundPlan.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}`, ({ res, params }) => {
    const plan = requirePlan(res, params.inboundPlanId);
    if (!plan) return;
    json(res, 200, projectPlan(plan, store));
  });

  // PUT /inboundPlans/{inboundPlanId}/name — updateInboundPlanName (sync, 204).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/name`, ({ res, params, body }) => {
    const plan = requirePlan(res, params.inboundPlanId);
    if (!plan) return;
    if (!body?.name) return sendError(res, 400, "InvalidInput", "name is required.");
    plan.name = body.name;
    plan.lastUpdatedAt = new Date().toISOString();
    store.put("inboundPlans", plan.inboundPlanId, plan);
    res.writeHead(204).end();
  });

  // PUT /inboundPlans/{inboundPlanId}/cancellation — cancelInboundPlan (async → VOIDED).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/cancellation`, ({ res, params }) => {
    const plan = requirePlan(res, params.inboundPlanId);
    if (!plan) return;
    const opId = createOperation(store, "cancelInboundPlan", { type: "cancelInboundPlan", planId: plan.inboundPlanId });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/items — listInboundPlanItems.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/items`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const items = store.get("planItems", params.inboundPlanId) || [];
    sendList(res, "items", items, { query, key: `planItems:${params.inboundPlanId}` });
  });

  // GET /inboundPlans/{inboundPlanId}/boxes — listInboundPlanBoxes.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/boxes`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const boxes = (store.get("boxes", params.inboundPlanId) || []).map(projectPackage);
    sendList(res, "boxes", boxes, { query, key: `boxes:${params.inboundPlanId}` });
  });

  // GET /inboundPlans/{inboundPlanId}/pallets — listInboundPlanPallets.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/pallets`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const pallets = (store.get("pallets", params.inboundPlanId) || []).map(projectPackage);
    sendList(res, "pallets", pallets, { query, key: `pallets:${params.inboundPlanId}` });
  });

  // === Packing ===========================================================

  // POST /inboundPlans/{inboundPlanId}/packingOptions — generatePackingOptions (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/packingOptions`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const opId = createOperation(store, "generatePackingOptions", {
      type: "generatePackingOptions",
      planId: params.inboundPlanId,
    });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/packingOptions — listPackingOptions.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/packingOptions`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const options = store.get("packingOptions", params.inboundPlanId) || [];
    sendList(res, "packingOptions", options, { query, key: `packingOptions:${params.inboundPlanId}` });
  });

  // POST /inboundPlans/{inboundPlanId}/packingOptions/{packingOptionId}/confirmation — confirmPackingOption.
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/packingOptions/{packingOptionId}/confirmation`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const options = store.get("packingOptions", params.inboundPlanId) || [];
    if (!options.some((o) => o.packingOptionId === params.packingOptionId)) {
      return sendError(res, 404, "NotFound", `No packing option ${params.packingOptionId} on this plan.`);
    }
    const opId = createOperation(store, "confirmPackingOption", {
      type: "confirmPackingOption",
      planId: params.inboundPlanId,
      packingOptionId: params.packingOptionId,
    });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/packingGroups/{packingGroupId}/items — listPackingGroupItems.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/packingGroups/{packingGroupId}/items`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const group = (store.get("packingGroups", params.inboundPlanId) || []).find(
      (g) => g.packingGroupId === params.packingGroupId
    );
    if (!group) return sendError(res, 404, "NotFound", `No packing group ${params.packingGroupId} on this plan.`);
    sendList(res, "items", group.items, { query, key: `pgItems:${params.packingGroupId}` });
  });

  // GET /inboundPlans/{inboundPlanId}/packingGroups/{packingGroupId}/boxes — listPackingGroupBoxes.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/packingGroups/{packingGroupId}/boxes`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const boxes = (store.get("boxes", params.inboundPlanId) || [])
      .filter((b) => b._packingGroupId === params.packingGroupId)
      .map(projectPackage);
    sendList(res, "boxes", boxes, { query, key: `pgBoxes:${params.packingGroupId}` });
  });

  // POST /inboundPlans/{inboundPlanId}/packingInformation — setPackingInformation (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/packingInformation`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!Array.isArray(body?.packageGroupings) || body.packageGroupings.length === 0) {
      return sendError(res, 400, "InvalidInput", "packageGroupings is required and must be non-empty.");
    }
    const opId = createOperation(store, "setPackingInformation", {
      type: "setPackingInformation",
      planId: params.inboundPlanId,
      packageGroupings: body.packageGroupings,
    });
    json(res, 202, { operationId: opId });
  });

  // === Placement (creates shipments) =====================================

  // POST /inboundPlans/{inboundPlanId}/placementOptions — generatePlacementOptions (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/placementOptions`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const opId = createOperation(store, "generatePlacementOptions", {
      type: "generatePlacementOptions",
      planId: params.inboundPlanId,
      placementOptionId: fbaId(store.rng),
    });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/placementOptions — listPlacementOptions.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/placementOptions`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const options = store.get("placementOptions", params.inboundPlanId) || [];
    sendList(res, "placementOptions", options, { query, key: `placementOptions:${params.inboundPlanId}` });
  });

  // POST /inboundPlans/{inboundPlanId}/placementOptions/{placementOptionId}/confirmation — confirmPlacementOption.
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/placementOptions/{placementOptionId}/confirmation`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const options = store.get("placementOptions", params.inboundPlanId) || [];
    if (!options.some((o) => o.placementOptionId === params.placementOptionId)) {
      return sendError(res, 404, "NotFound", `No placement option ${params.placementOptionId} on this plan.`);
    }
    const opId = createOperation(store, "confirmPlacementOption", {
      type: "confirmPlacementOption",
      planId: params.inboundPlanId,
      placementOptionId: params.placementOptionId,
    });
    json(res, 202, { operationId: opId });
  });

  // === Shipments =========================================================

  // GET /inboundPlans/{inboundPlanId}/shipments/{shipmentId} — getShipment.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const shipment = requireShipment(res, params.inboundPlanId, params.shipmentId);
    if (!shipment) return;
    json(res, 200, projectShipment(shipment));
  });

  // PUT /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/name — updateShipmentName (sync, 204).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/name`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const shipment = requireShipment(res, params.inboundPlanId, params.shipmentId);
    if (!shipment) return;
    if (!body?.name) return sendError(res, 400, "InvalidInput", "name is required.");
    shipment.name = body.name;
    store.put("shipments", shipment.shipmentId, shipment);
    res.writeHead(204).end();
  });

  // GET /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/items — listShipmentItems.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/items`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const shipment = requireShipment(res, params.inboundPlanId, params.shipmentId);
    if (!shipment) return;
    sendList(res, "items", shipment.items || [], { query, key: `shipItems:${params.shipmentId}` });
  });

  // GET /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/boxes — listShipmentBoxes.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/boxes`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const boxes = (store.get("boxes", params.inboundPlanId) || [])
      .filter((b) => b._shipmentId === params.shipmentId || b._shipmentId === null)
      .map(projectPackage);
    sendList(res, "boxes", boxes, { query, key: `shipBoxes:${params.shipmentId}` });
  });

  // GET /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/pallets — listShipmentPallets.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/pallets`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const pallets = (store.get("pallets", params.inboundPlanId) || [])
      .filter((p) => p._shipmentId === params.shipmentId)
      .map(projectPackage);
    sendList(res, "pallets", pallets, { query, key: `shipPallets:${params.shipmentId}` });
  });

  // PUT /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/sourceAddress — updateShipmentSourceAddress (async).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/sourceAddress`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    if (!body?.address) return sendError(res, 400, "InvalidInput", "address is required.");
    const opId = createOperation(store, "updateShipmentSourceAddress", {
      type: "updateShipmentSourceAddress",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
      address: body.address,
    });
    json(res, 202, { operationId: opId });
  });

  // PUT /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/trackingDetails — updateShipmentTrackingDetails (async).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/trackingDetails`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    if (!body?.trackingDetails) return sendError(res, 400, "InvalidInput", "trackingDetails is required.");
    const opId = createOperation(store, "updateShipmentTrackingDetails", {
      type: "updateShipmentTrackingDetails",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
      trackingDetails: body.trackingDetails,
    });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/shipments/{shipmentId}/deliveryChallanDocument — getDeliveryChallanDocument.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/deliveryChallanDocument`, ({ res, params, baseUrl }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    json(res, 200, {
      documentDownload: { downloadType: "URL", uri: `${baseUrl}/_documents/challan-${params.shipmentId}`, expiration: plusDays(1) },
    });
  });

  // === Transportation ====================================================

  // POST /inboundPlans/{inboundPlanId}/transportationOptions — generateTransportationOptions (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/transportationOptions`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!body?.placementOptionId || !Array.isArray(body?.shipmentTransportationConfigurations)) {
      return sendError(res, 400, "InvalidInput", "placementOptionId and shipmentTransportationConfigurations are required.");
    }
    const opId = createOperation(store, "generateTransportationOptions", {
      type: "generateTransportationOptions",
      planId: params.inboundPlanId,
      shipmentTransportationConfigurations: body.shipmentTransportationConfigurations,
    });
    json(res, 202, { operationId: opId });
  });

  // GET /inboundPlans/{inboundPlanId}/transportationOptions — listTransportationOptions.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/transportationOptions`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    const options = store.get("transportationOptions", params.inboundPlanId) || [];
    sendList(res, "transportationOptions", options, { query, key: `transportationOptions:${params.inboundPlanId}` });
  });

  // POST /inboundPlans/{inboundPlanId}/transportationOptions/confirmation — confirmTransportationOptions (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/transportationOptions/confirmation`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!Array.isArray(body?.transportationSelections) || body.transportationSelections.length === 0) {
      return sendError(res, 400, "InvalidInput", "transportationSelections is required and must be non-empty.");
    }
    // Enforce the documented ordering: an option that lists CONFIRMED_DELIVERY_WINDOW as a
    // precondition cannot be confirmed until the shipment's delivery window is confirmed.
    const known = store.get("transportationOptions", params.inboundPlanId) || [];
    for (const sel of body.transportationSelections) {
      const opt = known.find((o) => o.transportationOptionId === sel.transportationOptionId);
      if (opt && (opt.preconditions || []).includes("CONFIRMED_DELIVERY_WINDOW")) {
        const shipment = store.get("shipments", sel.shipmentId);
        if (!shipment?.selectedDeliveryWindow) {
          return sendError(res, 400, "InvalidInput", `Confirm a delivery window for ${sel.shipmentId} before confirming this transportation option (CONFIRMED_DELIVERY_WINDOW).`);
        }
      }
    }
    const opId = createOperation(store, "confirmTransportationOptions", {
      type: "confirmTransportationOptions",
      planId: params.inboundPlanId,
      transportationSelections: body.transportationSelections,
    });
    json(res, 202, { operationId: opId });
  });

  // === Delivery windows ==================================================

  // POST .../shipments/{shipmentId}/deliveryWindowOptions — generateDeliveryWindowOptions (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/deliveryWindowOptions`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const opId = createOperation(store, "generateDeliveryWindowOptions", {
      type: "generateDeliveryWindowOptions",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
    });
    json(res, 202, { operationId: opId });
  });

  // GET .../shipments/{shipmentId}/deliveryWindowOptions — listDeliveryWindowOptions.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/deliveryWindowOptions`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const options = store.get("deliveryWindowOptions", params.shipmentId) || [];
    sendList(res, "deliveryWindowOptions", options, { query, key: `deliveryWindowOptions:${params.shipmentId}` });
  });

  // POST .../deliveryWindowOptions/{deliveryWindowOptionId}/confirmation — confirmDeliveryWindowOptions (async).
  router.post(
    `${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/deliveryWindowOptions/{deliveryWindowOptionId}/confirmation`,
    ({ res, params }) => {
      if (!requirePlan(res, params.inboundPlanId)) return;
      if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
      const options = store.get("deliveryWindowOptions", params.shipmentId) || [];
      if (!options.some((o) => o.deliveryWindowOptionId === params.deliveryWindowOptionId)) {
        return sendError(res, 404, "NotFound", `No delivery window option ${params.deliveryWindowOptionId} on this shipment.`);
      }
      const opId = createOperation(store, "confirmDeliveryWindowOptions", {
        type: "confirmDeliveryWindowOptions",
        planId: params.inboundPlanId,
        shipmentId: params.shipmentId,
        deliveryWindowOptionId: params.deliveryWindowOptionId,
      });
      json(res, 202, { operationId: opId });
    }
  );

  // === Content update previews ===========================================

  // POST .../shipments/{shipmentId}/contentUpdatePreviews — generateShipmentContentUpdatePreviews (async).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/contentUpdatePreviews`, ({ res, params, body }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const opId = createOperation(store, "generateShipmentContentUpdatePreviews", {
      type: "generateShipmentContentUpdatePreviews",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
      boxes: body?.boxes || [],
      items: body?.items || [],
    });
    json(res, 202, { operationId: opId });
  });

  // GET .../shipments/{shipmentId}/contentUpdatePreviews — listShipmentContentUpdatePreviews.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/contentUpdatePreviews`, ({ res, params, query }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const previews = store.get("contentUpdatePreviews", params.shipmentId) || [];
    sendList(res, "contentUpdatePreviews", previews, { query, key: `cup:${params.shipmentId}` });
  });

  // GET .../contentUpdatePreviews/{contentUpdatePreviewId} — getShipmentContentUpdatePreview.
  router.get(
    `${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/contentUpdatePreviews/{contentUpdatePreviewId}`,
    ({ res, params }) => {
      if (!requirePlan(res, params.inboundPlanId)) return;
      if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
      const preview = (store.get("contentUpdatePreviews", params.shipmentId) || []).find(
        (p) => p.contentUpdatePreviewId === params.contentUpdatePreviewId
      );
      if (!preview) return sendError(res, 404, "NotFound", `No content update preview ${params.contentUpdatePreviewId}.`);
      json(res, 200, preview);
    }
  );

  // POST .../contentUpdatePreviews/{contentUpdatePreviewId}/confirmation — confirmShipmentContentUpdatePreview (async).
  router.post(
    `${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/contentUpdatePreviews/{contentUpdatePreviewId}/confirmation`,
    ({ res, params }) => {
      if (!requirePlan(res, params.inboundPlanId)) return;
      if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
      const previews = store.get("contentUpdatePreviews", params.shipmentId) || [];
      if (!previews.some((p) => p.contentUpdatePreviewId === params.contentUpdatePreviewId)) {
        return sendError(res, 404, "NotFound", `No content update preview ${params.contentUpdatePreviewId}.`);
      }
      const opId = createOperation(store, "confirmShipmentContentUpdatePreview", {
        type: "confirmShipmentContentUpdatePreview",
        planId: params.inboundPlanId,
        shipmentId: params.shipmentId,
      });
      json(res, 202, { operationId: opId });
    }
  );

  // === Self-ship appointments ============================================

  // POST .../shipments/{shipmentId}/selfShipAppointmentSlots — generateSelfShipAppointmentSlots (async, 201).
  router.post(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/selfShipAppointmentSlots`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const opId = createOperation(store, "generateSelfShipAppointmentSlots", {
      type: "generateSelfShipAppointmentSlots",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
    });
    json(res, 201, { operationId: opId });
  });

  // GET .../shipments/{shipmentId}/selfShipAppointmentSlots — getSelfShipAppointmentSlots.
  router.get(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/selfShipAppointmentSlots`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const availability = store.get("appointmentSlots", params.shipmentId) || { slots: [] };
    json(res, 200, { selfShipAppointmentSlotsAvailability: availability });
  });

  // POST .../selfShipAppointmentSlots/{slotId}/schedule — scheduleSelfShipAppointment (sync — returns details).
  router.post(
    `${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/selfShipAppointmentSlots/{slotId}/schedule`,
    ({ res, params }) => {
      if (!requirePlan(res, params.inboundPlanId)) return;
      const shipment = requireShipment(res, params.inboundPlanId, params.shipmentId);
      if (!shipment) return;
      const availability = store.get("appointmentSlots", params.shipmentId);
      const slot = (availability?.slots || []).find((s) => s.slotId === params.slotId);
      if (!slot) return sendError(res, 404, "NotFound", `No appointment slot ${params.slotId} on this shipment.`);
      const details = { appointmentId: Math.floor(store.rng() * 1e9), appointmentSlotTime: slot.slotTime, appointmentStatus: "SCHEDULED" };
      shipment.selfShipAppointmentDetails = [details];
      store.put("shipments", params.shipmentId, shipment);
      json(res, 200, { selfShipAppointmentDetails: details });
    }
  );

  // PUT .../selfShipAppointmentCancellation — cancelSelfShipAppointment (async).
  router.put(`${BASE}/inboundPlans/{inboundPlanId}/shipments/{shipmentId}/selfShipAppointmentCancellation`, ({ res, params }) => {
    if (!requirePlan(res, params.inboundPlanId)) return;
    if (!requireShipment(res, params.inboundPlanId, params.shipmentId)) return;
    const opId = createOperation(store, "cancelSelfShipAppointment", {
      type: "cancelSelfShipAppointment",
      planId: params.inboundPlanId,
      shipmentId: params.shipmentId,
    });
    json(res, 202, { operationId: opId });
  });

  // === Item-level: labels, compliance, prep ==============================

  // POST /items/labels — createMarketplaceItemLabels (sync — returns document downloads).
  router.post(`${BASE}/items/labels`, ({ res, body, baseUrl }) => {
    if (!body?.marketplaceId || !body?.labelType || !Array.isArray(body?.mskuQuantities)) {
      return sendError(res, 400, "InvalidInput", "marketplaceId, labelType, and mskuQuantities are required.");
    }
    json(res, 200, {
      documentDownloads: [{ downloadType: "URL", uri: `${baseUrl}/_documents/labels-${token(store.rng, 8)}`, expiration: plusDays(1) }],
    });
  });

  // GET /items/compliance — listItemComplianceDetails (by mskus + marketplaceId).
  router.get(`${BASE}/items/compliance`, ({ res, query }) => {
    if (!query.marketplaceId || !query.mskus) {
      return sendError(res, 400, "InvalidInput", "marketplaceId and mskus are required.");
    }
    const complianceDetails = asList(query.mskus).map((msku) => {
      const stored = store.get("complianceDetails", msku);
      return stored || { msku };
    });
    json(res, 200, { complianceDetails });
  });

  // PUT /items/compliance — updateItemComplianceDetails (async).
  router.put(`${BASE}/items/compliance`, ({ res, query, body }) => {
    if (!query.marketplaceId) return sendError(res, 400, "InvalidInput", "marketplaceId is required.");
    if (!body?.msku) return sendError(res, 400, "InvalidInput", "msku is required.");
    const opId = createOperation(store, "updateItemComplianceDetails", {
      type: "updateItemComplianceDetails",
      msku: body.msku,
      taxDetails: body.taxDetails,
    });
    json(res, 202, { operationId: opId });
  });

  // GET /items/prepDetails — listPrepDetails (by marketplaceId + mskus).
  router.get(`${BASE}/items/prepDetails`, ({ res, query }) => {
    if (!query.marketplaceId || !query.mskus) {
      return sendError(res, 400, "InvalidInput", "marketplaceId and mskus are required.");
    }
    const mskuPrepDetails = asList(query.mskus).map((msku) => {
      const stored = store.get("prepDetails", msku);
      return stored || { msku, prepCategory: "NONE", prepTypes: ["ITEM_NO_PREP"] };
    });
    json(res, 200, { mskuPrepDetails });
  });

  // POST /items/prepDetails — setPrepDetails (async).
  router.post(`${BASE}/items/prepDetails`, ({ res, body }) => {
    if (!body?.marketplaceId || !Array.isArray(body?.mskuPrepDetails)) {
      return sendError(res, 400, "InvalidInput", "marketplaceId and mskuPrepDetails are required.");
    }
    const opId = createOperation(store, "setPrepDetails", {
      type: "setPrepDetails",
      mskuPrepDetails: body.mskuPrepDetails,
    });
    json(res, 202, { operationId: opId });
  });

  // === Operation status ==================================================

  // GET /operations/{operationId} — getInboundOperationStatus; advances one step on read.
  router.get(`${BASE}/operations/{operationId}`, ({ res, params }) => {
    const op = store.get("operations", params.operationId);
    if (!op) return sendError(res, 404, "NotFound", `No operation with id ${params.operationId}.`);
    json(res, 200, projectOperation(advanceOperation(store, op)));
  });
}

export { BASE as FBA_BASE };

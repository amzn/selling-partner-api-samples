/**
 * Fulfillment Inbound v2024-03-20 endpoint behavior: the async operation lifecycle
 * (createInboundPlan → poll → SUCCESS), the generate/list/confirm packing-option chain with
 * side effects that only appear once an operation succeeds, and paginated reads.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { startMock } from "./mock-helpers.js";
import { def, defs } from "../sandbox/lib/models.js";
import { validate } from "../sandbox/lib/schema.js";

const BASE = "/inbound/fba/2024-03-20";
const MKT = "ATVPDKIKX0DER";
let mock;
before(async () => (mock = await startMock()));
after(() => mock.close());

const NEW_PLAN = {
  destinationMarketplaces: [MKT],
  name: "Test Plan",
  sourceAddress: { name: "S", addressLine1: "1 A St", city: "Reno", postalCode: "89501", countryCode: "US", phoneNumber: "1" },
  items: [{ msku: "WB-750-SS", quantity: 10 }],
};

test("listInboundPlans returns model-valid summaries and filters by status", async () => {
  const res = await mock.get(`${BASE}/inboundPlans`);
  assert.equal(res.status, 200);
  assert.ok(res.json.inboundPlans.length > 0);
  for (const summary of res.json.inboundPlans) {
    assert.deepEqual(validate(summary, def("fba", "InboundPlanSummary"), defs("fba")), []);
  }
  const active = await mock.get(`${BASE}/inboundPlans?status=ACTIVE`);
  assert.ok(active.json.inboundPlans.every((p) => p.status === "ACTIVE"));
});

test("createInboundPlan is async: 202 with a 38-char planId and an operationId", async () => {
  const res = await mock.post(`${BASE}/inboundPlans`, NEW_PLAN);
  assert.equal(res.status, 202);
  assert.equal(res.json.inboundPlanId.length, 38);
  assert.match(res.json.inboundPlanId, /^[a-zA-Z0-9-]*$/);
  assert.ok(res.json.operationId);
});

test("createInboundPlan rejects an empty item list", async () => {
  const res = await mock.post(`${BASE}/inboundPlans`, { ...NEW_PLAN, items: [] });
  assert.equal(res.status, 400);
});

test("getInboundOperationStatus advances IN_PROGRESS → SUCCESS on polling", async () => {
  const { operationId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const first = await mock.get(`${BASE}/operations/${operationId}`);
  assert.equal(first.json.operationStatus, "IN_PROGRESS", "first poll is non-terminal");
  const second = await mock.get(`${BASE}/operations/${operationId}`);
  assert.equal(second.json.operationStatus, "SUCCESS");
  assert.deepEqual(validate(second.json, def("fba", "InboundOperationStatus"), defs("fba")), []);
});

test("packing options only become listable after generatePackingOptions succeeds", async () => {
  const { inboundPlanId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;

  const gen = await mock.post(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`, {});
  assert.equal(gen.status, 202);
  const opId = gen.json.operationId;

  const before = await mock.get(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`);
  assert.equal(before.json.packingOptions.length, 0, "nothing listable before the operation succeeds");

  await mock.get(`${BASE}/operations/${opId}`); // IN_PROGRESS
  await mock.get(`${BASE}/operations/${opId}`); // SUCCESS → effect applied

  const after = await mock.get(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`);
  assert.equal(after.json.packingOptions.length, 1, "options appear exactly once, on success");
  for (const opt of after.json.packingOptions) {
    assert.deepEqual(validate(opt, def("fba", "PackingOption"), defs("fba")), []);
  }
});

test("confirmPackingOption is async and marks the chosen option ACCEPTED on success", async () => {
  const { inboundPlanId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const gen = await mock.post(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`, {});
  await mock.get(`${BASE}/operations/${gen.json.operationId}`);
  await mock.get(`${BASE}/operations/${gen.json.operationId}`);
  const options = (await mock.get(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`)).json.packingOptions;
  const optionId = options[0].packingOptionId;

  const confirm = await mock.post(
    `${BASE}/inboundPlans/${inboundPlanId}/packingOptions/${optionId}/confirmation`,
    {}
  );
  assert.equal(confirm.status, 202);
  await mock.get(`${BASE}/operations/${confirm.json.operationId}`);
  await mock.get(`${BASE}/operations/${confirm.json.operationId}`);

  const after = (await mock.get(`${BASE}/inboundPlans/${inboundPlanId}/packingOptions`)).json.packingOptions;
  assert.equal(after.find((o) => o.packingOptionId === optionId).status, "ACCEPTED");
});

test("listInboundPlanItems returns model-valid items", async () => {
  const plans = (await mock.get(`${BASE}/inboundPlans`)).json.inboundPlans;
  const res = await mock.get(`${BASE}/inboundPlans/${plans[0].inboundPlanId}/items`);
  assert.equal(res.status, 200);
  assert.ok(res.json.items.length > 0);
  for (const item of res.json.items) {
    assert.deepEqual(validate(item, def("fba", "Item"), defs("fba")), []);
  }
});

test("getInboundPlan on an unknown id is a 404 error envelope", async () => {
  const res = await mock.get(`${BASE}/inboundPlans/nope`);
  assert.equal(res.status, 404);
  assert.equal(res.json.errors[0].code, "NotFound");
});

// --- full workflow ------------------------------------------------------

/** Drive an async operation to SUCCESS (first poll IN_PROGRESS, second SUCCESS). */
async function settle(operationId) {
  await mock.get(`${BASE}/operations/${operationId}`);
  const done = await mock.get(`${BASE}/operations/${operationId}`);
  assert.equal(done.json.operationStatus, "SUCCESS", `operation ${operationId} should settle to SUCCESS`);
  return done.json;
}

/** Assert a value conforms to a named FBA model definition. */
function conforms(value, name) {
  assert.deepEqual(validate(value, def("fba", name), defs("fba")), [], `${name} should be model-valid`);
}

const BOX_INPUT = {
  contentInformationSource: "BOX_CONTENT_PROVIDED",
  dimensions: { height: 10, length: 12, width: 8, unitOfMeasurement: "IN" },
  weight: { unit: "LB", value: 6 },
  quantity: 1,
  items: [{ msku: "WB-750-SS", quantity: 10, labelOwner: "SELLER", prepOwner: "SELLER" }],
};

test("the whole Send-to-Amazon workflow drives plan → shipment with model-valid projections", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;

  // 1. Packing options
  await settle((await mock.post(`${plan}/packingOptions`, {})).json.operationId);
  const packing = (await mock.get(`${plan}/packingOptions`)).json.packingOptions;
  conforms(packing[0], "PackingOption");
  const packingGroupId = packing[0].packingGroups[0];
  await settle((await mock.post(`${plan}/packingOptions/${packing[0].packingOptionId}/confirmation`, {})).json.operationId);

  // Packing group items/boxes are listable and model-valid.
  const groupItems = (await mock.get(`${plan}/packingGroups/${packingGroupId}/items`)).json.items;
  groupItems.forEach((i) => conforms(i, "Item"));

  // 2. Packing information creates boxes.
  await settle(
    (await mock.post(`${plan}/packingInformation`, {
      packageGroupings: [{ packingGroupId, boxes: [BOX_INPUT] }],
    })).json.operationId
  );
  const planBoxes = (await mock.get(`${plan}/boxes`)).json.boxes;
  assert.equal(planBoxes.length, 1);
  conforms(planBoxes[0], "Box");
  (await mock.get(`${plan}/packingGroups/${packingGroupId}/boxes`)).json.boxes.forEach((b) => conforms(b, "Box"));

  // 3. Placement options create shipments.
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions;
  conforms(placement[0], "PlacementOption");
  const placementOptionId = placement[0].placementOptionId;
  await settle((await mock.post(`${plan}/placementOptions/${placementOptionId}/confirmation`, {})).json.operationId);

  // The plan now surfaces the shipment; getShipment is model-valid and carries a confirmation id.
  const full = (await mock.get(plan)).json;
  conforms(full, "InboundPlan");
  assert.equal(full.shipments.length, 1);
  const shipmentId = full.shipments[0].shipmentId;
  const shipment = `${plan}/shipments/${shipmentId}`;
  const shipped = (await mock.get(shipment)).json;
  conforms(shipped, "Shipment");
  assert.match(shipped.shipmentConfirmationId, /^FBA/);
  (await mock.get(`${shipment}/items`)).json.items.forEach((i) => conforms(i, "Item"));

  // 4. Transportation options
  await settle(
    (await mock.post(`${plan}/transportationOptions`, {
      placementOptionId,
      shipmentTransportationConfigurations: [{ shipmentId, readyToShipWindow: { start: new Date().toISOString() } }],
    })).json.operationId
  );
  const transport = (await mock.get(`${plan}/transportationOptions`)).json.transportationOptions;
  conforms(transport[0], "TransportationOption");
  const transportationOptionId = transport[0].transportationOptionId;
  await settle(
    (await mock.post(`${plan}/transportationOptions/confirmation`, {
      transportationSelections: [{ shipmentId, transportationOptionId }],
    })).json.operationId
  );
  assert.equal((await mock.get(shipment)).json.selectedTransportationOptionId, transportationOptionId);

  // 5. Delivery window options
  await settle((await mock.post(`${shipment}/deliveryWindowOptions`, {})).json.operationId);
  const windows = (await mock.get(`${shipment}/deliveryWindowOptions`)).json.deliveryWindowOptions;
  conforms(windows[0], "DeliveryWindowOption");
  await settle(
    (await mock.post(`${shipment}/deliveryWindowOptions/${windows[0].deliveryWindowOptionId}/confirmation`, {})).json.operationId
  );
  const finalShipment = (await mock.get(shipment)).json;
  conforms(finalShipment, "Shipment");
  assert.equal(finalShipment.selectedDeliveryWindow.deliveryWindowOptionId, windows[0].deliveryWindowOptionId);
});

test("updateInboundPlanName and updateShipmentName rename in place (sync 204)", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const rename = await mock.put(`${BASE}/inboundPlans/${planId}/name`, { name: "Renamed Plan" });
  assert.equal(rename.status, 204);
  assert.equal((await mock.get(`${BASE}/inboundPlans/${planId}`)).json.name, "Renamed Plan");
  assert.equal((await mock.put(`${BASE}/inboundPlans/${planId}/name`, {})).status, 400);
});

test("cancelInboundPlan voids the plan once the operation succeeds", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const cancel = await mock.put(`${BASE}/inboundPlans/${planId}/cancellation`, {});
  assert.equal(cancel.status, 202);
  assert.equal((await mock.get(`${BASE}/inboundPlans/${planId}`)).json.status, "ACTIVE", "not voided until settled");
  await settle(cancel.json.operationId);
  assert.equal((await mock.get(`${BASE}/inboundPlans/${planId}`)).json.status, "VOIDED");
});

test("item labels, compliance, and prep details round-trip through their models", async () => {
  const labels = await mock.post(`${BASE}/items/labels`, {
    marketplaceId: MKT,
    labelType: "STANDARD_FORMAT",
    mskuQuantities: [{ msku: "WB-750-SS", quantity: 10 }],
  });
  assert.equal(labels.status, 200);
  labels.json.documentDownloads.forEach((d) => conforms(d, "DocumentDownload"));

  // Compliance: read defaults, update async, read back the update.
  const compBefore = await mock.get(`${BASE}/items/compliance?marketplaceId=${MKT}&mskus=WB-750-SS`);
  compBefore.json.complianceDetails.forEach((c) => conforms(c, "ComplianceDetail"));
  const compUpdate = await mock.put(`${BASE}/items/compliance?marketplaceId=${MKT}`, {
    msku: "WB-750-SS",
    taxDetails: { declaredValue: { amount: 24.99, code: "USD" } },
  });
  assert.equal(compUpdate.status, 202);
  await settle(compUpdate.json.operationId);
  const compAfter = await mock.get(`${BASE}/items/compliance?marketplaceId=${MKT}&mskus=WB-750-SS`);
  assert.ok(compAfter.json.complianceDetails[0].taxDetails, "the update is reflected on read");

  // Prep details: read defaults, set async, read back.
  const prepBefore = await mock.get(`${BASE}/items/prepDetails?marketplaceId=${MKT}&mskus=WB-750-SS`);
  prepBefore.json.mskuPrepDetails.forEach((p) => conforms(p, "MskuPrepDetail"));
  const prepSet = await mock.post(`${BASE}/items/prepDetails`, {
    marketplaceId: MKT,
    mskuPrepDetails: [{ msku: "WB-750-SS", prepCategory: "NONE", prepTypes: ["ITEM_NO_PREP"] }],
  });
  assert.equal(prepSet.status, 202);
  await settle(prepSet.json.operationId);
});

test("self-ship appointment slots generate (201), list, schedule, and cancel", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;
  // Reach a confirmed shipment quickly.
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions[0];
  await settle((await mock.post(`${plan}/placementOptions/${placement.placementOptionId}/confirmation`, {})).json.operationId);
  const shipmentId = (await mock.get(plan)).json.shipments[0].shipmentId;
  const shipment = `${plan}/shipments/${shipmentId}`;

  const gen = await mock.post(`${shipment}/selfShipAppointmentSlots`, {});
  assert.equal(gen.status, 201, "slot generation returns 201 per the model");
  await settle(gen.json.operationId);
  const avail = (await mock.get(`${shipment}/selfShipAppointmentSlots`)).json.selfShipAppointmentSlotsAvailability;
  conforms(avail, "SelfShipAppointmentSlotsAvailability");
  const slotId = avail.slots[0].slotId;

  const scheduled = await mock.post(`${shipment}/selfShipAppointmentSlots/${slotId}/schedule`, {});
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.json.selfShipAppointmentDetails.appointmentStatus, "SCHEDULED");

  const cancel = await mock.put(`${shipment}/selfShipAppointmentCancellation`, {});
  assert.equal(cancel.status, 202);
  await settle(cancel.json.operationId);
});

test("shipment content-update previews generate, read, and confirm", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions[0];
  await settle((await mock.post(`${plan}/placementOptions/${placement.placementOptionId}/confirmation`, {})).json.operationId);
  const shipmentId = (await mock.get(plan)).json.shipments[0].shipmentId;
  const shipment = `${plan}/shipments/${shipmentId}`;

  const gen = await mock.post(`${shipment}/contentUpdatePreviews`, { boxes: [BOX_INPUT] });
  assert.equal(gen.status, 202);
  await settle(gen.json.operationId);
  const previews = (await mock.get(`${shipment}/contentUpdatePreviews`)).json.contentUpdatePreviews;
  assert.equal(previews.length, 1);
  conforms(previews[0], "ContentUpdatePreview");
  const previewId = previews[0].contentUpdatePreviewId;

  const one = await mock.get(`${shipment}/contentUpdatePreviews/${previewId}`);
  conforms(one.json, "ContentUpdatePreview");

  const confirm = await mock.post(`${shipment}/contentUpdatePreviews/${previewId}/confirmation`, {});
  assert.equal(confirm.status, 202);
  await settle(confirm.json.operationId);
  assert.equal((await mock.get(`${shipment}/contentUpdatePreviews`)).json.contentUpdatePreviews.length, 0);
});

test("shipment source address and tracking details update asynchronously", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions[0];
  await settle((await mock.post(`${plan}/placementOptions/${placement.placementOptionId}/confirmation`, {})).json.operationId);
  const shipmentId = (await mock.get(plan)).json.shipments[0].shipmentId;
  const shipment = `${plan}/shipments/${shipmentId}`;

  const newAddress = { name: "New Origin", addressLine1: "9 Dock Rd", city: "Tacoma", postalCode: "98402", countryCode: "US" };
  const addr = await mock.put(`${shipment}/sourceAddress`, { address: newAddress });
  assert.equal(addr.status, 202);
  await settle(addr.json.operationId);
  const afterAddr = (await mock.get(shipment)).json;
  conforms(afterAddr, "Shipment");
  assert.equal(afterAddr.source.address.city, "Tacoma");

  const track = await mock.put(`${shipment}/trackingDetails`, {
    trackingDetails: { spdTrackingDetail: { spdTrackingItems: [{ boxId: "BX1", trackingId: "1Z999" }] } },
  });
  assert.equal(track.status, 202);
  await settle(track.json.operationId);
});

test("delivery challan document returns a model-valid download", async () => {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions[0];
  await settle((await mock.post(`${plan}/placementOptions/${placement.placementOptionId}/confirmation`, {})).json.operationId);
  const shipmentId = (await mock.get(plan)).json.shipments[0].shipmentId;

  const res = await mock.get(`${plan}/shipments/${shipmentId}/deliveryChallanDocument`);
  assert.equal(res.status, 200);
  conforms(res.json.documentDownload, "DocumentDownload");
});

// --- Fulfillment Inbound v0: getLabels / getBillOfLading -------------------
// These live on the separate v0 base and are addressed by the shipmentConfirmationId that
// confirmPlacementOption mints. Drive a plan to a confirmed shipment, then exercise both.

const V0 = "/fba/inbound/v0";

/** Create a plan, confirm placement, and return its v0 shipmentId (= shipmentConfirmationId). */
async function confirmedShipmentId() {
  const { inboundPlanId: planId } = (await mock.post(`${BASE}/inboundPlans`, NEW_PLAN)).json;
  const plan = `${BASE}/inboundPlans/${planId}`;
  await settle((await mock.post(`${plan}/placementOptions`, {})).json.operationId);
  const placement = (await mock.get(`${plan}/placementOptions`)).json.placementOptions[0];
  await settle((await mock.post(`${plan}/placementOptions/${placement.placementOptionId}/confirmation`, {})).json.operationId);
  const shipmentId = (await mock.get(plan)).json.shipments[0].shipmentId;
  const shipped = (await mock.get(`${plan}/shipments/${shipmentId}`)).json;
  return shipped.shipmentConfirmationId;
}

test("v0 getLabels returns a model-valid download URL for a confirmed shipment", async () => {
  const scid = await confirmedShipmentId();
  const res = await mock.get(`${V0}/shipments/${scid}/labels?PageType=PackageLabel_Letter_2&LabelType=UNIQUE`);
  assert.equal(res.status, 200);
  assert.ok(res.json.payload.DownloadURL.startsWith("http"), "carries a download URL");
  assert.deepEqual(validate(res.json, def("fbaV0", "GetLabelsResponse"), defs("fbaV0")), []);
});

test("v0 getLabels 400s without PageType, without LabelType, and on a bad enum", async () => {
  const scid = await confirmedShipmentId();
  assert.equal((await mock.get(`${V0}/shipments/${scid}/labels?LabelType=UNIQUE`)).status, 400);
  assert.equal((await mock.get(`${V0}/shipments/${scid}/labels?PageType=PackageLabel_Letter_2`)).status, 400);
  assert.equal((await mock.get(`${V0}/shipments/${scid}/labels?PageType=Nope&LabelType=UNIQUE`)).status, 400);
});

test("v0 getLabels 404s for an unknown shipment id", async () => {
  const res = await mock.get(`${V0}/shipments/FBA-does-not-exist/labels?PageType=PackageLabel_Letter_2&LabelType=UNIQUE`);
  assert.equal(res.status, 404);
  assert.equal(res.json.errors[0].code, "NotFound");
});

test("v0 getBillOfLading returns a model-valid download URL for a confirmed shipment", async () => {
  const scid = await confirmedShipmentId();
  const res = await mock.get(`${V0}/shipments/${scid}/billOfLading`);
  assert.equal(res.status, 200);
  assert.ok(res.json.payload.DownloadURL.startsWith("http"));
  assert.deepEqual(validate(res.json, def("fbaV0", "GetBillOfLadingResponse"), defs("fbaV0")), []);
});

test("v0 getBillOfLading 404s for an unknown shipment id", async () => {
  const res = await mock.get(`${V0}/shipments/FBA-nope/billOfLading`);
  assert.equal(res.status, 404);
});

test("an unimplemented v0 operation under the known base is an honest 501", async () => {
  const res = await mock.get(`${V0}/shipments/FBA123`); // getShipments (v0) — not implemented
  assert.equal(res.status, 501);
  assert.equal(res.json.errors[0].code, "NotImplemented");
});

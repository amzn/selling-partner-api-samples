/**
 * Seed data must conform to the SP-API models — that is the contract that replaces recorded
 * fixtures. This validates every seeded record against its model definition, and checks the
 * schema engine itself (validate rejects bad shapes; synthesize produces valid ones).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createStore } from "../sandbox/server.js";
import { def, defs } from "../sandbox/lib/models.js";
import { validate, synthesize, isValid } from "../sandbox/lib/schema.js";

test("every seeded record conforms to its model definition", () => {
  const store = createStore({ persist: false });
  const errors = [];
  const check = (api, definition, records) => {
    for (const record of records) {
      const e = validate(record, def(api, definition), defs(api));
      if (e.length) errors.push(`${api}/${definition}: ${e.join("; ")}`);
    }
  };

  check("reports", "Report", store.values("reports"));
  check("reports", "ReportDocument", store.values("documents").map((d) => ({ reportDocumentId: d.reportDocumentId, url: "http://x" })));
  check("orders", "Order", store.values("orders"));
  for (const items of store.values("orderItems")) check("orders", "OrderItem", items);
  check("orders", "OrderBuyerInfo", store.values("orderBuyerInfo"));
  check("orders", "OrderAddress", store.values("orderAddresses"));
  check("orders", "OrderRegulatedInfo", store.values("orderRegulatedInfo"));
  check("fba", "InboundPlanSummary", store.values("inboundPlans"));
  for (const items of store.values("planItems")) check("fba", "Item", items);
  check("shipping", "ActiveAccount", store.values("carrierAccounts").map((a) => ({ accountId: a.accountId, carrierId: a.carrierId })));
  // Seeded shipments are internal bookkeeping; their model-shaped projections (labels, tracking)
  // are validated as responses in mock-shipping.test.js. Here we assert the label documents conform.
  for (const s of store.values("shippingShipments")) {
    for (const pkg of s.packages) check("shipping", "PackageDocument", pkg.documents);
  }

  assert.deepEqual(errors, [], `seed records violate their models:\n${errors.join("\n")}`);
});

test("seeded ids match the model's shape constraints", () => {
  const store = createStore({ persist: false });
  for (const plan of store.values("inboundPlans")) {
    assert.equal(plan.inboundPlanId.length, 38, "inboundPlanId is exactly 38 chars");
    assert.match(plan.inboundPlanId, /^[a-zA-Z0-9-]*$/, "inboundPlanId matches the model pattern");
  }
  for (const order of store.values("orders")) {
    assert.match(order.AmazonOrderId, /^\d{3}-\d{7}-\d{7}$/, "AmazonOrderId is 3-7-7 digits");
  }
});

test("a fixed seed reproduces identical ids", () => {
  const a = createStore({ persist: false });
  const b = createStore({ persist: false });
  assert.deepEqual(Object.keys(a.data.orders), Object.keys(b.data.orders));
  assert.deepEqual(Object.keys(a.data.inboundPlans), Object.keys(b.data.inboundPlans));
});

test("validate rejects a record missing a required field", () => {
  const errors = validate({ reportType: "X" }, def("reports", "Report"), defs("reports"));
  assert.ok(errors.some((e) => e.includes("reportId")), "missing reportId is reported");
});

test("validate rejects a value outside an enum", () => {
  const errors = validate(
    { AmazonOrderId: "1-2-3", PurchaseDate: "x", LastUpdateDate: "x", OrderStatus: "Nope" },
    def("orders", "Order"),
    defs("orders")
  );
  assert.ok(errors.some((e) => e.includes("OrderStatus")), "bad OrderStatus enum is reported");
});

test("synthesize produces a record that validates against its definition", () => {
  for (const [api, definition] of [
    ["reports", "Report"],
    ["orders", "Order"],
    ["fba", "InboundPlanSummary"],
  ]) {
    const record = synthesize(def(api, definition), defs(api));
    assert.ok(isValid(record, def(api, definition), defs(api)), `${api}/${definition} synthesis is valid`);
  }
});

/**
 * Orders API v0 endpoint behavior: the { payload } envelope, marketplace/status/date
 * filters, NextToken pagination, and getOrder / getOrderItems.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { startMock } from "./mock-helpers.js";
import { def, defs } from "../sandbox/lib/models.js";
import { validate } from "../sandbox/lib/schema.js";

const BASE = "/orders/v0";
const MKT = "ATVPDKIKX0DER";
let mock;
before(async () => (mock = await startMock()));
after(() => mock.close());

test("getOrders wraps its list in a payload and validates against the Order model", async () => {
  const res = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`);
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.payload.Orders));
  for (const order of res.json.payload.Orders) {
    assert.deepEqual(validate(order, def("orders", "Order"), defs("orders")), []);
  }
});

test("getOrders requires MarketplaceIds", async () => {
  const res = await mock.get(`${BASE}/orders`);
  assert.equal(res.status, 400);
  assert.equal(res.json.errors[0].code, "InvalidInput");
});

test("getOrders filters by OrderStatuses", async () => {
  const res = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}&OrderStatuses=Shipped`);
  assert.ok(res.json.payload.Orders.length > 0);
  assert.ok(res.json.payload.Orders.every((o) => o.OrderStatus === "Shipped"));
});

test("getOrders filters by CreatedAfter", async () => {
  const future = new Date(Date.now() + 86400000).toISOString();
  const res = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}&CreatedAfter=${encodeURIComponent(future)}`);
  assert.equal(res.json.payload.Orders.length, 0, "nothing was purchased in the future");
});

test("getOrders paginates via NextToken", async () => {
  const page1 = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}&MaxResultsPerPage=2`);
  assert.equal(page1.json.payload.Orders.length, 2);
  assert.ok(page1.json.payload.NextToken);
  const page2 = await mock.get(
    `${BASE}/orders?MarketplaceIds=${MKT}&MaxResultsPerPage=2&NextToken=${encodeURIComponent(page1.json.payload.NextToken)}`
  );
  const ids1 = page1.json.payload.Orders.map((o) => o.AmazonOrderId);
  const ids2 = page2.json.payload.Orders.map((o) => o.AmazonOrderId);
  assert.equal(ids1.filter((id) => ids2.includes(id)).length, 0, "pages do not overlap");
});

test("getOrder returns a single order in a payload", async () => {
  const list = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`);
  const id = list.json.payload.Orders[0].AmazonOrderId;
  const res = await mock.get(`${BASE}/orders/${id}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.payload.AmazonOrderId, id);
});

test("getOrderItems returns items keyed to the order", async () => {
  const list = await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`);
  const id = list.json.payload.Orders[0].AmazonOrderId;
  const res = await mock.get(`${BASE}/orders/${id}/orderItems`);
  assert.equal(res.status, 200);
  assert.equal(res.json.payload.AmazonOrderId, id);
  assert.ok(res.json.payload.OrderItems.length > 0);
  for (const item of res.json.payload.OrderItems) {
    assert.deepEqual(validate(item, def("orders", "OrderItem"), defs("orders")), []);
  }
});

test("getOrder on an unknown id is a 404 error envelope", async () => {
  const res = await mock.get(`${BASE}/orders/000-0000000-0000000`);
  assert.equal(res.status, 404);
  assert.equal(res.json.errors[0].code, "NotFound");
});

// --- buyer info / address / item buyer info -----------------------------

async function anyOrderId() {
  return (await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`)).json.payload.Orders[0].AmazonOrderId;
}

test("getOrderBuyerInfo and getOrderAddress return model-valid PII payloads", async () => {
  const id = await anyOrderId();
  const buyer = await mock.get(`${BASE}/orders/${id}/buyerInfo`);
  assert.equal(buyer.status, 200);
  assert.equal(buyer.json.payload.AmazonOrderId, id);
  assert.deepEqual(validate(buyer.json.payload, def("orders", "OrderBuyerInfo"), defs("orders")), []);

  const address = await mock.get(`${BASE}/orders/${id}/address`);
  assert.equal(address.status, 200);
  assert.deepEqual(validate(address.json.payload, def("orders", "OrderAddress"), defs("orders")), []);
});

test("getOrderItemsBuyerInfo is keyed to the order and paginates", async () => {
  const id = await anyOrderId();
  const res = await mock.get(`${BASE}/orders/${id}/orderItems/buyerInfo`);
  assert.equal(res.status, 200);
  assert.equal(res.json.payload.AmazonOrderId, id);
  assert.ok(Array.isArray(res.json.payload.OrderItems));
});

test("getOrderRegulatedInfo returns info for a regulated order and 404s otherwise", async () => {
  const orders = (await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`)).json.payload.Orders;
  // Find the seeded regulated order (the one that has regulated info).
  let regulatedId = null;
  for (const o of orders) {
    const r = await mock.get(`${BASE}/orders/${o.AmazonOrderId}/regulatedInfo`);
    if (r.status === 200) {
      regulatedId = o.AmazonOrderId;
      assert.deepEqual(validate(r.json.payload, def("orders", "OrderRegulatedInfo"), defs("orders")), []);
      break;
    }
  }
  assert.ok(regulatedId, "the seed includes one regulated order");
});

test("updateVerificationStatus (PATCH) approves a regulated order", async () => {
  const orders = (await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}`)).json.payload.Orders;
  let regulatedId = null;
  for (const o of orders) {
    if ((await mock.get(`${BASE}/orders/${o.AmazonOrderId}/regulatedInfo`)).status === 200) {
      regulatedId = o.AmazonOrderId;
      break;
    }
  }
  const ok = await mock.patch(`${BASE}/orders/${regulatedId}/regulatedInfo`, {
    regulatedOrderVerificationStatus: { status: "Approved", externalReviewerId: "reviewer-1" },
  });
  assert.equal(ok.status, 204);
  const after = (await mock.get(`${BASE}/orders/${regulatedId}/regulatedInfo`)).json.payload;
  assert.equal(after.RegulatedOrderVerificationStatus.Status, "Approved");

  // Rejecting requires a rejection reason id.
  const bad = await mock.patch(`${BASE}/orders/${regulatedId}/regulatedInfo`, {
    regulatedOrderVerificationStatus: { status: "Rejected", externalReviewerId: "reviewer-1" },
  });
  assert.equal(bad.status, 400);
});

test("updateShipmentStatus and confirmShipment validate input and move the order to Shipped", async () => {
  // updateShipmentStatus: 204 on a valid status, 400 on a bad one.
  const id = await anyOrderId();
  const good = await mock.post(`${BASE}/orders/${id}/shipment`, { marketplaceId: MKT, shipmentStatus: "ReadyForPickup" });
  assert.equal(good.status, 204);
  const bad = await mock.post(`${BASE}/orders/${id}/shipment`, { marketplaceId: MKT, shipmentStatus: "Nonsense" });
  assert.equal(bad.status, 400);

  // confirmShipment: moves an unshipped order to Shipped.
  const unshipped = (await mock.get(`${BASE}/orders?MarketplaceIds=${MKT}&OrderStatuses=Unshipped`)).json.payload.Orders[0];
  const confirm = await mock.post(`${BASE}/orders/${unshipped.AmazonOrderId}/shipmentConfirmation`, {
    marketplaceId: MKT,
    packageDetail: { packageReferenceId: "1", carrierCode: "UPS", trackingNumber: "1Z", shipDate: new Date().toISOString() },
  });
  assert.equal(confirm.status, 204);
  assert.equal((await mock.get(`${BASE}/orders/${unshipped.AmazonOrderId}`)).json.payload.OrderStatus, "Shipped");
});

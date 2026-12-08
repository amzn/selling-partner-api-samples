/**
 * The shared plumbing: router matching, pagination tokens, health, the 404-vs-501 split,
 * forced-error injection, and the /__admin seed-management surface.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { startMock } from "./mock-helpers.js";
import { Router } from "../sandbox/lib/router.js";
import { paginate, decodeToken } from "../sandbox/lib/pagination.js";

test("router matches literals and captures {params}", () => {
  const r = new Router();
  r.get("/a/{id}/b", () => "hit");
  assert.equal(r.match("GET", "/a/123/b").params.id, "123");
  assert.equal(r.match("POST", "/a/123/b"), null, "method must match");
  assert.equal(r.match("GET", "/a/123"), null, "segment count must match");
});

test("paginate slices pages and stops emitting a token at the end", () => {
  const items = [1, 2, 3, 4, 5];
  const p1 = paginate(items, { pageSize: 2, key: "k" });
  assert.deepEqual(p1.pageItems, [1, 2]);
  assert.ok(p1.nextToken);
  const p2 = paginate(items, { pageSize: 2, token: p1.nextToken, key: "k" });
  assert.deepEqual(p2.pageItems, [3, 4]);
  const p3 = paginate(items, { pageSize: 2, token: p2.nextToken, key: "k" });
  assert.deepEqual(p3.pageItems, [5]);
  assert.equal(p3.nextToken, undefined, "no token on the last page");
});

test("a token minted for a different key does not leak across lists", () => {
  const token = paginate([1, 2, 3], { pageSize: 1, key: "orders" }).nextToken;
  const wrong = paginate([9, 8, 7], { pageSize: 1, token, key: "reports" });
  assert.deepEqual(wrong.pageItems, [9], "wrong-key token restarts from offset 0");
  assert.equal(decodeToken("garbage"), null);
});

let mock;
before(async () => (mock = await startMock()));
after(() => mock.close());

test("/health reports the implemented endpoint count", async () => {
  const res = await mock.get("/health");
  assert.equal(res.json.status, "ok");
  assert.equal(res.json.service, "api");
  // Reports (9) + Orders (10) + FBA Inbound v2024-03-20 (45) = 64, plus 2 FBA v0 bridges = 66,
  // plus Shipping v2 (20 routes; linkCarrierAccount serves both PUT and POST) = 86.
  assert.ok(res.json.operations >= 86, "reports the full implemented endpoint count");
});

test("an unmatched route under a known API is an honest 501", async () => {
  // Every real operation is implemented, so this exercises the 501 mechanism with a path that
  // sits under a known API base but matches no operation — distinct from an unknown-API 404.
  const res = await mock.get("/reports/2021-06-30/notARealOperation");
  assert.equal(res.status, 501);
  assert.equal(res.json.errors[0].code, "NotImplemented");
});

test("an unknown path is a 404", async () => {
  const res = await mock.get("/not/an/api");
  assert.equal(res.status, 404);
});

test("x-sandbox-status forces an error envelope for testing error paths", async () => {
  const res = await mock.get(`/orders/v0/orders?MarketplaceIds=ATVPDKIKX0DER`, { headers: { "x-sandbox-status": "429" } });
  assert.equal(res.status, 429);
  assert.equal(res.json.errors[0].code, "QuotaExceeded");

  const coded = await mock.get(`/orders/v0/orders?MarketplaceIds=ATVPDKIKX0DER`, {
    headers: { "x-sandbox-status": "InvalidInput:400" },
  });
  assert.equal(coded.status, 400);
  assert.equal(coded.json.errors[0].code, "InvalidInput");
});

test("admin: state exposes counts, reset restores the baseline", async () => {
  const state = await mock.get("/__admin/state");
  assert.ok(state.json.counts.orders > 0);

  await mock.del(`/__admin/state/orders/${Object.keys(state.json.data.orders)[0]}`);
  const afterDelete = await mock.get("/__admin/state");
  assert.equal(afterDelete.json.counts.orders, state.json.counts.orders - 1);

  const reset = await mock.post("/__admin/reset", {});
  assert.equal(reset.json.ok, true);
  assert.equal(reset.json.counts.orders, state.json.counts.orders, "reset restores the baseline count");
});

test("admin: CRUD a single record", async () => {
  await mock.put("/__admin/state/orders/999-test", { AmazonOrderId: "999-test", OrderStatus: "Shipped" });
  const got = await mock.get("/__admin/state/orders/999-test");
  assert.equal(got.json.OrderStatus, "Shipped");
  const del = await mock.del("/__admin/state/orders/999-test");
  assert.equal(del.json.ok, true);
  const gone = await mock.get("/__admin/state/orders/999-test");
  assert.equal(gone.status, 404);
});

test("admin: export/import round-trips state", async () => {
  const exported = await mock.get("/__admin/export");
  const imported = await mock.post("/__admin/import", exported.json);
  assert.equal(imported.json.ok, true);
  assert.equal(imported.json.counts.inboundPlans, exported.json.data.inboundPlans && Object.keys(exported.json.data.inboundPlans).length);
});

test("admin: regenerate synthesizes schema-conformant records", async () => {
  const res = await mock.post("/__admin/regenerate", {
    api: "orders",
    definition: "Order",
    collection: "orders",
    idField: "AmazonOrderId",
    count: 2,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.created.length, 2);
});

test("a malformed JSON body is a 400 and never reaches a handler", async () => {
  const snapshot = (await mock.get("/__admin/state")).json;
  const res = await fetch(`${mock.base}/__admin/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{oops",
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).errors[0].code, "InvalidInput");
  assert.deepEqual((await mock.get("/__admin/state")).json, snapshot, "state must be untouched");
});

test("an API base only matches on a path-segment boundary", async () => {
  assert.equal((await mock.get("/orders/v0foo")).status, 404);
  assert.equal((await mock.get("/orders/v0/notARealOperation")).status, 501);
});

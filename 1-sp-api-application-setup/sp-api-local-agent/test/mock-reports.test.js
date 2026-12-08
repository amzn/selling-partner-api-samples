/**
 * Reports API 2021-06-30 endpoint behavior: the create → poll → download loop, filters,
 * pagination, and cancel. Responses are also checked against the models where it matters.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { startMock } from "./mock-helpers.js";
import { def, defs } from "../sandbox/lib/models.js";
import { validate } from "../sandbox/lib/schema.js";

const BASE = "/reports/2021-06-30";
let mock;
before(async () => (mock = await startMock()));
after(() => mock.close());

test("createReport returns a reportId and the report starts non-DONE", async () => {
  const res = await mock.post(`${BASE}/reports`, {
    reportType: "GET_MERCHANT_LISTINGS_ALL_DATA",
    marketplaceIds: ["ATVPDKIKX0DER"],
  });
  assert.equal(res.status, 202);
  assert.match(res.json.reportId, /^\d+$/);

  const got = await mock.get(`${BASE}/reports/${res.json.reportId}`);
  assert.notEqual(got.json.processingStatus, "DONE", "a freshly created report must be polled, not instantly DONE");
});

test("createReport rejects a request missing required fields", async () => {
  const res = await mock.post(`${BASE}/reports`, { reportType: "X" });
  assert.equal(res.status, 400);
  assert.equal(res.json.errors[0].code, "InvalidInput");
});

test("getReport advances IN_QUEUE → IN_PROGRESS → DONE and then materializes a document", async () => {
  const { reportId } = (
    await mock.post(`${BASE}/reports`, { reportType: "GET_ORDERS_DATA", marketplaceIds: ["ATVPDKIKX0DER"] })
  ).json;

  const first = await mock.get(`${BASE}/reports/${reportId}`);
  assert.equal(first.json.processingStatus, "IN_PROGRESS");
  const second = await mock.get(`${BASE}/reports/${reportId}`);
  assert.equal(second.json.processingStatus, "DONE");
  assert.ok(second.json.reportDocumentId, "DONE report exposes a reportDocumentId");

  // Every projected report must satisfy the Report model.
  assert.deepEqual(validate(second.json, def("reports", "Report"), defs("reports")), []);
});

test("getReportDocument returns a self-served url the mock can serve as plain text", async () => {
  const { reportId } = (
    await mock.post(`${BASE}/reports`, { reportType: "GET_ORDERS_DATA", marketplaceIds: ["ATVPDKIKX0DER"] })
  ).json;
  await mock.get(`${BASE}/reports/${reportId}`);
  const done = await mock.get(`${BASE}/reports/${reportId}`);

  const doc = await mock.get(`${BASE}/documents/${done.json.reportDocumentId}`);
  assert.equal(doc.status, 200);
  assert.ok(doc.json.url.startsWith("http"), "document has an absolute url");
  assert.equal(doc.json.compressionAlgorithm, undefined, "served uncompressed so the gunzip path is skipped");

  const fetched = await fetch(doc.json.url);
  assert.equal(fetched.status, 200);
  assert.ok((await fetched.text()).includes("report-type"), "document body is served");
});

test("getReports filters by processingStatus and reportType", async () => {
  const done = await mock.get(`${BASE}/reports?processingStatuses=DONE`);
  assert.ok(done.json.reports.length > 0);
  assert.ok(done.json.reports.every((r) => r.processingStatus === "DONE"), "only DONE reports returned");

  const typed = await mock.get(`${BASE}/reports?reportTypes=GET_MERCHANT_LISTINGS_ALL_DATA`);
  assert.ok(typed.json.reports.every((r) => r.reportType === "GET_MERCHANT_LISTINGS_ALL_DATA"));
});

test("getReports paginates with a distinct nextToken per page and none on the last", async () => {
  // Seed enough reports to force more than one page at pageSize=2.
  for (let i = 0; i < 4; i++) {
    await mock.post(`${BASE}/reports`, { reportType: "GET_ORDERS_DATA", marketplaceIds: ["ATVPDKIKX0DER"] });
  }
  const page1 = await mock.get(`${BASE}/reports?pageSize=2`);
  assert.equal(page1.json.reports.length, 2);
  assert.ok(page1.json.nextToken, "first page has a nextToken");

  const page2 = await mock.get(`${BASE}/reports?pageSize=2&nextToken=${encodeURIComponent(page1.json.nextToken)}`);
  assert.notEqual(page2.json.nextToken, page1.json.nextToken, "token changes between pages (no static-token loop)");
  const ids1 = page1.json.reports.map((r) => r.reportId);
  const ids2 = page2.json.reports.map((r) => r.reportId);
  assert.equal(ids1.filter((id) => ids2.includes(id)).length, 0, "pages do not overlap");
});

test("a filtered listing keeps its filter across pages (token carries the query)", async () => {
  // Create several DONE-bound reports of one type, then page through with a filter and only
  // the token on page 2 — every returned report must still match the original filter.
  const type = "GET_LEDGER_SUMMARY_VIEW_DATA";
  for (let i = 0; i < 4; i++) {
    const { reportId } = (await mock.post(`${BASE}/reports`, { reportType: type, marketplaceIds: ["ATVPDKIKX0DER"] })).json;
    await mock.get(`${BASE}/reports/${reportId}`);
    await mock.get(`${BASE}/reports/${reportId}`); // drive to DONE
  }
  const page1 = await mock.get(`${BASE}/reports?reportTypes=${type}&processingStatuses=DONE&pageSize=2`);
  assert.ok(page1.json.nextToken);
  assert.ok(page1.json.reports.every((r) => r.reportType === type && r.processingStatus === "DONE"));
  const page2 = await mock.get(`${BASE}/reports?nextToken=${encodeURIComponent(page1.json.nextToken)}`);
  assert.ok(page2.json.reports.length > 0);
  assert.ok(
    page2.json.reports.every((r) => r.reportType === type && r.processingStatus === "DONE"),
    "page 2 stays within the page-1 filter"
  );
});

test("cancelReport moves a queued report to CANCELLED", async () => {
  const { reportId } = (
    await mock.post(`${BASE}/reports`, { reportType: "GET_ORDERS_DATA", marketplaceIds: ["ATVPDKIKX0DER"] })
  ).json;
  const del = await mock.del(`${BASE}/reports/${reportId}`);
  assert.equal(del.status, 200);
  const got = await mock.get(`${BASE}/reports/${reportId}`);
  assert.equal(got.json.processingStatus, "CANCELLED");
});

test("getReport on an unknown id is a 404 error envelope", async () => {
  const res = await mock.get(`${BASE}/reports/does-not-exist`);
  assert.equal(res.status, 404);
  assert.equal(res.json.errors[0].code, "NotFound");
});

// --- report schedules ---------------------------------------------------

const MKT = "ATVPDKIKX0DER";

test("createReportSchedule validates the period and is idempotent per report type", async () => {
  const bad = await mock.post(`${BASE}/schedules`, {
    reportType: "GET_MERCHANT_LISTINGS_ALL_DATA",
    marketplaceIds: [MKT],
    period: "EVERY_TUESDAY",
  });
  assert.equal(bad.status, 400, "an unsupported ISO period is rejected");

  const created = await mock.post(`${BASE}/schedules`, {
    reportType: "GET_MERCHANT_LISTINGS_ALL_DATA",
    marketplaceIds: [MKT],
    period: "P1D",
  });
  assert.equal(created.status, 201);
  const scheduleId = created.json.reportScheduleId;

  // A second create for the same report type replaces the schedule (same id).
  const again = await mock.post(`${BASE}/schedules`, {
    reportType: "GET_MERCHANT_LISTINGS_ALL_DATA",
    marketplaceIds: [MKT],
    period: "P7D",
  });
  assert.equal(again.json.reportScheduleId, scheduleId);
});

test("getReportSchedules and getReportSchedule return model-valid schedules", async () => {
  await mock.post(`${BASE}/schedules`, { reportType: "GET_FLAT_FILE_OPEN_LISTINGS_DATA", marketplaceIds: [MKT], period: "P1D" });
  const list = await mock.get(`${BASE}/schedules`);
  assert.equal(list.status, 200);
  assert.ok(list.json.reportSchedules.length > 0);
  for (const s of list.json.reportSchedules) {
    assert.deepEqual(validate(s, def("reports", "ReportSchedule"), defs("reports")), []);
  }
  const one = await mock.get(`${BASE}/schedules/${list.json.reportSchedules[0].reportScheduleId}`);
  assert.equal(one.status, 200);
  assert.deepEqual(validate(one.json, def("reports", "ReportSchedule"), defs("reports")), []);
});

test("getReportSchedules filters by reportTypes", async () => {
  await mock.post(`${BASE}/schedules`, { reportType: "GET_FBA_INVENTORY_PLANNING_DATA", marketplaceIds: [MKT], period: "P1D" });
  const res = await mock.get(`${BASE}/schedules?reportTypes=GET_FBA_INVENTORY_PLANNING_DATA`);
  assert.ok(res.json.reportSchedules.length > 0);
  assert.ok(res.json.reportSchedules.every((s) => s.reportType === "GET_FBA_INVENTORY_PLANNING_DATA"));
});

test("cancelReportSchedule deletes the schedule", async () => {
  const created = await mock.post(`${BASE}/schedules`, {
    reportType: "GET_ORDER_REPORT_DATA_SHIPPING",
    marketplaceIds: [MKT],
    period: "P1D",
  });
  const id = created.json.reportScheduleId;
  const del = await mock.del(`${BASE}/schedules/${id}`);
  assert.equal(del.status, 200);
  assert.equal((await mock.get(`${BASE}/schedules/${id}`)).status, 404);
});

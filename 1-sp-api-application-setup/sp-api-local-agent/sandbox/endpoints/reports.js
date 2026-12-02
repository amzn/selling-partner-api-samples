/**
 * Reports API 2021-06-30 — a faithful, stateful mock of the create → poll → download loop.
 *
 * Behavior that matters to a real integration and is reproduced here:
 *   - createReport accepts a report request and returns a reportId; the report starts life
 *     IN_QUEUE, not DONE. A client MUST poll.
 *   - getReport advances the report one lifecycle step per read (IN_QUEUE → IN_PROGRESS →
 *     DONE), deterministically and without any wall-clock sleep, so a poll loop terminates
 *     in a fixed number of reads. When it reaches DONE the mock materializes the report
 *     document it will serve.
 *   - getReportDocument hands back a `url`; the mock serves that url itself (uncompressed),
 *     so the whole download path is exercised end to end against localhost.
 *
 * Response shapes are the model's: CreateReportResponse, GetReportsResponse (reports +
 * nextToken), Report, ReportDocument.
 */

import { json, sendError, text } from "../lib/http.js";
import { paginate, tokenContext } from "../lib/pagination.js";
import { reportDocumentId, reportId } from "../lib/ids.js";
import { US_MARKETPLACE } from "../state/seed.js";

const BASE = "/reports/2021-06-30";

/** The predefined ISO 8601 periods createReportSchedule accepts (model enum). */
const SCHEDULE_PERIODS = new Set([
  "PT5M", "PT15M", "PT30M", "PT1H", "PT2H", "PT4H", "PT8H", "PT12H",
  "P1D", "P2D", "P3D", "PT84H", "P7D", "P14D", "P15D", "P18D", "P30D", "P1M",
]);

/** Project a stored schedule to the ReportSchedule model shape. */
function projectSchedule(s) {
  const out = {
    reportScheduleId: s.reportScheduleId,
    reportType: s.reportType,
    period: s.period,
    marketplaceIds: s.marketplaceIds,
  };
  if (s.reportOptions !== undefined) out.reportOptions = s.reportOptions;
  if (s.nextReportCreationTime !== undefined) out.nextReportCreationTime = s.nextReportCreationTime;
  return out;
}

/** The Report fields the model defines — internal bookkeeping (_reads) never leaks out. */
function projectReport(r) {
  const out = {
    reportId: r.reportId,
    reportType: r.reportType,
    processingStatus: r.processingStatus,
    marketplaceIds: r.marketplaceIds,
    createdTime: r.createdTime,
  };
  for (const k of ["dataStartTime", "dataEndTime", "processingStartTime", "processingEndTime", "reportDocumentId"]) {
    if (r[k] !== undefined) out[k] = r[k];
  }
  return out;
}

/** Read a query value that may arrive as a repeated param (array) or a comma list. */
function asList(value) {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Advance a report one lifecycle step on read; generate its document on reaching DONE. */
function advanceReport(store, report) {
  report._reads = (report._reads || 0) + 1;
  if (report.processingStatus === "IN_QUEUE") {
    report.processingStatus = "IN_PROGRESS";
    report.processingStartTime = new Date().toISOString();
  } else if (report.processingStatus === "IN_PROGRESS") {
    report.processingStatus = "DONE";
    report.processingEndTime = new Date().toISOString();
    if (!report.reportDocumentId) {
      const docId = reportDocumentId(store.rng);
      const content =
        `report-type\t${report.reportType}\n` +
        `generated-at\t${report.processingEndTime}\n` +
        `marketplace\t${(report.marketplaceIds || []).join(",")}\n`;
      store.put("documents", docId, { reportDocumentId: docId, content });
      report.reportDocumentId = docId;
    }
  }
  store.put("reports", report.reportId, report);
  return report;
}

export function registerReports(router, { store }) {
  // POST /reports — createReport. Starts IN_QUEUE; the caller polls getReport.
  router.post(`${BASE}/reports`, ({ res, body }) => {
    const spec = body || {};
    if (!spec.reportType || !Array.isArray(spec.marketplaceIds) || spec.marketplaceIds.length === 0) {
      return sendError(res, 400, "InvalidInput", "reportType and a non-empty marketplaceIds are required.");
    }
    let id;
    do {
      id = reportId(store.rng);
    } while (store.get("reports", id));
    store.put("reports", id, {
      reportId: id,
      reportType: spec.reportType,
      processingStatus: "IN_QUEUE",
      marketplaceIds: spec.marketplaceIds,
      createdTime: new Date().toISOString(),
      ...(spec.dataStartTime ? { dataStartTime: spec.dataStartTime } : {}),
      ...(spec.dataEndTime ? { dataEndTime: spec.dataEndTime } : {}),
      _reads: 0,
    });
    json(res, 202, { reportId: id });
  });

  // GET /reports — getReports, with filters and nextToken pagination.
  router.get(`${BASE}/reports`, ({ res, query }) => {
    // On a follow-up page only nextToken is sent, so the filters come from the token; on the
    // first page they come from the query and are baked into the token for later pages.
    const filters = tokenContext(query.nextToken, "reports") || {
      types: asList(query.reportTypes),
      statuses: asList(query.processingStatuses),
      marketplaces: asList(query.marketplaceIds),
    };
    const types = new Set(filters.types);
    const statuses = new Set(filters.statuses);
    const marketplaces = new Set(filters.marketplaces);

    let reports = store.values("reports").filter((r) => {
      if (types.size && !types.has(r.reportType)) return false;
      if (statuses.size && !statuses.has(r.processingStatus)) return false;
      if (marketplaces.size && !(r.marketplaceIds || []).some((m) => marketplaces.has(m))) return false;
      return true;
    });
    reports.sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));

    const { pageItems, nextToken } = paginate(reports, {
      pageSize: query.pageSize,
      token: query.nextToken,
      key: "reports",
      ctx: filters,
    });
    json(res, 200, { reports: pageItems.map(projectReport), ...(nextToken ? { nextToken } : {}) });
  });

  // GET /reports/{reportId} — getReport; advances lifecycle on each read.
  router.get(`${BASE}/reports/{reportId}`, ({ res, params }) => {
    const report = store.get("reports", params.reportId);
    if (!report) return sendError(res, 404, "NotFound", `No report with id ${params.reportId}.`);
    const terminal = ["DONE", "CANCELLED", "FATAL"].includes(report.processingStatus);
    json(res, 200, projectReport(terminal ? report : advanceReport(store, report)));
  });

  // DELETE /reports/{reportId} — cancelReport. Only queued/in-progress reports can cancel.
  router.delete(`${BASE}/reports/{reportId}`, ({ res, params }) => {
    const report = store.get("reports", params.reportId);
    if (!report) return sendError(res, 404, "NotFound", `No report with id ${params.reportId}.`);
    if (["IN_QUEUE", "IN_PROGRESS"].includes(report.processingStatus)) {
      report.processingStatus = "CANCELLED";
      store.put("reports", report.reportId, report);
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end("{}");
  });

  // GET /documents/{reportDocumentId} — getReportDocument; returns a self-served url.
  router.get(`${BASE}/documents/{reportDocumentId}`, ({ res, params, baseUrl }) => {
    const doc = store.get("documents", params.reportDocumentId);
    if (!doc) return sendError(res, 404, "NotFound", `No document with id ${params.reportDocumentId}.`);
    // No compressionAlgorithm: the document is served as plain text, so the app's gunzip
    // branch is intentionally not taken. url points back at this mock's document server.
    json(res, 200, { reportDocumentId: doc.reportDocumentId, url: `${baseUrl}/_documents/${doc.reportDocumentId}` });
  });

  // GET /_documents/{id} — the mock's own document host (not an SP-API path).
  router.get(`/_documents/{documentId}`, ({ res, params }) => {
    const doc = store.get("documents", params.documentId);
    if (!doc) return text(res, 404, "not found");
    text(res, 200, doc.content, "text/tab-separated-values; charset=utf-8");
  });

  // --- Report schedules -------------------------------------------------

  // POST /schedules — createReportSchedule. Returns the new reportScheduleId.
  router.post(`${BASE}/schedules`, ({ res, body }) => {
    const spec = body || {};
    if (!spec.reportType || !Array.isArray(spec.marketplaceIds) || spec.marketplaceIds.length === 0 || !spec.period) {
      return sendError(res, 400, "InvalidInput", "reportType, marketplaceIds, and period are required.");
    }
    if (!SCHEDULE_PERIODS.has(spec.period)) {
      return sendError(res, 400, "InvalidInput", `period "${spec.period}" is not a supported ISO 8601 period.`);
    }
    // One active schedule per report type (Amazon replaces an existing schedule for the type).
    const existing = store.values("reportSchedules").find((s) => s.reportType === spec.reportType);
    const id = existing ? existing.reportScheduleId : reportId(store.rng);
    store.put("reportSchedules", id, {
      reportScheduleId: id,
      reportType: spec.reportType,
      period: spec.period,
      marketplaceIds: spec.marketplaceIds,
      ...(spec.reportOptions ? { reportOptions: spec.reportOptions } : {}),
      nextReportCreationTime: nextCreationTime(spec.period),
    });
    json(res, 201, { reportScheduleId: id });
  });

  // GET /schedules — getReportSchedules, optionally filtered by reportTypes.
  router.get(`${BASE}/schedules`, ({ res, query }) => {
    const types = new Set(asList(query.reportTypes));
    const reportSchedules = store
      .values("reportSchedules")
      .filter((s) => !types.size || types.has(s.reportType))
      .map(projectSchedule);
    json(res, 200, { reportSchedules });
  });

  // GET /schedules/{reportScheduleId} — getReportSchedule.
  router.get(`${BASE}/schedules/{reportScheduleId}`, ({ res, params }) => {
    const schedule = store.get("reportSchedules", params.reportScheduleId);
    if (!schedule) return sendError(res, 404, "NotFound", `No report schedule with id ${params.reportScheduleId}.`);
    json(res, 200, projectSchedule(schedule));
  });

  // DELETE /schedules/{reportScheduleId} — cancelReportSchedule. 200 with an empty body.
  router.delete(`${BASE}/schedules/{reportScheduleId}`, ({ res, params }) => {
    const schedule = store.get("reportSchedules", params.reportScheduleId);
    if (!schedule) return sendError(res, 404, "NotFound", `No report schedule with id ${params.reportScheduleId}.`);
    store.remove("reportSchedules", params.reportScheduleId);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end("{}");
  });
}

/** A plausible next-run timestamp: "now" plus a coarse bump derived from the period. */
function nextCreationTime(period) {
  const d = new Date();
  const days = { P1D: 1, P2D: 2, P3D: 3, P7D: 7, P14D: 14, P15D: 15, P18D: 18, P30D: 30, P1M: 30 }[period];
  if (days) d.setDate(d.getDate() + days);
  else d.setHours(d.getHours() + 1); // sub-daily periods: next hour is close enough for a mock
  return d.toISOString();
}

export { BASE as REPORTS_BASE };

#!/usr/bin/env node
/**
 * The per-endpoint SP-API mock server.
 *
 * One node:http server (house style from lwa-stub.js) that routes every request to a
 * hand-written, stateful handler for a specific SP-API operation. There is no generic
 * replay engine and no recorded fixtures — behavior is coded per endpoint and data is
 * seeded to conform to the OpenAPI models. Anything not implemented returns an honest 501.
 *
 * Cross-cutting concerns handled here so handlers stay focused:
 *   - /health for the launcher and status line (reports the implemented endpoint count).
 *   - x-sandbox-status: <code> forces an error response, to exercise the app's error paths.
 *   - Optional injected latency (SANDBOX_LATENCY_MS) to mimic network time.
 *   - Body parsing, base-URL derivation (for self-served report documents), and the split
 *     between 404 (unknown path) and 501 (known API, unimplemented operation).
 *
 * Importable: buildServer()/createStore() are exported for tests; the CLI bootstrap only
 * runs when this file is executed directly.
 *
 * Usage: server.js [--port 9120]
 */

import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Router } from "./lib/router.js";
import { json, sendError, readJsonBody } from "./lib/http.js";
import { Store } from "./state/store.js";
import { seed } from "./state/seed.js";
import { registerAll, API_BASES } from "./endpoints/index.js";
import { registerAdmin } from "./admin.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Create a seeded store. Pass { persist: true } to persist to sandbox/.state. */
export function createStore({ persist = false, seedVal } = {}) {
  return new Store({
    seedFn: seed,
    persistPath: persist ? join(HERE, ".state", "resources.json") : null,
    ...(typeof seedVal === "number" ? { seed: seedVal } : {}),
  }).boot();
}

/**
 * Build the node:http server around a store (does NOT call listen). Returns { server,
 * store, operationCount } so tests can listen on an ephemeral port and inspect state.
 */
export function buildServer({ store, port = 9120, latencyMs = 0 } = {}) {
  const apiRouter = new Router();
  registerAll(apiRouter, { store });
  const adminRouter = new Router();
  registerAdmin(adminRouter, { store });

  // Implemented SP-API operations (excludes the internal document host, path "/_...").
  const operationCount = apiRouter.routes.filter((r) => !r.template.startsWith("/_")).length;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      if (pathname === "/health") {
        // pid lets stop-sandbox confirm the process it is about to signal is this server.
        return json(res, 200, { status: "ok", service: "api", port, pid: process.pid, operations: operationCount });
      }

      if (maybeInjectError(req, res)) return;
      if (latencyMs > 0) await sleep(latencyMs);

      // Flatten query: repeated params become arrays, single params stay scalar.
      const query = {};
      for (const key of url.searchParams.keys()) {
        if (key in query) continue;
        const all = url.searchParams.getAll(key);
        query[key] = all.length > 1 ? all : all[0];
      }

      // A body that is not valid JSON is a 400, as SP-API returns. Swallowing it as {} let a
      // typo'd admin import silently wipe and persist an empty state.
      let body;
      if (["POST", "PUT", "PATCH"].includes(req.method)) {
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendError(res, 400, "InvalidInput", err.message);
        }
      }

      const admin = adminRouter.match(req.method, pathname);
      const route = admin || apiRouter.match(req.method, pathname);
      if (route) {
        const baseUrl = `http://${req.headers.host || `localhost:${port}`}`;
        return await route.handler({ req, res, params: route.params, query, body, store, baseUrl });
      }

      // Known API surface but no handler for this method+path → honest 501, not a fake 200.
      if (API_BASES.some((base) => pathname === base || pathname.startsWith(`${base}/`))) {
        return sendError(res, 501, "NotImplemented", `${req.method} ${pathname} is not implemented by this sandbox.`);
      }
      return sendError(res, 404, "NotFound", `No route for ${req.method} ${pathname}.`);
    } catch (err) {
      sendError(res, 500, "InternalError", err?.message || "Unhandled error in sandbox.");
    }
  });

  return { server, store, operationCount };
}

/** If x-sandbox-status is set, turn it into a forced error and return true. */
function maybeInjectError(req, res) {
  const header = req.headers["x-sandbox-status"];
  if (!header) return false;
  // Accept "429" or "CODE:429"; default the code from the status when only a number is given.
  const [maybeCode, maybeStatus] = String(header).split(":");
  const status = Number(maybeStatus || maybeCode);
  if (!Number.isInteger(status) || status < 400) return false;
  const code = maybeStatus
    ? maybeCode
    : { 400: "InvalidInput", 403: "Unauthorized", 404: "NotFound", 429: "QuotaExceeded", 503: "ServiceUnavailable" }[
        status
      ] || "Error";
  sendError(res, status, code, `Forced by x-sandbox-status: ${header}.`);
  return true;
}

// --- CLI bootstrap (only when executed directly) ------------------------

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const argValue = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i > -1 ? args[i + 1] : fallback;
  };
  const port = Number(argValue("--port", process.env.SANDBOX_API_PORT || process.env.REPLAY_MOCK_PORT || 9120));
  const latencyMs = Number(process.env.SANDBOX_LATENCY_MS || 0);
  const store = createStore({ persist: process.env.SANDBOX_PERSIST !== "0" });
  const { server, operationCount } = buildServer({ store, port, latencyMs });

  // Loopback only: the /__admin API is unauthenticated and can rewrite all state.
  const host = process.env.SANDBOX_HOST || "127.0.0.1";
  server.listen(port, host, () => {
    console.log(`[api] per-endpoint SP-API mock listening on http://localhost:${port} (${operationCount} endpoints)`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

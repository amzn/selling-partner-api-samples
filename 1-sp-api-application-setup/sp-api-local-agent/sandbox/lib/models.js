/**
 * Loader for the SP-API OpenAPI (Swagger 2.0) models.
 *
 * The per-endpoint handlers own their behavior, but the *shapes* they return and the
 * *requests* they validate are anchored to Amazon's own models — so a response can never
 * drift from the contract and seed data is conformant by construction. This module reads
 * those model files and exposes their `definitions` and per-operation request/response
 * schemas; schema.js turns a schema + these definitions into validation or synthesis.
 *
 * The models are not vendored — they ship inside the sp-api-dev-mcp npm package, which the
 * developer installs once into sandbox/.cache/spec-cache (see the README; start-sandbox does
 * not fetch it). Resolve from there (or SP_API_MODELS_DIR) so the corpus always matches a
 * real release. Loading is lazy: the servers run without the models, and only
 * /__admin/regenerate and the seed-schema test need them.
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SANDBOX_DIR = join(HERE, "..");

/** The APIs this sandbox implements, mapped to their model file under the corpus root. */
const MODEL_FILES = {
  reports: "reports-api-model/reports_2021-06-30.json",
  orders: "orders-api-model/ordersV0.json",
  fba: "fulfillment-inbound-api-model/fulfillmentInbound_2024-03-20.json",
  fbaV0: "fulfillment-inbound-api-model/fulfillmentInboundV0.json",
  shipping: "shipping-api-model/shippingV2.json",
};

function findModelsDir() {
  const candidates = [];
  if (process.env.SP_API_MODELS_DIR) candidates.push(process.env.SP_API_MODELS_DIR);
  const pkg = "@amazon-sp-api-release/sp-api-dev-mcp";
  candidates.push(join(SANDBOX_DIR, ".cache", "spec-cache", "node_modules", pkg, "bundled-servers", "models"));
  for (const dir of candidates) {
    if (dir && existsSync(dir)) return dir;
  }
  return null;
}

const MODELS_DIR = findModelsDir();
/** @type {Map<string, object>} api key -> parsed model */
const cache = new Map();

/** Load and cache one API's model document. Throws a clear error if the corpus is missing. */
export function getModel(api) {
  if (cache.has(api)) return cache.get(api);
  const rel = MODEL_FILES[api];
  if (!rel) throw new Error(`Unknown API "${api}". Known: ${Object.keys(MODEL_FILES).join(", ")}.`);
  if (!MODELS_DIR) {
    throw new Error(
      "OpenAPI models not found. Expected them under sandbox/.cache/spec-cache " +
        "(npm install --prefix sandbox/.cache/spec-cache @amazon-sp-api-release/sp-api-dev-mcp) " +
        "or at $SP_API_MODELS_DIR."
    );
  }
  const model = JSON.parse(readFileSync(join(MODELS_DIR, rel), "utf8"));
  cache.set(api, model);
  return model;
}

/** The `definitions` block for an API — the reference table schema.js dereferences against. */
export function defs(api) {
  return getModel(api).definitions || {};
}

/** A single named definition schema, e.g. def("orders", "Order"). */
export function def(api, name) {
  return defs(api)[name];
}

/** Locate an operation by operationId, returning { path, method, operation }. */
export function findOperation(api, operationId) {
  const { paths } = getModel(api);
  for (const path of Object.keys(paths)) {
    for (const method of Object.keys(paths[path])) {
      const operation = paths[path][method];
      if (operation && operation.operationId === operationId) {
        return { path, method: method.toUpperCase(), operation };
      }
    }
  }
  return null;
}

/**
 * The response body schema an operation declares for a status code (falling back to the
 * `default`/`200`), or null. Returned unresolved — pass it to schema.js with defs(api).
 */
export function responseSchema(api, operationId, code = "200") {
  const found = findOperation(api, operationId);
  if (!found) return null;
  const responses = found.operation.responses || {};
  const response = responses[code] || responses[String(code)] || responses.default || responses["200"];
  return response ? response.schema || null : null;
}

/** The request body ("in: body") parameter schema for an operation, or null. */
export function bodySchema(api, operationId) {
  const found = findOperation(api, operationId);
  if (!found) return null;
  const bodyParam = (found.operation.parameters || []).find((p) => p.in === "body");
  return bodyParam ? bodyParam.schema || null : null;
}

/** Every operationId defined across the implemented APIs — used for the endpoint count. */
export function allOperationIds() {
  const ids = [];
  for (const api of Object.keys(MODEL_FILES)) {
    const { paths } = getModel(api);
    for (const path of Object.keys(paths)) {
      for (const method of Object.keys(paths[path])) {
        const id = paths[path][method]?.operationId;
        if (id) ids.push(id);
      }
    }
  }
  return ids;
}

export { MODEL_FILES };

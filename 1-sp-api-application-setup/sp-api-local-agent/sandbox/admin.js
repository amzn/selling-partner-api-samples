/**
 * The sandbox admin API (/__admin) — runtime control over seed data, no UI.
 *
 * This is the "capability to manage seed data" the design calls for: inspect the live state,
 * reset to the hand-authored baseline, CRUD individual records, export/import a full
 * snapshot, and regenerate schema-conformant records on demand from the OpenAPI models. It
 * is intentionally unauthenticated and localhost-only — a developer tool, not a public API.
 */

import { json, sendError } from "./lib/http.js";
import { COLLECTIONS } from "./state/store.js";
import { def, defs } from "./lib/models.js";
import { synthesize, validate } from "./lib/schema.js";

/** Per-collection record counts — a quick "what's in here" summary. */
function counts(store) {
  const out = {};
  for (const name of COLLECTIONS) out[name] = store.values(name).length;
  return out;
}

export function registerAdmin(router, { store }) {
  // GET /__admin/state — counts plus the full state snapshot.
  router.get("/__admin/state", ({ res }) => {
    json(res, 200, { counts: counts(store), data: store.snapshot() });
  });

  // POST /__admin/reset — wipe and re-run the hand-authored seeder.
  router.post("/__admin/reset", ({ res }) => {
    store.reset();
    json(res, 200, { ok: true, action: "reset", counts: counts(store) });
  });

  // GET /__admin/export — the full { seed, data } snapshot, suitable for /__admin/import.
  router.get("/__admin/export", ({ res }) => {
    json(res, 200, { seed: store.seed, data: store.snapshot() });
  });

  // POST /__admin/import — replace all state from an exported/edited snapshot.
  router.post("/__admin/import", async ({ res, body }) => {
    store.hydrate(body || {});
    json(res, 200, { ok: true, action: "import", counts: counts(store) });
  });

  // POST /__admin/regenerate — synthesize N schema-conformant records into a collection.
  // Body: { api, definition, collection, count?, idField }.
  router.post("/__admin/regenerate", ({ res, body }) => {
    const { api, definition, collection, idField, count = 3 } = body || {};
    if (!api || !definition || !collection || !idField) {
      return sendError(res, 400, "InvalidInput", "api, definition, collection, and idField are required.");
    }
    if (!COLLECTIONS.includes(collection)) {
      return sendError(res, 400, "InvalidInput", `Unknown collection "${collection}".`);
    }
    const schema = def(api, definition);
    if (!schema) return sendError(res, 400, "InvalidInput", `Unknown definition "${definition}" for api "${api}".`);

    const created = [];
    for (let i = 0; i < Math.min(Number(count) || 0, 100); i++) {
      const record = synthesize(schema, defs(api), store.rng);
      const errors = validate(record, schema, defs(api));
      if (errors.length) {
        return sendError(res, 500, "SynthesisFailed", `Generated record violates ${definition}.`, errors.join("; "));
      }
      const id = record[idField] || `gen-${i}-${Math.floor(store.rng() * 1e9)}`;
      record[idField] = id;
      store.put(collection, id, record);
      created.push(id);
    }
    json(res, 200, { ok: true, action: "regenerate", collection, created });
  });

  // GET /__admin/state/{collection} — list one collection.
  router.get("/__admin/state/{collection}", ({ res, params }) => {
    if (!COLLECTIONS.includes(params.collection)) return sendError(res, 404, "NotFound", "Unknown collection.");
    json(res, 200, store.values(params.collection));
  });

  // GET /__admin/state/{collection}/{id} — one record.
  router.get("/__admin/state/{collection}/{id}", ({ res, params }) => {
    if (!COLLECTIONS.includes(params.collection)) return sendError(res, 404, "NotFound", "Unknown collection.");
    const record = store.get(params.collection, params.id);
    if (record === undefined) return sendError(res, 404, "NotFound", `No ${params.collection}/${params.id}.`);
    json(res, 200, record);
  });

  // PUT /__admin/state/{collection}/{id} — upsert a record.
  router.put("/__admin/state/{collection}/{id}", ({ res, params, body }) => {
    if (!COLLECTIONS.includes(params.collection)) return sendError(res, 404, "NotFound", "Unknown collection.");
    store.put(params.collection, params.id, body);
    json(res, 200, { ok: true, action: "put", collection: params.collection, id: params.id });
  });

  // DELETE /__admin/state/{collection}/{id} — remove a record.
  router.delete("/__admin/state/{collection}/{id}", ({ res, params }) => {
    if (!COLLECTIONS.includes(params.collection)) return sendError(res, 404, "NotFound", "Unknown collection.");
    const removed = store.remove(params.collection, params.id);
    json(res, removed ? 200 : 404, { ok: removed, action: "delete", collection: params.collection, id: params.id });
  });

  return router;
}

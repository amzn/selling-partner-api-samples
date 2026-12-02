/**
 * In-memory resource store for the sandbox, with optional disk persistence.
 *
 * Every stateful thing the mock knows — reports and their poll progress, orders and their
 * items, inbound plans, async operations, packing options — lives here in keyed collections.
 * Handlers read and mutate it; the admin API resets, inspects, and edits it. Ids and any
 * synthesized values come from a *seeded* PRNG (this.rng) so a boot is reproducible.
 *
 * Persistence is opt-in (server.js sets persistPath; tests leave it null). When enabled,
 * mutations are flushed to .state/resources.json so state survives a restart; reset() wipes
 * it and re-runs the seeder for a clean baseline.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { makeRng } from "../lib/ids.js";

/** The fixed set of collections. Kept explicit so export/import shape is stable. */
const COLLECTIONS = [
  // Reports 2021-06-30
  "reports",
  "documents",
  "reportSchedules",
  // Orders v0
  "orders",
  "orderItems",
  "orderBuyerInfo",
  "orderAddresses",
  "orderRegulatedInfo",
  // Fulfillment Inbound v2024-03-20
  "inboundPlans",
  "planItems",
  "operations",
  "packingOptions",
  "packingGroups",
  "placementOptions",
  "shipments",
  "transportationOptions",
  "deliveryWindowOptions",
  "boxes",
  "pallets",
  "contentUpdatePreviews",
  "appointmentSlots",
  "complianceDetails",
  "prepDetails",
  // Shipping v2
  "shippingRates",
  "shippingShipments",
  "carrierAccounts",
  "collectionForms",
  "claims",
];

export class Store {
  /**
   * @param {object} opts
   * @param {number} [opts.seed] PRNG seed; the same seed reproduces the same ids.
   * @param {(store: Store) => void} [opts.seedFn] Seeder invoked by reset()/boot.
   * @param {string|null} [opts.persistPath] File to persist to, or null to stay in-memory.
   */
  constructor({ seed = 20240612, seedFn = null, persistPath = null } = {}) {
    this.seed = seed;
    this.seedFn = seedFn;
    this.persistPath = persistPath;
    this.rng = makeRng(seed);
    this.data = {};
    for (const name of COLLECTIONS) this.data[name] = {};
  }

  /** Load persisted state if present, else seed a fresh baseline. Call once at boot. */
  boot() {
    if (this.persistPath && existsSync(this.persistPath)) {
      try {
        this.hydrate(JSON.parse(readFileSync(this.persistPath, "utf8")));
        return this;
      } catch {
        // A corrupt state file should never wedge the server — fall through to a re-seed.
      }
    }
    this.reset();
    return this;
  }

  /** Clear everything, re-seed the PRNG, re-run the seeder, and persist the baseline. */
  reset() {
    for (const name of COLLECTIONS) this.data[name] = {};
    this.rng = makeRng(this.seed);
    if (this.seedFn) this.seedFn(this);
    this.persist();
    return this;
  }

  // --- collection access -------------------------------------------------

  collection(name) {
    if (!this.data[name]) throw new Error(`Unknown collection "${name}"`);
    return this.data[name];
  }

  get(name, id) {
    return this.collection(name)[id];
  }

  values(name) {
    return Object.values(this.collection(name));
  }

  put(name, id, value) {
    this.collection(name)[id] = value;
    this.persist();
    return value;
  }

  remove(name, id) {
    const existed = id in this.collection(name);
    delete this.collection(name)[id];
    if (existed) this.persist();
    return existed;
  }

  // --- persistence & transfer -------------------------------------------

  persist() {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    writeFileSync(this.persistPath, JSON.stringify({ seed: this.seed, data: this.data }, null, 2));
  }

  /** A deep copy of the collections — the /__admin/state and export payload. */
  snapshot() {
    return JSON.parse(JSON.stringify(this.data));
  }

  /** Replace all collections from an exported/edited snapshot ({data} or bare collections). */
  hydrate(payload) {
    const incoming = payload?.data || payload || {};
    for (const name of COLLECTIONS) this.data[name] = incoming[name] || {};
    if (typeof payload?.seed === "number") this.seed = payload.seed;
    this.persist();
    return this;
  }
}

export { COLLECTIONS };

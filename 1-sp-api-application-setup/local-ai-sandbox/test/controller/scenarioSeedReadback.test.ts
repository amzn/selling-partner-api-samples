import { describe, it, expect, beforeEach } from "vitest";
import { Api, Context } from "../../src/database/Context.js";
import { seedScenarioById, __resetScenarioCacheForTests, SCENARIO_SELLER_ID } from "../../src/controller/scenariosController.js";
import { asListingDoc, deriveStatus, ledgerFromFulfillmentAttribute, listingKey } from "../../src/operation/listingsItemModel.js";

/**
 * Scenario fixtures are written with engine.put() under the id the fixture
 * declares, while the operation handlers look their records up under the key
 * *they* derive. When the two disagree the scenario seeds successfully and then
 * reads back as empty, which is invisible until someone walks the track.
 *
 * The key is only half of it: a fixture can land under the right key and still
 * be unreadable because its *body* is shaped wrong. Listings keep product data
 * under `attributes` and live MFN stock in `mfnAvailability`, and asListingDoc
 * defaults both when they are absent — so a fixture with product data at the top
 * level stores fine and derives no name, no offer and no stock.
 *
 * These tests pin both halves: the key for every namespace whose key is derived
 * rather than literal, and the derived response for the seeded listing.
 */
describe("scenario seed readback", () => {
  beforeEach(() => {
    __resetScenarioCacheForTests();
    Context.instance.clear();
  });

  it("seeds launch-a-product", () => {
    const result = seedScenarioById("launch-a-product");
    expect(result).toBeDefined();
    expect(result?.seedCount).toBeGreaterThan(0);
  });

  it("stores the seeded listing where getListingsItem looks for it", () => {
    seedScenarioById("launch-a-product");

    const stored = Context.instance.engine.find(Api.LISTINGS, {});
    expect(stored.length).toBeGreaterThan(0);

    // Every seeded listing must carry the sellerId its key is built from, and
    // must live under listingKey(sellerId, sku) — the key getListingsItem and
    // patchListingsItem resolve.
    for (const doc of stored) {
      const record = doc as Record<string, unknown>;
      const sellerId = record.sellerId;
      const sku = record.sku;

      expect(typeof sellerId, `seeded listing ${String(record._key)} needs a sellerId`).toBe("string");
      expect(typeof sku, `seeded listing ${String(record._key)} needs a sku`).toBe("string");

      const expectedKey = listingKey(sellerId as string, sku as string);
      expect(record._key).toBe(expectedKey);
      expect(Context.instance.engine.get(Api.LISTINGS, expectedKey)).toBeDefined();
    }
  });

  it("stores the seeded listing in the shape the handlers read", () => {
    seedScenarioById("launch-a-product");

    const record = Context.instance.engine.get(Api.LISTINGS, listingKey(SCENARIO_SELLER_ID, "LAUNCH-SKU-001"));
    expect(record).toBeDefined();

    const doc = asListingDoc(record as Record<string, unknown>);

    // Product data must live under `attributes`; at the top level asListingDoc
    // defaults it to {} and the listing derives no name and no offer.
    expect(Object.keys(doc.attributes)).toEqual(expect.arrayContaining(["item_name", "purchasable_offer", "fulfillment_availability"]));
    expect(doc.marketplaceId).not.toBe("");

    // The live MFN ledger is its own field, and must match what a real
    // putListingsItem would have derived from the submitted attribute.
    expect(doc.mfnAvailability).toEqual(ledgerFromFulfillmentAttribute(doc.attributes));
    expect(doc.mfnAvailability.length).toBeGreaterThan(0);

    // The ledger is MERCHANT-fulfilled stock only. Amazon-fulfilled channels are
    // stocked through the inventory API, so an AMAZON_* entry here is counted on
    // top of the quantity the inventory partition already reports for the same
    // channel — a silent overstatement, invisible in the response because an FBA
    // channel echoes no quantity. Asserting agreement with
    // ledgerFromFulfillmentAttribute alone does not catch it: a quantity on the
    // FBA attribute row puts the channel in both the row and the derived ledger,
    // so the two agree and are both wrong.
    const fbaRows = (doc.attributes.fulfillment_availability as { fulfillment_channel_code?: string; quantity?: unknown }[]).filter((row) =>
      row.fulfillment_channel_code?.startsWith("AMAZON_"),
    );
    expect(fbaRows.length, "launch-a-product declares an FBA channel, so this guard must be exercised").toBeGreaterThan(0);
    for (const row of fbaRows) {
      expect(row.quantity, `${String(row.fulfillment_channel_code)} is an FBA enablement row and carries no quantity`).toBeUndefined();
    }
    expect(doc.mfnAvailability.map((e) => e.fulfillmentChannelCode).filter((code) => code.startsWith("AMAZON_"))).toEqual([]);

    // The payoff: an offer plus stock makes the listing BUYABLE. Before the
    // fixture nested its attributes this was DISCOVERABLE only, which is what a
    // key-level assertion alone could not catch.
    expect(deriveStatus(doc)).toEqual(expect.arrayContaining(["BUYABLE", "DISCOVERABLE"]));
  });

  it("seeds fixtures without firing data triggers", () => {
    seedScenarioById("launch-a-product");

    // The launch-a-product fixture declares 45 fulfillable units alongside two
    // pending orders. Seeding must not run the inventory-deduction trigger, or
    // the snapshot double-applies and the seeded quantity silently drops.
    const inventory = Context.instance.engine.get(Api.INVENTORY, "LAUNCH-SKU-001");
    expect(inventory).toBeDefined();
    expect(inventory?.fulfillableQuantity).toBe(45);
    expect(inventory?.totalQuantity).toBe(50);
  });

  it("stores the seeded FBA inventory under its sellerSku", () => {
    seedScenarioById("launch-a-product");

    const stored = Context.instance.engine.find(Api.INVENTORY, {});
    expect(stored.length).toBeGreaterThan(0);

    for (const doc of stored) {
      const record = doc as Record<string, unknown>;
      expect(typeof record.sellerSku).toBe("string");
      expect(record._key).toBe(record.sellerSku);
    }
  });
});

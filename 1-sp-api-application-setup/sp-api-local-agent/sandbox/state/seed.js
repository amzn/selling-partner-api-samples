/**
 * The baseline dataset the sandbox boots with.
 *
 * Per the design, seed data does NOT come from recorded fixtures — it is hand-authored to be
 * realistic and, above all, to conform to the SP-API models. Tests validate every seeded
 * record against its model definition, so this file cannot drift from the contract. The
 * admin API can wipe and regenerate on top of this baseline at runtime.
 *
 * Ids and opaque tokens are drawn from store.rng (seeded) so a boot is reproducible.
 * Timestamps are relative to "now" so the app's default "last 30 days" windows return data.
 */

import { amazonOrderId, inboundPlanId, reportDocumentId, reportId, token, trackingId } from "../lib/ids.js";

const US_MARKETPLACE = "ATVPDKIKX0DER";

/** ISO timestamp `days`/`hours` before now (negative = future). */
function ago({ days = 0, hours = 0 } = {}) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(d.getHours() - hours);
  return d.toISOString();
}

// --- Reports ------------------------------------------------------------

function seedReports(store) {
  const rng = store.rng;

  /** A DONE report plus the document it points at. */
  const done = (reportType, rows) => {
    const id = reportId(rng);
    const docId = reportDocumentId(rng);
    const header = Object.keys(rows[0]);
    const content =
      header.join("\t") + "\n" + rows.map((r) => header.map((h) => r[h]).join("\t")).join("\n") + "\n";
    store.put("documents", docId, { reportDocumentId: docId, content });
    store.put("reports", id, {
      reportId: id,
      reportType,
      processingStatus: "DONE",
      marketplaceIds: [US_MARKETPLACE],
      createdTime: ago({ days: 2 }),
      processingStartTime: ago({ days: 2 }),
      processingEndTime: ago({ days: 2 }),
      dataStartTime: ago({ days: 9 }),
      dataEndTime: ago({ days: 2 }),
      reportDocumentId: docId,
      _reads: 0,
    });
  };

  done("GET_MERCHANT_LISTINGS_ALL_DATA", [
    { "item-name": "Stainless Water Bottle 750ml", "seller-sku": "WB-750-SS", price: "24.99", quantity: "142" },
    { "item-name": "Bamboo Cutting Board", "seller-sku": "BCB-01", price: "18.50", quantity: "63" },
    { "item-name": "Ceramic Pour-Over Dripper", "seller-sku": "CPD-02", price: "31.00", quantity: "48" },
  ]);
  done("GET_FLAT_FILE_OPEN_LISTINGS_DATA", [
    { sku: "WB-750-SS", price: "24.99", quantity: "142" },
    { sku: "BCB-01", price: "18.50", quantity: "63" },
  ]);

  // A report that is still being generated — a getReport poll will advance it to DONE.
  const queuedId = reportId(rng);
  store.put("reports", queuedId, {
    reportId: queuedId,
    reportType: "GET_FBA_INVENTORY_PLANNING_DATA",
    processingStatus: "IN_QUEUE",
    marketplaceIds: [US_MARKETPLACE],
    createdTime: ago({ hours: 1 }),
    dataStartTime: ago({ days: 30 }),
    dataEndTime: ago({ hours: 1 }),
    _reads: 0,
  });

  const inProgressId = reportId(rng);
  store.put("reports", inProgressId, {
    reportId: inProgressId,
    reportType: "GET_ORDER_REPORT_DATA_SHIPPING",
    processingStatus: "IN_PROGRESS",
    marketplaceIds: [US_MARKETPLACE],
    createdTime: ago({ hours: 3 }),
    processingStartTime: ago({ hours: 2 }),
    dataStartTime: ago({ days: 7 }),
    dataEndTime: ago({ hours: 3 }),
    _reads: 0,
  });
}

// --- Orders -------------------------------------------------------------

function seedOrders(store) {
  const rng = store.rng;

  const make = ({ status, purchaseDaysAgo, items, shipped = 0, regulated = false }) => {
    const id = amazonOrderId(rng);
    const unitTotal = items.reduce((sum, it) => sum + it.price * it.qty, 0);
    store.put("orders", id, {
      AmazonOrderId: id,
      PurchaseDate: ago({ days: purchaseDaysAgo }),
      LastUpdateDate: ago({ days: Math.max(0, purchaseDaysAgo - 1) }),
      OrderStatus: status,
      FulfillmentChannel: "MFN",
      SalesChannel: "Amazon.com",
      MarketplaceId: US_MARKETPLACE,
      OrderTotal: { CurrencyCode: "USD", Amount: unitTotal.toFixed(2) },
      NumberOfItemsShipped: shipped,
      NumberOfItemsUnshipped: items.reduce((n, it) => n + it.qty, 0) - shipped,
      PaymentMethod: "Other",
      ShipmentServiceLevelCategory: "Standard",
      OrderType: "StandardOrder",
      IsPrime: false,
      IsBusinessOrder: false,
    });
    store.put(
      "orderItems",
      id,
      items.map((it) => ({
        ASIN: it.asin,
        OrderItemId: String(Math.floor(rng() * 1e13)),
        SellerSKU: it.sku,
        Title: it.title,
        QuantityOrdered: it.qty,
        QuantityShipped: 0,
        ItemPrice: { CurrencyCode: "USD", Amount: (it.price * it.qty).toFixed(2) },
      }))
    );

    // Buyer info and the shipping address are separate SP-API calls (they carry PII, so a
    // real integration fetches them behind an RDT). The mock seeds anonymized values that
    // satisfy the OrderBuyerInfo / OrderAddress models.
    store.put("orderBuyerInfo", id, {
      AmazonOrderId: id,
      BuyerEmail: `${id.replace(/-/g, "")}@marketplace.amazon.com`,
      BuyerName: "Amazon Customer",
    });
    store.put("orderAddresses", id, {
      AmazonOrderId: id,
      ShippingAddress: {
        Name: "Amazon Customer",
        City: "Seattle",
        StateOrRegion: "WA",
        PostalCode: "98109",
        CountryCode: "US",
        AddressType: "Residential",
      },
    });

    // A regulated order (e.g. a pesticide or supplement) needs merchant verification before
    // it can ship. Only seeded for orders flagged regulated; others 404 on getOrderRegulatedInfo.
    if (regulated) {
      store.put("orderRegulatedInfo", id, {
        AmazonOrderId: id,
        RegulatedInformation: {
          Fields: [
            { FieldId: "rx_number", FieldLabel: "Prescription Number", FieldType: "Text", FieldValue: "RX-4831207" },
            { FieldId: "prescriber", FieldLabel: "Prescriber Name", FieldType: "Text", FieldValue: "Dr. A. Rivera" },
          ],
        },
        RequiresDosageLabel: false,
        RegulatedOrderVerificationStatus: {
          Status: "Pending",
          RequiresMerchantAction: true,
          ValidRejectionReasons: [
            { RejectionReasonId: "MissingPrescription", RejectionReasonDescription: "The prescription is missing or illegible." },
          ],
        },
      });
    }
  };

  make({
    status: "Unshipped",
    purchaseDaysAgo: 1,
    items: [{ asin: "B0WATER750", sku: "WB-750-SS", title: "Stainless Water Bottle 750ml", qty: 2, price: 24.99 }],
  });
  make({
    status: "Unshipped",
    purchaseDaysAgo: 2,
    regulated: true,
    items: [{ asin: "B0BAMBOO01", sku: "BCB-01", title: "Bamboo Cutting Board", qty: 1, price: 18.5 }],
  });
  make({
    status: "PartiallyShipped",
    purchaseDaysAgo: 4,
    shipped: 1,
    items: [
      { asin: "B0POUR0002", sku: "CPD-02", title: "Ceramic Pour-Over Dripper", qty: 1, price: 31.0 },
      { asin: "B0FILTER03", sku: "PF-100", title: "Paper Filters (100 ct)", qty: 1, price: 7.25 },
    ],
  });
  make({
    status: "Shipped",
    purchaseDaysAgo: 8,
    shipped: 3,
    items: [{ asin: "B0WATER750", sku: "WB-750-SS", title: "Stainless Water Bottle 750ml", qty: 3, price: 24.99 }],
  });
  make({
    status: "PendingAvailability",
    purchaseDaysAgo: 0,
    items: [{ asin: "B0PREORD09", sku: "NEW-09", title: "Insulated Tumbler (Pre-order)", qty: 1, price: 29.95 }],
  });
  make({
    status: "Canceled",
    purchaseDaysAgo: 12,
    items: [{ asin: "B0BAMBOO01", sku: "BCB-01", title: "Bamboo Cutting Board", qty: 1, price: 18.5 }],
  });
}

// --- FBA inbound plans --------------------------------------------------

function sellerSourceAddress() {
  return {
    name: "Acme Fulfillment",
    companyName: "Acme Retail LLC",
    addressLine1: "500 Logistics Way",
    city: "Reno",
    stateOrProvinceCode: "NV",
    postalCode: "89501",
    countryCode: "US",
    phoneNumber: "+1-775-555-0142",
  };
}

function seedInboundPlans(store) {
  const rng = store.rng;

  const make = ({ status, name, items }) => {
    const id = inboundPlanId(rng);
    store.put("inboundPlans", id, {
      inboundPlanId: id,
      name,
      status,
      marketplaceIds: [US_MARKETPLACE],
      sourceAddress: sellerSourceAddress(),
      createdAt: ago({ days: 5 }),
      lastUpdatedAt: ago({ days: 1 }),
    });
    store.put(
      "planItems",
      id,
      items.map((it) => ({
        msku: it.msku,
        asin: it.asin,
        fnsku: it.fnsku,
        labelOwner: "SELLER",
        prepInstructions: [{ prepType: "ITEM_NO_PREP", prepOwner: "SELLER" }],
        quantity: it.quantity,
      }))
    );
  };

  make({
    status: "ACTIVE",
    name: "Replenishment — Water Bottles",
    items: [{ msku: "WB-750-SS", asin: "B0WATER750", fnsku: "X000WB750S", quantity: 120 }],
  });
  make({
    status: "ACTIVE",
    name: "Kitchen Restock",
    items: [
      { msku: "BCB-01", asin: "B0BAMBOO01", fnsku: "X000BCB01A", quantity: 60 },
      { msku: "CPD-02", asin: "B0POUR0002", fnsku: "X000CPD02B", quantity: 40 },
    ],
  });
  make({
    status: "SHIPPED",
    name: "Q2 Bulk Shipment",
    items: [{ msku: "PF-100", asin: "B0FILTER03", fnsku: "X000PF100C", quantity: 500 }],
  });
  make({
    status: "VOIDED",
    name: "Cancelled Test Plan",
    items: [{ msku: "NEW-09", asin: "B0PREORD09", fnsku: "X000NEW09D", quantity: 10 }],
  });
}

// --- Shipping v2 --------------------------------------------------------

function seedShipping(store) {
  const rng = store.rng;

  // A linked carrier account, so getCarrierAccounts returns something on boot.
  const accountId = token(rng, 20);
  store.put("carrierAccounts", accountId, {
    accountId,
    carrierId: "UPS",
    carrierAccountType: "SHIPPER_ACCOUNT",
    registrationStatus: "ACTIVE",
  });

  // A shipping label's documents — a recognizable base64 blob, not a real PDF.
  const documents = () => [
    { type: "LABEL", format: "PDF", contents: Buffer.from("MOCK LABEL PDF — Amazon Shipping sandbox", "utf8").toString("base64") },
  ];

  const shipFrom = {
    name: "Acme Fulfillment",
    addressLine1: "500 Logistics Way",
    city: "Reno",
    stateOrRegion: "NV",
    postalCode: "89501",
    countryCode: "US",
    phoneNumber: "+1-775-555-0142",
  };
  const shipTo = {
    name: "Amazon Customer",
    addressLine1: "410 Terry Ave N",
    city: "Seattle",
    stateOrRegion: "WA",
    postalCode: "98109",
    countryCode: "US",
  };

  // Two purchased-but-unmanifested shipments on different carriers, so getUnmanifestedShipments
  // and generateCollectionForm have real state. One is fresh (PreTransit); one is mid-transit.
  const make = ({ carrierId, carrierName, serviceId, serviceName, charge, trackStep, daysAgo }) => {
    const shipmentId = token(rng, 30);
    const purchasedAt = ago({ days: daysAgo });
    const deliverBy = ago({ days: -3 });
    store.put("shippingShipments", shipmentId, {
      shipmentId,
      carrierId,
      carrierName,
      serviceId,
      serviceName,
      totalCharge: { value: charge, unit: "USD" },
      promise: {
        pickupWindow: { start: purchasedAt, end: purchasedAt },
        deliveryWindow: { start: deliverBy, end: deliverBy },
      },
      status: "PURCHASED",
      manifested: false,
      collectionFormId: null,
      shipTo,
      shipFrom,
      packages: [{ packageClientReferenceId: "1", trackingId: trackingId(rng), documents: documents() }],
      trackingId: null, // set below from the package
      purchasedAt,
      _trackStep: trackStep,
    });
    const s = store.get("shippingShipments", shipmentId);
    s.trackingId = s.packages[0].trackingId;
    store.put("shippingShipments", shipmentId, s);
  };

  make({ carrierId: "AMZN_US", carrierName: "Amazon Shipping", serviceId: "AMZN_US_PREMIUM", serviceName: "Amazon Shipping Premium", charge: 8.49, trackStep: 0, daysAgo: 0 });
  make({ carrierId: "UPS", carrierName: "United Parcel Service", serviceId: "UPS_GROUND", serviceName: "UPS Ground", charge: 11.75, trackStep: 3, daysAgo: 2 });
}

/** Seed all implemented APIs. Called by Store.reset(). */
export function seed(store) {
  seedReports(store);
  seedOrders(store);
  seedInboundPlans(store);
  seedShipping(store);
}

export { US_MARKETPLACE };

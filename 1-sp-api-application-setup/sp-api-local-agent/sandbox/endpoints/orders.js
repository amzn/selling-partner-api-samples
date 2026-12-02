/**
 * Orders API v0 — a read-only, stateful mock of getOrders / getOrder / getOrderItems.
 *
 * The one behavior worth getting right here is the response envelope and the filters an
 * order-sync integration actually sends: getOrders wraps its list in { payload: { Orders,
 * NextToken, … } }, and callers filter by MarketplaceIds, OrderStatuses, and a CreatedAfter
 * window. Those filters and NextToken pagination are honored server-side so the consuming
 * app does not have to post-filter (the reason the app's client-side workarounds can go).
 */

import { json, sendError } from "../lib/http.js";
import { paginate, tokenContext } from "../lib/pagination.js";

const BASE = "/orders/v0";

/** Read a query value that may arrive as a repeated param (array) or a comma list. */
function asList(value) {
  if (value === undefined) return [];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  return parts.map((s) => s.trim()).filter(Boolean);
}

export function registerOrders(router, { store }) {
  // GET /orders/v0/orders — getOrders, with marketplace/status/date filters + NextToken.
  router.get(`${BASE}/orders`, ({ res, query }) => {
    // A follow-up page carries only NextToken (per Amazon); the first page requires
    // MarketplaceIds. Filters come from the token on later pages, from the query on the first.
    if (!query.MarketplaceIds && !query.NextToken) {
      return sendError(res, 400, "InvalidInput", "MarketplaceIds is a required request parameter.");
    }
    const filters = tokenContext(query.NextToken, "orders") || {
      marketplaces: asList(query.MarketplaceIds),
      statuses: asList(query.OrderStatuses),
      createdAfter: query.CreatedAfter ? Date.parse(query.CreatedAfter) : null,
      createdBefore: query.CreatedBefore ? Date.parse(query.CreatedBefore) : null,
      lastUpdatedAfter: query.LastUpdatedAfter ? Date.parse(query.LastUpdatedAfter) : null,
    };
    const marketplaces = new Set(filters.marketplaces);
    const statuses = new Set(filters.statuses);
    const { createdAfter, createdBefore, lastUpdatedAfter } = filters;

    let orders = store.values("orders").filter((o) => {
      if (marketplaces.size && !marketplaces.has(o.MarketplaceId)) return false;
      if (statuses.size && !statuses.has(o.OrderStatus)) return false;
      if (createdAfter !== null && Date.parse(o.PurchaseDate) < createdAfter) return false;
      if (createdBefore !== null && Date.parse(o.PurchaseDate) > createdBefore) return false;
      if (lastUpdatedAfter !== null && Date.parse(o.LastUpdateDate) < lastUpdatedAfter) return false;
      return true;
    });
    orders.sort((a, b) => String(b.PurchaseDate).localeCompare(String(a.PurchaseDate)));

    const { pageItems, nextToken } = paginate(orders, {
      pageSize: query.MaxResultsPerPage,
      token: query.NextToken,
      key: "orders",
      ctx: filters,
    });
    const payload = { Orders: pageItems, CreatedBefore: new Date().toISOString() };
    if (nextToken) payload.NextToken = nextToken;
    json(res, 200, { payload });
  });

  // GET /orders/v0/orders/{orderId} — getOrder.
  router.get(`${BASE}/orders/{orderId}`, ({ res, params }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    json(res, 200, { payload: order });
  });

  // GET /orders/v0/orders/{orderId}/orderItems — getOrderItems.
  router.get(`${BASE}/orders/{orderId}/orderItems`, ({ res, params, query }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    const items = store.get("orderItems", params.orderId) || [];
    const { pageItems, nextToken } = paginate(items, {
      pageSize: query.MaxResultsPerPage || 100,
      token: query.NextToken,
      key: `orderItems:${params.orderId}`,
    });
    const payload = { AmazonOrderId: params.orderId, OrderItems: pageItems };
    if (nextToken) payload.NextToken = nextToken;
    json(res, 200, { payload });
  });

  // GET /orders/v0/orders/{orderId}/buyerInfo — getOrderBuyerInfo (PII; RDT in production).
  router.get(`${BASE}/orders/{orderId}/buyerInfo`, ({ res, params }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    const info = store.get("orderBuyerInfo", params.orderId) || { AmazonOrderId: params.orderId };
    json(res, 200, { payload: info });
  });

  // GET /orders/v0/orders/{orderId}/address — getOrderAddress (shipping address; PII).
  router.get(`${BASE}/orders/{orderId}/address`, ({ res, params }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    const address = store.get("orderAddresses", params.orderId) || { AmazonOrderId: params.orderId };
    json(res, 200, { payload: address });
  });

  // GET /orders/v0/orders/{orderId}/orderItems/buyerInfo — getOrderItemsBuyerInfo.
  router.get(`${BASE}/orders/{orderId}/orderItems/buyerInfo`, ({ res, params, query }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    const items = store.get("orderItems", params.orderId) || [];
    // Buyer info is per line item, keyed by OrderItemId; the mock's non-PII orders carry no
    // gift/custom info, so each entry is just the item id (the one required field).
    const buyerItems = items.map((it) => ({ OrderItemId: it.OrderItemId }));
    const { pageItems, nextToken } = paginate(buyerItems, {
      pageSize: query.MaxResultsPerPage || 100,
      token: query.NextToken,
      key: `orderItemsBuyerInfo:${params.orderId}`,
    });
    const payload = { AmazonOrderId: params.orderId, OrderItems: pageItems };
    if (nextToken) payload.NextToken = nextToken;
    json(res, 200, { payload });
  });

  // GET /orders/v0/orders/{orderId}/regulatedInfo — getOrderRegulatedInfo.
  router.get(`${BASE}/orders/{orderId}/regulatedInfo`, ({ res, params }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    const info = store.get("orderRegulatedInfo", params.orderId);
    if (!info) return sendError(res, 404, "NotFound", `Order ${params.orderId} has no regulated information.`);
    json(res, 200, { payload: info });
  });

  // PATCH /orders/v0/orders/{orderId}/regulatedInfo — updateVerificationStatus. 204, no body.
  router.patch(`${BASE}/orders/{orderId}/regulatedInfo`, ({ res, params, body }) => {
    const info = store.get("orderRegulatedInfo", params.orderId);
    if (!info) return sendError(res, 404, "NotFound", `Order ${params.orderId} has no regulated information.`);
    const update = body?.regulatedOrderVerificationStatus;
    if (!update || !update.status || !update.externalReviewerId) {
      return sendError(res, 400, "InvalidInput", "regulatedOrderVerificationStatus.status and externalReviewerId are required.");
    }
    if (!VERIFICATION_STATUSES.has(update.status)) {
      return sendError(res, 400, "InvalidInput", `status "${update.status}" is not a valid VerificationStatus.`);
    }
    if (update.status === "Rejected" && !update.rejectionReasonId) {
      return sendError(res, 400, "InvalidInput", "rejectionReasonId is required when status is Rejected.");
    }
    const vs = info.RegulatedOrderVerificationStatus;
    vs.Status = update.status;
    vs.RequiresMerchantAction = update.status === "Pending";
    vs.ExternalReviewerId = update.externalReviewerId;
    vs.ReviewDate = new Date().toISOString();
    if (update.status === "Rejected") {
      const reason = (vs.ValidRejectionReasons || []).find((r) => r.RejectionReasonId === update.rejectionReasonId) || {
        RejectionReasonId: update.rejectionReasonId,
        RejectionReasonDescription: "Rejected by reviewer.",
      };
      vs.RejectionReason = reason;
    } else {
      delete vs.RejectionReason;
    }
    store.put("orderRegulatedInfo", params.orderId, info);
    res.writeHead(204).end();
  });

  // POST /orders/v0/orders/{orderId}/shipment — updateShipmentStatus (MFN). 204, no body.
  router.post(`${BASE}/orders/{orderId}/shipment`, ({ res, params, body }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    if (!body?.marketplaceId || !body?.shipmentStatus) {
      return sendError(res, 400, "InvalidInput", "marketplaceId and shipmentStatus are required.");
    }
    if (!SHIPMENT_STATUSES.has(body.shipmentStatus)) {
      return sendError(res, 400, "InvalidInput", `shipmentStatus "${body.shipmentStatus}" is not valid.`);
    }
    res.writeHead(204).end();
  });

  // POST /orders/v0/orders/{orderId}/shipmentConfirmation — confirmShipment. 204, no body.
  router.post(`${BASE}/orders/{orderId}/shipmentConfirmation`, ({ res, params, body }) => {
    const order = store.get("orders", params.orderId);
    if (!order) return sendError(res, 404, "NotFound", `No order with id ${params.orderId}.`);
    if (!body?.marketplaceId || !body?.packageDetail) {
      return sendError(res, 400, "InvalidInput", "marketplaceId and packageDetail are required.");
    }
    // Confirming shipment moves the order to Shipped, so a later getOrder reflects it.
    order.OrderStatus = "Shipped";
    order.NumberOfItemsShipped = (order.NumberOfItemsShipped || 0) + (order.NumberOfItemsUnshipped || 0);
    order.NumberOfItemsUnshipped = 0;
    order.LastUpdateDate = new Date().toISOString();
    store.put("orders", params.orderId, order);
    res.writeHead(204).end();
  });
}

/** VerificationStatus enum (updateVerificationStatus) — model-defined. */
const VERIFICATION_STATUSES = new Set(["Pending", "Approved", "Rejected", "Expired", "Cancelled"]);

/** ShipmentStatus enum (updateShipmentStatus) — model-defined. */
const SHIPMENT_STATUSES = new Set(["ReadyForPickup", "PickedUp", "RefusedPickup"]);

export { BASE as ORDERS_BASE };

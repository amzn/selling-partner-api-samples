/**
 * Registers every implemented API's endpoints onto a router.
 *
 * Each API lives in its own module (reports, orders, fba-inbound) and owns its handlers;
 * this file only wires them up, so adding a new SP-API surface is a one-line addition here
 * plus a new module. Anything not registered here is honestly unimplemented — server.js
 * answers it with 501, never a fabricated 200.
 */

import { registerReports } from "./reports.js";
import { registerOrders } from "./orders.js";
import { registerFbaInbound } from "./fba-inbound.js";
import { registerFbaInboundV0 } from "./fba-inbound-v0.js";
import { registerShippingV2 } from "./shipping-v2.js";

/**
 * The base paths that belong to an implemented API — used to tell 501 from 404.
 * `/fba/inbound/v0` is only *partially* implemented (getLabels + getBillOfLading, the two v0
 * operations with no v2024-03-20 equivalent); other v0 paths under it are an honest 501.
 */
export const API_BASES = ["/reports/2021-06-30", "/orders/v0", "/inbound/fba/2024-03-20", "/fba/inbound/v0", "/shipping/v2"];

export function registerAll(router, ctx) {
  registerReports(router, ctx);
  registerOrders(router, ctx);
  registerFbaInbound(router, ctx);
  registerFbaInboundV0(router, ctx);
  registerShippingV2(router, ctx);
  return router;
}

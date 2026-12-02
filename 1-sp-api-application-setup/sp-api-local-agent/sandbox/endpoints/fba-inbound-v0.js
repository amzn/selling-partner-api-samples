/**
 * Fulfillment Inbound API v0 — the two operations that bridge into the v2024-03-20 workflow.
 *
 * v0 (base `/fba/inbound/v0`) is a *separate* API from v2024-03-20 (`/inbound/fba/2024-03-20`),
 * with its own path shape and models. Most of v0 is superseded, but two operations are not,
 * and there is no v2024-03-20 equivalent:
 *
 *   - getLabels        → box/pallet labels for a shipment (the printable carton/pallet labels)
 *   - getBillOfLading  → the LTL/FTL Bill of Lading for a pallet shipment
 *
 * Both are addressed by the v0 `shipmentId`, which for a plan created in v2024-03-20 is the
 * `shipmentConfirmationId` minted by confirmPlacementOption. So this module resolves the path
 * `shipmentId` against the confirmed shipments the v2024-03-20 workflow already persists —
 * it does not maintain a separate shipment store. A shipment that was never confirmed (no
 * confirmation id) is a 404, in keeping with the rest of the mock: reads never fabricate a
 * resource.
 *
 * Both responses are a single short-lived download URL wrapped in `{ payload: { DownloadURL } }`
 * (models GetLabelsResponse / GetBillOfLadingResponse); the test-suite validates the shapes.
 * Only these two v0 operations are implemented — any other v0 path is an honest 501.
 */

import { json, sendError } from "../lib/http.js";

const BASE_V0 = "/fba/inbound/v0";

// Required query parameters for getLabels, with their allowed values — lifted verbatim from
// the v0 model (paths./shipments/{shipmentId}/labels.get.parameters). Both are required by the
// real API; a caller that omits LabelType gets a 400, not a silent success.
const PAGE_TYPES = [
  "PackageLabel_Letter_2",
  "PackageLabel_Letter_4",
  "PackageLabel_Letter_6",
  "PackageLabel_Letter_6_CarrierLeft",
  "PackageLabel_A4_2",
  "PackageLabel_A4_4",
  "PackageLabel_Plain_Paper",
  "PackageLabel_Plain_Paper_CarrierBottom",
  "PackageLabel_Thermal",
  "PackageLabel_Thermal_Unified",
  "PackageLabel_Thermal_NonPCP",
  "PackageLabel_Thermal_No_Carrier_Rotation",
];
const LABEL_TYPES = ["BARCODE_2D", "UNIQUE", "PALLET"];

export function registerFbaInboundV0(router, { store }) {
  /**
   * Resolve a v0 shipmentId (= v2024-03-20 shipmentConfirmationId) to its confirmed shipment,
   * or send a 404. Only shipments that reached confirmPlacementOption carry a confirmation id.
   */
  const requireConfirmedShipment = (res, shipmentId) => {
    const shipment = store.values("shipments").find((s) => s.shipmentConfirmationId === shipmentId);
    if (!shipment) {
      sendError(res, 404, "NotFound", `No shipment with confirmation id "${shipmentId}" exists in the sandbox.`);
      return null;
    }
    return shipment;
  };

  // GET /fba/inbound/v0/shipments/{shipmentId}/labels — getLabels.
  router.get(`${BASE_V0}/shipments/{shipmentId}/labels`, ({ res, params, query, baseUrl }) => {
    const { PageType, LabelType } = query;
    if (!PageType) return sendError(res, 400, "InvalidInput", "PageType is required (e.g. PackageLabel_Letter_2).");
    if (!PAGE_TYPES.includes(PageType)) {
      return sendError(res, 400, "InvalidInput", `PageType "${PageType}" is not a supported page type.`);
    }
    if (!LabelType) return sendError(res, 400, "InvalidInput", "LabelType is required (BARCODE_2D, UNIQUE, or PALLET).");
    if (!LABEL_TYPES.includes(LabelType)) {
      return sendError(res, 400, "InvalidInput", `LabelType "${LabelType}" is not a supported label type.`);
    }
    if (!requireConfirmedShipment(res, params.shipmentId)) return;
    json(res, 200, {
      payload: { DownloadURL: `${baseUrl}/_documents/labels-${encodeURIComponent(params.shipmentId)}-${PageType}` },
    });
  });

  // GET /fba/inbound/v0/shipments/{shipmentId}/billOfLading — getBillOfLading.
  router.get(`${BASE_V0}/shipments/{shipmentId}/billOfLading`, ({ res, params, baseUrl }) => {
    if (!requireConfirmedShipment(res, params.shipmentId)) return;
    json(res, 200, {
      payload: { DownloadURL: `${baseUrl}/_documents/bol-${encodeURIComponent(params.shipmentId)}` },
    });
  });
}

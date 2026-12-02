/**
 * Selling-partner CRUD.
 *
 * Every response passes through redactPartner(). The upstream sample returned raw
 * DynamoDB items from GET /partners, which put refresh tokens and client secrets in
 * the browser; keeping redaction at the route boundary makes that hard to reintroduce.
 */

import { Router } from "express";
import { redactPartner, PARTNER_STATUS } from "../lib/store.js";
import { resolveMarketplaceId, regionForMarketplace, REGIONS } from "../lib/regions.js";

export function partnersRouter({ store, client }) {
  const router = Router();

  router.get("/", (req, res) => {
    res.json({ partners: store.listPartners().map(redactPartner) });
  });

  router.get("/:partnerId", (req, res) => {
    const partner = store.getPartner(req.params.partnerId);
    if (!partner) return res.status(404).json({ error: "Partner not found." });
    res.json({ partner: redactPartner(partner) });
  });

  /**
   * Register a partner.
   *
   * Two shapes are accepted. Without a refreshToken the partner is PENDING_AUTH and
   * must complete the OAuth flow. With one — the self-authorization case, where you
   * hold your own seller credentials — it is ACTIVE immediately.
   */
  router.post("/", async (req, res, next) => {
    try {
      const { name, type = "seller", marketplace = "US", refreshToken, clientId, clientSecret } = req.body || {};
      if (!name) return res.status(400).json({ error: "name is required." });
      if (!["seller", "vendor"].includes(type)) {
        return res.status(400).json({ error: 'type must be "seller" or "vendor".' });
      }

      let marketplaceId;
      let region;
      try {
        marketplaceId = resolveMarketplaceId(marketplace);
        region = regionForMarketplace(marketplaceId);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }

      const partner = await store.createPartner({
        name,
        type,
        marketplace,
        marketplaceId,
        region,
        refreshToken,
        // Present only for self-authorized partners using their own LWA application.
        clientId,
        clientSecret,
      });
      res.status(201).json({ partner: redactPartner(partner) });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/:partnerId", async (req, res, next) => {
    try {
      const { name, status, marketplace } = req.body || {};
      const patch = {};
      if (name) patch.name = name;
      if (status) {
        if (!PARTNER_STATUS[status]) {
          return res.status(400).json({ error: `status must be one of ${Object.keys(PARTNER_STATUS).join(", ")}.` });
        }
        patch.status = status;
      }
      if (marketplace) {
        try {
          patch.marketplaceId = resolveMarketplaceId(marketplace);
          patch.region = regionForMarketplace(patch.marketplaceId);
          patch.marketplace = marketplace;
        } catch (err) {
          return res.status(400).json({ error: err.message });
        }
      }

      const updated = await store.updatePartner(req.params.partnerId, patch);
      if (!updated) return res.status(404).json({ error: "Partner not found." });
      // Region or credential changes invalidate any cached access token.
      client.invalidate(req.params.partnerId);
      res.json({ partner: redactPartner(updated) });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:partnerId", async (req, res, next) => {
    try {
      const existed = await store.deletePartner(req.params.partnerId);
      if (!existed) return res.status(404).json({ error: "Partner not found." });
      client.invalidate(req.params.partnerId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  /** Token-rotation audit trail. Fingerprints only — never the tokens themselves. */
  router.get("/:partnerId/token-history", (req, res) => {
    if (!store.getPartner(req.params.partnerId)) {
      return res.status(404).json({ error: "Partner not found." });
    }
    res.json({ events: store.tokenHistory(req.params.partnerId) });
  });

  router.get("/_meta/marketplaces", (req, res) => {
    res.json({ regions: Object.keys(REGIONS) });
  });

  return router;
}

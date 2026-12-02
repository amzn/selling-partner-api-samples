/**
 * Token operations and the connectivity test.
 *
 * This is where the auth baseline proves itself: refresh a token, mint a grantless
 * token, mint an RDT, and make one real call. Everything a business feature needs is
 * one of these four.
 */

import { Router } from "express";
import { SCOPES, ReauthorizationRequiredError } from "../lib/spApiClient.js";
import { PARTNER_STATUS, redactPartner } from "../lib/store.js";

export function tokensRouter({ store, client }) {
  const router = Router();

  /**
   * Persist a rotated refresh token.
   *
   * Passed to the client as `onRotate` and awaited before any token is handed back.
   * Amazon rotates refresh tokens without warning, and a rotation that is not persisted
   * means the next refresh fails with invalid_grant and the partner has to reauthorize —
   * a silent breakage that surfaces hours later.
   */
  function persistRotation(partner) {
    return async (rotatedRefreshToken) => {
      // Read-modify-write against the current record, not the request's snapshot, so the
      // version and the audit trail's "old" token are never stale.
      let previousToken = partner.refreshToken;
      await store.updatePartner(partner.partnerId, (current) => {
        previousToken = current.refreshToken;
        return { refreshToken: rotatedRefreshToken, tokenVersion: (current.tokenVersion || 0) + 1 };
      });
      await store.recordTokenEvent({
        partnerId: partner.partnerId,
        reason: "refresh_token_rotated",
        oldToken: previousToken,
        newToken: rotatedRefreshToken,
      });
    };
  }

  /**
   * Mark a partner as needing reauthorization.
   * Harvested from auth-lifecycle-management, which set PENDING_AUTH on invalid_grant.
   */
  async function markPendingAuth(partner, err) {
    await store.updatePartner(partner.partnerId, {
      status: PARTNER_STATUS.PENDING_AUTH,
      lastAuthError: err.message,
    });
    await store.recordTokenEvent({
      partnerId: partner.partnerId,
      reason: "refresh_token_invalidated",
      oldToken: partner.refreshToken,
    });
    client.invalidate(partner.partnerId);
  }

  function requirePartner(req, res) {
    const partner = store.getPartner(req.params.partnerId);
    if (!partner) {
      res.status(404).json({ error: "Partner not found." });
      return null;
    }
    if (!partner.refreshToken) {
      res.status(409).json({
        error: "Partner has no refresh token. Complete the authorization flow first.",
        code: "NOT_AUTHORIZED",
        partner: redactPartner(partner),
      });
      return null;
    }
    // A partner an operator has revoked or deactivated must not be able to mint tokens —
    // otherwise a successful call would quietly flip it back to ACTIVE.
    if (partner.status === PARTNER_STATUS.REVOKED || partner.status === PARTNER_STATUS.INACTIVE) {
      res.status(409).json({
        error: `Partner is ${partner.status}. Reactivate it before using its credentials.`,
        code: "PARTNER_DISABLED",
        partner: redactPartner(partner),
      });
      return null;
    }
    return partner;
  }

  /** Force a refresh. Returns metadata about the token, never the token itself. */
  router.post("/:partnerId/refresh", async (req, res, next) => {
    const partner = requirePartner(req, res);
    if (!partner) return;
    try {
      // refreshPartner bypasses the cache, persists any rotation, and shares one LWA exchange
      // across concurrent requests for the same partner.
      const result = await client.refreshPartner(partner, { onRotate: persistRotation(partner) });
      res.json({
        ok: true,
        expiresIn: result.expiresIn,
        tokenType: result.tokenType,
        rotated: Boolean(result.rotatedRefreshToken),
      });
    } catch (err) {
      if (err instanceof ReauthorizationRequiredError) {
        await markPendingAuth(partner, err);
        return res.status(409).json({
          error: err.message,
          code: err.code,
          action: "Send the partner through /oauth/authorize again.",
        });
      }
      next(err);
    }
  });

  /** Grantless token. No partner involved — application credentials plus a scope. */
  router.post("/grantless", async (req, res, next) => {
    try {
      const scope = req.body?.scope || SCOPES.NOTIFICATIONS;
      const valid = Object.values(SCOPES);
      if (!valid.includes(scope)) {
        return res.status(400).json({ error: `scope must be one of: ${valid.join(", ")}` });
      }
      await client.getGrantlessToken(scope);
      res.json({ ok: true, scope, note: "Token acquired and cached. It is not returned over HTTP." });
    } catch (err) {
      next(err);
    }
  });

  /** Restricted Data Token, for operations returning PII. */
  router.post("/:partnerId/rdt", async (req, res, next) => {
    const partner = requirePartner(req, res);
    if (!partner) return;
    try {
      const restrictedResources = req.body?.restrictedResources ?? [
        { method: "GET", path: "/orders/v0/orders", dataElements: ["buyerInfo", "shippingAddress"] },
      ];
      if (
        !Array.isArray(restrictedResources) ||
        restrictedResources.length === 0 ||
        restrictedResources.some((r) => !r?.method || !r?.path)
      ) {
        return res.status(400).json({
          error: "restrictedResources must be a non-empty array of { method, path, dataElements? }.",
        });
      }
      const result = await client.getRestrictedDataToken(partner, restrictedResources, {
        onRotate: persistRotation(partner),
      });
      res.json({
        ok: true,
        expiresIn: result.expiresIn,
        restrictedResources,
        note: "The RDT is not returned over HTTP. Use it server-side as the access token.",
      });
    } catch (err) {
      if (err instanceof ReauthorizationRequiredError) {
        await markPendingAuth(partner, err);
        return res.status(409).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  /**
   * Connectivity test: one real SP-API call end to end.
   *
   * Uses getMarketplaceParticipations, which needs no parameters and no PII, so it
   * isolates auth from everything else. The upstream sample tested with getOrders and
   * passed a country code where a marketplace ID was required, so its check could not
   * succeed even when auth was fine.
   */
  router.post("/:partnerId/test", async (req, res, next) => {
    const partner = requirePartner(req, res);
    if (!partner) return;
    try {
      const data = await client.call(partner, {
        method: "GET",
        path: "/sellers/v1/marketplaceParticipations",
        onRotate: persistRotation(partner),
      });
      const participations = data?.payload || data?.participations || data;
      await store.updatePartner(partner.partnerId, {
        status: PARTNER_STATUS.ACTIVE,
        lastTestedAt: new Date().toISOString(),
        lastAuthError: null,
      });
      res.json({
        ok: true,
        // The same resolution client.call() used, so the report matches where the request went.
        endpoint: client.endpointFor(partner),
        marketplaceCount: Array.isArray(participations) ? participations.length : undefined,
        payload: participations,
      });
    } catch (err) {
      if (err instanceof ReauthorizationRequiredError) {
        await markPendingAuth(partner, err);
        return res.status(409).json({ error: err.message, code: err.code });
      }
      // A failed connectivity test is an expected outcome worth reporting in detail,
      // not a server error — the status and body are what you need to diagnose it.
      res.status(502).json({
        ok: false,
        error: err.message,
        status: err.status,
        body: err.body,
      });
    }
  });

  return router;
}

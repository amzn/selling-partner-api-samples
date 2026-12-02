/**
 * The OAuth authorization flow.
 *
 * Two entry points, per the SP-API authorization docs:
 *   - Website flow: you send the partner to the consent page (GET /oauth/authorize).
 *   - App Store flow: Amazon sends the partner to you with amazon_callback_uri and
 *     amazon_state, and you bounce them to the consent page (GET /oauth/appstore).
 *
 * Both land on the same redirect handler. The `state` parameter is a single-use CSRF
 * token minted by the store; a callback whose state does not verify is rejected rather
 * than exchanged, because that is the one check standing between this endpoint and an
 * attacker grafting their own authorization onto a victim's session.
 */

import { Router } from "express";
import { AUTHORIZE_ENDPOINTS } from "../lib/regions.js";
import { PARTNER_STATUS, redactPartner } from "../lib/store.js";
import { requireAuth } from "../middleware/auth.js";
import { ReauthorizationRequiredError } from "../lib/spApiClient.js";

/**
 * Seller Central and Vendor Central hosts across marketplaces, e.g. sellercentral.amazon.com,
 * sellercentral-europe.amazon.com, vendorcentral.amazon.co.jp.
 */
const AMAZON_DOMAINS = [
  "com", "ca", "com.mx", "com.br", "co.uk", "de", "fr", "it", "es", "nl", "se", "pl", "com.be",
  "ie", "com.tr", "ae", "sa", "eg", "in", "co.za", "co.jp", "com.au", "sg",
];
const AMAZON_CENTRAL_HOST = new RegExp(
  `^(?:sellercentral|vendorcentral)(?:-(?:europe|japan|na|fe))?\\.amazon\\.(?:${AMAZON_DOMAINS.map((d) =>
    d.replace(".", "\\.")
  ).join("|")})$`
);

/**
 * Is this a callback URI we are willing to redirect a browser (and a fresh state token) to?
 * Only Amazon's own consent hosts over HTTPS — plus whatever hosts the authorize endpoints
 * are configured to, so a local consent stub still works. Anything else is an open redirect.
 */
export function isAllowedCallbackUri(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const configuredHosts = Object.values(AUTHORIZE_ENDPOINTS).map((e) => {
    try {
      return new URL(e).host;
    } catch {
      return null;
    }
  });
  // Plain http only for a loopback consent stub; anything else must be https.
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return false;
  return configuredHosts.includes(url.host) || AMAZON_CENTRAL_HOST.test(url.hostname);
}

export function oauthRouter({ store, client, config }) {
  const router = Router();
  const redirectUri = `${config.baseUrl}/oauth/redirect`;

  /**
   * Build the consent URL a partner visits to authorize the application.
   *
   * `version=beta` is required while the application is in draft; a published
   * application must omit it or Amazon rejects the request.
   */
  function consentUrl({ partner, state, draft }) {
    const base = AUTHORIZE_ENDPOINTS[partner.type] || AUTHORIZE_ENDPOINTS.seller;
    const url = new URL(base);
    url.searchParams.set("application_id", config.applicationId || "");
    url.searchParams.set("state", state);
    url.searchParams.set("redirect_uri", redirectUri);
    if (draft) url.searchParams.set("version", "beta");
    return url.toString();
  }

  /**
   * Start the website flow. Returns the URL rather than redirecting, so the UI can show it.
   *
   * Requires a signed-in user, and binds the state to that user: the callback only accepts
   * it from the same session. Otherwise anyone who can reach the port could mint a state for
   * an existing partner and graft their own seller authorization onto it.
   */
  router.get("/authorize", requireAuth, async (req, res, next) => {
    try {
      const { partnerId, draft } = req.query;
      const partner = store.getPartner(partnerId);
      if (!partner) return res.status(404).json({ error: "Partner not found. Register it first." });

      const state = await store.createState({ partnerId, flow: "website", userId: req.user.userId });
      const url = consentUrl({ partner, state, draft: draft !== "false" });
      res.json({ authorizationUrl: url, state, redirectUri });
    } catch (err) {
      next(err);
    }
  });

  /**
   * App Store flow entry. Amazon calls this with amazon_callback_uri, amazon_state and
   * selling_partner_id, and expects a redirect back to amazon_callback_uri carrying our
   * own state alongside theirs.
   */
  router.get("/appstore", async (req, res, next) => {
    try {
      const { amazon_callback_uri: callbackUri, amazon_state: amazonState, selling_partner_id: sellingPartnerId, version } = req.query;
      if (!callbackUri || !amazonState) {
        return res.status(400).json({ error: "amazon_callback_uri and amazon_state are required." });
      }
      // Validate before creating anything, so a bad request leaves no placeholder behind.
      if (!isAllowedCallbackUri(callbackUri)) {
        return res.status(400).json({
          error: "amazon_callback_uri must be an https Seller Central or Vendor Central URL.",
          code: "INVALID_CALLBACK_URI",
        });
      }

      // Amazon initiated this, so no partner record exists yet. Create a placeholder so
      // the callback has something to attach the refresh token to.
      let partner = sellingPartnerId ? store.findPartnerByAmazonId(sellingPartnerId) : null;
      if (!partner) {
        partner = await store.createPartner({
          name: sellingPartnerId ? `App Store partner ${sellingPartnerId}` : "App Store partner",
          amazonId: sellingPartnerId,
          status: PARTNER_STATUS.PENDING_AUTH,
        });
      }

      const state = await store.createState({ partnerId: partner.partnerId, flow: "appstore" });
      const url = new URL(callbackUri);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("amazon_state", amazonState);
      url.searchParams.set("state", state);
      if (version) url.searchParams.set("version", version);
      res.redirect(url.toString());
    } catch (err) {
      next(err);
    }
  });

  /**
   * Consent callback: exchange spapi_oauth_code for a refresh token.
   *
   * The authorization code is short-lived and single-use, so this runs once per consent.
   */
  router.get("/redirect", async (req, res, next) => {
    try {
      const { state, spapi_oauth_code: code, selling_partner_id: sellingPartnerId } = req.query;
      if (!state || !code) {
        return res.status(400).json({ error: "state and spapi_oauth_code are required." });
      }

      const stateRecord = await store.consumeState(state);
      if (!stateRecord) {
        // Covers unknown, expired, and already-used states. They are reported the same
        // way on purpose — distinguishing them tells an attacker which guesses are close.
        return res.status(400).json({
          error: "Invalid or expired state. Restart the authorization flow.",
          code: "INVALID_STATE",
        });
      }

      // A website-flow state belongs to the user who started it. (App Store states have no
      // user: Amazon sends the selling partner, who has no account here.)
      if (stateRecord.flow === "website" && stateRecord.userId !== req.user?.userId) {
        return res.status(403).json({
          error: "This authorization was started by a different session. Sign in and restart it.",
          code: "STATE_SESSION_MISMATCH",
        });
      }

      let tokens;
      try {
        tokens = await client.exchangeAuthorizationCode({ code, redirectUri });
      } catch (err) {
        // invalid_grant on a code exchange means a bad or expired code — a client error,
        // not "reauthorize the partner".
        if (err instanceof ReauthorizationRequiredError) {
          return res.status(400).json({
            error: "The authorization code was rejected. Restart the authorization flow.",
            code: "INVALID_AUTHORIZATION_CODE",
          });
        }
        throw err;
      }
      const partner = await store.updatePartner(stateRecord.partnerId, {
        refreshToken: tokens.refreshToken,
        amazonId: sellingPartnerId || store.getPartner(stateRecord.partnerId)?.amazonId,
        status: PARTNER_STATUS.ACTIVE,
        authorizedAt: new Date().toISOString(),
      });
      if (!partner) return res.status(404).json({ error: "Partner disappeared during authorization." });

      await store.recordTokenEvent({
        partnerId: partner.partnerId,
        reason: "authorization_code_exchange",
        newToken: tokens.refreshToken,
      });
      client.invalidate(partner.partnerId);

      res.json({
        message: "Authorization complete.",
        partner: redactPartner(partner),
        flow: stateRecord.flow,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

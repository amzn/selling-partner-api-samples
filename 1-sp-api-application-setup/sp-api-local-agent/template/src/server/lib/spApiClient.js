/**
 * SP-API client: LWA token acquisition, caching, and signed requests.
 *
 * Harvested from 1-sp-api-application-setup/auth-lifecycle-management, where the same LWA call was
 * hand-rolled in five places with no caching. Consolidated here as the single
 * source of truth for token handling.
 *
 * SP-API uses LWA bearer tokens only. There is no SigV4 signing — the sole auth
 * header is x-amz-access-token.
 */

import { REGIONS, resolveEndpoint } from "./regions.js";

/** Refresh this many ms before actual expiry, so in-flight requests never race it. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** Grantless scopes. Used with client_credentials, not a partner refresh token. */
export const SCOPES = {
  NOTIFICATIONS: "sellingpartnerapi::notifications",
  CLIENT_SECRET_ROTATION: "sellingpartnerapi::client_credential:rotation",
};

/**
 * Raised when Amazon reports the refresh token is no longer valid.
 * The caller should move the partner to PENDING_AUTH and prompt for reauthorization
 * rather than retrying — retries cannot succeed.
 */
export class ReauthorizationRequiredError extends Error {
  constructor(message = "Refresh token is no longer valid; partner must reauthorize.") {
    super(message);
    this.name = "ReauthorizationRequiredError";
    this.code = "REAUTHORIZATION_REQUIRED";
  }
}

export class SpApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = "SpApiError";
    this.status = status;
    this.body = body;
  }
}

export class SpApiClient {
  /**
   * @param {object} opts
   * @param {string} opts.clientId      LWA client ID of the application.
   * @param {string} opts.clientSecret  LWA client secret.
   * @param {string} [opts.tokenEndpoint] LWA token URL. Point at the local stub for sandbox mode.
   * @param {string} [opts.region]      NA | EU | FE.
   * @param {string} [opts.endpoint]    Explicit SP-API base URL; overrides region when set.
   * @param {number} [opts.timeoutMs]
   * @param {(e: object) => void} [opts.onEvent] Observability hook. Never receives secrets.
   */
  constructor({ clientId, clientSecret, tokenEndpoint, region = "NA", endpoint, timeoutMs = 30000, onEvent } = {}) {
    if (!clientId || !clientSecret) {
      throw new Error("SpApiClient requires clientId and clientSecret.");
    }
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.tokenEndpoint = tokenEndpoint || process.env.TOKEN_ENDPOINT || "https://api.amazon.com/auth/o2/token";
    this.region = region;
    this.endpoint = endpoint || resolveEndpoint(region);
    /** An endpoint passed explicitly pins every call to it, overriding partner regions. */
    this.explicitEndpoint = endpoint || null;
    this.timeoutMs = timeoutMs;
    this.onEvent = onEvent || (() => {});

    /** @type {Map<string, {accessToken: string, expiresAt: number}>} */
    this.tokenCache = new Map();

    /**
     * In-flight partner refreshes, keyed like the token cache. Concurrent callers share one
     * LWA exchange: with refresh-token rotation, two parallel exchanges of the same refresh
     * token each mint a different successor, and only one of them can be persisted.
     * @type {Map<string, Promise<object>>}
     */
    this.inflight = new Map();
  }

  /**
   * POST to the LWA token endpoint.
   *
   * Note the deliberate absence of any logging of `params` — it carries client_secret
   * and refresh_token. The upstream sample logged this body in full, putting both in
   * CloudWatch in plaintext; that is the bug this method exists to not repeat.
   */
  async #requestToken(params) {
    const body = new URLSearchParams(params).toString();
    const grantType = params.grant_type;

    let response;
    try {
      response = await fetch(this.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      // A connection failure against localhost almost always means the sandbox is not
      // running, and "fetch failed" alone sends people looking for a code bug instead.
      const isLocal = /localhost|127\.0\.0\.1/.test(this.tokenEndpoint);
      const hint = isLocal ? " Is the sandbox running? Start it with `start-sandbox`." : "";
      throw new SpApiError(`LWA request failed (${grantType}): ${cause.message}.${hint}`, { status: 0 });
    }

    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new SpApiError(`LWA returned non-JSON (HTTP ${response.status})`, {
        status: response.status,
        body: text.slice(0, 500),
      });
    }

    if (!response.ok) {
      // invalid_grant is the one error worth distinguishing: the token is dead, so
      // retrying is pointless and the partner must reauthorize.
      if (response.status === 400 && data.error === "invalid_grant") {
        throw new ReauthorizationRequiredError(data.error_description || undefined);
      }
      throw new SpApiError(`LWA error (${grantType}): ${data.error || response.status}`, {
        status: response.status,
        body: data,
      });
    }

    this.onEvent({ type: "lwa_token", grantType, ok: true });
    return data;
  }

  /**
   * Exchange an authorization code for tokens. Used by both the website OAuth flow
   * and the App Store flow — they differ only in redirect_uri.
   */
  async exchangeAuthorizationCode({ code, redirectUri }) {
    if (!code) throw new Error("code is required.");
    const data = await this.#requestToken({
      grant_type: "authorization_code",
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    });
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type,
      expiresIn: data.expires_in,
    };
  }

  /**
   * Exchange a refresh token for an access token.
   *
   * Credential fallback: a self-authorized partner carries its own clientId/clientSecret,
   * while an OAuth partner uses the application's. Harvested from authtest.js:36-37.
   *
   * Returns `rotatedRefreshToken` when Amazon issued a different refresh token, so the
   * caller can persist it. Dropping a rotated token silently breaks the integration
   * the next time it refreshes.
   */
  async refreshAccessToken(partner) {
    if (!partner?.refreshToken) throw new Error("partner.refreshToken is required.");

    const data = await this.#requestToken({
      grant_type: "refresh_token",
      refresh_token: partner.refreshToken,
      client_id: partner.clientId || this.clientId,
      client_secret: partner.clientSecret || this.clientSecret,
    });

    const returned = data.refresh_token;
    return {
      accessToken: data.access_token,
      tokenType: data.token_type,
      expiresIn: data.expires_in,
      rotatedRefreshToken: returned && returned !== partner.refreshToken ? returned : null,
    };
  }

  /** Grantless access token. No partner authorization involved — app credentials plus a scope. */
  async getGrantlessToken(scope) {
    if (!scope) throw new Error("scope is required.");
    const cacheKey = `grantless:${scope}`;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.onEvent({ type: "token_cache_hit", key: cacheKey });
      return cached.accessToken;
    }

    const data = await this.#requestToken({
      grant_type: "client_credentials",
      client_id: this.clientId,
      client_secret: this.clientSecret,
      scope,
    });

    this.#cache(cacheKey, data.access_token, data.expires_in);
    return data.access_token;
  }

  /**
   * Cached access token for a partner.
   *
   * `onRotate` is invoked when Amazon rotates the refresh token, so the caller can
   * persist it. It is awaited before the token is returned — if persistence fails we
   * must not hand back a token whose refresh token was already discarded.
   */
  async getAccessToken(partner, { onRotate } = {}) {
    const cacheKey = this.#partnerKey(partner);
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.onEvent({ type: "token_cache_hit", key: cacheKey });
      return cached.accessToken;
    }
    const result = await this.refreshPartner(partner, { onRotate });
    return result.accessToken;
  }

  /**
   * Refresh a partner's access token, bypassing the cache, then persist any rotation and
   * cache the result. Concurrent calls for the same partner share a single LWA exchange
   * (and a single `onRotate`), so a rotated refresh token is never forked.
   */
  refreshPartner(partner, { onRotate } = {}) {
    const cacheKey = this.#partnerKey(partner);
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;

    const run = (async () => {
      const result = await this.refreshAccessToken(partner);
      if (result.rotatedRefreshToken && onRotate) {
        await onRotate(result.rotatedRefreshToken);
      }
      this.#cache(cacheKey, result.accessToken, result.expiresIn);
      return result;
    })().finally(() => this.inflight.delete(cacheKey));

    this.inflight.set(cacheKey, run);
    return run;
  }

  #partnerKey(partner) {
    return `partner:${partner.partnerId ?? partner.refreshToken}`;
  }

  /**
   * The SP-API base URL for a partner: its own override, else an endpoint the client was
   * explicitly pinned to, else the partner's region, else the client's default region.
   */
  endpointFor(partner) {
    if (partner?.apiEndpoint) return partner.apiEndpoint;
    if (this.explicitEndpoint) return this.explicitEndpoint;
    if (partner?.region) return resolveEndpoint(partner.region);
    return this.endpoint;
  }

  #cache(key, accessToken, expiresInSeconds) {
    const ttl = Number(expiresInSeconds) || 3600;
    const expiresAt = Date.now() + ttl * 1000 - EXPIRY_MARGIN_MS;
    this.tokenCache.set(key, { accessToken, expiresAt });
  }

  /** Drop cached tokens. Call after a partner's credentials or refresh token change. */
  invalidate(partnerId) {
    if (partnerId) this.tokenCache.delete(`partner:${partnerId}`);
    else this.tokenCache.clear();
  }

  /**
   * Request a Restricted Data Token for accessing PII.
   * An RDT replaces the access token on subsequent calls to the listed resources.
   */
  async getRestrictedDataToken(partner, restrictedResources, { onRotate } = {}) {
    if (!Array.isArray(restrictedResources) || restrictedResources.length === 0) {
      throw new Error("restrictedResources must be a non-empty array.");
    }
    for (const r of restrictedResources) {
      if (!r?.method || !r?.path) {
        throw new Error("Each restricted resource requires `method` and `path`.");
      }
    }

    const data = await this.call(partner, {
      method: "POST",
      path: "/tokens/2021-03-01/restrictedDataToken",
      body: { restrictedResources },
      onRotate,
    });
    return { restrictedDataToken: data.restrictedDataToken, expiresIn: data.expiresIn };
  }

  /**
   * Call any SP-API operation, handling token acquisition automatically.
   *
   * @param {object} partner
   * @param {object} opts
   * @param {string} opts.path       e.g. "/orders/v0/orders"
   * @param {string} [opts.method]
   * @param {object} [opts.query]
   * @param {object} [opts.body]
   * @param {string} [opts.accessToken] Pass an RDT to override the normal token.
   */
  async call(partner, { path, method = "GET", query, body, accessToken, onRotate, headers = {} } = {}) {
    if (!path) throw new Error("path is required.");

    const token = accessToken || (await this.getAccessToken(partner, { onRotate }));
    const base = this.endpointFor(partner);
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    }

    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          "x-amz-access-token": token,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      const isLocal = /localhost|127\.0\.0\.1/.test(String(base));
      const hint = isLocal ? " Is the sandbox running? Start it with `start-sandbox`." : "";
      throw new SpApiError(`SP-API request failed (${method} ${path}): ${cause.message}.${hint}`, { status: 0 });
    }

    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }

    this.onEvent({ type: "sp_api_call", method, path, status: response.status });

    if (!response.ok) {
      throw new SpApiError(`SP-API ${response.status} on ${method} ${path}`, {
        status: response.status,
        body: data,
      });
    }
    return data;
  }
}

export { REGIONS };

/**
 * Application credentials and endpoint configuration.
 *
 * Replaces AWS Secrets Manager from 1-sp-api-application-setup/auth-lifecycle-management with
 * environment variables loaded from .env (via `node --env-file`).
 *
 * Local development only. See the plugin's harden-integration skill for moving to a
 * managed secret store.
 */

export const MODES = {
  SANDBOX: "sandbox",
  AMAZON_SANDBOX: "amazon-sandbox",
  LIVE: "live",
};

/**
 * Which mode we are in, inferred from the token endpoint rather than declared
 * separately — one source of truth, so the banner can never disagree with the
 * endpoints actually in use.
 */
export function detectMode() {
  const tokenEndpoint = process.env.TOKEN_ENDPOINT || "";
  const apiEndpoint = process.env.SPAPI_ENDPOINT_NA || "";
  if (/localhost|127\.0\.0\.1/.test(tokenEndpoint)) return MODES.SANDBOX;
  if (/sandbox\.sellingpartnerapi/.test(apiEndpoint)) return MODES.AMAZON_SANDBOX;
  return MODES.LIVE;
}

export function getAppCredentials() {
  const clientId = process.env.SP_API_CLIENT_ID;
  const clientSecret = process.env.SP_API_CLIENT_SECRET;
  const applicationId = process.env.SP_API_APPLICATION_ID;

  if (!clientId || !clientSecret) {
    throw new Error(
      "Missing SP_API_CLIENT_ID or SP_API_CLIENT_SECRET.\n" +
        "In sandbox mode any non-empty placeholder works — the local LWA stub does not validate them.\n" +
        "Copy .env.example to .env to get working defaults."
    );
  }
  return { clientId, clientSecret, applicationId };
}

/** True when credentials are present. Lets routes degrade with a clear message. */
export function hasCredentials() {
  return Boolean(process.env.SP_API_CLIENT_ID && process.env.SP_API_CLIENT_SECRET);
}

export function getConfig() {
  const mode = detectMode();
  return {
    mode,
    port: Number(process.env.PORT || 3000),
    baseUrl: process.env.APP_BASE_URL || `http://localhost:${Number(process.env.PORT || 3000)}`,
    tokenEndpoint: process.env.TOKEN_ENDPOINT || "https://api.amazon.com/auth/o2/token",
    isSandbox: mode === MODES.SANDBOX,
  };
}

/**
 * The effective, non-secret configuration — safe to expose to the frontend so the app can
 * show developers exactly where requests go and what is configured. Deliberately never
 * includes secret VALUES (client id/secret, session secret, dev password): credentials are
 * reported as present/absent only, matching the startup banner's contract.
 */
export function publicSettings() {
  const { mode, port, baseUrl, tokenEndpoint } = getConfig();
  return {
    mode,
    isSandbox: mode === MODES.SANDBOX,
    port,
    baseUrl,
    // The redirect URI a developer must register with Amazon for the OAuth flow.
    redirectUri: `${baseUrl}/oauth/redirect`,
    region: process.env.SP_API_REGION || "NA",
    tokenEndpoint,
    apiEndpoints: {
      NA: process.env.SPAPI_ENDPOINT_NA || null,
      EU: process.env.SPAPI_ENDPOINT_EU || null,
      FE: process.env.SPAPI_ENDPOINT_FE || null,
    },
    credentialsPresent: hasCredentials(),
    applicationIdConfigured: Boolean(process.env.SP_API_APPLICATION_ID),
    traceEnabled: process.env.SP_API_TRACE === "1",
  };
}

/**
 * One-line summary for the startup banner. Never prints secret values — only
 * whether they are present.
 */
export function describeConfig() {
  const { mode, port, tokenEndpoint } = getConfig();
  return [
    `mode=${mode}`,
    `port=${port}`,
    `lwa=${tokenEndpoint}`,
    `credentials=${hasCredentials() ? "present" : "absent"}`,
  ].join("  ");
}

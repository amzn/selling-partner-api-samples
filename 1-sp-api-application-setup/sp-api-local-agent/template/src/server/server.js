/**
 * SP-API application baseline — local Express server.
 *
 * Replaces the API Gateway + Lambda + DynamoDB + Secrets Manager stack of
 * 1-sp-api-application-setup/auth-lifecycle-management with a single `node src/server/server.js`.
 *
 * This is a multi-user development baseline. Every /api route except the auth endpoints
 * and the public config sits behind a session cookie (src/server/middleware/auth.js).
 * The session is development-grade and users live in a local JSON file — the first
 * things to replace before this handles real seller credentials or is exposed beyond
 * localhost. See the plugin's harden-integration skill.
 *
 * The server owns the shell: auth, partner management, the LWA/OAuth/token machinery,
 * and serving the built SPA. Each business application registers its own API router in
 * src/web/apps/registry.js, and this server mounts them all behind the session guard —
 * a developer adds an application by adding a module there, never by editing this file.
 */

import express from "express";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

import { openStore } from "./lib/store.js";
import { SpApiClient, SpApiError } from "./lib/spApiClient.js";
import { getAppCredentials, getConfig, describeConfig, MODES } from "./lib/secrets.js";
import { partnersRouter } from "./routes/partners.js";
import { oauthRouter } from "./routes/oauth.js";
import { tokensRouter } from "./routes/tokens.js";
import { configRouter } from "./routes/config.js";
import { authRouter, seedDevUser } from "./routes/auth.js";
import { attachUser, requireAuth } from "./middleware/auth.js";
import { appApis } from "./appApis.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// Vite builds the SPA into <template>/dist. HERE is src/server, so go up two.
const CLIENT_DIST = join(HERE, "..", "..", "dist");

export async function createApp({ storePath } = {}) {
  const config = { ...getConfig(), applicationId: process.env.SP_API_APPLICATION_ID };
  const credentials = getAppCredentials();
  const store = await openStore(storePath);
  await seedDevUser(store);

  const client = new SpApiClient({
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    tokenEndpoint: config.tokenEndpoint,
    region: process.env.SP_API_REGION || "NA",
    onEvent: (event) => {
      if (process.env.SP_API_TRACE === "1") console.log("[trace]", JSON.stringify(event));
    },
  });

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Request log. The path is taken from originalUrl with the query string dropped:
  // req.path is relative to the mounted router (logging "/redirect" instead of
  // "/oauth/redirect"), while the full query carries spapi_oauth_code and state.
  app.use((req, res, next) => {
    const started = Date.now();
    const path = req.originalUrl.split("?")[0];
    res.on("finish", () => {
      console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  // Resolve the session on every request so req.user is available downstream.
  app.use(attachUser(store));

  // Public: no session required. Config is safe to expose; auth is how you get a session.
  app.use("/api/config", configRouter());
  app.use("/api/auth", authRouter({ store }));

  // Everything below requires a signed-in user.
  app.use("/api", requireAuth);
  app.use("/api/partners", partnersRouter({ store, client }));
  app.use("/api/tokens", tokensRouter({ store, client }));

  // Business-application APIs, mounted from the registry. Each app owns both its UI
  // (src/web/apps/<id>/ui) and its router (src/web/apps/<id>/api.js); this loop is the
  // backend half of the wiring. See src/server/appApis.js.
  for (const module of appApis) {
    if (!module?.router) continue;
    const base = module.base || `/api/apps/${module.id}`;
    app.use(base, module.router({ store, client }));
    console.log(`[apps] mounted ${module.id} API at ${base}`);
  }

  // Not under /api: Amazon redirects a browser here, and the path is registered with
  // Amazon as the application's redirect URI. It is intentionally public — the single-use
  // state token minted in the OAuth flow is what protects it, not a session.
  app.use("/oauth", oauthRouter({ store, client, config }));

  // Serve the built SPA when present, and fall back to index.html for client-side routes
  // so a deep link like /apps/<id> reloads correctly.
  if (existsSync(CLIENT_DIST)) {
    app.use(express.static(CLIENT_DIST));
    app.get(/^(?!\/(?:api|oauth)\/).*/, (req, res, next) => {
      if (req.method !== "GET") return next();
      res.sendFile(join(CLIENT_DIST, "index.html"));
    });
  }

  app.use((req, res) => {
    if (req.path.startsWith("/api") || req.path.startsWith("/oauth")) {
      return res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
    }
    res
      .status(404)
      .type("text")
      .send("The SPA is not built yet. Run `npm run build` (or `npm run dev` for the Vite dev server).");
  });

  // Error handler. Reports the message and any SP-API status, but never the request
  // body — for token routes that body is the credential.
  app.use((err, req, res, _next) => {
    console.error(`[error] ${req.method} ${req.path}: ${err.message}`);
    // An upstream (LWA / SP-API) failure is a bad gateway from this server's point of view;
    // passing its status through would make an SP-API 404 look like a missing local route.
    // The upstream status is still reported in spApiStatus.
    const upstream = err instanceof SpApiError;
    const ownStatus = err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(upstream ? 502 : ownStatus).json({
      error: err.message,
      code: err.code,
      spApiStatus: err.status,
      spApiBody: err.body,
    });
  });

  return { app, store, client, config };
}

// Only start a server when run directly, so tests can import createApp().
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { app, config } = await createApp();
  // Loopback by default: this is a development server with a seeded dev login. Set HOST
  // (e.g. HOST=0.0.0.0) only when you deliberately expose it, behind the hardening steps.
  const host = process.env.HOST || "127.0.0.1";
  app.listen(config.port, host, () => {
    console.log(`\nSP-API app listening on ${config.baseUrl} (bound to ${host})`);
    console.log(`  ${describeConfig()}`);
    if (config.mode === MODES.SANDBOX) {
      console.log("  Sandbox mode: no Amazon credentials needed, responses are replayed fixtures.");
    } else if (config.mode === MODES.LIVE) {
      console.log("  LIVE mode: calls bill against real rate limits and touch real partner data.");
    }
    if (process.env.DEV_USER) {
      console.log(`  Dev login: ${process.env.DEV_USER} / (DEV_PASSWORD from .env) — remove before production.`);
    }
    console.log("");
  });
}

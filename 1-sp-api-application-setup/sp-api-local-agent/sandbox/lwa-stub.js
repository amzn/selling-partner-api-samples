#!/usr/bin/env node
/**
 * Local LWA (Login with Amazon) token endpoint stub.
 *
 * Nothing else in this repository emulates the LWA token endpoint, which is the one
 * thing an SP-API *auth* application cannot do without. This stub closes that gap so
 * the scaffolded app completes a real token exchange with no Amazon credentials.
 *
 * Credentials are NOT validated — any non-empty client_id/client_secret is accepted.
 * The point is to exercise your code's token handling, not to model Amazon's auth.
 *
 * Supported grants: authorization_code, refresh_token, client_credentials.
 *
 * Deterministic test hooks — encode the behavior you want in the refresh token:
 *   refresh token containing "ROTATE"  → returns a NEW refresh token (rotation)
 *   refresh token containing "REVOKED" → 400 invalid_grant (reauthorization required)
 *   refresh token containing "EXPIRE1" → access token with expires_in=1
 *
 * Usage: node lwa-stub.js [--port 9110]
 */

import http from "node:http";
import { randomBytes } from "node:crypto";

const PORT = Number(argValue("--port") || process.env.LWA_STUB_PORT || 9110);

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const token = (prefix) => `${prefix}|STUB.${randomBytes(18).toString("base64url")}`;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function handleToken(params, res) {
  const grantType = params.get("grant_type");
  const clientId = params.get("client_id");
  const clientSecret = params.get("client_secret");

  if (!clientId || !clientSecret) {
    return json(res, 400, {
      error: "invalid_client",
      error_description: "client_id and client_secret are required.",
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.get("refresh_token");
    if (!refreshToken) {
      return json(res, 400, { error: "invalid_request", error_description: "refresh_token is required." });
    }
    if (refreshToken.includes("REVOKED")) {
      console.log(`  → simulating revocation for ${fingerprint(refreshToken)}`);
      return json(res, 400, {
        error: "invalid_grant",
        error_description: "The refresh token is no longer valid (simulated revocation).",
      });
    }
    const rotate = refreshToken.includes("ROTATE");
    const expiresIn = refreshToken.includes("EXPIRE1") ? 1 : 3600;
    if (rotate) console.log(`  → simulating rotation for ${fingerprint(refreshToken)}`);
    return json(res, 200, {
      access_token: token("Atza"),
      token_type: "bearer",
      expires_in: expiresIn,
      // Amazon echoes the refresh token, sometimes rotated. Echoing it unchanged is
      // the normal case and is what makes rotation detection testable.
      refresh_token: rotate ? token("Atzr").replace("Atzr|", "Atzr|ROTATED.") : refreshToken,
    });
  }

  if (grantType === "authorization_code") {
    const code = params.get("code");
    if (!code) {
      return json(res, 400, { error: "invalid_request", error_description: "code is required." });
    }
    if (code.includes("BADCODE")) {
      return json(res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid (simulated)." });
    }
    return json(res, 200, {
      access_token: token("Atza"),
      refresh_token: token("Atzr"),
      token_type: "bearer",
      expires_in: 3600,
    });
  }

  if (grantType === "client_credentials") {
    const scope = params.get("scope");
    if (!scope) {
      return json(res, 400, { error: "invalid_request", error_description: "scope is required for client_credentials." });
    }
    return json(res, 200, { access_token: token("Atza"), token_type: "bearer", expires_in: 3600, scope });
  }

  return json(res, 400, {
    error: "unsupported_grant_type",
    error_description: `Unsupported grant_type "${grantType}".`,
  });
}

const fingerprint = (t) => (t ? `…${String(t).slice(-6)}` : "none");

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === "/health") {
    // pid lets stop-sandbox confirm the process it is about to signal is this stub.
    return json(res, 200, { status: "ok", service: "lwa-stub", port: PORT, pid: process.pid });
  }

  // Accept both the production path casing and the /auth/O2/token variant.
  const isTokenPath = /^\/auth\/o2\/token\/?$/i.test(url.pathname);
  if (!isTokenPath) {
    return json(res, 404, {
      error: "not_found",
      error_description: `No handler for ${req.method} ${url.pathname}. The token endpoint is POST /auth/o2/token.`,
    });
  }
  if (req.method !== "POST") {
    return json(res, 405, { error: "method_not_allowed", error_description: "Use POST." });
  }

  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 1e6) req.destroy();
  });
  req.on("end", () => {
    const params = new URLSearchParams(body);
    // Log the grant type only. The body carries client_secret and refresh_token, and
    // logging it is exactly the bug this project set out not to reproduce.
    console.log(`[lwa-stub] ${params.get("grant_type") || "unknown grant"}`);
    try {
      handleToken(params, res);
    } catch (err) {
      json(res, 500, { error: "server_error", error_description: err.message });
    }
  });
});

// Loopback only: the stub mints tokens for any credentials, so it must not face the network.
server.listen(PORT, process.env.SANDBOX_HOST || "127.0.0.1", () => {
  console.log(`[lwa-stub] listening on http://localhost:${PORT}`);
  console.log(`[lwa-stub] token endpoint: http://localhost:${PORT}/auth/o2/token`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}

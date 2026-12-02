/**
 * Integration tests for the server shell: the session guard, the login flow, and that
 * application-module APIs are mounted behind auth.
 *
 * These boot the real Express app via createApp() against a throwaway store and a
 * placeholder LWA endpoint, so they need no credentials and no sandbox. They cover the
 * security-relevant wiring introduced by the multi-user redesign: no session, no /api.
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/server/server.js";

// createApp reads a few env vars. Set the minimum for sandbox-shaped construction.
process.env.SP_API_CLIENT_ID ||= "sandbox-client";
process.env.SP_API_CLIENT_SECRET ||= "sandbox-secret";
process.env.TOKEN_ENDPOINT ||= "http://localhost:9110/auth/o2/token";
process.env.DEV_USER = "dev@example.com";
process.env.DEV_PASSWORD = "devpassword1";

let server;
let baseUrl;
let dir;

/** Minimal cookie jar: remember Set-Cookie and echo it back. */
function makeFetch() {
  let cookie = null;
  return async (path, options = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) },
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return res;
  };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "spapi-server-"));
  const { app } = await createApp({ storePath: join(dir, "store.json") });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("session guard", () => {
  test("config is public", async () => {
    const res = await fetch(`${baseUrl}/api/config`);
    assert.equal(res.status, 200);
  });

  test("config exposes non-secret settings and no secret values", async () => {
    const res = await fetch(`${baseUrl}/api/config`);
    assert.equal(res.status, 200);
    const body = await res.json();

    // The App Settings page reads config.settings — assert the shape it renders.
    assert.ok(body.settings, "config should carry a settings block");
    assert.equal(body.settings.mode, body.mode, "settings.mode should match top-level mode");
    assert.ok(body.settings.tokenEndpoint, "settings should report the LWA token endpoint");
    assert.ok(body.settings.apiEndpoints, "settings should report the SP-API endpoints");
    assert.equal(typeof body.settings.credentialsPresent, "boolean");

    // Nothing here may carry a secret VALUE — credentials are present/absent only.
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes("sandbox-secret"), "the client secret must never be exposed");
    assert.ok(!serialized.includes("devpassword1"), "the dev password must never be exposed");
  });

  test("partners require a session", async () => {
    const res = await fetch(`${baseUrl}/api/partners`);
    assert.equal(res.status, 401);
  });

  test("the application API namespace requires a session", async () => {
    // The session guard protects the whole /api namespace before any module routes, so any
    // path under /api/apps is 401 without a session — even with no applications registered.
    const res = await fetch(`${baseUrl}/api/apps/example/resource`);
    assert.equal(res.status, 401);
  });

  test("/api/auth/me reports null when signed out, not 401", async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user, null);
  });
});

describe("login flow", () => {
  let call;
  beforeEach(() => (call = makeFetch()));

  test("wrong credentials are rejected", async () => {
    const res = await call("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "dev@example.com", password: "wrong" }),
    });
    assert.equal(res.status, 401);
  });

  test("the seeded dev user can sign in and then reach protected routes", async () => {
    const login = await call("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "dev@example.com", password: "devpassword1" }),
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).user.username, "dev@example.com");

    const partners = await call("/api/partners");
    assert.equal(partners.status, 200, "a signed-in user should reach /api/partners");

    const me = await call("/api/auth/me");
    assert.equal((await me.json()).user.username, "dev@example.com");
  });

  test("logout ends the session", async () => {
    await call("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "dev@example.com", password: "devpassword1" }),
    });
    await call("/api/auth/logout", { method: "POST" });
    const after = await call("/api/partners");
    assert.equal(after.status, 401, "the session should be gone after logout");
  });
});

describe("regression: OAuth and session hardening", () => {
  async function signedIn() {
    const call = makeFetch();
    const res = await call("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "dev@example.com", password: "devpassword1" }),
    });
    assert.equal(res.status, 200);
    return call;
  }

  async function createPartner(call, extra = {}) {
    const res = await call("/api/partners", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Regression Co", marketplace: "US", ...extra }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).partner;
  }

  test("a malformed session cookie is treated as signed out, not a 500", async () => {
    for (const path of ["/api/config", "/api/auth/me", "/api/partners"]) {
      const res = await fetch(`${baseUrl}${path}`, { headers: { cookie: "sp_api_session=%E0" } });
      assert.notEqual(res.status, 500, `${path} should not 500 on a malformed cookie`);
    }
  });

  test("/oauth/authorize requires a session", async () => {
    const call = await signedIn();
    const partner = await createPartner(call);
    const anon = await fetch(`${baseUrl}/oauth/authorize?partnerId=${partner.partnerId}`);
    assert.equal(anon.status, 401);
    const authed = await call(`/oauth/authorize?partnerId=${partner.partnerId}`);
    assert.equal(authed.status, 200);
  });

  test("a website-flow state is only accepted from the session that started it", async () => {
    const owner = await signedIn();
    const partner = await createPartner(owner);
    const { state } = await (await owner(`/oauth/authorize?partnerId=${partner.partnerId}`)).json();

    const anon = await fetch(`${baseUrl}/oauth/redirect?state=${state}&spapi_oauth_code=attacker`);
    assert.equal(anon.status, 403);
    const body = await anon.json();
    assert.equal(body.code, "STATE_SESSION_MISMATCH");
  });

  test("/oauth/appstore refuses non-Amazon callback URIs and creates nothing", async () => {
    const call = await signedIn();
    const before = (await (await call("/api/partners")).json()).partners.length;
    for (const uri of ["https://evil.example/", "javascript:alert(1)", "notaurl", "http://sellercentral.amazon.com/x", "https://sellercentral.amazon.com.evil.example/"]) {
      const res = await fetch(
        `${baseUrl}/oauth/appstore?amazon_callback_uri=${encodeURIComponent(uri)}&amazon_state=s`,
        { redirect: "manual" }
      );
      assert.equal(res.status, 400, `${uri} should be rejected`);
    }
    const after = (await (await call("/api/partners")).json()).partners.length;
    assert.equal(after, before, "rejected App Store requests must not create partner records");
  });

  test("/oauth/appstore redirects to a genuine Seller Central callback", async () => {
    const uri = "https://sellercentral.amazon.co.uk/apps/authorize/confirm/amzn1.sp.solution.x";
    const res = await fetch(
      `${baseUrl}/oauth/appstore?amazon_callback_uri=${encodeURIComponent(uri)}&amazon_state=s&selling_partner_id=AREG1`,
      { redirect: "manual" }
    );
    assert.equal(res.status, 302);
    assert.ok(res.headers.get("location").startsWith("https://sellercentral.amazon.co.uk/"));
  });

  test("a REVOKED partner cannot mint tokens", async () => {
    const call = await signedIn();
    const partner = await createPartner(call, { refreshToken: "Atzr|x" });
    await call(`/api/partners/${partner.partnerId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "REVOKED" }),
    });
    const res = await call(`/api/tokens/${partner.partnerId}/refresh`, { method: "POST" });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "PARTNER_DISABLED");
  });

  test("an invalid RDT request is a 400, not a 500", async () => {
    const call = await signedIn();
    const partner = await createPartner(call, { refreshToken: "Atzr|x" });
    const res = await call(`/api/tokens/${partner.partnerId}/rdt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ restrictedResources: [] }),
    });
    assert.equal(res.status, 400);
  });
});

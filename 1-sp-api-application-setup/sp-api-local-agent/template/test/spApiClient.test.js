/**
 * Tests for token handling and the store.
 *
 * These run against a throwaway LWA server started in-process, so no credentials, no
 * network, and no sandbox processes are required: `npm test` works on a clean checkout.
 *
 * The cases here are the ones that cost real debugging time in production integrations —
 * rotation, revocation, cache expiry, and credential redaction.
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SpApiClient, ReauthorizationRequiredError, SpApiError, SCOPES } from "../src/server/lib/spApiClient.js";
import { openStore, redactPartner, redactUser, PARTNER_STATUS } from "../src/server/lib/store.js";
import { resolveMarketplaceId, regionForMarketplace, resolveEndpoint, consentEndpoint } from "../src/server/lib/regions.js";

// --- a minimal LWA + SP-API test double -------------------------------------

/** Records every request so tests can assert on what was actually sent. */
const calls = [];
let server;
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      calls.push({ method: req.method, path: url.pathname, query: url.searchParams, body: raw, headers: req.headers });
      res.setHeader("Content-Type", "application/json");

      if (url.pathname === "/auth/o2/token") {
        const p = new URLSearchParams(raw);
        const refresh = p.get("refresh_token") || "";
        if (refresh.includes("REVOKED")) {
          res.writeHead(400);
          return res.end(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }));
        }
        if (refresh.includes("SERVERERR")) {
          res.writeHead(500);
          return res.end(JSON.stringify({ error: "server_error" }));
        }
        if (refresh.includes("NOTJSON")) {
          res.writeHead(200);
          return res.end("<html>not json</html>");
        }
        const body = {
          access_token: `Atza|${p.get("grant_type")}-${calls.length}`,
          token_type: "bearer",
          expires_in: refresh.includes("SHORT") ? 1 : 3600,
        };
        if (p.get("grant_type") === "refresh_token") {
          body.refresh_token = refresh.includes("ROTATE") ? "Atzr|NEW-ROTATED" : refresh;
        }
        if (p.get("grant_type") === "authorization_code") body.refresh_token = "Atzr|FROM-CODE";
        res.writeHead(200);
        return res.end(JSON.stringify(body));
      }

      if (url.pathname === "/tokens/2021-03-01/restrictedDataToken") {
        res.writeHead(200);
        return res.end(JSON.stringify({ restrictedDataToken: "Atzr|RDT", expiresIn: 3600 }));
      }
      if (url.pathname === "/boom") {
        res.writeHead(429);
        return res.end(JSON.stringify({ errors: [{ code: "QuotaExceeded" }] }));
      }
      res.writeHead(200);
      res.end(JSON.stringify({ payload: { ok: true, query: url.search } }));
    });
  });
  // Loopback only: a test server has no business accepting connections from the network.
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());
beforeEach(() => (calls.length = 0));

const makeClient = (over = {}) =>
  new SpApiClient({
    clientId: "test-client",
    clientSecret: "test-secret",
    tokenEndpoint: `${baseUrl}/auth/o2/token`,
    endpoint: baseUrl,
    ...over,
  });

// --- tests ------------------------------------------------------------------

describe("SpApiClient construction", () => {
  test("requires credentials", () => {
    assert.throws(() => new SpApiClient({}), /requires clientId and clientSecret/);
    assert.throws(() => new SpApiClient({ clientId: "a" }), /requires clientId and clientSecret/);
  });

  test("resolves the endpoint from the region when none is given", () => {
    const client = new SpApiClient({ clientId: "a", clientSecret: "b", region: "EU" });
    assert.equal(client.endpoint, resolveEndpoint("EU"));
  });
});

describe("refresh token handling", () => {
  test("returns an access token and reports no rotation when the token is echoed", async () => {
    const result = await makeClient().refreshAccessToken({ refreshToken: "Atzr|STABLE" });
    assert.match(result.accessToken, /^Atza\|/);
    assert.equal(result.rotatedRefreshToken, null);
  });

  test("reports a rotated refresh token so the caller can persist it", async () => {
    const result = await makeClient().refreshAccessToken({ refreshToken: "Atzr|ROTATE-1" });
    assert.equal(result.rotatedRefreshToken, "Atzr|NEW-ROTATED");
  });

  test("invalid_grant becomes ReauthorizationRequiredError, not a generic failure", async () => {
    await assert.rejects(
      () => makeClient().refreshAccessToken({ refreshToken: "Atzr|REVOKED" }),
      (err) => err instanceof ReauthorizationRequiredError && err.code === "REAUTHORIZATION_REQUIRED"
    );
  });

  test("other LWA failures stay SpApiError, so callers do not force reauthorization", async () => {
    await assert.rejects(
      () => makeClient().refreshAccessToken({ refreshToken: "Atzr|SERVERERR" }),
      (err) => err instanceof SpApiError && !(err instanceof ReauthorizationRequiredError) && err.status === 500
    );
  });

  test("a non-JSON LWA response is reported without dumping the whole page", async () => {
    await assert.rejects(
      () => makeClient().refreshAccessToken({ refreshToken: "Atzr|NOTJSON" }),
      /non-JSON/
    );
  });

  test("uses the partner's own credentials when it is self-authorized", async () => {
    await makeClient().refreshAccessToken({
      refreshToken: "Atzr|X",
      clientId: "partner-client",
      clientSecret: "partner-secret",
    });
    const sent = new URLSearchParams(calls.at(-1).body);
    assert.equal(sent.get("client_id"), "partner-client");
    assert.equal(sent.get("client_secret"), "partner-secret");
  });

  test("falls back to application credentials otherwise", async () => {
    await makeClient().refreshAccessToken({ refreshToken: "Atzr|X" });
    assert.equal(new URLSearchParams(calls.at(-1).body).get("client_id"), "test-client");
  });
});

describe("token cache", () => {
  test("a second call for the same partner does not hit LWA again", async () => {
    const client = makeClient();
    const partner = { partnerId: "p1", refreshToken: "Atzr|A" };
    await client.getAccessToken(partner);
    const afterFirst = calls.length;
    await client.getAccessToken(partner);
    assert.equal(calls.length, afterFirst, "expected the cached token to be reused");
  });

  test("a token expiring inside the safety margin is refreshed rather than reused", async () => {
    const client = makeClient();
    const partner = { partnerId: "p2", refreshToken: "Atzr|SHORT" };
    await client.getAccessToken(partner);
    const afterFirst = calls.length;
    // expires_in=1 is well inside EXPIRY_MARGIN_MS, so this must not be served from cache.
    await client.getAccessToken(partner);
    assert.ok(calls.length > afterFirst, "expected a near-expiry token to be refreshed");
  });

  test("invalidate() drops a single partner without clearing everyone", async () => {
    const client = makeClient();
    await client.getAccessToken({ partnerId: "keep", refreshToken: "Atzr|A" });
    await client.getAccessToken({ partnerId: "drop", refreshToken: "Atzr|B" });
    client.invalidate("drop");
    const before = calls.length;
    await client.getAccessToken({ partnerId: "keep", refreshToken: "Atzr|A" });
    assert.equal(calls.length, before, "the kept partner should still be cached");
    await client.getAccessToken({ partnerId: "drop", refreshToken: "Atzr|B" });
    assert.ok(calls.length > before, "the dropped partner should have been refetched");
  });

  test("grantless tokens are cached per scope", async () => {
    const client = makeClient();
    await client.getGrantlessToken(SCOPES.NOTIFICATIONS);
    const afterFirst = calls.length;
    await client.getGrantlessToken(SCOPES.NOTIFICATIONS);
    assert.equal(calls.length, afterFirst);
    await client.getGrantlessToken(SCOPES.CLIENT_SECRET_ROTATION);
    assert.ok(calls.length > afterFirst, "a different scope needs its own token");
  });

  test("getGrantlessToken requires a scope", async () => {
    await assert.rejects(() => makeClient().getGrantlessToken(), /scope is required/);
  });
});

describe("rotation persistence", () => {
  test("onRotate runs before the access token is returned", async () => {
    const client = makeClient();
    const order = [];
    const token = await client.getAccessToken(
      { partnerId: "p3", refreshToken: "Atzr|ROTATE-2" },
      {
        onRotate: async (t) => {
          await new Promise((r) => setTimeout(r, 10));
          order.push(`persisted:${t}`);
        },
      }
    );
    order.push("returned");
    // If persistence happened after the return, a crash in between would leave a live
    // access token whose refresh token had already been discarded by Amazon.
    assert.deepEqual(order, ["persisted:Atzr|NEW-ROTATED", "returned"]);
    assert.match(token, /^Atza\|/);
  });

  test("a failing onRotate surfaces instead of being swallowed", async () => {
    await assert.rejects(
      () =>
        makeClient().getAccessToken(
          { partnerId: "p4", refreshToken: "Atzr|ROTATE-3" },
          { onRotate: () => Promise.reject(new Error("disk full")) }
        ),
      /disk full/
    );
  });
});

describe("SP-API calls", () => {
  test("sends x-amz-access-token and no other auth header", async () => {
    await makeClient().call({ partnerId: "p5", refreshToken: "Atzr|A" }, { path: "/orders/v0/orders" });
    const apiCall = calls.at(-1);
    assert.ok(apiCall.headers["x-amz-access-token"], "the access token header is required");
    // SP-API is bearer-token only. An Authorization header here would mean someone
    // reintroduced SigV4 signing, which the API does not use.
    assert.equal(apiCall.headers.authorization, undefined);
  });

  test("serializes array query parameters as a comma-joined list", async () => {
    await makeClient().call(
      { partnerId: "p6", refreshToken: "Atzr|A" },
      {
        path: "/orders/v0/orders",
        query: { MarketplaceIds: ["ATVPDKIKX0DER", "A2EUQ1WTGCTBG2"], Skip: undefined, Empty: null },
      }
    );
    const { query } = calls.at(-1);
    // SP-API expects MarketplaceIds=a,b rather than a repeated parameter.
    assert.equal(query.get("MarketplaceIds"), "ATVPDKIKX0DER,A2EUQ1WTGCTBG2");
    assert.equal(query.getAll("MarketplaceIds").length, 1);
    assert.ok(!query.has("Skip"), "undefined values must be omitted");
    assert.ok(!query.has("Empty"), "null values must be omitted");
  });

  test("non-2xx responses raise SpApiError carrying the status and body", async () => {
    await assert.rejects(
      () => makeClient().call({ partnerId: "p7", refreshToken: "Atzr|A" }, { path: "/boom" }),
      (err) => err instanceof SpApiError && err.status === 429 && err.body.errors[0].code === "QuotaExceeded"
    );
  });

  test("an explicit accessToken bypasses token acquisition", async () => {
    const client = makeClient();
    await client.call({ partnerId: "p8" }, { path: "/orders/v0/orders", accessToken: "Atzr|RDT" });
    assert.ok(
      calls.every((c) => c.path !== "/auth/o2/token"),
      "passing an RDT should not trigger an LWA call"
    );
  });

  test("path is required", async () => {
    await assert.rejects(() => makeClient().call({ refreshToken: "x" }, {}), /path is required/);
  });
});

describe("restricted data tokens", () => {
  test("returns the RDT", async () => {
    const result = await makeClient().getRestrictedDataToken({ partnerId: "p9", refreshToken: "Atzr|A" }, [
      { method: "GET", path: "/orders/v0/orders" },
    ]);
    assert.equal(result.restrictedDataToken, "Atzr|RDT");
  });

  test("rejects resources missing method or path", async () => {
    const client = makeClient();
    const partner = { partnerId: "p10", refreshToken: "Atzr|A" };
    await assert.rejects(() => client.getRestrictedDataToken(partner, []), /non-empty array/);
    await assert.rejects(() => client.getRestrictedDataToken(partner, [{ path: "/x" }]), /method` and `path`/);
  });
});

describe("authorization code exchange", () => {
  test("returns a refresh token and forwards the redirect URI", async () => {
    const result = await makeClient().exchangeAuthorizationCode({
      code: "code-1",
      redirectUri: "http://localhost:3000/oauth/redirect",
    });
    assert.equal(result.refreshToken, "Atzr|FROM-CODE");
    const sent = new URLSearchParams(calls.at(-1).body);
    assert.equal(sent.get("redirect_uri"), "http://localhost:3000/oauth/redirect");
  });

  test("code is required", async () => {
    await assert.rejects(() => makeClient().exchangeAuthorizationCode({}), /code is required/);
  });
});

describe("store", () => {
  let dir;
  let store;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "spapi-store-"));
    store = await openStore(join(dir, "store.json"));
  });

  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("a partner with a refresh token is ACTIVE, one without is PENDING_AUTH", async () => {
    const active = await store.createPartner({ name: "A", refreshToken: "Atzr|X" });
    const pending = await store.createPartner({ name: "B" });
    assert.equal(active.status, PARTNER_STATUS.ACTIVE);
    assert.equal(pending.status, PARTNER_STATUS.PENDING_AUTH);
  });

  test("state tokens are single-use", async () => {
    const state = await store.createState({ partnerId: "p" });
    assert.equal((await store.consumeState(state)).partnerId, "p");
    assert.equal(await store.consumeState(state), null);
  });

  test("an expired state token does not verify", async () => {
    const state = await store.createState({ partnerId: "p" });
    store.data.oauthState[state].expiresAt = Date.now() - 1;
    assert.equal(await store.consumeState(state), null);
  });

  test("expired state tokens are pruned rather than accumulating", async () => {
    const stale = await store.createState({ partnerId: "old" });
    store.data.oauthState[stale].expiresAt = Date.now() - 1;
    await store.createState({ partnerId: "new" });
    assert.ok(!(stale in store.data.oauthState), "the expired token should have been pruned");
  });

  test("inherited property names are not records", async () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      assert.equal(await store.consumeState(key), null, `state ${key}`);
      assert.equal(store.getPartner(key), null, `partner ${key}`);
      assert.equal(store.getUser(key), null, `user ${key}`);
      assert.equal(store.getSessionUser(key), null, `session ${key}`);
      assert.equal(await store.updatePartner(key, { name: "x" }), null, `update ${key}`);
    }
    assert.equal(Object.getPrototypeOf(store.data.partners), null, "the partners table keeps a null prototype");
  });

  test("a store reloaded from disk keeps its records and its null-prototype tables", async () => {
    const partner = await store.createPartner({ name: "Persisted", refreshToken: "Atzr|P" });
    const state = await store.createState({ partnerId: partner.partnerId });
    const reloaded = await openStore(store.path);
    assert.equal(reloaded.getPartner(partner.partnerId)?.name, "Persisted");
    assert.equal(reloaded.getPartner("__proto__"), null);
    assert.equal((await reloaded.consumeState(state))?.partnerId, partner.partnerId);
  });

  test("token history stores fingerprints, never whole tokens", async () => {
    await store.recordTokenEvent({
      partnerId: "p",
      reason: "rotated",
      oldToken: "Atzr|SECRET-OLD-123456",
      newToken: "Atzr|SECRET-NEW-abcdef",
    });
    const [event] = store.tokenHistory("p");
    assert.equal(event.oldTokenFingerprint, "…123456");
    assert.ok(!JSON.stringify(event).includes("SECRET"), "the raw token must not be persisted");
  });

  test("redactPartner hides both the refresh token and the client secret", () => {
    const redacted = redactPartner({ name: "x", refreshToken: "Atzr|A", clientSecret: "shh" });
    assert.equal(redacted.refreshToken, "[REDACTED]");
    assert.equal(redacted.clientSecret, "[REDACTED]");
    assert.equal(redacted.name, "x");
  });

  test("data survives a reopen", async () => {
    const created = await store.createPartner({ name: "Persisted" });
    const reopened = await openStore(join(dir, "store.json"));
    assert.equal(reopened.getPartner(created.partnerId).name, "Persisted");
  });

  test("concurrent writes do not lose updates", async () => {
    const partner = await store.createPartner({ name: "Racer" });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.updatePartner(partner.partnerId, { [`field${i}`]: i }))
    );
    const final = store.getPartner(partner.partnerId);
    for (let i = 0; i < 20; i++) assert.equal(final[`field${i}`], i, `field${i} was lost`);
  });
});

describe("users and sessions", () => {
  let dir;
  let store;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "spapi-users-"));
    store = await openStore(join(dir, "store.json"));
  });

  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("a created user can be verified with the right password only", async () => {
    await store.createUser({ username: "alice@example.com", password: "hunter2pass" });
    assert.ok(store.verifyCredentials("alice@example.com", "hunter2pass"), "correct password should verify");
    assert.equal(store.verifyCredentials("alice@example.com", "wrong"), null);
    assert.equal(store.verifyCredentials("nobody@example.com", "hunter2pass"), null);
  });

  test("username match is case-insensitive", async () => {
    await store.createUser({ username: "Bob@Example.com", password: "password123" });
    assert.ok(store.verifyCredentials("bob@example.com", "password123"));
  });

  test("the password hash is never the plaintext and redactUser removes it", async () => {
    const user = await store.createUser({ username: "carol", password: "sup3rsecret" });
    assert.ok(!JSON.stringify(user.passwordHash).includes("sup3rsecret"), "hash must not contain the plaintext");
    assert.equal(redactUser(user).passwordHash, undefined);
  });

  test("a session resolves to its user until deleted", async () => {
    const user = await store.createUser({ username: "dave", password: "password123" });
    const token = await store.createSession(user.userId);
    assert.equal(store.getSessionUser(token).userId, user.userId);
    await store.deleteSession(token);
    assert.equal(store.getSessionUser(token), null);
  });

  test("an expired session does not resolve", async () => {
    const user = await store.createUser({ username: "erin", password: "password123" });
    const token = await store.createSession(user.userId);
    store.data.sessions[token].expiresAt = Date.now() - 1;
    assert.equal(store.getSessionUser(token), null);
  });

  test("setPassword changes which password verifies", async () => {
    const user = await store.createUser({ username: "frank", password: "oldpassword1" });
    await store.setPassword(user.userId, "newpassword2");
    assert.equal(store.verifyCredentials("frank", "oldpassword1"), null);
    assert.ok(store.verifyCredentials("frank", "newpassword2"));
  });
});

describe("regions", () => {
  test("maps a country code to a marketplace ID", () => {
    assert.equal(resolveMarketplaceId("US"), "ATVPDKIKX0DER");
    assert.equal(resolveMarketplaceId("DE"), "A1PA6795UKMFR9");
    assert.equal(resolveMarketplaceId("JP"), "A1VC38T7YXB528");
  });

  test("accepts a marketplace ID unchanged, so either form works", () => {
    assert.equal(resolveMarketplaceId("ATVPDKIKX0DER"), "ATVPDKIKX0DER");
  });

  test("finds the region that owns a marketplace", () => {
    assert.equal(regionForMarketplace("US"), "NA");
    assert.equal(regionForMarketplace("UK"), "EU");
    assert.equal(regionForMarketplace("AU"), "FE");
  });

  test("rejects unknown marketplaces and regions", () => {
    assert.throws(() => resolveMarketplaceId("ZZ"), /Unknown marketplace/);
    assert.throws(() => resolveEndpoint("XX"), /Unknown region/);
  });

  // Hosts from the SP-API docs: Seller Central URLs and Vendor Central URLs by marketplace.
  const CENTRAL_HOSTS = {
    CA: ["https://sellercentral.amazon.ca", "https://vendorcentral.amazon.ca"],
    US: ["https://sellercentral.amazon.com", "https://vendorcentral.amazon.com"],
    MX: ["https://sellercentral.amazon.com.mx", "https://vendorcentral.amazon.com.mx"],
    BR: ["https://sellercentral.amazon.com.br", "https://vendorcentral.amazon.com.br"],
    ES: ["https://sellercentral-europe.amazon.com", "https://vendorcentral.amazon.es"],
    UK: ["https://sellercentral-europe.amazon.com", "https://vendorcentral.amazon.co.uk"],
    FR: ["https://sellercentral-europe.amazon.com", "https://vendorcentral.amazon.fr"],
    BE: ["https://sellercentral.amazon.com.be", "https://vendorcentral.amazon.com.be"],
    NL: ["https://sellercentral.amazon.nl", "https://vendorcentral.amazon.nl"],
    DE: ["https://sellercentral-europe.amazon.com", "https://vendorcentral.amazon.de"],
    IT: ["https://sellercentral-europe.amazon.com", "https://vendorcentral.amazon.it"],
    SE: ["https://sellercentral.amazon.se", "https://vendorcentral.amazon.se"],
    PL: ["https://sellercentral.amazon.pl", "https://vendorcentral.amazon.pl"],
    EG: ["https://sellercentral.amazon.eg", "https://vendorcentral.amazon.me"],
    TR: ["https://sellercentral.amazon.com.tr", "https://vendorcentral.amazon.com.tr"],
    SA: ["https://sellercentral.amazon.sa", "https://vendorcentral.amazon.me"],
    AE: ["https://sellercentral.amazon.ae", "https://vendorcentral.amazon.me"],
    IN: ["https://sellercentral.amazon.in", "https://www.vendorcentral.in"],
    SG: ["https://sellercentral.amazon.sg", "https://vendorcentral.amazon.com.sg"],
    AU: ["https://sellercentral.amazon.com.au", "https://vendorcentral.amazon.com.au"],
    JP: ["https://sellercentral.amazon.co.jp", "https://vendorcentral.amazon.co.jp"],
  };

  test("the consent page is the partner's own marketplace's Seller or Vendor Central", () => {
    for (const [country, [seller, vendor]] of Object.entries(CENTRAL_HOSTS)) {
      assert.equal(consentEndpoint({ type: "seller", marketplace: country }), `${seller}/apps/authorize/consent`, country);
      assert.equal(consentEndpoint({ type: "vendor", marketplace: country }), `${vendor}/apps/authorize/consent`, country);
    }
  });

  test("the consent page resolves from a marketplace ID too, and rejects unknown ones", () => {
    assert.equal(
      consentEndpoint({ type: "seller", marketplace: "A1VC38T7YXB528" }),
      "https://sellercentral.amazon.co.jp/apps/authorize/consent"
    );
    assert.throws(() => consentEndpoint({ type: "seller", marketplace: "ZZ" }), /Unknown marketplace/);
  });
});

describe("regression: routing, concurrency, and store resilience", () => {
  test("a partner's region picks its endpoint when the client is not pinned", () => {
    const client = new SpApiClient({ clientId: "a", clientSecret: "b", region: "NA" });
    assert.equal(client.endpointFor({ region: "EU" }), resolveEndpoint("EU"));
    assert.equal(client.endpointFor({ region: "FE" }), resolveEndpoint("FE"));
    assert.equal(client.endpointFor({}), resolveEndpoint("NA"), "no region falls back to the client default");
    assert.equal(client.endpointFor({ region: "EU", apiEndpoint: "http://override" }), "http://override");
  });

  test("an explicitly pinned client endpoint overrides partner regions", () => {
    assert.equal(makeClient().endpointFor({ region: "EU" }), baseUrl);
  });

  test("concurrent refreshes for one partner share a single LWA exchange and one rotation", async () => {
    const client = makeClient();
    const partner = { partnerId: "p-concurrent", refreshToken: "Atzr|ROTATE-concurrent" };
    let rotations = 0;
    const onRotate = async () => {
      rotations += 1;
      await new Promise((r) => setTimeout(r, 20));
    };
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        i % 2 ? client.refreshPartner(partner, { onRotate }) : client.getAccessToken(partner, { onRotate })
      )
    );
    const tokenCalls = calls.filter((c) => c.path === "/auth/o2/token");
    assert.equal(tokenCalls.length, 1, "only one refresh_token exchange should reach LWA");
    assert.equal(rotations, 1, "the rotated token should be persisted exactly once");
    const accessTokens = results.map((r) => (typeof r === "string" ? r : r.accessToken));
    assert.equal(new Set(accessTokens).size, 1);

    // Once settled, a new forced refresh goes to LWA again.
    await client.refreshPartner(partner);
    assert.equal(calls.filter((c) => c.path === "/auth/o2/token").length, 2);
  });

  test("one failed write does not poison later writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spapi-store-"));
    try {
      const store = await openStore(join(dir, "store.json"));
      const original = store.path;
      store.path = join(dir, "missing-dir", "store.json"); // rename into a nonexistent dir fails
      await assert.rejects(store.createPartner({ name: "doomed" }));
      store.path = original;
      const ok = await store.createPartner({ name: "survivor" });
      assert.equal(ok.name, "survivor", "writes after a failure should still succeed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("updatePartner accepts a function of the current record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spapi-store-"));
    try {
      const store = await openStore(join(dir, "store.json"));
      const p = await store.createPartner({ name: "v" });
      await Promise.all(
        Array.from({ length: 5 }, () =>
          store.updatePartner(p.partnerId, (cur) => ({ tokenVersion: (cur.tokenVersion || 0) + 1 }))
        )
      );
      assert.equal(store.getPartner(p.partnerId).tokenVersion, 5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

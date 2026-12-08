---
name: debug-live-call
description: Diagnose a failing SP-API call or authorization error — invalid_grant, 403 Unauthorized, 400 InvalidInput, 429 throttling, RDT and PII access, refresh-token rotation. Use when a request fails against Amazon and the cause is not obvious.
---

# Diagnose a failing SP-API call

Most SP-API failures are one of a handful of specific problems wearing a generic status
code. Identify which before changing code.

## First: separate auth from request

Run the connectivity test. It calls `getMarketplaceParticipations`, which needs no
parameters and returns no PII, so it isolates auth from everything else. The app's API is
behind the session guard, so sign in first and reuse the cookie:

```bash
curl -s -c cookies.txt -X POST localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"dev@example.com","password":"changeme123"}'

curl -s -b cookies.txt -X POST localhost:3000/api/tokens/<partnerId>/test
```

This needs amazon-sandbox or live mode. The local mock does not implement the Sellers API, so
in sandbox mode the test reports `502` with the mock's `404 NotFound` body; use
`POST /api/tokens/<partnerId>/refresh` there to check the LWA side alone.

If this succeeds, **auth works** — the problem is in the failing request's parameters,
path, or permissions, not the credentials. Stop looking at tokens.

If it fails, work the table below.

## By symptom

### `invalid_grant` on token refresh
The refresh token is dead. **Retrying cannot succeed.** Causes: the seller revoked
authorization, the app was suspended, the token was superseded by a rotation that was
never persisted, or it belongs to a different LWA application than the client ID being
sent.

The baseline handles this by moving the partner to `PENDING_AUTH` and surfacing a 409.
The only fix is reauthorization. Check the token history first — if you see a
`refresh_token_rotated` event whose new fingerprint does not match what is stored, the
rotation was lost and that is the root cause:

```bash
curl -s -b cookies.txt localhost:3000/api/partners/<partnerId>/token-history
```

### 403 with a valid access token
This is almost never a credential problem. In order of likelihood:

1. **The operation needs a Restricted Data Token.** Anything returning buyer names,
   addresses, or phone numbers requires an RDT, not a plain access token. Request one for
   the exact resource paths you will call.
2. **The application lacks the required role.** Roles are granted per application in
   Developer Central. Check which role the operation requires with `sp_api_reference`.
3. **The seller did not grant that scope** during authorization.
4. **Wrong region endpoint.** Calling a partner's data against the wrong regional host
   fails as an authorization error rather than a routing error.

### 400 InvalidInput
Check these first, in this order:

1. **A country code where a marketplace ID belongs.** `US` instead of `ATVPDKIKX0DER` is
   the single most common SP-API mistake. Use `resolveMarketplaceId()`.
2. **Date format.** Timestamps must be ISO 8601. Some operations reject a `CreatedAfter`
   in the future or too far in the past.
3. **Array serialization.** `MarketplaceIds` is a comma-joined list, not a repeated
   parameter. The client handles this; hand-rolled `fetch` calls often do not.
4. **Required parameter missing.** Confirm against `sp_api_explore_catalog`, not memory.

### 429 QuotaExceeded
Expected behavior, not a bug. SP-API rate limits are per-operation and often below one
request per second. Add exponential backoff with jitter, honor
`x-amzn-RateLimit-Limit`, and for bulk work switch to the Reports API or notifications
instead of polling.

### `fetch failed` / ECONNREFUSED against localhost
The sandbox is not running. Start it with `start-sandbox`.

### 404 NotFound from the local mock
Not an application bug. Each endpoint is a stateful handler over a persisted store — a `GET`
for a single resource by id returns **404 with code `NotFound`** when that id was never
seeded or created (the message names the id, e.g. `No order "902-9" exists in the sandbox.`).
The mock never fabricates a resource for a read. Seed the id first (or create it through the
matching write operation), then read it back — `GET /__admin/state/{collection}` shows what
is seeded, and `POST /__admin/reset` restores the baseline. An unknown path (one outside the
implemented APIs) also returns 404.

### 501 Not Implemented from the local mock
The path is under one of the implemented API bases (Reports, Orders, FBA Inbound v2024-03-20,
Shipping v2, and the partial FBA Inbound v0) but matches no operation. Reports, Orders, FBA
v2024-03-20, and Shipping v2 are implemented in full, so a 501 there almost always means a malformed path or wrong method,
answered honestly rather than with a fake 200 (message like `GET /foo is not implemented by
this sandbox.`). The `/fba/inbound/v0` base is the exception: only `getLabels` and
`getBillOfLading` are implemented there, so a 501 for another v0 operation (e.g. `getShipments`)
is a genuinely unimplemented operation, not a typo. Check the path and method against `/health`
(the endpoint count, 86) and the operation list in `start-sandbox`.

## Tools

Trace token acquisition and calls without exposing secrets:

```bash
SP_API_TRACE=1 npm start
```

To inspect a response, `sp_api_execute` from the dev MCP issues an actual call. By default
`.mcp.json` points it (and its LWA pre-flight) at the **local sandbox** — `SP_API_BASE_URL`→
`:9120`, `SP_API_OAUTH_URL`→`:9110` — with dummy credentials, so out of the box it exercises
the mock and needs `start-sandbox` running. **Only when the developer has exported real
`SP_API_CLIENT_ID`/`SECRET`/`REFRESH_TOKEN` and real `SP_API_BASE_URL`/`SP_API_OAUTH_URL` does
it hit Amazon** — in that case confirm before using it, and never against a write operation
while debugging.

## Before concluding

State which layer failed — credential, authorization/role, request shape, or rate limit —
and what specifically to change. "Auth is broken" is not a diagnosis. If the evidence is
ambiguous, say what additional signal would distinguish the possibilities rather than
guessing.

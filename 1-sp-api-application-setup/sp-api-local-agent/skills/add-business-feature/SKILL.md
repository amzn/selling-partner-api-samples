---
name: add-business-feature
description: Extend the scaffolded SP-API app with a business capability — order sync, listing updates, inventory feeds, report pipelines, notifications. Use after the baseline is running and the developer names what they want to build.
---

# Add a business feature

The baseline handles auth and provides the shell (login, top nav, partner selector,
Partner Management). This turns it into something that does the developer's actual job by
adding an **application module** — a self-contained folder that owns both a UI (rendered
under the nav bar) and a backend router (calling SP-API through the shared client).

The scope line to hold: **the shell is the baseline's; everything under the nav bar is the
developer's.** You are building inside the extension seam, not editing the shell.

The pattern is the same regardless of feature: look up the real operation in the SP-API
model, create the module folder, register it in two one-line places, then verify it in
**three layers** — against the model, against the sandbox, and in the browser. The model is
the contract authority; the sandbox shows your backend wiring runs; the browser is the only
place the `usePartner()` → backend contract actually exists. Skipping the third is the easy
mistake: a passing test suite and a clean `npm run build` both go green while the tile never
renders or the partner id never reaches your route.

**Definition of done — all four, in order; the feature is not complete until the last one passes:**

1. **Model** — re-read each call against `sp_api_explore_catalog`; the contract holds (§5).
2. **Tests** — the backend suite covers the failure modes, not just the happy path (§6).
3. **Sandbox** — a real run shows the loop and the failure paths execute (§5).
4. **Browser** — `test-frontend` shows the tile renders, the `partnerId` reaches your route,
   and the failure path renders (§7). This is the check #2 and a build cannot substitute for.
   If you genuinely cannot run it, report the frontend as **unverified** — never let a green
   build imply the UI works.

## 0. The application-module contract

An application lives in `src/web/apps/<id>/`:

```
src/web/apps/<id>/
  index.jsx     # descriptor: { id, name, icon, description, path, link, Component, apiBase }
  ui/           # the React UI — everything below the nav bar (the developer's canvas)
  api.js        # an Express router; every SP-API call goes through client.call(partner, …)
```

Two one-line registrations wire it in — nothing else in the shell is edited:

- **Frontend** — in `src/web/apps/registry.js`, import the descriptor and add it to
  `applications`. Home renders a tile and the router mounts the UI automatically.
- **Backend** — in `src/server/appApis.js`, import the router and add
  `{ id, base, router }`. The server mounts it behind the session guard automatically.
  (This second file exists only because the plain-Node server can't import JSX; the app
  folder still owns both halves.)

The UI reads the active partner from the shell with `usePartner()` and calls its own
backend at `apiBase`. The baseline ships with no applications to copy, so start from this
descriptor shape (the fields are what Home and the router read):

```jsx
// src/web/apps/my-app/index.jsx
import { MyApp } from "./ui/MyApp.jsx";

export default {
  id: "my-app",
  name: "My App",
  description: "One line shown on the Home tile.",
  icon: "📦",               // optional
  path: "/apps/my-app/*",    // mounted inside the nav shell
  link: "/apps/my-app",      // where the Home tile links (defaults to path)
  Component: MyApp,
  apiBase: "/api/apps/my-app",
};
```

## 1. Look up the operation in the model before writing anything

The SP-API OpenAPI (Swagger) model is the authoritative contract — not your memory, and
not what the sandbox happens to accept. Read it through the dev MCP before you write code,
and again to verify what you wrote (§5):

- `sp_api_explore_catalog` — the model itself: exact path and method, required vs optional
  parameters and their constraints, request-body schema, response schema, and rate limit.
  Resolve an operation by drilling in — list categories, list a category's endpoints, then
  fetch one by its `<category>_<operation>` id (e.g. `reports_getReports`). A bare
  operation name (`getReports`) may not resolve.
- `sp_api_reference` — the prose documentation for the workflow: tutorials, RDT rules,
  pagination semantics, and status lifecycles.

Establish these before you write code:

1. **Exact path and method** — e.g. `GET /orders/v0/orders`.
2. **Required parameters, and the constraints between them.** `MarketplaceIds` is required
   nearly everywhere and must be a marketplace ID, not a country code (use
   `resolveMarketplaceId()`). Watch for constraints the parameter list alone does not make
   obvious: parameters that are *conditionally* required ("either `reportTypes` or
   `nextToken` is required"), mutually exclusive parameters ("specifying `nextToken` with
   any other parameter causes the request to fail"), enum-bounded values, and min/max item
   counts. The mock does not enforce these; the live API does.
3. **Pagination rule.** Confirm the exact token parameter name and whether the next page
   must repeat the original arguments or send *only* the token — the model and reference
   state which, and getting it backwards fails on the second page.
4. **State preconditions.** Which resource states allow which operations (e.g. only an
   `IN_QUEUE` report can be cancelled). These live in the operation description, not the
   parameter list, so they are easy to miss.
5. **Does it need an RDT?** Anything returning buyer names, addresses, or phone numbers
   does. Those calls need `getRestrictedDataToken()` first, with the resource paths listed.
6. **Rate limit.** Many operations allow well under one request per second. This decides
   whether you need batching or a queue rather than a loop.

## 2. Write the module's backend (`api.js`)

Create `src/web/apps/<id>/api.js` exporting a router factory `({ store, client }) => Router`,
and register it in `src/server/appApis.js`. Go through the shared client — never hand-roll
a `fetch`, or you lose token caching, rotation persistence, and error mapping:

```js
export function myAppRouter({ store, client }) {
  const router = Router();
  router.get("/things", async (req, res, next) => {
    const partner = store.getPartner(req.query.partnerId);
    if (!partner) return res.status(404).json({ error: "Partner not found." });
    const data = await client.call(partner, {
      method: "GET",
      path: "/orders/v0/orders",
      query: {
        MarketplaceIds: resolveMarketplaceId(partner.marketplace),
        CreatedAfter: since,
      },
      onRotate: persistRotation(partner),   // always; rotation is silent otherwise
    });
    res.json(data);
  });
  return router;
}
```

The route is already behind the session guard — the server mounts every app router after
`requireAuth`, so no per-route auth check is needed. The active partner arrives as a
`partnerId` query/body param from the UI's `usePartner()`.

## 3. Write the module's UI (`ui/`)

Build the React UI under `src/web/apps/<id>/ui/` — this is everything below the nav bar,
and it is entirely yours. Read the active partner with `usePartner()`, call your backend
at the descriptor's `apiBase`, and render whatever the feature needs (a left sidebar, a table, a
form). `usePartner()` returns `{ activePartner, activeId, partners, … }`; send `activeId` as
the `partnerId` your backend reads. Then fill in `index.jsx` and add the two registry lines
from §0.

Rules that matter for the backend:

- **Always pass `onRotate`.** A dropped rotated token breaks the integration hours later.
- **Handle `ReauthorizationRequiredError` separately.** It means the partner must
  reauthorize; retrying cannot succeed.
- **Paginate properly.** SP-API returns `NextToken`; when it is present there is more
  data. A first-page-only implementation looks correct in testing and silently loses
  records in production.
- **Never log request bodies or tokens.** Log operation, status, and counts.
- **Redact before responding.** If a partner record reaches the client, run it through
  `redactPartner()`.

## 4. Handle throttling

429 is normal operation, not an exception. Retry with exponential backoff and jitter, and
respect `x-amzn-RateLimit-Limit` when present. Without jitter, concurrent workers
synchronize their retries and make the throttling worse.

For anything high-volume, prefer the alternative to polling:
- **Reports API** for bulk historical data — one report beats thousands of calls.
- **Notifications** for change events instead of a polling loop.

If the developer is about to poll orders on a timer, say that a notification subscription
is the intended design.

## 5. Verify against the model, then the sandbox

These are the first two of three verification layers (the browser is §7), in this order — do
not conflate them, and do not stop at two: a green sandbox says nothing about the UI.

**Model verification (authoritative).** Re-read each SP-API call you wrote against the
model with `sp_api_explore_catalog`, and confirm, per call: the path and method; that
every required parameter is sent; that the conditional and mutually-exclusive constraints
from §1 hold; that pagination follows the model's token rule; and that you only offer an
operation where the resource state allows it.

**The sandbox will not do this for you.** The local mock is deliberately lenient — it
implements only what each workflow needs and does not enforce the full parameter contract,
so a call that "works" against the sandbox can still be
contract-invalid. Two real examples
the mock may accept but Amazon refuses: calling `getReports` with neither `reportTypes` nor
`nextToken`, and cancelling a report that is `IN_PROGRESS` rather than `IN_QUEUE`. Treat any
mismatch with the model as a bug even when the sandbox is green.

**Sandbox verification (runtime).** Once the calls match the contract, run them against the
sandbox to prove the wiring, the token lifecycle, and your error handling actually execute.
Confirm the operation is implemented (only Reports, Orders v0, FBA Inbound, and Shipping
v2 are, plus the two FBA Inbound v0 label operations — see `start-sandbox`), then call your route (through the app's `apiBase`, with a session cookie —
see the login curl in `scaffold-app`, or just drive it from the UI):

```bash
curl 'localhost:9120/health'                 # {status,service,port,operations:86}
curl 'localhost:9120/__admin/state/orders'   # what is seeded in a collection
```

Each endpoint is a stateful handler over the persisted store: a list returns the store items
(empty envelope when nothing is seeded), and a `GET` for a single resource by id returns the
stored row — or **404 with code `NotFound`** when that id was never seeded or created. A 404
read-miss means you need to seed or create the resource first (`POST /__admin/reset` restores
the baseline, or `POST /__admin/regenerate` synthesizes schema-conformant rows into a
collection); it is not necessarily a bug in your code. A **501 Not Implemented** means the
operation belongs to an implemented API but has no handler, and any other path 404s — check
the path and method.

Then exercise the failure paths, which is where the real work is:

```bash
curl -H 'x-sandbox-status: 429' localhost:9120/<path>
```

Forcing an error status always works, for any path — the mock returns the SP-API error
envelope `{errors:[{code,message,details}]}` with the code you asked for.

Confirm your backoff triggers on 429, your reauthorization path triggers on a `REVOKED`
refresh token, and your pagination loop terminates.

For a **report pipeline**, the sandbox is stateful: submit the report and it walks
`IN_QUEUE → IN_PROGRESS → DONE`, one step per read of `getReport`, with a report document
attached at `DONE` that the mock serves at a localhost URL — so you can exercise the whole
submit → poll → fetch-document loop offline. FBA writes work the same way, returning an
`operationId` you poll to `SUCCESS`. The status advances by poll count, not wall clock, so a
tight loop reaches the terminal state immediately. Reset the store
(`curl -X POST localhost:9120/__admin/reset`) before a run so a job starts fresh at
`IN_QUEUE`; state persists to disk otherwise. See `start-sandbox` for the lifecycle details.

**Watch the logs while it runs.** The template gives you three streams for free; you do not
add logging to see them. At boot, `[apps] mounted <id> API at <base>` confirms your §0
backend registration took — if that line is absent, the router never mounted and nothing
else will work. Per request, the server logs `METHOD path status ms`, so you see your route
hit and its status without a debugger. And `SP_API_TRACE=1 npm start` emits the token
lifecycle and every SP-API call — acquisition, rotation, method and path — with no secrets,
which is how you confirm your `client.call` and `onRotate` actually fire. This is the runtime
side of §3's rule: log operation, status, and counts in that same shape; never bodies or
tokens.

## 6. Add a test

Extend `test/` with cases for the failure modes, not just the happy path. The existing
suite shows two patterns: `spApiClient.test.js` uses an in-process HTTP double for client
logic, and `server.test.js` boots the real app via `createApp()` to check routing and the
session guard. Cover the 429 retry, the empty-result case, and pagination termination —
no credentials or sandbox needed. Also assert the contract constraints you found in §1, so
a regression surfaces in the suite rather than only against the live API: that a required
parameter is actually sent (e.g. `reportTypes` defaults in when the caller omits it), and
that an action is hidden or refused for a state that does not allow it (e.g. cancel is
offered only for `IN_QUEUE`). These are exactly the checks the lenient sandbox skips.

## 7. Verify the UI — the contract only exists at runtime

This step is required, not a nice-to-have — it is the one check a passing test suite and a
clean `npm run build` cannot stand in for. The backend suite in §6 proves the router and the
session guard, and the build only proves the JSX compiles; neither says anything about
whether your module's tile renders, routes, and calls the right endpoint with the right
partner. That `usePartner()` → backend contract exists only in the browser. Run
`test-frontend`, scoped to your module, and confirm all three:

- **The tile renders and routes** — your two §0 registry lines actually took effect.
- **The partner propagates** — select a partner, open the module, and confirm its
  `/api/apps/<id>/...` request carries that `partnerId`. Assert on the network request, not
  the pixels; this is the one contract unique to a new module.
- **The failure path renders** — a `REVOKED` partner surfaces a reauthorization message, not
  a blank panel or a silent console error. Force it and look.

If you cannot run the browser loop in this environment, do not silently skip it: say so and
mark the frontend unverified (see the done-gate in the intro). See `test-frontend` for the
browser loop and determinism rules; don't restate them here.

## 8. When it breaks, route by layer

Three different failures need three different tools, and a green sandbox rules out none of
them:

- **An SP-API call fails** (`invalid_grant`, 403, 400, 429, RDT) → `debug-live-call`.
- **The UI fails** (blank page, tile missing, no request fired, `partnerId` absent from the
  request, 401) → `test-frontend`'s failure list. Run it as part of §7 verification, not only
  after a visible break — a missing tile or an unthreaded partner id throws no error, it just
  leaves a feature that quietly does nothing, and a build stays green through all of it.
- **The module seam** is what this skill owns: no `[apps] mounted` line means your
  `appApis.js` entry is wrong; `partnerId` arriving `undefined` server-side means
  `usePartner()` was not threaded into the fetch; a 404 `NotFound` or 501 `Not Implemented`
  from the mock is the resource/operation gap from §5, not your bug.

Model-invalid, wiring-broken, and UI-broken are distinct — name which layer failed before
changing code.

# SP-API App Builder

> [!IMPORTANT]
> This is an **educational example**, not a supported Amazon product. Any integration you
> build on it must be independently tested, secured, and reviewed against your own
> standards before it handles production workloads or real selling partner data. See
> [Hardening](#hardening) before going anywhere near live credentials.

A Claude Code plugin that gives you a **running SP-API application in about a minute, with
no credentials**. It copies a local Node.js app into your project, starts an offline
sandbox that emulates Amazon's LWA token endpoint and answers SP-API calls from
per-endpoint, stateful mock handlers seeded with hand-authored, schema-conformant data, and
provides a subagent that helps you extend the app toward your actual business scenario.

The premise: auth is mandatory, it comes first, it is nobody's business logic, and you
cannot even see it work until Amazon approves an application. This removes that wait.

## What you get

**A multi-user application shell** — a React (Vite) single-page frontend over the Express
backend: local user auth (login required, scrypt-hashed passwords, session cookie), a top
nav with a partner selector and Settings menu, an Applications home, Partner Management,
App Settings, and a user profile with password reset. The shell ships with **no business
applications** — the Applications home starts empty. You add your own as self-contained
modules under `src/web/apps/<id>/` (a UI registered in `src/web/apps/registry.js` and an
API router registered in `src/server/appApis.js`, mounted behind the session guard), and the
`add-business-feature` skill walks the subagent through building one. The shell is
provided; the content under the nav bar is yours.

**A complete auth baseline** behind the shell — the LWA authorization-code flow, both
OAuth entry points (website and Amazon App Store), access-token caching, refresh-token
rotation with persistence, grantless (`client_credentials`) tokens, Restricted Data
Tokens, multi-tenant storage, and multi-region routing. The test suite covers the failure
paths — revocation, rotation-persistence ordering, and the session guard.

**An offline sandbox** — two dependency-free local servers. `lwa-stub.js` answers
`POST /auth/o2/token`, which is what makes an auth application testable with no
credentials at all. The API mock
(`server.js`, the "api" service) answers SP-API calls from **per-endpoint, hand-written
stateful handlers** — there is no generic engine and no recorded fixtures behind it. Four
APIs are implemented today in full: Reports 2021-06-30 (9 operations), Orders v0 (10),
Fulfillment Inbound (FBA) v2024-03-20 (all 45), and Shipping v2 / Amazon Shipping (all 20) —
plus the two Fulfillment Inbound **v0** operations with no v2024-03-20 equivalent
(`getLabels`, `getBillOfLading`). That is **86 routes in all** (Shipping's
`linkCarrierAccount` answers both PUT and POST). Other APIs — Sellers, Listings, Feeds,
Notifications, Tokens (RDT) — are not implemented.
Their seed data is hand-authored to be realistic
*and* to conform to the SP-API OpenAPI models, and validated against those models by the
test suite. On top of that it models the async, mutating lifecycles SP-API is built around
— submit a report and poll it to `DONE`, create an inbound plan and poll
its operation to `SUCCESS`. A request under one of these API bases that matches no operation
returns an honest **501 Not Implemented**, and a path outside every implemented API returns
**404** — never a fabricated 200. See [Stateful lifecycles](#stateful-lifecycles).

**SP-API knowledge in the loop** — the plugin wires up the two
[`sp-api-dev-mcp`](../sp-api-dev-mcp) servers, so the agent looks up real endpoint schemas,
parameters, and rate limits instead of recalling them.

**Browser-driven end-to-end testing** — the plugin also wires up
[`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp), so the
agent can drive the React SPA in a real Chrome: sign in, exercise a partner-scoped flow,
and assert on both the rendered page and the actual `/api` calls. `npm test` covers the
backend; this covers the UI the backend tests can't see. See the `test-frontend` skill.

No AWS account, no Docker, no deploy step, no infrastructure.

## Prerequisites

- **Node.js ≥ 20** — required for `--env-file`, native `fetch`, and `node --test`.
- Claude Code.
- Amazon credentials are **not** needed for sandbox mode, which is the default.
- **Only to run the plugin's own test suite** (or `/__admin/regenerate`): the SP-API
  OpenAPI models, which are not vendored here. They ship in the
  `@amazon-sp-api-release/sp-api-dev-mcp` npm package; install it once (needs network) with
  `npm install --prefix sandbox/.cache/spec-cache @amazon-sp-api-release/sp-api-dev-mcp`
  from the plugin root, or point `SP_API_MODELS_DIR` at an existing copy of its
  `bundled-servers/models` directory. The app, its tests, and the sandbox servers run
  without them.

## Install

This directory is a self-contained plugin marketplace — its `.claude-plugin/marketplace.json`
declares the plugin at its own root (`"source": "."`) — so installing is two commands. In
Claude Code, point the marketplace at the manifest's raw URL (the GitHub `owner/repo`
shorthand only resolves a manifest at the *repo* root, not a subdirectory):

```
/plugin marketplace add https://raw.githubusercontent.com/amzn/selling-partner-api-samples/main/1-sp-api-application-setup/sp-api-local-agent/.claude-plugin/marketplace.json
/plugin install sp-api-app-builder@sp-api-local-agent
```

> The remote form works once this `.claude-plugin/marketplace.json` is merged to the default
> branch. Until then, swap `main` for your branch, or use the local-clone commands below.

Or from a local clone — point the marketplace at **this directory**, since it now carries its
own manifest:

```bash
git clone https://github.com/amzn/selling-partner-api-samples.git
claude plugin marketplace add ./selling-partner-api-samples/1-sp-api-application-setup/sp-api-local-agent
claude plugin install sp-api-app-builder@sp-api-local-agent
```

Restart Claude Code, then confirm all the components loaded:

```bash
claude plugin details sp-api-app-builder
```

You should see **6 skills, 1 agent, and 3 MCP servers**, and `claude plugin list` should
report `✔ enabled`. The `bin/` scripts (`start-sandbox`, `scaffold`, …) are added to the
agent's `PATH` automatically.

To confirm the subagent is really available, ask Claude Code which subagent types it has;
`sp-api-app-builder:sp-api-builder` should be among them.

<details>
<summary>Installing without a marketplace</summary>

Symlinking into `~/.claude/skills/` also works and needs no marketplace entry — useful if
you are developing the plugin itself, since edits apply without reinstalling:

```bash
ln -s "$PWD/1-sp-api-application-setup/sp-api-local-agent" ~/.claude/skills/sp-api-app-builder
```

It then resolves as `sp-api-app-builder@skills-dir`. Note that a marketplace install
copies the plugin into `~/.claude/plugins/cache/`, so edits to your clone do *not* take
effect until you run `claude plugin marketplace update sp-api-local-agent`.

</details>

## Uninstall

```
/plugin uninstall sp-api-app-builder@sp-api-local-agent
```

Or from the CLI — `claude plugin uninstall sp-api-app-builder@sp-api-local-agent`. That
removes it from your enabled plugins; the cached copy under `~/.claude/plugins/cache/` is
marked orphaned and swept about 14 days later. To drop the marketplace entry too:

```bash
claude plugin marketplace remove sp-api-local-agent
```

Two things uninstall does **not** clean up:

- **Permission rules in your project's `.claude/settings.local.json`** (or
  `.claude/settings.json` if you scaffolded with `--shared`). If you ran `scaffold`, it
  merged `mcp__plugin_sp-api-app-builder_…` allow/ask entries there. Remove them by hand if
  you don't want them — they become dead no-ops once the plugin's MCP servers are gone.
- **A dev symlink**, if you installed via the `~/.claude/skills/` method above. Claude Code
  never auto-removes it: `rm ~/.claude/skills/sp-api-app-builder`.

Confirm with `claude plugin list` — `sp-api-app-builder` should no longer appear.

## Quick start

Ask the subagent — "scaffold me an SP-API app" — or invoke the skill directly:

```
/sp-api-app-builder:scaffold-app
```

That copies the template into your working directory, seeds `.env` with sandbox defaults,
extends `.gitignore`, and merges MCP tool permissions into `.claude/settings.local.json`. Then:

```bash
npm install
npm run build     # build the React SPA into dist/
npm test          # passing, no credentials or sandbox needed
start-sandbox     # lwa-stub :9110 · api (per-endpoint mock) :9120
npm start         # → http://localhost:3000
```

Open http://localhost:3000 and sign in with the seeded dev user (`DEV_USER` /
`DEV_PASSWORD` from `.env` — `dev@example.com` / `changeme123` by default), then add a
partner in Partner Management and click **Refresh**. The app and both sandbox servers listen
on `127.0.0.1` only; set `HOST` (app) or `SANDBOX_HOST` (sandbox) to bind elsewhere.

Prove the whole loop from the shell, offline (the API is behind the session guard, so log
in first and reuse the cookie):

```bash
curl -s -c cookies.txt -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"dev@example.com","password":"changeme123"}'

curl -s -b cookies.txt -X POST localhost:3000/api/partners -H 'Content-Type: application/json' \
  -d '{"name":"Test Seller","refreshToken":"Atzr|sandbox-test"}'

curl -s -b cookies.txt -X POST localhost:3000/api/tokens/<partnerId>/refresh

curl -s -b cookies.txt 'localhost:3000/api/partners/<partnerId>/token-history'
```

`{"ok": true, "expiresIn": 3600, ...}` from `refresh` means the LWA token exchange worked;
with a refresh token containing `ROTATE`, the response reports `"rotated": true` and the
token history shows the rotation persisted (fingerprints only).

> **Test** (`POST /api/tokens/<partnerId>/test`) calls the Sellers API
> (`getMarketplaceParticipations`), which the local mock does not implement, so in sandbox
> mode it reports `502` with the mock's `404 NotFound` body. It is meaningful in
> amazon-sandbox and live modes. Likewise, Restricted Data Tokens need the Tokens API, which
> the mock does not implement.

## Three modes, one switch

The app infers its mode from the endpoints in `.env`, so the startup banner can never
disagree with where requests actually go.

| Mode | Endpoints | Credentials | What works |
|---|---|---|---|
| **sandbox** (default) | `localhost:9110` / `:9120` | none | Auth flows plus the four mocked APIs, offline |
| **amazon-sandbox** | `sandbox.sellingpartnerapi-*` | real | Real auth, canned data |
| **live** | `sellingpartnerapi-*` | real + authorized partner | Real data, real rate limits |

The local mock's responses conform to the same SP-API OpenAPI models, so code that parses
them parses Amazon's responses too. Amazon's hosted sandbox, however, only answers requests
whose parameters match its static examples, so a request built against the local mock may
need sandbox-specific parameter values in amazon-sandbox mode.

## Deterministic test hooks

The LWA stub reacts to sentinel values in the refresh token, so the paths that are
otherwise painful to reach become one `curl`:

| Refresh token contains | Behavior |
|---|---|
| `ROTATE` | Returns a **new** refresh token — exercises rotation persistence |
| `REVOKED` | `400 invalid_grant` — exercises the reauthorization path |
| `EXPIRE1` | `expires_in: 1` — exercises cache expiry |

An authorization code containing `BADCODE` fails the code exchange, exercising the OAuth
callback's error path.

The mock takes an `x-sandbox-status` header to force a status code, so you can drive your
backoff logic with a 429 on demand:

```bash
curl -H 'x-sandbox-status: 429' localhost:9120/<path>
curl -H 'x-sandbox-status: InvalidInput:400' localhost:9120/<path>
```

A forced 4xx/5xx comes back as the SP-API error envelope `{errors:[{code,message,details}]}`,
which is what lets you drive retry/backoff paths on demand.

Operation and state discovery:

```bash
curl 'localhost:9120/health'                                   # {status,service,port,operations:86}
curl 'localhost:9120/__admin/state'                            # per-collection counts + full snapshot
curl 'localhost:9120/__admin/state/orders'                     # list one collection
```

There is no operation catalog to query: only Reports 2021-06-30, Orders v0, Fulfillment
Inbound (FBA) v2024-03-20 (plus the two v0 bridges), and Shipping v2 are implemented, and
`/health` reports the endpoint count. A path
that belongs to one of those APIs but is not implemented returns **501 Not Implemented**; an
unknown path returns **404 NotFound**; and a read of an id that was never seeded or created
returns **404** — a specific resource you never wrote is never invented.

## Stateful lifecycles

Every implemented operation is a hand-written handler over a shared, persisted resource
store — there is no generic engine and no fixture replay. Reads serve stored rows, lists
paginate the store, writes mutate it, and async writes advance a lifecycle one step at a
time. Progress is driven by **poll count, not the wall clock**, so a tight loop reaches a
terminal state immediately.

```bash
# Submit a report, then poll it. Status advances per read of getReport — deterministic.
curl -s -X POST localhost:9120/reports/2021-06-30/reports \
  -H 'Content-Type: application/json' \
  -d '{"reportType":"GET_FLAT_FILE_OPEN_LISTINGS_DATA","marketplaceIds":["ATVPDKIKX0DER"]}'
# → {"reportId":"…"}   createReport stores it IN_QUEUE; each GET .../reports/{reportId}
#    advances it one step before answering, so successive reads return IN_PROGRESS, then DONE,
#    with a reportDocumentId attached at DONE. The document is then served
#    by the mock itself at a localhost URL (uncompressed).
```

What it gives you, all offline:

- **Seeded with schema-conformant data** — on start the store is populated by a hand-authored
  seeder whose every record is validated against its OpenAPI model definition by the test
  suite. `GET /orders/v0/orders` returns seeded orders, an `AmazonOrderId` it hands back (a
  realistic 3-7-7 digit id) is readable at `GET /orders/v0/orders/{id}`, and a write mutates
  that same record. Ids are drawn from a seeded PRNG so they are reproducible across resets —
  an FBA `inboundPlanId` is exactly 38 characters, an `AmazonOrderId` is 3-7-7 digits.
- **Async reports** — a submitted report starts `IN_QUEUE` and advances one step per read of
  `getReport`, so callers see `IN_PROGRESS` and then `DONE`; a report document is then
  materialized and served by the mock at a
  localhost URL (uncompressed), so the full submit → poll → fetch-document loop runs offline.
- **Async FBA writes** — `createInboundPlan`, `generatePackingOptions`, and
  `confirmPackingOption` each return an `operationId`; `getInboundOperationStatus` advances
  `IN_PROGRESS → SUCCESS` on polling (the first poll is always non-terminal), and the write's
  side effect (e.g. packing options becoming listable) is applied exactly once, on the
  transition to `SUCCESS`.
- **Real pagination** — a list that declares paging returns a page of rows plus a fresh,
  working `nextToken` (an opaque offset token that carries the query context), resolves that
  token to the next slice, and drops it on the last page — so your `while (nextToken)` loop
  walks every page once and terminates.

Known gaps: the FBA document downloads (`getLabels`, `getBillOfLading`, item labels, the
delivery challan) return URLs that the mock does not serve, and the mock does not validate the
`x-amz-access-token` header — a missing or bogus token is accepted.

A path that belongs to one of the implemented APIs but has no handler returns **501 Not
Implemented**; an unknown path returns **404 NotFound**; and a read of an id that was never
seeded or created returns **404** — a specific resource you never wrote is never invented.

Because the store is **persisted** (`sandbox/.state/resources.json`), it survives restarts, so
reset between test runs to restore the hand-authored baseline. Seed management is an HTTP admin
API under `/__admin` (no UI):

```bash
curl localhost:9120/__admin/state                 # per-collection counts + full snapshot
curl -X POST localhost:9120/__admin/reset          # wipe and re-run the seeder (baseline)
curl localhost:9120/__admin/export                 # full {seed, data} snapshot
curl -X POST localhost:9120/__admin/import -d @snapshot.json         # replace all state
curl -X POST localhost:9120/__admin/regenerate \
  -d '{"api":"...","definition":"...","collection":"orders","idField":"AmazonOrderId","count":5}'
```

Individual records are addressable too: `GET /__admin/state/{collection}` lists a collection,
and `GET|PUT|DELETE /__admin/state/{collection}/{id}` reads, upserts, or removes one row.
`GET /__admin/state` lists every collection with its count — 28 of them, covering Reports
(`reports`, `documents`, `reportSchedules`), Orders (`orders`, `orderItems`,
`orderBuyerInfo`, `orderAddresses`, `orderRegulatedInfo`), the FBA Inbound workflow
(`inboundPlans`, `planItems`, `operations`, `packingOptions`, `shipments`, …), and Shipping
(`shippingRates`, `shippingShipments`, `carrierAccounts`, …). The admin API is
unauthenticated, which is why the sandbox binds to loopback only. A malformed JSON body is
rejected with `400`. Set `SANDBOX_PERSIST=0` to run purely in-memory, and
`SANDBOX_LATENCY_MS=<n>` to inject per-request latency.

**What is and is not deterministic:** ids come from a seeded PRNG, so a reset-then-repeat of
the same call sequence reproduces the same ids and lifecycle states. Timestamps do not —
they come from the wall clock, including the seeded orders' `PurchaseDate` values, which are
relative to when the store was seeded. Don't assert on exact timestamps, and expect date
filters such as `CreatedAfter` to depend on when you reset.

## Skills

| Skill | Use it for |
|---|---|
| `scaffold-app` | Copy the baseline in and verify it runs |
| `start-sandbox` | Start/stop the local servers; inspect and manage seed data |
| `add-business-feature` | Add order sync, listings, feeds, reports, notifications |
| `test-frontend` | Drive the SPA in a real browser for end-to-end UI tests |
| `debug-live-call` | Diagnose `invalid_grant`, 403, 400 InvalidInput, 429, RDT problems |
| `harden-integration` | What must change before real seller credentials |

## Safety model

The MCP surface spans three servers, and `scaffold-app` merges **67 tool entries** into
your settings: **57 pre-approved, 10 set to prompt.**

- **SP-API (36 tools).** 28 pre-approved — documentation lookups, catalog exploration,
  workflow authoring, and read-only inspection, none of which have side effects. The
  remaining 8 prompt every time: `sp_api_execute`, `execute_workflow`, `resume_execution`,
  `submit_callback`, `extend_callback_timeout`, `abort_execution`, `delete_workflow`, and
  `workflow_to_nodejs`. Those either issue live SP-API calls, run a workflow against
  Amazon, destroy something, or write to disk.
- **chrome-devtools (31 tools).** 29 pre-approved — navigating, clicking, filling forms,
  screenshots, and reading the console and network in the browser session a test drives.
  Two prompt: `evaluate_script` (arbitrary JavaScript in the page) and
  `upload_file` (reads a local file). The extension, PWA, memory-profiling, and
  third-party-tool families are not listed at all, so they fall through to the default
  (prompt) — none is needed to test the SPA.

This split has to live in **your** project settings, because a plugin's own
`settings.json` cannot carry `permissions.allow`. `scaffold-app` merges it into
`.claude/settings.local.json` — per-user and git-ignored, since pre-approving tools is each
developer's call — and tells you what changed. Pass `--shared` to write it to the committed
`.claude/settings.json` instead, so the whole team gets the same rules. The merge is
**additive only** — it never removes an entry, never changes a value you set, respects an
existing `deny`, and honors wildcards — and it skips a tool either file already covers.
Pass `--no-settings` to manage the files yourself.

If you scaffolded before this default changed, the rules are in `.claude/settings.json`;
move the `mcp__plugin_sp-api-app-builder_…` entries to `settings.local.json` by hand if you
want them per-user.

In the app itself: refresh tokens, client secrets, and authorization codes never reach a
log or an HTTP response. Partner records are redacted before crossing an HTTP boundary, and
the token-rotation audit trail keeps six-character fingerprints instead of token values. The
partner records themselves do hold the full refresh token, in plaintext — see
[Hardening](#hardening).

The OAuth endpoints are guarded as well. Both entry points require a signed-in user: the
website flow (`/oauth/authorize`) returns 401 without one, and the App Store entry point
(`/oauth/appstore`) sends an anonymous visitor to the login page and resumes afterwards. Each
single-use state is accepted only from the session that started it, and only from the selling
partner the flow was started for. The App Store entry point redirects only to Seller Central
or Vendor Central over HTTPS.

## Hardening

The baseline is a **local development app**, deliberately. Four things make it unsafe
anywhere else, and `harden-integration` walks them with you:

1. **Development-grade auth with a seeded dev user** — login is required and passwords are
   hashed, but the seeded `DEV_USER` is a shipped credential, there is no login rate
   limiting, and every user can manage every partner. Sessions are random server-side
   tokens in the JSON store (nothing signs the cookie, so there is no session secret), and the
   cookie is `Secure` only when `APP_BASE_URL` is `https://`. Remove the seed, swap in a real
   identity provider (or harden the local one), and serve over TLS before setting `HOST` to
   expose it beyond `127.0.0.1`.
2. **Refresh tokens in plaintext JSON** — a refresh token is long-lived access to a
   seller's account.
3. **Client secrets in `.env`**.
4. **The JSON store is single-process** — two workers on one file lose writes silently.

Then: throttling with jittered backoff, Reports/notifications instead of polling,
observability, and write idempotency.

## Relationship to other samples

[`auth-lifecycle-management`](../auth-lifecycle-management) is where the auth architecture
comes from and remains the reference for the **AWS/serverless** version — CDK, Lambda,
DynamoDB, Secrets Manager. This project deliberately has no deploy path: it is a local
application, and "runs on localhost in seconds" is the whole point.
[`sp-api-dev-mcp`](../sp-api-dev-mcp) provides the two SP-API MCP servers, and
[`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) provides the
browser one; this plugin consumes all three and adds no tools of its own.

## Layout

```
.claude-plugin/plugin.json   manifest (+ marketplace.json)
.mcp.json                    the two SP-API dev servers + chrome-devtools
settings.json                plugin settings (the sandbox status line)
agents/sp-api-builder.md     the subagent
skills/                      six skills
bin/                         start-sandbox · stop-sandbox · scaffold · sandbox-status
sandbox/                     lwa-stub.js · server.js · admin.js ·
                             lib/ · state/ · endpoints/
test/                        the plugin's own tests for the sandbox servers
template/                    ← copied into your project; yours to edit
```

The plugin's own suite covers per-endpoint behavior, schema-conformance of the seed data, the
async workflows (create → poll → done), and pagination. It validates against the OpenAPI
models, so install them first (see [Prerequisites](#prerequisites)):

```bash
npm install --prefix sandbox/.cache/spec-cache @amazon-sp-api-release/sp-api-dev-mcp   # once
node --test test/     # from the plugin root
```

`template/` is payload, not configuration — Claude Code never loads it. You own the copy
outright, so plugin updates can never conflict with your edits.

## License

MIT-0, matching the rest of this repository. See [LICENSE](../../LICENSE).

---
name: start-sandbox
description: Start or stop the local SP-API sandbox — an LWA token endpoint stub and an offline SP-API mock built from per-endpoint, hand-written stateful handlers with schema-conformant seed data, that models stateful lifecycles (submit a report and poll it to DONE, create an inbound plan and poll its operation to SUCCESS). Use when the developer needs to run or test SP-API calls without credentials, or when calls to localhost are failing to connect.
---

# The local sandbox

Two dependency-free Node servers that let the app complete a full auth flow and real
SP-API calls with no Amazon credentials and no network.

## Start and stop

```bash
start-sandbox     # idempotent; leaves a healthy server alone
stop-sandbox
```

Custom ports if something is already bound:

```bash
start-sandbox --lwa-port 9210 --api-port 9220
```

Both scripts poll `/health` before reporting success, so when `start-sandbox` returns
the servers are genuinely ready. It exits non-zero if either failed. Logs and PID files
live in `sandbox/.state/`.

## What each server does

**`lwa-stub`** (default port 9110) emulates `POST /auth/o2/token` for all three grant
types: `authorization_code`, `refresh_token`, and `client_credentials`. It does not
validate credentials — any non-empty client ID and secret work, which is the point.

Behavior is driven by what the refresh token contains, so error paths are reproducible:

| Token contains | Result |
|---|---|
| `ROTATE` | Returns a **new** refresh token, exercising rotation persistence |
| `REVOKED` | `400 invalid_grant`, exercising the reauthorization path |
| `EXPIRE1` | Access token with `expires_in: 1`, exercising cache expiry |

An authorization code containing `BADCODE` fails the exchange.

**The API mock** (the "api" service, default port 9120) answers every SP-API call from
**per-endpoint, hand-written stateful handlers** over a shared, persisted resource store —
there is no generic engine and no recorded fixtures. Four APIs are implemented today in
full, **84 operations**: Reports 2021-06-30 (9), Orders v0 (10), Fulfillment
Inbound (FBA) v2024-03-20 (all 45), and Shipping v2 / Amazon Shipping (all 20) — plus two
bridging Fulfillment Inbound **v0** operations (`getLabels`, `getBillOfLading`). That is
**86 routes in all** (Shipping's `linkCarrierAccount` answers both PUT and POST). Its seed
data is hand-authored to be realistic *and* to conform to the SP-API OpenAPI models, and the
test suite validates every seeded record against its model definition.

A path that belongs to one of the three implemented APIs but has no handler returns **501
Not Implemented**; an unknown path returns **404 NotFound**; and a read of an id that was
never seeded or created returns **404** — a specific resource you never wrote is never
invented. A mock that fabricates plausible payloads teaches you to depend on fields Amazon
may never send.

## Finding what you can call

Only Reports, Orders, FBA Inbound, and Shipping v2 are implemented — everything else answers
501. There is no operation catalog to query; `/health` reports the endpoint count, and the
admin API shows what is seeded:

```bash
curl 'localhost:9120/health'                                        # {status,service,port,operations:86}
curl 'localhost:9120/__admin/state'                                 # per-collection counts + full snapshot
curl 'localhost:9120/__admin/state/orders'                          # list one collection's records
```

Force a specific status code to exercise error handling:

```bash
curl -H 'x-sandbox-status: 400' localhost:9120/orders/v0/orders
curl -H 'x-sandbox-status: 429' localhost:9120/orders/v0/orders
curl -H 'x-sandbox-status: InvalidInput:400' localhost:9120/orders/v0/orders
```

A forced 4xx/5xx comes back as the SP-API error envelope `{errors:[{code,message,details}]}`,
so `429` and `400` are always reachable — retry logic reads the status code and error code,
neither of which needs recorded data.

## Stateful lifecycles

Each implemented operation is its own hand-written handler over a shared, persisted store.
Reads serve stored rows, lists paginate the store, writes mutate it, and async writes advance
a lifecycle one step at a time. Progress is driven by **poll count, not the wall clock**
(there are no sleeps), so a tight loop reaches a terminal state at once and every boot is
reproducible.

```bash
# Submit a report, then poll it. Status advances per read of getReport, not by wall clock.
curl -s -X POST localhost:9120/reports/2021-06-30/reports \
  -H 'Content-Type: application/json' \
  -d '{"reportType":"GET_FLAT_FILE_OPEN_LISTINGS_DATA","marketplaceIds":["ATVPDKIKX0DER"]}'
# → {"reportId":"…"}   then GET .../reports/{reportId} returns IN_QUEUE, IN_PROGRESS, DONE on
#    successive reads, with a reportDocumentId attached at DONE. The document is then served
#    by the mock itself at a localhost URL (uncompressed).
```

FBA writes are asynchronous the same way, and the full Send-to-Amazon workflow is modeled end
to end: `generatePackingOptions → confirmPackingOption → setPackingInformation →
generatePlacementOptions → confirmPlacementOption` (which creates the shipments) `→
generateTransportationOptions → confirmTransportationOptions → generateDeliveryWindowOptions →
confirmDeliveryWindowOptions`, plus item labels/compliance/prep, self-ship appointments,
content-update previews, box/pallet listings, and cancellation. Each async write returns an
`operationId`; `getInboundOperationStatus` advances `IN_PROGRESS → SUCCESS` on polling (the
first poll is always non-terminal), and the write's side effect — packing options becoming
listable, shipments being created — is applied exactly once, on the transition to `SUCCESS`.

Shipping v2 models the buy-a-label flow the same way. `getRates` mints a `requestToken` and a
set of carrier rates; `purchaseShipment` turns a chosen `rateId` into a shipment with a label
document and a tracking id (or `oneClickShipment`/`directPurchaseShipment` do rates + purchase
in one call). `getTracking` then advances that shipment's event history one step per read
(`PreTransit → InTransit → OutForDelivery → Delivered`), poll-count driven and terminal at
`Delivered`. `generateCollectionForm` manifests a carrier's open shipments exactly once — they
drop off `getUnmanifestedShipments` on the transition — and carrier accounts, access points,
NDR feedback, and claims round out the surface.

Seed data is hand-authored to be realistic *and* to conform to the OpenAPI models; the test
suite validates every seeded record against its model definition. Ids are drawn from a seeded
PRNG so a boot is reproducible — an FBA `inboundPlanId` is exactly 38 characters, an
`AmazonOrderId` is a 3-7-7 digit id. A **read of an id that was never seeded or created returns
404 NotFound** — nothing is invented for a resource that was never written.

The store is **persisted** to `sandbox/.state/resources.json` and survives restarts, so a
`POST /__admin/reset` between test runs — which restores the hand-authored baseline — is
mandatory hygiene, not optional. Seed management is an HTTP admin API under `/__admin` (no UI):

```bash
curl localhost:9120/__admin/state                  # per-collection counts + full snapshot
curl -X POST localhost:9120/__admin/reset           # wipe and re-run the seeder (baseline)
curl localhost:9120/__admin/export                  # full {seed, data} snapshot
curl -X POST localhost:9120/__admin/import -d @snapshot.json          # replace all state
curl -X POST localhost:9120/__admin/regenerate \
  -d '{"api":"...","definition":"...","collection":"orders","idField":"AmazonOrderId","count":5}'
```

Individual records are addressable: `GET /__admin/state/{collection}` lists a collection, and
`GET|PUT|DELETE /__admin/state/{collection}/{id}` reads, upserts, or removes one row. The
collections span all four APIs — Reports (`reports`, `documents`, `reportSchedules`), Orders
(`orders`, `orderItems`, `orderBuyerInfo`, `orderAddresses`, `orderRegulatedInfo`), FBA
Inbound (`inboundPlans`, `planItems`, `operations`, `packingOptions`, `packingGroups`,
`placementOptions`, `shipments`, `transportationOptions`, `deliveryWindowOptions`, `boxes`,
`pallets`, `contentUpdatePreviews`, `appointmentSlots`, `complianceDetails`, `prepDetails`),
and Shipping v2 (`shippingRates`, `shippingShipments`, `carrierAccounts`, `collectionForms`,
`claims`).
Set `SANDBOX_PERSIST=0` to stay purely in-memory and
`SANDBOX_LATENCY_MS=<n>` to inject per-request latency. State is deterministic (a seeded PRNG,
a fixed-epoch clock), so a reset-then-repeat of the same call sequence reproduces identical
values.

## Where the models come from

The OpenAPI models are **not** vendored here — they ship inside the
`@amazon-sp-api-release/sp-api-dev-mcp` npm package. `start-sandbox` does **not** fetch them,
and the servers do not need them to run. They are needed only by the plugin's seed-schema
test and by `/__admin/regenerate`, which use them to validate seed data and synthesize
schema-conformant records. Install them once (needs network) from the plugin root:

```bash
npm install --prefix sandbox/.cache/spec-cache @amazon-sp-api-release/sp-api-dev-mcp
```

Or point `SP_API_MODELS_DIR=/path/to/models` at an existing copy of the package's
`bundled-servers/models` directory.

## Limits worth stating plainly

- **The consent page cannot be stubbed.** It lives on Amazon. To exercise the full OAuth
  handshake you need real credentials and live mode. In sandbox mode, register a partner
  with a refresh token directly instead.
- **Seed data is illustrative, not the developer's.** Orders and reports returned here start
  as hand-authored samples. Do not treat counts or IDs as meaningful.
- **Four APIs are implemented in full (84 operations), plus two v0 bridges — 86 routes total.**
  Reports, Orders, FBA Inbound v2024-03-20, and Shipping v2 are complete (the whole FBA
  Send-to-Amazon workflow is there, and Shipping's getRates → purchaseShipment → getTracking
  buy-a-label lifecycle); the Fulfillment Inbound **v0** base adds `getLabels` and
  `getBillOfLading` (box/pallet labels and the LTL Bill of Lading), the two v0 operations with
  no v2024-03-20 equivalent — that base is intentionally *partial*. A path under an implemented
  API base that matches no operation returns 501 Not Implemented; a path outside every
  implemented API returns 404. This is a deliberate, honest scope choice, not a bug — coverage
  grows one hand-written API at a time.

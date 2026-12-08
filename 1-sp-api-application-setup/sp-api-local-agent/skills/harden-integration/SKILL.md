---
name: harden-integration
description: Review a scaffolded SP-API app for what must change before it handles real seller credentials or is exposed beyond localhost — secret storage, token store, authentication, throttling, and observability. Use when moving from sandbox to live, or before any deployment.
---

# Harden the integration

The baseline is a **local development app**. It is honest about that, and this skill is
the list of what makes it unsafe anywhere else. Work through it before the app handles a
real seller's credentials.

## The blocking items

These are not improvements; without them, handling real credentials is a liability.

**1. The auth is development-grade, and the dev user is seeded.** The baseline is
multi-user — login is required, passwords are scrypt-hashed, and a session cookie gates
the API — but it is not a hardened identity system. Before exposing it beyond `127.0.0.1`:

- **Remove the seeded dev user.** Delete `DEV_USER`/`DEV_PASSWORD` from `.env` and drop the
  seeded record from `.data/store.json`. A known username and password shipped in an
  example is a credential everyone has.
- **Replace local users with a real identity provider** (OIDC/SAML/Cognito) unless a
  local user table is genuinely sufficient. If you keep local users, enforce password
  policy and add rate limiting / lockout on the login route — the baseline has neither.
- **Harden the session.** Sessions are random server-side tokens in the JSON store (no
  signing secret is involved, so there is none to set). Serve over TLS so the
  cookie's `secure` flag engages (it keys off an `https://` `APP_BASE_URL`), and consider
  shortening the 12-hour session TTL. Sessions live in the JSON store, so item 4 applies
  to them too.
- **Add authorization, not just authentication.** Every signed-in user can manage every
  partner. If that is not the intent, add roles and scope partner access.

**2. Refresh tokens are stored in plaintext JSON.** `.data/store.json` holds live
credentials with no encryption. A refresh token is long-lived access to a seller's
account. Move to a managed secret store or an encrypted database column with a KMS-backed
key, and make sure the file is gitignored (the scaffold does this, but verify).

**3. Client secrets live in `.env`.** Acceptable for local development, not for anything
shared or deployed. Move to a managed secret store and rotate on the schedule Amazon
recommends. The `client_credential:rotation` scope exists for this.

**4. The JSON store is single-process only.** Writes are serialized in memory and flushed
atomically, which is safe for one process and silently lossy across several. Two workers
against the same file will lose updates. Replace it with a real database before running
more than one instance.

## Then

**5. Throttling.** Add exponential backoff with jitter on 429 for every call path. Honor
`x-amzn-RateLimit-Limit`. Without jitter, concurrent workers synchronize their retries and
amplify the problem.

**6. Switch bulk polling to the intended design.** Reports API for historical data,
notifications for change events. Polling orders on a timer will hit rate limits and miss
updates between polls.

**7. Observability.** Log operation, status, latency, and partner ID — never tokens,
request bodies, or authorization codes. Alert on `invalid_grant` rates: a spike means
partners are silently dropping out of your integration. Track rotation events; if
rotations are recorded but the stored token never changes, persistence is broken.

**8. Idempotency for writes.** Feed submissions and shipment confirmations can be
retried by your own backoff logic. Make sure a retry cannot double-submit.

**9. Reauthorization flow for real users.** `PENDING_AUTH` is set correctly by the
baseline, but nothing notifies the partner. Build the path that tells them to reauthorize.

## Verify before going live

Confirm each of these against the running app, rather than assuming:

```bash
# Nothing sensitive in logs. Any hit is a leak to fix.
grep -riE 'Atzr\||Atza\||client_secret|spapi_oauth_code' <logfile>

# The API must reject anonymous access (expect 401).
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/api/partners

# GET /partners must redact (sign in first to get a cookie).
curl -s -c cookies.txt -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"username":"dev@example.com","password":"changeme123"}' >/dev/null
curl -s -b cookies.txt localhost:3000/api/partners | grep -c REDACTED

# .env and .data are ignored by git.
git check-ignore -v .env .data/store.json
```

Then walk the failure paths deliberately: revoke a test partner's authorization and
confirm the app reports reauthorization rather than retrying forever; force a 429 and
confirm backoff engages; kill the store mid-write and confirm the app restarts cleanly.

## What this skill will not do

It will not add a deployment path, Dockerfile, or infrastructure-as-code. The baseline is
deliberately a local application, and choosing where it runs is the developer's decision,
not a default worth shipping. If they ask for deployment, treat the four blocking items
above as prerequisites and say so.

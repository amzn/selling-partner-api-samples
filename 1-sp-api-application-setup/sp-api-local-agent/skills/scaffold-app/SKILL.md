---
name: scaffold-app
description: Copy the SP-API application baseline (LWA auth, token lifecycle, OAuth flows, multi-region routing) into the developer's working directory and configure it for the local sandbox. Use when starting a new SP-API integration or when someone asks for a working auth starting point.
---

# Scaffold the SP-API application baseline

Copies a working local application into the developer's directory: a Node.js + Express
backend and a React (Vite) single-page frontend forming a **multi-user application
shell**. It is not a skeleton — the auth is complete and its tests pass immediately. It
ships with no business applications: the registry is empty, and the developer's first module
is added with `add-business-feature`.

The developer copies this into their own workspace and adds their applications there. The
baseline provides the shell (multi-user auth, top nav, partner selector, Partner
Management, and all the LWA/OAuth/token machinery); the developer builds their
application's UI and API under it. See `add-business-feature` for the extension contract.

## Before you start

Check Node's version. The template requires **Node ≥ 20** for `--env-file`, native
`fetch`, and `node --test`:

```bash
node --version
```

If it is older, stop and say so. The app will fail in confusing ways on Node 18.

## Steps

**1. Scaffold.** Preview first if the directory already has files in it:

```bash
scaffold --dry-run
```

Then write:

```bash
scaffold
```

This copies the template (backend under `src/server/`, the React SPA under `src/web/`,
tests, and build config), seeds `.env` with sandbox defaults, adds `node_modules/`,
`dist/`, `.env`, `.data/`, and `.claude/settings.local.json` to `.gitignore`, and merges MCP
tool permissions into `.claude/settings.local.json`. It never overwrites an existing file and
never removes an existing settings entry — re-running is safe.

**2. Install, build, and verify.**

```bash
npm install
npm run build
npm test
```

All tests must pass. They run against an in-process stub, so this works with no
credentials and no sandbox running. They cover token rotation, revocation handling, cache
expiry, and now the multi-user session guard (no session → no `/api`). A failure there
means either the auth or the shell is broken — fix it before going further.

`npm run build` compiles the React SPA into `dist/`, which the Express server serves. If
you skip it, `npm start` runs but the UI shows a "not built yet" message.

**3. Start the sandbox and the app.**

```bash
start-sandbox
npm start
```

Open http://localhost:3000 and sign in with the seeded dev user (`DEV_USER` /
`DEV_PASSWORD` from `.env`, `dev@example.com` / `changeme123` by default). That seed is a
development convenience — `harden-integration` covers removing it.

For live UI work, run `npm run server` (backend, watch mode) and `npm run dev` (Vite on
:5173, proxying `/api` to the backend) in two terminals instead.

Then confirm the loop end to end. The API is now behind the session guard, so log in
first and reuse the cookie (or just use the UI, which does this for you):

```bash
# Sign in and save the session cookie.
curl -s -c cookies.txt -X POST localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"dev@example.com","password":"changeme123"}'

# Register a partner with the saved cookie.
curl -s -b cookies.txt -X POST localhost:3000/api/partners \
  -H 'Content-Type: application/json' \
  -d '{"name":"Test Seller","refreshToken":"Atzr|sandbox-test"}'
```

Take the returned `partnerId` and run the connectivity test:

```bash
curl -s -b cookies.txt -X POST localhost:3000/api/tokens/<partnerId>/test
```

What to expect depends on the mode:

- **Sandbox mode (the default):** the test returns **`502`** with the mock's
  `404 NotFound` body. That is expected — the test calls the Sellers API
  (`getMarketplaceParticipations`), which the local mock does not implement. To confirm the
  LWA side, call `curl -s -b cookies.txt -X POST localhost:3000/api/tokens/<partnerId>/refresh`
  instead: `{"ok": true, "expiresIn": 3600, ...}` means the token exchange worked.
- **amazon-sandbox or live mode:** a response with `"ok": true` and a marketplace payload
  means LWA token acquisition and an SP-API call both worked.

The UI at http://localhost:3000 does the same: sign in, add the partner in Partner
Management, and click **Test** (or **Refresh** in sandbox mode).

## What the settings merge does

`scaffold` writes the developer's project settings because a plugin cannot ship
`permissions.allow` — project settings are the only place the MCP permission split can live.
By default it writes `.claude/settings.local.json`, which is per-user and git-ignored:
pre-approving tools is each developer's decision, not something to commit for the team.
If the developer wants the rules shared with everyone who clones the repo, rerun with
`--shared` to write the committed `.claude/settings.json` instead. Rules already present in
either file are not added again.

It adds 67 tool entries across three MCP servers: 57 pre-approved and 10 set to prompt.
The 36 SP-API tools split 28 pre-approved (documentation lookups, catalog exploration,
workflow authoring, read-only inspection) / 8 prompt (anything issuing a live SP-API call,
executing a workflow, deleting, or writing to disk). The 31 chrome-devtools tools split 29
pre-approved (driving and inspecting the SPA under test — navigate, click, fill,
screenshot, console, network) / 2 prompt (`evaluate_script` runs arbitrary JS in the page,
`upload_file` reads a local file).

Report what changed. If the developer already had rules, say that theirs were preserved —
the merge is additive, respects an existing `deny`, and honors wildcards like
`mcp__plugin_sp-api-app-builder_sp-api-workflow__*`. These are the plugin-scoped tool names
Claude Code actually exposes for the plugin's bundled MCP servers — a bare
`mcp__sp-api-workflow__*` rule would never match. Pass `--no-settings` if they would rather
manage it themselves.

## Then

Tell them what they have: a running multi-user application shell (login, top nav, partner
selector, Partner Management), the complete auth baseline behind it, an offline sandbox,
an empty application registry ready for their first module, and passing tests. Make the scope split
explicit — the baseline owns the shell and auth; they build their applications under the
nav bar.

Ask what business scenario they are building toward, and use `add-business-feature` to
add it as an application module. Do not start adding features unprompted.

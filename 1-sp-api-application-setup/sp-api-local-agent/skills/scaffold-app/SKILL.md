---
name: scaffold-app
description: Copy the SP-API application baseline (LWA auth, token lifecycle, OAuth flows, multi-region routing) into the developer's working directory and configure it for the local sandbox. Use when starting a new SP-API integration or when someone asks for a working auth starting point.
---

# Scaffold the SP-API application baseline

Copies a working local application into the developer's directory: a Node.js + Express
backend and a React (Vite) single-page frontend forming a **multi-user application
shell**. It is not a skeleton — the auth is complete, a worked example application ships
with it, and its tests pass immediately.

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
`dist/`, `.env`, and `.data/` to `.gitignore`, and merges MCP tool permissions into
`.claude/settings.json`. It never overwrites an existing file and never removes an
existing settings entry — re-running is safe.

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

A response with `"ok": true` and a marketplace payload means LWA token acquisition and an
SP-API call both worked. The easier path is the UI at http://localhost:3000 — sign in,
add the partner in Partner Management, and click **Test**.

## What the settings merge does

`scaffold` writes the developer's `.claude/settings.json` because a plugin cannot ship
`permissions.allow` — that file is the only place the MCP permission split can live.

It adds 69 tool entries across three MCP servers: 59 pre-approved and 10 set to prompt.
The 36 SP-API tools split 28 pre-approved (documentation lookups, catalog exploration,
workflow authoring, read-only inspection) / 8 prompt (anything issuing a live SP-API call,
executing a workflow, deleting, or writing to disk). The 33 chrome-devtools tools split 31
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
a worked example application (Order Fulfillment), and passing tests. Make the scope split
explicit — the baseline owns the shell and auth; they build their applications under the
nav bar.

Ask what business scenario they are building toward, and use `add-business-feature` to
add it as an application module. Do not start adding features unprompted.

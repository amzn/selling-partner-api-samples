---
name: test-frontend
description: Drive the scaffolded SP-API app's React SPA in a real Chrome browser for end-to-end testing — sign in, exercise a partner-scoped flow, and assert on what the page and network actually show. Use after the app is running to verify a UI change, reproduce a frontend bug, or check an application module end to end.
---

# Test the frontend end to end

`npm test` covers the backend — the client, the session guard, routing. It says nothing
about whether the **SPA** actually renders, logs in, and calls the right endpoint. This
skill closes that gap by driving the app in a real Chrome via the `chrome-devtools` MCP
server the plugin ships.

The loop is the same every time: **serve the app, drive the browser, assert on the page
and the network, then read the console.** The value is end-to-end — a green backend test
and a broken login screen look identical until something opens the page.

## Before you start

The app must be running and built, and Chrome must be reachable by the MCP server.

```bash
start-sandbox        # so partner-scoped calls resolve against the local SP-API mock
npm run build        # the server serves dist/; a stale build tests stale UI
npm start            # http://localhost:3000  (or PORT from .env)
```

For iterating on the UI itself, run the dev server instead so edits hot-reload —
`npm run server` (backend) and `npm run dev` (Vite on :5173, proxying `/api`). Point the
browser at **:5173** in that case. Either way, confirm the base URL before navigating; a
test against the wrong port passes or fails for the wrong reason.

The first `navigate_page` launches Chrome and may download it on first use. If the MCP
server cannot find or start Chrome, say so — it is an environment problem, not a test
failure.

## The core loop

Prefer `take_snapshot` over `take_screenshot` for assertions: the snapshot is the
accessibility tree, which is text you can reason about and which carries the element
handles (`uid`s) that `click`/`fill` take. Use a screenshot when the *visual* result is
what matters (layout, a chart, a CSS regression).

1. **Navigate** to the app and snapshot the login page.
2. **Sign in** — `fill` the username and password fields, `click` the submit button. Use
   the seeded dev user (`DEV_USER` / `DEV_PASSWORD` from `.env`, `dev@example.com` /
   `changeme123` by default).
3. **`wait_for`** text that only appears once authenticated (e.g. the nav bar or the
   Applications home) before asserting — the SPA renders after an async `/api/auth/me`,
   so a snapshot taken too early shows the login page and the test flakes.
4. **Exercise the flow** — select a partner in the top nav, open an application, trigger
   the action under test.
5. **Assert on the network, not just the pixels.** `list_network_requests` and
   `get_network_request` show the actual `/api/...` calls: the right endpoint, a 2xx, the
   partner ID in the query. This is what distinguishes "the button is wired correctly"
   from "the button looks right and does nothing."
6. **Read the console.** `list_console_messages` surfaces React warnings and thrown
   errors that never reach the network tab. A clean console is part of a passing test.

## What to actually test

Cover the flows the backend suite cannot see:

- **The auth gate in the browser.** Navigating to a deep link while signed out lands on
  the login page; after login, the same link renders its content. This exercises
  `RequireAuth` and the SPA fallback route together.
- **The partner selector propagates.** Pick a partner, open an application, and confirm
  the app's `/api/apps/<id>/...` request carries that `partnerId`. This is the
  `usePartner()` → backend contract, and it only exists at runtime.
- **An application module renders its data.** For a module built with
  `add-business-feature`, drive its UI and assert both the rendered rows and the
  underlying fetch. Point it at a partner whose seeded store data you know (see
  `start-sandbox`).
- **The failure paths are visible.** A `REVOKED` partner should surface a reauthorization
  message in the UI, not a blank panel or a silent console error. Force it and look.

## Keep it deterministic

The sandbox makes the backend deterministic; keep the browser side deterministic too.

- **Wait on a condition, never a timer.** Use `wait_for` on text or a selector. Sleeps
  make a suite that passes on a fast machine and flakes on a slow one.
- **One session per run.** A stale session cookie from a previous run hides a broken
  login. Start from a fresh `new_page`, or sign out first.
- **Assert on stable text.** Partner IDs and timestamps change between runs; nav labels,
  headings, and status words do not.
- **Reset the stateful store between runs.** A flow that submits a report or creates an
  inbound plan now persists in the sandbox (`sandbox/.state/resources.json`), so a second run
  sees the first run's resources — a job that should start at `IN_QUEUE` may already be
  `DONE`. `curl -X POST localhost:9120/__admin/reset` before a run that exercises a mutating
  flow restores the hand-authored baseline. See `start-sandbox`.

## Boundaries — same rules as the rest of the app

- **This tests the SPA; it is not a way around the session guard or the sandbox.** Drive
  the real login, hit the real endpoints. A test that reaches past auth proves nothing
  about the app a user gets.
- **Never type a real refresh token or client secret into a field to "test live."** The
  browser tools screenshot and log the page; a secret on screen is a secret in the
  transcript. Test against the sandbox and the seeded dev user.
- **`evaluate_script` and `upload_file` prompt for a reason.** Running arbitrary JS in the
  page or reading a local file is outside driving the UI. Reach for them only when a test
  genuinely needs them (e.g. reading `window` state the DOM does not expose), and prefer a
  DOM assertion first.
- **Don't commit screenshots or traces into the app.** They are debugging artifacts, not
  source. If a test needs specific data, seed it through the sandbox admin API rather than
  hand-rolling its own copy.

## When a browser test fails

Separate the layers, the same way `debug-live-call` separates auth from request:

- **Blank page, clean network** — a render/JS error. Read `list_console_messages`.
- **Login rejected** — check `DEV_USER`/`DEV_PASSWORD` in `.env` matches what you typed,
  and that the seed ran (the startup banner prints the dev-login line when it did).
- **The action fires no request** — the handler is not wired; snapshot the element and
  confirm you clicked the `uid` you meant to.
- **The request 401s** — the session cookie is not travelling; you likely navigated to a
  different origin than you logged in on (`:3000` vs `:5173`).
- **The request 404s from the mock** — not a UI bug. The mock has no resource at that id
  (`NotFound`) because it was never seeded or created; seed or create it first (or the path
  is outside the implemented APIs). See `start-sandbox`.
- **The request 501s from the mock** — not a UI bug. The operation belongs to an implemented
  API but has no handler yet (`Not Implemented`); check the path and method against `/health`
  and the operation list. See `start-sandbox`.

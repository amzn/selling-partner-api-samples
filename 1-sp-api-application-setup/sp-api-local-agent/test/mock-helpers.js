/**
 * Shared harness for the sandbox mock tests: boot the server in-process on an ephemeral
 * port with an in-memory (non-persisted) seeded store, and expose a small fetch wrapper.
 */

import { buildServer, createStore } from "../sandbox/server.js";

/** Start a mock server on a random free port. Returns { base, store, close, get, post, del }. */
export async function startMock() {
  const store = createStore({ persist: false });
  const { server } = buildServer({ store });
  // Loopback only: a test server has no business accepting connections from the network.
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, path, { body, headers } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  };

  return {
    base,
    store,
    close: () => new Promise((resolve) => server.close(resolve)),
    get: (path, opts) => call("GET", path, opts),
    post: (path, body, opts) => call("POST", path, { ...opts, body }),
    put: (path, body, opts) => call("PUT", path, { ...opts, body }),
    patch: (path, body, opts) => call("PATCH", path, { ...opts, body }),
    del: (path, opts) => call("DELETE", path, opts),
  };
}

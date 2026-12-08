/**
 * A minimal path-template router.
 *
 * Endpoints register a method + a template like "/reports/2021-06-30/reports/{reportId}";
 * match() resolves an incoming method+pathname to the handler plus extracted params. This is
 * all the routing the mock needs — no middleware, no regex soup in the handlers — and it
 * mirrors how the SP-API models express paths ({param} segments), so a route can be lifted
 * straight from a model's `paths` key.
 */

/** Split a URL path into non-empty segments. */
function segments(path) {
  return path.split("/").filter(Boolean);
}

export class Router {
  constructor() {
    /** @type {Array<{method:string, parts:string[], handler:Function, template:string}>} */
    this.routes = [];
  }

  /** Register a handler for a method + path template ({param} segments become captures). */
  add(method, template, handler) {
    this.routes.push({ method: method.toUpperCase(), parts: segments(template), handler, template });
    return this;
  }

  get(t, h) { return this.add("GET", t, h); }
  post(t, h) { return this.add("POST", t, h); }
  put(t, h) { return this.add("PUT", t, h); }
  patch(t, h) { return this.add("PATCH", t, h); }
  delete(t, h) { return this.add("DELETE", t, h); }

  /**
   * Find the handler for a request. Returns { handler, params } on a match, or null.
   * A later-registered route never shadows an earlier exact match: exact segments are
   * preferred over {param} captures at the same position implicitly, because a literal
   * mismatch rejects the route entirely.
   */
  match(method, pathname) {
    const parts = segments(pathname);
    for (const route of this.routes) {
      if (route.method !== method.toUpperCase()) continue;
      if (route.parts.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < route.parts.length; i++) {
        const tpl = route.parts[i];
        if (tpl.startsWith("{") && tpl.endsWith("}")) {
          params[tpl.slice(1, -1)] = decodeURIComponent(parts[i]);
        } else if (tpl !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: route.handler, params };
    }
    return null;
  }
}

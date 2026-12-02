/**
 * Session authentication middleware.
 *
 * The baseline is multi-user: every /api route except the auth endpoints and the public
 * config sits behind a session cookie. This replaces the "no authentication — anyone who
 * can reach the port" posture of the earlier single-page baseline.
 *
 * The cookie is httpOnly and carries an opaque session token minted by the store; the
 * token maps to a user server-side, so nothing about the user lives in the cookie itself.
 * This is a development-grade session, not a hardened one — see the plugin's
 * harden-integration skill for moving to a real identity provider.
 */

export const SESSION_COOKIE = "sp_api_session";

/** Read a single cookie value from the request without pulling in a cookie parser. */
export function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    // A malformed percent-escape is attacker-controlled input, not a server fault: treat
    // it as no session rather than letting URIError turn every request into a 500.
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolve the session and attach `req.user`. Does not reject — that is `requireAuth`'s
 * job — so routes like /api/auth/me can report "not signed in" with a 200-shaped answer.
 */
export function attachUser(store) {
  return (req, res, next) => {
    const token = readCookie(req, SESSION_COOKIE);
    req.user = store.getSessionUser(token);
    next();
  };
}

/** Reject anonymous requests with 401. Mount after attachUser. */
export function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Authentication required.", code: "UNAUTHENTICATED" });
  }
  next();
}

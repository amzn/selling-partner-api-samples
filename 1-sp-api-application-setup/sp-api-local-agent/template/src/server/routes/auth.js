/**
 * Authentication and the current user.
 *
 * Local users only: credentials are checked against the JSON store, and a successful
 * login mints a server-side session whose token is returned as an httpOnly cookie. No
 * external identity provider is involved, which is the right default for a local
 * development baseline and the first thing to replace when moving toward production —
 * see the plugin's harden-integration skill.
 */

import { Router } from "express";
import { redactUser } from "../lib/store.js";
import { SESSION_COOKIE, readCookie, requireAuth } from "../middleware/auth.js";

/** Cookie flags. `secure` is off for localhost http; hardening turns it on behind TLS. */
function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.APP_BASE_URL?.startsWith("https://") || false,
    maxAge: 12 * 60 * 60 * 1000,
    path: "/",
  };
}

export function authRouter({ store }) {
  const router = Router();

  /** Who am I? Returns the current user or null — never a 401, so the SPA can branch on it. */
  router.get("/me", (req, res) => {
    res.json({ user: req.user ? redactUser(req.user) : null });
  });

  router.post("/login", async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: "username and password are required." });
    }
    const user = store.verifyCredentials(username, password);
    // One message for both unknown-user and wrong-password: distinguishing them tells an
    // attacker which usernames exist.
    if (!user) {
      return res.status(401).json({ error: "Invalid username or password.", code: "BAD_CREDENTIALS" });
    }
    const token = await store.createSession(user.userId);
    res.cookie(SESSION_COOKIE, token, cookieOptions());
    res.json({ user: redactUser(user) });
  });

  router.post("/logout", async (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await store.deleteSession(token);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  /** Change the signed-in user's own password. Requires the current password. */
  router.post("/reset-password", requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "currentPassword and newPassword are required." });
    }
    if (String(newPassword).length < 8) {
      return res.status(400).json({ error: "newPassword must be at least 8 characters." });
    }
    if (!store.verifyCredentials(req.user.username, currentPassword)) {
      return res.status(403).json({ error: "Current password is incorrect.", code: "BAD_CREDENTIALS" });
    }
    await store.setPassword(req.user.userId, newPassword);
    res.json({ ok: true });
  });

  return router;
}

/**
 * Ensure a seeded development user exists so a freshly scaffolded copy is usable
 * immediately. Controlled by DEV_USER / DEV_PASSWORD in .env; skipped when either is
 * absent. This is a development convenience — remove it before handling real users, as
 * the hardening skill spells out.
 */
export async function seedDevUser(store) {
  const username = process.env.DEV_USER;
  const password = process.env.DEV_PASSWORD;
  if (!username || !password) return null;
  if (store.findUserByUsername(username)) return null;
  const user = await store.createUser({ username, password, displayName: username, role: "admin" });
  return user;
}

/**
 * JSON-file store: the local stand-in for the three DynamoDB tables in
 * 1-sp-api-application-setup/auth-lifecycle-management (partners, oauth state, token history).
 *
 * Deliberately simple. Writes are serialized through a promise chain and written
 * atomically via a temp file + rename, which is enough for single-process local
 * development. It is NOT safe for concurrent processes and is not a production
 * store — see the plugin's harden-integration skill.
 */

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const DEFAULT_PATH = process.env.STORE_PATH || join(process.cwd(), ".data", "store.json");

/** Collections keyed by ids, tokens, and states that arrive in requests. */
const KEYED = ["partners", "oauthState", "users", "sessions"];

/**
 * A lookup table with no prototype. Keys here come from request input, so on a plain `{}`
 * a key like "__proto__" or "constructor" would resolve to an inherited value (and writing
 * "__proto__" would replace the object's prototype). With no prototype they are ordinary
 * missing keys, and writing one creates an ordinary own property.
 */
const table = (entries = {}) => Object.assign(Object.create(null), entries);

/** A fresh, empty store document. Loaded data is copied over it, keyed collections included. */
function emptyData(loaded = {}) {
  const data = { tokenHistory: [], ...loaded };
  for (const key of KEYED) data[key] = table(loaded[key]);
  return data;
}

/** Session lifetime. A cookie older than this is rejected and pruned. */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Hash a password with scrypt and a per-user random salt. Stored as `salt:hash` in hex.
 *
 * scrypt is memory-hard and ships in Node's crypto core, so the baseline needs no
 * dependency to avoid storing plaintext. It is deliberately not a substitute for a real
 * identity provider — see the plugin's harden-integration skill.
 */
function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  const derived = scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

/** Constant-time comparison so a wrong password cannot be timed character by character. */
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt] = stored.split(":");
  const candidate = Buffer.from(hashPassword(password, salt));
  const expected = Buffer.from(stored);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/** Keys never returned to a client from a user record. */
const USER_SECRET_FIELDS = ["passwordHash"];

/** Strip the password hash from a user record before it crosses an HTTP boundary. */
export function redactUser(user) {
  if (!user) return user;
  const clone = { ...user };
  for (const field of USER_SECRET_FIELDS) delete clone[field];
  return clone;
}

export const PARTNER_STATUS = {
  PENDING_AUTH: "PENDING_AUTH",
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
  REVOKED: "REVOKED",
};

/** Keys never returned to a client. The upstream sample leaked these via GET /partners. */
const SECRET_FIELDS = ["refreshToken", "clientSecret"];

/** Strip credentials from a partner record before it crosses an HTTP boundary. */
export function redactPartner(partner) {
  if (!partner) return partner;
  const clone = { ...partner };
  for (const field of SECRET_FIELDS) {
    if (clone[field]) clone[field] = "[REDACTED]";
  }
  return clone;
}

export class Store {
  constructor(path = DEFAULT_PATH) {
    this.path = path;
    this.data = emptyData();
    this.queue = Promise.resolve();
  }

  async init() {
    try {
      const raw = await readFile(this.path, "utf8");
      this.data = emptyData(JSON.parse(raw));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      await mkdir(dirname(this.path), { recursive: true });
      await this.#flush();
    }
    return this;
  }

  /** Serialize writes so concurrent requests cannot interleave a read-modify-write. */
  #write(mutator) {
    const run = this.queue.then(async () => {
      const result = mutator();
      await this.#flush();
      return result;
    });
    // The queue tracks completion, not success: one failed write (disk full, permissions)
    // must reject only its own caller, not every write queued after it.
    this.queue = run.catch(() => {});
    return run;
  }

  async #flush() {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2), "utf8");
    await rename(tmp, this.path);
  }

  // ---- partners -------------------------------------------------------------

  listPartners() {
    return Object.values(this.data.partners);
  }

  getPartner(partnerId) {
    return this.data.partners[partnerId] || null;
  }

  findPartnerByAmazonId(amazonId) {
    return Object.values(this.data.partners).find((p) => p.amazonId === amazonId) || null;
  }

  createPartner(partner) {
    const partnerId = partner.partnerId || randomUUID();
    const now = new Date().toISOString();
    const record = {
      partnerId,
      name: partner.name || "Unnamed partner",
      type: partner.type || "seller",
      region: partner.region || "NA",
      marketplace: partner.marketplace || "US",
      status: partner.refreshToken ? PARTNER_STATUS.ACTIVE : PARTNER_STATUS.PENDING_AUTH,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
      ...partner,
      partnerId,
    };
    return this.#write(() => {
      this.data.partners[partnerId] = record;
      return record;
    });
  }

  /**
   * Merge a patch into a partner. `patch` may be a function of the current record, which
   * runs inside the serialized write — use that form for read-modify-write updates (such as
   * incrementing tokenVersion) so they never build on a stale copy.
   */
  updatePartner(partnerId, patch) {
    return this.#write(() => {
      const existing = this.data.partners[partnerId];
      if (!existing) return null;
      const changes = typeof patch === "function" ? patch(existing) : patch;
      const updated = { ...existing, ...changes, partnerId, updatedAt: new Date().toISOString() };
      this.data.partners[partnerId] = updated;
      return updated;
    });
  }

  deletePartner(partnerId) {
    return this.#write(() => {
      const existed = Boolean(this.data.partners[partnerId]);
      delete this.data.partners[partnerId];
      return existed;
    });
  }

  // ---- OAuth state (CSRF) ---------------------------------------------------

  /**
   * Create a single-use state token with a 15-minute TTL.
   * Pattern harvested from auth-lifecycle-management (lambda/index.js:352-384).
   */
  createState(stateData = {}) {
    const state = randomBytes(32).toString("hex");
    const record = {
      state,
      ...stateData,
      expiresAt: Date.now() + 15 * 60 * 1000,
      createdAt: new Date().toISOString(),
    };
    return this.#write(() => {
      this.#pruneExpiredState();
      this.data.oauthState[state] = record;
      return state;
    });
  }

  /** Verify and consume a state token. Returns null when missing or expired. */
  consumeState(state) {
    return this.#write(() => {
      // Own keys only: this is the CSRF check, so it must not depend on how the table was built.
      const record = Object.hasOwn(this.data.oauthState, state) ? this.data.oauthState[state] : null;
      delete this.data.oauthState[state];
      this.#pruneExpiredState();
      if (!record) return null;
      if (record.expiresAt < Date.now()) return null;
      return record;
    });
  }

  /**
   * Drop expired state tokens. Abandoned authorization flows never call back, so
   * without this the store grows without bound — and every stale entry is a token that
   * would still verify if it had not expired.
   */
  #pruneExpiredState() {
    const now = Date.now();
    for (const [key, record] of Object.entries(this.data.oauthState)) {
      if (record.expiresAt < now) delete this.data.oauthState[key];
    }
  }

  // ---- users ----------------------------------------------------------------

  listUsers() {
    return Object.values(this.data.users);
  }

  getUser(userId) {
    return this.data.users[userId] || null;
  }

  findUserByUsername(username) {
    const key = String(username || "").toLowerCase();
    return Object.values(this.data.users).find((u) => u.username.toLowerCase() === key) || null;
  }

  /** Create a user with a scrypt-hashed password. Returns the record (hash included). */
  createUser({ username, password, displayName, role = "member" }) {
    if (!username || !password) throw new Error("username and password are required.");
    const userId = randomUUID();
    const now = new Date().toISOString();
    const record = {
      userId,
      username,
      displayName: displayName || username,
      role,
      passwordHash: hashPassword(password),
      createdAt: now,
      updatedAt: now,
    };
    return this.#write(() => {
      this.data.users[userId] = record;
      return record;
    });
  }

  /** Verify a username/password pair. Returns the user record on success, else null. */
  verifyCredentials(username, password) {
    const user = this.findUserByUsername(username);
    if (!user) return null;
    return verifyPassword(password, user.passwordHash) ? user : null;
  }

  /** Replace a user's password. Returns the updated record, or null if unknown. */
  setPassword(userId, password) {
    return this.#write(() => {
      const user = this.data.users[userId];
      if (!user) return null;
      user.passwordHash = hashPassword(password);
      user.updatedAt = new Date().toISOString();
      return user;
    });
  }

  // ---- sessions -------------------------------------------------------------

  /** Create a session token bound to a user, with a fixed TTL. */
  createSession(userId) {
    const token = randomBytes(32).toString("hex");
    const record = { token, userId, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS };
    return this.#write(() => {
      this.#pruneExpiredSessions();
      this.data.sessions[token] = record;
      return token;
    });
  }

  /** Resolve a session token to its user, or null when missing or expired. */
  getSessionUser(token) {
    if (!token) return null;
    const record = this.data.sessions[token];
    if (!record || record.expiresAt < Date.now()) return null;
    return this.getUser(record.userId);
  }

  /** Invalidate a session (sign out). */
  deleteSession(token) {
    return this.#write(() => {
      const existed = Boolean(this.data.sessions[token]);
      delete this.data.sessions[token];
      return existed;
    });
  }

  #pruneExpiredSessions() {
    const now = Date.now();
    for (const [key, record] of Object.entries(this.data.sessions)) {
      if (record.expiresAt < now) delete this.data.sessions[key];
    }
  }

  // ---- token history --------------------------------------------------------

  /**
   * Record a refresh-token transition. `newToken` is null when a token was
   * invalidated. Only a fingerprint is stored — never the token itself, so the
   * audit trail cannot become a credential leak.
   */
  recordTokenEvent({ partnerId, reason, oldToken, newToken }) {
    const fingerprint = (t) => (t ? `…${String(t).slice(-6)}` : null);
    const entry = {
      partnerId,
      reason,
      oldTokenFingerprint: fingerprint(oldToken),
      newTokenFingerprint: fingerprint(newToken),
      timestamp: new Date().toISOString(),
    };
    return this.#write(() => {
      this.data.tokenHistory.push(entry);
      return entry;
    });
  }

  tokenHistory(partnerId) {
    return this.data.tokenHistory.filter((e) => e.partnerId === partnerId);
  }
}

export async function openStore(path) {
  return new Store(path).init();
}

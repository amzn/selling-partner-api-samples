/**
 * Deterministic id generation.
 *
 * Every id the sandbox mints comes from a seeded PRNG so a fresh boot with the same seed
 * produces byte-identical ids — that is what lets tests assert on concrete values and lets
 * exported state re-import faithfully. Wall-clock and Math.random() are deliberately avoided.
 *
 * The generators reproduce the shapes the SP-API models require, e.g. an FBA inboundPlanId
 * is exactly 38 chars matching ^[a-zA-Z0-9-]*$ and an AmazonOrderId is 3-7-7 digits.
 */

/** mulberry32 — a tiny, fast, well-distributed seedable PRNG returning 0..1. */
export function makeRng(seed = 1) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = "0123456789abcdef";
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function chars(rng, alphabet, length) {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

/** A UUID-shaped string (8-4-4-4-12), used where the models show a uuid example. */
export function uuid(rng) {
  const g = (n) => chars(rng, HEX, n);
  return `${g(8)}-${g(4)}-${g(4)}-${g(4)}-${g(12)}`;
}

/**
 * FBA inboundPlanId: exactly 38 chars matching ^[a-zA-Z0-9-]*$, shaped like the model's
 * "wf1234abcd-1234-abcd-5678-1234abcd5678" example (a "wf" prefix + a uuid-ish tail = 38).
 */
export function inboundPlanId(rng) {
  const g = (n) => chars(rng, ALNUM, n);
  const id = `wf${g(8)}-${g(4)}-${g(4)}-${g(4)}-${g(12)}`;
  return id.length === 38 ? id : id.padEnd(38, "0").slice(0, 38);
}

/** FBA operationId: 36 chars, uuid-shaped (model allows 36-38). */
export function operationId(rng) {
  return uuid(rng);
}

/** Reports reportId — Amazon uses a numeric-ish string; a bounded digit run reads right. */
export function reportId(rng) {
  return chars(rng, "0123456789", 10);
}

/** Reports reportDocumentId — an opaque token; the models show a long dotted/hex-ish id. */
export function reportDocumentId(rng) {
  return `${chars(rng, ALNUM, 12)}.${chars(rng, ALNUM, 20)}`;
}

/** Fulfillment packing option / group ids — opaque alphanumerics. */
export function token(rng, length = 16) {
  return chars(rng, ALNUM, length);
}

/** AmazonOrderId — the familiar 3-7-7 grouped-digits shape, e.g. 902-1845936-5435065. */
export function amazonOrderId(rng) {
  const d = (n) => chars(rng, "0123456789", n);
  return `${d(3)}-${d(7)}-${d(7)}`;
}

/**
 * A generic FBA resource id: a "wf"-less opaque alphanumeric, used for the many downstream
 * ids the v2024-03-20 model types only as `string` (shipmentId, packingOptionId, placement
 * / transportation / delivery-window option ids, box/content-update ids). 38 chars matches
 * the length Amazon uses and the minLength some of these carry, so one shape fits them all.
 */
export function fbaId(rng) {
  return token(rng, 38);
}

/**
 * shipmentConfirmationId — the human-facing label id created at placement confirmation,
 * shaped like Amazon's "FBA15ABCDEF" (an "FBA" prefix + a short alphanumeric run).
 */
export function shipmentConfirmationId(rng) {
  return `FBA${chars(rng, "0123456789", 2)}${token(rng, 6).toUpperCase()}`;
}

/**
 * Shipping v2 carrier tracking id, shaped like Amazon Logistics' "TBA" + a digit run
 * (e.g. TBA303287549001). Real carriers vary (1Z… for UPS), but one recognizable shape
 * keeps the mock's tracking ids self-evidently synthetic.
 */
export function trackingId(rng) {
  return `TBA${chars(rng, "0123456789", 12)}`;
}

/**
 * Opaque, offset-based pagination tokens shared by every list endpoint.
 *
 * SP-API returns a `nextToken`/`paginationToken` the caller echoes back verbatim to fetch
 * the next page — and, crucially, a paginated follow-up request carries ONLY that token, not
 * the original filters. So the token must encode everything needed to reproduce the same
 * filtered, sorted list at the next offset: the page size and the filter context. Encoding
 * them here (rather than re-reading the query) is what makes page 2 consistent with page 1.
 *
 * A distinct token is emitted per page and none on the last page — which is what a correct
 * client loop expects, and what the old replay mock got wrong (a static token forever).
 */

/** Encode a pagination cursor to an opaque base64url string. */
function encode(cursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** Decode a token back to its cursor ({ key, offset, size, ctx }), or null if garbage. */
export function decodeToken(token) {
  if (!token) return null;
  try {
    const cursor = JSON.parse(Buffer.from(String(token), "base64url").toString("utf8"));
    return typeof cursor?.offset === "number" ? cursor : null;
  } catch {
    return null;
  }
}

/**
 * The filter context a token was minted with, when it belongs to `key`. Handlers call this
 * first: on a follow-up page they must filter by the token's context, not the (now-absent)
 * query params. Returns undefined for a first page or a foreign/garbage token.
 */
export function tokenContext(token, key) {
  const cursor = decodeToken(token);
  return cursor && cursor.key === key ? cursor.ctx : undefined;
}

/**
 * Slice one page out of `items`. Returns { pageItems, nextToken } where nextToken is
 * undefined on the final page. `key` namespaces the token to its list; `ctx` (any JSON) is
 * carried inside the token so the next page reproduces the same query. On a follow-up page
 * the page size comes from the token, so every page in a walk is the same size.
 */
export function paginate(items, { pageSize = 10, token, key = "list", ctx } = {}) {
  const cursor = decodeToken(token);
  const valid = cursor && cursor.key === key;
  const offset = valid ? cursor.offset : 0;
  const size = valid ? cursor.size : Math.max(1, Math.min(Number(pageSize) || 10, 100));
  const carriedCtx = valid ? cursor.ctx : ctx;

  const pageItems = items.slice(offset, offset + size);
  const nextOffset = offset + size;
  const nextToken =
    nextOffset < items.length ? encode({ key, offset: nextOffset, size, ctx: carriedCtx }) : undefined;
  return { pageItems, nextToken, ctx: carriedCtx };
}

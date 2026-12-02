/**
 * Thin HTTP helpers over node:http, matching the house style of lwa-stub.js.
 *
 * Kept intentionally small: JSON/text writers, a body reader, and the SP-API error
 * envelope so every handler reports failures the way Amazon does — { errors: [{ code,
 * message, details }] } — and the app's error mapping (SpApiError) sees a faithful shape.
 */

/** Write a JSON response. Extra headers merge over the defaults. */
export function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(payload);
}

/** Write a plain-text (or given content-type) response — used to serve report documents. */
export function text(res, status, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": contentType });
  res.end(body);
}

/** Read and JSON-parse a request body; resolves {} for an empty body, throws on bad JSON. */
export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5_000_000) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

/** Build the standard SP-API error envelope. */
export function errorBody(code, message, details = "") {
  return { errors: [{ code, message, details }] };
}

/** Send an SP-API-shaped error response. */
export function sendError(res, status, code, message, details = "") {
  json(res, status, errorBody(code, message, details));
}

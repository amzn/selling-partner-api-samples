/**
 * Thin fetch wrapper shared by the shell and by application modules.
 *
 * Always sends the session cookie (same-origin credentials) and parses JSON. On a
 * non-2xx it throws an ApiError carrying the status and parsed body, so callers can
 * branch on `err.status` (e.g. 401 → send the user back to login, 409 → reauthorize).
 */

export class ApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export async function api(path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!response.ok) {
    throw new ApiError(data.error || `Request failed (${response.status})`, {
      status: response.status,
      body: data,
    });
  }
  return data;
}

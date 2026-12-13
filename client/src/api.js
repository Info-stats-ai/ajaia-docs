export class ApiError extends Error {
  constructor(status, code, message, requestId, body) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.body = body;
  }

  // Network failures, timeouts, 5xx and rate limits are worth retrying; everything else is a definite answer.
  get retryable() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export const SIGNED_OUT_EVENT = 'ajaia:signed-out';

export async function api(path, { method = 'GET', json, form, headers = {}, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: {
        ...(method !== 'GET' ? { 'x-ajaia-client': '1' } : {}),
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: json !== undefined ? JSON.stringify(json) : form,
      signal: controller.signal,
    });
  } catch {
    throw new ApiError(0, 'network', "Can't reach the server. Check your connection.");
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 204) return null;
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    const error = body?.error;
    throw new ApiError(response.status, error?.code ?? `http_${response.status}`, error?.message ?? `Request failed (${response.status}).`, error?.requestId, body);
  }
  return body;
}

export function describeError(error) {
  if (!(error instanceof ApiError)) return 'Something went wrong.';
  return error.status >= 500 && error.requestId ? `${error.message} (reference ${error.requestId.slice(0, 8)})` : error.message;
}

export function timeAgo(iso) {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

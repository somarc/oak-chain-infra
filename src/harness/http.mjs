// Minimal HTTP client for the consensus harness: bounded timeouts, explicit redirect
// handling (307/308 keep method and body, as the validators' leader redirect expects),
// and failures reported as status 0 rather than thrown. Callers decide what UNKNOWN means.

import { toMultipart } from '../tx.mjs';
import { validatorAuthToken } from '../validator-auth.mjs';

const REDIRECTS_PRESERVING_METHOD = new Set([307, 308]);

export function createHttp({ authToken = validatorAuthToken(), fetchImpl = globalThis.fetch, timeoutMs = 3_000 } = {}) {
  // `file` ({bytes, filename, mimeType}) turns the form into multipart/form-data with the bytes as
  // the `file` part; fetch sets the boundary, and re-reads the same FormData on a redirect.
  // `followRedirects: false` returns a 307/308 itself (status, `location`, body) so a caller can assert
  // the redirect contract (F1-03); `bytes: true` also returns the raw body as a Buffer (blob downloads).
  // `body` sends a raw string or Buffer as is (P9 malformed requests); the caller sets its Content-Type.
  async function request(url, {
    body: rawBody, bytes = false, file = null, followRedirects = true, form = null, headers = {}, maxRedirects = 3, method = 'GET', timeout = timeoutMs,
  } = {}) {
    const body = file ? toMultipart(form ?? {}, file) : (form ? new URLSearchParams(form).toString() : rawBody);
    const requestHeaders = { Accept: 'application/json', ...(authToken ? { Authorization: authToken } : {}), ...headers };
    if (form && !file) requestHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    const hops = [];
    let target = url;

    for (let attempt = 0; attempt <= maxRedirects; attempt += 1) {
      let response;
      try {
        response = await fetchImpl(target, {
          body,
          headers: requestHeaders,
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeout),
        });
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), hops, json: null, ok: false, status: 0, text: '', url: target };
      }

      const location = response.headers.get('location');
      if (followRedirects && REDIRECTS_PRESERVING_METHOD.has(response.status) && location) {
        const next = new URL(location, target).toString();
        hops.push({ from: target, status: response.status, to: next });
        target = next;
        continue;
      }

      let raw = null;
      let text;
      try {
        if (bytes) {
          raw = Buffer.from(await response.arrayBuffer());
          text = raw.toString('utf8');
        } else {
          text = await response.text();
        }
      } catch (error) {
        return { error: `body unreadable: ${error instanceof Error ? error.message : String(error)}`, hops, json: null, location, ok: false, status: 0, text: '', url: target };
      }
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (_error) {
        json = null;
      }
      // Header names are lower case (fetch Headers); the edge calibration reads X-RateLimit-*.
      const headers = response.headers && typeof response.headers.entries === 'function' ? Object.fromEntries(response.headers.entries()) : {};
      return { ...(bytes ? { bytes: raw } : {}), error: null, headers, hops, json, location, ok: response.ok, status: response.status, text, url: target };
    }
    return { error: `more than ${maxRedirects} redirects`, hops, json: null, ok: false, status: 0, text: '', url: target };
  }

  return { request };
}

// Validators report peers as http://localhost:PORT while the harness addresses
// 127.0.0.1; compare host-normalized URLs.
export function normalizeNodeUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname;
    return `${url.protocol}//${host}:${url.port}`;
  } catch (_error) {
    return String(value);
  }
}

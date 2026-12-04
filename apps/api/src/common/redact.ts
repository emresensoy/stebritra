/** Query parameters that carry credentials (magic-link token, OAuth code/state). */
const SECRET_PARAMS = new Set(['token', 'code', 'state', 'code_verifier', 'id_token', 'access_token']);

/** Replaces the values of credential query parameters in a request URL with `[redacted]`. */
export function redactUrl(url: string | undefined): string | undefined {
  if (!url || !url.includes('?')) return url;
  const [path, query] = [url.slice(0, url.indexOf('?')), url.slice(url.indexOf('?') + 1)];
  const parts = query.split('&').map((kv) => {
    const eq = kv.indexOf('=');
    const key = eq < 0 ? kv : kv.slice(0, eq);
    let name = key;
    try {
      name = decodeURIComponent(key);
    } catch {
      /* keep raw */
    }
    return SECRET_PARAMS.has(name.toLowerCase()) ? `${key}=[redacted]` : kv;
  });
  return `${path}?${parts.join('&')}`;
}

/** Same for a parsed query object (pino-http also logs `req.query`). Returns a copy. */
export function redactQuery(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query)) out[k] = SECRET_PARAMS.has(k.toLowerCase()) ? '[redacted]' : v;
  return out;
}

/** pino-http `req` serializer: receives the serialized request and strips credentials from URL and query. */
export function redactRequest<T extends { url?: string; query?: unknown }>(req: T): T {
  return Object.assign(req, { url: redactUrl(req.url), query: redactQuery(req.query) });
}

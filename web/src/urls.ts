/**
 * URL building for the web tree — the only place that assembles one.
 *
 * Two different jobs live here because both are "turn data into a URL" and both
 * are pure: the request query string the API client appends, and the poster
 * source a card renders. Kept out of `api.ts` so that module stays transport
 * (method, path, body) and so a URL rule can be tested without a request.
 */

/**
 * Build `?a=1&b=2` from the params that carry a value. `undefined`, `null` and
 * `''` are dropped, so a caller can pass an optional filter without branching.
 */
export function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/**
 * Resolve the drama poster: only the backend-provided (same-origin) URL is used,
 * so old backends without posters keep the gradient fallback.
 */
export function dramaPosterSrc(drama: { id: number; posterUrl?: string | null }): string | null {
  const raw = typeof drama.posterUrl === 'string' ? drama.posterUrl.trim() : '';
  return raw ? raw : null;
}

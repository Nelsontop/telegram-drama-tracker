/**
 * HTTP transport contract shared by the three HTTP clients in this repo.
 *
 * The same client facts used to be restated three times, each time slightly
 * differently — the session cookie name, `x-dsh-client`, the
 * `{ error: { code, message, details? } }` envelope, the "a 401 must send the
 * user back to login, except on these paths" rule, 204 handling and JSON/text
 * body parsing:
 *
 *   - `web/src/api.ts`                (browser `fetch`)
 *   - `server/src/testing/harness.ts`  (`app.inject`, cookie jar)
 *   - `scripts/e2e-controlled.mjs`     (real `fetch`, hand-written cookie jar)
 *
 * This file owns those facts once. Each client keeps only its transport adapter
 * (`HttpAdapter`) and its own failure type; `callHttp` is the single pipeline
 * they all run. `server/test/127-http-contract.test.ts` pins the three clients to
 * the same answers for the same input and holds them to these constants.
 *
 * Dependency-free on purpose (no imports): Node 24 strip-only TS loads it from
 * `server/**` and from the `.mjs` runner, and the web tree bundles it. Keep the
 * syntax erasable — no enums, no namespaces, no parameter properties.
 *
 * The *server* half of the same contract stays in `server/src/auth/http.ts`
 * (`SESSION_COOKIE`, `isMutationAllowed`): it is the receiving side, not a
 * client. `SESSION_COOKIE_NAME` and `CLIENT_HEADER_*` are pinned to it by the
 * test above, so the two cannot drift silently.
 */

/* ------------------------------------------------------------- constants */

/** Session cookie set by `server/src/auth/http.ts` (`SESSION_COOKIE`). */
export const SESSION_COOKIE_NAME = 'drama_session';

/** Same-origin guard header enforced for mutations by `isMutationAllowed`. */
export const CLIENT_HEADER_NAME = 'x-dsh-client';
export const CLIENT_HEADER_VALUE = 'web';

export const JSON_CONTENT_TYPE = 'application/json';

/** Every request the clients make carries (or omits) these; no other verbs. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * A 401 on these paths is an *answer*, not a lost session, so the web shell must
 * not navigate back to login:
 *  - `/api/auth/*`: login, session probe (`me`), logout;
 *  - `/api/setup*`: first-run initialization;
 *  - `/api/telegram/password`: a wrong two-step passcode also returns 401.
 */
export const UNAUTHORIZED_SILENT_PREFIXES = ['/api/auth/', '/api/setup'] as const;
export const UNAUTHORIZED_SILENT_PATHS = ['/api/telegram/password'] as const;

/** `true` when a 401 on this path must notify the app shell (end the session). */
export function shouldNotifyUnauthorized(path: string): boolean {
  if ((UNAUTHORIZED_SILENT_PATHS as readonly string[]).includes(path)) return false;
  return !(UNAUTHORIZED_SILENT_PREFIXES as readonly string[]).some((prefix) =>
    path.startsWith(prefix),
  );
}

/* ---------------------------------------------------------- request shape */

/**
 * Mutations carry the client header, reads do not. The server only checks it on
 * mutations, and sending it on a GET would make a cacheable read look like a
 * browser action.
 */
export function shouldAttachClientHeader(method: HttpMethod): boolean {
  return method !== 'GET';
}

/** JSON body for the wire; `undefined` means "no body at all". */
export function serializeRequestBody(body: unknown): string | undefined {
  return body === undefined ? undefined : JSON.stringify(body);
}

export interface RequestHeaderInput {
  method: HttpMethod;
  /** `undefined` = no body (so no `content-type`). */
  body?: unknown;
  /** Session cookie pair (`drama_session=…`); browser adapters pass `null`. */
  cookie?: string | null;
  /** Caller overrides win, including blanking `x-dsh-client` with `''`. */
  headers?: Record<string, string>;
}

/** One header set for one request: client marker, body type, session cookie. */
export function buildRequestHeaders(input: RequestHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {};
  if (shouldAttachClientHeader(input.method)) {
    headers[CLIENT_HEADER_NAME] = CLIENT_HEADER_VALUE;
  }
  if (input.body !== undefined) headers['content-type'] = JSON_CONTENT_TYPE;
  if (input.cookie) headers.cookie = input.cookie;
  return { ...headers, ...(input.headers ?? {}) };
}

/* --------------------------------------------------------- response shape */

/** `fetch`'s `response.ok`: a 2xx. */
export function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * The one status the web client resolves as `void` instead of parsing a body.
 *
 * Deliberately 204 only — that is the HEAD behaviour all three clients are held
 * to: 205 parses like any other 2xx (an empty real body yields `null`, not
 * `undefined`) and 304 goes down the `!ok` branch (`http_304`). Widening this
 * set is a behaviour change, not a refactor; `server/test/127-http-contract.test.ts`
 * pins both edges.
 */
export function hasNoContent(status: number): boolean {
  return status === 204;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Raw text → JSON value, raw text when it is not JSON, `null` when empty. */
export function parseHttpBody(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Failure facts every client renders: the envelope, or the HTTP fallback. */
export interface HttpErrorEnvelope {
  code: string;
  message: string;
  details?: unknown;
}

/**
 * `{ error: { code, message, details? } }` → the failure a client shows. A body
 * that is not that envelope (HTML from a proxy, empty 502) falls back to
 * `http_<status>` / `请求失败（HTTP <status>）` so the UI never shows nothing.
 */
export function parseErrorEnvelope(status: number, payload: unknown): HttpErrorEnvelope {
  const envelope = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
  const message =
    typeof envelope.message === 'string' && envelope.message !== ''
      ? envelope.message
      : `请求失败（HTTP ${status}）`;
  const code = typeof envelope.code === 'string' ? envelope.code : `http_${status}`;
  return { code, message, details: envelope.details };
}

/* ------------------------------------------------------------ cookie jar */

/** One `set-cookie` value → the session pair to store (`cleared` = logout). */
export function sessionCookiePair(
  setCookieValue: string,
  name: string = SESSION_COOKIE_NAME,
): { pair: string; cleared: boolean } | null {
  const first = setCookieValue.split(';')[0] ?? '';
  const separator = first.indexOf('=');
  if (separator === -1) return null;
  if (first.slice(0, separator).trim() !== name) return null;
  const value = first.slice(separator + 1).trim();
  return { pair: `${name}=${value}`, cleared: value === '' };
}

/**
 * Next value of a manual cookie jar. Responses carry `set-cookie` only when the
 * session changed (login, logout), so the jar is left alone otherwise; a session
 * cookie with an empty value clears it.
 */
export function nextSessionCookie(
  current: string | null,
  setCookieValues: readonly string[],
): string | null {
  let next = current;
  for (const raw of setCookieValues) {
    const parsed = sessionCookiePair(raw);
    if (!parsed) continue;
    next = parsed.cleared ? null : parsed.pair;
  }
  return next;
}

/* ------------------------------------------------------------- transport */

/**
 * What a transport must accept. `credentials` and `cache` are fixed by the
 * contract: every call is same-origin with cookies, and no API response is ever
 * cached.
 */
export interface HttpAdapterRequest {
  method: HttpMethod;
  /** Path as the caller wrote it (`/api/...`). */
  path: string;
  /** Complete header set (`buildRequestHeaders`). */
  headers: Record<string, string>;
  /** Serialized JSON body, `undefined` for no body. */
  bodyText: string | undefined;
  credentials: 'include';
  cache: 'no-store';
}

/** What a transport returns: status, the body as text, and any `set-cookie`. */
export interface HttpAdapterResponse {
  status: number;
  text: string;
  setCookie?: readonly string[];
}

/** The only thing that differs between the three clients. */
export type HttpAdapter = (request: HttpAdapterRequest) => Promise<HttpAdapterResponse>;

export interface HttpCallInput {
  method: HttpMethod;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Manual jar value; browser transports pass `null` and let the browser store it. */
  cookie?: string | null;
}

/** One call's facts, after the shared semantics ran. */
export interface HttpCallResult {
  status: number;
  ok: boolean;
  /** The payload arrived empty (`text === ''`). Not a status rule — see `hasNoContent`. */
  empty: boolean;
  /** Parsed payload: JSON value, raw text, or `null` when empty. */
  body: unknown;
  /** Envelope facts for a failed status; `null` when `ok`. */
  error: HttpErrorEnvelope | null;
  /** 401 that must end the session (see `shouldNotifyUnauthorized`). */
  unauthorized: boolean;
  setCookie: readonly string[];
}

/**
 * Run one request through the shared semantics on top of a transport adapter.
 * Never throws for HTTP failures: the caller decides (the web client throws an
 * `ApiError`, the test/e2e clients return the value). Transport errors do throw.
 */
export async function callHttp(
  adapter: HttpAdapter,
  input: HttpCallInput,
): Promise<HttpCallResult> {
  const response = await adapter({
    method: input.method,
    path: input.path,
    headers: buildRequestHeaders(input),
    bodyText: serializeRequestBody(input.body),
    credentials: 'include',
    cache: 'no-store',
  });
  const text = response.text ?? '';
  const body = parseHttpBody(text);
  const ok = isOkStatus(response.status);
  return {
    status: response.status,
    ok,
    empty: text === '',
    body,
    error: ok ? null : parseErrorEnvelope(response.status, body),
    unauthorized: response.status === 401 && shouldNotifyUnauthorized(input.path),
    setCookie: response.setCookie ?? [],
  };
}

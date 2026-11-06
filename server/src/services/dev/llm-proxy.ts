/**
 * Slice 2B1 — per-job model credential proxy.
 *
 * The sandboxed agent only ever sees a loopback proxy and a random job token.
 * The real provider key stays in this process:
 *
 *   opencode ──(127.0.0.1:<random>, Bearer <jobToken>)──▶ proxy
 *            ──(Bearer <realKey>)──▶ provider /v1/chat/completions
 *
 *  - One server + one token per job; `close()` tears both down.
 *  - Only `POST /v1/chat/completions` (JSON or SSE) and `GET /v1/models` exist.
 *    Anything else is 404; a missing/wrong token is 401.
 *  - Request bodies are bounded and never logged; upstream errors are reduced to
 *    a generic message so a key or body can never leak into the job log.
 *  - `x-opencode-session` is added only for `opencode.ai` upstreams (same rule
 *    as the QQ LLM transport; the logic is copied because that module is out of
 *    this slice's write scope).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const DEV_PROXY_USER_AGENT = 'drama-tracker-dev-agent/1.0';
const OPENCODE_HOST_SUFFIX = 'opencode.ai';
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_HEADER_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DURATION_MS = 20 * 60 * 1000;

export interface StartDevLlmProxyInput {
  /** Provider base URL including `/v1`, e.g. `https://api.deepseek.com/v1`. */
  upstreamBaseUrl: string;
  /** Real provider credential. Never leaves this process except upstream. */
  apiKey: string;
  /** Real model id reported by `GET /v1/models`. */
  model: string;
  /** Optional stable session marker, used for the opencode.ai header. */
  sessionId?: string;
  /** Body cap; larger requests get 413. */
  maxBodyBytes?: number;
  /** Time to first upstream byte. */
  headerTimeoutMs?: number;
  /** Hard cap for one streamed completion. */
  maxDurationMs?: number;
  /** Test seam: override global fetch. */
  fetchImpl?: typeof fetch;
}

export interface DevLlmProxy {
  /** `http://127.0.0.1:<port>/v1` — safe to write into the job config. */
  baseUrl: string;
  /** Per-job random bearer token. Not the provider key. */
  token: string;
  port: number;
  close: () => Promise<void>;
}

/* --------------------------------------------------------------- helpers */

function uuidLikeFromBytes(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Stable UUID-shaped marker derived from the job id. Not a secret. */
export function proxySessionId(jobId: number): string {
  return uuidLikeFromBytes(createHash('sha256').update(`dev-agent:${jobId}`).digest().subarray(0, 16));
}

function isOpenCodeBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase().endsWith(OPENCODE_HOST_SUFFIX);
  } catch {
    return false;
  }
}

/**
 * Headers sent upstream. The provider key is injected here and nowhere else.
 * Exported for tests; `sessionId` is only used for opencode.ai.
 */
export function upstreamHeaders(
  upstreamBaseUrl: string,
  apiKey: string,
  sessionId?: string | null,
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': DEV_PROXY_USER_AGENT,
  };
  if (isOpenCodeBaseUrl(upstreamBaseUrl)) {
    headers['x-opencode-session'] = sessionId && sessionId !== '' ? sessionId : randomUUID();
  }
  return headers;
}

function tokenMatches(expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function bearerValue(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() ?? null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function errorBody(message: string): unknown {
  return { error: { message, type: 'dev_proxy_error' } };
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | null): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

/* ------------------------------------------------------------------ proxy */

export async function startDevLlmProxy(input: StartDevLlmProxyInput): Promise<DevLlmProxy> {
  const apiKey = String(input.apiKey ?? '');
  if (apiKey === '') throw new Error('模型凭据代理缺少 API Key');
  const upstreamBaseUrl = String(input.upstreamBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(upstreamBaseUrl)) throw new Error('模型接口地址无效');
  const model = String(input.model ?? '').trim();
  if (model === '') throw new Error('模型凭据代理缺少模型名');

  const token = randomBytes(32).toString('base64url');
  const maxBodyBytes = Math.max(1024, input.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const headerTimeoutMs = Math.max(1_000, input.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS);
  const maxDurationMs = Math.max(headerTimeoutMs, input.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const sessionId = input.sessionId ?? null;
  const controllers = new Set<AbortController>();
  let closing = false;

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closing) {
      sendJson(res, 503, errorBody('proxy_closing'));
      return;
    }
    if (!tokenMatches(token, bearerValue(req.headers.authorization))) {
      sendJson(res, 401, errorBody('unauthorized'));
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '');

    if (req.method === 'GET' && pathname === '/v1/models') {
      sendJson(res, 200, {
        object: 'list',
        data: [
          {
            id: model,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'devproxy',
          },
        ],
      });
      return;
    }

    if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
      sendJson(res, 404, errorBody('not_found'));
      return;
    }

    const body = await readBody(req, maxBodyBytes).catch(() => undefined);
    if (body === undefined) {
      sendJson(res, 400, errorBody('bad_request'));
      return;
    }
    if (body === null) {
      sendJson(res, 413, errorBody('request_too_large'));
      return;
    }
    const headers = {
      ...upstreamHeaders(upstreamBaseUrl, apiKey, sessionId),
      ...(typeof req.headers.accept === 'string' ? { Accept: req.headers.accept } : {}),
    };

    const controller = new AbortController();
    controllers.add(controller);
    const headerTimer = setTimeout(() => controller.abort(), headerTimeoutMs);
    headerTimer.unref?.();
    const hardTimer = setTimeout(() => controller.abort(), maxDurationMs);
    hardTimer.unref?.();
    res.on('close', () => controller.abort());

    try {
      const upstream = await fetchImpl(`${upstreamBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        // Chat-completions bodies are JSON text; forwarding as UTF-8 avoids the
        // Node Buffer/BodyInit typing gap and keeps multibyte content intact.
        body: body.toString('utf8'),
        signal: controller.signal,
      });
      clearTimeout(headerTimer);
      if (!upstream.ok) {
        // Drain a bounded amount so the socket can close; never forward the body.
        await upstream.text().catch(() => '');
        sendJson(res, 502, errorBody('upstream_error'));
        return;
      }
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-store',
        ...(upstream.headers.get('x-request-id')
          ? { 'x-request-id': upstream.headers.get('x-request-id') as string }
          : {}),
      });
      if (!upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
      }
      res.end();
    } catch {
      if (!res.headersSent) sendJson(res, 502, errorBody('upstream_unavailable'));
      else res.end();
    } finally {
      clearTimeout(headerTimer);
      clearTimeout(hardTimer);
      controllers.delete(controller);
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    server.close();
    throw error;
  }

  const address = server.address() as AddressInfo;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    closing = true;
    for (const controller of controllers) {
      try {
        controller.abort();
      } catch {
        /* already aborted */
      }
    }
    controllers.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    token,
    port: address.port,
    close,
  };
}

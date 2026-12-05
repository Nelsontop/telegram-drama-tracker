/**
 * S7 — HTTP transport seam: three clients, one contract.
 *
 * `shared/http-contract.ts` is the single owner of the client-side HTTP facts
 * (session cookie name, `x-dsh-client`, credentials/no-store, 204, JSON/text
 * parsing, the `{ error: { code, message } }` envelope, the 401 whitelist and the
 * cookie-jar rule). Three clients consume it and nothing else:
 *
 *   1. `web/src/api.ts`                — browser `fetch`
 *   2. `server/src/testing/harness.ts` — `app.inject`
 *   3. `scripts/e2e-controlled.mjs`    — real `fetch` + hand-written cookie jar
 *
 * The middle test feeds the *same* responses through all three and demands the
 * same answers (status, parsed body, error facts, 401 decision, headers the
 * server saw). The last test pins the constants to the server half of the
 * contract (`server/src/auth/http.ts`) and to each consumer's source, so a local
 * copy of the cookie name or the client header cannot reappear.
 *
 * S7 补丁: 205 / 304 / 读体失败三条边界按 HEAD 逐字钉住 (205 = 普通 2xx,
 * 304 = `http_304`, 读体异常原样上抛)。它们曾因 `hasNoContent` 扩到
 * `{204,205,304}` 和「整条 callHttp 包进 try」被无声改变，现在有护网。
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SESSION_COOKIE } from '../src/auth/http.ts';
import { TestClient } from '../src/testing/harness.ts';
import {
  CLIENT_HEADER_NAME,
  CLIENT_HEADER_VALUE,
  SESSION_COOKIE_NAME,
  buildRequestHeaders,
  callHttp,
  hasNoContent,
  nextSessionCookie,
  parseErrorEnvelope,
  sessionCookiePair,
  shouldAttachClientHeader,
  shouldNotifyUnauthorized,
  type HttpAdapter,
  type HttpMethod,
} from '../../shared/http-contract.ts';
import { request as webRequest, setUnauthorizedHandler } from '../../web/src/api.ts';

/* ---------------------------------------------------------------- fixtures */

interface Spec {
  name: string;
  method: HttpMethod;
  path: string;
  status: number;
  text: string;
  setCookie?: string;
}

const SPECS: Spec[] = [
  { name: '200 JSON', method: 'GET', path: '/api/dramas', status: 200, text: '{"items":[1,2]}' },
  { name: '204 无内容', method: 'DELETE', path: '/api/sources/1', status: 204, text: '' },
  { name: '200 非 JSON 文本', method: 'GET', path: '/api/text', status: 200, text: 'plain-ok' },
  {
    name: '404 错误信封',
    method: 'GET',
    path: '/api/missing',
    status: 404,
    text: '{"error":{"code":"not_found","message":"对象不存在","details":{"id":9}}}',
  },
  {
    name: '502 非信封（HTML）',
    method: 'GET',
    path: '/api/edge',
    status: 502,
    text: '<html>bad gateway</html>',
  },
  {
    name: '401 非白名单',
    method: 'GET',
    path: '/api/dramas/1',
    status: 401,
    text: '{"error":{"code":"unauthorized","message":"请先登录"}}',
  },
  {
    name: '401 白名单（setup）',
    method: 'GET',
    path: '/api/setup/status',
    status: 401,
    text: '{"error":{"code":"unauthorized","message":"请先登录"}}',
    setCookie: 'drama_session=abc123; Path=/; HttpOnly; SameSite=Lax',
  },
  // S7 补丁：205 / 304 按 HEAD 逐字钉住（205 是普通 2xx，304 走 `!ok` → http_304）。
  { name: '205 重置内容（2xx）', method: 'GET', path: '/api/reset-content', status: 205, text: '' },
  { name: '304 未修改（!ok）', method: 'GET', path: '/api/not-modified', status: 304, text: '' },
  { name: '200 变更请求', method: 'POST', path: '/api/dramas', status: 200, text: '{"id":7}' },
];

function specFor(path: string, method: string): Spec {
  const found = SPECS.find((spec) => spec.path === path && spec.method === method);
  assert.ok(found, `测试夹具缺少 ${method} ${path}`);
  return found;
}

/** What one client observed, in comparable form. */
interface ClientFacts {
  status: number;
  body: unknown;
  error: { code: string; message: string } | null;
  unauthorized: boolean;
  /** Header value the server saw (`''` = header absent). */
  clientHeader: string;
  /** Cookie header the server saw (`''` = none). */
  cookie: string;
}

/** `undefined` (web, 204) and `null` (jar clients, empty body) mean the same. */
function normalizeBody(body: unknown): unknown {
  return body === undefined || body === null ? '<no body>' : body;
}

/**
 * One comparable answer. On a failed status the payload is *not* compared: the
 * web client throws (the caller never sees the body) while the two test clients
 * keep the raw envelope for assertions. That difference is by design and is
 * covered separately below (`rawErrorBody`), so the envelope itself is what has
 * to match.
 */
function comparable(facts: ClientFacts): string {
  return JSON.stringify({
    status: facts.status,
    body: facts.error === null ? normalizeBody(facts.body) : '<error body>',
    error: facts.error === null ? null : { code: facts.error.code, message: facts.error.message },
    unauthorized: facts.unauthorized,
    clientHeader: facts.clientHeader,
    cookie: facts.cookie,
  });
}

/* ------------------------------------------------- 1. contract surface */

test('127 契约常量与服务器半区一致（cookie 名 / 同源头）', () => {
  assert.equal(SESSION_COOKIE_NAME, SESSION_COOKIE, 'cookie 名必须与 server/src/auth/http.ts 相同');
  assert.equal(SESSION_COOKIE_NAME, 'drama_session');
  assert.equal(CLIENT_HEADER_NAME, 'x-dsh-client');
  assert.equal(CLIENT_HEADER_VALUE, 'web');
});

test('127 x-dsh-client 只在变更请求上发送（GET 不带）', () => {
  assert.equal(shouldAttachClientHeader('GET'), false);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    assert.equal(shouldAttachClientHeader(method), true, method);
  }
  assert.deepEqual(buildRequestHeaders({ method: 'GET' }), {}, 'GET 无 body/cookie 时不带任何头');
  const write = buildRequestHeaders({ method: 'POST', body: { a: 1 } });
  assert.equal(write[CLIENT_HEADER_NAME], CLIENT_HEADER_VALUE);
  assert.equal(write['content-type'], 'application/json');
  assert.equal(
    buildRequestHeaders({ method: 'GET', cookie: 'drama_session=x' }).cookie,
    'drama_session=x',
  );
  assert.equal(
    buildRequestHeaders({ method: 'POST', headers: { [CLIENT_HEADER_NAME]: '' } })[CLIENT_HEADER_NAME],
    '',
    '调用方可以用空串显式清掉同源头（鉴权用例依赖这一点）',
  );
});

test('127 401 白名单：登录/初始化/两步验证口令不结束会话', () => {
  for (const path of [
    '/api/setup',
    '/api/setup/status',
    '/api/auth/login',
    '/api/auth/me',
    '/api/auth/logout',
    '/api/telegram/password',
  ]) {
    assert.equal(shouldNotifyUnauthorized(path), false, path);
  }
  for (const path of ['/api/dramas', '/api/dramas/1', '/api/telegram/status', '/api/qq/status']) {
    assert.equal(shouldNotifyUnauthorized(path), true, path);
  }
});

test('127 错误信封：有信封用信封，没有则回退到 HTTP 状态', () => {
  assert.deepEqual(
    parseErrorEnvelope(404, {
      error: { code: 'not_found', message: '对象不存在', details: { id: 9 } },
    }),
    { code: 'not_found', message: '对象不存在', details: { id: 9 } },
  );
  assert.deepEqual(parseErrorEnvelope(502, '<html>bad gateway</html>'), {
    code: 'http_502',
    message: '请求失败（HTTP 502）',
    details: undefined,
  });
  assert.deepEqual(parseErrorEnvelope(500, null), {
    code: 'http_500',
    message: '请求失败（HTTP 500）',
    details: undefined,
  });
  assert.equal(hasNoContent(204), true);
  assert.equal(hasNoContent(200), false);
  assert.equal(hasNoContent(205), false, '205 不是「无内容」：HEAD 只特判 204');
  assert.equal(hasNoContent(304), false, '304 走 `!ok` 分支（http_304），不静默返回');
});

test('127 cookie jar 规则：登录写入、非会话 cookie 忽略、空值清除', () => {
  assert.deepEqual(sessionCookiePair('drama_session=abc; Path=/; HttpOnly'), {
    pair: 'drama_session=abc',
    cleared: false,
  });
  assert.equal(sessionCookiePair('other=1; Path=/'), null);
  assert.deepEqual(sessionCookiePair('drama_session=; Path=/; Max-Age=0'), {
    pair: 'drama_session=',
    cleared: true,
  });
  assert.equal(nextSessionCookie(null, ['drama_session=abc; Path=/']), 'drama_session=abc');
  assert.equal(nextSessionCookie('drama_session=abc', ['other=1']), 'drama_session=abc');
  assert.equal(nextSessionCookie('drama_session=abc', ['drama_session=; Path=/; Max-Age=0']), null);
  assert.equal(nextSessionCookie('drama_session=abc', []), 'drama_session=abc');
});

/* ------------------------------------- 2. same input → same answers */

test('127 三个客户端对同一响应给出相同结论（状态/body/信封/401/头）', async () => {
  // The fastify side (`app.inject`) and the node http side (real fetch) serve the
  // same spec table, so a difference below is a difference between clients.
  const app = Fastify({ logger: false });
  app.setNotFoundHandler((request, reply) => {
    const spec = specFor(request.url, request.method);
    reply.code(spec.status);
    reply.header('x-seen-client', String(request.headers[CLIENT_HEADER_NAME] ?? ''));
    reply.header('x-seen-cookie', String(request.headers.cookie ?? ''));
    if (spec.setCookie !== undefined) reply.header('set-cookie', spec.setCookie);
    if (spec.status === 204 || spec.status === 304) return reply.send();
    return reply.type('text/plain').send(spec.text);
  });

  const server = createServer((request, response) => {
    const spec = specFor(request.url ?? '', request.method ?? 'GET');
    response.statusCode = spec.status;
    response.setHeader('x-seen-client', request.headers[CLIENT_HEADER_NAME] ?? '');
    response.setHeader('x-seen-cookie', request.headers.cookie ?? '');
    if (spec.setCookie !== undefined) response.setHeader('set-cookie', spec.setCookie);
    response.end(spec.text);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runnerHref = new URL('../../scripts/e2e-controlled.mjs', import.meta.url).href;
  const runner = (await import(runnerHref)) as {
    ApiClient: new (baseUrl: string) => {
      request(
        method: string,
        path: string,
      ): Promise<{
        status: number;
        body: unknown;
        error: { code: string; message: string } | null;
        unauthorized: boolean;
        headers: Headers;
      }>;
    };
  };

  // (a) contract pipeline with a recording adapter
  const contractFacts = async (spec: Spec): Promise<ClientFacts> => {
    let seen: Record<string, string> = {};
    const adapter: HttpAdapter = async (input) => {
      seen = input.headers;
      assert.equal(input.credentials, 'include');
      assert.equal(input.cache, 'no-store');
      return {
        status: spec.status,
        text: spec.text,
        setCookie: spec.setCookie === undefined ? [] : [spec.setCookie],
      };
    };
    const result = await callHttp(adapter, { method: spec.method, path: spec.path });
    return {
      status: result.status,
      body: result.body,
      error:
        result.error === null
          ? null
          : { code: result.error.code, message: result.error.message },
      unauthorized: result.unauthorized,
      clientHeader: seen[CLIENT_HEADER_NAME] ?? '',
      cookie: seen.cookie ?? '',
    };
  };

  // (b) TestClient (`app.inject`) — a fresh jar per spec so no cookie leaks forward
  const harnessFacts = async (spec: Spec): Promise<ClientFacts> => {
    const client = new TestClient(app);
    const result = await client.request(spec.method, spec.path);
    return {
      status: result.status,
      body: result.body,
      error:
        result.error === null
          ? null
          : { code: result.error.code, message: result.error.message },
      unauthorized: result.unauthorized,
      clientHeader: String(result.headers['x-seen-client'] ?? ''),
      cookie: String(result.headers['x-seen-cookie'] ?? ''),
    };
  };

  // (c) e2e runner client (real fetch + node http server), fresh jar per spec
  const e2eFacts = async (spec: Spec): Promise<ClientFacts> => {
    const e2e = new runner.ApiClient(baseUrl);
    const result = await e2e.request(spec.method, spec.path);
    return {
      status: result.status,
      body: result.body,
      error:
        result.error === null
          ? null
          : { code: result.error.code, message: result.error.message },
      unauthorized: result.unauthorized,
      clientHeader: result.headers.get('x-seen-client') ?? '',
      cookie: result.headers.get('x-seen-cookie') ?? '',
    };
  };

  // (d) web client (browser fetch adapter, stubbed transport)
  const realFetch = globalThis.fetch;
  const fetched: { path: string; headers: Record<string, string>; credentials?: string; cache?: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // Only the web client is stubbed; the e2e client keeps talking to the real
    // server over real `fetch`, which is the whole point of this comparison.
    if (String(input).startsWith('http')) return realFetch(input as RequestInfo, init);
    const spec = specFor(String(input), String(init?.method ?? 'GET'));
    fetched.push({
      path: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      credentials: init?.credentials,
      cache: init?.cache,
    });
    // `Response` 拒绝给「null body 状态」(101/103/204/205/304) 任何正文，连空串都不行。
    const nullBody = [101, 103, 204, 205, 304].includes(spec.status);
    return new Response(nullBody ? null : spec.text, {
      status: spec.status,
      headers: { 'content-type': 'text/plain' },
    });
  }) as typeof fetch;

  let unauthorizedFiredFor: string | null = null;
  setUnauthorizedHandler(() => {
    unauthorizedFiredFor = fetched.at(-1)?.path ?? '?';
  });

  const webFacts = async (spec: Spec): Promise<ClientFacts> => {
    unauthorizedFiredFor = null;
    const before = fetched.length;
    let value: unknown;
    let thrown: { status: number; code: string; message: string } | null = null;
    try {
      value = await webRequest(spec.method, spec.path);
    } catch (error) {
      thrown = error as { status: number; code: string; message: string };
    }
    const request = fetched[before];
    assert.ok(request, 'web 客户端必须真的走 fetch');
    assert.equal(request.credentials, 'include', `${spec.name}: credentials`);
    assert.equal(request.cache, 'no-store', `${spec.name}: cache`);
    return {
      status: thrown === null ? spec.status : thrown.status,
      body: thrown === null ? value : null,
      error: thrown === null ? null : { code: thrown.code, message: thrown.message },
      unauthorized: unauthorizedFiredFor === spec.path,
      clientHeader: request.headers[CLIENT_HEADER_NAME] ?? '',
      cookie: request.headers.cookie ?? '',
    };
  };

  try {
    for (const spec of SPECS) {
      const facts = {
        contract: await contractFacts(spec),
        harness: await harnessFacts(spec),
        e2e: await e2eFacts(spec),
        web: await webFacts(spec),
      };
      const expected = comparable(facts.contract);
      for (const [name, value] of Object.entries(facts)) {
        assert.equal(comparable(value), expected, `${spec.name}：${name} 与 contract 结论不一致`);
      }
      // The value-returning clients keep the raw payload; the web client renders
      // it into `ApiError` (compared above). An envelope keeps its code, a body
      // that is not an envelope stays raw text.
      if (facts.contract.error !== null) {
        for (const [name, value] of [
          ['harness', facts.harness],
          ['e2e', facts.e2e],
        ] as const) {
          const raw = value.body as { error?: { code?: string } } | string | null;
          const rawCode =
            typeof raw === 'object' && raw !== null ? raw.error?.code : undefined;
          if (rawCode === undefined) {
            assert.ok(
              raw === null || typeof raw === 'string',
              `${spec.name}：${name} 非信封响应保留原始文本（或空体 null）`,
            );
          } else {
            assert.equal(rawCode, facts.contract.error.code, `${spec.name}：${name} 保留原信封 code`);
          }
        }
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    setUnauthorizedHandler(null);
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('127 cookie jar：inject 与 fetch 两个手写实现行为一致（登录写入 → 后续请求带上）', async () => {
  const app = Fastify({ logger: false });
  app.setNotFoundHandler((request, reply) => {
    const spec = specFor(request.url, request.method);
    reply.code(spec.status);
    reply.header('x-seen-cookie', String(request.headers.cookie ?? ''));
    if (spec.setCookie !== undefined) reply.header('set-cookie', spec.setCookie);
    return reply.type('text/plain').send(spec.text);
  });
  const server = createServer((request, response) => {
    const spec = specFor(request.url ?? '', request.method ?? 'GET');
    response.statusCode = spec.status;
    response.setHeader('x-seen-cookie', request.headers.cookie ?? '');
    if (spec.setCookie !== undefined) response.setHeader('set-cookie', spec.setCookie);
    response.end(spec.text);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const runnerHref = new URL('../../scripts/e2e-controlled.mjs', import.meta.url).href;
  const runner = (await import(runnerHref)) as {
    ApiClient: new (baseUrl: string) => {
      request(method: string, path: string): Promise<{ headers: Headers }>;
    };
  };
  const e2e = new runner.ApiClient(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  const client = new TestClient(app);
  try {
    await client.request('GET', '/api/setup/status');
    await e2e.request('GET', '/api/setup/status');

    const harnessAfter = await client.request('GET', '/api/dramas');
    assert.equal(harnessAfter.headers['x-seen-cookie'], 'drama_session=abc123');
    const e2eAfter = await e2e.request('GET', '/api/dramas');
    assert.equal(e2eAfter.headers.get('x-seen-cookie'), 'drama_session=abc123');
  } finally {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* --------------------- 2b. HEAD 逐字：205 / 304 / 读体失败边界 */

test('127 205/304 按 HEAD 语义处理（web）：205 解析、304 抛 http_304', async () => {
  const realFetch = globalThis.fetch;
  // Duck-typed transport: 真实 `fetch`/`Response` 会按规范丢弃 205 的正文，
  // 这里要钉的是「拿到正文时客户端怎么处理」，与 HEAD 的 A/B 探针同一手法。
  const stub = (status: number, text: string): void => {
    globalThis.fetch = (async () => ({ status, text: async () => text })) as unknown as typeof fetch;
  };
  try {
    stub(205, '{"reset":true}');
    assert.deepEqual(
      await webRequest('GET', '/api/reset-content'),
      { reset: true },
      '205 是普通 2xx：正文照常解析（HEAD 行为）',
    );

    stub(205, '');
    assert.equal(
      await webRequest('GET', '/api/reset-content'),
      null,
      '空正文的 205 是 null，不是 undefined（HEAD 只特判 204）',
    );

    stub(304, '');
    await assert.rejects(
      () => webRequest('GET', '/api/not-modified'),
      (error: { status: number; code: string; message: string }) => {
        assert.equal(error.status, 304, '304 必须抛错而不是静默返回');
        assert.equal(error.code, 'http_304');
        assert.equal(error.message, '请求失败（HTTP 304）');
        return true;
      },
      '304 走 !ok 分支：HEAD 抛 ApiError(304, "http_304")',
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('127 读体失败原样上抛（只有 fetch 调用本身算 network_error）', async () => {
  const realFetch = globalThis.fetch;
  const boom = new Error('terminated');
  try {
    // fetch 调用本身失败 → network_error（HEAD 唯一折叠的分支）
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => webRequest('GET', '/api/dramas'),
      (error: { status: number; code: string; message: string }) => {
        assert.equal(error.status, 0);
        assert.equal(error.code, 'network_error');
        assert.equal(error.message, '无法连接服务，请确认 NAS 上的追剧服务正在运行');
        return true;
      },
    );

    // 读体失败 → 原样冒泡（不是 ApiError(network_error)）
    globalThis.fetch = (async () => ({
      status: 200,
      text: async () => {
        throw boom;
      },
    })) as unknown as typeof fetch;
    await assert.rejects(
      () => webRequest('GET', '/api/dramas'),
      (error: unknown) => error === boom,
      '读体异常不得被改写成 network_error',
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  // contract 也不吞 adapter 的 rejection：读体边界属于 adapter / 调用方
  const failing: HttpAdapter = async () => {
    throw boom;
  };
  await assert.rejects(
    () => callHttp(failing, { method: 'GET', path: '/api/dramas' }),
    (error: unknown) => error === boom,
  );
});

/* -------------------------------- 3. single owner (no local copies left) */

test('127 三个客户端不再自带 HTTP 事实（cookie 名 / 同源头只在 contract）', async () => {
  const read = async (relative: string): Promise<string> =>
    readFile(new URL(`../../${relative}`, import.meta.url), 'utf8');

  const contract = await read('shared/http-contract.ts');
  assert.ok(contract.includes("SESSION_COOKIE_NAME = 'drama_session'"), 'cookie 名归 contract');
  assert.ok(contract.includes("CLIENT_HEADER_NAME = 'x-dsh-client'"), '同源头归 contract');

  const literals = [
    `'${SESSION_COOKIE_NAME}'`,
    `"${SESSION_COOKIE_NAME}"`,
    `'${CLIENT_HEADER_NAME}'`,
    `"${CLIENT_HEADER_NAME}"`,
  ];
  for (const relative of [
    'web/src/api.ts',
    'server/src/testing/harness.ts',
    'scripts/e2e-controlled.mjs',
  ]) {
    const source = await read(relative);
    assert.ok(
      source.includes('shared/http-contract.ts'),
      `${relative} 必须消费 shared/http-contract.ts`,
    );
    for (const literal of literals) {
      assert.equal(source.includes(literal), false, `${relative} 不得自带 ${literal}`);
    }
  }

  const runner = await read('scripts/e2e-controlled.mjs');
  assert.ok(
    runner.includes('realpathSync'),
    'e2e 守卫必须 realpath 后再比较，否则符号链接调用会静默不执行 main',
  );
});

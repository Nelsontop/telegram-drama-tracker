/**
 * 156：常驻值守出网探测（`probeHttp` / `defaultProbeEgress`）经代理。
 *
 * Covers:
 *  - 假 HTTP 代理收到绝对 URI 请求（不可解析域名仅能经代理成功），任意 HTTP 状态算可达；
 *  - 假 SOCKS5 代理（无认证 / 用户名密码认证）greeting + CONNECT 到本地假目标；
 *  - 代理拒绝连接 → unreachable；代理接受连接但不响应 → 整次探测在总预算到点 timeout；
 *  - 不支持的代理 scheme / 非法代理 URL 回退直连且不抛异常；
 *  - HTTP 代理 CONNECT 隧道 + TLS 访问 https 目标（openssl 不可用时跳过该用例）；
 *  - `defaultProbeEgress` 走有效代理：settings 完整优先、settings 关闭回退 env、
 *    settings 启用但不完整不回退 env。
 *
 * 所有假代理/假目标只监听 127.0.0.1 随机端口；用例前后恢复 process.env。
 * Run: node --test --test-concurrency=1 server/test/156-watchdog-egress-proxy.test.ts
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { test } from 'node:test';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import { probeHttp } from '../src/services/watchdog/probe.ts';
import { defaultProbeEgress } from '../src/services/watchdog/tick.ts';
import { createTestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------ 测试基座 */

function listenOn(server: NetServer): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (address !== null && typeof address === 'object') resolve(address.port);
      else reject(new Error('unexpected_address'));
    });
  });
}

function closeServer(server: NetServer): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function destroyAll(sockets: Set<Socket>): void {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
}

async function closedLocalPort(): Promise<number> {
  const server = createNetServer();
  const port = await listenOn(server);
  await closeServer(server);
  return port;
}

const PROXY_ENV_KEYS = [
  'TELEGRAM_PROXY_SERVER',
  'TELEGRAM_PROXY_USERNAME',
  'TELEGRAM_PROXY_PASSWORD',
  'TELEGRAM_PROXY_BYPASS',
] as const;

/** 清空代理 env 后按 overrides 设置，结束后恢复原值（避免污染其他用例）。 */
async function withProxyEnv(
  overrides: Partial<Record<(typeof PROXY_ENV_KEYS)[number], string>>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of PROXY_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const key of PROXY_ENV_KEYS) {
    const value = overrides[key];
    if (value !== undefined) process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const key of PROXY_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface ProxyRequestRecord {
  method: string;
  url: string;
  auth: string | undefined;
}

interface FakeHttpProxy {
  port: number;
  requests: ProxyRequestRecord[];
  connects: string[];
  connections: () => number;
  close: () => Promise<void>;
}

/** 假 HTTP 代理：普通请求记录绝对 URI 后回配置状态；CONNECT 透传到目标。 */
async function startFakeHttpProxy(options: { status?: number } = {}): Promise<FakeHttpProxy> {
  const requests: ProxyRequestRecord[] = [];
  const connects: string[] = [];
  const sockets = new Set<Socket>();
  let connectionCount = 0;
  const server = createHttpServer((req, res) => {
    const auth = req.headers['proxy-authorization'];
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      auth: typeof auth === 'string' ? auth : undefined,
    });
    res.writeHead(options.status ?? 204, { 'content-length': '0' });
    res.end();
  });
  server.on('connection', (socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? '';
    connects.push(authority);
    const separator = authority.lastIndexOf(':');
    const host = separator > 0 ? authority.slice(0, separator) : authority;
    const port = separator > 0 ? Number(authority.slice(separator + 1)) : 443;
    const upstream = netConnect({ host, port });
    sockets.add(upstream);
    upstream.once('close', () => sockets.delete(upstream));
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
  });
  const port = await listenOn(server);
  return {
    port,
    requests,
    connects,
    connections: () => connectionCount,
    close: async () => {
      destroyAll(sockets);
      await closeServer(server);
    },
  };
}

interface SocksRecord {
  host: string;
  port: number;
  user: string | undefined;
}

interface FakeSocks5Proxy {
  port: number;
  records: SocksRecord[];
  close: () => Promise<void>;
}

/** 假 SOCKS5 代理：可选 RFC1929 用户名密码认证，CONNECT 成功后透传到目标。 */
async function startFakeSocks5Proxy(
  options: { auth?: { username: string; password: string }; refuse?: boolean } = {},
): Promise<FakeSocks5Proxy> {
  const records: SocksRecord[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    client.once('close', () => sockets.delete(client));

    let buffer: Buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'auth' | 'connect' | 'relay' = 'greeting';
    let authUser: string | undefined;
    let onData: (chunk: Buffer) => void;

    function write(data: Buffer): void {
      if (!client.destroyed) client.write(data);
    }

    function step(): void {
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05) {
            client.destroy();
            return;
          }
          const count = buffer[1];
          if (buffer.length < 2 + count) return;
          const methods = [...buffer.subarray(2, 2 + count)];
          buffer = buffer.subarray(2 + count);
          if (options.auth) {
            if (!methods.includes(0x02)) {
              write(Buffer.from([0x05, 0xff]));
              client.end();
              return;
            }
            write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else if (methods.includes(0x00)) {
            write(Buffer.from([0x05, 0x00]));
            stage = 'connect';
          } else {
            write(Buffer.from([0x05, 0xff]));
            client.end();
            return;
          }
          continue;
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x01) {
            client.destroy();
            return;
          }
          const userLength = buffer[1];
          if (buffer.length < 2 + userLength + 1) return;
          const passLength = buffer[2 + userLength];
          if (buffer.length < 3 + userLength + passLength) return;
          const user = buffer.subarray(2, 2 + userLength).toString('utf8');
          const pass = buffer.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8');
          buffer = buffer.subarray(3 + userLength + passLength);
          if (options.auth && user === options.auth.username && pass === options.auth.password) {
            authUser = user;
            write(Buffer.from([0x01, 0x00]));
            stage = 'connect';
            continue;
          }
          write(Buffer.from([0x01, 0x01]));
          client.end();
          return;
        }
        if (stage === 'connect') {
          if (buffer.length < 4) return;
          if (buffer[0] !== 0x05 || buffer[1] !== 0x01) {
            client.destroy();
            return;
          }
          const addressType = buffer[3];
          let host: string;
          let offset: number;
          if (addressType === 0x01) {
            if (buffer.length < 8) return;
            host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
            offset = 8;
          } else if (addressType === 0x03) {
            if (buffer.length < 5) return;
            const length = buffer[4];
            if (buffer.length < 5 + length + 2) return;
            host = buffer.subarray(5, 5 + length).toString('utf8');
            offset = 5 + length;
          } else {
            write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.end();
            return;
          }
          if (buffer.length < offset + 2) return;
          const port = buffer.readUInt16BE(offset);
          const leftover = buffer.subarray(offset + 2);
          buffer = Buffer.alloc(0);
          records.push({ host, port, user: authUser });
          if (options.refuse) {
            write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.end();
            return;
          }
          stage = 'relay';
          client.pause();
          client.off('data', onData);
          const upstream = netConnect({ host, port });
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          upstream.once('connect', () => {
            write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (leftover.length > 0) upstream.write(leftover);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          return;
        }
        return;
      }
    }

    onData = (chunk: Buffer): void => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      step();
    };
    client.on('data', onData);
  });
  const port = await listenOn(server);
  return {
    port,
    records,
    close: async () => {
      destroyAll(sockets);
      await closeServer(server);
    },
  };
}

interface FakeOrigin {
  port: number;
  paths: string[];
  close: () => Promise<void>;
}

async function startOriginServer(): Promise<FakeOrigin> {
  const paths: string[] = [];
  const sockets = new Set<Socket>();
  const server = createHttpServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(204, { 'content-length': '0' });
    res.end();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  const port = await listenOn(server);
  return {
    port,
    paths,
    close: async () => {
      destroyAll(sockets);
      await closeServer(server);
    },
  };
}

interface FakeTlsOrigin {
  port: number;
  requests: string[];
  close: () => Promise<void>;
}

async function startTlsOrigin(key: string, cert: string): Promise<FakeTlsOrigin> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createTlsServer({ key, cert }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      if (buffer.includes('\r\n\r\n')) {
        requests.push(buffer);
        socket.end('HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  const port = await listenOn(server);
  return {
    port,
    requests,
    close: async () => {
      destroyAll(sockets);
      await closeServer(server);
    },
  };
}

async function startSilentProxy(): Promise<{
  port: number;
  connections: () => number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  let connectionCount = 0;
  const server = createNetServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    // 故意不写任何字节，模拟接受连接但不响应的代理。
  });
  const port = await listenOn(server);
  return {
    port,
    connections: () => connectionCount,
    close: async () => {
      destroyAll(sockets);
      await closeServer(server);
    },
  };
}

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      path.join(dir, 'key.pem'),
      '-out',
      path.join(dir, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(path.join(dir, 'key.pem'), 'utf8'),
    cert: readFileSync(path.join(dir, 'cert.pem'), 'utf8'),
  };
}

/* ------------------------------------------------------------ HTTP 代理 */

test('156 probeHttp：HTTP 代理收到绝对 URI 请求并返回 204 → ok', async () => {
  const proxy = await startFakeHttpProxy();
  try {
    const result = await probeHttp('http://probe-target.invalid/health', 1500, {
      server: `http://127.0.0.1:${proxy.port}`,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reason, null);
    assert.ok(result.durationMs >= 0);
    assert.equal(proxy.requests.length, 1);
    assert.equal(proxy.requests[0]?.method, 'GET');
    assert.equal(proxy.requests[0]?.url, 'http://probe-target.invalid/health');
    assert.equal(proxy.requests[0]?.auth, undefined);
  } finally {
    await proxy.close();
  }
});

test('156 probeHttp：HTTP 代理用户名密码认证；5xx 仍算可达且结果不含凭据', async () => {
  const proxy = await startFakeHttpProxy({ status: 502 });
  try {
    const result = await probeHttp('http://probe-target.invalid/health', 1500, {
      server: `http://127.0.0.1:${proxy.port}`,
      username: 'proxy-user',
      password: 'proxy-pass',
    });
    assert.equal(result.ok, true, '任意 HTTP 状态（含 5xx）都应算可达');
    assert.equal(result.reason, null);
    assert.equal(
      proxy.requests[0]?.auth,
      `Basic ${Buffer.from('proxy-user:proxy-pass', 'utf8').toString('base64')}`,
    );
    assert.ok(!JSON.stringify(result).includes('proxy-pass'));
  } finally {
    await proxy.close();
  }
});

test('156 probeHttp：不支持的代理 scheme / 非法代理 URL 回退直连且不抛异常', async () => {
  const proxy = await startFakeHttpProxy();
  const deadPort = await closedLocalPort();
  try {
    const fallback = await probeHttp(`http://127.0.0.1:${deadPort}/health`, 1000, {
      server: `socks4://127.0.0.1:${proxy.port}`,
    });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.reason, 'unreachable');
    assert.equal(proxy.connections(), 0, '不支持的 scheme 不应连接代理');

    const malformed = await probeHttp(`http://127.0.0.1:${deadPort}/health`, 1000, {
      server: 'http://[bad',
    });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.reason, 'unreachable');
    assert.equal(proxy.connections(), 0);

    const invalid = await probeHttp('ftp://127.0.0.1/health', 500, {
      server: `http://127.0.0.1:${proxy.port}`,
    });
    assert.deepEqual(invalid, { ok: false, reason: 'invalid_target', durationMs: 0 });
    assert.equal(proxy.connections(), 0);
  } finally {
    await proxy.close();
  }
});

test('156 probeHttp：代理拒绝连接 → unreachable', async () => {
  const deadPort = await closedLocalPort();
  const httpRefused = await probeHttp('http://probe-target.invalid/health', 1000, {
    server: `http://127.0.0.1:${deadPort}`,
  });
  assert.equal(httpRefused.ok, false);
  assert.equal(httpRefused.reason, 'unreachable');
  const socksRefused = await probeHttp('http://probe-target.invalid/health', 1000, {
    server: `socks5://127.0.0.1:${deadPort}`,
  });
  assert.equal(socksRefused.ok, false);
  assert.equal(socksRefused.reason, 'unreachable');
});

test('156 probeHttp：代理接受连接但不响应 → 总预算到点 timeout 且快速返回', async () => {
  const silentHttp = await startSilentProxy();
  const silentSocks = await startSilentProxy();
  try {
    const httpStarted = Date.now();
    const httpResult = await probeHttp('http://probe-target.invalid/health', 150, {
      server: `http://127.0.0.1:${silentHttp.port}`,
    });
    const httpElapsed = Date.now() - httpStarted;
    assert.equal(httpResult.ok, false);
    assert.equal(httpResult.reason, 'timeout');
    assert.ok(httpElapsed < 2000, `HTTP 代理超时耗时过长: ${httpElapsed}ms`);
    assert.ok(httpResult.durationMs < 2000);

    const socksStarted = Date.now();
    const socksResult = await probeHttp('http://probe-target.invalid/health', 150, {
      server: `socks5://127.0.0.1:${silentSocks.port}`,
    });
    const socksElapsed = Date.now() - socksStarted;
    assert.equal(socksResult.ok, false);
    assert.equal(socksResult.reason, 'timeout');
    assert.ok(socksElapsed < 2000, `SOCKS5 代理超时耗时过长: ${socksElapsed}ms`);
    assert.ok(socksResult.durationMs < 2000);

    assert.equal(silentHttp.connections(), 1);
    assert.equal(silentSocks.connections(), 1);
  } finally {
    await silentHttp.close();
    await silentSocks.close();
  }
});

/* --------------------------------------------------------------- SOCKS5 */

test('156 probeHttp：SOCKS5 无认证代理 greeting + CONNECT 到本地假目标 → ok', async () => {
  const origin = await startOriginServer();
  const socks = await startFakeSocks5Proxy();
  try {
    const result = await probeHttp(`http://127.0.0.1:${origin.port}/health`, 1500, {
      server: `socks5://127.0.0.1:${socks.port}`,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reason, null);
    assert.equal(socks.records.length, 1);
    assert.equal(socks.records[0]?.host, '127.0.0.1');
    assert.equal(socks.records[0]?.port, origin.port);
    assert.equal(socks.records[0]?.user, undefined);
    assert.deepEqual(origin.paths, ['/health']);
  } finally {
    await socks.close();
    await origin.close();
  }
});

test('156 probeHttp：SOCKS5 用户名密码认证（成功 / 错误密码 / 未提供认证）', async () => {
  const origin = await startOriginServer();
  const socks = await startFakeSocks5Proxy({
    auth: { username: 'socks-user', password: 'socks-pass' },
  });
  try {
    const ok = await probeHttp(`http://127.0.0.1:${origin.port}/health`, 1500, {
      server: `socks5://127.0.0.1:${socks.port}`,
      username: 'socks-user',
      password: 'socks-pass',
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.reason, null);
    assert.equal(socks.records.length, 1);
    assert.equal(socks.records[0]?.user, 'socks-user');
    assert.deepEqual(origin.paths, ['/health']);

    const bad = await probeHttp(`http://127.0.0.1:${origin.port}/health`, 800, {
      server: `socks5://127.0.0.1:${socks.port}`,
      username: 'socks-user',
      password: 'wrong-pass',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'unreachable');
    assert.ok(!JSON.stringify(bad).includes('wrong-pass'));

    const noAuth = await probeHttp(`http://127.0.0.1:${origin.port}/health`, 800, {
      server: `socks5://127.0.0.1:${socks.port}`,
    });
    assert.equal(noAuth.ok, false);
    assert.equal(noAuth.reason, 'unreachable');
    assert.equal(socks.records.length, 1);
  } finally {
    await socks.close();
    await origin.close();
  }
});

/* ---------------------------------------------------- HTTP CONNECT + TLS */

test('156 probeHttp：HTTP 代理对 https 目标走 CONNECT 隧道 + TLS', { skip: !hasOpenssl() }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drama-probe-tls-'));
  let proxy: FakeHttpProxy | null = null;
  let origin: FakeTlsOrigin | null = null;
  try {
    const { key, cert } = generateSelfSignedCert(dir);
    origin = await startTlsOrigin(key, cert);
    proxy = await startFakeHttpProxy();
    const result = await probeHttp(`https://127.0.0.1:${origin.port}/health`, 2000, {
      server: `http://127.0.0.1:${proxy.port}`,
      ca: cert,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reason, null);
    assert.deepEqual(proxy.connects, [`127.0.0.1:${origin.port}`]);
    assert.equal(origin.requests.length, 1);
    assert.ok(origin.requests[0]?.startsWith('GET /health HTTP/1.1\r\n'));
  } finally {
    if (proxy) await proxy.close();
    if (origin) await origin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------ defaultProbeEgress */

test('156 defaultProbeEgress：经应用有效代理（settings 优先 / env 回退 / 启用不完整不回退 env）', async () => {
  const settingsProxy = await startFakeHttpProxy();
  const envProxy = await startFakeHttpProxy();
  const deadPort = await closedLocalPort();
  const app = await createTestApp({ initialized: true });
  try {
    // 1) settings 启用且完整：走 settings 代理；探测域名 .invalid 不可直连。
    updateSettings({
      opsWatchdogProbeUrl: 'http://probe-target.invalid/health',
      networkProxyEnabled: true,
      networkProxyProtocol: 'http',
      networkProxyHost: '127.0.0.1',
      networkProxyPort: settingsProxy.port,
    });
    await withProxyEnv({}, async () => {
      const result = await defaultProbeEgress(getSettings());
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.reason, null);
    });
    assert.equal(settingsProxy.requests.length, 1);
    assert.equal(settingsProxy.requests[0]?.url, 'http://probe-target.invalid/health');
    assert.equal(envProxy.requests.length, 0);

    // 2) settings 关闭 + env 指向假代理（含用户名密码）：回退 env 代理。
    updateSettings({ networkProxyEnabled: false });
    await withProxyEnv(
      {
        TELEGRAM_PROXY_SERVER: `http://127.0.0.1:${envProxy.port}`,
        TELEGRAM_PROXY_USERNAME: 'env-user',
        TELEGRAM_PROXY_PASSWORD: 'env-pass',
      },
      async () => {
        const result = await defaultProbeEgress(getSettings());
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.reason, null);
      },
    );
    assert.equal(envProxy.requests.length, 1);
    assert.equal(envProxy.requests[0]?.url, 'http://probe-target.invalid/health');
    assert.equal(
      envProxy.requests[0]?.auth,
      `Basic ${Buffer.from('env-user:env-pass', 'utf8').toString('base64')}`,
    );
    assert.equal(settingsProxy.requests.length, 1, 'settings 关闭后不应再走 settings 代理');

    // 3) settings 启用但不完整（缺 host/port）：不回退 env；直连关闭端口 → unreachable。
    updateSettings({
      opsWatchdogProbeUrl: `http://127.0.0.1:${deadPort}/health`,
      networkProxyEnabled: true,
      networkProxyHost: '',
      networkProxyPort: null,
    });
    const envBefore = envProxy.requests.length;
    const settingsBefore = settingsProxy.requests.length;
    await withProxyEnv({ TELEGRAM_PROXY_SERVER: `http://127.0.0.1:${envProxy.port}` }, async () => {
      const result = await defaultProbeEgress(getSettings());
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'unreachable');
    });
    assert.equal(envProxy.requests.length, envBefore, '启用但配置不完整时不得回退 env');
    assert.equal(settingsProxy.requests.length, settingsBefore);
  } finally {
    await app.close();
    await settingsProxy.close();
    await envProxy.close();
  }
});

test('156 defaultProbeEgress：直接以传入 settings 解析有效代理，不依赖 DB 缓存', async () => {
  const settingsProxy = await startFakeHttpProxy();
  const envProxy = await startFakeHttpProxy();
  const deadPort = await closedLocalPort();
  const app = await createTestApp({ initialized: true });
  let snapshot: ReturnType<typeof getSettings>;
  try {
    snapshot = getSettings();
  } finally {
    await app.close();
  }
  try {
    // settings 启用且完整：即使 env 指向不可用地址，也必须走 settings 代理。
    await withProxyEnv({ TELEGRAM_PROXY_SERVER: `http://127.0.0.1:${deadPort}` }, async () => {
      const enabled = {
        ...snapshot,
        opsWatchdogProbeUrl: 'http://probe-target.invalid/health',
        networkProxyEnabled: true,
        networkProxyProtocol: 'http' as const,
        networkProxyHost: '127.0.0.1',
        networkProxyPort: settingsProxy.port,
      };
      const result = await defaultProbeEgress(enabled);
      assert.equal(result.ok, true, JSON.stringify(result));
    });
    assert.equal(settingsProxy.requests.length, 1);
    assert.equal(settingsProxy.requests[0]?.url, 'http://probe-target.invalid/health');

    // settings 启用但不完整：不回退 env；直连关闭端口 → unreachable，env 代理无请求。
    await withProxyEnv({ TELEGRAM_PROXY_SERVER: `http://127.0.0.1:${envProxy.port}` }, async () => {
      const incomplete = {
        ...snapshot,
        opsWatchdogProbeUrl: `http://127.0.0.1:${deadPort}/health`,
        networkProxyEnabled: true,
        networkProxyHost: '',
        networkProxyPort: null,
      };
      const result = await defaultProbeEgress(incomplete);
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'unreachable');
    });
    assert.equal(envProxy.requests.length, 0, '启用但配置不完整时不得回退 env');
  } finally {
    await settingsProxy.close();
    await envProxy.close();
  }
});

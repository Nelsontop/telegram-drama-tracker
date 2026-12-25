/**
 * 常驻值守（ops watchdog）探针（Slice 2）。
 *
 * 两条独立证据链：
 *  - `probeTcp`：代理/端口是否可达（TCP connect 成功即视为可达，不看应用层）；
 *  - `probeHttp`：`opsWatchdogProbeUrl` 是否出网可达。**任何** HTTP 响应
 *    （含 401/403/404/5xx）都算可达——探测只证明「请求能出去并拿到应答」，
 *    不判断目标业务状态，否则一次改版就会把出网误判成故障。
 *    可选第三个参数传入出站代理（`socks5://` 无认证或 RFC1929 用户名密码；
 *    `http://` 下 http 目标发绝对 URI、https 目标走 CONNECT 隧道 + TLS）。
 *    代理凭据只用于握手，不进入结果/错误文本。代理 URL 无法解析或 scheme
 *    不受支持时退回直连（保持旧行为、不抛异常）。
 *    出网探测的默认调用方（tick.ts 的 `defaultProbeEgress`）传入应用有效代理
 *    （与浏览器适配器同一 owner：`resolveEffectiveProxy()`）；没有有效代理时
 *    直连。
 *
 * 约束：探针绝不允许抛异常。所有失败都折成 `ProbeResult`，调用方（worker tick）
 * 只按连续失败次数决策，不能让一次 DNS 异常打断整轮扫描。超时参数被夹在
 * 50ms–30s，避免测试/配置写出 0 或 1 小时把扫描卡死。经代理探测时整次探测
 * （TCP 连接 + 代理/SOCKS/TLS 握手 + 请求与响应头）共用同一个总预算，到点
 * 立即销毁 socket，不遗留连接或定时器。
 */

import { connect, isIP, isIPv4, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

export interface ProbeResult {
  ok: boolean;
  /** `invalid_target` / `unreachable` / `timeout`；成功时为 null。 */
  reason: string | null;
  durationMs: number;
}

export interface ProbeHealth {
  ok: boolean;
  reason: string | null;
  consecutiveFailures: number;
}

/**
 * 出网探测可选传入的代理描述（与 browser.ts 的 `ProxySettings` 结构兼容）。
 * `ca` 仅用于测试/私有 CA 场景覆盖 https 目标的 TLS 信任根。
 */
export interface ProbeProxySettings {
  server: string;
  username?: string;
  password?: string;
  ca?: string | Buffer;
}

/** 代理 TCP 探测默认超时。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 2000;
/**
 * HTTP 出网探测默认超时：10s，比 TCP 探测的 2s 多留 8s，覆盖代理/TLS 握手与
 * 慢首字节响应，避免探测链路稍慢就被误报为出网不可达。
 */
export const DEFAULT_EGRESS_TIMEOUT_MS = 10_000;
/** 超时下限：低于 50ms 在告警脚本里等于必然失败。 */
export const PROBE_TIMEOUT_MIN_MS = 50;
/** 超时上限：再好用的探针也不该占住 worker 30s 以上。 */
export const PROBE_TIMEOUT_MAX_MS = 30_000;

function clampTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < PROBE_TIMEOUT_MIN_MS) return PROBE_TIMEOUT_MIN_MS;
  if (rounded > PROBE_TIMEOUT_MAX_MS) return PROBE_TIMEOUT_MAX_MS;
  return rounded;
}

function elapsed(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function invalidTarget(): ProbeResult {
  return { ok: false, reason: 'invalid_target', durationMs: 0 };
}

interface ParsedProxy {
  protocol: 'socks5' | 'http';
  host: string;
  port: number;
  username: string;
  password: string;
}

/** 解析代理 URL；不支持的 scheme/格式一律返回 null（调用方回退直连）。 */
function parseProxyServer(proxy: ProbeProxySettings | null | undefined): ParsedProxy | null {
  if (!proxy || typeof proxy.server !== 'string') return null;
  const raw = proxy.server.trim();
  if (raw === '') return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'socks5:' && url.protocol !== 'http:') return null;

  const rawHost = url.hostname;
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (host === '') return null;

  const portText = url.port;
  const port = portText === '' ? (url.protocol === 'http:' ? 80 : 1080) : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let username = typeof proxy.username === 'string' ? proxy.username : '';
  let password = typeof proxy.password === 'string' ? proxy.password : '';
  if (username === '' && password === '' && (url.username !== '' || url.password !== '')) {
    try {
      username = decodeURIComponent(url.username);
      password = decodeURIComponent(url.password);
    } catch {
      return null;
    }
  }
  if (Buffer.byteLength(username, 'utf8') > 255 || Buffer.byteLength(password, 'utf8') > 255) {
    return null;
  }
  return {
    protocol: url.protocol === 'http:' ? 'http' : 'socks5',
    host,
    port,
    username,
    password,
  };
}

interface SocketReader {
  readExact(length: number): Promise<Buffer>;
  readUntil(marker: Buffer, limit: number): Promise<Buffer>;
  detach(): void;
}

/**
 * 把 socket 的 data/error/close 收进一个顺序读取器。失败/超时统一 reject，
 * 由外层折叠成 `ProbeResult`；`detach` 用于把裸 socket 交给 TLS 包装前摘掉
 * 所有监听，避免与 tls.connect 抢数据。
 */
function createSocketReader(socket: Socket, signal: AbortSignal): SocketReader {
  let buffer: Buffer = Buffer.alloc(0);
  let failure: Error | null = null;
  let ended = false;
  let waiter: { resolve: () => void; reject: (error: Error) => void } | null = null;

  function wake(): void {
    if (!waiter) return;
    const pending = waiter;
    waiter = null;
    if (failure) pending.reject(failure);
    else pending.resolve();
  }

  function fail(error: Error): void {
    if (!failure) failure = error;
    wake();
    socket.destroy();
  }

  function onData(chunk: Buffer): void {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    wake();
  }

  function onError(error: Error): void {
    if (!failure) failure = error;
    wake();
  }

  function onClose(): void {
    ended = true;
    wake();
  }

  function onAbort(): void {
    fail(new Error('probe_aborted'));
  }

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  if (signal.aborted) fail(new Error('probe_aborted'));
  else signal.addEventListener('abort', onAbort, { once: true });

  function waitForData(): Promise<void> {
    if (failure) return Promise.reject(failure);
    if (ended) return Promise.reject(new Error('socket_closed'));
    return new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
    });
  }

  async function readExact(length: number): Promise<Buffer> {
    if (failure) throw failure;
    while (buffer.length < length) await waitForData();
    const out = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return out;
  }

  async function readUntil(marker: Buffer, limit: number): Promise<Buffer> {
    for (;;) {
      if (failure) throw failure;
      const index = buffer.indexOf(marker);
      if (index >= 0) {
        const out = buffer.subarray(0, index);
        buffer = buffer.subarray(index + marker.length);
        return out;
      }
      if (buffer.length > limit) throw new Error('response_too_large');
      await waitForData();
    }
  }

  function detach(): void {
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onClose);
    signal.removeEventListener('abort', onAbort);
    if (waiter) {
      const pending = waiter;
      waiter = null;
      pending.reject(new Error('reader_detached'));
    }
  }

  return { readExact, readUntil, detach };
}

function openTcp(
  host: string,
  port: number,
  signal: AbortSignal,
  track: <T extends Socket>(socket: T) => T,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('probe_aborted'));
      return;
    }
    let socket: Socket;
    try {
      socket = track(connect({ host, port }));
    } catch (error) {
      reject(error instanceof Error ? error : new Error('connect_failed'));
      return;
    }
    let settled = false;
    function cleanup(): void {
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    }
    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    }
    function onConnect(): void {
      finish();
    }
    function onError(error: Error): void {
      finish(error);
    }
    function onClose(): void {
      finish(new Error('closed_before_connect'));
    }
    function onAbort(): void {
      finish(new Error('probe_aborted'));
    }
    socket.on('connect', onConnect);
    socket.on('error', onError);
    socket.on('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function openTls(
  raw: Socket,
  host: string,
  port: number,
  signal: AbortSignal,
  track: <T extends Socket>(socket: T) => T,
  ca?: string | Buffer,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('probe_aborted'));
      return;
    }
    let socket: TLSSocket;
    try {
      const options = {
        socket: raw,
        host,
        port,
        ALPNProtocols: ['http/1.1'],
        ...(isIP(host) === 0 ? { servername: host } : {}),
        ...(ca !== undefined ? { ca } : {}),
      };
      socket = track(tlsConnect(options));
    } catch (error) {
      reject(error instanceof Error ? error : new Error('tls_failed'));
      return;
    }
    let settled = false;
    function cleanup(): void {
      socket.off('secureConnect', onSecure);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    }
    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        socket.destroy();
        raw.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    }
    function onSecure(): void {
      finish();
    }
    function onError(error: Error): void {
      finish(error);
    }
    function onClose(): void {
      finish(new Error('closed_before_secure'));
    }
    function onAbort(): void {
      finish(new Error('probe_aborted'));
    }
    socket.on('secureConnect', onSecure);
    socket.on('error', onError);
    socket.on('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function targetHost(target: URL): string {
  const hostname = target.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function targetPort(target: URL): number {
  if (target.port !== '') return Number(target.port);
  return target.protocol === 'https:' ? 443 : 80;
}

function proxyAuthHeader(proxy: ParsedProxy): string {
  if (proxy.username === '' && proxy.password === '') return '';
  const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
  return `Proxy-Authorization: Basic ${token}\r\n`;
}

function originFormRequest(target: URL): string {
  const path = `${target.pathname || '/'}${target.search}`;
  return (
    `GET ${path} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    'User-Agent: telegram-drama-watchdog-probe\r\n' +
    'Accept: */*\r\n' +
    'Connection: close\r\n\r\n'
  );
}

function absoluteFormRequest(target: URL, authHeader: string): string {
  const absolute = `${target.protocol}//${target.host}${target.pathname || '/'}${target.search}`;
  return (
    `GET ${absolute} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    'User-Agent: telegram-drama-watchdog-probe\r\n' +
    'Accept: */*\r\n' +
    `${authHeader}` +
    'Connection: close\r\n\r\n'
  );
}

function socksConnectAddress(target: URL): Buffer {
  const host = targetHost(target);
  const port = targetPort(target);
  const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
  if (isIPv4(host)) {
    const octets = host.split('.').map((part) => Number(part));
    return Buffer.concat([Buffer.from([0x01, octets[0], octets[1], octets[2], octets[3]]), portBytes]);
  }
  const name = Buffer.from(host, 'utf8');
  if (name.length === 0 || name.length > 255) throw new Error('invalid_target_host');
  return Buffer.concat([Buffer.from([0x03, name.length]), name, portBytes]);
}

/** RFC1928 / RFC1929 SOCKS5 握手 + CONNECT（认证按需：0x00 或用户名密码）。 */
async function negotiateSocks5(
  socket: Socket,
  reader: SocketReader,
  proxy: ParsedProxy,
  target: URL,
): Promise<void> {
  const hasAuth = proxy.username !== '' || proxy.password !== '';
  const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  socket.write(greeting);
  const methodReply = await reader.readExact(2);
  if (methodReply[0] !== 0x05) throw new Error('socks_bad_version');
  const method = methodReply[1];
  if (method === 0xff) throw new Error('socks_no_acceptable_method');
  if (method === 0x02) {
    if (!hasAuth) throw new Error('socks_auth_required');
    const user = Buffer.from(proxy.username, 'utf8');
    const pass = Buffer.from(proxy.password, 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const authReply = await reader.readExact(2);
    if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw new Error('socks_auth_failed');
  } else if (method !== 0x00) {
    throw new Error('socks_unsupported_method');
  }

  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), socksConnectAddress(target)]));
  const reply = await reader.readExact(4);
  if (reply[0] !== 0x05) throw new Error('socks_bad_reply_version');
  if (reply[1] !== 0x00) throw new Error('socks_connect_rejected');
  const addressType = reply[3];
  if (addressType === 0x01) {
    await reader.readExact(4 + 2);
  } else if (addressType === 0x04) {
    await reader.readExact(16 + 2);
  } else if (addressType === 0x03) {
    const lengthByte = await reader.readExact(1);
    await reader.readExact(lengthByte[0] + 2);
  } else {
    throw new Error('socks_bad_address_type');
  }
}

/** HTTP 代理 CONNECT 隧道（https 目标）；非 2xx 视为不可达。 */
async function connectTunnelViaHttpProxy(
  socket: Socket,
  reader: SocketReader,
  proxy: ParsedProxy,
  target: URL,
): Promise<void> {
  const authority = `${targetHost(target)}:${targetPort(target)}`;
  socket.write(
    `CONNECT ${authority} HTTP/1.1\r\n` +
      `Host: ${authority}\r\n` +
      `${proxyAuthHeader(proxy)}` +
      'Connection: keep-alive\r\n\r\n',
  );
  const head = await reader.readUntil(Buffer.from('\r\n\r\n'), 16_384);
  const statusLine = head.toString('latin1').split('\r\n')[0];
  const matched = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s|$)/.exec(statusLine);
  if (!matched) throw new Error('bad_proxy_response');
  const status = Number(matched[1]);
  if (status < 200 || status >= 300) throw new Error('proxy_connect_rejected');
}

/** 拿到任意 HTTP 状态行即算收到响应（含 3xx/4xx/5xx）。 */
async function expectHttpStatusLine(reader: SocketReader): Promise<void> {
  const line = await reader.readUntil(Buffer.from('\r\n'), 16_384);
  if (!/^HTTP\/\d+(?:\.\d+)?\s+\d{3}(?:\s|$)/.test(line.toString('latin1'))) {
    throw new Error('bad_http_response');
  }
}

async function probeViaProxy(
  target: URL,
  proxy: ParsedProxy,
  timeoutMs: number,
  ca?: string | Buffer,
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const { signal } = controller;
  const sockets = new Set<Socket>();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const track = <T extends Socket>(socket: T): T => {
    sockets.add(socket);
    // 只防未监听的 error 事件冒泡；协议失败由对应等待方 reject 后统一折叠。
    socket.on('error', () => {});
    socket.once('close', () => {
      sockets.delete(socket);
    });
    return socket;
  };

  try {
    const raw = await openTcp(proxy.host, proxy.port, signal, track);
    const rawReader = createSocketReader(raw, signal);
    try {
      if (proxy.protocol === 'socks5') {
        await negotiateSocks5(raw, rawReader, proxy, target);
      } else if (target.protocol === 'https:') {
        await connectTunnelViaHttpProxy(raw, rawReader, proxy, target);
      }

      if (target.protocol === 'https:') {
        // 裸 socket 即将交给 tls.connect，先摘掉明文读取监听。
        rawReader.detach();
        const tlsSocket = await openTls(raw, targetHost(target), targetPort(target), signal, track, ca);
        const tlsReader = createSocketReader(tlsSocket, signal);
        try {
          tlsSocket.write(originFormRequest(target));
          await expectHttpStatusLine(tlsReader);
        } finally {
          tlsReader.detach();
        }
      } else {
        if (proxy.protocol === 'http') {
          raw.write(absoluteFormRequest(target, proxyAuthHeader(proxy)));
        } else {
          raw.write(originFormRequest(target));
        }
        await expectHttpStatusLine(rawReader);
      }
    } finally {
      rawReader.detach();
    }
    return { ok: true, reason: null, durationMs: elapsed(startedAt) };
  } catch {
    return {
      ok: false,
      reason: signal.aborted ? 'timeout' : 'unreachable',
      durationMs: elapsed(startedAt),
    };
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
  }
}

async function probeHttpDirect(parsed: URL, timeout: number): Promise<ProbeResult> {
  const startedAt = Date.now();
  try {
    const response = await fetch(parsed, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    try {
      await response.body?.cancel();
    } catch {
      /* body 已关闭/不可取消都不影响「可达」结论 */
    }
    return { ok: true, reason: null, durationMs: elapsed(startedAt) };
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    const reason = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable';
    return { ok: false, reason, durationMs: elapsed(startedAt) };
  }
}

/**
 * TCP 可达性探测。`host` 为空或 `port` 不在 1–65535 时直接返回
 * `invalid_target`（配置错误，不做网络请求）。
 */
export async function probeTcp(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  const target = typeof host === 'string' ? host.trim() : '';
  if (target === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return invalidTarget();
  }

  const timeout = clampTimeout(timeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  const startedAt = Date.now();

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const finish = (ok: boolean, reason: string | null): void => {
      if (settled) return;
      settled = true;
      resolve({ ok, reason, durationMs: elapsed(startedAt) });
    };

    let socket: Socket | null = null;
    try {
      socket = connect({ host: target, port });
    } catch {
      finish(false, 'unreachable');
      return;
    }

    socket.setTimeout(timeout);
    socket.once('connect', () => {
      // 连接建立即达标：不握手、不发数据、不看应用层。
      socket?.destroy();
      finish(true, null);
    });
    socket.once('timeout', () => {
      socket?.destroy();
      finish(false, 'timeout');
    });
    socket.once('error', () => {
      socket?.destroy();
      finish(false, 'unreachable');
    });
  });
}

/**
 * HTTP 出网探测。URL 非法或非 http(s) 时返回 `invalid_target`；
 * 拿到任何 HTTP 响应（含重定向/4xx/5xx）都算 `ok:true`，并主动取消 body
 * 以免 probe URL 返回大文件时占住连接池。
 *
 * 第三个参数可选：传入代理时经代理探测（socks5 / http，支持认证与 https
 * 目标的 CONNECT+TLS）；未传、代理 URL 无法解析或 scheme 不支持时保持直连。
 * `timeoutMs` 是整次探测的总预算，到时立即销毁 socket 并返回 `timeout`。
 */
export async function probeHttp(
  url: string,
  timeoutMs: number = DEFAULT_EGRESS_TIMEOUT_MS,
  proxy?: ProbeProxySettings | null,
): Promise<ProbeResult> {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (raw === '') return invalidTarget();

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return invalidTarget();
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return invalidTarget();
  }
  // 带凭据的 URL 是配置错误（设置层已拒绝），探测不应拿它去发请求，
  // 也不该把 DNS/连接失败误报成「出网不可达」。
  if (parsed.username !== '' || parsed.password !== '') {
    return invalidTarget();
  }

  const timeout = clampTimeout(timeoutMs, DEFAULT_EGRESS_TIMEOUT_MS);
  const parsedProxy = parseProxyServer(proxy);
  if (parsedProxy) return probeViaProxy(parsed, parsedProxy, timeout, proxy?.ca);
  return probeHttpDirect(parsed, timeout);
}

/**
 * 连续失败计数：成功清零；失败在 previous 基础上 +1 并沿用它或本次的原因。
 * 纯函数，方便 tick 层只持久化一个 `ProbeHealth`（进程重启也不会虚增次数）。
 */
export function advanceProbeHealth(previous: ProbeHealth | null, result: ProbeResult): ProbeHealth {
  if (result.ok) {
    return { ok: true, reason: null, consecutiveFailures: 0 };
  }
  const previousFailures =
    previous && Number.isFinite(previous.consecutiveFailures)
      ? Math.max(0, Math.trunc(previous.consecutiveFailures))
      : 0;
  return {
    ok: false,
    reason: result.reason ?? previous?.reason ?? 'unreachable',
    consecutiveFailures: previousFailures + 1,
  };
}

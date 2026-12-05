/**
 * 常驻值守（ops watchdog）探针（Slice 2）。
 *
 * 两条独立证据链：
 *  - `probeTcp`：代理/端口是否可达（TCP connect 成功即视为可达，不看应用层）；
 *  - `probeHttp`：`opsWatchdogProbeUrl` 是否出网可达。**任何** HTTP 响应
 *    （含 401/403/404/5xx）都算可达——探测只证明「请求能出去并拿到应答」，
 *    不判断目标业务状态，否则一次改版就会把出网误判成故障。
 *
 * 约束：探针绝不允许抛异常。所有失败都折成 `ProbeResult`，调用方（worker tick）
 * 只按连续失败次数决策，不能让一次 DNS 异常打断整轮扫描。超时参数被夹在
 * 50ms–30s，避免测试/配置写出 0 或 1 小时把扫描卡死。
 */

import { connect, type Socket } from 'node:net';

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

/** 代理 TCP 探测默认超时。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 2000;
/** HTTP 出网探测默认超时（比 TCP 多留 1s 握手/首字节）。 */
export const DEFAULT_EGRESS_TIMEOUT_MS = 3000;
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
 */
export async function probeHttp(
  url: string,
  timeoutMs: number = DEFAULT_EGRESS_TIMEOUT_MS,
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
 * 连续失败计数：成功清零；失败在 previous 基础上 +1 并沿用它或本次的原因。
 * 纯函数，方便 tick 层只持久化一个 `ProbeHealth`（进程重启也不会虚增次数）。
 */
export function advanceProbeHealth(
  previous: ProbeHealth | null,
  result: ProbeResult,
): ProbeHealth {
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

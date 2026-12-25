/**
 * Slice 2：常驻值守（ops watchdog）检测规则与探针。
 *
 * Covers:
 *  - 13 条规则各自的正例与关键阈值边界（stalled 14m59s/15m01s、失败 5 次/50%、
 *    retryOverdue 10m、P0 积压 9 vs 10、telegram 10m 等）；
 *  - 空快照零 finding，未配置 proxy/egress/qq 时不触发对应规则；
 *  - fingerprint 稳定性与分组（error_code / state / task id）；
 *  - autoFixable 矩阵（网络错误码 false、web_changed true、租约过期 true、
 *    scheduler_rebuilds>=3 true）；
 *  - reconcile.errorMessage 脱敏（绝对路径、token/secret 赋值）；
 *  - `collectWatchSnapshot` 只读集成（createTestApp 真库插入）与单查询失败隔离；
 *  - 探针 invalid/不可达/健康计数；测试不访问外网。
 *
 * Run: node --test --test-concurrency=1 server/test/100-watchdog-rules.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, run } from '../src/db/index.ts';
import {
  DEFAULT_WATCH_THRESHOLDS,
  EXPECTED_BY_KIND,
  FALLBACK_EXPECTED,
  CODE_FIX_CODES,
  collectWatchSnapshot,
  evaluateRules,
  isCodeFixableErrorCode,
  isEgressConfigured,
  isProxyConfigured,
  normalizeErrorCode,
  sanitizeWatchdogText,
} from '../src/services/watchdog/rules.ts';
import type {
  AlertStats,
  AdapterStats,
  AttemptStats,
  StorageLite,
  TaskLite,
  WatchSnapshot,
} from '../src/services/watchdog/rules.ts';
import {
  DEFAULT_EGRESS_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  advanceProbeHealth,
  probeHttp,
  probeTcp,
} from '../src/services/watchdog/probe.ts';
import type { ProbeHealth, ProbeResult } from '../src/services/watchdog/probe.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import type { StorageDiagnosis } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const GIB = 1024 ** 3;

/** 固定时钟：所有规则测试都以 T0 为「现在」。 */
const T0 = new Date('2026-12-05T00:00:00.000Z');

function iso(offsetMs: number): string {
  return new Date(T0.getTime() + offsetMs).toISOString();
}

function healthy(): ProbeHealth {
  return { ok: true, reason: null, consecutiveFailures: 0 };
}

function failing(times: number, reason: string | null = 'unreachable'): ProbeHealth {
  return { ok: false, reason, consecutiveFailures: times };
}

function task(id: number, overrides: Partial<TaskLite> = {}): TaskLite {
  return {
    id,
    state: 'downloading',
    updatedAt: iso(0),
    attempts: 0,
    networkRetries: 0,
    recoveryRetries: 0,
    hardFailures: 0,
    schedulerRebuilds: 0,
    errorCode: null,
    leaseExpired: true,
    ...overrides,
  };
}

function diagnosis(
  kind: 'downloads' | 'media',
  overrides: Partial<StorageDiagnosis> = {},
): StorageDiagnosis {
  return {
    // 真实绝对路径进 diagnosis，用于证明 finding 不带路径。
    path: `/srv/secret/${kind}/volume`,
    kind,
    ok: true,
    writable: true,
    readable: true,
    identityLabel: 'volume-a',
    identityMatches: true,
    freeBytes: 100 * GIB,
    reason: null,
    checkedAt: iso(0),
    ...overrides,
  };
}

interface SnapParts {
  now?: string;
  qqBotEnabled?: boolean;
  proxyConfigured?: boolean;
  egressConfigured?: boolean;
  tasks?: Partial<WatchSnapshot['tasks']>;
  attempts?: Partial<AttemptStats>;
  adapter?: Partial<AdapterStats>;
  reconcile?: WatchSnapshot['reconcile'];
  alerts?: Partial<AlertStats>;
  qqStuckFinalReplies?: number;
  storage?: Partial<StorageLite>;
  telegram?: WatchSnapshot['telegram'];
  telegramPaused?: boolean;
  probes?: Partial<WatchSnapshot['probes']>;
}

/**
 * 构造快照。子对象按字段合并；`reconcile` / `telegram` 需要整体传入
 * （测试里不传即 null）。
 */
function snap(parts: SnapParts = {}): WatchSnapshot {
  const base: WatchSnapshot = {
    now: T0.toISOString(),
    qqBotEnabled: false,
    proxyConfigured: false,
    egressConfigured: false,
    tasks: {
      stalled: [],
      retryOverdue: 0,
      waitingNetworkOld: 0,
      retryStorm: [],
      awaitingManual: [],
    },
    attempts: { windowTotal: 0, failedTotal: 0, failedByCode: {} },
    adapter: { events: [], pausedUntil: null },
    reconcile: null,
    alerts: { p0Pending: 0, p0OldestCreatedAt: null, p1Overdue: 0 },
    qqStuckFinalReplies: 0,
    storage: { downloads: null, media: null },
    telegram: null,
    probes: { proxy: healthy(), egress: healthy() },
  };
  return {
    ...base,
    ...(parts.now === undefined ? {} : { now: parts.now }),
    ...(parts.qqBotEnabled === undefined ? {} : { qqBotEnabled: parts.qqBotEnabled }),
    ...(parts.proxyConfigured === undefined ? {} : { proxyConfigured: parts.proxyConfigured }),
    ...(parts.egressConfigured === undefined ? {} : { egressConfigured: parts.egressConfigured }),
    ...(parts.qqStuckFinalReplies === undefined
      ? {}
      : { qqStuckFinalReplies: parts.qqStuckFinalReplies }),
    tasks: { ...base.tasks, ...(parts.tasks ?? {}) },
    attempts: { ...base.attempts, ...(parts.attempts ?? {}) },
    adapter: { ...base.adapter, ...(parts.adapter ?? {}) },
    alerts: { ...base.alerts, ...(parts.alerts ?? {}) },
    storage: { ...base.storage, ...(parts.storage ?? {}) },
    probes: { ...base.probes, ...(parts.probes ?? {}) },
    ...(parts.reconcile === undefined ? {} : { reconcile: parts.reconcile }),
    ...(parts.telegram === undefined ? {} : { telegram: parts.telegram }),
    ...(parts.telegramPaused === undefined ? {} : { telegramPaused: parts.telegramPaused }),
  };
}

/* ------------------------------------------------------------ 常量 */

test('100 阈值常量：默认值与计划 §4 一致，代码类错误码集合固定', () => {
  assert.deepEqual(DEFAULT_WATCH_THRESHOLDS, {
    stallMs: 15 * MIN,
    failureWindowMs: 30 * MIN,
    failureMin: 5,
    failureRatio: 0.5,
    retryStormNetwork: 20,
    retryStormAttempts: 10,
    retryStormRebuilds: 3,
    retryOverdueGraceMs: 10 * MIN,
    waitingNetworkMs: 30 * MIN,
    gaveUpWindowMs: 30 * MIN,
    gaveUpMin: 3,
    adapterWindowMs: 15 * MIN,
    telegramErrorMs: 10 * MIN,
    telegramDisconnectedMs: 5 * MIN,
    reconcileRunningMs: 2 * HOUR,
    reconcileFailedWindowMs: 24 * HOUR,
    alertBacklogMin: 10,
    alertOverdueMs: 30 * MIN,
    qqStuckMs: 30 * MIN,
    qqStuckMin: 3,
    storageLowBytes: 2 * GIB,
    probeFailureMin: 2,
  });

  assert.deepEqual([...CODE_FIX_CODES], [
    'web_changed',
    'staging_corrupted',
    'download_failed',
    'candidate_missing',
    'source_missing',
    'media_invalid',
    'media_too_small',
    'episode_missing',
    'archive_conflict',
    'publish_unsupported',
    'published_file_missing',
    'archive_target_missing',
    'archive_copy_mismatch',
    'stale_history',
    'invalid_cursor',
    'invalid_request',
    'unknown',
  ]);
  assert.equal(isCodeFixableErrorCode('web_changed'), true);
  assert.equal(isCodeFixableErrorCode('UNKNOWN'), true);
  // 新增代码/数据不变量类错误码（含大小写归一化）都可自动修复。
  for (const code of [
    'candidate_missing',
    'source_missing',
    'media_invalid',
    'media_too_small',
    'episode_missing',
    'archive_conflict',
    'publish_unsupported',
    'published_file_missing',
    'archive_target_missing',
    'archive_copy_mismatch',
    'stale_history',
    'invalid_cursor',
    'invalid_request',
  ]) {
    assert.equal(isCodeFixableErrorCode(code), true, `${code} should be fixable`);
  }
  assert.equal(isCodeFixableErrorCode('MEDIA_INVALID'), true);
  assert.equal(isCodeFixableErrorCode(' Archive_Conflict '), true);
  // 基础设施/环境类错误码仍只告警，不可自动修复。
  assert.equal(isCodeFixableErrorCode('network'), false);
  assert.equal(isCodeFixableErrorCode('unauthorized'), false);
  assert.equal(isCodeFixableErrorCode('storage'), false);
  assert.equal(isCodeFixableErrorCode('message_deleted'), false);
  assert.equal(isCodeFixableErrorCode('truncated'), false);
  assert.equal(isCodeFixableErrorCode('archive_copy_failed'), false);
  assert.equal(isCodeFixableErrorCode('staging_missing'), false);
  assert.equal(isCodeFixableErrorCode('browser_launch_failed'), false);
  assert.equal(isCodeFixableErrorCode('bot_chat_busy'), false);
  assert.equal(isCodeFixableErrorCode(null), false);
  assert.equal(isCodeFixableErrorCode(''), false);

  assert.equal(Object.keys(EXPECTED_BY_KIND).length, 14);
  for (const value of Object.values(EXPECTED_BY_KIND)) {
    assert.ok(value.length > 0);
  }
  assert.match(FALLBACK_EXPECTED, /不再出现/);
});

test('100 空快照：零 finding；未配置 proxy/egress/qq 时对应规则静默', () => {
  assert.deepEqual(evaluateRules(snap()), []);

  const configured = evaluateRules(
    snap({
      proxyConfigured: false,
      egressConfigured: false,
      qqBotEnabled: false,
      probes: { proxy: failing(9), egress: failing(9) },
      qqStuckFinalReplies: 9,
    }),
  );
  assert.deepEqual(configured, []);
});

test('100 evaluateRules 畸形快照：缺字段/null/错类型不抛，返回安全结果', () => {
  assert.deepEqual(evaluateRules({} as unknown as WatchSnapshot), []);
  assert.deepEqual(
    evaluateRules({ tasks: null, probes: null, adapter: null } as unknown as WatchSnapshot),
    [],
  );
  assert.deepEqual(
    evaluateRules({
      now: 'not-a-date',
      tasks: { stalled: null, retryStorm: 'nope' },
      probes: { proxy: null },
      adapter: { events: null, pausedUntil: Number.NaN },
      attempts: null,
      alerts: null,
      storage: null,
      telegram: null,
      reconcile: null,
    } as unknown as WatchSnapshot),
    [],
  );

  // 部分字段可用时只产出能证明的 finding，不因其它字段缺失而抛。
  const partial = evaluateRules({
    now: T0.toISOString(),
    proxyConfigured: true,
    tasks: {
      stalled: [
        null,
        { id: 'bad' },
        { id: 3, state: 'downloading', updatedAt: iso(-30 * MIN) },
      ],
    },
    probes: { proxy: { consecutiveFailures: 2 } },
  } as unknown as WatchSnapshot);
  assert.deepEqual(
    partial.map((finding) => finding.fingerprint),
    ['network.proxy_unreachable', 'download.stalled:downloading'],
  );
});

test('100 规则 1/2：探针连续失败 2 次触发 P0，1 次不触发且不可自动修复', () => {
  const once = evaluateRules(
    snap({
      proxyConfigured: true,
      egressConfigured: true,
      probes: { proxy: failing(1), egress: failing(1) },
    }),
  );
  assert.deepEqual(once, []);

  const findings = evaluateRules(
    snap({
      proxyConfigured: true,
      egressConfigured: true,
      probes: {
        proxy: failing(2, 'timeout'),
        egress: failing(3, 'unreachable'),
      },
    }),
  );
  assert.deepEqual(
    findings.map((finding) => finding.fingerprint),
    ['network.proxy_unreachable', 'network.egress_unreachable'],
  );
  const proxy = findings[0];
  assert.ok(proxy);
  assert.equal(proxy.severity, 'P0');
  assert.equal(proxy.kind, 'network.proxy_unreachable');
  assert.equal(proxy.dedupeGroup, 'network.proxy_unreachable');
  assert.equal(proxy.autoFixable, false);
  assert.equal(proxy.evidence.consecutiveFailures, 2);
  assert.equal(proxy.evidence.threshold, 2);
  assert.equal(proxy.evidence.reason, 'timeout');
  assert.equal(proxy.expected, EXPECTED_BY_KIND['network.proxy_unreachable']);
  assert.equal(findings[1]?.autoFixable, false);
  assert.equal(findings[1]?.evidence.consecutiveFailures, 3);
});

test('100 规则 3：只认带码事件与熔断暂停，web_changed 可自动修复，暂停态兜底', () => {
  const webChanged = evaluateRules(
    snap({ adapter: { events: [{ code: 'web_changed' }], pausedUntil: null } }),
  );
  assert.equal(webChanged.length, 1);
  assert.equal(webChanged[0]?.fingerprint, 'network.adapter_failures:web_changed');
  assert.equal(webChanged[0]?.kind, 'network.adapter_failures');
  assert.equal(webChanged[0]?.severity, 'P1');
  assert.equal(webChanged[0]?.autoFixable, true);
  assert.equal(webChanged[0]?.evidence.codeCount, 1);

  const attachment = evaluateRules(
    snap({
      adapter: {
        events: [{ code: 'attachment_unavailable' }, { code: 'attachment_unavailable' }],
        pausedUntil: Date.now() + 5 * MIN,
      },
    }),
  );
  assert.equal(attachment.length, 1);
  assert.equal(attachment[0]?.fingerprint, 'network.adapter_failures:attachment_unavailable');
  assert.equal(attachment[0]?.autoFixable, false);
  assert.equal(attachment[0]?.evidence.paused, true);
  assert.equal(attachment[0]?.evidence.codeCount, 2);

  const pausedOnly = evaluateRules(
    snap({ adapter: { events: [{ code: null }], pausedUntil: T0.getTime() + 4 * MIN } }),
  );
  assert.equal(pausedOnly.length, 1);
  assert.equal(pausedOnly[0]?.fingerprint, 'network.adapter_failures:paused');
  assert.equal(pausedOnly[0]?.autoFixable, false);
  assert.equal(pausedOnly[0]?.evidence.pauseMinutesLeft, 4);

  // 无码事件不是失败证据，不再回退成 :unknown。2026-12-05T16:10Z 的 P1 误报就是把
  // 3 条机器人会话 info 审计事件（set_peer / 输入框聚焦 / 发送成功）当成适配失败。
  assert.deepEqual(
    evaluateRules(
      snap({
        adapter: {
          events: [{ code: null }, { code: null }, { code: null }],
          pausedUntil: null,
        },
      }),
    ),
    [],
  );

  const multi = evaluateRules(
    snap({
      adapter: {
        events: [{ code: 'web_changed' }, { code: 'web_changed' }, { code: 'attachment_unavailable' }],
        pausedUntil: null,
      },
    }),
  );
  assert.deepEqual(
    multi.map((finding) => finding.fingerprint),
    ['network.adapter_failures:web_changed', 'network.adapter_failures:attachment_unavailable'],
  );
  assert.equal(multi[0]?.evidence.eventCount, 3);

  assert.deepEqual(evaluateRules(snap({ adapter: { events: [], pausedUntil: null } })), []);
});

test('100 规则 3：过期/0/NaN 的 pausedUntil 不算暂停，也不渲染 NaN', () => {
  for (const pausedUntil of [0, T0.getTime() - 5 * MIN, Number.NaN]) {
    assert.deepEqual(
      evaluateRules(snap({ adapter: { events: [], pausedUntil } })),
      [],
      String(pausedUntil),
    );
  }

  const active = evaluateRules(
    snap({ adapter: { events: [], pausedUntil: T0.getTime() + 2 * MIN } }),
  );
  assert.equal(active.length, 1);
  assert.equal(active[0]?.fingerprint, 'network.adapter_failures:paused');
  assert.equal(active[0]?.evidence.pauseMinutesLeft, 2);
  assert.ok(!JSON.stringify(active).includes('NaN'), JSON.stringify(active));
});

test('100 规则 4：telegram error 超 10 分钟才触发，9 分钟内静默', () => {
  const fresh = evaluateRules(
    snap({
      telegram: { state: 'error', lastError: 'boom', lastStateAt: iso(-9 * MIN) },
    }),
  );
  assert.deepEqual(fresh, []);

  const stale = evaluateRules(
    snap({
      telegram: { state: 'error', lastError: 'boom', lastStateAt: iso(-11 * MIN) },
    }),
  );
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.fingerprint, 'network.telegram_error');
  assert.equal(stale[0]?.severity, 'P1');
  assert.equal(stale[0]?.autoFixable, false);
  assert.equal(stale[0]?.evidence.ageMinutes, 11);

  assert.deepEqual(
    evaluateRules(
      snap({ telegram: { state: 'ready', lastError: null, lastStateAt: iso(-HOUR) } }),
    ),
    [],
  );
});

test('100 规则 4b：telegram disconnected 超 5 分钟触发，且与 error 分开 fingerprint', () => {
  // 5 分钟是 disconnected 独立的阈值（error 是 10 分钟）。
  const fresh = evaluateRules(
    snap({
      telegram: { state: 'disconnected', lastError: '上下文被关闭', lastStateAt: iso(-4 * MIN) },
    }),
  );
  assert.deepEqual(fresh, [], '4 分钟内静默');

  const stale = evaluateRules(
    snap({
      telegram: { state: 'disconnected', lastError: '上下文被关闭', lastStateAt: iso(-6 * MIN) },
    }),
  );
  assert.equal(stale.length, 1);
  const finding = stale[0];
  assert.ok(finding);
  assert.equal(finding.fingerprint, 'network.telegram_disconnected');
  assert.equal(finding.kind, 'network.telegram_disconnected');
  assert.equal(finding.severity, 'P1');
  assert.equal(finding.autoFixable, false);
  assert.equal(finding.evidence.state, 'disconnected');
  assert.equal(finding.evidence.lastStateAt, iso(-6 * MIN));
  assert.equal(finding.evidence.ageMinutes, 6);
  assert.equal(finding.evidence.thresholdMinutes, 5);
  assert.match(finding.detail, /disconnected/);

  // 与 error 规则分开：一条 disconnected 不会顺带产出 telegram_error。
  assert.deepEqual(
    stale.map((item) => item.fingerprint).filter((fp) => fp === 'network.telegram_error'),
    [],
  );
  // error 状态不产出 disconnected 单。
  assert.deepEqual(
    evaluateRules(
      snap({ telegram: { state: 'error', lastError: 'boom', lastStateAt: iso(-HOUR) } }),
    ).map((item) => item.fingerprint),
    ['network.telegram_error'],
  );
  // ready 静默。
  assert.deepEqual(
    evaluateRules(
      snap({ telegram: { state: 'ready', lastError: null, lastStateAt: iso(-HOUR) } }),
    ),
    [],
  );
});

test('100 规则 4b：管理员主动断开（paused）时 disconnected 不建单', () => {
  const staleDisconnected = {
    state: 'disconnected',
    lastError: '管理员已注销 Telegram 授权，请重新授权',
    lastStateAt: iso(-HOUR),
  };
  const paused = evaluateRules(snap({ telegram: staleDisconnected, telegramPaused: true }));
  assert.deepEqual(paused, [], '人工介入中的 disconnected 是预期状态');

  const unpaused = evaluateRules(snap({ telegram: staleDisconnected, telegramPaused: false }));
  assert.deepEqual(
    unpaused.map((item) => item.fingerprint),
    ['network.telegram_disconnected'],
    '没人接手（未 pause）时同一个状态必须建单',
  );
  // 缺省字段按「未 pause」处理：宁可报，不可漏。
  assert.deepEqual(
    evaluateRules(snap({ telegram: staleDisconnected })).map((item) => item.fingerprint),
    ['network.telegram_disconnected'],
  );
});

test('100 规则 5：停滞 14m59s 不触发、15m01s 触发，按 state 分组且租约决定 autoFixable', () => {
  const almost = evaluateRules(
    snap({ tasks: { stalled: [task(7, { updatedAt: iso(-(15 * MIN - 1000)) })] } }),
  );
  assert.deepEqual(almost, []);

  const stale = evaluateRules(
    snap({
      tasks: {
        stalled: [
          task(9, { state: 'downloading', updatedAt: iso(-(15 * MIN + 1000)) }),
          task(4, { state: 'downloading', updatedAt: iso(-40 * MIN), leaseExpired: true }),
          task(5, { state: 'verifying', updatedAt: iso(-20 * MIN), leaseExpired: false }),
        ],
      },
    }),
  );
  assert.deepEqual(
    stale.map((finding) => finding.fingerprint),
    ['download.stalled:downloading', 'download.stalled:verifying'],
  );
  const downloading = stale[0];
  assert.equal(downloading?.evidence.count, 2);
  assert.deepEqual(downloading?.evidence.sampleTaskIds, [4, 9]);
  assert.equal(downloading?.evidence.state, 'downloading');
  assert.equal(downloading?.evidence.thresholdMinutes, 15);
  assert.equal(downloading?.autoFixable, true);
  assert.equal(stale[1]?.autoFixable, false);
  assert.equal(stale[1]?.evidence.count, 1);
});

test('100 规则 5：样本 id 最多 10 个，且 id 升序', () => {
  const tasks = Array.from({ length: 14 }, (_, index) =>
    task(100 - index, { updatedAt: iso(-30 * MIN) }),
  );
  const findings = evaluateRules(snap({ tasks: { stalled: tasks } }));
  assert.equal(findings.length, 1);
  const ids = findings[0]?.evidence.sampleTaskIds;
  assert.ok(Array.isArray(ids));
  assert.equal(ids.length, 10);
  assert.deepEqual(ids, [...ids].sort((a, b) => Number(a) - Number(b)));
  assert.equal(findings[0]?.evidence.count, 14);
});

test('100 规则 6：失败 5 次且占比 50% 才触发；<3 次的码并入 unknown', () => {
  // 4 次失败不触发（failureMin=5）。
  assert.deepEqual(
    evaluateRules(
      snap({ attempts: { windowTotal: 8, failedTotal: 4, failedByCode: { web_changed: 4 } } }),
    ),
    [],
  );
  // 5 次失败但占比 5/11 < 50% 不触发。
  assert.deepEqual(
    evaluateRules(
      snap({ attempts: { windowTotal: 11, failedTotal: 5, failedByCode: { web_changed: 5 } } }),
    ),
    [],
  );

  const spike = evaluateRules(
    snap({ attempts: { windowTotal: 10, failedTotal: 5, failedByCode: { web_changed: 5 } } }),
  );
  assert.equal(spike.length, 1);
  assert.equal(spike[0]?.fingerprint, 'download.failure_spike:web_changed');
  assert.equal(spike[0]?.severity, 'P1');
  assert.equal(spike[0]?.autoFixable, true);
  assert.equal(spike[0]?.evidence.ratio, 0.5);
  assert.equal(spike[0]?.evidence.count, 5);
  assert.equal(spike[0]?.evidence.failedTotal, 5);
  assert.equal(spike[0]?.evidence.windowTotal, 10);

  // 所有码都 <3：出一份 :unknown，evidence 用 failedTotal。
  const unknown = evaluateRules(
    snap({
      attempts: {
        windowTotal: 10,
        failedTotal: 6,
        failedByCode: { web_changed: 2, network: 2, storage: 2 },
      },
    }),
  );
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]?.fingerprint, 'download.failure_spike:unknown');
  assert.equal(unknown[0]?.evidence.count, 6);
  // 兜底 :unknown 表示没有任何真实错误码到 3 次：根因未知，不允许自动修复。
  assert.equal(unknown[0]?.autoFixable, false);

  // 有一个码 >=3 时只对达标码出 finding，基础设施码不可自动修复。
  const mixed = evaluateRules(
    snap({
      attempts: {
        windowTotal: 10,
        failedTotal: 7,
        failedByCode: { web_changed: 3, network: 4 },
      },
    }),
  );
  assert.deepEqual(
    mixed.map((finding) => finding.fingerprint),
    ['download.failure_spike:network', 'download.failure_spike:web_changed'],
  );
  assert.equal(mixed[0]?.autoFixable, false);
  assert.equal(mixed[1]?.autoFixable, true);

  // 新增代码/数据不变量类：media_invalid 可自动修复；基础设施类 archive_copy_failed 仍不可。
  const extended = evaluateRules(
    snap({
      attempts: {
        windowTotal: 10,
        failedTotal: 7,
        failedByCode: { media_invalid: 4, archive_copy_failed: 3 },
      },
    }),
  );
  assert.deepEqual(
    extended.map((finding) => finding.fingerprint),
    ['download.failure_spike:media_invalid', 'download.failure_spike:archive_copy_failed'],
  );
  assert.equal(extended[0]?.autoFixable, true);
  assert.equal(extended[1]?.autoFixable, false);
});

test('100 规则 7：重试风暴每任务独立，最多 5 条，重建次数达标可自动修复', () => {
  const storms = Array.from({ length: 7 }, (_, index) =>
    task(index + 1, { networkRetries: 20, state: 'retry_scheduled' }),
  );
  const findings = evaluateRules(snap({ tasks: { retryStorm: storms } }));
  assert.equal(findings.length, 5);
  assert.deepEqual(
    findings.map((finding) => finding.fingerprint),
    [
      'download.retry_storm:task:1',
      'download.retry_storm:task:2',
      'download.retry_storm:task:3',
      'download.retry_storm:task:4',
      'download.retry_storm:task:5',
    ],
  );
  assert.equal(findings[0]?.autoFixable, false);
  assert.equal(findings[0]?.evidence.networkRetries, 20);
  // network_retries 是生命周期累计值，文案不得写成「窗口内网络重试 N 次」。
  assert.match(findings[0]?.detail ?? '', /累计网络重试 20 次/);
  assert.match(findings[0]?.detail ?? '', /最近 30 分钟内有更新/);
  assert.ok(!(findings[0]?.detail ?? '').includes('30 分钟内网络重试'));

  const rebuild = evaluateRules(
    snap({
      tasks: {
        retryStorm: [
          task(11, { attempts: 10, errorCode: 'network', schedulerRebuilds: 3 }),
          task(12, { attempts: 10, errorCode: 'network', schedulerRebuilds: 2 }),
          task(13, { networkRetries: 25, errorCode: 'web_changed' }),
          task(14, { updatedAt: iso(-45 * MIN), attempts: 10 }),
        ],
      },
    }),
  );
  assert.deepEqual(
    rebuild.map((finding) => finding.fingerprint),
    ['download.retry_storm:task:11', 'download.retry_storm:task:12', 'download.retry_storm:task:13'],
  );
  assert.equal(rebuild[0]?.autoFixable, true);
  assert.equal(rebuild[1]?.autoFixable, false);
  assert.equal(rebuild[2]?.autoFixable, true);
  assert.equal(rebuild[2]?.evidence.errorCode, 'web_changed');

  // 新增代码/数据不变量类：archive_conflict 可自动修复；基础设施类 storage 仍不可。
  const codeMatrix = evaluateRules(
    snap({
      tasks: {
        retryStorm: [
          task(21, { networkRetries: 25, errorCode: 'archive_conflict' }),
          task(22, { networkRetries: 25, errorCode: 'storage' }),
        ],
      },
    }),
  );
  assert.deepEqual(
    codeMatrix.map((finding) => finding.fingerprint),
    ['download.retry_storm:task:21', 'download.retry_storm:task:22'],
  );
  assert.equal(codeMatrix[0]?.autoFixable, true);
  assert.equal(codeMatrix[1]?.autoFixable, false);
});

test('100 规则 7：重建达上限后的退避/终态任务不算重试风暴，真实风暴仍命中', () => {
  // 任务 #287：第 3 次调度重建后等待 6h 退避（attempts=9、rebuilds=3、error_code=null），
  // 重试次数在退避窗口内已停止增长，不应判为 P1 重试风暴。
  const incident = task(287, {
    state: 'retry_scheduled',
    attempts: 9,
    schedulerRebuilds: 3,
    errorCode: null,
  });
  const stopped = [
    task(1, { state: 'awaiting_manual', schedulerRebuilds: 3 }),
    task(2, { state: 'completed', networkRetries: 25 }),
    task(3, { state: 'cancelled', attempts: 12 }),
    task(4, { state: 'needs_review', errorCode: 'archive_conflict', networkRetries: 25 }),
  ];
  const quiet = evaluateRules(snap({ tasks: { retryStorm: [incident, ...stopped] } }));
  assert.deepEqual(quiet, []);

  // 阈值不变：活跃执行中的重建超限、累计网络重试/尝试超限、以及失败循环仍命中。
  const active = evaluateRules(
    snap({
      tasks: {
        retryStorm: [
          task(10, { state: 'downloading', attempts: 3, schedulerRebuilds: 3 }),
          task(11, { state: 'retry_scheduled', networkRetries: 20 }),
          task(12, { state: 'failed', attempts: 10 }),
          task(13, { state: 'needs_review', errorCode: 'media_invalid', attempts: 10 }),
        ],
      },
    }),
  );
  assert.deepEqual(
    active.map((finding) => finding.fingerprint),
    [
      'download.retry_storm:task:10',
      'download.retry_storm:task:11',
      'download.retry_storm:task:12',
      'download.retry_storm:task:13',
    ],
  );
  assert.equal(active[0]?.autoFixable, true, 'active task at rebuild threshold stays autoFixable');
  assert.equal(active[0]?.evidence.schedulerRebuilds, 3);
});

test('100 错误码归一化：大小写/非法字符合并，空值为 unknown 且三处 fingerprint 一致', () => {
  assert.equal(normalizeErrorCode('WEB_CHANGED'), 'web_changed');
  assert.equal(normalizeErrorCode(' web changed '), 'web_changed');
  assert.equal(normalizeErrorCode('Web-Changed'), 'web-changed');
  assert.equal(normalizeErrorCode('web_changed'), 'web_changed');
  assert.equal(normalizeErrorCode('a'.repeat(80)).length, 40);
  assert.equal(normalizeErrorCode(null), 'unknown');
  assert.equal(normalizeErrorCode(undefined), 'unknown');
  assert.equal(normalizeErrorCode('   '), 'unknown');
  assert.equal(normalizeErrorCode('???'), 'unknown');

  // adapter：大小写变体合并成同一个 fingerprint。
  const adapter = evaluateRules(
    snap({
      adapter: { events: [{ code: 'WEB_CHANGED' }, { code: 'web_changed' }], pausedUntil: null },
    }),
  );
  assert.equal(adapter.length, 1);
  assert.equal(adapter[0]?.fingerprint, 'network.adapter_failures:web_changed');
  assert.equal(adapter[0]?.evidence.codeCount, 2);
  assert.equal(adapter[0]?.evidence.code, 'web_changed');
  assert.equal(adapter[0]?.autoFixable, true);

  // failure_spike：同名不同大小写合并后再判断 3 次下限。
  const spike = evaluateRules(
    snap({
      attempts: {
        windowTotal: 10,
        failedTotal: 5,
        failedByCode: { WEB_CHANGED: 2, web_changed: 3 },
      },
    }),
  );
  assert.equal(spike.length, 1);
  assert.equal(spike[0]?.fingerprint, 'download.failure_spike:web_changed');
  assert.equal(spike[0]?.evidence.code, 'web_changed');
  assert.equal(spike[0]?.autoFixable, true);

  // retry_storm：evidence.errorCode 也用归一化值。
  const storm = evaluateRules(
    snap({
      tasks: { retryStorm: [task(1, { networkRetries: 25, errorCode: 'WEB_CHANGED' })] },
    }),
  );
  assert.equal(storm.length, 1);
  assert.equal(storm[0]?.evidence.errorCode, 'web_changed');
  assert.equal(storm[0]?.autoFixable, true);
});

test('100 规则 8/9：retry 逾期 1 条即 P0；waiting_network 3 条才并入；转人工 3 条触发', () => {
  const overdue = evaluateRules(snap({ tasks: { retryOverdue: 1 } }));
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0]?.fingerprint, 'queue.retry_overdue');
  assert.equal(overdue[0]?.severity, 'P0');
  assert.equal(overdue[0]?.autoFixable, true);
  assert.match(overdue[0]?.detail ?? '', /1 个任务重试逾期/);

  assert.deepEqual(evaluateRules(snap({ tasks: { waitingNetworkOld: 2 } })), []);

  const both = evaluateRules(
    snap({ tasks: { retryOverdue: 2, waitingNetworkOld: 3 } }),
  );
  assert.equal(both.length, 1);
  assert.match(both[0]?.detail ?? '', /2 个任务重试逾期/);
  assert.match(both[0]?.detail ?? '', /3 个任务等待网络/);

  const gaveUp = evaluateRules(
    snap({
      tasks: {
        awaitingManual: [
          task(31, { state: 'awaiting_manual' }),
          task(29, { state: 'awaiting_manual' }),
          task(30, { state: 'awaiting_manual' }),
        ],
      },
    }),
  );
  assert.equal(gaveUp.length, 1);
  assert.equal(gaveUp[0]?.fingerprint, 'task.automation_gave_up');
  assert.equal(gaveUp[0]?.autoFixable, true);
  assert.deepEqual(gaveUp[0]?.evidence.sampleTaskIds, [29, 30, 31]);
  assert.equal(gaveUp[0]?.evidence.count, 3);
  assert.equal(gaveUp[0]?.evidence.windowMinutes, 30);

  assert.deepEqual(
    evaluateRules(snap({ tasks: { awaitingManual: [task(1), task(2)] } })),
    [],
  );
});

test('100 规则 10：reconcile failed 24h 内触发，超窗静默；running 超 2h 触发', () => {
  const failed = evaluateRules(
    snap({
      reconcile: {
        status: 'failed',
        startedAt: iso(-70 * MIN),
        finishedAt: iso(-65 * MIN),
        errors: 3,
        errorMessage: null,
      },
    }),
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.fingerprint, 'business.reconcile_failed');
  assert.equal(failed[0]?.severity, 'P0');
  assert.equal(failed[0]?.autoFixable, true);
  assert.equal(failed[0]?.evidence.status, 'failed');
  assert.equal(failed[0]?.evidence.errors, 3);

  // 基础设施/授权类失败（离线、未授权、会话关闭）不产 finding：
  // 实时离线由 network.telegram_error 负责，且这些历史失败在 adapter 恢复后
  // 不应再被自动升级成代码修复任务。
  for (const errorMessage of ['Telegram 尚未授权（error），对账跳过', 'adapter_offline']) {
    const infra = evaluateRules(
      snap({
        reconcile: {
          status: 'failed',
          startedAt: iso(-70 * MIN),
          finishedAt: iso(-65 * MIN),
          errors: 0,
          errorMessage,
        },
        telegram: null,
      }),
    );
    assert.equal(
      infra.some((finding) => finding.fingerprint === 'business.reconcile_failed'),
      false,
      `${errorMessage} 必须只由 network.telegram_error 处理`,
    );
  }

  // 真正的代码/DB 错误仍然产 P0 且可自动修复。
  const dbError = evaluateRules(
    snap({
      reconcile: {
        status: 'failed',
        startedAt: iso(-70 * MIN),
        finishedAt: iso(-65 * MIN),
        errors: 1,
        errorMessage: 'database is locked',
      },
      telegram: null,
    }),
  );
  const dbFinding = dbError.find((finding) => finding.fingerprint === 'business.reconcile_failed');
  assert.ok(dbFinding, 'database is locked 仍是代码类失败');
  assert.equal(dbFinding.severity, 'P0');
  assert.equal(dbFinding.autoFixable, true);

  const tooOld = evaluateRules(
    snap({
      reconcile: {
        status: 'failed',
        startedAt: iso(-26 * HOUR),
        finishedAt: iso(-25 * HOUR),
        errors: 1,
        errorMessage: null,
      },
    }),
  );
  assert.deepEqual(tooOld, []);

  const runningFresh = evaluateRules(
    snap({
      reconcile: {
        status: 'running',
        startedAt: iso(-1 * HOUR),
        finishedAt: null,
        errors: 0,
        errorMessage: null,
      },
    }),
  );
  assert.deepEqual(runningFresh, []);

  const runningStuck = evaluateRules(
    snap({
      reconcile: {
        status: 'running',
        startedAt: iso(-3 * HOUR),
        finishedAt: null,
        errors: 0,
        errorMessage: null,
      },
    }),
  );
  assert.equal(runningStuck.length, 1);
  assert.match(runningStuck[0]?.detail ?? '', /3 小时|180 分钟/);
  assert.equal(runningStuck[0]?.evidence.thresholdMinutes, 120);

  assert.deepEqual(
    evaluateRules(
      snap({
        reconcile: {
          status: 'completed',
          startedAt: iso(-1 * HOUR),
          finishedAt: iso(-30 * MIN),
          errors: 0,
          errorMessage: null,
        },
      }),
    ),
    [],
  );
});

test('100 规则 11：P0 积压 9 不触发 / 10 触发；最久超 30 分钟或 P1 逾期 3 条也触发', () => {
  assert.deepEqual(evaluateRules(snap({ alerts: { p0Pending: 9 } })), []);

  const ten = evaluateRules(snap({ alerts: { p0Pending: 10 } }));
  assert.equal(ten.length, 1);
  assert.equal(ten[0]?.fingerprint, 'business.alert_backlog');
  assert.equal(ten[0]?.severity, 'P0');
  assert.equal(ten[0]?.autoFixable, true);
  assert.equal(ten[0]?.evidence.p0Pending, 10);

  const old = evaluateRules(
    snap({
      alerts: { p0Pending: 1, p0OldestCreatedAt: iso(-31 * MIN), p1Overdue: 0 },
    }),
  );
  assert.equal(old.length, 1);
  assert.equal(old[0]?.evidence.p0OldestMinutes, 31);

  const fresh = evaluateRules(
    snap({
      alerts: { p0Pending: 1, p0OldestCreatedAt: iso(-29 * MIN), p1Overdue: 0 },
    }),
  );
  assert.deepEqual(fresh, []);

  const p1 = evaluateRules(snap({ alerts: { p0Pending: 0, p1Overdue: 3 } }));
  assert.equal(p1.length, 1);
  assert.equal(p1[0]?.evidence.p1Overdue, 3);

  assert.deepEqual(evaluateRules(snap({ alerts: { p1Overdue: 2 } })), []);
});

test('100 规则 12：QQ 终态回复卡住仅在 qqBotEnabled 且 ≥3 条时触发', () => {
  assert.deepEqual(
    evaluateRules(snap({ qqBotEnabled: false, qqStuckFinalReplies: 5 })),
    [],
  );
  assert.deepEqual(
    evaluateRules(snap({ qqBotEnabled: true, qqStuckFinalReplies: 2 })),
    [],
  );

  const findings = evaluateRules(snap({ qqBotEnabled: true, qqStuckFinalReplies: 3 }));
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.fingerprint, 'business.qq_final_reply_stuck');
  assert.equal(findings[0]?.severity, 'P1');
  assert.equal(findings[0]?.autoFixable, true);
  assert.equal(findings[0]?.evidence.count, 3);
  assert.equal(findings[0]?.evidence.overdueMinutes, 30);
});

test('100 规则 13：存储不可用/低于 2GiB 触发，healthy 静默，且不泄露路径', () => {
  assert.deepEqual(
    evaluateRules(
      snap({
        storage: {
          downloads: diagnosis('downloads'),
          media: diagnosis('media'),
        },
      }),
    ),
    [],
  );

  const findings = evaluateRules(
    snap({
      storage: {
        downloads: diagnosis('downloads', { ok: false, writable: false, readable: false }),
        media: diagnosis('media', { freeBytes: 1.5 * GIB }),
      },
    }),
  );
  assert.deepEqual(
    findings.map((finding) => finding.fingerprint),
    ['storage.unhealthy:downloads:unhealthy', 'storage.unhealthy:media:low'],
  );
  assert.equal(findings[0]?.severity, 'P0');
  assert.equal(findings[0]?.autoFixable, false);
  assert.equal(findings[0]?.evidence.freeBytes, 100 * GIB);
  assert.equal(findings[1]?.evidence.freeBytes, 1.5 * GIB);
  assert.equal(findings[1]?.evidence.thresholdBytes, 2 * GIB);
  const json = JSON.stringify(findings);
  assert.ok(!json.includes('/srv'), json);
  assert.ok(!json.includes('volume-a'), json);

  // freeBytes 未知但 ok=true：不误报「空间不足」。
  assert.deepEqual(
    evaluateRules(
      snap({
        storage: {
          downloads: diagnosis('downloads', { freeBytes: null }),
          media: diagnosis('media', { freeBytes: null }),
        },
      }),
    ),
    [],
  );
});

test('100 fingerprint 稳定：同输入两次一致，不同 code/state/task id 各自分开', () => {
  const build = (): WatchSnapshot =>
    snap({
      proxyConfigured: true,
      tasks: {
        stalled: [
          task(1, { state: 'downloading', updatedAt: iso(-20 * MIN) }),
          task(2, { state: 'verifying', updatedAt: iso(-20 * MIN) }),
        ],
        retryStorm: [
          task(3, { networkRetries: 21 }),
          task(4, { networkRetries: 22 }),
        ],
        awaitingManual: [task(5), task(6), task(7)],
      },
      attempts: {
        windowTotal: 10,
        failedTotal: 8,
        failedByCode: { web_changed: 4, network: 4 },
      },
      adapter: {
        events: [{ code: 'web_changed' }, { code: 'attachment_unavailable' }],
        pausedUntil: null,
      },
      alerts: { p0Pending: 10 },
      storage: { downloads: diagnosis('downloads', { ok: false }) },
    });

  const first = evaluateRules(build());
  const second = evaluateRules(build());
  assert.deepEqual(
    first.map((finding) => finding.fingerprint),
    second.map((finding) => finding.fingerprint),
  );
  assert.deepEqual(first, second);
  assert.equal(new Set(first.map((finding) => finding.fingerprint)).size, first.length);

  const fingerprints = first.map((finding) => finding.fingerprint);
  for (const expected of [
    'download.stalled:downloading',
    'download.stalled:verifying',
    'download.retry_storm:task:3',
    'download.retry_storm:task:4',
    'download.failure_spike:web_changed',
    'download.failure_spike:network',
    'network.adapter_failures:web_changed',
    'network.adapter_failures:attachment_unavailable',
  ]) {
    assert.ok(fingerprints.includes(expected), expected);
  }
});

test('100 autoFixable 矩阵：网络码 false、web_changed true、租约/重建决定 stalled/storm', () => {
  const networkStorm = evaluateRules(
    snap({
      tasks: {
        retryStorm: [task(1, { networkRetries: 30, errorCode: 'network', schedulerRebuilds: 0 })],
      },
    }),
  );
  assert.equal(networkStorm[0]?.autoFixable, false);

  const codeStorm = evaluateRules(
    snap({ tasks: { retryStorm: [task(2, { networkRetries: 30, errorCode: 'web_changed' })] } }),
  );
  assert.equal(codeStorm[0]?.autoFixable, true);

  const rebuildStorm = evaluateRules(
    snap({
      tasks: {
        retryStorm: [task(3, { attempts: 10, errorCode: 'network', schedulerRebuilds: 3 })],
      },
    }),
  );
  assert.equal(rebuildStorm[0]?.autoFixable, true);

  const expiredLease = evaluateRules(
    snap({ tasks: { stalled: [task(4, { updatedAt: iso(-30 * MIN), leaseExpired: true })] } }),
  );
  assert.equal(expiredLease[0]?.autoFixable, true);

  const liveLease = evaluateRules(
    snap({ tasks: { stalled: [task(5, { updatedAt: iso(-30 * MIN), leaseExpired: false })] } }),
  );
  assert.equal(liveLease[0]?.autoFixable, false);

  const mixedLease = evaluateRules(
    snap({
      tasks: {
        stalled: [
          task(6, { updatedAt: iso(-30 * MIN), leaseExpired: true }),
          task(7, { updatedAt: iso(-30 * MIN), leaseExpired: false }),
        ],
      },
    }),
  );
  assert.equal(mixedLease[0]?.autoFixable, false);
});

test('100 脱敏：reconcile errorMessage 里的绝对路径与凭据不进 title/detail/evidence', () => {
  const secretMessage =
    '打开 /srv/secret/x 失败 token=abc secret=def password=ghi; 重试 /var/lib/telegram-profile/y; 缓存 /data; 账号 C:\\Users\\bob\\profile; Authorization: Bearer zzz-bearer-token';
  const findings = evaluateRules(
    snap({
      reconcile: {
        status: 'failed',
        startedAt: iso(-30 * MIN),
        finishedAt: iso(-20 * MIN),
        errors: 1,
        errorMessage: secretMessage,
      },
    }),
  );
  assert.equal(findings.length, 1);
  const serialized = JSON.stringify(findings);
  for (const forbidden of [
    '/srv',
    '/var/lib',
    '/data',
    'C:\\Users',
    'token=',
    'secret=',
    'password=',
    'Bearer',
    'zzz-bearer-token',
  ]) {
    assert.ok(!serialized.includes(forbidden), `${forbidden} leaked: ${serialized}`);
  }
  assert.match(findings[0]?.detail ?? '', /<path>/);
  assert.match(findings[0]?.detail ?? '', /<redacted>/);

  const long = sanitizeWatchdogText(`x ${'a'.repeat(400)}`, 200);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('…'));
  assert.equal(sanitizeWatchdogText(null), '');
});

test('100 配置判定：代理需开关+主机+合法端口，探测地址非空即开启', () => {
  assert.equal(
    isProxyConfigured({ networkProxyEnabled: true, networkProxyHost: '10.0.0.2', networkProxyPort: 7890 }),
    true,
  );
  assert.equal(
    isProxyConfigured({ networkProxyEnabled: false, networkProxyHost: '10.0.0.2', networkProxyPort: 7890 }),
    false,
  );
  assert.equal(
    isProxyConfigured({ networkProxyEnabled: true, networkProxyHost: '  ', networkProxyPort: 7890 }),
    false,
  );
  assert.equal(
    isProxyConfigured({ networkProxyEnabled: true, networkProxyHost: '10.0.0.2', networkProxyPort: null }),
    false,
  );
  assert.equal(
    isProxyConfigured({ networkProxyEnabled: true, networkProxyHost: '10.0.0.2', networkProxyPort: 70000 }),
    false,
  );
  assert.equal(isEgressConfigured({ opsWatchdogProbeUrl: 'https://example.com/health' }), true);
  assert.equal(isEgressConfigured({ opsWatchdogProbeUrl: '   ' }), false);
});

/* --------------------------------------------------------- 探针 */

test('100 probe：非法目标、不可达端口都不抛异常且 ok=false', async () => {
  assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 2000);
  assert.equal(DEFAULT_EGRESS_TIMEOUT_MS, 10_000);

  assert.deepEqual(await probeTcp('', 0), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeTcp('   ', 80), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeTcp('127.0.0.1', 0), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeTcp('127.0.0.1', 70000), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });

  const tcp = await probeTcp('127.0.0.1', 1, 100);
  assert.equal(tcp.ok, false);
  assert.ok(tcp.reason === 'unreachable' || tcp.reason === 'timeout');
  assert.ok(tcp.durationMs >= 0);

  assert.deepEqual(await probeHttp('ftp://127.0.0.1/x'), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeHttp('not a url'), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeHttp(''), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });

  const http = await probeHttp('http://127.0.0.1:1/health', 100);
  assert.equal(http.ok, false);
  assert.ok(http.reason === 'unreachable' || http.reason === 'timeout');

  // 带凭据的 URL 是配置错误，不能当成「出网不可达」。
  assert.deepEqual(await probeHttp('http://u:p@127.0.0.1:1/'), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
  assert.deepEqual(await probeHttp('https://user@example.com/health'), {
    ok: false,
    reason: 'invalid_target',
    durationMs: 0,
  });
});

test('100 probe：超时参数被夹在 50–30000ms，连续失败计数与成功清零', async () => {
  const clamped = await probeTcp('127.0.0.1', 1, 1);
  assert.equal(clamped.ok, false);

  const oversize = await probeHttp('http://127.0.0.1:1/', 10_000_000);
  assert.equal(oversize.ok, false);

  const fail = (reason: string | null): ProbeResult => ({ ok: false, reason, durationMs: 1 });
  const ok: ProbeResult = { ok: true, reason: null, durationMs: 1 };

  let health = advanceProbeHealth(null, fail('unreachable'));
  assert.deepEqual(health, { ok: false, reason: 'unreachable', consecutiveFailures: 1 });

  health = advanceProbeHealth(health, fail('timeout'));
  assert.deepEqual(health, { ok: false, reason: 'timeout', consecutiveFailures: 2 });

  health = advanceProbeHealth(health, fail(null));
  assert.deepEqual(health, { ok: false, reason: 'timeout', consecutiveFailures: 3 });

  health = advanceProbeHealth(health, ok);
  assert.deepEqual(health, { ok: true, reason: null, consecutiveFailures: 0 });

  assert.deepEqual(advanceProbeHealth(null, ok), {
    ok: true,
    reason: null,
    consecutiveFailures: 0,
  });
});

/* ----------------------------------------------------- 采集集成 */

interface InsertTaskInput {
  key: string;
  state: string;
  updatedAt: string;
  createdAt?: string;
  nextRetryAt?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  errorCode?: string | null;
  attempts?: number;
  networkRetries?: number;
  schedulerRebuilds?: number;
}

function insertTaskRow(input: InsertTaskInput): number {
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, target_path, state, created_at, updated_at,
        next_retry_at, lease_owner, lease_expires_at, error_code,
        attempts, network_retries, scheduler_rebuilds)
     VALUES (?, 'download', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.key,
    `media/watchdog/${input.key}.mp4`,
    input.state,
    input.createdAt ?? input.updatedAt,
    input.updatedAt,
    input.nextRetryAt ?? null,
    input.leaseOwner ?? null,
    input.leaseExpiresAt ?? null,
    input.errorCode ?? null,
    input.attempts ?? 0,
    input.networkRetries ?? 0,
    input.schedulerRebuilds ?? 0,
  );
  return Number(result.lastInsertRowid);
}

function insertAttempt(
  taskId: number,
  attemptNo: number,
  state: string,
  errorCode: string | null,
  startedAt: string,
): void {
  run(
    `INSERT INTO task_attempts (task_id, attempt_no, state, error_code, started_at)
     VALUES (?, ?, ?, ?, ?)`,
    taskId,
    attemptNo,
    state,
    errorCode,
    startedAt,
  );
}

function insertQqCommand(key: string, updatedAt: string): void {
  run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, raw_text, state,
        final_reply_state, final_reply_next_at, created_at, updated_at)
     VALUES ('official', 'group-watchdog', ?, '想看某某剧', 'replied',
             'pending', ?, ?, ?)`,
    key,
    updatedAt,
    updatedAt,
    updatedAt,
  );
}

test('100 collectWatchSnapshot：thresholds 覆盖生效（stallMs 30 分钟/1 分钟）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = new Date();
    const at = (deltaMs: number): string => new Date(now.getTime() + deltaMs).toISOString();
    const oldId = insertTaskRow({
      key: 'threshold-old',
      state: 'downloading',
      updatedAt: at(-20 * MIN),
    });
    const freshId = insertTaskRow({
      key: 'threshold-fresh',
      state: 'verifying',
      updatedAt: at(-2 * MIN),
    });
    const base = {
      now,
      settings: getSettings(),
      proxy: healthy(),
      egress: healthy(),
      storage: { downloads: null, media: null },
      adapterPausedUntil: null,
    };

    // 默认 15 分钟：只有 20 分钟前的任务算停滞。
    const defaults = await collectWatchSnapshot(base);
    assert.deepEqual(
      defaults.snapshot.tasks.stalled.map((item) => item.id),
      [oldId],
    );

    // 放宽到 30 分钟：20 分钟前的任务不再算停滞。
    const wide = await collectWatchSnapshot({ ...base, thresholds: { stallMs: 30 * MIN } });
    assert.deepEqual(wide.snapshot.tasks.stalled, []);
    assert.deepEqual(wide.errors, []);

    // 收紧到 1 分钟：两个任务都算停滞（默认阈值下 2 分钟前的任务不会进）。
    const narrow = await collectWatchSnapshot({ ...base, thresholds: { stallMs: 60_000 } });
    assert.deepEqual(
      narrow.snapshot.tasks.stalled.map((item) => item.id),
      [oldId, freshId],
    );
    assert.deepEqual(narrow.errors, []);
  } finally {
    await t.close();
  }
});

test('100 collectWatchSnapshot：时间窗口边界 14m59s/15m01s、9m/11m、29m/31m', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = new Date();
    const at = (deltaMs: number): string => new Date(now.getTime() + deltaMs).toISOString();

    // 停滞：14m59s 不算、15m01s 算。
    insertTaskRow({
      key: 'boundary-stall-fresh',
      state: 'downloading',
      updatedAt: at(-(15 * MIN - 1000)),
    });
    const stalledId = insertTaskRow({
      key: 'boundary-stall-old',
      state: 'verifying',
      updatedAt: at(-(15 * MIN + 1000)),
    });

    // 重试逾期：9 分钟不算、11 分钟算（阈值 10 分钟）。
    insertTaskRow({
      key: 'boundary-retry-fresh',
      state: 'retry_scheduled',
      updatedAt: at(-1 * MIN),
      nextRetryAt: at(-9 * MIN),
    });
    insertTaskRow({
      key: 'boundary-retry-old',
      state: 'retry_scheduled',
      updatedAt: at(-1 * MIN),
      nextRetryAt: at(-11 * MIN),
    });

    // 等待网络：29 分钟不算、31 分钟算（阈值 30 分钟）。
    insertTaskRow({
      key: 'boundary-wait-fresh',
      state: 'waiting_network',
      updatedAt: at(-29 * MIN),
    });
    insertTaskRow({
      key: 'boundary-wait-old',
      state: 'waiting_network',
      updatedAt: at(-31 * MIN),
    });

    // 尝试窗口 30 分钟：29 分钟前的计入，31 分钟前的不计。
    insertAttempt(stalledId, 1, 'failed', 'web_changed', at(-29 * MIN));
    insertAttempt(stalledId, 2, 'failed', 'web_changed', at(-31 * MIN));

    // 适配器事件窗口 15 分钟：14 分钟前的计入，16 分钟前的不计。
    for (const [offset, code] of [
      [-14 * MIN, 'web_changed'],
      [-16 * MIN, 'attachment_unavailable'],
    ] as const) {
      run(
        `INSERT INTO events (created_at, severity, category, message, data_json)
         VALUES (?, 'warning', 'adapter', '网页适配事件', ?)`,
        at(offset),
        JSON.stringify({ code }),
      );
    }

    // QQ 终态回复：29 分钟前不算、31 分钟前算（阈值 30 分钟）。
    insertQqCommand('boundary-qq-fresh', at(-29 * MIN));
    insertQqCommand('boundary-qq-old', at(-31 * MIN));

    const { snapshot, errors } = await collectWatchSnapshot({
      now,
      settings: getSettings(),
      proxy: healthy(),
      egress: healthy(),
      storage: { downloads: null, media: null },
      adapterPausedUntil: null,
    });

    assert.deepEqual(errors, []);
    assert.equal(snapshot.tasks.stalled.length, 1);
    assert.equal(snapshot.tasks.stalled[0]?.id, stalledId);
    assert.equal(snapshot.tasks.stalled[0]?.state, 'verifying');
    assert.equal(snapshot.tasks.retryOverdue, 1);
    assert.equal(snapshot.tasks.waitingNetworkOld, 1);
    assert.equal(snapshot.attempts.windowTotal, 1);
    assert.equal(snapshot.attempts.failedTotal, 1);
    assert.deepEqual(snapshot.attempts.failedByCode, { web_changed: 1 });
    assert.deepEqual(snapshot.adapter.events, [{ code: 'web_changed' }]);
    assert.equal(snapshot.qqStuckFinalReplies, 1);

    const fingerprints = evaluateRules(snapshot).map((finding) => finding.fingerprint);
    assert.deepEqual(fingerprints, [
      'network.adapter_failures:web_changed',
      'download.stalled:verifying',
      'queue.retry_overdue',
    ]);
  } finally {
    await t.close();
  }
});

test('100 collectWatchSnapshot：达到重建上限并等待退避的任务不进入 retryStorm', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = new Date();
    const at = (deltaMs: number): string => new Date(now.getTime() + deltaMs).toISOString();
    const waitingId = insertTaskRow({
      key: 'retry-storm-cap-wait',
      state: 'retry_scheduled',
      updatedAt: at(-1 * MIN),
      nextRetryAt: at(6 * HOUR),
      attempts: 9,
      schedulerRebuilds: 3,
      errorCode: null,
    });
    const manualId = insertTaskRow({
      key: 'retry-storm-manual',
      state: 'awaiting_manual',
      updatedAt: at(-1 * MIN),
      attempts: 9,
      schedulerRebuilds: 3,
      errorCode: null,
    });
    const activeId = insertTaskRow({
      key: 'retry-storm-active',
      state: 'downloading',
      updatedAt: at(-1 * MIN),
      attempts: 10,
      schedulerRebuilds: 3,
      errorCode: 'network',
    });

    const { snapshot, errors } = await collectWatchSnapshot({
      now,
      settings: getSettings(),
      proxy: healthy(),
      egress: healthy(),
      storage: { downloads: null, media: null },
      adapterPausedUntil: null,
    });

    assert.deepEqual(errors, []);
    assert.deepEqual(
      snapshot.tasks.retryStorm.map((item) => item.id),
      [activeId],
    );
    assert.ok(waitingId > 0 && manualId > 0);
    assert.deepEqual(
      evaluateRules(snapshot).map((finding) => finding.fingerprint),
      [`download.retry_storm:task:${activeId}`],
    );
  } finally {
    await t.close();
  }
});

test('100 collectWatchSnapshot：真实库只读采集 + 规则联动，不写库', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = new Date();
    const at = (deltaMs: number): string => new Date(now.getTime() + deltaMs).toISOString();

    const stalledId = insertTaskRow({
      key: 'watchdog-stalled',
      state: 'downloading',
      updatedAt: at(-20 * MIN),
      leaseOwner: 'worker-1',
      leaseExpiresAt: at(-5 * MIN),
      errorCode: 'stalled',
    });
    insertTaskRow({
      key: 'watchdog-retry',
      state: 'retry_scheduled',
      updatedAt: at(-5 * MIN),
      nextRetryAt: at(-15 * MIN),
    });
    for (let index = 0; index < 3; index += 1) {
      insertTaskRow({
        key: `watchdog-waiting-${index}`,
        state: 'waiting_network',
        updatedAt: at(-(40 + index) * MIN),
      });
    }
    for (let index = 0; index < 3; index += 1) {
      insertTaskRow({
        key: `watchdog-manual-${index}`,
        state: 'awaiting_manual',
        updatedAt: at(-2 * MIN),
      });
    }

    for (let index = 0; index < 5; index += 1) {
      insertAttempt(stalledId, index + 1, 'failed', 'web_changed', at(-10 * MIN));
    }
    insertAttempt(stalledId, 6, 'completed', null, at(-8 * MIN));

    // 2026-12-05T16:10Z 误报回归：机器人会话审计是 info 级、无 code 的 adapter 事件，
    // 属于审计轨迹（开启/聚焦/发送回执），不能进健康快照。
    for (const message of [
      '机器人会话已打开（set_peer）：优影臻享',
      '机器人会话输入框已聚焦（优影臻享）',
      '已向机器人「优影臻享」发送 3 字消息（mid 2494.0001）',
    ]) {
      run(
        `INSERT INTO events (created_at, severity, category, message, data_json)
         VALUES (?, 'info', 'adapter', ?, NULL)`,
        at(-1 * MIN),
        message,
      );
    }

    // 无 code 的 warning 是失败证据（进快照），但不足以按码建单——不能回退成 :unknown。
    run(
      `INSERT INTO events (created_at, severity, category, message, data_json)
       VALUES (?, 'warning', 'adapter', '网页适配失败（未带错误码）', NULL)`,
      at(-1 * MIN),
    );

    // 带码 warning 最后插入：快照按 id DESC，所以顺序是 [web_changed, null]。
    run(
      `INSERT INTO events (created_at, severity, category, message, data_json)
       VALUES (?, 'warning', 'adapter', '网页适配失败', ?)`,
      at(-1 * MIN),
      JSON.stringify({ code: 'web_changed' }),
    );

    run(
      `INSERT INTO alert_messages
         (level, event_type, dedupe_key, title, content, state, attempts,
          next_attempt_at, created_at, updated_at)
       VALUES ('P0', 'test.watchdog', 'watchdog-alert', '测试告警', '内容',
               'pending', 0, ?, ?, ?)`,
      at(-40 * MIN),
      at(-40 * MIN),
      at(-40 * MIN),
    );

    for (let index = 0; index < 3; index += 1) {
      insertQqCommand(`watchdog-qq-${index}`, at(-45 * MIN));
    }

    run(
      `INSERT INTO telegram_profile
         (id, profile_dir, state, account_label, account_id, last_error, last_state_at)
       VALUES (1, 'test-profile-watchdog', 'error', NULL, NULL, '令牌失效', ?)
       ON CONFLICT(id) DO UPDATE SET
         state = excluded.state,
         last_error = excluded.last_error,
         last_state_at = excluded.last_state_at`,
      at(-15 * MIN),
    );

    const settings = updateSettings({
      qqBotEnabled: true,
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 7890,
      opsWatchdogProbeUrl: 'http://127.0.0.1:9/health',
    });

    const before = all<{ n: number }>('SELECT COUNT(*) AS n FROM ops_incidents');
    const { snapshot, errors } = await collectWatchSnapshot({
      now,
      settings,
      proxy: { ok: false, reason: 'unreachable', consecutiveFailures: 2 },
      egress: healthy(),
      storage: { downloads: diagnosis('downloads'), media: diagnosis('media') },
      adapterPausedUntil: null,
    });

    assert.deepEqual(errors, []);
    assert.equal(snapshot.now, now.toISOString());
    assert.equal(snapshot.qqBotEnabled, true);
    assert.equal(snapshot.proxyConfigured, true);
    assert.equal(snapshot.egressConfigured, true);

    assert.equal(snapshot.tasks.stalled.length, 1);
    assert.equal(snapshot.tasks.stalled[0]?.id, stalledId);
    assert.equal(snapshot.tasks.stalled[0]?.leaseExpired, true);
    assert.equal(snapshot.tasks.stalled[0]?.errorCode, 'stalled');
    assert.equal(snapshot.tasks.retryOverdue, 1);
    assert.equal(snapshot.tasks.waitingNetworkOld, 3);
    assert.equal(snapshot.tasks.retryStorm.length, 0);
    assert.equal(snapshot.tasks.awaitingManual.length, 3);

    assert.equal(snapshot.attempts.windowTotal, 6);
    assert.equal(snapshot.attempts.failedTotal, 5);
    assert.deepEqual(snapshot.attempts.failedByCode, { web_changed: 5 });

    // info 级审计事件被过滤；无 code 的 warning 保留在快照里（它是失败证据）。
    assert.deepEqual(snapshot.adapter.events, [{ code: 'web_changed' }, { code: null }]);
    assert.equal(snapshot.adapter.pausedUntil, null);
    assert.equal(snapshot.reconcile, null);
    assert.equal(snapshot.alerts.p0Pending, 1);
    assert.equal(snapshot.alerts.p0OldestCreatedAt, at(-40 * MIN));
    assert.equal(snapshot.alerts.p1Overdue, 0);
    assert.equal(snapshot.qqStuckFinalReplies, 3);
    assert.equal(snapshot.telegram?.state, 'error');
    assert.equal(snapshot.storage.downloads?.freeBytes, 100 * GIB);

    const findings = evaluateRules(snapshot);
    assert.deepEqual(
      findings.map((finding) => finding.fingerprint),
      [
        'network.proxy_unreachable',
        'network.adapter_failures:web_changed',
        'network.telegram_error',
        'download.stalled:downloading',
        'download.failure_spike:web_changed',
        'queue.retry_overdue',
        'task.automation_gave_up',
        'business.alert_backlog',
        'business.qq_final_reply_stuck',
      ],
    );

    // 无码事件不再建单：适配器相关 finding 只有带码那一条，不允许出现 :unknown。
    const adapterFingerprints = findings
      .map((finding) => finding.fingerprint)
      .filter((fingerprint) => fingerprint.startsWith('network.adapter_failures:'));
    assert.deepEqual(
      adapterFingerprints,
      ['network.adapter_failures:web_changed'],
      '无 code 的适配事件不得回退成 network.adapter_failures:unknown',
    );

    // 采集是只读的：不写 ops_incidents，也不改任务状态。
    const after = all<{ n: number }>('SELECT COUNT(*) AS n FROM ops_incidents');
    assert.equal(after[0]?.n, before[0]?.n);
    const taskRow = all<{ state: string }>('SELECT state FROM download_tasks WHERE id = ?', stalledId);
    assert.equal(taskRow[0]?.state, 'downloading');
  } finally {
    await t.close();
  }
});

test('100 collectWatchSnapshot：单条查询失败只记 errors，其余数据照常', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = new Date();
    insertTaskRow({
      key: 'watchdog-isolation',
      state: 'downloading',
      updatedAt: new Date(now.getTime() - 30 * MIN).toISOString(),
    });

    run('ALTER TABLE events RENAME TO events_watchdog_isolation_tmp');
    try {
      const { snapshot, errors } = await collectWatchSnapshot({
        now,
        settings: getSettings(),
        proxy: healthy(),
        egress: healthy(),
        storage: { downloads: null, media: null },
        adapterPausedUntil: null,
      });
      assert.deepEqual(errors, ['adapterEvents']);
      assert.equal(snapshot.adapter.events.length, 0);
      assert.equal(snapshot.tasks.stalled.length, 1);
      assert.equal(snapshot.attempts.windowTotal, 0);
      assert.deepEqual(
        evaluateRules(snapshot).map((finding) => finding.fingerprint),
        ['download.stalled:downloading'],
      );
    } finally {
      run('ALTER TABLE events_watchdog_isolation_tmp RENAME TO events');
    }

    const restored = all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'`,
    );
    assert.equal(restored.length, 1);
  } finally {
    await t.close();
  }
});

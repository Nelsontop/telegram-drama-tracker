/**
 * Slice 4：自动值守 API —— 鉴权、摘要形状、异常列表/详情、静音、人工重试、
 * 手动扫描与 wire 契约。
 *
 * Covers:
 *  - 未登录 401；无 `x-dsh-client` 的 POST 403；有标记但无会话 401；
 *  - `GET /api/watchdog/summary` 的开关/阈值/计数/冷却/探测形状；
 *  - `PUT /api/settings`：`opsWatchdogDailyJobLimit` 不再封顶 5（50 可写、0/1.5/-1 400）；
 *  - 用 `upsertFinding` 造 3 条不同状态异常：分页、status/kind 过滤、total、404；
 *  - `POST .../mute`：写 `muted_until` 且不改状态；非法 minutes 400；默认 360 分钟；
 *  - `POST .../retry-fix`：escalated → 200 + 一条 `group_openid='watchdog'` 任务；
 *    重复调用 409 且不重复建单；有活跃任务时 409；
 *  - `POST /api/watchdog/scan`：注入探针/存储/告警，种子停滞任务 → 建异常单，
 *    `GET summary` 计数增加；维护窗口内直接 `skipped='maintenance'`；
 *  - 非法 status/limit → 400；wire 键与 `WireWatchdogIncident` 一致（无 snake_case）。
 *
 * Run: node --test --test-concurrency=1 server/test/103-watchdog-route.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import type { AlertInput } from '../src/services/alerts.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import type { StorageDiagnosis, StorageKind } from '../src/services/settings.ts';
import {
  getIncident,
  getIncidentByFingerprint,
  updateIncident,
  upsertFinding,
} from '../src/services/watchdog/store.ts';
import type { ProbeResult } from '../src/services/watchdog/probe.ts';
import {
  resetWatchdogForTests,
  setWatchdogDepsForTests,
  type WatchdogScanDeps,
} from '../src/services/watchdog/tick.ts';
import type { WatchdogFinding } from '../src/services/watchdog/types.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { WIRE_WATCHDOG_INCIDENT_STATUSES } from '../../shared/wire.ts';
import type {
  WireWatchdogIncident,
  WireWatchdogIncidentEvent,
  WireWatchdogSummary,
} from '../../shared/wire.ts';

const MIN = 60_000;
/** 固定起点：Asia/Shanghai 本地 12:00，保证「本地日界」判定稳定。 */
const T0 = new Date('2026-12-05T04:00:00.000Z');

const INCIDENT_KEYS: readonly (keyof WireWatchdogIncident)[] = [
  'id',
  'fingerprint',
  'dedupeGroup',
  'kind',
  'severity',
  'title',
  'detail',
  'evidence',
  'status',
  'autoFixable',
  'occurrences',
  'consecutiveSeen',
  'absentScans',
  'reopenCount',
  'devJobId',
  'fixAttempts',
  'lastFixAt',
  'settleUntil',
  'mutedUntil',
  'firstSeenAt',
  'lastSeenAt',
  'resolvedAt',
  'resolution',
  'createdAt',
  'updatedAt',
];

/* ------------------------------------------------------------ 测试基座 */

async function withWatchdogApp(fn: (app: TestApp) => Promise<void>): Promise<void> {
  const app = await createTestApp({ initialized: true });
  resetWatchdogForTests();
  try {
    // `/api/setup` creates the admin but does not issue a session cookie.
    const login = await app.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));
    await fn(app);
  } finally {
    await app.close();
    resetWatchdogForTests();
  }
}

function finding(overrides: Partial<WatchdogFinding> = {}): WatchdogFinding {
  return {
    fingerprint: 'queue.retry_overdue',
    dedupeGroup: 'queue.retry_overdue',
    kind: 'queue.retry_overdue',
    severity: 'P0',
    title: '重试队列逾期',
    detail: '重试任务逾期 20 分钟',
    evidence: { overdue: 2, thresholdMinutes: 10 },
    autoFixable: true,
    expected: '重试队列按时推进',
    ...overrides,
  };
}

function healthyProbe(): ProbeResult {
  return { ok: true, reason: null, durationMs: 1 };
}

function healthyStorage(kind: StorageKind): StorageDiagnosis {
  return {
    path: kind,
    kind,
    ok: true,
    writable: true,
    readable: true,
    identityLabel: 'test-identity',
    identityMatches: true,
    freeBytes: 50 * 1024 ** 3,
    reason: null,
    checkedAt: T0.toISOString(),
  };
}

/** 全套注入：固定时钟、假探针/存储/告警，保证扫描不触网。 */
function installScanDeps(): { alerts: AlertInput[]; deps: WatchdogScanDeps } {
  const alerts: AlertInput[] = [];
  const deps: WatchdogScanDeps = {
    now: () => T0,
    probeProxy: async () => healthyProbe(),
    probeEgress: async () => healthyProbe(),
    probeStorage: async (kind) => healthyStorage(kind),
    enqueueAlert: async (input) => {
      alerts.push(input);
      return { queued: true, id: alerts.length };
    },
    adapterPausedUntil: () => null,
  };
  setWatchdogDepsForTests(deps);
  return { alerts, deps };
}

function watchdogJobCount(): number {
  const row = get<{ n: number }>("SELECT COUNT(*) AS n FROM dev_jobs WHERE group_openid = 'watchdog'");
  return Number(row?.n ?? 0);
}

interface WatchdogJobRow {
  id: number;
  group_openid: string;
  requester_role: string;
  source_message_id: string;
  status: string;
  title: string;
}

function getWatchdogJob(id: number): WatchdogJobRow | undefined {
  return get<WatchdogJobRow>(
    `SELECT id, group_openid, requester_role, source_message_id, status, title
       FROM dev_jobs WHERE id = ?`,
    id,
  );
}

/** 活跃态 `downloading` 且 20 分钟没更新 → `download.stalled` 规则命中。 */
function insertStalledTask(key: string, now: Date): number {
  const stale = new Date(now.getTime() - 20 * MIN).toISOString();
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, target_path, state, updated_at, created_at, lease_owner,
        lease_expires_at, network_retries, attempts, scheduler_rebuilds, error_code,
        next_retry_at)
     VALUES (?, ?, 'downloading', ?, ?, NULL, NULL, 0, 0, 0, NULL, NULL)`,
    key,
    `media/watchdog/${key}.mp4`,
    stale,
    stale,
  );
  return Number(result.lastInsertRowid);
}

interface ErrorBody {
  error: { code: string; message: string };
}

/* ------------------------------------------------------------------ 用例 */

test('103 鉴权：未登录 401、缺 x-dsh-client 的 POST 403', async () => {
  await withWatchdogApp(async (t) => {
    const anonymous = await t.app.inject({ method: 'GET', url: '/api/watchdog/summary' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal((JSON.parse(anonymous.body) as ErrorBody).error.code, 'unauthorized');

    // 先过同源 mutation 校验，才轮到会话：没有标记直接 403。
    const noMarker = await t.app.inject({ method: 'POST', url: '/api/watchdog/scan' });
    assert.equal(noMarker.statusCode, 403);
    assert.equal((JSON.parse(noMarker.body) as ErrorBody).error.code, 'forbidden');

    // 有标记但没有会话 → 401。
    const noSession = await t.app.inject({
      method: 'POST',
      url: '/api/watchdog/scan',
      headers: { 'x-dsh-client': 'web' },
    });
    assert.equal(noSession.statusCode, 401);

    const authenticated = await t.client.get('/api/watchdog/summary');
    assert.equal(authenticated.status, 200);
  });
});

test('103 summary 形状：开关、阈值、计数、冷却与探测状态', async () => {
  await withWatchdogApp(async (t) => {
    const initial = await t.client.get('/api/watchdog/summary');
    assert.equal(initial.status, 200);
    const before = initial.body as WireWatchdogSummary;
    assert.equal(before.enabled, false);
    assert.equal(before.autoFixEnabled, false);
    assert.equal(before.devEnabled, false);
    assert.equal(before.lastScanAt, null);
    assert.equal(before.lastScanOk, false);
    assert.equal(before.lastError, null);
    assert.deepEqual(before.counts, {
      open: 0,
      fixQueued: 0,
      fixing: 0,
      observing: 0,
      escalated: 0,
      resolvedToday: 0,
    });
    assert.deepEqual(before.autoFix, { usedToday: 0, dailyLimit: 2, cooldownUntil: null });
    assert.deepEqual(before.probe, { configured: false, lastOk: null });

    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
      opsWatchdogIntervalSeconds: 90,
      opsWatchdogSettleMinutes: 20,
      opsWatchdogDailyJobLimit: 3,
      opsWatchdogProbeUrl: 'https://probe.example.test/health',
    });

    const updated = await t.client.get('/api/watchdog/summary');
    const after = updated.body as WireWatchdogSummary;
    assert.equal(after.enabled, true);
    assert.equal(after.autoFixEnabled, true);
    assert.equal(after.devEnabled, true);
    assert.equal(after.intervalSeconds, 90);
    assert.equal(after.settleMinutes, 20);
    assert.equal(after.dailyJobLimit, 3);
    assert.equal(after.autoFix.dailyLimit, 3);
    assert.equal(after.autoFix.usedToday, 0);
    assert.equal(after.autoFix.cooldownUntil, null);
    assert.equal(after.probe.configured, true);
    // 从未扫描 → 「上次探测结果」未知，不能伪装成成功。
    assert.equal(after.probe.lastOk, null);
    assert.equal(after.lastScanAt, null);
  });
});

test('103 设置：每日任务上限不再封顶 5（50 可写，0/1.5/-1 400）', async () => {
  await withWatchdogApp(async (t) => {
    // 默认 2；旧实现 max=5，写 50 会被路由层拒绝。
    const raised = await t.client.put('/api/settings', { opsWatchdogDailyJobLimit: 50 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    assert.equal((raised.body as Record<string, unknown>).opsWatchdogDailyJobLimit, 50);
    assert.equal(getSettings().opsWatchdogDailyJobLimit, 50);

    // 回读：设置接口与值守摘要都必须是 50。
    const settings = await t.client.get('/api/settings');
    assert.equal((settings.body as Record<string, unknown>).opsWatchdogDailyJobLimit, 50);
    const summary = await t.client.get('/api/watchdog/summary');
    const summarized = summary.body as WireWatchdogSummary;
    assert.equal(summarized.dailyJobLimit, 50);
    assert.equal(summarized.autoFix.dailyLimit, 50);

    for (const bad of [0, 1.5, -1]) {
      const res = await t.client.put('/api/settings', { opsWatchdogDailyJobLimit: bad });
      assert.equal(res.status, 400, `${bad}: ${JSON.stringify(res.body)}`);
      assert.equal(getSettings().opsWatchdogDailyJobLimit, 50, `${bad} 不得写入`);
    }

    // 恢复默认，避免污染同文件后续用例。
    const restored = await t.client.put('/api/settings', { opsWatchdogDailyJobLimit: 2 });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal((restored.body as Record<string, unknown>).opsWatchdogDailyJobLimit, 2);
    assert.equal(getSettings().opsWatchdogDailyJobLimit, 2);
  });
});

test('103 列表/详情：分页、status/kind 过滤、total、事件与 404', async () => {
  await withWatchdogApp(async (t) => {
    const open = upsertFinding(finding(), T0).incident;
    const queued = upsertFinding(
      finding({
        fingerprint: 'download.stalled:downloading',
        dedupeGroup: 'download.stalled',
        kind: 'download.stalled',
        severity: 'P1',
        title: '下载任务停滞',
      }),
      T0,
    ).incident;
    updateIncident(queued.id, 'fix_queued', {}, T0);
    const escalated = upsertFinding(
      finding({
        fingerprint: 'business.reconcile_failed',
        dedupeGroup: 'business.reconcile_failed',
        kind: 'business.reconcile_failed',
        severity: 'P0',
        title: '对账失败',
      }),
      T0,
    ).incident;
    updateIncident(escalated.id, 'escalated', {}, T0);

    const all = await t.client.get('/api/watchdog/incidents');
    assert.equal(all.status, 200);
    const page = all.body as { items: WireWatchdogIncident[]; total: number };
    assert.equal(page.total, 3);
    assert.equal(page.items.length, 3);
    // P0 优先，其次最近发现倒序。
    assert.deepEqual(
      page.items.map((item) => item.severity),
      ['P0', 'P0', 'P1'],
    );

    const openOnly = await t.client.get('/api/watchdog/incidents?status=open');
    const openPage = openOnly.body as { items: WireWatchdogIncident[]; total: number };
    assert.equal(openPage.total, 1);
    assert.equal(openPage.items[0]?.id, open.id);
    assert.equal(openPage.items[0]?.status, 'open');

    const byKind = await t.client.get('/api/watchdog/incidents?kind=download.stalled');
    const kindPage = byKind.body as { items: WireWatchdogIncident[]; total: number };
    assert.equal(kindPage.total, 1);
    assert.equal(kindPage.items[0]?.kind, 'download.stalled');

    const paged = await t.client.get('/api/watchdog/incidents?limit=1&offset=1');
    const pagedBody = paged.body as { items: WireWatchdogIncident[]; total: number };
    assert.equal(pagedBody.total, 3);
    assert.equal(pagedBody.items.length, 1);

    const detail = await t.client.get(`/api/watchdog/incidents/${open.id}`);
    assert.equal(detail.status, 200);
    const detailBody = detail.body as {
      incident: WireWatchdogIncident;
      events: WireWatchdogIncidentEvent[];
    };
    assert.equal(detailBody.incident.id, open.id);
    assert.ok(detailBody.events.length >= 1);
    assert.equal(detailBody.events[0]?.kind, 'detected');
    assert.equal(detailBody.events[0]?.incidentId, open.id);

    const missing = await t.client.get('/api/watchdog/incidents/999999');
    assert.equal(missing.status, 404);
    assert.equal((missing.body as ErrorBody).error.code, 'not_found');
  });
});

test('103 静音：写 mutedUntil 且不改状态，非法 minutes 400', async () => {
  await withWatchdogApp(async (t) => {
    const incident = upsertFinding(finding(), T0).incident;

    const before = Date.now();
    const muted = await t.client.post(`/api/watchdog/incidents/${incident.id}/mute`, {
      minutes: 60,
    });
    assert.equal(muted.status, 200, JSON.stringify(muted.body));
    const body = muted.body as { incident: WireWatchdogIncident };
    assert.equal(body.incident.status, 'open');
    assert.ok(body.incident.mutedUntil, 'mutedUntil must be set');
    const untilMs = Date.parse(body.incident.mutedUntil);
    assert.ok(untilMs >= before + 59 * MIN, body.incident.mutedUntil);
    assert.ok(untilMs <= Date.now() + 61 * MIN, body.incident.mutedUntil);
    assert.equal(getIncident(incident.id)?.mutedUntil, body.incident.mutedUntil);
    assert.equal(getIncident(incident.id)?.status, 'open');

    // 不传 minutes → 默认 360 分钟。
    const fallback = await t.client.post(`/api/watchdog/incidents/${incident.id}/mute`);
    assert.equal(fallback.status, 200);
    const fallbackUntil = Date.parse((fallback.body as { incident: WireWatchdogIncident }).incident.mutedUntil ?? '');
    assert.ok(fallbackUntil >= Date.now() + 359 * MIN);
    assert.ok(fallbackUntil <= Date.now() + 361 * MIN);

    for (const minutes of [0, 10_081, -5, 1.5, 'abc']) {
      const invalid = await t.client.post(`/api/watchdog/incidents/${incident.id}/mute`, {
        minutes,
      });
      assert.equal(invalid.status, 400, `${String(minutes)} → ${JSON.stringify(invalid.body)}`);
      assert.equal((invalid.body as ErrorBody).error.code, 'bad_request');
    }

    const missing = await t.client.post('/api/watchdog/incidents/999999/mute', { minutes: 30 });
    assert.equal(missing.status, 404);
  });
});

test('103 重试修复：escalated 建一条值守任务，重复/有活跃任务 409', async () => {
  await withWatchdogApp(async (t) => {
    updateSettings({ opsWatchdogEnabled: true, opsWatchdogAutoFixEnabled: true, qqDevEnabled: true });
    const escalated = upsertFinding(finding(), T0).incident;
    updateIncident(escalated.id, 'escalated', {}, T0);

    const retried = await t.client.post(`/api/watchdog/incidents/${escalated.id}/retry-fix`);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const body = retried.body as { jobId: number; incident: WireWatchdogIncident };
    assert.ok(body.jobId > 0);
    assert.equal(body.incident.status, 'fix_queued');
    assert.equal(body.incident.devJobId, body.jobId);
    assert.equal(body.incident.fixAttempts, 1);

    const job = getWatchdogJob(body.jobId);
    assert.ok(job, 'expected a dev job row');
    assert.equal(job.group_openid, 'watchdog');
    assert.equal(job.requester_role, 'system');
    assert.equal(job.status, 'queued');
    assert.equal(job.source_message_id, `watchdog:${escalated.id}:1`);
    assert.ok(job.title.startsWith('[值守]'), job.title);
    assert.equal(watchdogJobCount(), 1);

    // 第二次点击：状态已是 fix_queued → 409，且不再建单。
    const again = await t.client.post(`/api/watchdog/incidents/${escalated.id}/retry-fix`);
    assert.equal(again.status, 409);
    assert.equal((again.body as ErrorBody).error.code, 'conflict');
    assert.equal(watchdogJobCount(), 1);

    // 另一条 open 异常也被同一条排队任务（活跃状态）挡住。
    const other = upsertFinding(
      finding({
        fingerprint: 'task.automation_gave_up',
        dedupeGroup: 'task.automation_gave_up',
        kind: 'task.automation_gave_up',
        title: '自动下载放弃',
      }),
      T0,
    ).incident;
    const blocked = await t.client.post(`/api/watchdog/incidents/${other.id}/retry-fix`);
    assert.equal(blocked.status, 409);
    assert.match((blocked.body as ErrorBody).error.message, /活跃|未收尾/);
    assert.equal(watchdogJobCount(), 1);

    const missing = await t.client.post('/api/watchdog/incidents/999999/retry-fix');
    assert.equal(missing.status, 404);
  });
});

test('103 扫描：注入探针/存储/告警，停滞任务建异常单并刷新摘要', async () => {
  await withWatchdogApp(async (t) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: false,
      qqDevEnabled: true,
    });
    const { alerts } = installScanDeps();
    insertStalledTask('route-stalled', T0);

    const scan = await t.client.post('/api/watchdog/scan');
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as {
      result: { skipped: string | null; findings: number; created: number; jobsCreated: number };
      summary: WireWatchdogSummary;
    };
    assert.equal(body.result.skipped, null);
    assert.ok(body.result.created >= 1, JSON.stringify(body.result));
    assert.ok(body.result.findings >= 1);
    // 自动修复关闭 → 扫描只检测，不建任务。
    assert.equal(body.result.jobsCreated, 0);
    assert.equal(watchdogJobCount(), 0);
    assert.ok(alerts.length >= 1, 'expected at least one watchdog alert');
    assert.equal(body.summary.lastScanAt, T0.toISOString());
    assert.equal(body.summary.lastScanOk, true);
    assert.ok(body.summary.counts.open >= 1, JSON.stringify(body.summary.counts));
    assert.equal(body.summary.probe.lastOk, true);

    const incident = getIncidentByFingerprint('download.stalled:downloading');
    assert.ok(incident, 'expected the stalled-download incident');
    assert.equal(incident.status, 'open');
    assert.equal(incident.kind, 'download.stalled');

    const summary = await t.client.get('/api/watchdog/summary');
    const after = summary.body as WireWatchdogSummary;
    assert.ok(after.counts.open >= 1);
    assert.equal(after.lastScanAt, T0.toISOString());
    assert.equal(after.probe.lastOk, true);

    const list = await t.client.get('/api/watchdog/incidents?kind=download.stalled');
    const listBody = list.body as { items: WireWatchdogIncident[]; total: number };
    assert.ok(listBody.total >= 1);
    assert.equal(listBody.items[0]?.fingerprint, 'download.stalled:downloading');
  });
});

test('103 扫描：维护窗口内 skipped=maintenance，不落异常单也不刷新扫描状态', async () => {
  await withWatchdogApp(async (t) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: false,
      qqDevEnabled: true,
    });
    installScanDeps();
    insertStalledTask('route-maintenance', T0);

    // 维护窗口由 `maintenance_state(id=1).active` 表达，备份/恢复期间标记为 1。
    const stamp = T0.toISOString();
    run(
      `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
       VALUES (1, 1, 'backup', ?, ?)
       ON CONFLICT(id) DO UPDATE SET active = 1, reason = excluded.reason,
         started_at = excluded.started_at, updated_at = excluded.updated_at`,
      stamp,
      stamp,
    );
    try {
      const scan = await t.client.post('/api/watchdog/scan');
      assert.equal(scan.status, 200, JSON.stringify(scan.body));
      const body = scan.body as {
        result: { skipped: string | null; findings: number; created: number; jobsCreated: number };
        summary: WireWatchdogSummary;
      };
      assert.equal(body.result.skipped, 'maintenance');
      assert.equal(body.result.findings, 0);
      assert.equal(body.result.created, 0);
      assert.equal(body.result.jobsCreated, 0);
      assert.equal(getIncidentByFingerprint('download.stalled:downloading'), null);
      assert.equal(body.summary.counts.open, 0);
      // 维护窗口直接返回，不写扫描健康态。
      assert.equal(body.summary.lastScanAt, null);
    } finally {
      run('UPDATE maintenance_state SET active = 0 WHERE id = 1');
    }

    const after = await t.client.get('/api/watchdog/summary');
    assert.equal((after.body as WireWatchdogSummary).counts.open, 0);
  });
});

test('103 参数校验：非法 status / limit / offset 400', async () => {
  await withWatchdogApp(async (t) => {
    for (const query of [
      'status=bogus',
      'limit=abc',
      'limit=0',
      'limit=201',
      'offset=-1',
      'offset=100001',
    ]) {
      const response = await t.client.get(`/api/watchdog/incidents?${query}`);
      assert.equal(response.status, 400, `${query} → ${JSON.stringify(response.body)}`);
      assert.equal((response.body as ErrorBody).error.code, 'bad_request');
    }
  });
});

test('103 wire 契约：列表项键与 WireWatchdogIncident 一致，状态常量固定', async () => {
  await withWatchdogApp(async (t) => {
    upsertFinding(finding(), T0);
    const response = await t.client.get('/api/watchdog/incidents');
    const page = response.body as { items: WireWatchdogIncident[]; total: number };
    const item = page.items[0];
    assert.ok(item);
    const keys = Object.keys(item);
    for (const key of INCIDENT_KEYS) {
      assert.ok(keys.includes(key), `missing key ${key}`);
    }
    assert.equal(keys.length, INCIDENT_KEYS.length, `unexpected keys: ${keys.join(',')}`);
    assert.deepEqual(
      WIRE_WATCHDOG_INCIDENT_STATUSES,
      ['open', 'fix_queued', 'fixing', 'observing', 'resolved', 'escalated'],
    );
  });
});

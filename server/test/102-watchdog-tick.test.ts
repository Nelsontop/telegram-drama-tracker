/**
 * Slice 3：常驻值守闭环 —— 扫描 tick、自动建单闸门、验收状态机、健康检查。
 *
 * Covers:
 *  - 开关/维护窗口闸门；
 *  - 持久化闸门（首次只建异常单，第二轮才建一条 `group_openid='watchdog'` 任务）；
 *  - 成功验收（succeeded → observing(settleUntil) → resolved(fix_verified)）；
 *  - 观察窗口复发（fix_regressed）、branch_ready 升级（fix_escalated，不误判修复）；
 *  - 闸门顺序矩阵与 `auto_fix_skipped` 事件去重；
 *  - 自愈（open / fix_queued+queued → resolved(self_cleared)，必要时取消任务）；
 *  - 代理探针连续失败的 P0 告警 + 不可自动修复 + 恢复自愈；
 *  - `getWatchdogHealth` / `/api/health` 暴露的内存态与计数；
 *  - `watchdogTick` 节流；探针抛错不影响扫描；
 *  - brief/告警脱敏（不含绝对路径、`token=`）。
 *
 * Run: node --test --test-concurrency=1 server/test/102-watchdog-tick.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import type { AlertInput } from '../src/services/alerts.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import type { StorageDiagnosis, StorageKind } from '../src/services/settings.ts';
import {
  buildFixBrief,
  evaluateFixGate,
  queueFixJob,
  WATCHDOG_FIX_COOLDOWN_MS,
  WATCHDOG_FIX_MAX_ATTEMPTS,
} from '../src/services/watchdog/autofix.ts';
import type { ProbeResult } from '../src/services/watchdog/probe.ts';
import {
  getIncident,
  getIncidentByFingerprint,
  listIncidentEvents,
  setIncidentMutedUntil,
  updateIncident,
  upsertFinding,
} from '../src/services/watchdog/store.ts';
import {
  awaitWatchdogIdle,
  getWatchdogHealth,
  recordWatchdogScanFailure,
  resetWatchdogForTests,
  runWatchdogScan,
  setWatchdogDepsForTests,
  watchdogTick,
  type WatchdogScanDeps,
} from '../src/services/watchdog/tick.ts';
import type { WatchdogFinding, WatchdogIncident } from '../src/services/watchdog/types.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { registeredWorkerNames } from '../src/workers/registry.ts';

const MIN = 60_000;
/** 固定起点：Asia/Shanghai 本地 12:00，保证「本地日界」判定稳定。 */
const T0 = new Date('2026-12-05T04:00:00.000Z');
const OVERDUE_FINGERPRINT = 'queue.retry_overdue';

/* ------------------------------------------------------------ 测试基座 */

interface Clock {
  now(): Date;
  advance(ms: number): void;
}

function makeClock(start: Date = T0): Clock {
  let current = start.getTime();
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

async function withWatchdogApp(
  fn: (app: TestApp, clock: Clock) => Promise<void>,
  start: Date = T0,
): Promise<void> {
  const app = await createTestApp({ initialized: true });
  resetWatchdogForTests();
  const clock = makeClock(start);
  try {
    await fn(app, clock);
  } finally {
    await app.close();
    resetWatchdogForTests();
  }
}

function healthyProbe(): ProbeResult {
  return { ok: true, reason: null, durationMs: 1 };
}

function failingProbe(reason = 'unreachable'): ProbeResult {
  return { ok: false, reason, durationMs: 1 };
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

/** 全套注入：固定时钟、健康探针、假存储探针、记录式告警。 */
function makeDeps(
  clock: Clock,
  extra: Partial<WatchdogScanDeps> = {},
): { deps: WatchdogScanDeps; alerts: AlertInput[] } {
  const alerts: AlertInput[] = [];
  const deps: WatchdogScanDeps = {
    now: () => clock.now(),
    probeProxy: async () => healthyProbe(),
    probeEgress: async () => healthyProbe(),
    probeStorage: async (kind) => healthyStorage(kind),
    enqueueAlert: async (input) => {
      alerts.push(input);
      return { queued: true, id: alerts.length };
    },
    adapterPausedUntil: () => null,
    ...extra,
  };
  return { deps, alerts };
}

/* -------------------------------------------------------------- 数据夹具 */

function countRows(table: 'ops_incidents' | 'dev_jobs'): number {
  const row = get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row?.n ?? 0);
}

interface WatchdogJobRow {
  id: number;
  status: string;
  group_openid: string;
  requester_role: string;
  source_message_id: string;
  title: string;
  request_text: string;
  brief_json: string | null;
}

function watchdogJobs(): WatchdogJobRow[] {
  return all<WatchdogJobRow>(
    `SELECT id, status, group_openid, requester_role, source_message_id, title,
            request_text, brief_json
       FROM dev_jobs WHERE group_openid = 'watchdog' ORDER BY id ASC`,
  );
}

function jobStatus(jobId: number): string | null {
  const row = get<{ status: string }>('SELECT status FROM dev_jobs WHERE id = ?', jobId);
  return row ? String(row.status) : null;
}

/** 逾期重试任务 → `queue.retry_overdue`（P0、autoFixable=true），是最稳的触发器。 */
function insertOverdueRetryTask(key: string, now: Date): number {
  const stale = new Date(now.getTime() - 20 * MIN).toISOString();
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, target_path, state, updated_at, created_at, lease_owner,
        lease_expires_at, network_retries, attempts, scheduler_rebuilds, error_code,
        next_retry_at)
     VALUES (?, ?, 'retry_scheduled', ?, ?, NULL, NULL, 0, 0, 0, NULL, ?)`,
    key,
    `media/watchdog/${key}.mp4`,
    stale,
    stale,
    stale,
  );
  return Number(result.lastInsertRowid);
}

function removeTask(taskId: number): void {
  run('DELETE FROM download_tasks WHERE id = ?', taskId);
}

function insertDevJob(input: {
  key: string;
  group: string;
  status: string;
  createdAt: Date;
}): number {
  const stamp = input.createdAt.toISOString();
  const result = run(
    `INSERT INTO dev_jobs
       (group_openid, requester_openid, requester_role, source_message_id, title,
        request_text, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, '测试任务', '测试任务', ?, ?, ?)`,
    input.group,
    input.group,
    input.group === 'watchdog' ? 'system' : 'admin',
    input.key,
    input.status,
    stamp,
    stamp,
  );
  return Number(result.lastInsertRowid);
}

/** 两轮扫描把异常从「发现」推到「已建任务」，返回关联 id。 */
async function armFixJob(
  clock: Clock,
  deps: WatchdogScanDeps,
  taskKey: string,
): Promise<{ incidentId: number; jobId: number; taskId: number }> {
  const taskId = insertOverdueRetryTask(taskKey, clock.now());
  await runWatchdogScan(deps);
  clock.advance(5 * MIN);
  const second = await runWatchdogScan(deps);
  assert.equal(second.jobsCreated, 1, JSON.stringify(second));
  const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
  assert.ok(incident, 'expected the overdue-retry incident');
  assert.equal(incident.status, 'fix_queued');
  const jobs = watchdogJobs();
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.ok(job);
  return { incidentId: incident.id, jobId: job.id, taskId };
}

function makeIncident(overrides: Partial<WatchdogIncident> = {}): WatchdogIncident {
  return {
    id: 1,
    fingerprint: 'queue.retry_overdue',
    dedupeGroup: 'queue.retry_overdue',
    kind: 'queue.retry_overdue',
    severity: 'P0',
    title: '重试队列逾期',
    detail: '',
    evidence: {},
    status: 'open',
    autoFixable: true,
    occurrences: 2,
    consecutiveSeen: 2,
    absentScans: 0,
    reopenCount: 0,
    devJobId: null,
    fixAttempts: 0,
    lastFixAt: null,
    settleUntil: null,
    mutedUntil: null,
    firstSeenAt: T0.toISOString(),
    lastSeenAt: T0.toISOString(),
    resolvedAt: null,
    resolution: null,
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ 用例 */

test('102 开关关闭：扫描 skipped=disabled，不落异常单也不建任务', async () => {
  await withWatchdogApp(async (_app, clock) => {
    insertOverdueRetryTask('disabled', clock.now());
    const { deps, alerts } = makeDeps(clock);
    const result = await runWatchdogScan(deps);
    assert.equal(result.skipped, 'disabled');
    assert.equal(result.findings, 0);
    assert.equal(result.created, 0);
    assert.equal(result.jobsCreated, 0);
    assert.equal(alerts.length, 0);
    assert.equal(countRows('ops_incidents'), 0);
    assert.equal(countRows('dev_jobs'), 0);
  });
});

test('102 维护窗口：扫描 skipped=maintenance', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({ opsWatchdogEnabled: true });
    const stamp = clock.now().toISOString();
    run(
      `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
       VALUES (1, 1, 'backup', ?, ?)
       ON CONFLICT(id) DO UPDATE SET active = 1, reason = excluded.reason,
         updated_at = excluded.updated_at`,
      stamp,
      stamp,
    );
    insertOverdueRetryTask('maintenance', clock.now());
    const { deps } = makeDeps(clock);
    const result = await runWatchdogScan(deps);
    assert.equal(result.skipped, 'maintenance');
    assert.equal(result.findings, 0);
    assert.equal(countRows('ops_incidents'), 0);
    assert.equal(countRows('dev_jobs'), 0);
  });
});

test('102 持久化闸门：首次只建异常单，第二轮建一条值守任务，第三轮不重复', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps } = makeDeps(clock);
    insertOverdueRetryTask('persistence', clock.now());

    const first = await runWatchdogScan(deps);
    assert.equal(first.skipped, null);
    assert.equal(first.created, 1);
    assert.equal(first.jobsCreated, 0);
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.status, 'open');
    assert.equal(incident.consecutiveSeen, 1);
    assert.equal(watchdogJobs().length, 0);

    clock.advance(5 * MIN);
    const second = await runWatchdogScan(deps);
    assert.equal(second.jobsCreated, 1);
    const jobs = watchdogJobs();
    assert.equal(jobs.length, 1);
    const job = jobs[0];
    assert.ok(job);
    assert.equal(job.group_openid, 'watchdog');
    assert.equal(job.requester_role, 'system');
    assert.equal(job.status, 'queued');
    assert.ok(job.source_message_id.startsWith('watchdog:'), job.source_message_id);
    assert.ok(job.title.startsWith('[值守]'), job.title);
    const queued = getIncident(incident.id);
    assert.ok(queued);
    assert.equal(queued.status, 'fix_queued');
    assert.equal(queued.devJobId, job.id);
    assert.equal(queued.fixAttempts, 1);
    assert.ok(listIncidentEvents(incident.id, 100).some((event) => event.kind === 'auto_fix_queued'));

    clock.advance(5 * MIN);
    const third = await runWatchdogScan(deps);
    assert.equal(third.jobsCreated, 0);
    assert.equal(watchdogJobs().length, 1);
  });
});

test('102 成功验收：succeeded → observing(settleUntil) → 到期 resolved(fix_verified)', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps } = makeDeps(clock);
    const armed = await armFixJob(clock, deps, 'accept-success');

    // succeeded 是流水线唯一的完成终态（测试直接改状态，不跑真实执行器）。
    run(
      'UPDATE dev_jobs SET status = ?, updated_at = ? WHERE id = ?',
      'succeeded',
      clock.now().toISOString(),
      armed.jobId,
    );
    removeTask(armed.taskId);

    clock.advance(1 * MIN);
    const observe = await runWatchdogScan(deps);
    assert.deepEqual(observe.errors, []);
    const observing = getIncident(armed.incidentId);
    assert.ok(observing);
    assert.equal(observing.status, 'observing');
    assert.ok(observing.settleUntil, 'observing must carry settleUntil');
    assert.ok(Date.parse(observing.settleUntil) > clock.now().getTime());
    assert.ok(
      listIncidentEvents(armed.incidentId, 200).some((event) => event.kind === 'fix_deployed'),
    );

    clock.advance(31 * MIN);
    await runWatchdogScan(deps);
    const resolved = getIncident(armed.incidentId);
    assert.ok(resolved);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, 'fix_verified');
    assert.ok(listIncidentEvents(armed.incidentId, 200).some((event) => event.kind === 'accepted'));
  });
});

test('102 观察期复发：fix_regressed 升级人工，不建第二个任务', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps, alerts } = makeDeps(clock);
    const armed = await armFixJob(clock, deps, 'regressed');
    run(
      'UPDATE dev_jobs SET status = ?, updated_at = ? WHERE id = ?',
      'succeeded',
      clock.now().toISOString(),
      armed.jobId,
    );
    removeTask(armed.taskId);
    clock.advance(1 * MIN);
    await runWatchdogScan(deps);
    assert.equal(getIncident(armed.incidentId)?.status, 'observing');

    insertOverdueRetryTask('regressed-again', clock.now());
    clock.advance(2 * MIN);
    await runWatchdogScan(deps);

    const regressed = getIncident(armed.incidentId);
    assert.ok(regressed);
    assert.equal(regressed.status, 'escalated');
    assert.ok(
      listIncidentEvents(armed.incidentId, 200).some((event) => event.kind === 'fix_regressed'),
    );
    assert.equal(countRows('dev_jobs'), 1, 'regression must not queue a second fix job');

    // 复发告警级别跟随异常级别：P0 异常不能被降级成 P1 汇总。
    const regressedAlert = alerts.find((alert) => alert.eventType === 'watchdog.fix_regressed');
    assert.ok(regressedAlert, JSON.stringify(alerts.map((alert) => alert.eventType)));
    assert.equal(regressedAlert.level, 'P0');
  });
});

test('102 branch_ready：升级人工（fix_escalated），不冒充修复成功', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps } = makeDeps(clock);
    const armed = await armFixJob(clock, deps, 'branch-ready');
    run(
      'UPDATE dev_jobs SET status = ?, updated_at = ? WHERE id = ?',
      'branch_ready',
      clock.now().toISOString(),
      armed.jobId,
    );
    clock.advance(1 * MIN);
    await runWatchdogScan(deps);

    const escalated = getIncident(armed.incidentId);
    assert.ok(escalated);
    assert.equal(escalated.status, 'escalated');
    assert.equal(escalated.resolution, null);
    assert.equal(escalated.resolvedAt, null);
    const events = listIncidentEvents(armed.incidentId, 200);
    const escalatedEvent = events.find((event) => event.kind === 'fix_escalated');
    assert.ok(escalatedEvent);
    assert.deepEqual(escalatedEvent.data, { jobStatus: 'branch_ready' });
  });
});

test('102 升级告警跟随异常级别：P0 不降级，且只建一条任务、只加一次尝试', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps, alerts } = makeDeps(clock);
    const armed = await armFixJob(clock, deps, 'p0-escalate');
    assert.equal(getIncident(armed.incidentId)?.severity, 'P0');

    run(
      'UPDATE dev_jobs SET status = ?, updated_at = ? WHERE id = ?',
      'failed',
      clock.now().toISOString(),
      armed.jobId,
    );
    clock.advance(1 * MIN);
    alerts.length = 0;
    await runWatchdogScan(deps);

    const escalated = getIncident(armed.incidentId);
    assert.ok(escalated);
    assert.equal(escalated.status, 'escalated');
    const escalationAlert = alerts.find((alert) => alert.eventType === 'watchdog.fix_escalated');
    assert.ok(escalationAlert, JSON.stringify(alerts.map((alert) => alert.eventType)));
    assert.equal(escalationAlert.level, 'P0');

    // 只尝试一次：一条任务、attempt 只 +1，异常升级后不再重复建单。
    clock.advance(5 * MIN);
    await runWatchdogScan(deps);
    const jobs = watchdogJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.source_message_id, `watchdog:${armed.incidentId}:1`);
    const after = getIncident(armed.incidentId);
    assert.equal(after?.fixAttempts, 1);
    assert.equal(after?.status, 'escalated');
  });
});

test('102 queueFixJob 防双击：第二次 409 且不留孤儿 queued 任务', async () => {
  await withWatchdogApp(async (_app, clock) => {
    // 自动修复关闭：先只用扫描造出异常单（consecutiveSeen=2），再手动建单。
    updateSettings({ opsWatchdogEnabled: true });
    const { deps } = makeDeps(clock);
    insertOverdueRetryTask('double-click', clock.now());
    await runWatchdogScan(deps);
    clock.advance(5 * MIN);
    await runWatchdogScan(deps);
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.status, 'open');
    assert.equal(watchdogJobs().length, 0);

    const job = queueFixJob(incident, clock.now());
    assert.equal(watchdogJobs().length, 1);

    // 同一份旧对象再点一次：状态已是 fix_queued，必须整体回滚并 409。
    let conflict: unknown = null;
    try {
      queueFixJob(incident, clock.now());
    } catch (error) {
      conflict = error;
    }
    assert.ok(conflict, 'second queueFixJob must fail');
    assert.equal((conflict as { statusCode?: number }).statusCode, 409);
    assert.equal((conflict as { code?: string }).code, 'conflict');
    assert.equal(watchdogJobs().length, 1, 'no orphan queued job may be left behind');
    const after = getIncident(incident.id);
    assert.equal(after?.status, 'fix_queued');
    assert.equal(after?.fixAttempts, 1);
    assert.equal(after?.devJobId, job.id);
  });
});

test('102 自动修复闸门：开关/忙/阻塞/冷却/日额度/静音/已尝试都不建任务', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps } = makeDeps(clock);
    insertOverdueRetryTask('gate-matrix', clock.now());
    const scan = (): ReturnType<typeof runWatchdogScan> => runWatchdogScan(deps);

    // a) 第一轮：异常还没连续出现两次 → persistence，只记一次 skip 事件
    const first = await scan();
    assert.equal(first.jobsCreated, 0);
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.consecutiveSeen, 1);
    assert.equal(watchdogJobs().length, 0);

    // b) 自动修复开关关闭
    updateSettings({ opsWatchdogAutoFixEnabled: false });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    assert.equal(watchdogJobs().length, 0);

    // c) dev 执行闸门关闭
    updateSettings({ opsWatchdogAutoFixEnabled: true, qqDevEnabled: false });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    assert.equal(watchdogJobs().length, 0);

    // d) 已有活跃 dev 任务 → busy
    updateSettings({ qqDevEnabled: true });
    const activeJobId = insertDevJob({
      key: 'gate-active',
      group: 'web',
      status: 'queued',
      createdAt: clock.now(),
    });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    run('DELETE FROM dev_jobs WHERE id = ?', activeJobId);

    // e) 未收尾的自动上线 → blocking_job
    const blockingJobId = insertDevJob({
      key: 'gate-blocking',
      group: 'web',
      status: 'push_failed',
      createdAt: clock.now(),
    });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    run('DELETE FROM dev_jobs WHERE id = ?', blockingJobId);

    // f) 冷却窗口内已有值守任务
    const cooldownJobId = insertDevJob({
      key: 'watchdog:900:1',
      group: 'watchdog',
      status: 'failed',
      createdAt: new Date(clock.now().getTime() - 10 * MIN),
    });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    run('DELETE FROM dev_jobs WHERE id = ?', cooldownJobId);

    // g) 冷却已过但当日额度用尽
    updateSettings({ opsWatchdogDailyJobLimit: 1 });
    const dailyJobId = insertDevJob({
      key: 'watchdog:901:1',
      group: 'watchdog',
      status: 'failed',
      createdAt: new Date(clock.now().getTime() - WATCHDOG_FIX_COOLDOWN_MS - 20 * MIN),
    });
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);
    run('DELETE FROM dev_jobs WHERE id = ?', dailyJobId);
    updateSettings({ opsWatchdogDailyJobLimit: 2 });

    // h) 静音窗口
    setIncidentMutedUntil(
      incident.id,
      new Date(clock.now().getTime() + 60 * MIN).toISOString(),
      clock.now(),
    );
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);

    // i) 已经自动尝试过一次
    setIncidentMutedUntil(incident.id, null, clock.now());
    updateIncident(incident.id, 'escalated', { fixAttempts: 1 }, clock.now());
    updateIncident(incident.id, 'open', {}, clock.now());
    clock.advance(5 * MIN);
    assert.equal((await scan()).jobsCreated, 0);

    assert.equal(watchdogJobs().length, 0);
    const reasons = all<{ data_json: string | null }>(
      `SELECT data_json FROM ops_incident_events
        WHERE incident_id = ? AND kind = 'auto_fix_skipped' ORDER BY id ASC`,
      incident.id,
    ).map((row) => {
      if (!row.data_json) return null;
      try {
        return (JSON.parse(row.data_json) as { reason?: string }).reason ?? null;
      } catch {
        return null;
      }
    });
    assert.ok(reasons.includes('persistence'), JSON.stringify(reasons));
    assert.ok(reasons.includes('muted'), JSON.stringify(reasons));
    assert.ok(reasons.includes('attempts'), JSON.stringify(reasons));
  });
});

test('102 闸门顺序：拒绝原因固定且优先级不被打乱', async () => {
  await withWatchdogApp(async () => {
    const base = {
      ...getSettings(),
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
      opsWatchdogDailyJobLimit: 2,
    };
    const input = {
      incident: makeIncident(),
      settings: base,
      now: T0,
      activeJob: false,
      blockingJob: false,
      jobsToday: 0,
      lastJobAt: null,
    };
    assert.deepEqual(evaluateFixGate(input), { ok: true });
    assert.deepEqual(evaluateFixGate({ ...input, settings: { ...base, opsWatchdogAutoFixEnabled: false } }), {
      ok: false,
      reason: 'auto_fix_disabled',
    });
    assert.deepEqual(evaluateFixGate({ ...input, settings: { ...base, qqDevEnabled: false } }), {
      ok: false,
      reason: 'dev_disabled',
    });
    assert.deepEqual(
      evaluateFixGate({ ...input, incident: makeIncident({ autoFixable: false }) }),
      { ok: false, reason: 'not_auto_fixable' },
    );
    assert.deepEqual(
      evaluateFixGate({ ...input, incident: makeIncident({ consecutiveSeen: 1 }) }),
      { ok: false, reason: 'persistence' },
    );
    assert.deepEqual(
      evaluateFixGate({
        ...input,
        incident: makeIncident({ mutedUntil: new Date(T0.getTime() + 60 * MIN).toISOString() }),
      }),
      { ok: false, reason: 'muted' },
    );
    assert.deepEqual(
      evaluateFixGate({ ...input, incident: makeIncident({ fixAttempts: 1 }) }),
      { ok: false, reason: 'attempts' },
    );
    assert.deepEqual(evaluateFixGate({ ...input, activeJob: true }), { ok: false, reason: 'busy' });
    assert.deepEqual(evaluateFixGate({ ...input, blockingJob: true }), {
      ok: false,
      reason: 'blocking_job',
    });
    assert.deepEqual(
      evaluateFixGate({ ...input, lastJobAt: new Date(T0.getTime() - 10 * MIN).toISOString() }),
      { ok: false, reason: 'cooldown' },
    );
    assert.deepEqual(evaluateFixGate({ ...input, jobsToday: 2 }), {
      ok: false,
      reason: 'daily_limit',
    });

    // 开关永远先于异常与系统状态：拒绝原因不会互相遮蔽。
    assert.deepEqual(
      evaluateFixGate({
        ...input,
        settings: { ...base, opsWatchdogAutoFixEnabled: false },
        incident: makeIncident({ consecutiveSeen: 1, autoFixable: false }),
        activeJob: true,
        jobsToday: 9,
      }),
      { ok: false, reason: 'auto_fix_disabled' },
    );

    assert.equal(WATCHDOG_FIX_MAX_ATTEMPTS, 1);
    assert.equal(WATCHDOG_FIX_COOLDOWN_MS, 180 * MIN);
  });
});

test('102 自愈：open 连续三轮未见且安静 15 分钟 → resolved(self_cleared)', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({ opsWatchdogEnabled: true });
    const { deps } = makeDeps(clock);
    const taskId = insertOverdueRetryTask('self-clear', clock.now());
    await runWatchdogScan(deps);
    clock.advance(5 * MIN);
    await runWatchdogScan(deps);
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.status, 'open');
    removeTask(taskId);

    clock.advance(5 * MIN); // 安静 5 分钟
    await runWatchdogScan(deps);
    assert.equal(getIncident(incident.id)?.status, 'open');

    clock.advance(6 * MIN); // 安静 11 分钟
    await runWatchdogScan(deps);
    assert.equal(getIncident(incident.id)?.status, 'open');

    clock.advance(6 * MIN); // 安静 17 分钟，absentScans=3
    await runWatchdogScan(deps);
    const resolved = getIncident(incident.id);
    assert.ok(resolved);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, 'self_cleared');
  });
});

test('102 fix_queued 且任务仍排队：异常自愈时取消任务并结案', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
    });
    const { deps } = makeDeps(clock);
    const armed = await armFixJob(clock, deps, 'self-clear-job');
    removeTask(armed.taskId);

    clock.advance(5 * MIN);
    await runWatchdogScan(deps);
    assert.equal(getIncident(armed.incidentId)?.status, 'fix_queued');
    assert.equal(jobStatus(armed.jobId), 'queued');

    clock.advance(6 * MIN);
    await runWatchdogScan(deps);
    clock.advance(6 * MIN); // 安静 17 分钟，absentScans=3
    await runWatchdogScan(deps);

    assert.equal(jobStatus(armed.jobId), 'cancelled');
    const resolved = getIncident(armed.incidentId);
    assert.ok(resolved);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, 'self_cleared');
  });
});

test('102 代理探针连续失败：P0 告警、不可自动修复、恢复后自愈', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      qqDevEnabled: true,
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 7890,
    });
    let mode: 'fail' | 'ok' = 'fail';
    const { deps, alerts } = makeDeps(clock, {
      probeProxy: async () => (mode === 'fail' ? failingProbe('unreachable') : healthyProbe()),
    });

    await runWatchdogScan(deps); // 连续失败 1 次：未到阈值
    assert.equal(getIncidentByFingerprint('network.proxy_unreachable'), null);

    clock.advance(2 * MIN);
    const detected = await runWatchdogScan(deps);
    assert.equal(detected.created, 1);
    const incident = getIncidentByFingerprint('network.proxy_unreachable');
    assert.ok(incident);
    assert.equal(incident.severity, 'P0');
    assert.equal(incident.autoFixable, false);
    assert.ok(
      alerts.some(
        (alert) => alert.eventType === 'watchdog.network.proxy_unreachable' && alert.level === 'P0',
      ),
      JSON.stringify(alerts.map((alert) => alert.eventType)),
    );

    clock.advance(2 * MIN);
    const stillFailing = await runWatchdogScan(deps);
    assert.equal(stillFailing.jobsCreated, 0);
    assert.equal(watchdogJobs().length, 0);

    mode = 'ok';
    clock.advance(2 * MIN);
    await runWatchdogScan(deps); // 恢复：缺席 1
    clock.advance(6 * MIN);
    await runWatchdogScan(deps); // 缺席 2
    clock.advance(8 * MIN);
    await runWatchdogScan(deps); // 缺席 3，安静 16 分钟
    const resolved = getIncident(incident.id);
    assert.ok(resolved);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, 'self_cleared');
  });
});

test('102 健康检查：lastScanAt/lastScanOk 与各状态计数，/api/health 同步暴露', async () => {
  await withWatchdogApp(async (app, clock) => {
    updateSettings({ opsWatchdogEnabled: true });
    const { deps } = makeDeps(clock);

    const before = getWatchdogHealth();
    assert.equal(before.enabled, true);
    assert.equal(before.lastScanAt, null);
    assert.equal(before.lastScanOk, false);

    insertOverdueRetryTask('health', clock.now());
    await runWatchdogScan(deps);

    const health = getWatchdogHealth();
    assert.equal(health.lastScanAt, clock.now().toISOString());
    assert.equal(health.lastScanOk, true);
    assert.equal(health.lastError, null);
    assert.equal(health.findings, 1);
    assert.equal(health.open, 1);
    assert.equal(health.fixQueued, 0);
    assert.equal(health.fixing, 0);
    assert.equal(health.observing, 0);
    assert.equal(health.escalated, 0);

    const http = await app.client.get('/api/health');
    assert.equal(http.status, 200);
    const body = http.body as { status: string; watchdog: typeof health };
    assert.equal(body.status, 'ok');
    assert.equal(body.watchdog.enabled, true);
    assert.equal(body.watchdog.lastScanAt, health.lastScanAt);
    assert.equal(body.watchdog.open, 1);
  });
});

test('102 watchdogTick 节流：间隔内第二次 tick 不再扫描', async () => {
  await withWatchdogApp(async (_app, clock) => {
    // worker 在 import 时就注册进 tick 泵（不依赖 index.ts 改动）。
    assert.ok(registeredWorkerNames().includes('watchdog'), registeredWorkerNames().join(','));
    updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: false,
      qqDevEnabled: false,
      opsWatchdogIntervalSeconds: 3600,
    });
    const { deps } = makeDeps(clock);
    setWatchdogDepsForTests(deps);
    insertOverdueRetryTask('tick', clock.now());

    await watchdogTick();
    await awaitWatchdogIdle();
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.occurrences, 1);
    assert.equal(getWatchdogHealth().lastScanAt, clock.now().toISOString());

    await watchdogTick();
    await awaitWatchdogIdle();
    assert.equal(getIncident(incident.id)?.occurrences, 1);
  });
});

test('102 扫描连续失败：第 3 次才发一条 P1 告警，之后不重复，成功即重置', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({ opsWatchdogEnabled: true });
    const { deps, alerts } = makeDeps(clock);
    const boom = new Error(
      '扫描炸了 /vol3/1000/workspace/telegram-drama-tracker/data/app.db token=abcdef123456',
    );

    await recordWatchdogScanFailure(boom, deps);
    await recordWatchdogScanFailure(boom, deps);
    assert.equal(alerts.length, 0, '前两次失败只写事件，不发告警');

    await recordWatchdogScanFailure(boom, deps);
    assert.equal(alerts.length, 1, '连续第 3 次失败必须发 P1');
    const alert = alerts[0];
    assert.ok(alert);
    assert.equal(alert.level, 'P1');
    assert.equal(alert.eventType, 'watchdog.scan_failed');
    assert.equal(alert.dedupeKey, 'watchdog:scan_failed:consecutive');
    assert.equal(alert.content.includes('/vol3'), false);
    assert.equal(alert.content.includes('token='), false);
    assert.ok(alert.content.length <= 900);

    await recordWatchdogScanFailure(boom, deps);
    assert.equal(alerts.length, 1, '同一轮连续失败不重复告警');

    // 每轮失败仍然留一条事件（告警去重不影响可追溯性）
    const eventRow = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM events WHERE category = 'watchdog.scan_failed'",
    );
    assert.equal(Number(eventRow?.n ?? 0), 4);

    // 一次成功扫描即恢复：再连续失败两次不告警，第三次重新告警一次
    setWatchdogDepsForTests(deps);
    await watchdogTick();
    await awaitWatchdogIdle();
    assert.equal(getWatchdogHealth().lastScanOk, true);

    await recordWatchdogScanFailure(boom, deps);
    await recordWatchdogScanFailure(boom, deps);
    assert.equal(alerts.length, 1, '成功扫描后计数已清零');
    await recordWatchdogScanFailure(boom, deps);
    assert.equal(alerts.length, 2, '恢复后再连续 3 次失败应重新告警');
  });
});

test('102 探针抛错：扫描不中断，异常仍产生且错误可追溯', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({
      opsWatchdogEnabled: true,
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 1,
    });
    const { deps } = makeDeps(clock, {
      probeProxy: async () => {
        throw new Error('probe exploded');
      },
    });
    insertOverdueRetryTask('probe-throw', clock.now());
    const result = await runWatchdogScan(deps);
    assert.equal(result.skipped, null);
    assert.ok(result.errors.includes('probe.proxy'), JSON.stringify(result.errors));
    assert.equal(result.created, 1);
    const incident = getIncidentByFingerprint(OVERDUE_FINGERPRINT);
    assert.ok(incident);
    assert.equal(incident.status, 'open');
    assert.equal(getWatchdogHealth().lastScanOk, true);
  });
});

test('102 脱敏：brief 与告警正文不含绝对路径/凭据', async () => {
  await withWatchdogApp(async (_app, clock) => {
    updateSettings({ opsWatchdogEnabled: true });
    const { deps, alerts } = makeDeps(clock);

    const dirtyFinding: WatchdogFinding = {
      fingerprint: 'test.dirty.brief',
      dedupeGroup: 'test',
      kind: 'download.failure_spike',
      severity: 'P1',
      title: '下载失败率偏高',
      detail: '测试脱敏用的证据',
      evidence: {
        path: '/vol3/1000/workspace/telegram-drama-tracker/data/app.db',
        probe: 'http://127.0.0.1:8080/health?token=abcdef123456',
      },
      autoFixable: true,
      expected: '失败占比回落',
    };
    upsertFinding(dirtyFinding, clock.now());
    upsertFinding(dirtyFinding, clock.now());
    const incident = getIncidentByFingerprint('test.dirty.brief');
    assert.ok(incident);
    assert.equal(incident.consecutiveSeen, 2);

    const brief = buildFixBrief(incident);
    for (const [key, value] of Object.entries(brief)) {
      assert.equal(value.includes('/vol3'), false, `brief.${key} leaked a path`);
      assert.equal(value.includes('token='), false, `brief.${key} leaked a credential`);
    }

    const job = queueFixJob(incident, clock.now());
    const stored = get<{ request_text: string; brief_json: string | null }>(
      'SELECT request_text, brief_json FROM dev_jobs WHERE id = ?',
      job.id,
    );
    assert.ok(stored);
    assert.equal(stored.request_text.includes('/vol3'), false);
    assert.equal(stored.request_text.includes('token='), false);
    assert.equal((stored.brief_json ?? '').includes('/vol3'), false);
    assert.equal((stored.brief_json ?? '').includes('token='), false);

    // 规则 → 事件 → 告警链路：reconcile 的 error_message 也只能出现脱敏摘要
    const stamp = clock.now().toISOString();
    run(
      `INSERT INTO reconcile_runs
         (started_at, finished_at, lookback_days, status, errors, error_message)
       VALUES (?, ?, 7, 'failed', 2, ?)`,
      stamp,
      stamp,
      '读取失败 /vol3/1000/workspace/telegram-drama-tracker/data/app.db token=abcdef123456',
    );
    clock.advance(1 * MIN);
    await runWatchdogScan(deps);

    const reconcileAlert = alerts.find(
      (alert) => alert.eventType === 'watchdog.business.reconcile_failed',
    );
    assert.ok(
      reconcileAlert,
      JSON.stringify(alerts.map((alert) => alert.eventType)),
    );
    assert.equal(reconcileAlert.content.includes('/vol3'), false);
    assert.equal(reconcileAlert.content.includes('token='), false);
    assert.ok(reconcileAlert.content.length <= 900);
  });
});

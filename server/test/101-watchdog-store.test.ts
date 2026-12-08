/**
 * Slice 1：常驻值守（ops watchdog）地基。
 *
 * Covers:
 *  - 迁移 031 建表/版本记录；
 *  - `upsertFinding` 首次写入、重复累加、resolved 重开与事件去重；
 *  - `markAbsent` / 静音 / 状态机（非法迁移 409）；
 *  - evidence 坏 JSON 与超大截断；
 *  - 列表分页、P0 排序、状态计数、级联删除；
 *  - 6 个设置项的默认值、服务层校验、HTTP PUT 与持久化读回。
 *
 * Run: node --test server/test/101-watchdog-store.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb, run, schemaVersion } from '../src/db/index.ts';
import {
  getSettings,
  resetSettingsCache,
  updateSettings,
} from '../src/services/settings.ts';
import {
  appendIncidentEvent,
  countIncidentsByStatus,
  countResolvedSince,
  getIncident,
  getIncidentByFingerprint,
  listIncidentEvents,
  listIncidents,
  markAbsent,
  parseEvidence,
  resolveIncident,
  setIncidentMutedUntil,
  updateIncident,
  upsertFinding,
} from '../src/services/watchdog/store.ts';
import {
  WATCHDOG_INCIDENT_STATUSES,
  canTransitionWatchdog,
  isWatchdogIncidentStatus,
  isWatchdogSeverity,
} from '../src/services/watchdog/types.ts';
import type { WatchdogFinding } from '../src/services/watchdog/types.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

const T0 = new Date('2026-12-05T00:00:00.000Z');

/** 固定时间，避免测试依赖真实时钟。 */
function at(minutes: number): Date {
  return new Date(T0.getTime() + minutes * 60_000);
}

async function withApp(fn: (t: TestApp) => void | Promise<void>): Promise<void> {
  const t = await createTestApp({ initialized: true });
  try {
    // `/api/setup` 只创建管理员，不建立会话；PUT /api/settings 需要登录。
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));
    await fn(t);
  } finally {
    await t.close();
  }
}

function makeFinding(overrides: Partial<WatchdogFinding> = {}): WatchdogFinding {
  return {
    fingerprint: 'watchdog:test:download-failure',
    dedupeGroup: 'test-suite',
    kind: 'download_failure',
    severity: 'P1',
    title: '下载连续失败',
    detail: '连续两次下载任务失败',
    evidence: { taskId: 7 },
    autoFixable: true,
    expected: '下载任务应成功',
    ...overrides,
  };
}

function assertAppError(fn: () => unknown, statusCode: number, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    const appError = error as { statusCode?: number; message?: string };
    assert.equal(appError.statusCode, statusCode);
    assert.match(String(appError.message), pattern);
    return true;
  });
}

test('101 迁移：ops_incidents / ops_incident_events 存在且记录 031/033 版本', async () => {
  await withApp(() => {
    const tables = all<{ name: string }>(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('ops_incidents', 'ops_incident_events')`,
    )
      .map((row) => row.name)
      .sort();
    assert.deepEqual(tables, ['ops_incident_events', 'ops_incidents']);

    const applied = all<{ version: string }>('SELECT version FROM schema_migrations').map(
      (row) => row.version,
    );
    assert.ok(applied.includes('031_ops_watchdog.sql'), applied.join(','));
    // 032（candidates 实测媒体元数据）同样点名断言：它属于 catalog 侧的既有迁移，
    // 不能因为 033 成了"最新"就从断言里消失（历史迁移要逐个点名，否则回退时无人发现）。
    assert.ok(applied.includes('032_candidate_media_meta.sql'), applied.join(','));
    // `schemaVersion()` 返回**最新**一条，所以只有它随新迁移一起推进（034 = 候选分页索引）。
    assert.ok(applied.includes('033_perf_indexes.sql'), applied.join(','));
    assert.ok(applied.includes('034_candidates_drama_id_index.sql'), applied.join(','));
    assert.equal(schemaVersion(), '034_candidates_drama_id_index.sql');

    const incidentColumns = (
      getDb().prepare(`SELECT name FROM pragma_table_info('ops_incidents')`).all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    for (const column of [
      'fingerprint',
      'dedupe_group',
      'consecutive_seen',
      'absent_scans',
      'reopen_count',
      'dev_job_id',
      'settle_until',
      'muted_until',
      'resolution',
    ]) {
      assert.ok(incidentColumns.includes(column), `missing column ${column}`);
    }
  });
});

test('101 upsertFinding：首次插入为 open、计数 1 并写 detected 事件', async () => {
  await withApp(() => {
    const result = upsertFinding(makeFinding(), T0);
    assert.equal(result.created, true);
    assert.equal(result.reopened, false);
    assert.equal(result.incident.status, 'open');
    assert.equal(result.incident.occurrences, 1);
    assert.equal(result.incident.consecutiveSeen, 1);
    assert.equal(result.incident.absentScans, 0);
    assert.equal(result.incident.reopenCount, 0);
    assert.equal(result.incident.fixAttempts, 0);
    assert.equal(result.incident.autoFixable, true);
    assert.equal(result.incident.firstSeenAt, T0.toISOString());
    assert.equal(result.incident.lastSeenAt, T0.toISOString());
    assert.deepEqual(result.incident.evidence, { taskId: 7 });

    const events = listIncidentEvents(result.incident.id);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, 'detected');
    assert.equal(events[0]?.incidentId, result.incident.id);
    assert.equal(events[0]?.createdAt, T0.toISOString());

    assert.deepEqual(getIncidentByFingerprint(makeFinding().fingerprint), result.incident);
    assert.equal(getIncident(result.incident.id)?.id, result.incident.id);
  });
});

test('101 upsertFinding：同 fingerprint 累加且不重复 detected 事件', async () => {
  await withApp(() => {
    const first = upsertFinding(makeFinding(), T0);
    const second = upsertFinding(
      makeFinding({ detail: '第三次也失败', evidence: { taskId: 8 } }),
      at(1),
    );
    assert.equal(second.created, false);
    assert.equal(second.reopened, false);
    assert.equal(second.incident.id, first.incident.id);
    assert.equal(second.incident.status, 'open');
    assert.equal(second.incident.occurrences, 2);
    assert.equal(second.incident.consecutiveSeen, 2);
    assert.equal(second.incident.absentScans, 0);
    assert.equal(second.incident.lastSeenAt, at(1).toISOString());
    assert.equal(second.incident.firstSeenAt, T0.toISOString());
    assert.equal(second.incident.detail, '第三次也失败');
    assert.deepEqual(second.incident.evidence, { taskId: 8 });

    const rows = get<{ n: number }>('SELECT COUNT(*) AS n FROM ops_incidents');
    assert.equal(Number(rows?.n), 1);
    const detected = listIncidentEvents(first.incident.id).filter(
      (event) => event.kind === 'detected',
    );
    assert.equal(detected.length, 1);
  });
});

test('101 markAbsent：缺席计数 +1、连续命中清零，随后 upsert 恢复', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    const absent = markAbsent(created.incident.id, at(1));
    assert.ok(absent);
    assert.equal(absent.consecutiveSeen, 0);
    assert.equal(absent.absentScans, 1);
    assert.equal(absent.status, 'open');
    assert.equal(absent.updatedAt, at(1).toISOString());

    const secondAbsent = markAbsent(created.incident.id, at(2));
    assert.equal(secondAbsent?.absentScans, 2);

    const restored = upsertFinding(makeFinding(), at(3));
    assert.equal(restored.incident.consecutiveSeen, 1);
    assert.equal(restored.incident.absentScans, 0);
    assert.equal(restored.incident.occurrences, 2);

    const again = upsertFinding(makeFinding(), at(4));
    assert.equal(again.incident.consecutiveSeen, 2);
    assert.equal(markAbsent(9_999, at(5)), null);
  });
});

test('101 resolved 后 upsert：重开为 open、reopen_count +1、清空结案信息', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    const resolved = resolveIncident(created.incident.id, '下载已恢复', at(1));
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, '下载已恢复');
    assert.equal(resolved.resolvedAt, at(1).toISOString());

    const reopened = upsertFinding(makeFinding(), at(2));
    assert.equal(reopened.created, false);
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.incident.status, 'open');
    assert.equal(reopened.incident.occurrences, 2);
    assert.equal(reopened.incident.consecutiveSeen, 2);
    assert.equal(reopened.incident.reopenCount, 1);
    assert.equal(reopened.incident.resolution, null);
    assert.equal(reopened.incident.resolvedAt, null);

    const kinds = listIncidentEvents(created.incident.id).map((event) => event.kind);
    assert.deepEqual(kinds, ['detected', 'reopened']);
  });
});

test('101 状态机：非法迁移 409、resolveIncident 正常结案', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    assert.throws(
      () => updateIncident(created.incident.id, 'observing', {}, at(1)),
      (error: unknown) => {
        const appError = error as { statusCode?: number; code?: string; message?: string };
        assert.equal(appError.statusCode, 409);
        assert.equal(appError.code, 'conflict');
        assert.match(String(appError.message), /不能从 open 变为 observing/);
        return true;
      },
    );
    assert.equal(canTransitionWatchdog('open', 'observing'), false);
    assert.equal(canTransitionWatchdog('open', 'fix_queued'), true);
    assert.equal(canTransitionWatchdog('resolved', 'resolved'), false);
    assert.equal(isWatchdogIncidentStatus('open'), true);
    assert.equal(isWatchdogIncidentStatus('nope'), false);
    assert.equal(isWatchdogSeverity('P0'), true);
    assert.equal(isWatchdogSeverity('P2'), false);

    const queued = updateIncident(
      created.incident.id,
      'fix_queued',
      { devJobId: null, fixAttempts: Number.NaN, settleUntil: at(60).toISOString() },
      at(1),
    );
    assert.equal(queued.status, 'fix_queued');
    assert.equal(queued.fixAttempts, 0);
    assert.equal(queued.settleUntil, at(60).toISOString());
    assert.equal(queued.updatedAt, at(1).toISOString());

    const fixed = updateIncident(
      created.incident.id,
      'fixing',
      { lastFixAt: at(2).toISOString(), devJobId: null, fixAttempts: 1 },
      at(2),
    );
    assert.equal(fixed.status, 'fixing');
    assert.equal(fixed.fixAttempts, 1);

    const resolved = resolveIncident(created.incident.id, '人工确认恢复', at(3));
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution, '人工确认恢复');
    assert.equal(resolved.resolvedAt, at(3).toISOString());

    // 人工重开（resolved → open）默认清空上次结案信息，与 upsertFinding 一致。
    const reopened = updateIncident(created.incident.id, 'open', { detail: '人工重开' }, at(4));
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.resolution, null);
    assert.equal(reopened.resolvedAt, null);

    // 显式给出的结案字段在重开时保留。
    const reResolved = resolveIncident(created.incident.id, '再次结案', at(5));
    assert.equal(reResolved.status, 'resolved');
    const explicit = updateIncident(
      created.incident.id,
      'open',
      { resolution: '保留说明', resolvedAt: at(6).toISOString() },
      at(6),
    );
    assert.equal(explicit.resolution, '保留说明');
    assert.equal(explicit.resolvedAt, at(6).toISOString());

    assert.throws(() => updateIncident(9_999, 'open', {}, at(7)), /值守异常不存在/);
  });
});

test('101 静音：只写 muted_until，不改状态', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    const muted = setIncidentMutedUntil(created.incident.id, at(120).toISOString(), at(1));
    assert.equal(muted.mutedUntil, at(120).toISOString());
    assert.equal(muted.status, 'open');
    assert.equal(muted.updatedAt, at(1).toISOString());

    const cleared = setIncidentMutedUntil(created.incident.id, null, at(2));
    assert.equal(cleared.mutedUntil, null);
    assert.equal(cleared.status, 'open');
  });
});

test('101 evidence：坏 JSON 读为 {}，超大 evidence 截断', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    run('UPDATE ops_incidents SET evidence_json = ? WHERE id = ?', '{not json', created.incident.id);
    assert.deepEqual(getIncident(created.incident.id)?.evidence, {});

    assert.deepEqual(parseEvidence(null), {});
    assert.deepEqual(parseEvidence(''), {});
    assert.deepEqual(parseEvidence('[]'), {});
    assert.deepEqual(parseEvidence('"text"'), {});
    assert.deepEqual(parseEvidence('{"a":1}'), { a: 1 });

    const huge = upsertFinding(
      makeFinding({ fingerprint: 'watchdog:test:huge', evidence: { blob: 'x'.repeat(9000) } }),
      at(1),
    );
    const stored = get<{ evidence_json: string }>(
      'SELECT evidence_json FROM ops_incidents WHERE id = ?',
      huge.incident.id,
    );
    assert.equal(stored?.evidence_json, '{"truncated":true}');
    assert.deepEqual(getIncident(huge.incident.id)?.evidence, { truncated: true });

    // title/detail 防呆上限：超长截断并加省略号。
    const longText = upsertFinding(
      makeFinding({
        fingerprint: 'watchdog:test:long-text',
        title: 'T'.repeat(300),
        detail: 'D'.repeat(5000),
      }),
      at(2),
    );
    assert.equal(longText.incident.title.length, 200);
    assert.ok(longText.incident.title.endsWith('…'));
    assert.equal(longText.incident.detail.length, 4000);
    assert.ok(longText.incident.detail.endsWith('…'));
  });
});

test('101 列表与计数：分页、total、P0 排序、状态全键、since 统计', async () => {
  await withApp(() => {
    upsertFinding(makeFinding({ fingerprint: 'fp:p1', severity: 'P1', title: 'P1 旧异常' }), at(10));
    upsertFinding(
      makeFinding({
        fingerprint: 'fp:p0-old',
        severity: 'P0',
        kind: 'network',
        title: 'P0 旧异常',
      }),
      at(5),
    );
    upsertFinding(
      makeFinding({
        fingerprint: 'fp:p0-new',
        severity: 'P0',
        kind: 'network',
        title: 'P0 新异常',
      }),
      at(20),
    );

    const firstPage = listIncidents({ limit: 2 });
    assert.equal(firstPage.total, 3);
    assert.deepEqual(
      firstPage.items.map((item) => item.title),
      ['P0 新异常', 'P0 旧异常'],
    );
    assert.deepEqual(
      firstPage.items.map((item) => item.severity),
      ['P0', 'P0'],
    );

    const secondPage = listIncidents({ limit: 2, offset: 2 });
    assert.deepEqual(
      secondPage.items.map((item) => item.title),
      ['P1 旧异常'],
    );
    assert.equal(secondPage.total, 3);

    const byKind = listIncidents({ kind: 'network' });
    assert.equal(byKind.total, 2);
    assert.equal(listIncidents({ status: 'resolved' }).total, 0);
    assert.equal(listIncidents({ limit: 0 }).items.length, 1);
    // 非法分页值不能直接传给 SQLite（NaN/'abc'/Infinity 回落默认）。
    assert.equal(listIncidents({ limit: Number.NaN, offset: Number.NaN }).items.length, 3);
    assert.equal(listIncidents({ limit: Number.POSITIVE_INFINITY }).items.length, 3);
    assert.equal(listIncidents({ limit: 'abc' as unknown as number }).items.length, 3);

    const target = byKind.items[0];
    assert.ok(target);
    resolveIncident(target.id, '网络已恢复', at(30));
    assert.equal(listIncidents({ status: 'resolved' }).total, 1);

    const counts = countIncidentsByStatus();
    assert.deepEqual(Object.keys(counts).sort(), [...WATCHDOG_INCIDENT_STATUSES].sort());
    assert.equal(counts.open, 2);
    assert.equal(counts.resolved, 1);
    assert.equal(countResolvedSince(at(25).toISOString()), 1);
    assert.equal(countResolvedSince(at(40).toISOString()), 0);
  });
});

test('101 级联删除：删除 incident 同时清掉事件', async () => {
  await withApp(() => {
    const created = upsertFinding(makeFinding(), T0);
    appendIncidentEvent(created.incident.id, 'note', '人工备注', { by: 'test' }, at(1));
    assert.equal(listIncidentEvents(created.incident.id).length, 2);
    assert.equal(listIncidentEvents(created.incident.id, 1).length, 1);

    // 循环 data 不抛，事件仍写入；超长 data 截断为合法 JSON。
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const circularEvent = appendIncidentEvent(
      created.incident.id,
      'note',
      '循环数据',
      circular,
      at(2),
    );
    assert.deepEqual(circularEvent.data, { unserializable: true });
    const hugeEvent = appendIncidentEvent(
      created.incident.id,
      'note',
      '大载荷',
      { blob: 'x'.repeat(9000) },
      at(3),
    );
    assert.deepEqual(hugeEvent.data, { truncated: true });
    assert.equal(listIncidentEvents(created.incident.id).length, 4);
    assert.equal(listIncidentEvents(created.incident.id, Number.NaN).length, 4);
    assert.equal(listIncidentEvents(created.incident.id, 'abc' as unknown as number).length, 4);

    run('DELETE FROM ops_incidents WHERE id = ?', created.incident.id);
    assert.equal(getIncident(created.incident.id), null);
    assert.equal(listIncidentEvents(created.incident.id).length, 0);
    const remaining = get<{ n: number }>('SELECT COUNT(*) AS n FROM ops_incident_events');
    assert.equal(Number(remaining?.n), 0);
  });
});

test('101 设置：6 个字段默认值、updateSettings 写入与读回、PUT 清除', async () => {
  await withApp(async (t) => {
    const defaults = getSettings();
    assert.equal(defaults.opsWatchdogEnabled, false);
    assert.equal(defaults.opsWatchdogAutoFixEnabled, false);
    assert.equal(defaults.opsWatchdogIntervalSeconds, 120);
    assert.equal(defaults.opsWatchdogSettleMinutes, 30);
    assert.equal(defaults.opsWatchdogDailyJobLimit, 2);
    assert.equal(defaults.opsWatchdogProbeUrl, '');

    const updated = updateSettings({
      opsWatchdogEnabled: true,
      opsWatchdogAutoFixEnabled: true,
      opsWatchdogIntervalSeconds: 300,
      opsWatchdogSettleMinutes: 45,
      opsWatchdogDailyJobLimit: 4,
      opsWatchdogProbeUrl: 'https://example.com/health',
    });
    assert.equal(updated.opsWatchdogEnabled, true);
    assert.equal(updated.opsWatchdogAutoFixEnabled, true);
    assert.equal(updated.opsWatchdogIntervalSeconds, 300);
    assert.equal(updated.opsWatchdogSettleMinutes, 45);
    assert.equal(updated.opsWatchdogDailyJobLimit, 4);
    assert.equal(updated.opsWatchdogProbeUrl, 'https://example.com/health');

    resetSettingsCache();
    const reloaded = getSettings();
    assert.equal(reloaded.opsWatchdogEnabled, true);
    assert.equal(reloaded.opsWatchdogAutoFixEnabled, true);
    assert.equal(reloaded.opsWatchdogIntervalSeconds, 300);
    assert.equal(reloaded.opsWatchdogSettleMinutes, 45);
    assert.equal(reloaded.opsWatchdogDailyJobLimit, 4);
    assert.equal(reloaded.opsWatchdogProbeUrl, 'https://example.com/health');

    const response = await t.client.put('/api/settings', {
      opsWatchdogEnabled: false,
      opsWatchdogAutoFixEnabled: false,
      opsWatchdogIntervalSeconds: 180,
      opsWatchdogSettleMinutes: 20,
      opsWatchdogDailyJobLimit: 3,
      opsWatchdogProbeUrl: 'http://127.0.0.1:8080/health',
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as Record<string, unknown>;
    assert.equal(body.opsWatchdogEnabled, false);
    assert.equal(body.opsWatchdogAutoFixEnabled, false);
    assert.equal(body.opsWatchdogIntervalSeconds, 180);
    assert.equal(body.opsWatchdogSettleMinutes, 20);
    assert.equal(body.opsWatchdogDailyJobLimit, 3);
    assert.equal(body.opsWatchdogProbeUrl, 'http://127.0.0.1:8080/health');

    resetSettingsCache();
    assert.equal(getSettings().opsWatchdogIntervalSeconds, 180);

    const cleared = await t.client.put('/api/settings', { opsWatchdogProbeUrl: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body as Record<string, unknown>).opsWatchdogProbeUrl, '');
    assert.equal(getSettings().opsWatchdogProbeUrl, '');
  });
});

test('101 设置：非法 interval/URL/布尔被拒绝（服务层与 PUT 均为 400）', async () => {
  await withApp(async (t) => {
    assertAppError(() => updateSettings({ opsWatchdogIntervalSeconds: 10 }), 400, /值守间隔/);
    assertAppError(() => updateSettings({ opsWatchdogIntervalSeconds: 3601 }), 400, /值守间隔/);
    assertAppError(() => updateSettings({ opsWatchdogIntervalSeconds: 120.5 }), 400, /值守间隔/);
    assertAppError(() => updateSettings({ opsWatchdogSettleMinutes: 9 }), 400, /观察窗口/);
    assertAppError(() => updateSettings({ opsWatchdogSettleMinutes: 241 }), 400, /观察窗口/);
    assertAppError(() => updateSettings({ opsWatchdogDailyJobLimit: 0 }), 400, /每日修复任务上限/);
    assertAppError(() => updateSettings({ opsWatchdogDailyJobLimit: 1.5 }), 400, /每日修复任务上限/);
    assertAppError(
      () => updateSettings({ opsWatchdogEnabled: 'yes' as unknown as boolean }),
      400,
      /自动值守开关必须是布尔值/,
    );
    assertAppError(
      () => updateSettings({ opsWatchdogAutoFixEnabled: 1 as unknown as boolean }),
      400,
      /自动修复开关必须是布尔值/,
    );
    assertAppError(
      () => updateSettings({ opsWatchdogProbeUrl: 'ftp://example.com/health' }),
      400,
      /http\/https/,
    );
    assertAppError(
      () => updateSettings({ opsWatchdogProbeUrl: 'https://user:pass@example.com/health' }),
      400,
      /用户名或密码/,
    );
    assertAppError(
      () => updateSettings({ opsWatchdogProbeUrl: `https://example.com/${'a'.repeat(2049)}` }),
      400,
      /长度不能超过/,
    );
    assertAppError(
      () => updateSettings({ opsWatchdogProbeUrl: 'not a url' }),
      400,
      /格式不正确/,
    );

    // 合法边界值仍可写入。
    const boundary = updateSettings({
      opsWatchdogIntervalSeconds: 60,
      opsWatchdogSettleMinutes: 240,
      opsWatchdogDailyJobLimit: 5,
    });
    assert.equal(boundary.opsWatchdogIntervalSeconds, 60);
    assert.equal(boundary.opsWatchdogSettleMinutes, 240);
    assert.equal(boundary.opsWatchdogDailyJobLimit, 5);

    const badInterval = await t.client.put('/api/settings', {
      opsWatchdogIntervalSeconds: 10,
    });
    assert.equal(badInterval.status, 400, JSON.stringify(badInterval.body));
    const badBool = await t.client.put('/api/settings', { opsWatchdogEnabled: 'yes' });
    assert.equal(badBool.status, 400, JSON.stringify(badBool.body));
    const badUrl = await t.client.put('/api/settings', {
      opsWatchdogProbeUrl: 'ftp://example.com/health',
    });
    assert.equal(badUrl.status, 400, JSON.stringify(badUrl.body));
  });
});

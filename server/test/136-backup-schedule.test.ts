/**
 * 136 — daily automatic backup (gap-review R1: "备份等于零").
 *
 * Pins the five properties the slice promises, each with the failure path:
 *
 *  1. **off by default** — a disabled instance takes no backup, creates no
 *     directory and writes no backup/maintenance event;
 *  2. **once per day** — an injected `now` proves the hour gate, the "already
 *     done today" marker (read from `backups`, not memory) and that a second
 *     tick the same day changes nothing;
 *  3. **retention** — 9 → 7 keeps the newest 7 and deletes the 2 oldest, the
 *     newest is never deleted, a single backup survives any retention, and a
 *     row pointing outside the managed directory is not touched;
 *  4. **verify failure is not silent** — a bad manifest yields `degraded`, an
 *     event, the old backup intact and **no pruning** (a broken snapshot must
 *     not make room by deleting a good one);
 *  5. **same-device** — `st_dev` equality is a pure function plus a real probe;
 *     the run records a warning and keeps going.
 *
 * Run: node --test --test-concurrency=1 server/test/136-backup-schedule.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { backupSettings, loadConfig } from '../src/config.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  detectBackupSameDevice,
  pruneBackups,
  sameDeviceFromStats,
  type BackupDTO,
} from '../src/services/backup.ts';
import {
  BACKUP_WORKER_NAME,
  localDateKey,
  newestCompletedBackupAt,
  resetBackupSchedulerForTests,
  runBackupTick,
  shouldRunDailyBackup,
} from '../src/workers/backup.ts';
import { registeredWorkerNames } from '../src/workers/registry.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * A wall-clock time on the **real current day**.
 *
 * Injected dates must share the day of the real `nowIso()` that `createBackup()`
 * writes into `backups.created_at`; otherwise "already backed up today" would
 * compare two different calendar days and the schedule test would only pass on
 * the day it was written.
 */
function todayAt(hour: number, minute: number): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
}

interface BackupRowFixture {
  id: number;
  path: string;
  created_at: string;
}

function backupRows(): BackupRowFixture[] {
  return getDb()
    .prepare('SELECT id, path, created_at FROM backups ORDER BY created_at DESC, id DESC')
    .all() as unknown as BackupRowFixture[];
}

function countEventsLike(pattern: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM events WHERE message LIKE ?')
    .get(pattern) as { n: number };
  return Number(row.n);
}

function eventSeverity(pattern: string): string | null {
  const row = getDb()
    .prepare('SELECT severity FROM events WHERE message LIKE ? ORDER BY id DESC LIMIT 1')
    .get(pattern) as { severity: string } | undefined;
  return row?.severity ?? null;
}

/** A BackupDTO-shaped value for an injected (bad) createBackup result. */
function fixtureBackupDto(options: {
  id: number;
  dir: string;
  sizeBytes: number;
  createdAt: string;
}): BackupDTO {
  return {
    id: options.id,
    path: options.dir,
    state: 'completed',
    sizeBytes: options.sizeBytes,
    createdAt: options.createdAt,
    completedAt: options.createdAt,
    schemaVersion: null,
    fileCount: 1,
    includesBrowserProfile: false,
    notes: 'fixture',
  };
}

/** Create a backup directory with a manifest + snapshot bytes (no `createBackup`). */
async function seedBackupDir(root: string, name: string): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'app.db'), `snapshot-${name}`, 'utf8');
  await writeFile(
    path.join(dir, 'manifest.json'),
    `${JSON.stringify({ format: 'drama-tracker-backup', formatVersion: 1, files: [] }, null, 2)}\n`,
    'utf8',
  );
  return dir;
}

function insertBackupRow(dir: string, createdAt: string): number {
  const result = run(
    `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
     VALUES (?, ?, 'completed', 32, '{}', NULL, ?, ?)`,
    `backup:fixture:${path.basename(dir)}`,
    dir,
    createdAt,
    createdAt,
  );
  return Number(result.lastInsertRowid);
}

/** Run `body` with `APP_BACKUP_ENABLED` temporarily set, restoring the previous value. */
async function withBackupEnabled<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.APP_BACKUP_ENABLED;
  process.env.APP_BACKUP_ENABLED = '1';
  resetBackupSchedulerForTests();
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.APP_BACKUP_ENABLED;
    else process.env.APP_BACKUP_ENABLED = previous;
  }
}

function backupsDirOf(t: TestApp): string {
  return path.join(t.dataDir, 'backups');
}

/* ------------------------------------------------------------------ */
/* 1. off by default                                                  */
/* ------------------------------------------------------------------ */

test('136: 默认关闭——不建目录、不写 backups 行、不记备份/维护事件', async () => {
  const previous = process.env.APP_BACKUP_ENABLED;
  delete process.env.APP_BACKUP_ENABLED;
  resetBackupSchedulerForTests();
  const t = await createTestApp();
  try {
    assert.ok(
      registeredWorkerNames().includes(BACKUP_WORKER_NAME),
      `backup worker 必须已注册：${registeredWorkerNames().join(',')}`,
    );
    assert.equal(t.config.backupEnabled, false, '默认必须是 disabled');

    // Several consecutive ticks across the whole morning, i.e. what the real
    // worker loop does once per cadence: every one must be a no-op.
    for (const at of [todayAt(3, 0), todayAt(4, 31), todayAt(5, 0), todayAt(23, 59)]) {
      const tick = await runBackupTick({ now: at });
      assert.equal(tick.enabled, false);
      assert.equal(tick.reason, 'disabled');
      assert.equal(tick.ran, false);
      assert.equal(tick.backupId, null);
    }

    assert.equal(backupRows().length, 0, '关闭时不得写 backups 行');
    assert.equal(existsSync(backupsDirOf(t)), false, '关闭时不得创建备份目录');
    const events = getDb()
      .prepare("SELECT COUNT(*) AS n FROM events WHERE category IN ('backup', 'maintenance')")
      .get() as { n: number };
    assert.equal(Number(events.n), 0, '关闭时不得写备份/维护事件');
  } finally {
    await t.close();
    if (previous === undefined) delete process.env.APP_BACKUP_ENABLED;
    else process.env.APP_BACKUP_ENABLED = previous;
  }
});

/* ------------------------------------------------------------------ */
/* 2. schedule: hour gate + once per day                              */
/* ------------------------------------------------------------------ */

test('136: 未到点不跑；到点跑一次；同一天第二次 tick 跳过', async () => {
  await withBackupEnabled(async () => {
    const t = await createTestApp();
    try {
      assert.equal(t.config.backupEnabled, true);

      // 03:00 — before the default 04:30 gate.
      const early = await runBackupTick({ now: todayAt(3, 0) });
      assert.equal(early.reason, 'not_due');
      assert.equal(early.ran, false);
      assert.equal(backupRows().length, 0);
      assert.equal(existsSync(backupsDirOf(t)), false);

      // 04:31 — due, runs for real (VACUUM INTO + manifest + verify).
      const first = await runBackupTick({ now: todayAt(4, 31) });
      assert.equal(first.reason, 'backed_up', JSON.stringify(first));
      assert.equal(first.ran, true);
      assert.equal(first.degraded, false);
      assert.equal(first.verifyOk, true, '自动备份必须校验通过');
      assert.ok(first.backupId !== null && first.backupId > 0);
      assert.equal(backupRows().length, 1);
      const dirs = await readdir(backupsDirOf(t));
      assert.equal(dirs.length, 1, dirs.join(','));
      assert.match(dirs[0] ?? '', /^bk-/);
      assert.equal(countEventsLike('backup.auto.completed%'), 1);
      assert.ok(newestCompletedBackupAt() !== null, '日标记来自 backups 表');

      // 06:00 the same day — the durable marker suppresses the second run.
      const second = await runBackupTick({ now: todayAt(6, 0) });
      assert.equal(second.reason, 'already_today', JSON.stringify(second));
      assert.equal(second.ran, false);
      assert.equal(backupRows().length, 1, '同一天不得产生第二份备份');
      assert.equal((await readdir(backupsDirOf(t))).length, 1);
      assert.equal(countEventsLike('backup.auto.completed%'), 1, '不得重复记事件');
    } finally {
      await t.close();
    }
  });
});

test('136: shouldRunDailyBackup 纯函数（时区/垃圾时间戳）', () => {
  assert.equal(localDateKey(new Date(2026, 11, 12, 0, 5)), '2026-12-12');
  assert.equal(localDateKey(new Date('not-a-date')), null);

  const before = new Date(2026, 11, 12, 4, 29);
  assert.deepEqual(shouldRunDailyBackup({ now: before, hour: 4, minute: 30, lastSuccessAt: null }), {
    due: false,
    reason: 'before_scheduled_time',
  });

  const atGate = new Date(2026, 11, 12, 4, 30);
  assert.deepEqual(shouldRunDailyBackup({ now: atGate, hour: 4, minute: 30, lastSuccessAt: null }), {
    due: true,
    reason: 'due',
  });

  const yesterday = new Date(2026, 11, 11, 4, 31).toISOString();
  assert.equal(
    shouldRunDailyBackup({ now: atGate, hour: 4, minute: 30, lastSuccessAt: yesterday }).due,
    true,
    '昨天的备份不得阻塞今天',
  );

  const earlierToday = new Date(2026, 11, 12, 0, 10).toISOString();
  assert.equal(
    shouldRunDailyBackup({ now: atGate, hour: 4, minute: 30, lastSuccessAt: earlierToday }).reason,
    'already_today',
    '当天已有备份（无论谁触发）即视为已跑',
  );

  assert.equal(
    shouldRunDailyBackup({ now: atGate, hour: 4, minute: 30, lastSuccessAt: 'garbage' }).due,
    true,
    '不可解析的时间戳不得吞掉当天的备份',
  );
});

/* ------------------------------------------------------------------ */
/* 3. retention                                                       */
/* ------------------------------------------------------------------ */

test('136: 保留策略 9 份→保留 7 删最旧 2；只剩 1 份时永不删除', async () => {
  resetBackupSchedulerForTests();
  const t = await createTestApp();
  try {
    const root = backupsDirOf(t);
    const ids: number[] = [];
    for (let index = 1; index <= 9; index += 1) {
      const dir = await seedBackupDir(root, `bk-seed-${index}`);
      const createdAt = new Date(Date.UTC(2026, 0, index, 0, 0, 0)).toISOString();
      ids.push(insertBackupRow(dir, createdAt));
    }
    assert.equal(backupRows().length, 9);

    const result = await pruneBackups({ retention: 7, root });
    assert.equal(result.retention, 7);
    assert.equal(result.deleted.length, 2, JSON.stringify(result));
    assert.deepEqual(
      result.deleted.map((entry) => entry.id).sort((a, b) => a - b),
      [ids[0], ids[1]].sort((a, b) => a - b),
      '必须删最旧的两份',
    );
    assert.equal(backupRows().length, 7);
    assert.equal(existsSync(path.join(root, 'bk-seed-1')), false);
    assert.equal(existsSync(path.join(root, 'bk-seed-2')), false);
    for (let index = 3; index <= 9; index += 1) {
      assert.equal(existsSync(path.join(root, `bk-seed-${index}`)), true, `bk-seed-${index} 必须保留`);
    }

    // Idempotent: a second sweep inside the window deletes nothing.
    const again = await pruneBackups({ retention: 7, root });
    assert.equal(again.deleted.length, 0);
    assert.equal(backupRows().length, 7);

    // Exactly one backup left → "keep at least one" outranks the retention cap.
    getDb().prepare('DELETE FROM backups').run();
    for (const entry of await readdir(root)) {
      await rm(path.join(root, entry), { recursive: true, force: true });
    }
    const onlyDir = await seedBackupDir(root, 'bk-only');
    const onlyId = insertBackupRow(onlyDir, new Date(Date.UTC(2026, 2, 1)).toISOString());
    const single = await pruneBackups({ retention: 7, root });
    assert.equal(single.deleted.length, 0, '只剩一份时不得删除');
    assert.deepEqual(single.kept, [onlyId]);
    assert.equal(existsSync(onlyDir), true);

    // Even a nonsensical retention cannot delete the newest snapshot.
    const clamped = await pruneBackups({ retention: 0, root });
    assert.equal(clamped.retention, 1);
    assert.equal(clamped.deleted.length, 0);
    assert.equal(backupRows().length, 1);
  } finally {
    await t.close();
  }
});

test('136: 保留策略只动备份目录内的路径（越界一律跳过）', async () => {
  resetBackupSchedulerForTests();
  const t = await createTestApp();
  try {
    const root = backupsDirOf(t);
    const foreignParent = path.join(t.dataDir, 'elsewhere');
    const foreign = await seedBackupDir(foreignParent, 'bk-foreign');
    const foreignId = insertBackupRow(foreign, new Date(Date.UTC(2026, 0, 1)).toISOString());

    const kept = await seedBackupDir(root, 'bk-inside');
    const keptId = insertBackupRow(kept, new Date(Date.UTC(2026, 0, 2)).toISOString());

    const result = await pruneBackups({ retention: 1, root });
    assert.equal(result.deleted.length, 0, JSON.stringify(result));
    assert.deepEqual(result.kept, [keptId]);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.id, foreignId);
    assert.equal(result.skipped[0]?.reason, 'outside_backup_root');
    assert.equal(existsSync(foreign), true, '备份目录之外的路径不得被删除');
    assert.equal(existsSync(kept), true);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. a failed verification must not delete old backups               */
/* ------------------------------------------------------------------ */

test('136: 校验失败 → degraded 事件、旧备份保留、本次不剪枝', async () => {
  await withBackupEnabled(async () => {
    const t = await createTestApp();
    try {
      const root = backupsDirOf(t);
      // An older, healthy backup that retention must not be allowed to remove.
      // Dated two days back on purpose: a backup created "today" would satisfy
      // the once-per-day marker and the tick would never run.
      const olderDir = await seedBackupDir(root, 'bk-older');
      const olderId = insertBackupRow(
        olderDir,
        new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      );

      let pruneCalls = 0;
      const brokenCreate = async (): Promise<{ backup: BackupDTO; duplicate: boolean }> => {
        const dir = path.join(root, 'bk-broken');
        await mkdir(dir, { recursive: true });
        const body = Buffer.from('snapshot-bytes-that-do-not-match-the-manifest');
        await writeFile(path.join(dir, 'app.db'), body);
        const createdAt = nowIso();
        const manifest = {
          format: 'drama-tracker-backup',
          formatVersion: 1,
          appVersion: '0.1.0',
          schemaVersion: null,
          createdAt,
          backupId: null,
          idempotencyKey: 'backup:broken',
          sourceDataDir: t.dataDir,
          database: { path: 'app.db', size: body.length, sha256: '0'.repeat(64) },
          files: [{ path: 'app.db', size: body.length, sha256: '0'.repeat(64) }],
          browserProfile: {
            included: false,
            path: 'browser-profile',
            fileCount: 0,
            skipped: [],
            lockDetected: false,
            note: '',
          },
          runtime: { node: process.version, platform: process.platform, arch: process.arch, sqlite: null },
          includesMediaBytes: false,
          notes: 'tampered fixture',
          restore: { steps: [], commands: [], browserReauthHint: '' },
        };
        await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        const inserted = run(
          `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
           VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)`,
          'backup:broken',
          dir,
          body.length,
          JSON.stringify(manifest),
          'tampered fixture',
          createdAt,
          createdAt,
        );
        const id = Number(inserted.lastInsertRowid);
        return {
          backup: fixtureBackupDto({ id, dir, sizeBytes: body.length, createdAt }),
          duplicate: false,
        };
      };

      const tick = await runBackupTick({
        now: todayAt(5, 0),
        createBackup: brokenCreate,
        pruneBackups: async (options) => {
          pruneCalls += 1;
          return pruneBackups(options);
        },
      });

      assert.equal(tick.ran, true, JSON.stringify(tick));
      assert.equal(tick.reason, 'degraded');
      assert.equal(tick.degraded, true);
      assert.equal(tick.verifyOk, false, '坏 manifest 必须被真实 verifyBackup 拒绝');
      assert.equal(pruneCalls, 0, '校验失败时不得调用保留策略');
      assert.deepEqual(tick.pruned, []);
      assert.equal(existsSync(olderDir), true, '旧备份必须保留');
      assert.ok(
        backupRows().some((row) => row.id === olderId),
        '旧备份的数据库行必须保留',
      );
      assert.equal(countEventsLike('backup.auto.verify_failed%'), 1);
      assert.equal(eventSeverity('backup.auto.verify_failed%'), 'warning');
      const event = getDb()
        .prepare("SELECT data_json FROM events WHERE message LIKE 'backup.auto.verify_failed%' ORDER BY id DESC LIMIT 1")
        .get() as { data_json: string } | undefined;
      assert.equal(JSON.parse(event?.data_json ?? '{}').retainedOldBackups, true);
    } finally {
      await t.close();
    }
  });
});

test('136: 建备份抛错 → failed 事件 + 当天不再每个 tick 重试（退避）', async () => {
  await withBackupEnabled(async () => {
    const t = await createTestApp();
    try {
      let attempts = 0;
      const failing = async (): Promise<{ backup: BackupDTO; duplicate: boolean }> => {
        attempts += 1;
        throw new Error('ENOSPC: no space left on device');
      };
      const first = await runBackupTick({ now: todayAt(5, 0), createBackup: failing });
      assert.equal(first.reason, 'failed');
      assert.equal(first.ran, true);
      assert.match(first.error ?? '', /ENOSPC/);
      assert.equal(countEventsLike('backup.auto.failed%'), 1);

      const second = await runBackupTick({ now: todayAt(5, 1), createBackup: failing });
      assert.equal(second.reason, 'backoff', '失败后必须退避，不能每个 tick 重试');
      assert.equal(attempts, 1);
    } finally {
      await t.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 5. same-device probe                                               */
/* ------------------------------------------------------------------ */

test('136: 同盘检测——st_dev 纯函数 + 真实探测 + 运行期 warning', async () => {
  assert.equal(sameDeviceFromStats({ dev: 66305 }, { dev: 66305 }), true);
  assert.equal(sameDeviceFromStats({ dev: 66305 }, { dev: 66306 }), false);
  assert.equal(sameDeviceFromStats(null, { dev: 1 }), false);
  assert.equal(sameDeviceFromStats({ dev: 1 }, undefined), false);
  assert.equal(sameDeviceFromStats({ dev: 5n }, { dev: 5 }), true, 'bigint 与 number 的同一设备必须相等');

  await withBackupEnabled(async () => {
    const t = await createTestApp();
    try {
      const root = backupsDirOf(t);
      await mkdir(root, { recursive: true });
      const probe = await detectBackupSameDevice({ dataDir: t.dataDir });
      assert.equal(probe.reason, null, JSON.stringify(probe));
      assert.equal(probe.sameDevice, true, '测试数据目录与备份目录在同一设备');
      assert.equal(probe.backupDevice, probe.databaseDevice);

      const tick = await runBackupTick({ now: todayAt(4, 31) });
      assert.equal(tick.reason, 'backed_up', JSON.stringify(tick));
      assert.equal(tick.sameDevice, true);
      assert.equal(countEventsLike('backup.auto.same_device%'), 1);
      assert.equal(eventSeverity('backup.auto.same_device%'), 'warning');
      assert.equal(tick.degraded, false, '同盘告警不得阻断备份');
    } finally {
      await t.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 6. config wiring (env only — DB settings belong to slice 3)         */
/* ------------------------------------------------------------------ */

test('136: 备份配置走环境变量，默认值与越界值都有确定结果', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'backup-config-'));
  const backupDirOverride = await mkdtemp(path.join(tmpdir(), 'backup-dir-'));
  const keys = [
    'APP_BACKUP_ENABLED',
    'APP_BACKUP_DIR',
    'APP_BACKUP_RETENTION',
    'APP_BACKUP_HOUR',
    'APP_BACKUP_MINUTE',
  ] as const;
  const saved = new Map<string, string | undefined>(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const defaults = loadConfig({ dataDir });
    assert.equal(defaults.backupEnabled, false, '默认禁用');
    assert.equal(defaults.backupRetention, 7);
    assert.equal(defaults.backupHour, 4);
    assert.equal(defaults.backupMinute, 30);
    assert.equal(defaults.backupDir, path.join(dataDir, 'backups'));
    assert.deepEqual(backupSettings(defaults), {
      enabled: false,
      dir: path.join(dataDir, 'backups'),
      retention: 7,
      hour: 4,
      minute: 30,
    });

    process.env.APP_BACKUP_ENABLED = '1';
    process.env.APP_BACKUP_DIR = backupDirOverride;
    process.env.APP_BACKUP_RETENTION = '3';
    process.env.APP_BACKUP_HOUR = '2';
    process.env.APP_BACKUP_MINUTE = '5';
    const custom = loadConfig({ dataDir });
    assert.equal(custom.backupEnabled, true);
    assert.equal(custom.backupDir, path.resolve(backupDirOverride));
    assert.equal(custom.backupRetention, 3);
    assert.equal(custom.backupHour, 2);
    assert.equal(custom.backupMinute, 5);

    // Out-of-range and unparsable values are clamped / defaulted, never crash.
    process.env.APP_BACKUP_RETENTION = '0';
    process.env.APP_BACKUP_HOUR = '99';
    process.env.APP_BACKUP_MINUTE = '-5';
    const clamped = loadConfig({ dataDir });
    assert.deepEqual(
      {
        retention: clamped.backupRetention,
        hour: clamped.backupHour,
        minute: clamped.backupMinute,
      },
      { retention: 1, hour: 23, minute: 0 },
    );

    process.env.APP_BACKUP_RETENTION = 'abc';
    process.env.APP_BACKUP_HOUR = 'abc';
    process.env.APP_BACKUP_MINUTE = 'abc';
    const fallback = loadConfig({ dataDir });
    assert.deepEqual(
      {
        retention: fallback.backupRetention,
        hour: fallback.backupHour,
        minute: fallback.backupMinute,
      },
      { retention: 7, hour: 4, minute: 30 },
    );

    // `backupSettings()` fills the defaults for a config literal without them.
    const literal = { ...loadConfig({ dataDir }) };
    delete literal.backupEnabled;
    delete literal.backupRetention;
    delete literal.backupHour;
    delete literal.backupMinute;
    delete literal.backupDir;
    assert.deepEqual(backupSettings(literal), {
      enabled: false,
      dir: path.join(dataDir, 'backups'),
      retention: 7,
      hour: 4,
      minute: 30,
    });
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dataDir, { recursive: true, force: true });
    await rm(backupDirOverride, { recursive: true, force: true });
  }
});

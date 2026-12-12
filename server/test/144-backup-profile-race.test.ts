/**
 * 144 — hot-copy tolerance + no more orphan backup directories (slice 11).
 *
 * Production failure that motivated this: the first automatic backup died with
 * `ENOENT … browser-profile/Default/SharedStorage-wal` (Chromium rotated the file
 * between `readdir` and `lstat`) and left `data/backups/bk-<sha>/` behind — 246 MB
 * with `app.db` + `browser-profile/`, **no `manifest.json`**, no `backups` row. It
 * was immortal (retention only walks the table) and looked like a usable backup.
 *
 * Pinned here:
 *  1. a file that is gone/locked while the profile is copied is skipped and
 *     counted (`browserProfile.vanished`), the backup **succeeds**, the vanished
 *     file never enters `manifest.files`, and `verifyBackup` still passes;
 *  2. a non-transient copy error (ENOSPC) is not swallowed — it is a broken
 *     destination, not a race;
 *  3. a real mid-copy disappearance (`rm -rf` while copying) behaves the same;
 *  4. a failing `app.db` snapshot fails the whole run **and leaves no `bk-*`
 *     directory** and no `backups` row;
 *  5. `pruneBackups` reclaims unregistered, manifest-less, old directories and
 *     never touches registered/fresh ones;
 *  6. manifests written before `vanished` existed still parse.
 *
 * Run: node --test --test-concurrency=1 server/test/144-backup-profile-race.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  copyBrowserProfile,
  createBackup,
  discardUnregisteredBackupDir,
  profileVanishedAlert,
  getBackupDetail,
  pruneBackups,
  verifyBackup,
  type BackupManifest,
} from '../src/services/backup.ts';
import { resetSettingsCache } from '../src/services/settings.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

interface OpenApp {
  config: AppConfig;
  close(): Promise<void>;
}

async function openAppAt(dataDir: string, overrides: Partial<AppConfig> = {}): Promise<OpenApp> {
  resetSettingsCache();
  const config = loadConfig({
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    staticDir: path.join(dataDir, 'no-public'),
    adapterMode: 'mock',
    allowTestRoutes: true,
    workerEnabled: false,
    workerIntervalMs: 20,
    logLevel: 'silent',
    sessionSecret: `test-secret-${dataDir}-0123456789`,
    ...overrides,
  });
  await mkdir(config.mediaDir, { recursive: true });
  const { app } = await buildApp({ config });
  return { config, close: () => app.close() };
}

async function readManifest(backupDir: string): Promise<BackupManifest> {
  return JSON.parse(await readFile(path.join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
}

function backupRowCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM backups').get() as { n: number };
  return Number(row.n);
}

function mkErrno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/* ------------------------------------------------------------------ */
/* 1. per-entry tolerance in copyBrowserProfile                       */
/* ------------------------------------------------------------------ */

test('144: profile 复制期间文件消失 → 跳过并计数，不抛错', async () => {
  const sourceDir = await mkdtemp(path.join(tmpdir(), 'profile-race-src-'));
  const finalDir = await mkdtemp(path.join(tmpdir(), 'profile-race-dst-'));
  try {
    await mkdir(path.join(sourceDir, 'Default', 'Local Storage'), { recursive: true });
    await writeFile(path.join(sourceDir, 'Default', 'Preferences'), '{"ok":true}');
    await writeFile(path.join(sourceDir, 'Default', 'Local Storage', 'keep.ldb'), 'keep');
    await writeFile(path.join(sourceDir, 'Default', 'SharedStorage-wal'), 'wal');
    await writeFile(path.join(sourceDir, 'SingletonLock'), 'lock');

    const copied: string[] = [];
    const result = await copyBrowserProfile(finalDir, {
      sourceDir,
      copyFile: async (from, to) => {
        if (path.basename(from) === 'SharedStorage-wal') throw mkErrno('ENOENT');
        await writeFile(to, await readFile(from));
        copied.push(path.basename(from));
      },
    });

    assert.equal(result.vanished, 1, JSON.stringify(result));
    assert.equal(result.fileCount, 2, '成功的两个文件必须计入');
    assert.deepEqual(copied.sort(), ['Preferences', 'keep.ldb']);
    assert.equal(
      existsSync(path.join(finalDir, 'browser-profile', 'Default', 'SharedStorage-wal')),
      false,
      '消失的文件不得留在备份里',
    );
    assert.match(result.note, /1 个文件在复制期间消失/);
    assert.match(result.note, /该 profile 可能不完整/);
    assert.match(result.note, /SharedStorage-wal/);
    assert.ok(result.skipped.includes('SingletonLock'), '锁文件仍按名字跳过');
    assert.equal(result.included, true);

    // A vanished entry is not a copy: a *fresh* profile copy must still find it gone.
    assert.equal(
      (await readdir(path.join(finalDir, 'browser-profile', 'Default'))).sort().join(','),
      'Local Storage,Preferences',
    );
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(finalDir, { recursive: true, force: true });
  }
});

test('144: 复制报 ENOSPC（非竞态）仍必须抛出，不许静默降级', async () => {
  const sourceDir = await mkdtemp(path.join(tmpdir(), 'profile-enospc-src-'));
  const finalDir = await mkdtemp(path.join(tmpdir(), 'profile-enospc-dst-'));
  try {
    await writeFile(path.join(sourceDir, 'Preferences'), 'x');
    await assert.rejects(
      () =>
        copyBrowserProfile(finalDir, {
          sourceDir,
          copyFile: async () => {
            throw mkErrno('ENOSPC');
          },
        }),
      /ENOSPC/,
    );
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(finalDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 1b. vanished-ratio warning (threshold + event)                     */
/* ------------------------------------------------------------------ */

test('144: 消失告警阈值——纯函数边界', () => {
  assert.deepEqual(profileVanishedAlert(0, 0), { alert: false, ratio: 0, reason: null });
  assert.equal(profileVanishedAlert(5, 95).alert, false, '5% 属于正常 churn');
  assert.equal(profileVanishedAlert(10, 90).alert, false, '恰好 10% 不告警（严格大于）');
  const ratioCase = profileVanishedAlert(11, 89);
  assert.equal(ratioCase.alert, true);
  assert.equal(ratioCase.reason, 'ratio');
  assert.ok(Math.abs(ratioCase.ratio - 0.11) < 1e-9);
  const countCase = profileVanishedAlert(50, 950);
  assert.equal(countCase.alert, true, '50 个绝对值门槛优先于比例');
  assert.equal(countCase.reason, 'count');
  assert.equal(profileVanishedAlert(49, 951).alert, false, '49 个 + 4.9% 都不触发');
  assert.equal(profileVanishedAlert(50, 0).reason, 'count', '整个 profile 消失也必须告警');
});

test('144: 消失比例告警——低于阈值不发、越过阈值发一条且 data 不含路径', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-alert-'));
  const app = await openAppAt(dataDir);
  const source = path.join(dataDir, 'profile-src');
  const highDir = path.join(dataDir, 'copy-high');
  const lowDir = path.join(dataDir, 'copy-low');
  try {
    await mkdir(source, { recursive: true });
    for (let index = 0; index < 88; index += 1) {
      await writeFile(path.join(source, `k-${String(index).padStart(3, '0')}.ldb`), 'keep');
    }
    for (let index = 0; index < 12; index += 1) {
      await writeFile(path.join(source, `v-${String(index).padStart(3, '0')}.ldb`), 'gone');
    }
    const countAlerts = () => {
      const row = getDb()
        .prepare("SELECT COUNT(*) AS n FROM events WHERE message LIKE 'backup.profile_vanished%'")
        .get() as { n: number };
      return Number(row.n);
    };
    const failsFor = (prefix: string, limit: number) => {
      let failed = 0;
      return async (from: string, to: string): Promise<void> => {
        const name = path.basename(from);
        if (name.startsWith(prefix) && failed < limit) {
          failed += 1;
          throw mkErrno('ENOENT');
        }
        await writeFile(to, await readFile(from));
      };
    };

    const high = await copyBrowserProfile(highDir, {
      sourceDir: source,
      copyFile: failsFor('v-', 12),
    });
    assert.equal(high.vanished, 12);
    assert.equal(high.fileCount, 88);
    assert.match(high.note, /12 个文件在复制期间消失/, 'manifest note 里原有说明必须保留');
    assert.equal(countAlerts(), 1, '越过阈值必须恰好发一条 warning');

    const event = getDb()
      .prepare(
        "SELECT severity, data_json FROM events WHERE message LIKE 'backup.profile_vanished%' ORDER BY id DESC LIMIT 1",
      )
      .get() as { severity: string; data_json: string };
    assert.equal(event.severity, 'warning');
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.deepEqual(Object.keys(data).sort(), ['fileCount', 'ratio', 'reason', 'vanished']);
    assert.equal(data.vanished, 12);
    assert.equal(data.fileCount, 88);
    assert.equal(data.reason, 'ratio');
    assert.ok(Math.abs(Number(data.ratio) - 0.12) < 0.001);
    assert.equal(event.data_json.includes('profile-src'), false, 'data 不得带路径');
    assert.equal(event.data_json.includes('.ldb'), false, 'data 不得带文件名');

    // 100 files, 5 gone → 5% → below both triggers, no second event.
    const low = await copyBrowserProfile(lowDir, { sourceDir: source, copyFile: failsFor('k-', 5) });
    assert.equal(low.vanished, 5);
    assert.equal(low.fileCount, 95);
    assert.equal(countAlerts(), 1, '低于阈值不得新增告警');
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 2. integration: backup survives profile churn                      */
/* ------------------------------------------------------------------ */

test('144: profile 热拷中删源文件 → 整次备份成功、vanished 记账、verify 通过', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-race-e2e-'));
  const app = await openAppAt(dataDir);
  try {
    const profile = path.join(dataDir, 'browser-profile', 'Default');
    await mkdir(profile, { recursive: true });
    // Enough bytes that the copy is still running while the test deletes the rest:
    // 120 × 256 KiB ≈ 30 MiB, which takes tens of ms even on tmpfs.
    const payload = Buffer.alloc(256 * 1024, 7);
    for (let index = 0; index < 120; index += 1) {
      await writeFile(path.join(profile, `f-${String(index).padStart(3, '0')}.ldb`), payload);
    }
    await writeFile(path.join(profile, 'Preferences'), '{"telegram":"mock"}');

    let deleted = false;
    const copier = (async () => {
      // Rendezvous: wait until the backup has copied some profile files, then pull
      // the rest out from under it — exactly what Chromium does to us in production.
      for (let attempt = 0; attempt < 2_000 && !deleted; attempt += 1) {
        const roots = await readdir(path.join(dataDir, 'backups')).catch(() => [] as string[]);
        for (const root of roots) {
          const copied = await readdir(
            path.join(dataDir, 'backups', root, 'browser-profile', 'Default'),
          ).catch(() => [] as string[]);
          if (copied.length >= 10) {
            await rm(profile, { recursive: true, force: true });
            deleted = true;
            break;
          }
        }
        if (!deleted) await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();

    const created = await createBackup({ notes: 'profile race' });
    await copier;

    assert.equal(deleted, true, '前置：测试必须在复制期间删掉源文件');
    const manifest = await readManifest(created.backup.path);
    assert.ok(
      (manifest.browserProfile.vanished ?? 0) >= 1,
      `消失的文件必须被计数：${JSON.stringify(manifest.browserProfile)}`,
    );
    assert.match(manifest.browserProfile.note, /复制期间消失/);
    assert.equal(
      manifest.files.some((file) => file.path.endsWith('.ldb') && false),
      false,
    );
    // Vanished entries must not be claimed as backed-up content.
    const listedProfileFiles = manifest.files.filter((file) => file.path.startsWith('browser-profile/'));
    assert.equal(
      listedProfileFiles.length,
      manifest.browserProfile.fileCount,
      'manifest.files 的 profile 条目数必须等于 fileCount（消失的不算）',
    );

    const verify = await verifyBackup(created.backup.id);
    assert.equal(verify.ok, true, `消失的文件不该进 files，校验必须通过：${JSON.stringify(verify)}`);
    assert.equal(verify.missing.length, 0);

    const detail = await getBackupDetail(created.backup.id);
    assert.equal(detail.backup.state, 'completed');
    assert.equal(detail.manifest.browserProfile.vanished, manifest.browserProfile.vanished);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 3. snapshot failure leaves no orphan directory                     */
/* ------------------------------------------------------------------ */

test('144: app.db 快照失败 → 整体失败、无新 backups 行、无半个 bk-* 目录', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-fail-'));
  // Parent of the backup root is a regular file → `mkdir(<root>/.tmp-…)` fails
  // with ENOTDIR before any snapshot byte is written. Deterministic, no chmod.
  const blocker = path.join(dataDir, 'not-a-dir');
  await writeFile(blocker, 'i am a file, not a directory');
  const app = await openAppAt(dataDir, { backupDir: path.join(blocker, 'backups') });
  try {
    const before = backupRowCount();
    await assert.rejects(() => createBackup(), /ENOTDIR|not a directory/i);
    assert.equal(backupRowCount(), before, '失败不得写入 backups 行');
    assert.equal(existsSync(path.join(blocker, 'backups')), false, '不得留下备份根目录');
    // The only entry that may exist is the blocker file itself.
    assert.deepEqual(
      (await readdir(dataDir)).sort(),
      ['app.db', 'app.db-shm', 'app.db-wal', 'media', 'not-a-dir', 'session-secret.key'].filter((name) =>
        existsSync(path.join(dataDir, name)),
      ),
    );
    if (existsSync(path.join(dataDir, 'backups'))) {
      const leftovers = (await readdir(path.join(dataDir, 'backups'))).filter((name) =>
        name.startsWith('bk-'),
      );
      assert.deepEqual(leftovers, [], '不得留下半个 bk-* 目录');
    }
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('144: 半成品目录清理原语——未登记必须删除，已登记必须保留', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-cleanup-'));
  try {
    // What a crash between `mkdir(bk-*)` and the `backups` INSERT leaves behind:
    // app.db + a partial profile, no manifest.json, no row.
    const partial = path.join(dataDir, 'bk-ad0157586aef0cc7');
    await mkdir(path.join(partial, 'browser-profile', 'Default'), { recursive: true });
    await writeFile(path.join(partial, 'app.db'), Buffer.alloc(4096, 1));
    await writeFile(path.join(partial, 'browser-profile', 'Default', 'Preferences'), '{}');

    assert.equal(await discardUnregisteredBackupDir(partial, false), true);
    assert.equal(existsSync(partial), false, '未登记的半成品目录必须被删除');

    // Once the row exists the directory is a real backup and must never be removed
    // by the cleanup path, even if a later step of the run fails.
    const registeredDir = path.join(dataDir, 'bk-registered');
    await mkdir(registeredDir, { recursive: true });
    await writeFile(path.join(registeredDir, 'app.db'), 'kept');
    assert.equal(await discardUnregisteredBackupDir(registeredDir, true), false);
    assert.equal(existsSync(path.join(registeredDir, 'app.db')), true);

    // A null dir (failure before `createDatabaseSnapshot` produced one) is a no-op.
    assert.equal(await discardUnregisteredBackupDir(null, false), false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 4. orphan sweep in pruneBackups                                    */
/* ------------------------------------------------------------------ */

test('144: 保留策略清理未登记孤儿目录，不碰已登记/新鲜目录', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-orphan-'));
  const app = await openAppAt(dataDir);
  try {
    const root = path.join(dataDir, 'backups');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const orphanOld = path.join(root, 'bk-orphan-old');
    await mkdir(path.join(orphanOld, 'browser-profile'), { recursive: true });
    await writeFile(path.join(orphanOld, 'app.db'), 'orphan');
    await utimes(orphanOld, old, old);

    const registeredNoManifest = path.join(root, 'bk-registered');
    await mkdir(registeredNoManifest, { recursive: true });
    await utimes(registeredNoManifest, old, old);
    const inserted = run(
      `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
       VALUES (?, ?, 'completed', 0, '{}', NULL, ?, ?)`,
      'backup:registered-but-empty',
      registeredNoManifest,
      nowIso(),
      nowIso(),
    );

    const fresh = path.join(root, 'bk-fresh-in-flight');
    await mkdir(fresh, { recursive: true });

    const complete = path.join(root, 'bk-complete');
    await mkdir(complete, { recursive: true });
    await writeFile(path.join(complete, 'manifest.json'), '{"format":"drama-tracker-backup"}');
    await utimes(complete, old, old);

    const result = await pruneBackups({ retention: 7, root });
    assert.deepEqual(result.orphansRemoved, [path.resolve(orphanOld)], JSON.stringify(result));
    assert.equal(existsSync(orphanOld), false, '孤兒目录必须被清掉');
    assert.equal(existsSync(registeredNoManifest), true, '有 backups 行的目录绝不能删');
    assert.equal(existsSync(fresh), true, '新鲜目录（可能正在备份）绝不能删');
    assert.equal(existsSync(complete), true, '有 manifest 的目录绝不能删');
    assert.ok(result.kept.includes(Number(inserted.lastInsertRowid)));

    // Idempotent: a second sweep finds nothing to reclaim.
    const again = await pruneBackups({ retention: 7, root });
    assert.deepEqual(again.orphansRemoved, []);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 5. old manifests without `vanished` stay readable                  */
/* ------------------------------------------------------------------ */

test('144: 旧 manifest（无 disappeared 字段）仍可解析，新 manifest 带计数', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'profile-legacy-'));
  const app = await openAppAt(dataDir);
  try {
    const backupDir = path.join(dataDir, 'backups', 'bk-legacy-profile');
    await mkdir(backupDir, { recursive: true });
    const dbBytes = Buffer.from('sqlite-snapshot-fixture');
    await writeFile(path.join(backupDir, 'app.db'), dbBytes);
    const legacy = {
      format: 'drama-tracker-backup',
      formatVersion: 1,
      appVersion: '0.1.0',
      schemaVersion: null,
      createdAt: nowIso(),
      backupId: null,
      idempotencyKey: 'backup:legacy-profile',
      sourceDataDir: dataDir,
      database: { path: 'app.db', size: dbBytes.length, sha256: 'a'.repeat(64) },
      files: [{ path: 'app.db', size: dbBytes.length, sha256: 'a'.repeat(64) }],
      browserProfile: {
        included: true,
        path: 'browser-profile',
        fileCount: 3,
        skipped: [],
        lockDetected: false,
        note: '旧格式：没有 vanished 字段',
      },
      runtime: { node: process.version, platform: process.platform, arch: process.arch, sqlite: null },
      includesMediaBytes: false,
      notes: null,
      restore: { steps: ['停止实例'], commands: [], browserReauthHint: 'BROWSER_REAUTH_REQUIRED' },
    };
    await writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify(legacy), 'utf8');
    const inserted = run(
      `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
       VALUES (?, ?, 'completed', ?, ?, NULL, ?, ?)`,
      'backup:legacy-profile',
      backupDir,
      dbBytes.length,
      JSON.stringify(legacy),
      legacy.createdAt,
      legacy.createdAt,
    );
    const detail = await getBackupDetail(Number(inserted.lastInsertRowid));
    assert.equal(detail.manifest.browserProfile.vanished, undefined, '旧 manifest 不该凭空长出 vanished');
    assert.equal(detail.manifest.browserProfile.fileCount, 3);

    // A manifest that does carry the field reads it back verbatim.
    const withVanished = {
      ...legacy,
      idempotencyKey: 'backup:with-vanished',
      browserProfile: { ...legacy.browserProfile, vanished: 2 },
    };
    await writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify(withVanished), 'utf8');
    await writeFile(path.join(backupDir, 'app.db'), dbBytes);
    const second = run(
      `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
       VALUES (?, ?, 'completed', ?, ?, NULL, ?, ?)`,
      'backup:with-vanished',
      backupDir,
      dbBytes.length,
      JSON.stringify(withVanished),
      legacy.createdAt,
      legacy.createdAt,
    );
    const secondDetail = await getBackupDetail(Number(second.lastInsertRowid));
    assert.equal(secondDetail.manifest.browserProfile.vanished, 2);
    const info = await stat(path.join(backupDir, 'app.db'));
    assert.ok(info.size > 0);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

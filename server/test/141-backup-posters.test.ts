/**
 * 141 — posters travel with the backup (slice 6).
 *
 * Why: `poster_assets` rows live in `app.db`, so they survive a restore, but the
 * poster bytes are files under `<dataDir>/posters/`. Before this slice a restored
 * instance answered 404 for every poster until the next metadata fetch. The
 * manifest now lists them like any other file, which is also what makes
 * `verifyBackup` and `scripts/restore-backup.mjs` cover them for free.
 *
 * Pinned here:
 *  1. with posters → copied into the backup dir, `manifest.posters` counts/size
 *     correct, entries in `manifest.files`, restore puts them back;
 *  2. without a `posters/` dir → `included:false`, the backup still succeeds;
 *  3. tampering with a poster **inside the backup** → `verifyBackup` fails on
 *     that path (proof the bytes are really inside the verification ring);
 *  4. a manifest written before this slice (no `posters` field) still parses,
 *     lists and restores — the field is additive;
 *  5. a single unreadable poster never fails the backup; it is reported in
 *     `note` and left out of `manifest.files`.
 *
 * Run: node --test --test-concurrency=1 server/test/141-backup-posters.test.ts
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso, sha256File } from '../src/lib/util.ts';
import {
  copyPosters,
  createBackup,
  getBackupDetail,
  listBackups,
  verifyBackup,
  type BackupManifest,
} from '../src/services/backup.ts';
import { resetSettingsCache } from '../src/services/settings.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

interface OpenApp {
  config: AppConfig;
  close(): Promise<void>;
}

async function openAppAt(dataDir: string): Promise<OpenApp> {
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
  });
  await mkdir(config.mediaDir, { recursive: true });
  const { app } = await buildApp({ config });
  return { config, close: () => app.close() };
}

/** `posters/<sha>.jpg` + `posters/sub/<sha>.png`, the two shapes the copy must handle. */
async function seedPosters(dataDir: string): Promise<{ flat: Buffer; nested: Buffer }> {
  const root = path.join(dataDir, 'posters');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  const flat = Buffer.alloc(4096, 7);
  flat.write('jpg-flat-fixture', 0, 'utf8');
  const nested = Buffer.alloc(2048, 9);
  nested.write('png-nested-fixture', 0, 'utf8');
  await writeFile(path.join(root, 'aaaaaaaaaaaaaaaaaaaa.jpg'), flat);
  await writeFile(path.join(root, 'sub', 'bbbbbbbbbbbbbbbbbbbb.png'), nested);
  return { flat, nested };
}

async function readManifest(backupDir: string): Promise<BackupManifest> {
  return JSON.parse(await readFile(path.join(backupDir, 'manifest.json'), 'utf8')) as BackupManifest;
}

function runScript(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: repoRoot, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}

/* ------------------------------------------------------------------ */
/* 1. posters are in the backup, in the manifest and in the restore   */
/* ------------------------------------------------------------------ */

test('141: 有海报时冷备进 backups/posters，manifest 计数正确，恢复脚本能放回去', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'posters-backup-'));
  const restoreDir = await mkdtemp(path.join(tmpdir(), 'posters-restore-'));
  const app = await openAppAt(dataDir);
  try {
    const seeded = await seedPosters(dataDir);
    const created = await createBackup({ notes: 'poster fixture' });
    const backupDir = created.backup.path;
    assert.equal(created.duplicate, false);

    // (a) the bytes are inside the backup directory
    const copiedFlat = path.join(backupDir, 'posters', 'aaaaaaaaaaaaaaaaaaaa.jpg');
    const copiedNested = path.join(backupDir, 'posters', 'sub', 'bbbbbbbbbbbbbbbbbbbb.png');
    assert.equal(existsSync(copiedFlat), true, '海报必须被冷备进备份目录');
    assert.equal(existsSync(copiedNested), true, '子目录里的海报也必须被冷备');
    assert.deepEqual(await readFile(copiedFlat), seeded.flat, '海报内容必须逐字节一致');
    assert.deepEqual(await readFile(copiedNested), seeded.nested);

    // (b) the manifest summary matches reality
    const manifest = await readManifest(backupDir);
    assert.equal(manifest.includesMediaBytes, false, '媒体字节仍不进入备份');
    assert.ok(manifest.posters, '新 manifest 必须带 posters 段');
    assert.equal(manifest.posters?.included, true);
    assert.equal(manifest.posters?.fileCount, 2);
    assert.equal(manifest.posters?.bytes, seeded.flat.length + seeded.nested.length);
    assert.match(manifest.posters?.note ?? '', /2 个文件/);

    // (c) both poster files are individual manifest entries (what verify/restore use)
    const posterEntries = manifest.files.filter((file) => file.path.startsWith('posters/'));
    assert.deepEqual(
      posterEntries.map((file) => file.path).sort(),
      ['posters/aaaaaaaaaaaaaaaaaaaa.jpg', 'posters/sub/bbbbbbbbbbbbbbbbbbbb.png'],
    );
    const flatEntry = posterEntries.find((file) => file.path.endsWith('.jpg'));
    assert.ok(flatEntry);
    assert.equal(flatEntry.size, seeded.flat.length);
    assert.equal(flatEntry.sha256, await sha256File(copiedFlat));

    // (d) restore guidance names the poster/session/media split
    assert.ok(
      manifest.restore.steps.some((step) => step.includes('海报') && step.includes('session-secret.key')),
      `restore.steps 必须说明海报随备份恢复、session-secret 不备份：${manifest.restore.steps.join(' | ')}`,
    );

    // (e) DTO still reports the full file count (db + posters)
    const listed = listBackups()[0];
    assert.equal(listed?.id, created.backup.id);
    assert.equal(listed?.fileCount, manifest.files.length);

    // (f) a real restore run puts the posters back and reports the count
    const restored = await runScript([
      'scripts/restore-backup.mjs',
      '--backup',
      backupDir,
      '--data-dir',
      restoreDir,
    ]);
    assert.equal(restored.code, 0, `${restored.stdout}\n${restored.stderr}`);
    assert.match(restored.stdout, /RESTORE_COMPLETED/);
    assert.match(restored.stdout, /postersRestored: 2/);
    assert.match(
      restored.stdout,
      new RegExp(`postersBytes: ${seeded.flat.length + seeded.nested.length}`),
    );
    assert.deepEqual(
      await readFile(path.join(restoreDir, 'posters', 'aaaaaaaaaaaaaaaaaaaa.jpg')),
      seeded.flat,
      '恢复后的海报必须与备份一致',
    );
    assert.equal(
      existsSync(path.join(restoreDir, 'posters', 'sub', 'bbbbbbbbbbbbbbbbbbbb.png')),
      true,
    );
    assert.equal(
      existsSync(path.join(restoreDir, 'session-secret.key')),
      false,
      'session-secret.key 不进备份，恢复后也不该出现（需重新登录）',
    );
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(restoreDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 2. no posters directory → included:false, backup still succeeds     */
/* ------------------------------------------------------------------ */

test('141: 没有 posters/ 目录时 included=false，备份照样成功且可校验', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'posters-none-'));
  const app = await openAppAt(dataDir);
  try {
    assert.equal(existsSync(path.join(dataDir, 'posters')), false, '前置：没有 posters 目录');
    const created = await createBackup();
    const backupDir = created.backup.path;
    assert.equal(existsSync(path.join(backupDir, 'posters')), false, '没海报就不该建空目录');
    assert.equal(existsSync(path.join(backupDir, 'app.db')), true, '备份必须成功');

    const manifest = await readManifest(backupDir);
    assert.equal(manifest.posters?.included, false);
    assert.equal(manifest.posters?.fileCount, 0);
    assert.equal(manifest.posters?.bytes, 0);
    assert.match(manifest.posters?.note ?? '', /未发现/);
    assert.ok(
      manifest.restore.steps.some((step) => step.includes('不含海报')),
      '缺失海报的恢复指引必须说清"下次抓取重建"',
    );
    assert.equal(manifest.files.some((file) => file.path.startsWith('posters/')), false);

    const verify = await verifyBackup(created.backup.id);
    assert.equal(verify.ok, true, JSON.stringify(verify));
    assert.equal(verify.mismatches.length, 0);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 3. tampering with a poster inside the backup fails verification    */
/* ------------------------------------------------------------------ */

test('141: 篡改备份里的海报 → verifyBackup 失败并指出海报路径', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'posters-tamper-'));
  const app = await openAppAt(dataDir);
  try {
    const seeded = await seedPosters(dataDir);
    const created = await createBackup();
    const backupDir = created.backup.path;
    const before = await verifyBackup(created.backup.id);
    assert.equal(before.ok, true, JSON.stringify(before));

    // Same size, different bytes: only the sha256 check can catch this.
    const tampered = Buffer.from(seeded.flat);
    tampered[0] = tampered[0] === 7 ? 8 : 7;
    await writeFile(path.join(backupDir, 'posters', 'aaaaaaaaaaaaaaaaaaaa.jpg'), tampered);

    const after = await verifyBackup(created.backup.id);
    assert.equal(after.ok, false, '海报被改后必须校验失败');
    assert.equal(after.mismatches.length, 1, JSON.stringify(after.mismatches));
    assert.equal(after.mismatches[0]?.path, 'posters/aaaaaaaaaaaaaaaaaaaa.jpg');
    assert.match(after.mismatches[0]?.reason ?? '', /SHA-256/);
    assert.equal(after.missing.length, 0);

    // Restoring the original bytes makes it pass again — the entry is not sticky.
    await writeFile(path.join(backupDir, 'posters', 'aaaaaaaaaaaaaaaaaaaa.jpg'), seeded.flat);
    const restored = await verifyBackup(created.backup.id);
    assert.equal(restored.ok, true, JSON.stringify(restored));
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 4. a pre-slice-6 manifest (no `posters` field) stays readable       */
/* ------------------------------------------------------------------ */

test('141: 旧 manifest（无 posters 字段）仍能解析、列举、校验', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'posters-legacy-'));
  const app = await openAppAt(dataDir);
  try {
    const backupDir = path.join(dataDir, 'backups', 'bk-legacy-no-posters');
    await mkdir(backupDir, { recursive: true });
    const dbBytes = Buffer.from('sqlite-snapshot-fixture');
    await writeFile(path.join(backupDir, 'app.db'), dbBytes);
    const legacyManifest = {
      format: 'drama-tracker-backup',
      formatVersion: 1,
      appVersion: '0.1.0',
      schemaVersion: null,
      createdAt: nowIso(),
      backupId: null,
      idempotencyKey: 'backup:legacy',
      sourceDataDir: dataDir,
      database: { path: 'app.db', size: dbBytes.length, sha256: await sha256File(path.join(backupDir, 'app.db')) },
      files: [
        {
          path: 'app.db',
          size: dbBytes.length,
          sha256: await sha256File(path.join(backupDir, 'app.db')),
        },
      ],
      browserProfile: {
        included: false,
        path: 'browser-profile',
        fileCount: 0,
        skipped: [],
        lockDetected: false,
        note: '未发现 browser-profile 目录',
      },
      runtime: { node: process.version, platform: process.platform, arch: process.arch, sqlite: null },
      includesMediaBytes: false,
      notes: 'legacy fixture without posters',
      restore: { steps: ['停止实例'], commands: [], browserReauthHint: 'BROWSER_REAUTH_REQUIRED' },
    };
    const manifestRaw = `${JSON.stringify(legacyManifest, null, 2)}\n`;
    await writeFile(path.join(backupDir, 'manifest.json'), manifestRaw, 'utf8');
    const inserted = run(
      `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
       VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)`,
      'backup:legacy',
      backupDir,
      dbBytes.length,
      manifestRaw,
      'legacy fixture without posters',
      legacyManifest.createdAt,
      legacyManifest.createdAt,
    );
    const backupId = Number(inserted.lastInsertRowid);

    // listBackups → rowToDto → parseManifestJson (no `posters` field, no throw)
    const dto = listBackups().find((entry) => entry.id === backupId);
    assert.ok(dto);
    assert.equal(dto?.fileCount, 1);
    assert.equal(dto?.includesBrowserProfile, false);

    // detail → loadManifest: an old manifest keeps its own restore steps verbatim
    // (self-describing wins), and the unknown posters state must not throw.
    const detail = await getBackupDetail(backupId);
    assert.equal(detail.manifest.posters, undefined, '旧 manifest 不凭空长出 posters 段');
    assert.deepEqual(detail.restore.steps, ['停止实例'], '旧 manifest 自带指引必须原样返回');

    // A manifest with no `restore` block at all still gets generated guidance,
    // and that guidance covers the "posters state unknown" case explicitly.
    // (Own directory: `loadManifest` prefers the file on disk over the row.)
    const bareDir = path.join(dataDir, 'backups', 'bk-legacy-bare');
    await mkdir(bareDir, { recursive: true });
    await writeFile(path.join(bareDir, 'app.db'), dbBytes);
    const bareManifest = { ...legacyManifest, restore: undefined, idempotencyKey: 'backup:legacy-bare' };
    const bareRaw = `${JSON.stringify(bareManifest, null, 2)}\n`;
    await writeFile(path.join(bareDir, 'manifest.json'), bareRaw, 'utf8');
    const noRestoreId = run(
      `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
       VALUES (?, ?, 'completed', ?, ?, NULL, ?, ?)`,
      'backup:legacy-no-restore',
      bareDir,
      dbBytes.length,
      bareRaw,
      legacyManifest.createdAt,
      legacyManifest.createdAt,
    );
    const fallback = await getBackupDetail(Number(noRestoreId.lastInsertRowid));
    assert.ok(fallback.restore.steps.length >= 6, JSON.stringify(fallback.restore.steps));
    assert.ok(
      fallback.restore.steps.some((step) => step.includes('海报') && step.includes('session-secret.key')),
      '生成式指引必须说明海报随备份、session-secret 与媒体不备份',
    );

    const verify = await verifyBackup(backupId);
    assert.equal(verify.ok, true, JSON.stringify(verify));

    // The restore script must not choke on the missing summary field; it falls
    // back to counting `posters/` entries, of which this legacy backup has none.
    const restoreDir = await mkdtemp(path.join(tmpdir(), 'posters-legacy-restore-'));
    try {
      const restored = await runScript([
        'scripts/restore-backup.mjs',
        '--backup',
        backupDir,
        '--data-dir',
        restoreDir,
      ]);
      assert.equal(restored.code, 0, `${restored.stdout}\n${restored.stderr}`);
      assert.match(restored.stdout, /postersRestored: 0/);
    } finally {
      await rm(restoreDir, { recursive: true, force: true });
    }
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 5. one unreadable poster never fails the copy (soft failure)        */
/* ------------------------------------------------------------------ */

test('141: 单个海报复制失败只记 note，其余照常备份', async () => {
  const sourceDir = await mkdtemp(path.join(tmpdir(), 'posters-partial-src-'));
  const finalDir = await mkdtemp(path.join(tmpdir(), 'posters-partial-dst-'));
  try {
    await mkdir(path.join(sourceDir, 'nested'), { recursive: true });
    const good = Buffer.alloc(1024, 3);
    await writeFile(path.join(sourceDir, 'good.jpg'), good);
    await writeFile(path.join(sourceDir, 'bad.png'), Buffer.alloc(512, 4));
    await writeFile(path.join(sourceDir, 'nested', 'also-good.webp'), Buffer.alloc(256, 5));

    const result = await copyPosters(finalDir, {
      sourceDir,
      copy: async (from, to) => {
        if (path.basename(from) === 'bad.png') throw new Error('EACCES: permission denied');
        await writeFile(to, await readFile(from));
      },
    });
    assert.equal(result.included, true);
    assert.equal(result.fileCount, 2, '成功的两个文件必须计入');
    assert.equal(result.bytes, good.length + 256);
    assert.match(result.note, /bad\.png/, '失败文件必须在 note 里留痕');
    assert.match(result.note, /1 个未能复制/);
    assert.deepEqual((await readdir(path.join(finalDir, 'posters'))).sort(), ['good.jpg', 'nested']);
    assert.equal(existsSync(path.join(finalDir, 'posters', 'bad.png')), false);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(finalDir, { recursive: true, force: true });
  }
});

test('141: posters 目录为空/不存在时 copyPosters 都是 included=false', async () => {
  const emptyDir = await mkdtemp(path.join(tmpdir(), 'posters-empty-'));
  const finalDir = await mkdtemp(path.join(tmpdir(), 'posters-empty-dst-'));
  try {
    const empty = await copyPosters(finalDir, { sourceDir: emptyDir });
    assert.equal(empty.included, false);
    assert.equal(empty.fileCount, 0);
    assert.match(empty.note, /为空/);

    const missing = await copyPosters(finalDir, {
      sourceDir: path.join(emptyDir, 'nope'),
    });
    assert.equal(missing.included, false);
    assert.match(missing.note, /未发现/);
    assert.equal(existsSync(path.join(finalDir, 'posters')), false, '没有海报时不建空目录');

    const info = await stat(path.join(emptyDir));
    assert.ok(info.isDirectory());
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
    await rm(finalDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 6. the automatic worker path carries posters too                    */
/* ------------------------------------------------------------------ */

test('141: 自动备份（worker tick）同样带上海报', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'posters-auto-'));
  const previous = process.env.APP_BACKUP_ENABLED;
  process.env.APP_BACKUP_ENABLED = '1';
  const app = await openAppAt(dataDir);
  try {
    const { resetBackupSchedulerForTests, runBackupTick } = await import('../src/workers/backup.ts');
    resetBackupSchedulerForTests();
    await seedPosters(dataDir);
    const now = new Date();
    const tick = await runBackupTick({
      now: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 4, 31, 0, 0),
    });
    assert.equal(tick.reason, 'backed_up', JSON.stringify(tick));
    assert.equal(tick.verifyOk, true);
    const row = getDb()
      .prepare('SELECT path FROM backups WHERE id = ?')
      .get(tick.backupId) as { path: string } | undefined;
    assert.ok(row);
    const manifest = await readManifest(row.path);
    assert.equal(manifest.posters?.included, true);
    assert.equal(manifest.posters?.fileCount, 2);
    assert.equal(
      (await readdir(path.join(row.path, 'posters'))).length >= 1,
      true,
      '自动备份目录里必须有 posters/',
    );
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.APP_BACKUP_ENABLED;
    else process.env.APP_BACKUP_ENABLED = previous;
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config.ts';
import { getDb, schemaVersion } from '../src/db/index.ts';
import {
  createAdmin,
  createSession,
  getAdminByUsername,
  getSessionAdmin,
  verifyPassword,
} from '../src/auth/store.ts';
import { resetSettingsCache } from '../src/services/settings.ts';
import { nowIso, sha256File } from '../src/lib/util.ts';

/**
 * VS09: backup / verify / restore (contract §7, plan §10).
 *
 * Evidence chain: create a consistent snapshot (VACUUM INTO) while the app is
 * running → verify hashes → detect a tampered manifest → restore the backup
 * into an empty data directory with the supported CLI → boot an app on the
 * restored directory, log in and compare business records. The media bytes are
 * intentionally not part of the backup; only the database/profile are.
 */

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

interface OpenApp {
  app: FastifyInstance;
  config: AppConfig;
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
  return { app, config };
}

interface InjectResult {
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | number | undefined>;
}

async function inject(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<InjectResult> {
  const headers: Record<string, string> = { 'x-dsh-client': 'web' };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.inject({
    method,
    url,
    headers,
    payload: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let parsed: unknown = null;
  if (response.body) {
    try {
      parsed = JSON.parse(response.body);
    } catch {
      parsed = response.body;
    }
  }
  return { status: response.statusCode, body: parsed, headers: response.headers };
}

function sessionCookie(): string {
  try {
    createAdmin('admin', 'test-password-123');
  } catch {
    /* administrator already seeded */
  }
  const { token } = createSession();
  return `drama_session=${encodeURIComponent(token)}`;
}

function mp4Buffer(size: number, seed: number): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(24, 0);
  header.write('ftyp', 4, 'ascii');
  header.write('isom', 8, 'ascii');
  header.writeUInt32BE(0x200, 12);
  header.write('isomiso2avc1mp41', 16, 'ascii');
  return Buffer.concat([header, Buffer.alloc(Math.max(0, size - 32), seed)]);
}

interface SeededInventory {
  mediaPath: string;
  mediaSha: string;
}

function seedInventory(mediaDir: string): SeededInventory {
  const db = getDb();
  const now = nowIso();
  const source = db
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
       VALUES ('tengxun4k', '4K影视剧场', 'tengxun4k', 'ready', NULL, NULL, ?, ?)`,
    )
    .run(now, now);
  const sourceId = Number(source.lastInsertRowid);
  const drama = db
    .prepare(
      `INSERT INTO dramas (title, year, total_episodes, status, poster_url, notes, created_at, updated_at)
       VALUES ('尚公主', 2026, 12, 'watching', NULL, 'vs09 fixture', ?, ?)`,
    )
    .run(now, now);
  const dramaId = Number(drama.lastInsertRowid);
  db.prepare('INSERT INTO drama_aliases (drama_id, alias, sort_order) VALUES (?, ?, 0)').run(
    dramaId,
    '尚公主',
  );
  db.prepare('INSERT INTO seasons (drama_id, number) VALUES (?, 1)').run(dramaId);
  const content = mp4Buffer(2048, 7);
  const relative = path.join('尚公主', '尚公主.E01.4K.mp4');
  const absolute = path.join(mediaDir, relative);
  const sha = sha256Of(content);
  void mkdirSyncRecursive(path.dirname(absolute));
  writeFileSyncRaw(absolute, content);
  const episodeOne = db
    .prepare('INSERT INTO episodes (drama_id, season_number, episode_number, title) VALUES (?, 1, 1, ?)')
    .run(dramaId, '第1集');
  db.prepare('INSERT INTO episodes (drama_id, season_number, episode_number, title) VALUES (?, 1, 2, ?)').run(
    dramaId,
    '第2集',
  );
  db.prepare(
    `INSERT INTO media_files (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
     VALUES (?, ?, NULL, '2160p', ?, ?, ?, 'verified', ?, ?)`,
  ).run(dramaId, Number(episodeOne.lastInsertRowid), absolute, content.length, sha, now, now);
  const subscription = db.prepare(
    `INSERT INTO subscriptions
       (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
        timezone, enabled, rule_version, last_scan_at, next_run_at, created_at, updated_at)
     VALUES (?, ?, '2160p', 1, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
  ).run(dramaId, sourceId, now, now);
  const subscriptionId = Number(subscription.lastInsertRowid);
  db.prepare(
    'INSERT INTO subscription_include (subscription_id, keyword, sort_order) VALUES (?, ?, 0)',
  ).run(subscriptionId, '#尚公主');
  db.prepare(
    'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 2)',
  ).run(subscriptionId);
  db.prepare(
    `INSERT INTO download_tasks
       (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, target_quality, state, priority,
        attempts, max_attempts, lease_owner, lease_expires_at, generation, next_retry_at, progress_bytes,
        total_bytes, error_code, error_message, result_unknown, automated, created_at, updated_at)
     VALUES ('task:vs09-fixture', 'download', NULL, ?, ?, ?, '2160p', 'completed', 0, 1, 3, NULL, NULL, 0,
             NULL, ?, ?, NULL, NULL, 0, 1, ?, ?)`,
  ).run(
    Number(episodeOne.lastInsertRowid),
    dramaId,
    path.join(mediaDir, relative),
    content.length,
    content.length,
    now,
    now,
  );
  return { mediaPath: absolute, mediaSha: sha };
}

function sha256Of(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function mkdirSyncRecursive(target: string): void {
  mkdirSync(target, { recursive: true });
}

function writeFileSyncRaw(target: string, content: Buffer): void {
  writeFileSync(target, content);
}

async function seedBrowserProfile(dataDir: string): Promise<void> {
  const profileRoot = path.join(dataDir, 'browser-profile');
  const leveldb = path.join(profileRoot, 'Default', 'Local Storage', 'leveldb');
  await mkdir(leveldb, { recursive: true });
  await writeFile(path.join(profileRoot, 'Preferences'), '{"telegram":"mock-profile"}', 'utf8');
  await writeFile(path.join(leveldb, '000001.log'), Buffer.from([1, 2, 3, 4, 5]));
  // A stale Chromium lock would be skipped by the backup, not copied.
  await writeFile(path.join(profileRoot, 'SingletonLock'), 'stale-lock', 'utf8').catch(() => undefined);
}

interface InventorySnapshot {
  schema: unknown;
  admins: unknown;
  dramas: unknown;
  dramaAliases: unknown;
  sources: unknown;
  episodes: unknown;
  subscriptions: unknown;
  subscriptionInclude: unknown;
  subscriptionMissing: unknown;
  media: unknown;
  tasks: unknown;
  settings: unknown;
  qqGroupAllowlist: unknown;
}

function inventorySnapshot(): InventorySnapshot {
  const db = getDb();
  return {
    schema: db.prepare('SELECT version FROM schema_migrations ORDER BY version').all(),
    admins: db.prepare('SELECT username, password_hash, password_salt FROM admins ORDER BY id').all(),
    dramas: db
      .prepare('SELECT id, title, year, total_episodes, status FROM dramas ORDER BY id')
      .all(),
    dramaAliases: db
      .prepare('SELECT drama_id, alias, sort_order FROM drama_aliases ORDER BY drama_id, sort_order')
      .all(),
    sources: db.prepare('SELECT id, channel_key, title, health FROM sources ORDER BY id').all(),
    episodes: db
      .prepare('SELECT drama_id, season_number, episode_number, title FROM episodes ORDER BY id')
      .all(),
    subscriptions: db
      .prepare(
        'SELECT drama_id, source_id, enabled, quality_pref, start_episode FROM subscriptions ORDER BY id',
      )
      .all(),
    subscriptionInclude: db
      .prepare(
        'SELECT subscription_id, keyword, sort_order FROM subscription_include ORDER BY subscription_id, sort_order',
      )
      .all(),
    subscriptionMissing: db
      .prepare(
        'SELECT subscription_id, season, episode FROM subscription_missing ORDER BY subscription_id, season, episode',
      )
      .all(),
    media: db
      .prepare('SELECT path, size_bytes, sha256, verify_state, quality FROM media_files ORDER BY id')
      .all(),
    tasks: db
      .prepare('SELECT idempotency_key, state, target_path, automated, attempts FROM download_tasks ORDER BY id')
      .all(),
    settings: db.prepare('SELECT key, value FROM app_settings ORDER BY key').all(),
    qqGroupAllowlist: db
      .prepare('SELECT group_openid, sort_order FROM qq_group_allowlist ORDER BY sort_order, group_openid')
      .all(),
  };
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

/** Login through the real route when VS01 is present, else verify the store directly. */
async function assertLoginWorks(app: FastifyInstance): Promise<'http' | 'store-fallback'> {
  const response = await inject(app, 'POST', '/api/auth/login', {
    body: { username: 'admin', password: 'test-password-123' },
  });
  if (response.status === 404) {
    const admin = getAdminByUsername('admin');
    assert.ok(admin, 'admin row must survive restore');
    assert.equal(admin.username, 'admin');
    assert.equal(verifyPassword('test-password-123', admin.passwordHash, admin.passwordSalt), true);
    const session = createSession();
    assert.ok(getSessionAdmin(session.token), 'restored session store must authenticate');
    return 'store-fallback';
  }
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const body = response.body as { admin?: { username?: string } };
  assert.equal(body.admin?.username, 'admin');
  return 'http';
}

interface BackupBody {
  backup: {
    id: number;
    path: string;
    state: string;
    sizeBytes: number;
    schemaVersion: string | null;
    fileCount: number;
    includesBrowserProfile: boolean;
    duplicate: boolean;
  };
  maintenance: { active: boolean };
}

interface VerifyBody {
  ok: boolean;
  checked: number;
  mismatches: { path: string; reason: string }[];
  missing: string[];
}

interface ManifestShape {
  format: string;
  formatVersion: number;
  schemaVersion: string;
  files: { path: string; size: number; sha256: string }[];
  database: { path: string; sha256: string; size: number };
  browserProfile: { included: boolean; fileCount: number; skipped: string[]; lockDetected: boolean };
  restore: { steps: string[]; commands: string[]; browserReauthHint: string };
  runtime: { arch: string; platform: string; node: string };
  includesMediaBytes: boolean;
}

test('backup, verify, tamper detection and restore into an empty data directory', async () => {
  const sourceDir = await mkdtemp(path.join(tmpdir(), 'backup-source-'));
  const restoreDir = await mkdtemp(path.join(tmpdir(), 'backup-restore-'));
  const occupiedDir = await mkdtemp(path.join(tmpdir(), 'backup-occupied-'));
  try {
    let backupPath = '';
    let backupId = 0;
    let snapshot: InventorySnapshot;
    let manifestRaw = '';

    // ---- 1) backup + verify while the source app is running -----------------
    const source = await openAppAt(sourceDir);
    const cookie = sessionCookie();
    try {
      const seeded = seedInventory(source.config.mediaDir);
      assert.equal(await sha256File(seeded.mediaPath), seeded.mediaSha);
      await seedBrowserProfile(sourceDir);
      snapshot = inventorySnapshot();

      const created = await inject(source.app, 'POST', '/api/backup', {
        cookie,
        body: { notes: 'vs09 controlled test' },
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const createdBody = created.body as BackupBody;
      assert.equal(createdBody.backup.duplicate, false);
      assert.equal(createdBody.backup.state, 'completed');
      assert.equal(createdBody.backup.schemaVersion, schemaVersion());
      assert.equal(createdBody.backup.includesBrowserProfile, true);
      assert.equal(createdBody.maintenance.active, false, 'maintenance must be released');
      backupPath = createdBody.backup.path;
      backupId = createdBody.backup.id;

      const maintenanceRow = getDb()
        .prepare('SELECT active FROM maintenance_state WHERE id = 1')
        .get() as { active: number } | undefined;
      assert.equal(Number(maintenanceRow?.active ?? 0), 0);
      const maintenanceEvents = getDb()
        .prepare("SELECT COUNT(*) AS n FROM events WHERE category = 'maintenance'")
        .get() as { n: number };
      assert.ok(Number(maintenanceEvents.n) >= 2, 'maintenance enter/leave events must be recorded');

      manifestRaw = await readFile(path.join(backupPath, 'manifest.json'), 'utf8');
      const manifest = JSON.parse(manifestRaw) as ManifestShape;
      assert.equal(manifest.format, 'drama-tracker-backup');
      assert.equal(manifest.formatVersion, 1);
      assert.equal(manifest.schemaVersion, schemaVersion());
      assert.equal(manifest.includesMediaBytes, false);
      assert.equal(manifest.runtime.arch, process.arch);
      const dbFile = manifest.files.find((file) => file.path === 'app.db');
      assert.ok(dbFile, 'manifest must list the database snapshot');
      assert.equal(await sha256File(path.join(backupPath, 'app.db')), dbFile.sha256);
      assert.equal(manifest.database.sha256, dbFile.sha256);
      assert.ok(
        manifest.files.some((file) => file.path.startsWith('browser-profile/')),
        'manifest must list browser profile files',
      );
      assert.equal(manifest.browserProfile.included, true);
      assert.ok(manifest.browserProfile.skipped.includes('SingletonLock'));
      assert.ok(manifest.browserProfile.lockDetected);
      assert.ok(manifest.restore.steps.some((step) => step.includes('restore-backup.mjs')));
      assert.match(manifest.restore.browserReauthHint, /BROWSER_REAUTH_REQUIRED/);
      assert.match(manifest.restore.commands[0] ?? '', /restore-backup\.mjs/);

      const listed = await inject(source.app, 'GET', '/api/backups', { cookie });
      assert.equal(listed.status, 200);
      const listedBody = listed.body as { backups: { id: number }[] };
      assert.equal(listedBody.backups.length, 1);
      assert.equal(listedBody.backups[0]?.id, backupId);

      const detail = await inject(source.app, 'GET', `/api/backups/${backupId}`, { cookie });
      assert.equal(detail.status, 200);
      const detailBody = detail.body as { restore: { steps: string[] } };
      assert.ok(detailBody.restore.steps.length >= 4);

      const verify = await inject(source.app, 'POST', `/api/backups/${backupId}/verify`, { cookie });
      assert.equal(verify.status, 200);
      const verifyBody = verify.body as VerifyBody;
      assert.equal(verifyBody.ok, true, JSON.stringify(verifyBody));
      assert.equal(verifyBody.mismatches.length, 0);
      assert.ok(verifyBody.checked >= 3, 'database + profile files must be hashed');

      // ---- 2) tampered manifest must fail verification and restore ---------
      const tampered = JSON.parse(manifestRaw) as ManifestShape;
      const tamperedDb = tampered.files.find((file) => file.path === 'app.db');
      assert.ok(tamperedDb);
      tamperedDb.sha256 = 'f'.repeat(64);
      await writeFile(path.join(backupPath, 'manifest.json'), `${JSON.stringify(tampered, null, 2)}\n`);
      const badVerify = await inject(source.app, 'POST', `/api/backups/${backupId}/verify`, { cookie });
      assert.equal(badVerify.status, 200);
      const badBody = badVerify.body as VerifyBody;
      assert.equal(badBody.ok, false);
      assert.ok(badBody.mismatches.length >= 1);
      assert.match(badBody.mismatches[0]?.reason ?? '', /SHA-256/);

      const tamperedRestore = await runScript([
        'scripts/restore-backup.mjs',
        '--backup',
        backupPath,
        '--data-dir',
        path.join(occupiedDir, 'tampered-target'),
      ]);
      assert.notEqual(tamperedRestore.code, 0);
      assert.match(tamperedRestore.stdout + tamperedRestore.stderr, /RESTORE_VERIFY_FAILED/);

      await writeFile(path.join(backupPath, 'manifest.json'), manifestRaw);
      const verifyAgain = await inject(source.app, 'POST', `/api/backups/${backupId}/verify`, { cookie });
      assert.equal((verifyAgain.body as VerifyBody).ok, true);
    } finally {
      await source.app.close();
    }

    // ---- 3) supported restore CLI into an empty directory ----------------
    const restored = await runScript([
      'scripts/restore-backup.mjs',
      '--backup',
      backupPath,
      '--data-dir',
      restoreDir,
    ]);
    assert.equal(restored.code, 0, `${restored.stdout}\n${restored.stderr}`);
    assert.match(restored.stdout, /RESTORE_COMPLETED/);
    assert.match(restored.stdout, /RESTORE_VERIFY_OK/);
    assert.match(restored.stdout, /BROWSER_REAUTH_REQUIRED/);
    assert.match(restored.stdout, /databaseShaMatchesManifest: true/);
    assert.ok((await stat(path.join(restoreDir, 'app.db'))).size > 0);
    assert.equal(
      (await readFile(path.join(restoreDir, 'browser-profile', 'Preferences'), 'utf8')).trim(),
      '{"telegram":"mock-profile"}',
    );
    assert.ok(
      (await readdir(restoreDir)).includes('browser-profile'),
      'profile must be restored from the cold backup',
    );

    // ---- 4) the restored directory boots, logs in and has the same records
    const restoredApp = await openAppAt(restoreDir);
    try {
      const health = await inject(restoredApp.app, 'GET', '/api/health');
      assert.equal(health.status, 200);
      assert.equal((health.body as { schemaVersion: string }).schemaVersion, schemaVersion());

      const loginMode = await assertLoginWorks(restoredApp.app);
      assert.ok(loginMode === 'http' || loginMode === 'store-fallback');
      assert.deepEqual(inventorySnapshot(), snapshot, 'business records must match the source database');
    } finally {
      await restoredApp.app.close();
    }

    // ---- 5) a non-empty target is refused unless --force ------------------
    await writeFile(path.join(occupiedDir, 'keep.txt'), 'do-not-delete', 'utf8');
    await writeFile(path.join(occupiedDir, 'app.db'), 'stale-database', 'utf8');
    const refused = await runScript([
      'scripts/restore-backup.mjs',
      '--backup',
      backupPath,
      '--data-dir',
      occupiedDir,
    ]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /非空|--force/);
    assert.equal(await readFile(path.join(occupiedDir, 'keep.txt'), 'utf8'), 'do-not-delete');
    assert.equal(await readFile(path.join(occupiedDir, 'app.db'), 'utf8'), 'stale-database');

    const forced = await runScript([
      'scripts/restore-backup.mjs',
      '--backup',
      backupPath,
      '--data-dir',
      occupiedDir,
      '--force',
    ]);
    assert.equal(forced.code, 0, `${forced.stdout}\n${forced.stderr}`);
    const entries = await readdir(occupiedDir);
    assert.ok(
      entries.some((entry) => entry.startsWith('app.db.pre-restore-')),
      'existing database must be preserved aside instead of destroyed',
    );
    assert.match(forced.stdout, /RESTORE_COMPLETED/);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(restoreDir, { recursive: true, force: true });
    await rm(occupiedDir, { recursive: true, force: true });
  }
});

test('restore CLI reports usage errors without touching the target', async () => {
  const target = await mkdtemp(path.join(tmpdir(), 'restore-usage-'));
  try {
    const missingBackup = await runScript([
      'scripts/restore-backup.mjs',
      '--data-dir',
      target,
    ]);
    assert.notEqual(missingBackup.code, 0);
    assert.match(missingBackup.stdout + missingBackup.stderr, /--backup|RESTORE_FAILED/);

    const missingDir = await runScript(['scripts/restore-backup.mjs', '--backup', '999999']);
    assert.notEqual(missingDir.code, 0);
    assert.match(missingDir.stdout + missingDir.stderr, /RESTORE_FAILED/);
    assert.deepEqual(await readdir(target), []);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

import { copyFile, cp, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/index.ts';
import { getConfig } from '../runtime.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import { nowIso, sha256File, writeJsonAtomic } from '../lib/util.ts';
import { POSTERS_DIR_NAME, postersDir } from './metadata/poster.ts';

/**
 * VS09: backup, verify and restore (plan §10/§11, contract §7).
 *
 * The database snapshot is created with `VACUUM INTO`, which the SQLite docs
 * accept as a consistent snapshot of a live database (unlike copying the file
 * after a checkpoint). The browser profile is only ever a *cold* copy: the
 * maintenance marker pauses worker claiming, the manifest records whether a
 * Chromium lock file was seen, and the restore script restores into an empty
 * data directory so a second instance can never write the same profile.
 *
 * Artifacts that travel with the backup, and the ones that deliberately do not:
 *
 *  - `app.db` — the business database (snapshot, not a file copy);
 *  - `browser-profile/` — Telegram Web K session (cold copy, see above);
 *  - `posters/` — derived poster bytes. `poster_assets` rows survive a restore,
 *    so without these files a restored instance serves 404 posters until the
 *    next metadata fetch. They are read-only files with no locking concerns.
 *  - **not** included: media videos, download staging, logs, `session-secret.key`
 *    (restoring it would make every old cookie valid again on a new host — the
 *    restore path therefore expects a fresh login).
 *
 * Worker integration point: `isMaintenanceActive()` is exported from this
 * module (and reported by /api/backups) so the download worker / scheduler can
 * skip claiming while a backup or restore is running. Wiring that check into
 * `workers/*.ts` belongs to the pipeline owner; this module does not edit it.
 */

const BACKUP_FORMAT = 'drama-tracker-backup';
const BACKUP_FORMAT_VERSION = 1;
const PROFILE_DIR_NAME = 'browser-profile';
const SKIP_PROFILE_ENTRIES = new Set([
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  'DevToolsActivePort',
]);

export interface MaintenanceState {
  active: boolean;
  reason: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

export interface BackupManifestFile {
  path: string;
  size: number;
  sha256: string;
}

/**
 * What the backup holds of `<dataDir>/posters/`.
 *
 * Optional on the manifest (`posters?`) so a manifest written before this slice
 * still deserialises: `parseManifestJson` only casts, and every reader treats a
 * missing field as "not recorded", never as "included".
 */
export interface PosterCopyInfo {
  included: boolean;
  fileCount: number;
  bytes: number;
  note: string;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  appVersion: string;
  schemaVersion: string | null;
  createdAt: string;
  backupId: number | null;
  idempotencyKey: string;
  sourceDataDir: string;
  database: { path: string; size: number; sha256: string };
  files: BackupManifestFile[];
  browserProfile: {
    included: boolean;
    path: string;
    fileCount: number;
    skipped: string[];
    lockDetected: boolean;
    note: string;
  };
  /** Poster bytes carried by this backup (absent in pre-slice-6 manifests). */
  posters?: PosterCopyInfo;
  runtime: { node: string; platform: string; arch: string; sqlite: string | null };
  includesMediaBytes: boolean;
  notes: string | null;
  restore: {
    steps: string[];
    commands: string[];
    browserReauthHint: string;
  };
}

export interface BackupDTO {
  id: number;
  path: string;
  state: string;
  sizeBytes: number;
  createdAt: string;
  completedAt: string | null;
  schemaVersion: string | null;
  fileCount: number;
  includesBrowserProfile: boolean;
  notes: string | null;
  duplicate?: boolean;
}

export interface BackupVerifyResult {
  ok: boolean;
  backupId: number;
  path: string;
  checkedAt: string;
  checked: number;
  mismatches: { path: string; expectedSha256: string; actualSha256: string | null; reason: string }[];
  missing: string[];
}

interface BackupRow {
  id: number;
  idempotency_key: string;
  path: string;
  state: string;
  size_bytes: number;
  manifest_json: string;
  notes: string | null;
  created_at: string;
  completed_at: string | null;
}

interface BackupSnapshotInfo {
  idempotencyKey: string;
  dbSize: number;
  dbSha: string;
  finalDir: string;
}

function parseManifestJson(raw: string): BackupManifest | null {
  try {
    return JSON.parse(raw) as BackupManifest;
  } catch {
    return null;
  }
}

async function sha256FileOf(target: string): Promise<string> {
  return sha256File(target);
}

function sqliteVersion(): string | null {
  try {
    const row = getDb().prepare('SELECT sqlite_version() AS version').get() as
      | { version: string }
      | undefined;
    return row?.version ?? null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Maintenance marker                                                  */
/* ------------------------------------------------------------------ */

export function getMaintenanceState(): MaintenanceState {
  const row = getDb()
    .prepare('SELECT active, reason, started_at, updated_at FROM maintenance_state WHERE id = 1')
    .get() as
    | { active: number; reason: string | null; started_at: string | null; updated_at: string | null }
    | undefined;
  if (!row) {
    return { active: false, reason: null, startedAt: null, updatedAt: null };
  }
  return {
    active: Number(row.active) === 1,
    reason: row.reason,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

/** Worker/scheduler integration point: skip claiming while this is true. */
export function isMaintenanceActive(): boolean {
  return getMaintenanceState().active;
}

function setMaintenanceState(active: boolean, reason: string | null): MaintenanceState {
  const previous = getMaintenanceState();
  const now = nowIso();
  const next: MaintenanceState = {
    active,
    reason,
    startedAt: active ? now : previous.startedAt,
    updatedAt: now,
  };
  getDb()
    .prepare(
      `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         active = excluded.active,
         reason = excluded.reason,
         started_at = excluded.started_at,
         updated_at = excluded.updated_at`,
    )
    .run(next.active ? 1 : 0, next.reason, next.startedAt, next.updatedAt);
  return next;
}

function beginMaintenance(reason: string): MaintenanceState {
  const state = setMaintenanceState(true, reason);
  recordEvent({
    severity: 'warning',
    category: 'maintenance',
    refType: 'maintenance',
    refId: reason,
    message: `进入维护态：暂停后台认领（${reason === 'backup' ? '备份' : reason}）`,
    data: { reason, startedAt: state.startedAt },
  });
  return state;
}

function endMaintenance(reason: string): MaintenanceState {
  const state = setMaintenanceState(false, null);
  recordEvent({
    severity: 'info',
    category: 'maintenance',
    refType: 'maintenance',
    refId: reason,
    message: '退出维护态：后台可重新认领任务',
    data: { reason, endedAt: state.updatedAt },
  });
  return state;
}

/* ------------------------------------------------------------------ */
/* Backup creation                                                     */
/* ------------------------------------------------------------------ */

function backupRoot(): string {
  return path.resolve(getConfig().backupDir ?? path.join(getConfig().dataDir, 'backups'));
}

function profileSourceDir(): string {
  return path.resolve(
    process.env.APP_BROWSER_PROFILE_DIR ?? path.join(getConfig().dataDir, PROFILE_DIR_NAME),
  );
}

async function createDatabaseSnapshot(tempDir: string): Promise<BackupSnapshotInfo> {
  await mkdir(tempDir, { recursive: true });
  const snapshotPath = path.join(tempDir, 'app.db');
  // VACUUM INTO produces a consistent snapshot even while the database is in
  // use (SQLite backup API equivalent); copying app.db directly would be wrong.
  getDb().prepare('VACUUM INTO ?').run(snapshotPath);
  // The maintenance marker is transient state of *this* run: a restored
  // instance must not believe a backup/restore is still in progress.
  await clearTransientSnapshotState(snapshotPath);
  const info = await stat(snapshotPath);
  const dbSha = await sha256FileOf(snapshotPath);
  const idempotencyKey = `backup:${dbSha}`;
  return {
    idempotencyKey,
    dbSize: info.size,
    dbSha,
    finalDir: path.join(backupRoot(), `bk-${dbSha.slice(0, 16)}`),
  };
}

/** Removes run-scoped markers from a snapshot file (opened outside the live DB). */
async function clearTransientSnapshotState(snapshotPath: string): Promise<void> {
  const snapshot = new DatabaseSync(snapshotPath);
  try {
    snapshot.exec('PRAGMA journal_mode = DELETE');
    snapshot.prepare('DELETE FROM maintenance_state').run();
  } finally {
    snapshot.close();
  }
}

interface ProfileCopyInfo {
  included: boolean;
  fileCount: number;
  skipped: string[];
  lockDetected: boolean;
  note: string;
}

async function copyBrowserProfile(finalDir: string): Promise<ProfileCopyInfo> {
  const source = profileSourceDir();
  const skipped: string[] = [];
  let lockDetected = false;
  const baseNote =
    '冷备：仅在确认原实例 Chromium 已停止时可信；不热拷贝正在写入的 profile。恢复后浏览器授权可能仍需重新扫码。';
  let sourceExists = false;
  try {
    sourceExists = (await stat(source)).isDirectory();
  } catch {
    sourceExists = false;
  }
  if (!sourceExists) {
    return {
      included: false,
      fileCount: 0,
      skipped,
      lockDetected: false,
      note:
        '未发现 browser-profile 目录，备份不包含浏览器授权；恢复后需要在来源页重新扫码（BROWSER_REAUTH_REQUIRED）。',
    };
  }
  for (const name of SKIP_PROFILE_ENTRIES) {
    if (existsSync(path.join(source, name))) {
      lockDetected = true;
      skipped.push(name);
    }
  }
  await cp(source, path.join(finalDir, PROFILE_DIR_NAME), {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (entry) => {
      const name = path.basename(entry);
      if (SKIP_PROFILE_ENTRIES.has(name)) {
        if (!skipped.includes(name)) skipped.push(name);
        return false;
      }
      if (name === '.org.chromium.Chromium') {
        if (!skipped.includes(name)) skipped.push(name);
        return false;
      }
      return true;
    },
  });
  const fileCount = await countFiles(path.join(finalDir, PROFILE_DIR_NAME));
  return {
    included: fileCount > 0,
    fileCount,
    skipped,
    lockDetected,
    note: lockDetected
      ? `${baseNote} 检测到可能的浏览器运行锁文件（已跳过 ${skipped.join(', ')}），请确认备份时原实例已停止。`
      : baseNote,
  };
}

async function countFiles(root: string): Promise<number> {
  let count = 0;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 12) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
      } else if (entry.isFile()) {
        count += 1;
      }
    }
  }
  await walk(root, 0);
  return count;
}

async function collectBackupFiles(root: string): Promise<BackupManifestFile[]> {
  const files: BackupManifestFile[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 16) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (relative === 'manifest.json') continue;
      const info = await stat(absolute);
      files.push({ path: relative, size: info.size, sha256: await sha256FileOf(absolute) });
    }
  }
  await walk(root, 0);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Cold copy of `<dataDir>/posters/**` into `finalDir/posters/`.
 *
 * Posters are the one *derived* artifact the database keeps pointing at:
 * `poster_assets` rows travel with the `app.db` snapshot, so a restored instance
 * without the bytes answers 404 for every poster until metadata is fetched
 * again. They are content-addressed read-only files — no Chromium locks, no
 * writes — so a plain per-file copy is enough.
 *
 * Failure policy is deliberately soft, because a missing poster is cosmetic
 * while a failed backup is not:
 *  - no directory / empty directory → `included: false`, the backup still
 *    succeeds (a fresh install has no posters);
 *  - one unreadable file → recorded in `note`, the rest still copied; the
 *    skipped files never enter `manifest.files`, so `verifyBackup` keeps
 *    checking exactly what was copied and stays truthful.
 */
export async function copyPosters(
  finalDir: string,
  options: { sourceDir?: string; copy?: (source: string, destination: string) => Promise<void> } = {},
): Promise<PosterCopyInfo> {
  const source = path.resolve(options.sourceDir ?? postersDir(getConfig().dataDir));
  const target = path.join(finalDir, POSTERS_DIR_NAME);
  const copyOne = options.copy ?? ((from: string, to: string) => copyFile(from, to));

  let sourceExists = false;
  try {
    sourceExists = (await stat(source)).isDirectory();
  } catch {
    sourceExists = false;
  }
  if (!sourceExists) {
    return {
      included: false,
      fileCount: 0,
      bytes: 0,
      note: `未发现 ${POSTERS_DIR_NAME} 目录：备份不含海报（下次元数据抓取会自动重建）。`,
    };
  }

  let fileCount = 0;
  let bytes = 0;
  const failed: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 8) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      failed.push(path.relative(source, dir).split(path.sep).join('/') || '.');
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const relative = path.relative(source, absolute);
      try {
        const info = await stat(absolute);
        await mkdir(path.dirname(path.join(target, relative)), { recursive: true });
        await copyOne(absolute, path.join(target, relative));
        fileCount += 1;
        bytes += info.size;
      } catch {
        failed.push(relative.split(path.sep).join('/'));
      }
    }
  }
  await walk(source, 0);

  if (fileCount === 0 && failed.length === 0) {
    return {
      included: false,
      fileCount: 0,
      bytes: 0,
      note: `${POSTERS_DIR_NAME} 目录为空：备份不含海报（下次元数据抓取会自动重建）。`,
    };
  }
  const preview = failed.slice(0, 5).join(', ');
  return {
    included: fileCount > 0,
    fileCount,
    bytes,
    note:
      failed.length === 0
        ? `海报冷备：${fileCount} 个文件 ${bytes} 字节（只读派生文件，恢复后直接可用）。`
        : `海报冷备部分失败：${fileCount} 个文件 ${bytes} 字节已备份，${failed.length} 个未能复制（${preview}${failed.length > 5 ? ' …' : ''}）；恢复后缺失的海报会在下次元数据抓取时重建。`,
  };
}

function restoreGuidance(options: {
  backupId: number | null;
  browserProfileIncluded: boolean;
  /** `undefined` = unknown (pre-slice-6 manifest); `false` = recorded as absent. */
  postersIncluded?: boolean;
}): BackupManifest['restore'] {
  const reference = options.backupId === null ? '<id|path>' : String(options.backupId);
  const reauthHint = options.browserProfileIncluded
    ? '浏览器 profile 已冷备恢复；若跨 CPU 架构、Chromium 版本变化或本地 passcode 开启，启动后仍需重新扫码授权（BROWSER_REAUTH_REQUIRED）。'
    : '备份未包含浏览器 profile，恢复后必须在来源页重新完成 Telegram 扫码授权（BROWSER_REAUTH_REQUIRED）。';
  const postersHint =
    options.postersIncluded === false
      ? '本次备份不含海报（posters/ 为空或未发现）：恢复后海报会在下次元数据抓取时重建。'
      : '海报（posters/）随备份恢复，恢复后无需重新抓取；session-secret.key 与媒体视频不在备份内——恢复后需重新登录，并按新的媒体目录重新对账 media_files。';
  return {
    steps: [
      '停止当前实例：停止 worker 认领与调度，确认后台 Chromium 已退出（备份/恢复期间不得有第二个写入者）。',
      '确认目标数据目录为空；非空时必须显式使用 --force，脚本会先把已有 app.db 另存为 app.db.pre-restore-<时间戳>。',
      `运行恢复脚本：node scripts/restore-backup.mjs --backup ${reference} --data-dir <目标数据目录>`,
      '用备份中的管理员账号登录，核对剧集/订阅/库存/任务与文件映射，再决定是否重新启用调度。',
      reauthHint,
      postersHint,
      '确认启动对账（租约回收、archive_operations 对账、media_files 校验）完成后，再恢复自动下载。',
    ],
    commands: [
      `node scripts/restore-backup.mjs --backup ${reference} --data-dir <dataDir>`,
      'APP_DATA_DIR=<dataDir> node server/src/index.ts',
    ],
    browserReauthHint: reauthHint,
  };
}

function rowToDto(row: BackupRow): BackupDTO {
  const manifest = parseManifestJson(row.manifest_json);
  return {
    id: Number(row.id),
    path: row.path,
    state: row.state,
    sizeBytes: Number(row.size_bytes),
    createdAt: row.created_at,
    completedAt: row.completed_at,
    schemaVersion: manifest?.schemaVersion ?? null,
    fileCount: manifest?.files.length ?? 0,
    includesBrowserProfile: manifest?.browserProfile.included ?? false,
    notes: row.notes,
  };
}

export async function createBackup(
  options: { notes?: string | null } = {},
): Promise<{ backup: BackupDTO; duplicate: boolean }> {
  const config = getConfig();
  const current = getMaintenanceState();
  if (current.active) {
    throw errors.conflict('已有维护任务进行中（备份/恢复），请稍后重试', current);
  }
  const root = backupRoot();
  const tempRoot = path.join(root, `.tmp-${process.pid}-${Date.now().toString(36)}`);
  beginMaintenance('backup');
  try {
    const snapshot = await createDatabaseSnapshot(tempRoot);
    const existing = getDb()
      .prepare('SELECT * FROM backups WHERE idempotency_key = ?')
      .get(snapshot.idempotencyKey) as unknown as BackupRow | undefined;
    if (
      existing &&
      existsSync(path.join(existing.path, 'manifest.json')) &&
      existsSync(path.join(existing.path, 'app.db'))
    ) {
      return { backup: { ...rowToDto(existing), duplicate: true }, duplicate: true };
    }
    if (existing) {
      getDb().prepare('DELETE FROM backups WHERE id = ?').run(existing.id);
    }

    await rm(snapshot.finalDir, { recursive: true, force: true });
    await mkdir(snapshot.finalDir, { recursive: true });
    await rename(path.join(tempRoot, 'app.db'), path.join(snapshot.finalDir, 'app.db'));
    const profile = await copyBrowserProfile(snapshot.finalDir);
    // Posters after the profile: both are plain copies, and `collectBackupFiles`
    // below must see them so they land in `manifest.files` (that is what
    // `verifyBackup` hashes and what `restore-backup.mjs` copies back).
    const posters = await copyPosters(snapshot.finalDir);
    const files = await collectBackupFiles(snapshot.finalDir);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: process.env.npm_package_version ?? '0.1.0',
      schemaVersion: schemaVersionSafe(),
      createdAt: nowIso(),
      backupId: null,
      idempotencyKey: snapshot.idempotencyKey,
      sourceDataDir: config.dataDir,
      database: { path: 'app.db', size: snapshot.dbSize, sha256: snapshot.dbSha },
      files,
      browserProfile: {
        included: profile.included,
        path: PROFILE_DIR_NAME,
        fileCount: profile.fileCount,
        skipped: profile.skipped,
        lockDetected: profile.lockDetected,
        note: profile.note,
      },
      posters,
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        sqlite: sqliteVersion(),
      },
      includesMediaBytes: false,
      notes: options.notes ?? null,
      restore: restoreGuidance({
        backupId: null,
        browserProfileIncluded: profile.included,
        postersIncluded: posters.included,
      }),
    };

    await writeJsonAtomic(path.join(snapshot.finalDir, 'manifest.json'), manifest);
    const inserted = getDb()
      .prepare(
        `INSERT INTO backups (idempotency_key, path, state, size_bytes, manifest_json, notes, created_at, completed_at)
         VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.idempotencyKey,
        snapshot.finalDir,
        totalBytes,
        JSON.stringify(manifest),
        options.notes ?? null,
        manifest.createdAt,
        nowIso(),
      );
    const backupId = Number(inserted.lastInsertRowid);
    manifest.backupId = backupId;
    manifest.restore = restoreGuidance({
      backupId,
      browserProfileIncluded: manifest.browserProfile.included,
      postersIncluded: posters.included,
    });
    await writeJsonAtomic(path.join(snapshot.finalDir, 'manifest.json'), manifest);
    getDb()
      .prepare('UPDATE backups SET manifest_json = ? WHERE id = ?')
      .run(JSON.stringify(manifest), backupId);

    recordEvent({
      severity: 'info',
      category: 'backup',
      refType: 'backup',
      refId: backupId,
      message: `备份完成：数据库快照 ${snapshot.dbSize} 字节，profile ${profile.included ? `已冷备 ${profile.fileCount} 个文件` : '未包含'}，海报 ${posters.included ? `${posters.fileCount} 个文件` : '未包含'}`,
      data: {
        path: snapshot.finalDir,
        databaseSha256: snapshot.dbSha,
        includesBrowserProfile: profile.included,
        includesPosters: posters.included,
        posterFileCount: posters.fileCount,
        posterBytes: posters.bytes,
      },
    });

    const row = getDb().prepare('SELECT * FROM backups WHERE id = ?').get(backupId) as unknown as BackupRow;
    return { backup: { ...rowToDto(row), duplicate: false }, duplicate: false };
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    endMaintenance('backup');
  }
}

function schemaVersionSafe(): string | null {
  try {
    const row = getDb()
      .prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
      .get() as { version: string } | undefined;
    return row?.version ?? null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Query / verify                                                      */
/* ------------------------------------------------------------------ */

export function listBackups(): BackupDTO[] {
  const rows = getDb().prepare('SELECT * FROM backups ORDER BY id DESC LIMIT 100').all() as unknown as BackupRow[];
  return rows.map((row) => rowToDto(row));
}

function loadBackupRow(id: number): BackupRow {
  const row = getDb().prepare('SELECT * FROM backups WHERE id = ?').get(id) as unknown as BackupRow | undefined;
  if (!row) throw errors.notFound('备份记录不存在');
  return row;
}

async function loadManifest(row: BackupRow): Promise<BackupManifest> {
  const onDisk = path.join(row.path, 'manifest.json');
  try {
    return JSON.parse(await readFile(onDisk, 'utf8')) as BackupManifest;
  } catch {
    const embedded = parseManifestJson(row.manifest_json);
    if (!embedded) throw errors.unprocessable('备份 manifest 缺失或损坏，无法核对', { path: row.path });
    return embedded;
  }
}

export async function getBackupDetail(id: number): Promise<{
  backup: BackupDTO;
  manifest: BackupManifest;
  restore: BackupManifest['restore'];
  maintenance: MaintenanceState;
}> {
  const row = loadBackupRow(id);
  const manifest = await loadManifest(row);
  return {
    backup: rowToDto(row),
    manifest,
    restore:
      manifest.restore ??
      restoreGuidance({
        backupId: id,
        browserProfileIncluded: manifest.browserProfile?.included === true,
      }),
    maintenance: getMaintenanceState(),
  };
}

export async function verifyBackup(id: number): Promise<BackupVerifyResult> {
  const row = loadBackupRow(id);
  const manifest = await loadManifest(row);
  const mismatches: BackupVerifyResult['mismatches'] = [];
  const missing: string[] = [];
  let checked = 0;
  for (const file of manifest.files) {
    const absolute = path.join(row.path, file.path);
    let actualSize: number;
    try {
      actualSize = (await stat(absolute)).size;
    } catch {
      missing.push(file.path);
      continue;
    }
    if (actualSize !== file.size) {
      mismatches.push({
        path: file.path,
        expectedSha256: file.sha256,
        actualSha256: null,
        reason: `大小不一致：清单 ${file.size} 字节，实际 ${actualSize} 字节`,
      });
      continue;
    }
    const actualSha = await sha256FileOf(absolute);
    checked += 1;
    if (actualSha !== file.sha256) {
      mismatches.push({
        path: file.path,
        expectedSha256: file.sha256,
        actualSha256: actualSha,
        reason: 'SHA-256 与清单不一致（备份可能被修改或损坏）',
      });
    }
  }
  return {
    ok: mismatches.length === 0 && missing.length === 0 && manifest.files.length > 0,
    backupId: id,
    path: row.path,
    checkedAt: nowIso(),
    checked,
    mismatches,
    missing,
  };
}

/* ------------------------------------------------------------------ */
/* Automatic backup: location, same-device probe, retention           */
/* ------------------------------------------------------------------ */

/** The directory every managed backup lives in (`APP_BACKUP_DIR` or `<data>/backups`). */
export function backupDirectory(): string {
  return backupRoot();
}

/**
 * "Both paths live on the same filesystem" — `st_dev` equality.
 *
 * Two numbers, no IO: the worker passes the stats it already read, tests inject
 * literals. `dev` is compared as a string so a `bigint` stat (fs `{bigint:true}`
 * callers) and a plain number stat of the same filesystem agree.
 */
export function sameDeviceFromStats(
  left: { dev: number | bigint } | null | undefined,
  right: { dev: number | bigint } | null | undefined,
): boolean {
  if (!left || !right) return false;
  return String(left.dev) === String(right.dev);
}

export interface BackupDeviceProbe {
  /** `true` when the backup directory and the database are on one device. */
  sameDevice: boolean;
  backupDir: string;
  /** The business database the comparison was made against. */
  databasePath: string;
  backupDevice: string | null;
  databaseDevice: string | null;
  /** Why the probe could not conclude (`null` = both stats succeeded). */
  reason: string | null;
}

/**
 * Compare the backup directory with the **business database** (`<dataDir>/app.db`).
 *
 * A backup on the same device as the database shares its failure domain: a dead
 * disk loses the original and every snapshot at once. The result is advisory —
 * the daily run records it as a warning and still finishes; moving
 * `APP_BACKUP_DIR` to another mount is the operator's call.
 */
export async function detectBackupSameDevice(
  options: { backupDir?: string; dataDir?: string } = {},
): Promise<BackupDeviceProbe> {
  const config = getConfig();
  const backupDir = path.resolve(options.backupDir ?? backupRoot());
  const dataDir = path.resolve(options.dataDir ?? config.dataDir);
  const databasePath = path.join(dataDir, 'app.db');
  let backupStat;
  try {
    backupStat = await stat(backupDir);
  } catch {
    return {
      sameDevice: false,
      backupDir,
      databasePath,
      backupDevice: null,
      databaseDevice: null,
      reason: 'backup_dir_unreadable',
    };
  }
  let databaseStat;
  try {
    databaseStat = await stat(databasePath);
  } catch {
    // No database file yet (fresh data dir): fall back to the directory itself.
    try {
      databaseStat = await stat(dataDir);
    } catch {
      return {
        sameDevice: false,
        backupDir,
        databasePath,
        backupDevice: String(backupStat.dev),
        databaseDevice: null,
        reason: 'database_unreadable',
      };
    }
  }
  return {
    sameDevice: sameDeviceFromStats(backupStat, databaseStat),
    backupDir,
    databasePath,
    backupDevice: String(backupStat.dev),
    databaseDevice: String(databaseStat.dev),
    reason: null,
  };
}

export interface BackupPruneResult {
  /** Effective retention actually applied (clamped to `>= 1`). */
  retention: number;
  /** Ids inside the retention window — never touched. */
  kept: number[];
  deleted: { id: number; path: string; reason: 'deleted' | 'row_only_missing_dir' }[];
  /** Rows left alone, with the reason (outside the root, unexpected target, IO error). */
  skipped: { id: number; path: string; reason: string }[];
}

interface BackupPruneRow {
  id: number;
  path: string;
  created_at: string;
}

function isInside(root: string, target: string): boolean {
  return target !== root && target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Keep the newest `retention` completed backups, remove the rest.
 *
 * Safety rules, in the order they are applied per row:
 *  1. at least one backup always survives — the retention is clamped to `>= 1`
 *     and the newest row is excluded from the delete set unconditionally;
 *  2. a directory is only removed when it **exists** and resolves **inside** the
 *     managed backup root (never the root itself, never `/`, never a path a
 *     hand-edited `backups.path` points at);
 *  3. a row whose directory is already gone is removed as a row only — there is
 *     no file to lose, and leaving it behind would keep `GET /api/backups`
 *     listing phantom entries forever;
 *  4. any IO failure records the row as `skipped` instead of aborting the sweep.
 *
 * Ordering is `created_at DESC, id DESC`: `created_at` is always `nowIso()`
 * (UTC ISO-8601), so the lexicographic order is the chronological one.
 */
export async function pruneBackups(
  options: { retention?: number; root?: string } = {},
): Promise<BackupPruneResult> {
  const root = path.resolve(options.root ?? backupRoot());
  const configured = options.retention ?? getConfig().backupRetention ?? 7;
  const retention = Number.isFinite(configured) ? Math.max(1, Math.trunc(configured)) : 7;
  const rows = getDb()
    .prepare('SELECT id, path, created_at FROM backups ORDER BY created_at DESC, id DESC')
    .all() as unknown as BackupPruneRow[];

  const result: BackupPruneResult = { retention, kept: [], deleted: [], skipped: [] };
  // `Math.max(1, …)` twice: the newest row is kept even for retention <= 0.
  const keepCount = Math.min(rows.length, Math.max(1, retention));
  for (const row of rows.slice(0, keepCount)) result.kept.push(row.id);

  for (const row of rows.slice(keepCount)) {
    const target = path.resolve(row.path);
    if (!isInside(root, target)) {
      result.skipped.push({ id: row.id, path: row.path, reason: 'outside_backup_root' });
      continue;
    }
    if (!existsSync(target)) {
      getDb().prepare('DELETE FROM backups WHERE id = ?').run(row.id);
      result.deleted.push({ id: row.id, path: row.path, reason: 'row_only_missing_dir' });
      continue;
    }
    try {
      await rm(target, { recursive: true, force: false });
      getDb().prepare('DELETE FROM backups WHERE id = ?').run(row.id);
      result.deleted.push({ id: row.id, path: row.path, reason: 'deleted' });
    } catch (error) {
      result.skipped.push({
        id: row.id,
        path: row.path,
        reason: `delete_failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return result;
}

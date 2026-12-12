#!/usr/bin/env node
/**
 * VS09 restore entry point (contract §7).
 *
 *   node scripts/restore-backup.mjs --backup <id|path> --data-dir <dir> [--force]
 *                                   [--source-data-dir <dir>] [--skip-verify] [--no-profile]
 *
 * The target data directory must be empty. With --force the script preserves an
 * existing app.db as `app.db.pre-restore-<timestamp>` instead of destroying the
 * only usable copy (plan §12.3: never overwrite the only available data).
 *
 * What a backup carries: `app.db` (VACUUM INTO snapshot), `browser-profile/`
 * (cold copy) and `posters/` (derived poster bytes). Posters are restored from
 * `manifest.files` like every other entry, so an old manifest without the
 * `posters` summary field still restores them — the field is only used for the
 * summary line below. Not restored by design: `session-secret.key` (sessions are
 * invalid after a restore, log in again) and the media videos (reconcile the
 * media directory instead of copying gigabytes).
 *
 * Exit codes: 0 success, 1 verification/usage failure, 2 fatal configuration.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const SCRIPT_DIR = import.meta.dirname;
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const MARKER = 'RESTORE_COMPLETED';
const REAUTH_MARKER = 'BROWSER_REAUTH_REQUIRED';
const BACKUP_FORMAT = 'drama-tracker-backup';

const USAGE = `用法:
  node scripts/restore-backup.mjs --backup <id|path> --data-dir <dir> [选项]

选项:
  --backup, -b <id|path>      备份 ID（在源数据库 backups 表中）或备份目录路径（必填）
  --data-dir, -d <dir>        恢复目标数据目录，必须为空或配合 --force（必填）
  --force, -f                 目标目录非空时允许恢复；已有 app.db 会另存备份
  --source-data-dir <dir>     解析备份 ID 时使用的源数据目录（默认 APP_DATA_DIR 或 <repo>/data）
  --skip-verify               跳过 manifest 哈希校验（不推荐）
  --no-profile                不恢复 browser-profile（保留现有授权状态）
  --help, -h                  显示本帮助

示例:
  node scripts/restore-backup.mjs --backup 3 --data-dir ./data-restored
  node scripts/restore-backup.mjs --backup ./data/backups/bk-0123456789abcdef --data-dir D:\\drama-data --force
`;

function parseArgs(argv) {
  const args = {
    backup: null,
    dataDir: null,
    sourceDataDir: null,
    force: false,
    skipVerify: false,
    noProfile: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`参数 ${token} 缺少取值`);
      return argv[index];
    };
    switch (token) {
      case '--backup':
      case '-b':
        args.backup = next();
        break;
      case '--data-dir':
      case '-d':
        args.dataDir = next();
        break;
      case '--source-data-dir':
        args.sourceDataDir = next();
        break;
      case '--force':
      case '-f':
        args.force = true;
        break;
      case '--skip-verify':
        args.skipVerify = true;
        break;
      case '--no-profile':
        args.noProfile = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (token.startsWith('-')) throw new Error(`未知参数: ${token}`);
        if (args.backup === null) args.backup = token;
        else if (args.dataDir === null) args.dataDir = token;
        else throw new Error(`多余参数: ${token}`);
    }
  }
  return args;
}

function sha256File(target) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(target);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function fail(message, hints = []) {
  console.error(`RESTORE_FAILED: ${message}`);
  for (const hint of hints) console.error(`  - ${hint}`);
  process.exitCode = 1;
  return null;
}

function resolveBackupDir(value, sourceDataDir) {
  const candidate = path.resolve(value);
  try {
    if (statSync(candidate).isDirectory()) {
      return { dir: candidate, backupId: null, resolvedFrom: 'path' };
    }
  } catch {
    /* not a directory; try backup id */
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(
      `找不到备份目录 "${value}"；请传备份目录路径或源数据库中的备份 ID（--source-data-dir 指定源数据目录）`,
    );
  }
  const backupId = Number.parseInt(value.trim(), 10);
  const dbPath = path.join(sourceDataDir, 'app.db');
  if (!existsSync(dbPath)) {
    throw new Error(
      `无法解析备份 ID ${backupId}：源数据库不存在 (${dbPath})；请改用备份目录路径或在 --source-data-dir 指定正确位置`,
    );
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT id, path FROM backups WHERE id = ?').get(backupId);
    if (!row) throw new Error(`源数据库中没有备份 ID ${backupId}`);
    const dir = path.resolve(String(row.path));
    if (!existsSync(dir)) throw new Error(`备份记录 ID ${backupId} 指向的目录不存在: ${dir}`);
    return { dir, backupId, resolvedFrom: 'database' };
  } finally {
    db.close();
  }
}

async function verifyManifest(manifest, backupDir) {
  const checks = [];
  const mismatches = [];
  const missing = [];
  for (const file of manifest.files ?? []) {
    const absolute = path.join(backupDir, file.path);
    let actualSize;
    try {
      actualSize = (await stat(absolute)).size;
    } catch {
      missing.push(file.path);
      continue;
    }
    if (actualSize !== file.size) {
      mismatches.push(`${file.path}: 大小 ${actualSize} != 清单 ${file.size}`);
      continue;
    }
    const actualSha = await sha256File(absolute);
    checks.push(file.path);
    if (actualSha !== file.sha256) {
      mismatches.push(`${file.path}: SHA-256 ${actualSha} != 清单 ${file.sha256}`);
    }
  }
  return { checks, mismatches, missing };
}

async function isDirectoryEmpty(target) {
  try {
    const entries = await readdir(target);
    return entries.length === 0;
  } catch {
    return true;
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`RESTORE_FAILED: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!args.backup || !args.dataDir) {
    console.error('RESTORE_FAILED: 缺少必填参数 --backup 与 --data-dir');
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const sourceDataDir = path.resolve(
    args.sourceDataDir ?? process.env.APP_DATA_DIR ?? path.join(REPO_ROOT, 'data'),
  );

  let backupInfo;
  try {
    backupInfo = resolveBackupDir(args.backup, sourceDataDir);
  } catch (error) {
    fail(error.message, ['示例: --backup 3 或 --backup ./data/backups/bk-xxxxxxxx']);
    return;
  }

  const manifestPath = path.join(backupInfo.dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    fail(`备份目录缺少 manifest.json: ${manifestPath}`, ['请确认路径指向 /config/backups/bk-<hash> 目录']);
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    fail(`manifest.json 无法解析: ${error.message}`);
    return;
  }
  if (manifest.format !== BACKUP_FORMAT) {
    fail(`manifest 格式不匹配（期望 ${BACKUP_FORMAT}，实际 ${String(manifest.format)}）`);
    return;
  }
  if (Array.isArray(manifest.files) && manifest.files.length === 0) {
    fail('manifest 中没有文件清单，拒绝恢复（备份可能损坏）');
    return;
  }

  if (!args.skipVerify) {
    const result = await verifyManifest(manifest, backupInfo.dir);
    if (result.mismatches.length > 0 || result.missing.length > 0) {
      console.error('RESTORE_VERIFY_FAILED: 备份与 manifest 不一致，拒绝恢复');
      for (const mismatch of result.mismatches) console.error(`  - ${mismatch}`);
      for (const missingFile of result.missing) console.error(`  - 缺少文件: ${missingFile}`);
      process.exitCode = 1;
      return;
    }
    console.log(`RESTORE_VERIFY_OK: 校验 ${result.checks.length} 个文件`);
  }

  const dataDir = path.resolve(args.dataDir);
  const relativeToBackup = path.relative(backupInfo.dir, dataDir);
  if (relativeToBackup === '' || (!relativeToBackup.startsWith('..') && !path.isAbsolute(relativeToBackup))) {
    fail('目标数据目录不能位于备份目录内部', ['请选择空的新目录，例如 ./data-restored']);
    return;
  }
  if (path.resolve(manifest.sourceDataDir ?? '') === dataDir && !args.force) {
    fail('目标数据目录与备份时的源数据目录相同；请先停止实例并显式使用 --force', [
      '建议恢复到新的空目录，保留原数据用于回退',
    ]);
    return;
  }

  const existed = existsSync(dataDir);
  if (existed && !(await isDirectoryEmpty(dataDir)) && !args.force) {
    fail(`目标数据目录非空: ${dataDir}`, [
      '确认目标可以覆盖后加 --force；脚本会先把已有 app.db 另存为 app.db.pre-restore-<时间戳>',
    ]);
    return;
  }
  await mkdir(dataDir, { recursive: true });

  // Preserve a pre-existing database instead of silently destroying it.
  const targetDb = path.join(dataDir, 'app.db');
  if (args.force && existsSync(targetDb)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const aside = path.join(dataDir, `app.db.pre-restore-${stamp}`);
    await rename(targetDb, aside);
    console.log(`已保留原有数据库: ${aside}`);
  }
  for (const suffix of ['-wal', '-shm']) {
    await rm(`${targetDb}${suffix}`, { force: true });
  }

  let restored = 0;
  let skippedProfile = 0;
  for (const file of manifest.files) {
    if (file.path.startsWith('browser-profile/')) {
      if (args.noProfile) {
        skippedProfile += 1;
        continue;
      }
    }
    const destination = path.join(dataDir, file.path);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(backupInfo.dir, file.path), destination);
    restored += 1;
  }
  if (!existsSync(targetDb)) {
    fail('恢复后未找到 app.db，备份内容不完整');
    return;
  }

  const restoredDbSha = await sha256File(targetDb);
  const profileIncluded = manifest.browserProfile?.included === true && skippedProfile === 0;
  // Prefer the manifest's own summary; a manifest written before slice 6 has no
  // `posters` field, so fall back to what `manifest.files` actually restored.
  const posterFiles = manifest.files.filter((file) => file.path.startsWith('posters/'));
  const postersRestored =
    typeof manifest.posters?.fileCount === 'number' ? manifest.posters.fileCount : posterFiles.length;
  const postersBytes =
    typeof manifest.posters?.bytes === 'number'
      ? manifest.posters.bytes
      : posterFiles.reduce((sum, file) => sum + (Number(file.size) || 0), 0);

  console.log('');
  console.log(MARKER);
  console.log(`backupDir: ${backupInfo.dir}`);
  console.log(`backupId: ${backupInfo.backupId ?? manifest.backupId ?? 'unknown'}`);
  console.log(`dataDir: ${dataDir}`);
  console.log(`schemaVersion: ${manifest.schemaVersion ?? 'unknown'}`);
  console.log(`appVersion: ${manifest.appVersion ?? 'unknown'}`);
  console.log(`filesRestored: ${restored}`);
  console.log(`databaseSha256: ${restoredDbSha}`);
  console.log(`databaseShaMatchesManifest: ${restoredDbSha === manifest.database?.sha256}`);
  console.log(`browserProfileRestored: ${profileIncluded}`);
  console.log(`browserProfileNote: ${manifest.browserProfile?.note ?? '未记录'}`);
  console.log(`postersRestored: ${postersRestored}`);
  console.log(`postersBytes: ${postersBytes}`);
  console.log('');
  console.log('NEXT_STEPS:');
  console.log(`  1. 使用备份中的管理员账号登录（APP_DATA_DIR=${dataDir}）。`);
  console.log('  2. 核对剧集、订阅、库存、任务与媒体目录映射；确认对账完成后再启用调度。');
  console.log('  3. 媒体视频不包含在备份中：请确认 /media 与 /downloads 绑定路径仍指向正确位置。');
  console.log('');
  if (profileIncluded) {
    console.log(
      `${REAUTH_MARKER}: 浏览器 profile 已冷备恢复，但跨 CPU 架构、Chromium 版本变化或本地 passcode 开启时仍需重新扫码；请在来源页确认授权状态。`,
    );
  } else {
    console.log(
      `${REAUTH_MARKER}: 备份未包含（或未恢复）浏览器 profile，启动后必须在来源页重新完成 Telegram 扫码授权；业务库存与媒体记录不受影响。`,
    );
  }
  console.log('RESTORE_OK');
}

try {
  await main();
} catch (error) {
  console.error(`RESTORE_FAILED: ${error?.stack ?? error}`);
  process.exitCode = 1;
}

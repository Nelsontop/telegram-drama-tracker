import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, rmdir, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { TASK_ARCHIVE_OUTCOMES } from '../../../shared/taxonomy.ts';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso, newId, sha256File, safeUnlink } from '../lib/util.ts';
import { archiveExtensionFor, probeMediaFile, resolvePathUnder } from '../lib/media.ts';
import { syncAiredCompletion } from './coverage.ts';
import { primarySubscriptionOf, refreshProgress } from './drama-progress.ts';
import { getSettings, probeStorage } from './settings.ts';
import { normalizeSegmentIndex } from './units.ts';
import {
  clearTaskArchiveProgress,
  setTaskArchiveProgress,
  type ArchivePhase,
  type TaskRow,
} from './task-queue.ts';

/**
 * Media archive step (contract §5 step 5/6, plan §8 "NAS 归档").
 *
 * Invariants:
 *  - the publication intent row is written *before* the media volume is touched;
 *  - bytes are copied to a hidden temp name inside the target directory and
 *    verified (size + SHA-256) before publishing;
 *  - publishing never overwrites: link() first, exclusive copy fallback; a
 *    same-name/different-content file is a conflict that keeps both copies;
 *  - staging is only deleted after the media_files row is durable.
 */

export interface ArchiveTaskInput {
  task: TaskRow;
  episodeId: number;
  relativeTargetPath: string;
  stagedPath: string;
  expectedSize: number;
  expectedSha256: string;
  quality?: string | null;
}

/**
 * What one archive attempt reports back. These are the task states
 * `download.applyArchiveOutcome` may write, so the list is
 * `TASK_ARCHIVE_OUTCOMES` in `shared/taxonomy.ts` rather than a local union: the
 * archiver must not be able to name a state the task machine refuses.
 */
export type ArchiveOutcomeKind = (typeof TASK_ARCHIVE_OUTCOMES)[number];

export interface ArchiveOutcome {
  kind: ArchiveOutcomeKind;
  mediaFileId?: number;
  errorCode?: string;
  errorMessage?: string;
  nextRetryAt?: string;
  archiveOpId?: string;
}

export interface ArchiveOperationRow {
  id: string;
  task_id: number;
  episode_id: number;
  target_path: string;
  temp_path: string;
  staged_path: string | null;
  expected_size: number;
  expected_sha256: string;
  state: string;
  created_at: string;
  updated_at: string;
}

export type PublishOutcome = 'new' | 'copied' | 'claimed' | 'conflict' | 'unsupported';

export interface PublishResult {
  outcome: PublishOutcome;
  reason?: string;
  targetSha256?: string;
  bytes?: number;
}

const LINK_FALLBACK_ERRORS = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES']);

/**
 * Test seam: runs after the copy hash verifies and before the media-header probe.
 * Production default is `null`; tests must reset it in a `finally`.
 */
export interface ArchiveHooks {
  afterVerifyCopy?: (ctx: { tempPath: string; opId: string }) => void | Promise<void>;
}

let archiveHooksForTests: ArchiveHooks | null = null;

export function setArchiveHooksForTests(hooks: ArchiveHooks | null): void {
  archiveHooksForTests = hooks;
}

function errnoCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException).code ?? 'unknown');
}

/* ------------------------------------------------- 磁盘满（R4）常量 / 判定 */

/**
 * 认领/归档前的剩余空间预检（R4，2026-12-12）。
 *
 * 常量集中在本模块（**刻意不进 `settings.ts`**：这组数字是「写入失败前就该拦住」
 * 的工程护栏，不是运营可调策略；切片 3 拥有设置项与 `shared/wire.ts`）。
 *
 * 判定口径：`剩余 < 目标字节 × 1.1 + 1 GiB` 即视为空间不足。
 *  - `× 1.1`：归档是「暂存 → 复制到媒体卷」的两份同时存在，加上文件系统元数据与
 *    碎片，按 10% 余量估；
 *  - `+ 1 GiB`：给正在写的其它任务、日志、SQLite WAL 留固定缓冲；
 *  - 目标字节未知（候选没有 size_bytes）时只按固定缓冲判，宁可早停不可写爆。
 */
export const STORAGE_HEADROOM_RATIO = 1.1;
export const STORAGE_HEADROOM_FLOOR_BYTES = 1024 ** 3;

/** 一次写入「目标字节」→ 需要的剩余空间（字节）。 */
export function requiredStorageBytes(totalBytes: number | null | undefined): number {
  const size =
    typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0
      ? totalBytes
      : 0;
  return Math.ceil(size * STORAGE_HEADROOM_RATIO + STORAGE_HEADROOM_FLOOR_BYTES);
}

/**
 * 目录所在卷的可用字节（`statfs` 的 `bavail × bsize`，含 SMB/NFS）。
 *
 * `null` = 判断不了（路径不存在、statfs 与 stat 都不可用）：调用方必须按
 * 「未知 ≠ 0」处理，否则一次探测失败就会把整条队列误判成磁盘满。
 */
export async function volumeFreeBytes(target: string): Promise<number | null> {
  try {
    const stats = await statfs(target);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(available) && available >= 0) return available;
  } catch {
    /* fall through to the legacy stat() shape (Windows/UNC) */
  }
  try {
    const stats = await stat(target);
    const legacy = stats as unknown as { bsize?: number; blocks?: number };
    return legacy.bsize ? legacy.bsize * (legacy.blocks ?? 0) : null;
  } catch {
    return null;
  }
}

/** 写入类 errno：`ENOSPC` 卷满、`EDQUOT` 配额用尽（NFS/配额卷）。 */
const STORAGE_FULL_CODES: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT']);
/** 没有 errno 时的文案兜底（跨实现/被包装层吃掉 code 的情况）。 */

/**
 * 这是一次「写不进去」的失败吗？
 *
 * 全仓此前没有 `ENOSPC` 分支：写失败被 `classifyDownloadError` 归成 `retry`，
 * 每次重试白烧一次 attempts，直到 `failed`。这里覆盖三种来源：
 *  - Node 原始 errno（`error.code`）；
 *  - 被适配器/包装层塞进 `cause` 的 errno；
 *  - 没有 code、但文案里带 `ENOSPC`/`No space left on device`（跨实现兜底）。
 */
export function isStorageFullError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && STORAGE_FULL_CODES.has(code.toUpperCase())) return true;
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && STORAGE_FULL_ERROR_TEXT.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const STORAGE_FULL_ERROR_TEXT = /ENOSPC|EDQUOT|no space left on device|disk quota exceeded/i;

/** Sanitise one path segment for Windows + SMB/NFS targets. */
export function sanitizeSegment(value: string, maxLength = 80): string {
  const cleaned = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
  return cleaned.slice(0, maxLength) || 'untitled';
}

export interface TargetPathInput {
  title: string;
  year?: number | null;
  season: number;
  episode: number;
  quality?: string | null;
  fileName?: string | null;
  /** Date-named variety unit: `YYYY-MM-DD` wins over the SxxEyy form. */
  airDate?: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part?: number | null;
  /** Split-期 segment (1..99); `null` = not a segment. */
  segment?: number | null;
}

/**
 * Split-期 segment normalisation is unit identity, so `./units.ts` owns it; the
 * name is re-exported here because the media path and its callers (queueing,
 * media-merge, routes) import it from this module.
 */
export { normalizeSegmentIndex };

/**
 * Plan §8 naming: `剧名 (年份)/Season 01/剧名 - S01E01 - 2160p.ext`.
 * Date-named variety units use
 * `剧名 (年份)/Season 01/剧名 - YYYY-MM-DD[ 上| 下] - 2160p.ext` instead.
 * The relative path doubles as part of the task idempotency key, so it must be
 * deterministic for a given (drama, season, episode/date, quality, attachment).
 *
 * A split-期 segment >= 2 appends ` - segN` before the extension. Segment 1
 * keeps the historical name unchanged, so already archived single-file /
 * seg1 resources are never renamed.
 */
export function buildMediaRelativePath(input: TargetPathInput): string {
  const ext = archiveExtensionFor(input.fileName ?? '');
  const title = sanitizeSegment(input.title);
  const folder = input.year ? `${title} (${input.year})` : title;
  const seasonNumber = Math.max(1, Math.trunc(input.season));
  const seasonFolder = `Season ${String(seasonNumber).padStart(2, '0')}`;
  const format = ext.replace(/^\./, '');
  const segment = normalizeSegmentIndex(input.segment);
  const segmentSuffix = segment >= 2 ? ` - seg${segment}` : '';
  if (input.airDate) {
    // Quality falls back to `unknown` for date units (the name must stay stable).
    const qualityTag = ` - ${sanitizeSegment(input.quality ?? 'unknown', 24)}`;
    const partSuffix = input.part === 1 ? ' 上' : input.part === 2 ? ' 下' : '';
    // Folders already carry the drama title; the filename must not repeat it.
    const fileName = `${input.airDate}${partSuffix}${qualityTag}${segmentSuffix}.${format}`;
    return path.posix.join(folder, seasonFolder, fileName);
  }
  const episodeNumber = Math.max(1, Math.trunc(input.episode));
  const qualityTag = input.quality ? ` - ${sanitizeSegment(input.quality, 24)}` : '';
  const fileName = `S${String(seasonNumber).padStart(2, '0')}E${String(
    episodeNumber,
  ).padStart(2, '0')}${qualityTag}${segmentSuffix}.${format}`;
  return path.posix.join(folder, seasonFolder, fileName);
}

/** Resolve a media-relative path and prove it stays inside the media root. */
export function resolveMediaAbsolutePath(relativeOrAbsolute: string): string {
  return resolvePathUnder(getSettings().mediaDir, relativeOrAbsolute);
}

export function getArchiveOperation(opId: string): ArchiveOperationRow | null {
  return (get<ArchiveOperationRow>('SELECT * FROM archive_operations WHERE id = ?', opId) ?? null);
}

export function listArchiveOperations(options: { state?: string; taskId?: number } = {}): ArchiveOperationRow[] {
  const clauses: string[] = [];
  const params: (string | number | null)[] = [];
  if (options.state) {
    clauses.push('state = ?');
    params.push(options.state);
  }
  if (options.taskId !== undefined) {
    clauses.push('task_id = ?');
    params.push(options.taskId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return all<ArchiveOperationRow>(
    `SELECT * FROM archive_operations ${where} ORDER BY created_at ASC`,
    ...params,
  );
}

function updateArchiveOperation(
  opId: string,
  patch: {
    state?: string;
    tempPath?: string;
    stagedPath?: string | null;
    expectedSize?: number;
    expectedSha256?: string;
  },
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.state !== undefined) {
    sets.push('state = ?');
    params.push(patch.state);
  }
  if (patch.tempPath !== undefined) {
    sets.push('temp_path = ?');
    params.push(patch.tempPath);
  }
  if (patch.stagedPath !== undefined) {
    sets.push('staged_path = ?');
    params.push(patch.stagedPath);
  }
  if (patch.expectedSize !== undefined) {
    sets.push('expected_size = ?');
    params.push(patch.expectedSize);
  }
  if (patch.expectedSha256 !== undefined) {
    sets.push('expected_sha256 = ?');
    params.push(patch.expectedSha256);
  }
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(opId);
  run(`UPDATE archive_operations SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

/**
 * Exclusive publish primitive:
 *  1. `link(temp, target)` — same volume, atomic, never overwrites.
 *  2. EEXIST → compare target hash: same = claim, different = conflict.
 *  3. EXDEV/EPERM/ENOTSUP → `copyFile(temp, target, COPYFILE_EXCL)`.
 *  4. Any other failure = storage does not support no-overwrite publishing →
 *     the caller must stop with needs_review, never silently downgrade.
 */
export async function publishExclusive(
  tempPath: string,
  targetPath: string,
  expectedSha256: string,
): Promise<PublishResult> {
  try {
    await link(tempPath, targetPath);
    return { outcome: 'new' };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') return compareExistingTarget(tempPath, targetPath, expectedSha256);
    if (!LINK_FALLBACK_ERRORS.has(code)) {
      return {
        outcome: 'unsupported',
        reason: `无法建立防覆盖发布（link 失败: ${code}），已保留暂存文件`,
      };
    }
  }
  try {
    await copyFile(tempPath, targetPath, constants.COPYFILE_EXCL);
    const info = await stat(targetPath);
    return { outcome: 'copied', bytes: info.size };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') return compareExistingTarget(tempPath, targetPath, expectedSha256);
    return {
      outcome: 'unsupported',
      reason: `存储不支持防覆盖发布（独占复制失败: ${code}），已保留暂存文件`,
    };
  }
}

async function compareExistingTarget(
  tempPath: string,
  targetPath: string,
  expectedSha256: string,
): Promise<PublishResult> {
  const targetSha256 = await sha256File(targetPath);
  if (targetSha256 === expectedSha256) {
    await safeUnlink(tempPath);
    return { outcome: 'claimed', targetSha256 };
  }
  return {
    outcome: 'conflict',
    targetSha256,
    reason: `目标文件已存在且内容不同（目标 sha256 ${targetSha256.slice(0, 12)}…，期望 ${expectedSha256.slice(0, 12)}…）`,
  };
}

export interface MediaFileRow {
  id: number;
  drama_id: number;
  episode_id: number;
  task_id: number | null;
  quality: string | null;
  path: string;
  size_bytes: number;
  sha256: string;
  verify_state: string;
  /** Split-期 segment (migration 027); NULL/1 = single or legacy row. */
  segment_index: number | null;
  /** Merge product marker (migration 028); NULL = ordinary segment/single row. */
  merged_at: string | null;
  /** Highest segment number covered by this merge product (migration 028). */
  merged_segment_count: number | null;
  /** Merged output duration in seconds (migration 028); NULL for segment rows. */
  duration_seconds: number | null;
  archived_at: string;
  created_at: string;
}

/**
 * Idempotently write the media_files row for a published target.
 * Returns `conflict` when the path is already recorded with other content.
 */
export function ensureMediaFileRecord(input: {
  dramaId: number;
  episodeId: number;
  taskId: number | null;
  quality: string | null;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  segmentIndex?: number | null;
  mergedAt?: string | null;
  mergedSegmentCount?: number | null;
  durationSeconds?: number | null;
}): { mediaFile: MediaFileRow; conflict: boolean } {
  const existing = get<MediaFileRow>('SELECT * FROM media_files WHERE path = ?', input.relativePath);
  if (existing) {
    return { mediaFile: existing, conflict: existing.sha256 !== input.sha256 };
  }
  const createdAt = nowIso();
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
        segment_index, merged_at, merged_segment_count, duration_seconds, archived_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO NOTHING`,
    input.dramaId,
    input.episodeId,
    input.taskId,
    input.quality,
    input.relativePath,
    input.sizeBytes,
    input.sha256,
    input.segmentIndex ?? null,
    input.mergedAt ?? null,
    input.mergedSegmentCount ?? null,
    input.durationSeconds ?? null,
    createdAt,
    createdAt,
  );
  const row = get<MediaFileRow>('SELECT * FROM media_files WHERE path = ?', input.relativePath);
  if (!row) throw new Error(`failed to persist media file ${input.relativePath}`);
  return { mediaFile: row, conflict: row.sha256 !== input.sha256 };
}

const ARCHIVE_UPDATE_THROTTLE_MS = 2_000;
const ARCHIVE_HEARTBEAT_MS = 30_000;

export interface ArchiveProgressSnapshot {
  phase: ArchivePhase | null;
  progressBytes: number;
  totalBytes: number | null;
}

export interface ArchiveProgressReporterInput {
  taskId: number;
  generation: number;
  totalBytes: number;
  /** Injectable clock (tests can fast-forward; default Date.now). */
  clock?: () => number;
  updateMs?: number;
  heartbeatMs?: number;
  /** Test hook: receives every persisted progress snapshot. */
  onUpdate?: (snapshot: ArchiveProgressSnapshot) => void;
}

export interface ArchiveProgressReporter {
  setPhase(phase: ArchivePhase): void;
  addBytes(bytes: number): void;
  /** Publishing succeeded: clear the phase, keep the final byte total. */
  finish(): void;
  /** Archive failed/cancelled: clear phase + byte progress. */
  fail(): void;
}

/**
 * task-23: archive-stage progress reporter. DB writes are throttled (2s) so a
 * multi-GB NAS copy does not hammer SQLite, while a 30s heartbeat event makes a
 * genuinely stuck copy visible. Phases: copying → verifying → publishing.
 */
export function createArchiveProgressReporter(
  input: ArchiveProgressReporterInput,
): ArchiveProgressReporter {
  const clock = input.clock ?? (() => Date.now());
  const updateMs = input.updateMs ?? ARCHIVE_UPDATE_THROTTLE_MS;
  const heartbeatMs = input.heartbeatMs ?? ARCHIVE_HEARTBEAT_MS;
  let phase: ArchivePhase = 'copying';
  let written = 0;
  let lastWrite = -Infinity;
  let lastHeartbeat = clock();

  const publish = (force: boolean): void => {
    const nowMs = clock();
    if (!force && nowMs - lastWrite < updateMs) return;
    lastWrite = nowMs;
    setTaskArchiveProgress(input.taskId, input.generation, {
      phase,
      progressBytes: written,
      totalBytes: input.totalBytes,
    });
    input.onUpdate?.({ phase, progressBytes: written, totalBytes: input.totalBytes });
    if (nowMs - lastHeartbeat >= heartbeatMs) {
      lastHeartbeat = nowMs;
      recordEvent({
        category: 'archive',
        refType: 'task',
        refId: input.taskId,
        message: `任务 #${input.taskId} 归档心跳：${phase} ${written}/${input.totalBytes} 字节`,
        data: {
          taskId: input.taskId,
          phase,
          bytes: written,
          total: input.totalBytes,
        },
      });
    }
  };

  publish(true);
  return {
    setPhase(next: ArchivePhase): void {
      phase = next;
      if (next === 'verifying' || next === 'publishing') written = input.totalBytes;
      publish(true);
    },
    addBytes(bytes: number): void {
      if (!Number.isFinite(bytes) || bytes <= 0) return;
      written = Math.min(input.totalBytes, written + Math.trunc(bytes));
      publish(false);
    },
    finish(): void {
      phase = 'done';
      written = input.totalBytes;
      lastWrite = clock();
      setTaskArchiveProgress(input.taskId, input.generation, {
        phase: null,
        progressBytes: input.totalBytes,
        totalBytes: input.totalBytes,
      });
      input.onUpdate?.({ phase: null, progressBytes: input.totalBytes, totalBytes: input.totalBytes });
    },
    fail(): void {
      clearTaskArchiveProgress(input.taskId, input.generation);
      input.onUpdate?.({ phase: null, progressBytes: 0, totalBytes: null });
    },
  };
}

/**
 * Streaming copy with per-chunk progress (task-23).
 *
 * The digest is intentionally NOT computed here: `verifyCopy` hashes the
 * published temp file once, which is the only digest that proves what actually
 * landed on the media volume. Hashing during the copy as well would double the
 * full-file reads without changing verification semantics.
 */
async function copyWithProgress(
  src: string,
  dest: string,
  onBytes: (bytes: number) => void,
): Promise<{ bytes: number }> {
  let bytes = 0;
  const source = createReadStream(src);
  source.on('data', (chunk) => {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    bytes += buffer.length;
    onBytes(buffer.length);
  });
  await pipeline(source, createWriteStream(dest, { flags: 'wx' }));
  return { bytes };
}

async function cleanupStaging(stagedPath: string): Promise<void> {
  const attemptDir = path.dirname(stagedPath);
  await rm(attemptDir, { recursive: true, force: true });
  await rmdir(path.dirname(attemptDir)).catch(() => undefined);
}

/**
 * Keep `subscription_missing` in step with the media set right after an archive.
 * Before this, the coverage rows kept whatever the last scan wrote, so the web
 * "缺集" view could still list an episode that had just been archived while the
 * QQ completion card said "已追平/已全部完成".
 *
 * `drama-progress.refreshProgress` recomputes coverage (`coverageFor` derives the
 * boundary and the downloadable set itself, S6): no events, no scheduler cycles,
 * no status writes — unlike catalog's `recomputeCoverage`. Primary subscription
 * only; a drama without one (manual library entries) has nothing to refresh.
 * Best-effort: a coverage failure must never turn a successful archive into an
 * error.
 *
 * Multi-season limitation: coverage is primary-season based, so only the primary
 * season's missing list is persisted.
 */
function refreshPrimarySubscriptionMissing(dramaId: number): void {
  try {
    const subscription = primarySubscriptionOf(dramaId);
    if (!subscription) return;
    refreshProgress(subscription.id);
  } catch {
    /* coverage refresh is best-effort; archive success must not depend on it */
  }
}

/**
 * task-37: movies are single resources — a successful archive means "已完结".
 * Only `media_type='movie'` dramas are touched (TV keeps the episode-count rule
 * inside `syncAiredCompletion`). Best-effort: a failure here must not affect the
 * archive outcome, so callers wrap it and errors are swallowed.
 */
function syncMovieCompletionAfterArchive(dramaId: number): void {
  try {
    const drama = get<{ media_type: string | null }>(
      'SELECT media_type FROM dramas WHERE id = ?',
      dramaId,
    );
    if (drama?.media_type !== 'movie') return;
    syncAiredCompletion(dramaId);
  } catch {
    /* completion bookkeeping is best-effort; archive success must not depend on it */
  }
}

/**
 * Run the whole archive pipeline for one verified staging file.
 * Applies task state transitions itself so the worker and the recovery path
 * share exactly one implementation.
 */
export async function archiveTask(
  input: ArchiveTaskInput,
  options: { now?: () => Date; owner?: string } = {},
): Promise<ArchiveOutcome> {
  const settings = getSettings();
  const mediaDir = path.resolve(settings.mediaDir);
  const task = input.task;

  const diagnosis = await probeStorage('media', mediaDir);
  if (!diagnosis.ok) {
    const reason = diagnosis.reason ?? '媒体目录不可用';
    recordEvent({
      category: 'storage',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `归档暂停：媒体目录不可用（${reason}），已保留下载暂存，不创建本地回退目录`,
      data: { mediaDir: settings.mediaDir, diagnosis },
    });
    return {
      kind: 'waiting_storage',
      errorCode: 'storage_unavailable',
      errorMessage: `媒体目录不可用：${reason}`,
    };
  }

  // R4：卷不可写之外还有「卷还能写但装不下」——写满再失败一次会白烧一次归档
  // （`retry_scheduled`），并且把 SQLite 一起写爆的风险更高。这里在写意图行之前
  // 先用 statfs 判一次：空间不足直接落 `waiting_storage`（`storage_full`），
  // 不消耗 attempts，等 `promoteWaitingTasks` 在卷恢复后重新拉起。
  const freeBytes = await volumeFreeBytes(mediaDir);
  const neededBytes = requiredStorageBytes(input.expectedSize);
  if (freeBytes !== null && freeBytes < neededBytes) {
    recordEvent({
      category: 'storage',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `归档暂停：媒体卷剩余空间不足（剩余 ${freeBytes} 字节，需要约 ${neededBytes} 字节）`,
      data: { freeBytes, neededBytes, kind: 'storage.archive_preflight' },
    });
    return {
      kind: 'waiting_storage',
      errorCode: 'storage_full',
      errorMessage: `媒体卷剩余空间不足：剩余 ${freeBytes} 字节，需要约 ${neededBytes} 字节`,
    };
  }

  const targetAbs = resolveMediaAbsolutePath(input.relativeTargetPath);
  const targetDir = path.dirname(targetAbs);
  const opId = newId();
  const tempAbs = path.join(targetDir, `.drama-tmp-${opId}`);
  const episode = get<{ id: number; drama_id: number }>(
    'SELECT id, drama_id FROM episodes WHERE id = ?',
    input.episodeId,
  );
  if (!episode) {
    return { kind: 'needs_review', errorCode: 'episode_missing', errorMessage: '归档目标集不存在' };
  }

  try {
    await mkdir(targetDir, { recursive: true });
  } catch (error) {
    recordEvent({
      category: 'storage',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `归档暂停：无法创建目标目录（${(error as Error).message}）`,
    });
    return {
      kind: 'waiting_storage',
      errorCode: 'storage_unavailable',
      errorMessage: `无法创建目标目录：${(error as Error).message}`,
    };
  }

  // Publication intent is durable *before* the media volume is touched.
  const createdAt = nowIso();
  run(
    `INSERT INTO archive_operations
       (id, task_id, episode_id, target_path, temp_path, staged_path, expected_size,
        expected_sha256, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?)`,
    opId,
    task.id,
    input.episodeId,
    targetAbs,
    tempAbs,
    input.stagedPath,
    input.expectedSize,
    input.expectedSha256,
    createdAt,
    createdAt,
  );
  recordEvent({
    category: 'archive',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 写入归档意图（${input.relativeTargetPath}）`,
    data: { archiveOpId: opId },
  });

  const progress = createArchiveProgressReporter({
    taskId: task.id,
    generation: task.generation,
    totalBytes: input.expectedSize,
    clock: options.now ? () => options.now!().getTime() : undefined,
  });
  try {
    await copyWithProgress(input.stagedPath, tempAbs, (bytes) => progress.addBytes(bytes));
  } catch (error) {
    progress.fail();
    const message = `复制到媒体临时文件失败：${(error as Error).message}`;
    updateArchiveOperation(opId, { state: 'failed' });
    await safeUnlink(tempAbs);
    // R4：卷写满/配额用尽是**环境**问题，不是这一次复制的偶发失败。
    // 归 `retry_scheduled` 只会在同一个满盘上再失败一次（还把 `updated_at` 刷新，
    // 掩盖「已经卡了多久」）。落 `waiting_storage` 等空间恢复。
    const storageFull = isStorageFullError(error);
    recordEvent({
      category: 'archive',
      severity: storageFull ? 'warning' : 'error',
      refType: 'task',
      refId: task.id,
      message,
      data: { archiveOpId: opId, errno: errnoCode(error), storageFull },
    });
    if (storageFull) {
      return {
        kind: 'waiting_storage',
        errorCode: 'storage_full',
        errorMessage: `媒体卷写入失败（${errnoCode(error)}）：空间不足，等待存储恢复`,
        archiveOpId: opId,
      };
    }
    return { kind: 'retry_scheduled', errorCode: 'archive_copy_failed', errorMessage: message, archiveOpId: opId };
  }
  progress.setPhase('verifying');

  const verify = await verifyCopy(tempAbs, input.expectedSize, input.expectedSha256);
  if (!verify.ok) {
    progress.fail();
    updateArchiveOperation(opId, { state: 'failed' });
    await safeUnlink(tempAbs);
    recordEvent({
      category: 'archive',
      severity: 'error',
      refType: 'task',
      refId: task.id,
      message: `归档复制校验失败：${verify.reason}`,
      data: { archiveOpId: opId },
    });
    return {
      kind: 'retry_scheduled',
      errorCode: 'archive_copy_mismatch',
      errorMessage: `归档复制校验失败：${verify.reason}`,
      archiveOpId: opId,
    };
  }
  const hooks = archiveHooksForTests;
  if (hooks?.afterVerifyCopy) {
    await hooks.afterVerifyCopy({ tempPath: tempAbs, opId });
  }
  const mediaProbe = await probeMediaFile(tempAbs, input.relativeTargetPath);
  if (!mediaProbe.ok) {
    progress.fail();
    updateArchiveOperation(opId, { state: 'failed' });
    await safeUnlink(tempAbs);
    if (mediaProbe.unreadable) {
      // The copied temp vanished or is not stat-able. That is not evidence the
      // media is invalid: keep the verified staged file and retry the archive
      // without a second download.
      const reason = `归档临时文件不可读：${mediaProbe.reason}`;
      recordEvent({
        category: 'archive',
        severity: 'error',
        refType: 'task',
        refId: task.id,
        message: reason,
        data: { archiveOpId: opId },
      });
      return {
        kind: 'retry_scheduled',
        errorCode: 'archive_temp_missing',
        errorMessage: reason,
        archiveOpId: opId,
      };
    }
    return {
      kind: 'needs_review',
      errorCode: 'media_invalid',
      errorMessage: `归档文件媒体头校验失败：${mediaProbe.reason}`,
      archiveOpId: opId,
    };
  }

  // Cancellation is only possible while queued/downloading/verifying, but the
  // user may have cancelled between verification and reaching this point.
  const current = get<{ state: TaskRow['state']; generation: number }>(
    'SELECT state, generation FROM download_tasks WHERE id = ?',
    task.id,
  );
  if (current && (current.state === 'cancelled' || current.generation !== task.generation)) {
    progress.fail();
    updateArchiveOperation(opId, { state: 'cancelled' });
    await safeUnlink(tempAbs);
    return { kind: 'cancelled', errorCode: 'cancelled', archiveOpId: opId };
  }

  progress.setPhase('publishing');
  const published = await publishExclusive(tempAbs, targetAbs, input.expectedSha256);
  if (published.outcome === 'conflict') {
    progress.fail();
    updateArchiveOperation(opId, { state: 'conflict' });
    await safeUnlink(tempAbs);
    recordEvent({
      category: 'archive',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `同名文件内容冲突，保留原件与暂存：${input.relativeTargetPath}`,
      data: { archiveOpId: opId, targetSha256: published.targetSha256 },
    });
    return {
      kind: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: published.reason ?? '目标文件已存在且内容不同',
      archiveOpId: opId,
    };
  }
  if (published.outcome === 'unsupported') {
    progress.fail();
    updateArchiveOperation(opId, { state: 'failed' });
    await safeUnlink(tempAbs);
    recordEvent({
      category: 'archive',
      severity: 'error',
      refType: 'task',
      refId: task.id,
      message: published.reason ?? '存储不支持防覆盖发布',
      data: { archiveOpId: opId },
    });
    return {
      kind: 'needs_review',
      errorCode: 'publish_unsupported',
      errorMessage: published.reason ?? '存储不支持防覆盖发布，已保留暂存文件，禁止静默覆盖',
      archiveOpId: opId,
    };
  }

  if (published.outcome !== 'claimed') {
    await safeUnlink(tempAbs);
  }
  const record = ensureMediaFileRecord({
    dramaId: episode.drama_id,
    episodeId: input.episodeId,
    taskId: task.id,
    quality: input.quality ?? task.target_quality,
    relativePath: input.relativeTargetPath,
    sizeBytes: input.expectedSize,
    sha256: input.expectedSha256,
    segmentIndex: task.segment_index,
  });
  if (record.conflict) {
    progress.fail();
    updateArchiveOperation(opId, { state: 'conflict' });
    return {
      kind: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: `媒体记录已存在且哈希不同（${record.mediaFile.sha256.slice(0, 12)}…）`,
      archiveOpId: opId,
    };
  }
  updateArchiveOperation(opId, { state: 'published' });
  progress.finish();
  await cleanupStaging(input.stagedPath);
  recordEvent({
    category: 'archive',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 已入库：${input.relativeTargetPath}`,
    data: {
      archiveOpId: opId,
      mediaFileId: record.mediaFile.id,
      outcome: published.outcome,
      sha256: input.expectedSha256,
    },
  });
  // Web「缺集」and the QQ completion card must agree immediately after archiving.
  refreshPrimarySubscriptionMissing(episode.drama_id);
  // task-37: a movie is a single resource — the first archived file completes it.
  // Best-effort: status bookkeeping must never turn a successful archive into an
  // error nor change the returned outcome.
  syncMovieCompletionAfterArchive(episode.drama_id);

  return {
    kind: 'completed',
    mediaFileId: record.mediaFile.id,
    archiveOpId: opId,
  };
}

async function verifyCopy(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<{ ok: boolean; reason: string }> {
  try {
    const info = await stat(filePath);
    if (info.size !== expectedSize) {
      return { ok: false, reason: `字节数不一致（实际 ${info.size}，期望 ${expectedSize}）` };
    }
  } catch (error) {
    return { ok: false, reason: `无法读取临时文件: ${(error as Error).message}` };
  }
  const actual = await sha256File(filePath);
  if (actual !== expectedSha256) {
    return { ok: false, reason: 'SHA-256 不一致' };
  }
  return { ok: true, reason: '' };
}

/** Exported for tests / diagnostics. */
export function archiveOperationDto(row: ArchiveOperationRow): Record<string, unknown> {
  return {
    id: row.id,
    taskId: row.task_id,
    episodeId: row.episode_id,
    targetPath: row.target_path,
    tempPath: row.temp_path,
    stagedPath: row.staged_path,
    expectedSize: row.expected_size,
    expectedSha256: row.expected_sha256,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

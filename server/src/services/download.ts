import { mkdir, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { sha256File, pathExists } from '../lib/util.ts';
import { probeMediaFile, archiveExtensionFor } from '../lib/media.ts';
import { isAdapterError } from '../adapters/types.ts';
import { getAdapter } from '../runtime.ts';
import {
  archiveTask,
  buildMediaRelativePath,
  isStorageFullError,
  requiredStorageBytes,
  sanitizeSegment,
  volumeFreeBytes,
  type ArchiveOutcome,
} from './archive.ts';
import { getSettings } from './settings.ts';
import * as queue from './task-queue.ts';
import type { TaskAttemptRow, TaskRow } from './task-queue.ts';
import { releaseMediaLane, tryAcquireMediaLane } from './media-lane.ts';
import {
  adapterQueuePausedUntil,
  isAdapterClassFailure,
  noteAdapterFailure,
  noteAdapterSuccess,
} from './adapter-failure-breaker.ts';

/**
 * Download worker: one persistent task → staged file → verification → archive.
 * Single path per tick (contract §5 worker steps 2–7).
 */

export const DEFAULT_LEASE_MS = 60_000;
export const DEFAULT_RETRY_BACKOFF_MS = 10_000;
/**
 * 网页类 fatal 错误的退避阶梯（2026-12-05 16:35 事故）：页面级瞬时不可读时，
 * 固定 10s 退避会让单车道在 30 秒内把一条任务判死（8 条任务 31 秒刷出 24 条失败）。
 * 第 1 次硬失败等 60s、第 2 次等 300s，第 3 次仍由 `hard_failures >= max_attempts`
 * 的原逻辑转 failed；`message_deleted` 等其它 fatal 仍是 10s。
 */
const ADAPTER_FATAL_BACKOFF_MS: readonly number[] = [60_000, 300_000];
const PROGRESS_THROTTLE_MS = 150;
const LEASE_RENEW_MS = 10_000;

/** 硬失败第 `hard` 次的退避：网页类错误走指数阶梯，其余保持 10s。 */
function fatalBackoffMs(code: string, hard: number): number {
  if (!isAdapterClassFailure(code)) return DEFAULT_RETRY_BACKOFF_MS;
  const step = Math.min(Math.max(1, hard), ADAPTER_FATAL_BACKOFF_MS.length);
  return ADAPTER_FATAL_BACKOFF_MS[step - 1] ?? DEFAULT_RETRY_BACKOFF_MS;
}

/**
 * The worker pump no longer waits for a download, so reclaim-expired-leases
 * runs on every tick. A download without progress callbacks (stalled network,
 * slow mirror) would then lose its lease mid-flight and be claimed twice.
 * This timer is independent of `onProgress` and keeps the lease fresh for the
 * whole download phase.
 */
let leaseRenewIntervalOverrideMs: number | null = null;
let activeLeaseRenewTimers = 0;

/** Test seam: shorten the renewal cadence (defaults to 10s). */
export function setLeaseRenewIntervalForTests(ms: number | null): void {
  leaseRenewIntervalOverrideMs = ms;
}

/** Test seam: how many renewal timers are currently alive. */
export function activeLeaseRenewTimersForTests(): number {
  return activeLeaseRenewTimers;
}

interface LeaseKeepAlive {
  stop(): void;
}

/**
 * Single lease keep-alive for a claimed task. It spans the whole
 * download → verify → archive lifecycle: the archive copy plus a full SHA-256
 * of a multi-GB file routinely outlives the 60s lease, and a reclaim during
 * that window deletes the archive temp file out from under the still-running
 * worker. A lost lease (real process death) still expires because nothing
 * renews it; `requeueExpiredLeases` remains the recovery path.
 */
function startLeaseKeepAlive(taskId: number, generation: number, leaseMs: number): LeaseKeepAlive {
  let stopped = false;
  const timer = setInterval(() => {
    try {
      queue.renewLease(taskId, generation, leaseMs);
    } catch {
      /* lease will be reclaimed if it truly expires */
    }
  }, leaseRenewIntervalOverrideMs ?? LEASE_RENEW_MS);
  timer.unref?.();
  activeLeaseRenewTimers += 1;
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      activeLeaseRenewTimers -= 1;
    },
  };
}

export interface CandidateRow {
  id: number;
  subscription_id: number;
  source_id: number;
  drama_id: number;
  message_key: string;
  message_link: string | null;
  raw_text: string;
  /** Typed parser snapshot (migration 018); read by the task-detail DTO. */
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number;
  quality: string | null;
  size_bytes: number | null;
  /**
   * 实测媒体元数据（migration 032）。老候选、机器人来源为 `null`；四条读取路径
   * （`candidates.ts` / `queueing` / `catalog` / `task-queue`）都是 `SELECT *`，
   * 所以拿到行就有这些列，不需要额外 SELECT。
   */
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  video_codec: string | null;
  attachment_key: string;
  attachment_name: string | null;
  verdict: string;
  reason: string;
  review_state: string;
  season_number: number | null;
  episode_number: number | null;
  /** `YYYY-MM-DD` for date-named variety units (migration 025). */
  air_date: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  /** 1..N split-期 segment (migration 027); `null` = not a segment / non-variety. */
  segment_index?: number | null;
  /** Segment group key shared by seg1/seg2/seg3 of the same 期 upload. */
  segment_base?: string | null;
  first_seen_at: string;
  updated_at: string;
}

export interface SourceRow {
  id: number;
  channel_key: string;
  /**
   * `channel` | `bot`（migration 029）。机器人来源的资源在 user peer 里（正数
   * peerId），下载时必须显式告诉适配器，否则重启后回到队列的 bot 任务会被当成
   * 频道解析（feat-12-05-bot-query design §1.3）。
   */
  kind: string;
  title: string;
  username: string | null;
  health: string;
  last_scan_at: string | null;
  last_error: string | null;
}

export interface DramaRow {
  id: number;
  title: string;
  year: number | null;
  total_episodes: number | null;
  status: string;
  poster_url: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  /** task-35/36: 'unknown' behaves like tv. */
  media_type?: string | null;
  /**
   * 已播出集数（migration 003）。`dramas` 的真实列，所有读取都是 `SELECT *`，
   * 拿到行就有这一列——不再由读方各自补 delta 类型。
   */
  aired_episodes: number | null;
  /**
   * 综艺命名方式（migration 025，`'date'` / `'episode'` / null）。同样是
   * `dramas` 的真实列。
   */
  variety_format: string | null;
}

export interface EpisodeRow {
  id: number;
  drama_id: number;
  season_number: number;
  episode_number: number;
  title: string | null;
  /** `YYYY-MM-DD` for date-named variety units (migration 025). */
  air_date: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
}

export interface ProcessOptions {
  owner: string;
  leaseMs?: number;
  now?: () => Date;
  /** R4 预检注入（测试用）；默认 `preflightStagingStorage`。 */
  preflight?: (options?: StoragePreflightOptions) => Promise<StoragePreflightSummary>;
  /** `false` = 跳过认领前的剩余空间预检（测试/排障）。默认开启。 */
  storagePreflight?: boolean;
}

export interface ProcessSummary {
  taskId: number;
  finalState: queue.TaskState | null;
}

export function findCandidate(candidateId: number): CandidateRow | null {
  return (get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', candidateId) ?? null);
}

export function findSource(sourceId: number): SourceRow | null {
  // `SELECT *` 已带上 `kind`（migration 029，旧行默认 'channel'）：下载链路靠它
  // 决定 peerKind，bot 来源不能用频道路径解析。
  return (get<SourceRow>('SELECT * FROM sources WHERE id = ?', sourceId) ?? null);
}

export function findDrama(dramaId: number): DramaRow | null {
  return (get<DramaRow>('SELECT * FROM dramas WHERE id = ?', dramaId) ?? null);
}

export function findEpisode(episodeId: number): EpisodeRow | null {
  return (get<EpisodeRow>('SELECT * FROM episodes WHERE id = ?', episodeId) ?? null);
}

/**
 * Idempotently create season/episode rows; returns the episode row.
 *
 * `airDate`/`part` (date-named variety) are written on insert and, when the row
 * already exists with an empty date, backfilled without overwriting a set value.
 */
export function ensureEpisode(
  dramaId: number,
  seasonNumber: number,
  episodeNumber: number,
  airDate: string | null = null,
  part: number | null = null,
): EpisodeRow {
  runInsertSeason(dramaId, seasonNumber);
  runInsertEpisode(dramaId, seasonNumber, episodeNumber, airDate, part);
  const row = get<EpisodeRow>(
    'SELECT * FROM episodes WHERE drama_id = ? AND season_number = ? AND episode_number = ?',
    dramaId,
    seasonNumber,
    episodeNumber,
  );
  if (!row) throw new Error(`failed to ensure episode ${dramaId}/${seasonNumber}/${episodeNumber}`);
  return row;
}

function runInsertSeason(dramaId: number, seasonNumber: number): void {
  run('INSERT OR IGNORE INTO seasons (drama_id, number) VALUES (?, ?)', dramaId, seasonNumber);
}

function runInsertEpisode(
  dramaId: number,
  seasonNumber: number,
  episodeNumber: number,
  airDate: string | null,
  part: number | null,
): void {
  run(
    `INSERT INTO episodes (drama_id, season_number, episode_number, air_date, part)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(drama_id, season_number, episode_number) DO UPDATE SET
       air_date = COALESCE(episodes.air_date, excluded.air_date),
       part = COALESCE(episodes.part, excluded.part)`,
    dramaId,
    seasonNumber,
    episodeNumber,
    airDate,
    part,
  );
}

/**
 * Deterministic media target path (also embedded in the task idempotency key).
 * Date-named units use `剧名 (年份)/Season 01/剧名 - YYYY-MM-DD[ 上| 下] - 2160p.ext`.
 * The date defaults to the candidate's own `air_date`/`part`, so every caller
 * (scheduler, manual download, reconcile) names a date unit consistently.
 *
 * `segment` defaults to the candidate's own `segment_index`; only segment >= 2
 * changes the name (` - segN`), so single-file / seg1 resources keep the exact
 * historical path. TV/movie candidates never get a segment suffix.
 */
export function candidateRelativeTargetPath(
  candidate: CandidateRow,
  drama: DramaRow,
  seasonNumber: number,
  episodeNumber: number,
  override: { airDate?: string | null; part?: number | null; segment?: number | null } = {},
): string {
  // task-36: movie mode uses a single-resource name without SxxEyy.
  if (drama.media_type === 'movie') {
    return movieRelativeTargetPath(drama, candidate.quality, candidate.attachment_name);
  }
  // Date naming is variety-only (defence in depth against a stray `air_date` on a
  // tv/movie candidate, e.g. rows written before the ingest guard).
  const dateIdentity = drama.media_type === 'variety';
  const airDate = dateIdentity ? (override.airDate ?? candidate.air_date ?? null) : null;
  const part = dateIdentity
    ? override.part !== undefined
      ? override.part
      : (candidate.part ?? null)
    : null;
  // Segments are variety-only; tv/movie stay single-file even if a row carried
  // a stale value from an earlier scan.
  const segment = dateIdentity
    ? override.segment !== undefined
      ? override.segment
      : (candidate.segment_index ?? null)
    : null;
  return buildMediaRelativePath({
    title: drama.title,
    year: drama.year,
    season: seasonNumber,
    episode: episodeNumber,
    quality: candidate.quality,
    fileName: candidate.attachment_name,
    airDate,
    part,
    segment,
  });
}

/**
 * task-36 movie naming: `剧名 (年份)/剧名 (年份) - 2160p.ext` (no SxxEyy).
 * Year is omitted when unknown.
 *
 * 没有画质就**不要那一段**：机器人来源的电影没有发布标签（`candidates.quality`
 * 为 NULL），旧实现把 `quality ?? 'unknown'` 写进文件名，产出
 * `不汗党 (2017)/不汗党 (2017) - unknown.mp4` —— 这一段对用户是噪音，也让同一部
 * 电影因为"有没有标签"出现两种文件名。空串/全空白与 `null` 同义。
 * 有画质时命名逐字不变（`剧名 (年份) - 2160p.ext`）。
 */
export function movieRelativeTargetPath(
  drama: DramaRow,
  quality: string | null | undefined,
  fileName?: string | null,
): string {
  const title = sanitizeSegment(drama.title);
  const yearTag = drama.year ? ` (${drama.year})` : '';
  const folder = `${title}${yearTag}`;
  // `sanitizeSegment` 会把空串/全空白折成 `untitled`，所以必须先判空再 sanitize。
  const rawQuality = typeof quality === 'string' ? quality.trim() : '';
  const qualitySuffix = rawQuality === '' ? '' : ` - ${sanitizeSegment(rawQuality, 24)}`;
  const extension = archiveExtensionFor(fileName ?? '').replace(/^\./, '');
  return path.posix.join(folder, `${title}${yearTag}${qualitySuffix}.${extension}`);
}

export function candidateEpisodeNumbers(
  candidate: CandidateRow,
  overrides: { season?: number | null; episode?: number | null } = {},
): { season: number; episode: number } | null {
  const season = overrides.season ?? candidate.season_number;
  const episode = overrides.episode ?? candidate.episode_number;
  if (!Number.isInteger(season) || !Number.isInteger(episode)) return null;
  if ((season as number) <= 0 || (episode as number) <= 0) return null;
  return { season: season as number, episode: episode as number };
}

function safeStagedFileName(attachmentName: string | null, episodeNumber: number | null): string {
  const ext = archiveExtensionForName(attachmentName);
  if (!attachmentName) return `episode-${episodeNumber ?? 0}${ext}`;
  const base = path.basename(attachmentName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-');
  const stem = base.replace(/\.[^.]+$/, '') || `episode-${episodeNumber ?? 0}`;
  return `${stem.slice(0, 120)}${ext}`;
}

function archiveExtensionForName(attachmentName: string | null): string {
  if (!attachmentName) return '.mp4';
  const ext = path.extname(attachmentName).toLowerCase();
  if (['.mp4', '.m4v', '.mov', '.mkv', '.webm'].includes(ext)) return ext;
  return '.mp4';
}

function isTaskCancelled(taskId: number): boolean {
  const row = get<{ state: string }>('SELECT state FROM download_tasks WHERE id = ?', taskId);
  return row?.state === 'cancelled';
}

function currentTaskRow(taskId: number): TaskRow | null {
  return queue.getTaskRow(taskId);
}

function nextRetryIso(delayMs: number): string {
  return new Date(Date.now() + Math.max(0, delayMs)).toISOString();
}

interface FailureDisposition {
  kind: 'network' | 'auth' | 'flood' | 'storage' | 'fatal' | 'review' | 'retry';
  code: string;
  message: string;
  retryAfterMs?: number;
}

export function classifyDownloadError(error: unknown): FailureDisposition {
  // R4：卷写满（ENOSPC）/配额用尽（EDQUOT）不是「可重试的下载失败」——空间不会
  // 因为重试而变多，按 `retry` 走只会把 attempts / 重试预算烧到 `failed`。
  // 归 storage，由 `finalizeFailure` 落 `waiting_storage`，空间恢复后再拉起。
  if (isStorageFullError(error)) {
    const detail = ((error as Error)?.message ?? String(error)).slice(0, 200);
    return {
      kind: 'storage',
      code: 'storage_full',
      message: `写入失败：磁盘空间不足或配额用尽（${detail}）`,
    };
  }
  if (isAdapterError(error)) {
    const message = error.message || error.code;
    switch (error.code) {
      case 'network':
        return { kind: 'network', code: 'network', message };
      case 'unauthorized':
        return { kind: 'auth', code: 'unauthorized', message: '授权已失效，等待重新授权' };
      case 'not_connected':
        return { kind: 'auth', code: 'not_connected', message: 'Telegram 尚未授权' };
      case 'flood_wait':
        return {
          kind: 'flood',
          code: 'flood_wait',
          message,
          retryAfterMs: (error.retryAfterSeconds ?? 30) * 1000,
        };
      case 'storage':
        return { kind: 'storage', code: 'storage', message };
      case 'message_deleted':
        return { kind: 'fatal', code: 'message_deleted', message: '来源消息已删除' };
      case 'attachment_unavailable':
        // Keep the page-provided detail (which mid failed and what was tried);
        // the fixed text made production 0-byte failures undiagnosable.
        return { kind: 'fatal', code: 'attachment_unavailable', message };
      case 'web_changed':
        // 页面结构/能力不匹配仍是人工核对项（不自动重试），但必须保留原始
        // 阶段与超时信息；只写固定文案会让线上失败无从定位。
        return {
          kind: 'review',
          code: 'web_changed',
          message: `网页适配待更新，任务需要人工核对（${message}）`,
        };
      default:
        return { kind: 'retry', code: error.code, message };
    }
  }
  return { kind: 'retry', code: 'download_failed', message: (error as Error)?.message ?? String(error) };
}

/* ------------------------------------------------- 认领前磁盘空间预检（R4） */

/**
 * 同一任务两次落 `waiting_storage` 之间至少隔这么久。
 *
 * 为什么要节流：`promoteWaitingTasks`（reconcile.ts）每个 tick 会把**一条**
 * `waiting_storage` 任务拉回队列（没有暂存文件时按 `staging_missing` 重新排队）。
 * 盘一直满的话，不节流就会变成「认领前落盘 → 下一拍被 promote 拉回 → 再落盘」
 * 的每拍两条事件，把 `events` 表刷爆。节流窗口内直接不认领（队头都放不下，
 * 后面的更放不下），盘恢复后窗口外的第一拍自然继续。
 */
const STORAGE_PARK_THROTTLE_MS = 10 * 60_000;

/** taskId → 上次落 `waiting_storage` 的 Epoch-ms（只用于事件/状态抖动节流）。 */
const parkedTaskAt = new Map<number, number>();

/**
 * 真实 statfs 的缓存窗口。
 *
 * 认领是每秒一次的 tick：没有缓存就是每秒一次 `statfs`。本地卷是微秒级，但
 * 下载目录放在网络卷上时一次 statfs 可能要几十毫秒（还要走一次 RPC）。
 * 30 秒的粒度足够「盘满后一拍内拦住」，也把 statfs 压到 2 次/分钟。
 * 注入 `freeBytes`（测试）时不走缓存。
 */
const FREE_BYTES_CACHE_MS = 30_000;
let freeBytesCache: { dir: string; at: number; bytes: number | null } | null = null;

/** 测试钩子：清掉节流窗口与 statfs 缓存。 */
export function resetStoragePreflightForTests(): void {
  parkedTaskAt.clear();
  freeBytesCache = null;
}

export interface StoragePreflightOptions {
  now?: () => Date;
  /** statfs 注入（测试用）；默认 `volumeFreeBytes`。 */
  freeBytes?: (dir: string) => Promise<number | null>;
  /** 一次最多检查多少个到期任务（与 `claimNextTask` 的 LIMIT 5 对齐）。 */
  limit?: number;
}

export interface StoragePreflightSummary {
  /** `false` = 判断不了（没有到期任务 / statfs 不可用），按原语义继续认领。 */
  checked: boolean;
  freeBytes: number | null;
  /** 本轮新落 `waiting_storage` 的任务 id。 */
  parked: number[];
  /** `true` = 队头任务放不下（已落盘或仍在节流窗口内），本拍不得认领。 */
  blocked: boolean;
}

interface StoragePreflightTaskRow extends queue.TaskRow {
  candidate_size_bytes: number | null;
}

/**
 * 认领前的剩余空间预检（R4）。
 *
 * 判定：`暂存卷剩余 < 候选体积 × 1.1 + 1 GiB`（常量与口径见 `archive.ts`）时，
 * 该任务落 `waiting_storage`（`errorCode='storage_full'`），**不消耗 attempts、
 * 不写 failed、不动 lease**——它压根没被认领过，`attempts` 只由 `claimNextTask`
 * 增加。前面的任务都被挪走之后仍然放不下，就整拍不认领（`blocked`）。
 *
 * 为什么必须排在认领之前：`claimNextTask` 在同一条 UPDATE 里 `attempts + 1`，
 * 认领后再判只能算「失败」，白烧一次重试预算，与 R4「不要白烧 attempts」的目标相反。
 */
/** 真实 statfs 走 30s 缓存；注入的 freeBytes 直接调用（测试要的是精确控制）。 */
async function readFreeBytes(
  dir: string,
  injected: ((dir: string) => Promise<number | null>) | undefined,
  nowMs: number,
): Promise<number | null> {
  if (injected) return injected(dir);
  if (
    freeBytesCache !== null &&
    freeBytesCache.dir === dir &&
    nowMs - freeBytesCache.at < FREE_BYTES_CACHE_MS
  ) {
    return freeBytesCache.bytes;
  }
  const bytes = await volumeFreeBytes(dir);
  freeBytesCache = { dir, at: nowMs, bytes };
  return bytes;
}

export async function preflightStagingStorage(
  options: StoragePreflightOptions = {},
): Promise<StoragePreflightSummary> {
  const empty: StoragePreflightSummary = {
    checked: false,
    freeBytes: null,
    parked: [],
    blocked: false,
  };
  // 显式开关只用于排障（`DOWNLOAD_STORAGE_PREFLIGHT=0`）：盘满时的默认行为必须是拦住。
  const raw = process.env.DOWNLOAD_STORAGE_PREFLIGHT;
  if (raw !== undefined && ['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase())) {
    return empty;
  }

  const now = options.now ?? (() => new Date());
  const nowMs = now().getTime();
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 5), 1), 50);
  const nowIsoStr = new Date(nowMs).toISOString();

  let dueRows: StoragePreflightTaskRow[];
  try {
    dueRows = all<StoragePreflightTaskRow>(
      `SELECT t.*, c.size_bytes AS candidate_size_bytes
         FROM download_tasks t
         LEFT JOIN candidates c ON c.id = t.candidate_id
        WHERE t.state = 'queued'
           OR (t.state = 'retry_scheduled' AND (t.next_retry_at IS NULL OR t.next_retry_at <= ?))
        ORDER BY t.priority DESC, t.id ASC
        LIMIT ?`,
      nowIsoStr,
      limit,
    );
  } catch {
    // 队列读不到（关闭中/单测只替换了认领器）：预检不成立时保持原语义。
    return empty;
  }
  if (dueRows.length === 0) return empty;

  let downloadsDir: string;
  try {
    downloadsDir = getSettings().downloadsDir;
  } catch {
    return empty;
  }
  const freeBytes = await readFreeBytes(downloadsDir, options.freeBytes, nowMs);
  if (freeBytes === null) {
    // 未知 ≠ 0：一次 statfs 失败不能让整条队列停摆。
    return empty;
  }

  const parked: number[] = [];
  const summary: StoragePreflightSummary = { checked: true, freeBytes, parked, blocked: false };
  for (const row of dueRows) {
    const requiredBytes = requiredStorageBytes(row.candidate_size_bytes);
    if (freeBytes >= requiredBytes) {
      parkedTaskAt.delete(row.id);
      return summary;
    }
    const lastParkedAt = parkedTaskAt.get(row.id);
    if (lastParkedAt !== undefined && nowMs - lastParkedAt < STORAGE_PARK_THROTTLE_MS) {
      // 节流窗口内：不重复落盘、也绝不越过它去认领后面的任务（claimNextTask
      // 认的是队头，认谁都必须先让队头有位置）。
      summary.blocked = true;
      return summary;
    }
    const row2 = queue.transitionTask(row, {
      state: 'waiting_storage',
      errorCode: 'storage_full',
      errorMessage: `暂存卷剩余空间不足（剩余 ${freeBytes} 字节，需要约 ${requiredBytes} 字节），等待存储恢复`,
      nextRetryAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (!row2) continue; // 并发改了这一行（generation 变了）：跳过，下一拍再说
    parked.push(row.id);
    parkedTaskAt.set(row.id, nowMs);
    recordEvent({
      category: 'storage',
      severity: 'warning',
      refType: 'task',
      refId: row.id,
      message: `任务 #${row.id} 因剩余空间不足暂停（剩余 ${freeBytes} 字节，需要约 ${requiredBytes} 字节），未消耗重试次数`,
      data: {
        kind: 'storage.preflight_blocked',
        taskId: row.id,
        freeBytes,
        requiredBytes,
        attempts: row.attempts,
      },
    });
  }
  summary.blocked = true;
  return summary;
}

/**
 * Claim and fully process at most one task. Returns null when the queue is idle.
 *
 * 媒体车道（docs/implementation/media-lane-plan.md §3.1）：同一个时刻只跑一条
 * 重媒体作业。抢不到车道就本轮不认领（返回 `null`），worker 语义不变，下一次
 * tick 再来；车道的释放放在 `finally`，认领失败/处理抛错都不会泄漏占用。
 */
export async function claimAndProcessOne(
  options: ProcessOptions,
): Promise<ProcessSummary | null> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const now = options.now ?? (() => new Date());
  // R4：认领前先看暂存卷够不够（丢在车道之前——空间不够时不该占着媒体车道）。
  if (options.storagePreflight !== false) {
    const preflight = await (options.preflight ?? preflightStagingStorage)({ now });
    if (preflight.blocked) return null;
  }
  if (!tryAcquireMediaLane('download')) return null;
  try {
    // 全局熔断（2026-12-05 16:35）：网页连续读不到附件时，单车道会把队列里每个
    // 任务的硬失败预算逐个烧掉。暂停期间直接不认领——不碰任何行、不写 attempt，
    // 车道的 finally 释放路径保持不变。
    if (adapterQueuePausedUntil(now().getTime()) !== null) return null;
    const task = queue.claimNextTask(options.owner, leaseMs, now());
    if (!task) return null;
    await processTask(task, options);
    return { taskId: task.id, finalState: currentTaskRow(task.id)?.state ?? null };
  } finally {
    releaseMediaLane('download');
  }
}

/**
 * task-21: find a complete, verified staged file from an earlier attempt.
 * Reuse requires the recorded size and a fresh SHA-256 match, so a corrupted or
 * partial staging file is never treated as resumable.
 */
async function findReusableStagedAttempt(
  taskId: number,
): Promise<{ stagedPath: string; bytes: number; sha256: string } | null> {
  const attempt = queue.latestStagedAttempt(taskId);
  if (!attempt || !attempt.staged_path || !attempt.sha256 || attempt.bytes <= 0) return null;
  if (!(await pathExists(attempt.staged_path))) return null;
  try {
    const info = await stat(attempt.staged_path);
    if (info.size !== attempt.bytes) return null;
    const sha = await sha256File(attempt.staged_path);
    if (sha !== attempt.sha256) return null;
  } catch {
    return null;
  }
  return { stagedPath: attempt.staged_path, bytes: attempt.bytes, sha256: attempt.sha256 };
}

export async function processTask(task: TaskRow, options: ProcessOptions): Promise<void> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  // One keep-alive for the entire lifecycle, stopped on every exit path.
  const keepAlive = startLeaseKeepAlive(task.id, task.generation, leaseMs);
  try {
    await processTaskInner(task, options);
  } finally {
    keepAlive.stop();
  }
}

async function processTaskInner(task: TaskRow, options: ProcessOptions): Promise<void> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const attemptNo = Math.max(1, task.attempts);
  const stagingDir = queue.stagingDirOf(task.id, attemptNo);
  const stagedPath = path.join(stagingDir, 'payload.tmp');

  const candidate = task.candidate_id ? findCandidate(task.candidate_id) : null;
  if (!candidate) {
    await finalizeFailure(task, null, stagedPath, {
      kind: 'review',
      code: 'candidate_missing',
      message: '任务缺少候选资源，无法定位来源消息',
    });
    return;
  }
  const source = findSource(candidate.source_id);
  if (!source) {
    await finalizeFailure(task, null, stagedPath, {
      kind: 'review',
      code: 'source_missing',
      message: '候选资源所属来源已被删除',
    });
    return;
  }
  const episode = task.episode_id ? findEpisode(task.episode_id) : null;
  const stagedFileName = safeStagedFileName(candidate.attachment_name, episode?.episode_number ?? null);
  const defaultStagedFile = path.join(stagingDir, stagedFileName);

  // task-21: stage-level recovery. If a previous attempt already downloaded AND
  // verified a complete staged file (size + sha256 match), reuse it verbatim and
  // skip adapter.download entirely (archive/restart interruption must not cause a
  // second multi-GB download). Partial downloads are still discarded: Telegram Web
  // K streams have no byte-range resume.
  const reusable = await findReusableStagedAttempt(task.id);
  let stagedFile: string;
  let attempt: TaskAttemptRow;
  let download: { bytes: number };

  if (reusable) {
    stagedFile = reusable.stagedPath;
    attempt = queue.startAttempt(task.id, attemptNo, stagedFile);
    download = { bytes: reusable.bytes };
    queue.updateTaskProgress(task.id, task.generation, reusable.bytes, reusable.bytes);
    recordEvent({
      category: 'task',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 复用已校验暂存文件，跳过重新下载`,
      data: { bytes: reusable.bytes, stagedFile: path.basename(stagedFile) },
    });
  } else {
    stagedFile = defaultStagedFile;
    try {
      await mkdir(stagingDir, { recursive: true });
    } catch (error) {
      const message = `无法创建暂存目录: ${(error as Error).message}`;
      await finalizeFailure(task, null, stagedFile, { kind: 'storage', code: 'staging_unavailable', message });
      return;
    }
    // A fresh attempt always starts from an empty staging directory.
    await rm(stagedFile, { force: true }).catch(() => undefined);

    attempt = queue.startAttempt(task.id, attemptNo, stagedFile);
    const controller = new AbortController();
    let lastProgressWrite = 0;
    let lastLeaseRenew = Date.now();

    const onProgress = (bytes: number, totalBytes: number | null): void => {
      const nowMs = Date.now();
      if (nowMs - lastProgressWrite >= PROGRESS_THROTTLE_MS) {
        lastProgressWrite = nowMs;
        queue.updateTaskProgress(task.id, task.generation, bytes, totalBytes);
      }
      if (nowMs - lastLeaseRenew >= LEASE_RENEW_MS) {
        lastLeaseRenew = nowMs;
        queue.renewLease(task.id, task.generation, leaseMs);
      }
      if (isTaskCancelled(task.id)) controller.abort();
    };

    try {
      download = await getAdapter().download({
        channelKey: source.channel_key,
        // 旧行由迁移 029 默认成 `channel`，行为不变；机器人来源走 user peer。
        peerKind: source.kind === 'bot' ? 'bot' : 'channel',
        messageKey: candidate.message_key,
        attachmentKey: candidate.attachment_key,
        destPath: stagedFile,
        signal: controller.signal,
        onProgress,
      });
      // 下载成功 = 页面恢复：解锁熔断（见 services/adapter-failure-breaker.ts）。
      noteAdapterSuccess();
    } catch (error) {
      if (isTaskCancelled(task.id)) {
        queue.finishAttempt(attempt.id, { state: 'cancelled', errorCode: 'cancelled', errorMessage: '用户取消' });
        await cleanupStaging(stagedFile);
        queue.releaseLease(task);
        recordEvent({
          category: 'task',
          severity: 'warning',
          refType: 'task',
          refId: task.id,
          message: `任务 #${task.id} 下载已按取消请求终止`,
        });
        return;
      }
      await finalizeFailure(task, attempt.id, stagedFile, classifyDownloadError(error));
      return;
    }
  }

  const verifying = queue.transitionTask(task, {
    state: 'verifying',
    progressBytes: download.bytes,
    totalBytes: download.bytes,
    leaseOwner: options.owner,
    leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
  });
  if (!verifying) {
    await finishLostOwnership(task, attempt.id, stagedFile);
    return;
  }

  let stagedSize: number;
  try {
    stagedSize = (await stat(stagedFile)).size;
  } catch (error) {
    await finalizeFailure(
      verifying,
      attempt.id,
      stagedFile,
      { kind: 'retry', code: 'staging_missing', message: `暂存文件不可读: ${(error as Error).message}` },
    );
    return;
  }
  const stagedSha = await sha256File(stagedFile);
  if (stagedSize !== download.bytes) {
    await finalizeFailure(verifying, attempt.id, stagedFile, {
      kind: 'retry',
      code: 'truncated',
      message: `暂存字节数与下载声明不一致（${stagedSize} != ${download.bytes}）`,
    });
    return;
  }
  const mediaProbe = await probeMediaFile(stagedFile, candidate.attachment_name);
  if (!mediaProbe.ok || mediaProbe.mismatch) {
    if (mediaProbe.unreadable) {
      // A vanished/unreadable staging path is not invalid media; retry instead
      // of parking the task in needs_review(media_invalid).
      await finalizeFailure(verifying, attempt.id, stagedFile, {
        kind: 'retry',
        code: 'staging_unreadable',
        message: `暂存文件不可读：${mediaProbe.reason}`,
      });
      return;
    }
    // Extension/header mismatch and unrecognised media are ambiguous: keep the
    // task for a human. A known container that merely fails the size threshold
    // is retried from scratch.
    const ambiguous = mediaProbe.mismatch || mediaProbe.container === 'unknown';
    if (!ambiguous) {
      await finalizeFailure(verifying, attempt.id, stagedFile, {
        kind: 'retry',
        code: 'media_too_small',
        message: mediaProbe.reason ?? '媒体文件大小不符',
      });
      return;
    }
    queue.finishAttempt(attempt.id, {
      state: 'needs_review',
      bytes: stagedSize,
      totalBytes: download.bytes,
      sha256: stagedSha,
      errorCode: 'media_invalid',
      errorMessage: mediaProbe.reason ?? '媒体头校验失败',
    });
    await cleanupStaging(stagedFile);
    const reviewed = queue.transitionTask(verifying, {
      state: 'needs_review',
      errorCode: 'media_invalid',
      errorMessage: `媒体校验失败：${mediaProbe.reason ?? '未知原因'}`,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (reviewed) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 媒体校验失败，进入待核对：${mediaProbe.reason ?? '未知原因'}`,
        data: { verdict: mediaProbe },
      });
    }
    return;
  }
  queue.finishAttempt(attempt.id, {
    state: 'verified',
    bytes: stagedSize,
    totalBytes: download.bytes,
    sha256: stagedSha,
  });

  const archiving = queue.transitionTask(verifying, {
    state: 'archiving',
    resultUnknown: true,
    errorCode: null,
    errorMessage: null,
    archivePhase: 'copying',
    archiveProgressBytes: 0,
    archiveTotalBytes: stagedSize,
  });
  if (!archiving) {
    await finishLostOwnership(verifying, attempt.id, stagedFile);
    return;
  }
  if (!task.episode_id) {
    await finalizeFailure(archiving, attempt.id, stagedFile, {
      kind: 'review',
      code: 'episode_missing',
      message: '任务缺少集信息，无法归档',
    });
    return;
  }
  const outcome = await archiveTask(
    {
      task: archiving,
      episodeId: task.episode_id,
      relativeTargetPath: task.target_path,
      stagedPath: stagedFile,
      expectedSize: stagedSize,
      expectedSha256: stagedSha,
      quality: task.target_quality,
    },
    { now: options.now },
  );
  await applyArchiveOutcome(archiving, outcome, {
    attemptId: attempt.id,
    stagedPath: stagedFile,
    leaseMs,
  });
}

/**
 * Resume a task that was parked in waiting_storage: the verified staging file
 * is still on disk, so no second download is needed (VS07 scenario 3).
 */
export async function resumeStagedTask(
  task: TaskRow,
  options: ProcessOptions,
): Promise<ProcessSummary | null> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const attempt = queue.latestStagedAttempt(task.id);
  if (!attempt || !attempt.staged_path || !(await pathExists(attempt.staged_path))) {
    const requeued = queue.transitionTask(task, {
      state: 'queued',
      leaseOwner: null,
      leaseExpiresAt: null,
      resultUnknown: false,
      errorCode: 'staging_missing',
      errorMessage: '暂存文件已不存在，重新下载',
    });
    if (requeued) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 暂存文件缺失，重新排队下载`,
      });
    }
    return null;
  }
  const claimed = queue.claimWaitingTask(task.id, 'waiting_storage', 'archiving', options.owner, leaseMs, (options.now ?? (() => new Date()))());
  if (!claimed) return null;
  const keepAlive = startLeaseKeepAlive(claimed.id, claimed.generation, leaseMs);
  try {
    const withFlag = queue.transitionTask(claimed, {
      resultUnknown: true,
      errorCode: null,
      errorMessage: null,
      archivePhase: 'copying',
      archiveProgressBytes: 0,
      archiveTotalBytes: attempt.bytes,
    });
    const archiving = withFlag ?? claimed;
    try {
      const size = (await stat(attempt.staged_path)).size;
      const sha = await sha256File(attempt.staged_path);
      if (size !== attempt.bytes || sha !== attempt.sha256) {
        queue.finishAttempt(attempt.id, {
          state: 'failed',
          errorCode: 'staging_corrupted',
          errorMessage: '恢复归档时暂存文件校验失败',
        });
        await cleanupStaging(attempt.staged_path);
        const requeued = queue.transitionTask(archiving, {
          state: 'queued',
          leaseOwner: null,
          leaseExpiresAt: null,
          resultUnknown: false,
          errorCode: 'staging_corrupted',
          errorMessage: '暂存文件校验失败，重新下载',
        });
        return requeued ? { taskId: task.id, finalState: 'queued' } : null;
      }
      const outcome = await archiveTask(
        {
          task: archiving,
          episodeId: task.episode_id as number,
          relativeTargetPath: task.target_path,
          stagedPath: attempt.staged_path,
          expectedSize: size,
          expectedSha256: sha,
          quality: task.target_quality,
        },
        { now: options.now },
      );
      await applyArchiveOutcome(archiving, outcome, {
        attemptId: attempt.id,
        stagedPath: attempt.staged_path,
        leaseMs,
      });
      return { taskId: task.id, finalState: currentTaskRow(task.id)?.state ?? null };
    } catch (error) {
      recordEvent({
        category: 'task',
        severity: 'error',
        refType: 'task',
        refId: task.id,
        message: `恢复归档失败: ${(error as Error).message}`,
      });
      queue.transitionTask(archiving, {
        state: 'waiting_storage',
        errorCode: 'storage_unavailable',
        errorMessage: `恢复归档失败: ${(error as Error).message}`,
        leaseOwner: null,
        leaseExpiresAt: null,
        resultUnknown: false,
      });
      queue.clearTaskArchiveProgress(archiving.id, archiving.generation);
      return null;
    }
  } finally {
    keepAlive.stop();
  }
}

export async function applyArchiveOutcome(
  task: TaskRow,
  outcome: ArchiveOutcome,
  input: { attemptId: number | null; stagedPath: string; leaseMs: number },
): Promise<void> {
  const current = currentTaskRow(task.id);
  if (!current) return;
  // A lease reclaim may have requeued/handed the task to a new owner while the
  // archive was still running. The stale outcome must not overwrite that state,
  // bump the attempt or delete the staged file the retry depends on.
  if (current.generation !== task.generation || current.state !== 'archiving') {
    recordEvent({
      category: 'recovery',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 归档结果已丢弃：任务已被重新排队/接管`,
      data: {
        outcome: outcome.kind,
        staleGeneration: task.generation,
        currentGeneration: current.generation,
        currentState: current.state,
      },
    });
    return;
  }
  switch (outcome.kind) {
    case 'completed': {
      if (input.attemptId) {
        queue.finishAttempt(input.attemptId, {
          state: 'completed',
          bytes: current.total_bytes ?? current.progress_bytes,
          totalBytes: current.total_bytes,
        });
      }
      const completed = queue.transitionTask(current, {
        state: 'completed',
        errorCode: null,
        errorMessage: null,
        resultUnknown: false,
        nextRetryAt: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        progressBytes: current.total_bytes ?? current.progress_bytes,
      });
      if (completed) {
        recordEvent({
          category: 'task',
          refType: 'task',
          refId: task.id,
          message: `任务 #${task.id} 已完成入库`,
          data: { mediaFileId: outcome.mediaFileId },
        });
      }
      return;
    }
    case 'waiting_storage': {
      if (input.attemptId) {
        queue.finishAttempt(input.attemptId, {
          state: 'waiting_storage',
          errorCode: outcome.errorCode ?? 'storage_unavailable',
          errorMessage: outcome.errorMessage ?? '媒体目录不可用',
        });
      }
      queue.transitionTask(current, {
        state: 'waiting_storage',
        errorCode: outcome.errorCode ?? 'storage_unavailable',
        errorMessage: outcome.errorMessage ?? '媒体目录不可用',
        resultUnknown: false,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      queue.clearTaskArchiveProgress(current.id, current.generation);
      return;
    }
    case 'needs_review': {
      if (input.attemptId) {
        queue.finishAttempt(input.attemptId, {
          state: 'needs_review',
          errorCode: outcome.errorCode ?? 'needs_review',
          errorMessage: outcome.errorMessage ?? '需要人工核对',
        });
      }
      queue.transitionTask(current, {
        state: 'needs_review',
        errorCode: outcome.errorCode ?? 'needs_review',
        errorMessage: outcome.errorMessage ?? '需要人工核对',
        resultUnknown: false,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      queue.clearTaskArchiveProgress(current.id, current.generation);
      return;
    }
    case 'retry_scheduled': {
      if (input.attemptId) {
        queue.finishAttempt(input.attemptId, {
          state: 'failed',
          errorCode: outcome.errorCode ?? 'archive_failed',
          errorMessage: outcome.errorMessage ?? '归档失败',
        });
      }
      // task-21: keep the verified staged file so the retry re-archives it
      // instead of downloading it again (archive copy failures are transient).
      await scheduleRetryOrFail(current, {
        kind: 'retry',
        code: outcome.errorCode ?? 'archive_failed',
        message: outcome.errorMessage ?? '归档失败',
        retryAfterMs: outcome.nextRetryAt ? 0 : DEFAULT_RETRY_BACKOFF_MS,
      });
      queue.clearTaskArchiveProgress(current.id, current.generation);
      return;
    }
    case 'cancelled': {
      if (input.attemptId) {
        queue.finishAttempt(input.attemptId, {
          state: 'cancelled',
          errorCode: 'cancelled',
          errorMessage: '用户取消',
        });
      }
      await cleanupStaging(input.stagedPath);
      queue.releaseLease(current);
      queue.clearTaskArchiveProgress(current.id, current.generation);
      return;
    }
    default:
      return;
  }
}

async function finalizeFailure(
  task: TaskRow,
  attemptId: number | null,
  stagedPath: string,
  disposition: FailureDisposition,
): Promise<void> {
  if (attemptId) {
    queue.finishAttempt(attemptId, {
      state: 'failed',
      errorCode: disposition.code,
      errorMessage: disposition.message,
    });
  }
  // task-21: review states keep the verified staged bytes for a later
  // archive/manual follow-up; invalid or partial staging is discarded.
  if (disposition.kind !== 'review') await cleanupStaging(stagedPath);
  if (disposition.kind === 'network') {
    // task-14: transient network/stream failures have their own budget and never
    // consume `max_attempts`; the task stays retryable until the network limit.
    const current = currentTaskRow(task.id) ?? task;
    const retries = (current.network_retries ?? 0) + 1;
    const limit = queue.maxNetworkRetries();
    if (retries > limit) {
      const row = queue.transitionTask(current, {
        state: 'failed',
        errorCode: 'attempts_exhausted',
        errorMessage: `${disposition.message}（网络重试 ${retries} 次超过上限 ${limit}）`,
        nextRetryAt: null,
        resultUnknown: false,
        networkRetries: retries,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      if (row) {
        recordEvent({
          category: 'task',
          severity: 'error',
          refType: 'task',
          refId: task.id,
          message: `任务 #${task.id} 网络重试次数用尽（${retries}/${limit}），失败：${disposition.message}`,
          data: { networkRetries: retries },
        });
      }
      return;
    }
    const nextRetryAt = nextRetryIso(disposition.retryAfterMs ?? DEFAULT_RETRY_BACKOFF_MS);
    const row = queue.transitionTask(current, {
      state: 'waiting_network',
      errorCode: disposition.code,
      errorMessage: `${disposition.message}（网络重试第 ${retries}/${limit} 次）`,
      nextRetryAt,
      resultUnknown: false,
      networkRetries: retries,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 等待网络恢复（网络重试第 ${retries}/${limit} 次），将于 ${nextRetryAt} 重试`,
        data: { networkRetries: retries },
      });
    }
    return;
  }
  if (disposition.kind === 'auth') {
    const row = queue.transitionTask(task, {
      state: 'waiting_auth',
      errorCode: disposition.code,
      errorMessage: disposition.message,
      nextRetryAt: null,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 等待 Telegram 重新授权`,
      });
    }
    return;
  }
  if (disposition.kind === 'storage') {
    const row = queue.transitionTask(task, {
      state: 'waiting_storage',
      errorCode: disposition.code,
      errorMessage: disposition.message,
      nextRetryAt: null,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'storage',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 等待存储恢复：${disposition.message}`,
      });
    }
    return;
  }
  if (disposition.kind === 'fatal') {
    // task-14: hard failures (attachment truly gone, source message deleted, ...)
    // are retried until `hard_failures` reaches max_attempts, then failed.
    const current = currentTaskRow(task.id) ?? task;
    const hard = (current.hard_failures ?? 0) + 1;
    // 2026-12-05：网页类 fatal（页面瞬时读不到附件）喂给全局熔断器，并由
    // `fatalBackoffMs` 走 60s/300s 的指数退避。
    // 每条任务只报「本轮第一次硬失败」：同一条任务在窗口内反复硬失败只说明那一条
    // 消息读不到，不能当三条证据；判定「页面坏了」要看多条**不同**任务都在读不到
    // 附件（生产事故是 8 条不同任务）。也让「单任务重试到底」的硬失败预算语义不被
    // 熔断器搅乱。
    if (hard === 1) noteAdapterFailure(disposition.code);
    const limit = Math.max(1, current.max_attempts);
    if (hard >= limit) {
      const row = queue.transitionTask(current, {
        state: 'failed',
        errorCode: 'attempts_exhausted',
        errorMessage: `${disposition.message}（硬失败 ${hard}/${limit} 次）`,
        nextRetryAt: null,
        resultUnknown: false,
        hardFailures: hard,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      if (row) {
        recordEvent({
          category: 'task.failed_permanently',
          severity: 'error',
          refType: 'task',
          refId: task.id,
          message: `任务 #${task.id} 硬失败次数用尽（${hard}/${limit}），失败：${disposition.message}`,
          data: { hardFailures: hard },
        });
      }
      return;
    }
    const nextRetryAt = nextRetryIso(fatalBackoffMs(disposition.code, hard));
    const row = queue.transitionTask(current, {
      state: 'retry_scheduled',
      errorCode: disposition.code,
      errorMessage: `${disposition.message}（硬失败第 ${hard}/${limit} 次）`,
      nextRetryAt,
      resultUnknown: false,
      hardFailures: hard,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 计划于 ${nextRetryAt} 重试（${disposition.code}，硬失败第 ${hard}/${limit} 次）`,
        data: { hardFailures: hard },
      });
    }
    return;
  }
  if (disposition.kind === 'review') {
    const row = queue.transitionTask(task, {
      state: 'needs_review',
      errorCode: disposition.code,
      errorMessage: disposition.message,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'task',
        severity: 'warning',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 需要人工核对（${disposition.code}）：${disposition.message}`,
      });
    }
    return;
  }
  if (disposition.kind === 'flood') {
    await scheduleRetryOrFail(task, disposition);
    return;
  }
  await scheduleRetryOrFail(task, disposition);
}

async function scheduleRetryOrFail(
  task: TaskRow,
  disposition: FailureDisposition,
): Promise<void> {
  // task-14: "other" failures (unknown errors, flood waits, truncation retries)
  // are hard failures and only exhaust `max_attempts` when hard_failures does.
  const current = currentTaskRow(task.id) ?? task;
  const hard = (current.hard_failures ?? 0) + 1;
  const limit = Math.max(1, current.max_attempts);
  if (hard >= limit) {
    const row = queue.transitionTask(current, {
      state: 'failed',
      errorCode: 'attempts_exhausted',
      errorMessage: `${disposition.message}（硬失败 ${hard}/${limit} 次）`,
      nextRetryAt: null,
      resultUnknown: false,
      hardFailures: hard,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) {
      recordEvent({
        category: 'task.failed_permanently',
        severity: 'error',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 硬失败次数用尽（${hard}/${limit}），失败：${disposition.message}`,
        data: { hardFailures: hard },
      });
    }
    return;
  }
  const nextRetryAt = nextRetryIso(disposition.retryAfterMs ?? DEFAULT_RETRY_BACKOFF_MS);
  const row = queue.transitionTask(current, {
    state: 'retry_scheduled',
    errorCode: disposition.code,
    errorMessage: disposition.message,
    nextRetryAt,
    resultUnknown: false,
    hardFailures: hard,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  if (row) {
    recordEvent({
      category: 'task',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 计划于 ${nextRetryAt} 重试（${disposition.code}，硬失败第 ${hard}/${limit} 次）`,
      data: { hardFailures: hard },
    });
  }
}

async function finishLostOwnership(
  task: TaskRow,
  attemptId: number,
  stagedPath: string,
): Promise<void> {
  queue.finishAttempt(attemptId, {
    state: 'lost_lease',
    errorCode: 'stale_generation',
    errorMessage: '任务状态已被取消或由新执行者接管',
  });
  await cleanupStaging(stagedPath);
  queue.releaseLease(task);
}

async function cleanupStaging(stagedPath: string): Promise<void> {
  const attemptDir = path.dirname(stagedPath);
  await rm(attemptDir, { recursive: true, force: true }).catch(() => undefined);
  await rmdir(path.dirname(attemptDir)).catch(() => undefined);
}

/** Attempt rows for a task, newest attempt last (used by routes). */
export function attemptsForTask(taskId: number): TaskAttemptRow[] {
  return queue.listAttempts(taskId);
}

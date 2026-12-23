/**
 * Split-期 segment auto-merge (docs/implementation/variety-multiseg-plan.md §11).
 *
 * Once every observed segment of a 期 is archived, a background tick concatenates
 * the segments into the canonical ` - segN`-free path using ffmpeg's concat
 * demuxer with `-c copy` (no re-encoding) and then replaces the per-segment
 * `media_files` rows with a single merged row.
 *
 * Safety invariants (plan §11.4):
 *  - never overwrite an unknown canonical file; a file that already exists for
 *    the unit is either claimed after a probe+duration check (crash recovery),
 *    or the job fails and every segment is kept;
 *  - a legacy seg1 archived under the canonical name is renamed to ` - seg1`
 *    (DB path first) before merging and restored if the merge fails before
 *    publishing;
 *  - segment rows/files are deleted only after the merged row is durable and
 *    verified, so a unit always has either the canonical file or its segments;
 *  - `running` jobs older than 30 minutes are reclaimed as retryable failures.
 *
 * Env: `FFMPEG_PATH` / `FFPROBE_PATH` (default `ffmpeg` / `ffprobe`);
 * `MEDIA_MERGE_ENABLED=0` disables the worker.
 *
 * Known limitation: a gap in segment numbers (e.g. 1/2/4) is never merged; the
 * unit stays on backoff and every file is preserved.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { copyFile, link, mkdir, rename, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { newId, nowIso, pathExists, safeUnlink, sha256File } from '../lib/util.ts';
import { mergeWorkDir, stagedMediaRoot } from '../lib/media.ts';
import {
  buildMediaRelativePath,
  ensureMediaFileRecord,
  normalizeSegmentIndex,
  publishExclusive,
  resolveMediaAbsolutePath,
} from './archive.ts';
import { VERIFY_STATES, type MediaFileRow } from './media-files.ts';
import { segmentMaps, unitComplete, unitKey, usableMediaSql, type SegmentMaps } from './units.ts';
import { usableCandidates } from './candidates.ts';
import { isMaintenanceActive } from './maintenance.ts';
import { releaseMediaLane, tryAcquireMediaLane } from './media-lane.ts';
import { getSettings, probeStorage } from './settings.ts';

const RUNNING_STALE_MS = 30 * 60 * 1000;

/* ------------------------------------------------- 子进程硬超时（R3） */

/**
 * ffmpeg/ffprobe 的硬超时（R3）。改造前 `runProcess` 没有 timeout/kill：
 * 一次挂死的 ffmpeg 会永久占住合并车道（`media-lane.ts` 的 merge 车道单飞），
 * 后续合并随之永久停摆，而且没有任何规则能说出原因。
 *
 * 取值：默认 2 小时（7 GB 级 `-c copy` 合并的正常耗时是**分钟**级，2 小时只可能
 * 是真的挂死）；再按分段数/输入体积线性放宽，避免「大合集正常但被误杀」。
 */
export const DEFAULT_PROCESS_TIMEOUT_MS = 2 * 60 * 60_000;
/** 超时后 SIGTERM → 宽限 → SIGKILL（ffmpeg 收到 SIGTERM 会自己收尾临时文件）。 */
export const PROCESS_KILL_GRACE_MS = 5_000;
/** 每多一个分段放宽的时长。 */
export const MERGE_TIMEOUT_PER_SEGMENT_MS = 5 * 60_000;
/** 每 GiB 输入放宽的时长。 */
export const MERGE_TIMEOUT_PER_GIB_MS = 2 * 60_000;
/** 估算上限：再慢也不该超过 6 小时，超过就是故障，让超时把它打回重试。 */
export const MAX_PROCESS_TIMEOUT_MS = 6 * 60 * 60_000;
/**
 * ffprobe 的硬超时：只读文件头，正常是毫秒级，2 分钟已经是天文数字。
 * **不跟随测试 seam**（`setProcessTimeoutsForTests` 压的是合并超时），
 * 否则「把合并超时压到 300ms 跑用例」会把真实的 ffprobe 一起掐死。
 */
export const FFPROBE_TIMEOUT_MS = 2 * 60_000;
/**
 * 合并占用合并车道超过这个时长就记一条 warning（R3 可观测性）。
 * 合并车道与下载车道相互独立，告警只记录本次合并占了多久。
 */
export const MERGE_LANE_WARN_MS = 30 * 60_000;

/** 测试 seam：覆盖超时/宽限/车道告警阈值（`null` = 恢复默认）。 */
export interface ProcessTimeoutOverrides {
  /**
   * 合并的**最终**超时（毫秒）：一旦设置就直接生效，不再叠加分段/体积放宽项。
   * 测试用它把「2 小时」压到几百毫秒；生产排障也可以临时把它调小。
   */
  timeoutMs?: number;
  killGraceMs?: number;
  laneWarnMs?: number;
}

let processTimeoutOverrides: ProcessTimeoutOverrides | null = null;

export function setProcessTimeoutsForTests(overrides: ProcessTimeoutOverrides | null): void {
  processTimeoutOverrides = overrides;
}

function processTimeoutMs(): number {
  return processTimeoutOverrides?.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
}

function processKillGraceMs(): number {
  return processTimeoutOverrides?.killGraceMs ?? PROCESS_KILL_GRACE_MS;
}

function mergeLaneWarnMs(): number {
  return processTimeoutOverrides?.laneWarnMs ?? MERGE_LANE_WARN_MS;
}

/**
 * 合并超时估算：`默认 2h + 每多一个分段 5min + 每 GiB 输入 2min`，封顶 6h。
 * 只用于 ffmpeg 合并这一次调用；ffprobe 走默认值（它只读头，2h 已经是天文数字）。
 */
export function estimateMergeTimeoutMs(input: { segments: number; bytes: number }): number {
  if (processTimeoutOverrides?.timeoutMs !== undefined) {
    return Math.max(1, Math.trunc(processTimeoutOverrides.timeoutMs));
  }
  const segments = Number.isFinite(input.segments) ? Math.max(1, Math.trunc(input.segments)) : 1;
  const bytes = Number.isFinite(input.bytes) && input.bytes > 0 ? input.bytes : 0;
  const estimate =
    processTimeoutMs() +
    Math.max(0, segments - 1) * MERGE_TIMEOUT_PER_SEGMENT_MS +
    (bytes / 1024 ** 3) * MERGE_TIMEOUT_PER_GIB_MS;
  return Math.min(MAX_PROCESS_TIMEOUT_MS, Math.round(estimate));
}

/** 正在运行的重型子进程（ffmpeg/ffprobe），供关闭收尾统一发信号（R5）。 */
const activeChildren = new Set<ChildProcess>();

/** 诊断/测试：当前在跑的重型子进程数。 */
export function activeChildProcessCount(): number {
  return activeChildren.size;
}
const RETRY_BACKOFF_MS = [10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
/** After this many failures the job stays `failed` for manual handling. */
const MAX_MERGE_ATTEMPTS = 4;
const DURATION_MIN_TOLERANCE_SECONDS = 5;
const DURATION_TOLERANCE_RATIO = 0.02;

export type MediaMergeOutcome =
  'disabled' | 'maintenance' | 'idle' | 'busy' | 'merged' | 'adopted' | 'cleaned' | 'skipped' | 'failed';

export interface MediaMergeTickResult {
  processed: boolean;
  outcome: MediaMergeOutcome;
  episodeId?: number;
  error?: string;
}

interface MergeJobRow {
  episode_id: number;
  drama_id: number;
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MergeEpisodeRow {
  id: number;
  drama_id: number;
  season_number: number;
  episode_number: number;
  air_date: string | null;
  part: number | null;
}

interface MergeDramaRow {
  id: number;
  title: string;
  year: number | null;
  media_type: string | null;
}

interface MergeCandidateUnit {
  episode_id: number;
  drama_id: number;
  merged_count: number;
  segment_rows: number;
}

interface ProcessedInput {
  row: MediaFileRow | null;
  absolutePath: string;
  sizeBytes: number;
  durationSeconds: number;
  probe: MergeProbe;
}

interface MergeProbe {
  durationSeconds: number;
  formatName: string;
  hasVideo: boolean;
  videoCodec: string | null;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
  audioCodec: string | null;
}

/* --------------------------------------------------------------- env / fs */

function mergeEnabled(): boolean {
  const raw = process.env.MEDIA_MERGE_ENABLED;
  return raw === undefined || !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

function ffmpegPath(): string {
  return process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

function ffprobePath(): string {
  return process.env.FFPROBE_PATH?.trim() || 'ffprobe';
}

function segmentSuffixRelativePath(relativePath: string, segment: number): string {
  const ext = path.posix.extname(relativePath);
  const stem = ext ? relativePath.slice(0, relativePath.length - ext.length) : relativePath;
  return `${stem} - seg${segment}${ext}`;
}

export interface RunProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  /** `true` = 命中硬超时，已按 SIGTERM → SIGKILL 收掉（结构化失败，不是异常）。 */
  timedOut: boolean;
  /** `true` = 收到了 SIGTERM/SIGKILL（超时或关闭收尾），进程可能不是正常退出。 */
  killed: boolean;
}

/**
 * 跑一个子进程，带**硬超时**（R3）。
 *
 * 语义刻意做成「超时 = 结构化失败」而不是 reject：调用方都在 `code !== 0` 上
 * 抛带 stderr 的业务错误，超时走同一条路就能让 `media.merge_failed` 事件带上
 * 「超时」这句话，而不是一个没人 catch 的 rejection。
 *
 * 超时处置：SIGTERM → 宽限 `killGraceMs`（默认 5s）→ SIGKILL。子进程挂在整个
 * 模块的 `activeChildren` 上，关闭收尾（`terminateActiveChildProcesses`）用同一条
 * kill 路径给它发信号（R5）。
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: { timeoutMs?: number; killGraceMs?: number } = {},
): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? processTimeoutMs();
    const killGraceMs = options.killGraceMs ?? processKillGraceMs();
    let child: ChildProcess;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;

    const stopKillTimer = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timeoutTimer = setTimeout(
      () => {
        timedOut = true;
        killed = true;
        child.kill('SIGTERM');
        // ffmpeg 偶尔对 SIGTERM 无反应（卡在内核 IO 上），宽限后强杀。
        killTimer = setTimeout(
          () => {
            child.kill('SIGKILL');
          },
          Math.max(0, killGraceMs),
        );
        killTimer.unref?.();
      },
      Math.max(1, timeoutMs),
    );
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      stopKillTimer();
      activeChildren.delete(child);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      stopKillTimer();
      activeChildren.delete(child);
      if (signal !== null && signal !== undefined) killed = true;
      const note = timedOut
        ? `\n[timeout] 子进程超过 ${Math.round(timeoutMs / 1000)}s 未结束，已终止（${signal ?? 'SIGTERM/SIGKILL'}）`
        : '';
      resolve({
        code: code ?? -1,
        stdout,
        stderr: note ? `${stderr}${note}` : stderr,
        timedOut,
        killed,
      });
    });
  });
}

/**
 * 关闭收尾（R5）：给所有在跑的重型子进程发信号，复用 `runProcess` 的 kill 语义。
 *
 * 顺序与 `runProcess` 的超时处置一致：SIGTERM → 宽限 `graceMs` → SIGKILL。
 * 只发信号、不 await 业务结果：子进程 close 后 `runProcess` 自己 resolve，
 * 合并 tick 会照常走 `catch`（记 `media.merge_failed`）并释放车道。
 */
export async function terminateActiveChildProcesses(options: { graceMs?: number } = {}): Promise<number> {
  const children = [...activeChildren];
  if (children.length === 0) return 0;
  const graceMs = Math.max(0, options.graceMs ?? PROCESS_KILL_GRACE_MS);
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + graceMs;
  while (activeChildren.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
  return children.length;
}

/* ------------------------------------------------------------------ probe */

interface RawProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
}

interface RawProbeJson {
  streams?: RawProbeStream[];
  format?: { format_name?: string; duration?: string };
}

async function probeFile(absolutePath: string): Promise<MergeProbe> {
  const result = await runProcess(
    ffprobePath(),
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', absolutePath],
    { timeoutMs: FFPROBE_TIMEOUT_MS },
  );
  if (result.code !== 0) {
    throw new Error(`ffprobe 失败（${path.basename(absolutePath)}）：${result.stderr.trim().slice(0, 400)}`);
  }
  let parsed: RawProbeJson;
  try {
    parsed = JSON.parse(result.stdout) as RawProbeJson;
  } catch {
    throw new Error(`ffprobe 输出无法解析（${path.basename(absolutePath)}）`);
  }
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const durations = streams
    .map((stream) => Number(stream.duration))
    .filter((value) => Number.isFinite(value) && value > 0);
  const formatDuration = Number(parsed.format?.duration);
  const durationSeconds = Number.isFinite(formatDuration)
    ? formatDuration
    : durations.length > 0
      ? Math.max(...durations)
      : 0;
  return {
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    formatName: parsed.format?.format_name ?? '',
    hasVideo: video !== undefined,
    videoCodec: video?.codec_name ?? null,
    width: typeof video?.width === 'number' ? video.width : null,
    height: typeof video?.height === 'number' ? video.height : null,
    hasAudio: audio !== undefined,
    audioCodec: audio?.codec_name ?? null,
  };
}

function assertCompatibleStreams(inputs: readonly ProcessedInput[], probes: readonly MergeProbe[]): void {
  const first = probes[0];
  if (!first) throw new Error('没有可合并的输入');
  if (!first.hasVideo) throw new Error('输入缺少视频流');
  for (let index = 0; index < probes.length; index += 1) {
    const probe = probes[index] as MergeProbe;
    const label = path.basename(inputs[index]?.absolutePath ?? `input-${index}`);
    if (!probe.hasVideo) throw new Error(`输入 ${label} 缺少视频流`);
    if (probe.formatName !== first.formatName) {
      throw new Error(`输入容器不一致（${label}: ${probe.formatName} ≠ ${first.formatName}）`);
    }
    if (
      probe.videoCodec !== first.videoCodec ||
      probe.width !== first.width ||
      probe.height !== first.height
    ) {
      throw new Error(
        `输入视频参数不一致（${label}: ${probe.videoCodec} ${probe.width}x${probe.height}` +
          ` ≠ ${first.videoCodec} ${first.width}x${first.height}）`,
      );
    }
    if (probe.hasAudio !== first.hasAudio) {
      throw new Error(`输入音轨存在性不一致（${label}）`);
    }
    if (probe.hasAudio && probe.audioCodec !== first.audioCodec) {
      throw new Error(`输入音频编码不一致（${label}: ${probe.audioCodec} ≠ ${first.audioCodec}）`);
    }
  }
}

function durationMatches(actualSeconds: number, expectedSeconds: number): boolean {
  const tolerance = Math.max(DURATION_MIN_TOLERANCE_SECONDS, expectedSeconds * DURATION_TOLERANCE_RATIO);
  return Math.abs(actualSeconds - expectedSeconds) <= tolerance;
}

/* ------------------------------------------------------------------- jobs */

function getJob(episodeId: number): MergeJobRow | undefined {
  return get<MergeJobRow>('SELECT * FROM media_merge_jobs WHERE episode_id = ?', episodeId);
}

function ensureJob(episodeId: number, dramaId: number): MergeJobRow {
  const existing = getJob(episodeId);
  if (existing) return existing;
  const stamp = nowIso();
  run(
    `INSERT INTO media_merge_jobs
       (episode_id, drama_id, state, attempts, last_error, next_retry_at, created_at, updated_at)
     VALUES (?, ?, 'pending', 0, NULL, NULL, ?, ?)
     ON CONFLICT(episode_id) DO NOTHING`,
    episodeId,
    dramaId,
    stamp,
    stamp,
  );
  const row = getJob(episodeId);
  if (!row) throw new Error(`failed to persist media merge job for episode ${episodeId}`);
  return row;
}

function markJobRunning(episodeId: number): void {
  run(
    `UPDATE media_merge_jobs
        SET state = 'running', updated_at = ?
      WHERE episode_id = ?`,
    nowIso(),
    episodeId,
  );
}

function markJobDone(episodeId: number): void {
  run(
    `UPDATE media_merge_jobs
        SET state = 'done', last_error = NULL, next_retry_at = NULL, updated_at = ?
      WHERE episode_id = ?`,
    nowIso(),
    episodeId,
  );
}

function backoffForAttempt(attempts: number): string | null {
  if (attempts >= MAX_MERGE_ATTEMPTS) return null;
  const delay = RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)] ?? 0;
  return new Date(Date.now() + delay).toISOString();
}

function markJobFailed(episodeId: number, attempts: number, error: string): void {
  run(
    `UPDATE media_merge_jobs
        SET state = 'failed', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ?
      WHERE episode_id = ?`,
    attempts,
    error.slice(0, 1000),
    backoffForAttempt(attempts),
    nowIso(),
    episodeId,
  );
}

/** Non-retryable: needs a human to split the collapsed 期1/期2 unit. */
function markJobSkipped(episodeId: number, reason: string): void {
  run(
    `UPDATE media_merge_jobs
        SET state = 'skipped', last_error = ?, next_retry_at = NULL, updated_at = ?
      WHERE episode_id = ?`,
    reason.slice(0, 1000),
    nowIso(),
    episodeId,
  );
}

/** Reclaim `running` jobs left behind by a crash (>30min); retry them. */
function reclaimStaleJobs(nowMs: number): void {
  const cutoff = nowMs - RUNNING_STALE_MS;
  const stale = all<MergeJobRow>(`SELECT * FROM media_merge_jobs WHERE state = 'running'`);
  for (const job of stale) {
    const updated = Date.parse(job.updated_at);
    if (Number.isFinite(updated) && updated >= cutoff) continue;
    const attempts = job.attempts + 1;
    const nextRetry = attempts >= MAX_MERGE_ATTEMPTS ? null : nowIso();
    run(
      `UPDATE media_merge_jobs
          SET state = 'failed', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ?
        WHERE episode_id = ?`,
      attempts,
      '合并进程超时（running 超过 30 分钟），已回收并允许重试',
      nextRetry,
      nowIso(),
      job.episode_id,
    );
  }
}

/**
 * Returns the job when it is due. A `done` job only becomes due again when new
 * work exists (a higher segment arrived, or covered leftovers need cleanup);
 * permanently failed jobs stay parked.
 */
function selectDueJob(
  episodeId: number,
  dramaId: number,
  hasWork: boolean,
  nowMs: number,
): MergeJobRow | null {
  let job = ensureJob(episodeId, dramaId);
  // Non-retryable until a human splits the collapsed 期 unit (D4).
  if (job.state === 'skipped') return null;
  if (job.state === 'done') {
    if (!hasWork) return null;
    run(
      `UPDATE media_merge_jobs
          SET state = 'pending', last_error = NULL, next_retry_at = NULL, updated_at = ?
        WHERE episode_id = ?`,
      nowIso(),
      episodeId,
    );
    job = getJob(episodeId) ?? job;
  }
  if (job.state === 'running') return null;
  if (job.state === 'failed') {
    if (job.attempts >= MAX_MERGE_ATTEMPTS && job.next_retry_at === null) return null;
    if (job.next_retry_at !== null) {
      const due = Date.parse(job.next_retry_at);
      if (Number.isFinite(due) && due > nowMs) return null;
    }
  }
  return job;
}

/* -------------------------------------------------------------- discovery */

function loadSegmentRows(episodeId: number): MediaFileRow[] {
  const rows = all<MediaFileRow>(
    `SELECT * FROM media_files
      WHERE episode_id = ? AND ${usableMediaSql('media_files')} AND merged_at IS NULL
      ORDER BY id ASC`,
    episodeId,
  );
  // One row per segment: keep the first (oldest) row if a duplicate slipped in.
  const bySegment = new Map<number, MediaFileRow>();
  for (const row of rows) {
    const segment = normalizeSegmentIndex(row.segment_index);
    if (!bySegment.has(segment)) bySegment.set(segment, row);
  }
  return [...bySegment.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1] as MediaFileRow);
}

function loadMergedRow(episodeId: number): MediaFileRow | undefined {
  return get<MediaFileRow>(
    `SELECT * FROM media_files
      WHERE episode_id = ? AND ${usableMediaSql('media_files')} AND merged_at IS NOT NULL
      ORDER BY id ASC LIMIT 1`,
    episodeId,
  );
}

/** Only a gap-free run of segments can be appended without corrupting the file. */
function contiguousFrom(rows: readonly MediaFileRow[], firstSegment: number): MediaFileRow[] {
  const selected: MediaFileRow[] = [];
  let next = firstSegment;
  for (const row of rows) {
    const segment = normalizeSegmentIndex(row.segment_index);
    if (segment < next) continue;
    if (segment > next) break;
    selected.push(row);
    next += 1;
  }
  return selected;
}

/**
 * Known part-slot limitation: `20261022期1` and `期2` collapse into one date
 * episode unit. Their segment files carry different `segment_base` groups, so
 * concatenating them would mix two different 期. Never auto-merge such a unit.
 */
function queryUnitSegmentBases(episode: MergeEpisodeRow): string[] {
  const bases = new Set<string>();
  for (const row of usableCandidates(episode.drama_id, {
    season: episode.season_number,
    episode: episode.episode_number,
  })) {
    const base = (row.segment_base ?? '').trim();
    if (base === '') continue;
    bases.add(base);
  }
  return [...bases].sort((left, right) => left.localeCompare(right));
}

function discoverCandidateUnits(): MergeCandidateUnit[] {
  return all<MergeCandidateUnit>(
    `SELECT e.id AS episode_id,
            e.drama_id AS drama_id,
            MAX(CASE WHEN m.merged_at IS NOT NULL THEN COALESCE(m.merged_segment_count, 0) ELSE 0 END)
              AS merged_count,
            COUNT(DISTINCT CASE WHEN m.merged_at IS NULL
                                THEN COALESCE(m.segment_index, 1) END) AS segment_rows
       FROM episodes e
       JOIN dramas d ON d.id = e.drama_id
       JOIN media_files m ON m.episode_id = e.id
      WHERE ${usableMediaSql('m')}
        AND d.media_type = 'variety'
      GROUP BY e.id
     HAVING (MAX(CASE WHEN m.merged_at IS NOT NULL THEN 1 ELSE 0 END) = 1
             AND COUNT(DISTINCT CASE WHEN m.merged_at IS NULL
                                     THEN COALESCE(m.segment_index, 1) END) > 0)
         OR (MAX(CASE WHEN m.merged_at IS NOT NULL THEN 1 ELSE 0 END) = 0
             AND COUNT(DISTINCT CASE WHEN m.merged_at IS NULL
                                     THEN COALESCE(m.segment_index, 1) END) >= 2)
      ORDER BY e.id ASC`,
  );
}

/** Segment rows whose segment number is already covered by the merged product. */
function loadCoveredSegmentRows(episodeId: number, maxSegment: number): MediaFileRow[] {
  return all<MediaFileRow>(
    `SELECT * FROM media_files
      WHERE episode_id = ? AND ${usableMediaSql('media_files')} AND merged_at IS NULL
        AND COALESCE(segment_index, 1) <= ?
      ORDER BY id ASC`,
    episodeId,
    maxSegment,
  );
}

async function deleteCoveredSegments(
  episodeId: number,
  maxSegment: number,
  canonicalAbsolutePath: string,
): Promise<number> {
  const rows = loadCoveredSegmentRows(episodeId, maxSegment);
  await deleteMergedSegments(rows, canonicalAbsolutePath);
  return rows.length;
}

/* ------------------------------------- staging work dir & verified publish */

/** link() 在这些 errno 上意味着「不能直接硬链接」：跨卷或文件系统不支持。 */
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES']);

function errnoCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException).code ?? 'unknown');
}

/**
 * Copy the verified merge output to a hidden temporary file on the media volume
 * and verify size + SHA-256 before it can be renamed/linked to the canonical
 * name. The hidden file is removed on any failure; a crash may leave only a
 * hidden `.drama-publish-*` temp, never a partial canonical file.
 */
async function hiddenPublishCopy(
  sourcePath: string,
  canonicalAbsolutePath: string,
  expectedSize: number,
  expectedSha256: string,
  label: string,
): Promise<string> {
  const canonicalDir = path.dirname(canonicalAbsolutePath);
  await mkdir(canonicalDir, { recursive: true });
  const extension = path.extname(canonicalAbsolutePath) || '.mp4';
  const hidden = path.join(canonicalDir, `.drama-publish-${newId()}${extension}`);
  try {
    await copyFile(sourcePath, hidden);
    const info = await stat(hidden);
    const actualSha = info.size === expectedSize ? await sha256File(hidden) : null;
    if (info.size !== expectedSize || actualSha !== expectedSha256) {
      throw new Error(`${label}：媒体卷副本校验失败（${info.size} 字节）`);
    }
    return hidden;
  } catch (error) {
    await safeUnlink(hidden);
    throw error;
  }
}

/** First merge: exclusive publish; an unknown canonical is never overwritten. */
async function publishFirstMergeOutput(
  tempOutput: string,
  canonicalAbsolutePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<void> {
  await mkdir(path.dirname(canonicalAbsolutePath), { recursive: true });
  // 同一卷：link 是原子且独占的（目标已存在返回 EEXIST），零拷贝。本进程随后会
  // 删除暂存工作区里的 tempOutput。
  try {
    await link(tempOutput, canonicalAbsolutePath);
    return;
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') {
      const existingSha = await sha256File(canonicalAbsolutePath);
      if (existingSha !== expectedSha256) {
        throw new Error(
          `canonical 已存在且内容不同，拒绝覆盖未知文件：${path.basename(canonicalAbsolutePath)}`,
        );
      }
      return;
    }
    if (!LINK_FALLBACK_CODES.has(code)) {
      throw new Error(`无法发布合并产物（link 失败: ${code}），已保留分段`);
    }
  }
  // 跨卷/不支持硬链接：先复制到 mediaDir 的隐藏临时文件并校验，再用独占发布原语。
  const hidden = await hiddenPublishCopy(
    tempOutput,
    canonicalAbsolutePath,
    expectedSize,
    expectedSha256,
    '合并产物发布',
  );
  try {
    const published = await publishExclusive(hidden, canonicalAbsolutePath, expectedSha256);
    if (published.outcome === 'conflict' || published.outcome === 'unsupported') {
      throw new Error(published.reason ?? '发布合并产物失败，已保留分段');
    }
    if (published.outcome === 'copied') {
      // 无硬链接文件系统上的独占复制回退：发布后再校验一次，坏文件不留在 canonical。
      const info = await stat(canonicalAbsolutePath).catch(() => null);
      const actualSha = info && info.size === expectedSize ? await sha256File(canonicalAbsolutePath) : null;
      if (!info || info.size !== expectedSize || actualSha !== expectedSha256) {
        await safeUnlink(canonicalAbsolutePath);
        throw new Error('合并产物发布后校验失败，已保留分段');
      }
    }
  } finally {
    await safeUnlink(hidden);
  }
}

/**
 * Append: replace the canonical file this system already owns. Same-volume
 * rename is atomic; cross-volume copies to a hidden temp in mediaDir, verifies,
 * then renames over the canonical. Any failure before the final rename leaves
 * the old canonical in place.
 */
async function replaceCanonicalOutput(
  tempOutput: string,
  canonicalAbsolutePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<void> {
  try {
    await rename(tempOutput, canonicalAbsolutePath);
    return;
  } catch (error) {
    if (errnoCode(error) !== 'EXDEV') throw error;
  }
  const hidden = await hiddenPublishCopy(
    tempOutput,
    canonicalAbsolutePath,
    expectedSize,
    expectedSha256,
    '合并产物追加发布',
  );
  try {
    await rename(hidden, canonicalAbsolutePath);
  } catch (error) {
    await safeUnlink(hidden);
    throw error;
  }
}

/** Best-effort: drop empty staged directories left behind after segment deletion. */
async function pruneEmptyStagedParents(absolutePath: string): Promise<void> {
  const stagedRoot = path.resolve(stagedMediaRoot(getSettings().downloadsDir));
  const isInside = (candidate: string): boolean => {
    const relative = path.relative(stagedRoot, candidate);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  };
  const resolved = path.resolve(absolutePath);
  if (!isInside(resolved)) return;
  let dir = path.dirname(resolved);
  while (isInside(dir)) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/* --------------------------------------------------------------- merging */

async function processUnit(unit: MergeCandidateUnit): Promise<'merged' | 'adopted'> {
  const episode = get<MergeEpisodeRow>(
    `SELECT id, drama_id, season_number, episode_number, air_date, part
       FROM episodes WHERE id = ?`,
    unit.episode_id,
  );
  if (!episode) throw new Error(`合并目标集不存在（episode ${unit.episode_id}）`);
  const drama = get<MergeDramaRow>(
    'SELECT id, title, year, media_type FROM dramas WHERE id = ?',
    episode.drama_id,
  );
  if (!drama) throw new Error(`合并目标剧集不存在（drama ${episode.drama_id}）`);
  // Intrinsic rule: split-segment merging belongs to the variety media type.
  // Discovery already filters this; the guard keeps a stale/renamed drama from
  // ever being merged through a race or a directly constructed unit.
  if (drama.media_type !== 'variety') {
    throw new Error(`非综艺剧集不参与分段合并（drama ${drama.id} media_type=${drama.media_type ?? 'null'}）`);
  }

  const mergedRow = loadMergedRow(episode.id);
  const mergedCount = mergedRow ? Math.max(0, Math.trunc(Number(mergedRow.merged_segment_count ?? 0))) : 0;
  let segmentRows = loadSegmentRows(episode.id);

  const quality = mergedRow?.quality ?? segmentRows[0]?.quality ?? null;
  // Existing merged rows may still use a legacy titled filename. Append/cleanup
  // must keep publishing to that exact path; only a FIRST merge computes the
  // (title-less, quality-less) canonical name.
  const canonicalRelativePath =
    mergedRow?.path ??
    buildMediaRelativePath({
      title: drama.title,
      year: drama.year,
      season: episode.season_number,
      episode: episode.episode_number,
      quality,
      airDate: episode.air_date,
      part: episode.part,
      segment: 1,
      omitQuality: true,
    });
  const canonicalAbsolutePath = resolveMediaAbsolutePath(canonicalRelativePath);

  let canonicalOwnerRename: {
    mediaId: number;
    segment: number;
    fromAbs: string;
    toAbs: string;
    fromRel: string;
    toRel: string;
  } | null = null;
  let published = false;
  let tempOutput: string | null = null;
  let listFile: string | null = null;

  const restoreCanonicalOwner = async (): Promise<void> => {
    if (!canonicalOwnerRename || published) return;
    const renameInfo = canonicalOwnerRename;
    canonicalOwnerRename = null;
    try {
      if (await pathExists(renameInfo.toAbs)) {
        if (await pathExists(renameInfo.fromAbs)) return;
        await rename(renameInfo.toAbs, renameInfo.fromAbs);
      }
      run('UPDATE media_files SET path = ? WHERE id = ?', renameInfo.fromRel, renameInfo.mediaId);
    } catch (error) {
      recordEvent({
        category: 'media',
        severity: 'error',
        refType: 'episode',
        refId: episode.id,
        message: `media.merge_rollback_failed：分段文件回滚失败（${(error as Error).message}）`,
        data: { episodeId: episode.id, rename: renameInfo },
      });
    }
  };

  try {
    // A legacy segment archived under the canonical name (usually seg1) must be
    // moved to its ` - segN` name before the canonical name is used for output.
    //
    // D2 crash recovery: the DB and filesystem may disagree after an interrupted
    // rename. Both states are normalised here:
    //   (a) DB path == canonical, file already at ` - segN` → repair DB path;
    //   (b) DB path == ` - segN`, file still at canonical → move file to alt.
    // The normal move is DB-first so an interruption is always one of (a)/(b);
    // a failed rename restores the DB path immediately.
    if (!mergedRow) {
      for (const row of segmentRows) {
        const segment = normalizeSegmentIndex(row.segment_index);
        const altRelative = segmentSuffixRelativePath(canonicalRelativePath, segment);
        if (row.path !== canonicalRelativePath && row.path !== altRelative) continue;
        const altAbsolute = resolveMediaAbsolutePath(altRelative);
        const canonicalExists = await pathExists(canonicalAbsolutePath);
        const altExists = await pathExists(altAbsolute);

        if (row.path === canonicalRelativePath) {
          if (!canonicalExists && altExists) {
            // State (a): rename landed, DB update did not.
            run('UPDATE media_files SET path = ? WHERE id = ?', altRelative, row.id);
            row.path = altRelative;
            canonicalOwnerRename = {
              mediaId: row.id,
              segment,
              fromAbs: canonicalAbsolutePath,
              toAbs: altAbsolute,
              fromRel: canonicalRelativePath,
              toRel: altRelative,
            };
          } else if (canonicalExists && !altExists) {
            // Normal move: DB first, then rename. A crash between the two is
            // recovered as state (b) on the next tick.
            run('UPDATE media_files SET path = ? WHERE id = ?', altRelative, row.id);
            try {
              await rename(canonicalAbsolutePath, altAbsolute);
            } catch (error) {
              run('UPDATE media_files SET path = ? WHERE id = ?', canonicalRelativePath, row.id);
              throw new Error(
                `重命名分段文件失败（${row.path} → ${altRelative}）：${(error as Error).message}`,
              );
            }
            row.path = altRelative;
            canonicalOwnerRename = {
              mediaId: row.id,
              segment,
              fromAbs: canonicalAbsolutePath,
              toAbs: altAbsolute,
              fromRel: canonicalRelativePath,
              toRel: altRelative,
            };
          } else if (!canonicalExists && !altExists) {
            throw new Error(`占用 canonical 名称的分段文件不存在，无法安全合并：${row.path}`);
          } else {
            throw new Error(
              `canonical 与分段目标名同时存在，拒绝覆盖：${canonicalRelativePath} / ${altRelative}`,
            );
          }
          break;
        }

        // row.path === altRelative
        if (!altExists && canonicalExists) {
          // State (b): DB update landed, rename did not.
          await rename(canonicalAbsolutePath, altAbsolute);
          canonicalOwnerRename = {
            mediaId: row.id,
            segment,
            fromAbs: canonicalAbsolutePath,
            toAbs: altAbsolute,
            fromRel: canonicalRelativePath,
            toRel: altRelative,
          };
        } else if (!altExists && !canonicalExists) {
          throw new Error(`分段文件缺失，无法安全合并：${row.path}`);
        }
        break;
      }
      segmentRows = loadSegmentRows(episode.id);
    }

    const newSegmentRows = mergedRow
      ? contiguousFrom(
          segmentRows.filter((row) => normalizeSegmentIndex(row.segment_index) > mergedCount),
          mergedCount + 1,
        )
      : contiguousFrom(segmentRows, 1);

    if (mergedRow && newSegmentRows.length === 0) {
      throw new Error(`新分段不连续：缺少 seg${mergedCount + 1}，已保留现有合并文件与分段`);
    }
    if (!mergedRow && newSegmentRows.length < 2) {
      throw new Error(`可合并连续分段不足（${newSegmentRows.length} 段）`);
    }

    // Probe all newly appended/merged segment inputs first: D1 adoption needs
    // their summed duration before deciding whether the canonical file already
    // contains them.
    const newInputs: ProcessedInput[] = [];
    for (const row of newSegmentRows) {
      const absolutePath = resolveMediaAbsolutePath(row.path);
      if (!(await pathExists(absolutePath))) {
        throw new Error(`合并输入文件缺失：${row.path}`);
      }
      const info = await stat(absolutePath);
      const probe = await probeFile(absolutePath);
      newInputs.push({
        row,
        absolutePath,
        sizeBytes: info.size,
        durationSeconds: probe.durationSeconds,
        probe,
      });
    }

    // D1: append publish may have succeeded while the DB update crashed. The
    // canonical file then already contains the new segments but the merged row
    // still claims the old size/sha/count. Detect that and adopt the file
    // instead of concatenating it again (which would duplicate content).
    if (mergedRow) {
      const canonicalInfo = await stat(canonicalAbsolutePath).catch(() => null);
      if (!canonicalInfo) {
        throw new Error('合并文件记录存在但 canonical 文件缺失');
      }
      let canonicalSha: string | null = null;
      let canonicalChanged = canonicalInfo.size !== mergedRow.size_bytes;
      if (!canonicalChanged) {
        canonicalSha = await sha256File(canonicalAbsolutePath);
        canonicalChanged = canonicalSha !== mergedRow.sha256;
      }
      if (canonicalChanged) {
        const canonicalProbe = await probeFile(canonicalAbsolutePath);
        if (!canonicalProbe.hasVideo) throw new Error('canonical 缺少视频流，拒绝认领');
        const previousDuration = Number(mergedRow.duration_seconds);
        const appendedDuration = newInputs.reduce(
          (sum, input) => sum + Math.max(0, input.durationSeconds),
          0,
        );
        const expectedAdoptDuration = previousDuration + appendedDuration;
        if (
          !Number.isFinite(previousDuration) ||
          previousDuration <= 0 ||
          !durationMatches(canonicalProbe.durationSeconds, expectedAdoptDuration)
        ) {
          throw new Error(
            `canonical 内容已变化但时长无法认领（实际 ${canonicalProbe.durationSeconds.toFixed(2)}s，` +
              `期望旧 ${Number.isFinite(previousDuration) ? previousDuration.toFixed(2) : '?'}s + ` +
              `新增 ${appendedDuration.toFixed(2)}s），保留新分段`,
          );
        }
        const sha256 = canonicalSha ?? (await sha256File(canonicalAbsolutePath));
        const newMergedCount = normalizeSegmentIndex(
          newSegmentRows[newSegmentRows.length - 1]?.segment_index,
        );
        await finalizeMergedRow({
          episode,
          mergedRow,
          canonicalRelativePath,
          sizeBytes: canonicalInfo.size,
          sha256,
          mergedSegmentCount: newMergedCount,
          quality,
          inputs: newInputs,
          durationSeconds: canonicalProbe.durationSeconds,
        });
        await deleteCoveredSegments(episode.id, newMergedCount, canonicalAbsolutePath);
        markJobDone(episode.id);
        return 'adopted';
      }
    }

    const inputs: ProcessedInput[] = [...newInputs];
    if (mergedRow) {
      const probe = await probeFile(canonicalAbsolutePath);
      const info = await stat(canonicalAbsolutePath);
      inputs.unshift({
        row: null,
        absolutePath: canonicalAbsolutePath,
        sizeBytes: info.size,
        durationSeconds: probe.durationSeconds,
        probe,
      });
    }
    assertCompatibleStreams(
      inputs,
      inputs.map((input) => input.probe),
    );

    const expectedDuration = inputs.reduce((sum, input) => sum + Math.max(0, input.durationSeconds), 0);
    const largestInput = Math.max(...inputs.map((input) => input.sizeBytes));

    // Crash recovery: the previous attempt published the canonical file but the
    // DB write never landed. Claim it instead of re-running ffmpeg (plan §11.4).
    if (!mergedRow && (await pathExists(canonicalAbsolutePath))) {
      const canonicalProbe = await probeFile(canonicalAbsolutePath);
      if (!durationMatches(canonicalProbe.durationSeconds, expectedDuration)) {
        throw new Error(
          `canonical 已存在但时长无法认领（${canonicalProbe.durationSeconds.toFixed(2)}s ≠ ` +
            `${expectedDuration.toFixed(2)}s），保留分段与未知文件`,
        );
      }
      const info = await stat(canonicalAbsolutePath);
      if (info.size <= largestInput) {
        throw new Error(`canonical 大小异常（${info.size} ≤ 最大输入 ${largestInput}），保留分段`);
      }
      const sha256 = await sha256File(canonicalAbsolutePath);
      const mergedSegmentCount = normalizeSegmentIndex(
        newSegmentRows[newSegmentRows.length - 1]?.segment_index,
      );
      await finalizeMergedRow({
        episode,
        mergedRow: null,
        canonicalRelativePath,
        sizeBytes: info.size,
        sha256,
        mergedSegmentCount,
        quality,
        inputs,
        durationSeconds: canonicalProbe.durationSeconds,
      });
      await deleteCoveredSegments(episode.id, mergedSegmentCount, canonicalAbsolutePath);
      markJobDone(episode.id);
      return 'adopted';
    }

    // ffmpeg 的 list 与临时输出只落在 downloadsDir 的暂存工作区；mediaDir 在
    // 校验全部通过之前不会出现任何 `.drama-merge-*`、临时输出或分段文件。
    const workDir = mergeWorkDir(getSettings().downloadsDir);
    await mkdir(workDir, { recursive: true });
    const opId = newId();
    const extension = path.extname(canonicalAbsolutePath) || '.mp4';
    tempOutput = path.join(workDir, `.drama-merge-${opId}${extension}`);
    listFile = path.join(workDir, `.drama-merge-${opId}.txt`);
    const listBody = inputs.map((input) => `file '${input.absolutePath.replace(/'/g, "'\\''")}'`).join('\n');
    await writeFile(listFile, `${listBody}\n`, 'utf8');

    // R3：硬超时按「分段数 + 输入体积」估算（默认 2h 起），挂死必被 SIGTERM/SIGKILL 收掉。
    const ffmpeg = await runProcess(
      ffmpegPath(),
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listFile,
        '-c',
        'copy',
        tempOutput,
      ],
      {
        timeoutMs: estimateMergeTimeoutMs({
          segments: inputs.length,
          bytes: inputs.reduce((sum, input) => sum + Math.max(0, input.sizeBytes), 0),
        }),
      },
    );
    if (ffmpeg.code !== 0) {
      throw new Error(`ffmpeg 合并失败（退出码 ${ffmpeg.code}）：${ffmpeg.stderr.trim().slice(0, 500)}`);
    }

    const outputInfo = await stat(tempOutput);
    if (outputInfo.size <= largestInput) {
      throw new Error(`合并产物大小异常（${outputInfo.size} ≤ 最大输入 ${largestInput}）`);
    }
    const outputProbe = await probeFile(tempOutput);
    if (!outputProbe.hasVideo) throw new Error('合并产物缺少视频流');
    if (!durationMatches(outputProbe.durationSeconds, expectedDuration)) {
      throw new Error(
        `合并产物时长异常（${outputProbe.durationSeconds.toFixed(2)}s ≠ ` +
          `${expectedDuration.toFixed(2)}s，容差 ${Math.max(
            DURATION_MIN_TOLERANCE_SECONDS,
            expectedDuration * DURATION_TOLERANCE_RATIO,
          ).toFixed(2)}s）`,
      );
    }
    const sha256 = await sha256File(tempOutput);

    // 合并全程在 downloadsDir 暂存区完成；只有发布到资源目录这一步才要求 mediaDir
    // 可用。`probeStorage('media')` 不创建缺失目录（避免本地回退目录）；不可用时保留
    // 暂存分段与本轮失败退避，等存储恢复后重试。
    const mediaDiagnosis = await probeStorage('media', getSettings().mediaDir);
    if (!mediaDiagnosis.ok) {
      throw new Error(`媒体目录不可用，暂不发布合并产物：${mediaDiagnosis.reason ?? '存储诊断失败'}`);
    }

    // 全部校验已通过，才把输出发布到 mediaDir canonical：
    //  - 首次合并独占发布：绝不覆盖未知文件；
    //  - append 原子替换自己已拥有的 canonical（跨卷时先隐藏副本校验再 rename）。
    if (mergedRow) {
      await replaceCanonicalOutput(tempOutput, canonicalAbsolutePath, outputInfo.size, sha256);
    } else {
      if (await pathExists(canonicalAbsolutePath)) {
        throw new Error('canonical 在合并期间出现，拒绝覆盖未知文件');
      }
      await publishFirstMergeOutput(tempOutput, canonicalAbsolutePath, outputInfo.size, sha256);
    }
    published = true;
    await safeUnlink(tempOutput);
    tempOutput = null;

    const newMergedCount = normalizeSegmentIndex(newSegmentRows[newSegmentRows.length - 1]?.segment_index);
    await finalizeMergedRow({
      episode,
      mergedRow,
      canonicalRelativePath,
      sizeBytes: outputInfo.size,
      sha256,
      mergedSegmentCount: newMergedCount,
      quality,
      inputs,
      durationSeconds: outputProbe.durationSeconds,
    });
    await deleteCoveredSegments(episode.id, newMergedCount, canonicalAbsolutePath);
    markJobDone(episode.id);
    return 'merged';
  } catch (error) {
    await restoreCanonicalOwner();
    throw error;
  } finally {
    if (tempOutput) await safeUnlink(tempOutput);
    if (listFile) await safeUnlink(listFile);
  }
}

interface FinalizeInput {
  episode: MergeEpisodeRow;
  mergedRow: MediaFileRow | null | undefined;
  canonicalRelativePath: string;
  sizeBytes: number;
  sha256: string;
  mergedSegmentCount: number;
  quality: string | null;
  inputs: readonly ProcessedInput[];
  durationSeconds: number;
}

/** Write/update the merged row and verify it before any segment is deleted. */
async function finalizeMergedRow(input: FinalizeInput): Promise<void> {
  const mergedAt = nowIso();
  let mediaId: number;
  if (input.mergedRow) {
    mediaId = input.mergedRow.id;
    run(
      `UPDATE media_files
          SET task_id = NULL, quality = ?, path = ?, size_bytes = ?, sha256 = ?,
              verify_state = ?, segment_index = NULL, merged_at = ?,
              merged_segment_count = ?, duration_seconds = ?
        WHERE id = ?`,
      input.quality,
      input.canonicalRelativePath,
      input.sizeBytes,
      input.sha256,
      VERIFY_STATES.verified,
      mergedAt,
      input.mergedSegmentCount,
      input.durationSeconds,
      mediaId,
    );
  } else {
    const record = ensureMediaFileRecord({
      dramaId: input.episode.drama_id,
      episodeId: input.episode.id,
      taskId: null,
      quality: input.quality,
      relativePath: input.canonicalRelativePath,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      segmentIndex: null,
      mergedAt,
      mergedSegmentCount: input.mergedSegmentCount,
      durationSeconds: input.durationSeconds,
    });
    if (record.conflict) {
      throw new Error(`合并产物媒体记录哈希冲突（${record.mediaFile.sha256.slice(0, 12)}…）`);
    }
    mediaId = record.mediaFile.id;
    // An existing ordinary row at the canonical path (unlikely, but a stale row
    // must never lose the merge marker).
    run(
      `UPDATE media_files
          SET task_id = NULL, quality = ?, segment_index = NULL, merged_at = ?,
              merged_segment_count = ?, duration_seconds = ?, verify_state = ?
        WHERE id = ?`,
      input.quality,
      mergedAt,
      input.mergedSegmentCount,
      input.durationSeconds,
      VERIFY_STATES.verified,
      mediaId,
    );
  }

  const verified = get<MediaFileRow>('SELECT * FROM media_files WHERE id = ?', mediaId);
  if (
    !verified ||
    verified.path !== input.canonicalRelativePath ||
    verified.size_bytes !== input.sizeBytes ||
    verified.sha256 !== input.sha256 ||
    verified.merged_at !== mergedAt ||
    verified.merged_segment_count !== input.mergedSegmentCount ||
    verified.duration_seconds === null ||
    Math.abs(verified.duration_seconds - input.durationSeconds) > 0.001
  ) {
    throw new Error('合并产物媒体记录校验失败，未删除分段');
  }

  recordEvent({
    category: 'media',
    refType: 'episode',
    refId: input.episode.id,
    message:
      `media.merged：合并 ${input.mergedSegmentCount} 段 → ${input.canonicalRelativePath}` +
      `（${input.sizeBytes} 字节，${input.durationSeconds.toFixed(2)}s）`,
    data: {
      kind: 'media.merged',
      episodeId: input.episode.id,
      dramaId: input.episode.drama_id,
      mediaFileId: mediaId,
      canonicalPath: input.canonicalRelativePath,
      mergedSegmentCount: input.mergedSegmentCount,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      durationSeconds: input.durationSeconds,
      inputs: input.inputs.map((item) => ({
        mediaFileId: item.row?.id ?? mergedRowId(input.mergedRow),
        path: item.row?.path ?? input.canonicalRelativePath,
        sizeBytes: item.sizeBytes,
        durationSeconds: item.durationSeconds,
      })),
    },
  });
}

function mergedRowId(row: MediaFileRow | null | undefined): number | null {
  return row?.id ?? null;
}

/**
 * Delete only the segment rows/files that were actually merged, and only after
 * the merged row is durable + verified. A concurrently arriving higher segment
 * is never touched.
 */
async function deleteMergedSegments(
  rows: readonly MediaFileRow[],
  canonicalAbsolutePath: string,
): Promise<void> {
  for (const row of rows) {
    run('DELETE FROM media_files WHERE id = ?', row.id);
  }
  for (const row of rows) {
    let absolutePath: string;
    try {
      absolutePath = resolveMediaAbsolutePath(row.path);
    } catch {
      continue;
    }
    if (absolutePath === canonicalAbsolutePath) continue;
    await safeUnlink(absolutePath);
    await pruneEmptyStagedParents(absolutePath);
  }
}

/**
 * D3: finalize landed but the process crashed before deleting the segment rows.
 * Verify the canonical merged file is still the recorded one, then remove only
 * the covered leftovers (segment <= merged_segment_count). No ffmpeg.
 */
async function cleanupCoveredUnit(
  episode: MergeEpisodeRow,
  mergedRow: MediaFileRow,
  mergedSegmentCount: number,
  canonicalAbsolutePath: string,
): Promise<number> {
  if (!(await pathExists(canonicalAbsolutePath))) {
    throw new Error('合并记录存在但 canonical 文件缺失，拒绝清理分段');
  }
  const info = await stat(canonicalAbsolutePath);
  if (info.size <= 0) throw new Error('canonical 文件为空，拒绝清理分段');
  if (info.size !== mergedRow.size_bytes) {
    throw new Error(`canonical 大小与合并记录不一致（${info.size} ≠ ${mergedRow.size_bytes}），拒绝清理分段`);
  }
  const sha256 = await sha256File(canonicalAbsolutePath);
  if (sha256 !== mergedRow.sha256) {
    throw new Error('canonical 哈希与合并记录不一致，拒绝清理分段');
  }
  const removed = await deleteCoveredSegments(episode.id, mergedSegmentCount, canonicalAbsolutePath);
  if (removed > 0) {
    recordEvent({
      category: 'media',
      refType: 'episode',
      refId: episode.id,
      message: `media.merge_cleanup：清理已合并的残留分段 ${removed} 个（${mergedRow.path}）`,
      data: {
        kind: 'media.merge_cleanup',
        episodeId: episode.id,
        dramaId: episode.drama_id,
        mediaFileId: mergedRow.id,
        canonicalPath: mergedRow.path,
        mergedSegmentCount,
        removed,
      },
    });
  }
  return removed;
}

/* -------------------------------------------------------------------- tick */

/**
 * Process at most one due merge unit. Called by `workers/media-merge-worker.ts`
 * after the download worker in the same tick.
 */
export async function runMergeTick(options: { now?: Date } = {}): Promise<MediaMergeTickResult> {
  if (!mergeEnabled()) return { processed: false, outcome: 'disabled' };
  if (isMaintenanceActive()) return { processed: false, outcome: 'maintenance' };

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  reclaimStaleJobs(nowMs);

  const unitRows = discoverCandidateUnits();
  if (unitRows.length === 0) return { processed: false, outcome: 'idle' };

  const mapsByDrama = new Map<number, SegmentMaps>();
  let skippedAny = false;
  for (const unit of unitRows) {
    let maps = mapsByDrama.get(unit.drama_id);
    if (maps === undefined) {
      maps = segmentMaps({ dramaId: unit.drama_id });
      mapsByDrama.set(unit.drama_id, maps);
    }
    const episode = get<MergeEpisodeRow>(
      `SELECT id, drama_id, season_number, episode_number, air_date, part
         FROM episodes WHERE id = ?`,
      unit.episode_id,
    );
    if (!episode) continue;

    // D4: a collapsed 期1/期2 date unit carries multiple segment groups in one
    // episode row. Merging across them would splice unrelated 期 together.
    const segmentBases = queryUnitSegmentBases(episode);
    if (segmentBases.length > 1) {
      const job = ensureJob(unit.episode_id, unit.drama_id);
      if (job.state !== 'skipped') {
        markJobSkipped(unit.episode_id, '同一日期单元存在多个分段组（期1/期2），需人工拆分，已跳过合并');
        recordEvent({
          category: 'media',
          severity: 'warning',
          refType: 'episode',
          refId: unit.episode_id,
          message: 'media.merge_skipped：同一日期单元存在多个分段组（期1/期2），需人工拆分，已跳过合并',
          data: {
            kind: 'media.merge_skipped',
            episodeId: unit.episode_id,
            dramaId: unit.drama_id,
            segmentBases,
          },
        });
      }
      skippedAny = true;
      continue;
    }

    const mapsKey = unitKey(Number(episode.season_number), Number(episode.episode_number));
    if (!unitComplete(maps, mapsKey)) continue;

    const mergedRow = loadMergedRow(unit.episode_id);
    const mergedCount = mergedRow ? Math.max(0, Math.trunc(Number(mergedRow.merged_segment_count ?? 0))) : 0;
    const segmentRows = loadSegmentRows(unit.episode_id);
    const appendRows = segmentRows.filter((row) => normalizeSegmentIndex(row.segment_index) > mergedCount);
    const coveredRows = segmentRows.filter((row) => normalizeSegmentIndex(row.segment_index) <= mergedCount);
    if (mergedRow && segmentRows.length === 0) continue;
    if (!mergedRow && segmentRows.length < 2) continue;
    const hasWork = mergedRow ? appendRows.length > 0 || coveredRows.length > 0 : true;
    if (!hasWork) continue;

    const job = selectDueJob(unit.episode_id, unit.drama_id, hasWork, nowMs);
    if (!job) continue;

    // 合并车道独立于下载车道（docs/implementation/media-lane-plan.md）：download
    // 占用自己的车道不影响本轮合并。只有 merge 车道自身被占（例如外部/测试占用）
    // 时才不动这个作业——不标 running、不消耗 attempts、不写事件，下一 tick 重试。
    if (!tryAcquireMediaLane('merge')) {
      return { processed: false, outcome: 'busy' };
    }
    let laneStartedAt = 0;
    let laneOutcome: string = 'failed';
    try {
      markJobRunning(unit.episode_id);
      laneStartedAt = Date.now();
      laneOutcome = 'failed';
      // D3: the merge/DB write succeeded but the process died before deleting
      // the covered segment rows. Cleanup-only tick, no ffmpeg.
      if (mergedRow && appendRows.length === 0) {
        await cleanupCoveredUnit(episode, mergedRow, mergedCount, resolveMediaAbsolutePath(mergedRow.path));
        markJobDone(unit.episode_id);
        return { processed: true, outcome: 'cleaned', episodeId: unit.episode_id };
      }
      const outcome = await processUnit(unit);
      laneOutcome = outcome;
      return { processed: true, outcome, episodeId: unit.episode_id };
    } catch (error) {
      const message = (error as Error).message;
      const attempts = job.attempts + 1;
      markJobFailed(unit.episode_id, attempts, message);
      recordEvent({
        category: 'media',
        severity: 'error',
        refType: 'episode',
        refId: unit.episode_id,
        message: `media.merge_failed：合并失败，已保留分段（${message}）`,
        data: {
          kind: 'media.merge_failed',
          episodeId: unit.episode_id,
          dramaId: unit.drama_id,
          attempts,
          error: message,
        },
      });
      return { processed: true, outcome: 'failed', episodeId: unit.episode_id, error: message };
    } finally {
      // R3 可观测性：合并期间合并车道被占着——真正的问题是「占了多久没人知道」。
      // 超过阈值记一条 warning，**失败/超时也要记**（挂死时这条是唯一能说明
      // 「谁占着合并车道」的证据）。每轮合并最多一条，不刷屏。
      const laneHeldMs = laneStartedAt > 0 ? Date.now() - laneStartedAt : 0;
      if (laneHeldMs >= mergeLaneWarnMs()) {
        recordEvent({
          category: 'media',
          severity: 'warning',
          refType: 'episode',
          refId: unit.episode_id,
          message: `media.merge_slow：本次合并占用合并车道约 ${Math.round(laneHeldMs / 60_000)} 分钟（结果 ${laneOutcome}）`,
          data: {
            kind: 'media.merge_slow',
            episodeId: unit.episode_id,
            dramaId: unit.drama_id,
            laneHeldMs,
            outcome: laneOutcome,
          },
        });
      }
      releaseMediaLane('merge');
    }
  }

  return { processed: false, outcome: skippedAny ? 'skipped' : 'idle' };
}

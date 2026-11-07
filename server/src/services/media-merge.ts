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

import { spawn } from 'node:child_process';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { newId, nowIso, pathExists, safeUnlink, sha256File } from '../lib/util.ts';
import {
  buildMediaRelativePath,
  ensureMediaFileRecord,
  normalizeSegmentIndex,
  resolveMediaAbsolutePath,
  type MediaFileRow,
} from './archive.ts';
import { queryUnitSegmentMaps } from './coverage.ts';
import { isMaintenanceActive } from './task-queue.ts';

const RUNNING_STALE_MS = 30 * 60 * 1000;
const RETRY_BACKOFF_MS = [10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
/** After this many failures the job stays `failed` for manual handling. */
const MAX_MERGE_ATTEMPTS = 4;
const DURATION_MIN_TOLERANCE_SECONDS = 5;
const DURATION_TOLERANCE_RATIO = 0.02;

export type MediaMergeOutcome =
  | 'disabled'
  | 'maintenance'
  | 'idle'
  | 'merged'
  | 'adopted'
  | 'cleaned'
  | 'skipped'
  | 'failed';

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

function unitKey(season: number, episode: number): string {
  return `${season}x${episode}`;
}

function segmentSuffixRelativePath(relativePath: string, segment: number): string {
  const ext = path.posix.extname(relativePath);
  const stem = ext ? relativePath.slice(0, relativePath.length - ext.length) : relativePath;
  return `${stem} - seg${segment}${ext}`;
}

function runProcess(
  command: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => reject(error));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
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
  const result = await runProcess(ffprobePath(), [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    absolutePath,
  ]);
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
  const tolerance = Math.max(
    DURATION_MIN_TOLERANCE_SECONDS,
    expectedSeconds * DURATION_TOLERANCE_RATIO,
  );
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
      WHERE episode_id = ? AND verify_state <> 'missing' AND merged_at IS NULL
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
      WHERE episode_id = ? AND verify_state <> 'missing' AND merged_at IS NOT NULL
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

function mergeMapsComplete(
  maps: ReturnType<typeof queryUnitSegmentMaps>,
  key: string,
): boolean {
  const expected = maps.expected.get(key);
  const archived = maps.archived.get(key);
  const mergedCount = maps.merged.get(key) ?? 0;
  const expectedSegments = expected !== undefined && expected.size > 0 ? expected : new Set([1]);
  for (const segment of expectedSegments) {
    if (segment <= mergedCount) continue;
    if (archived?.has(segment) === true) continue;
    return false;
  }
  return true;
}

/**
 * Known part-slot limitation: `20261022期1` and `期2` collapse into one date
 * episode unit. Their segment files carry different `segment_base` groups, so
 * concatenating them would mix two different 期. Never auto-merge such a unit.
 */
function queryUnitSegmentBases(episode: MergeEpisodeRow): string[] {
  return all<{ segment_base: string }>(
    `SELECT DISTINCT TRIM(segment_base) AS segment_base
       FROM candidates
      WHERE drama_id = ? AND COALESCE(season_number, 1) = ? AND episode_number = ?
        AND (verdict = 'matched' OR review_state = 'confirmed')
        AND segment_base IS NOT NULL AND TRIM(segment_base) <> ''
      ORDER BY segment_base ASC`,
    episode.drama_id,
    episode.season_number,
    episode.episode_number,
  ).map((row) => row.segment_base);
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
      WHERE m.verify_state <> 'missing'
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
      WHERE episode_id = ? AND verify_state <> 'missing' AND merged_at IS NULL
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
    throw new Error(
      `非综艺剧集不参与分段合并（drama ${drama.id} media_type=${drama.media_type ?? 'null'}）`,
    );
  }

  const mergedRow = loadMergedRow(episode.id);
  const mergedCount = mergedRow
    ? Math.max(0, Math.trunc(Number(mergedRow.merged_segment_count ?? 0)))
    : 0;
  let segmentRows = loadSegmentRows(episode.id);

  const quality = mergedRow?.quality ?? segmentRows[0]?.quality ?? null;
  // Existing merged rows may still use a legacy titled filename. Append/cleanup
  // must keep publishing to that exact path; only a FIRST merge computes the
  // (currently title-less) canonical name.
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
    });
  const canonicalAbsolutePath = resolveMediaAbsolutePath(canonicalRelativePath);
  const canonicalDir = path.dirname(canonicalAbsolutePath);

  let canonicalOwnerRename:
    | { mediaId: number; segment: number; fromAbs: string; toAbs: string; fromRel: string; toRel: string }
    | null = null;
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
          segmentRows.filter(
            (row) => normalizeSegmentIndex(row.segment_index) > mergedCount,
          ),
          mergedCount + 1,
        )
      : contiguousFrom(segmentRows, 1);

    if (mergedRow && newSegmentRows.length === 0) {
      throw new Error(
        `新分段不连续：缺少 seg${mergedCount + 1}，已保留现有合并文件与分段`,
      );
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

    const expectedDuration = inputs.reduce(
      (sum, input) => sum + Math.max(0, input.durationSeconds),
      0,
    );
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

    await mkdir(canonicalDir, { recursive: true });
    const opId = newId();
    const extension = path.extname(canonicalAbsolutePath) || '.mp4';
    tempOutput = path.join(canonicalDir, `.drama-merge-${opId}${extension}`);
    listFile = path.join(canonicalDir, `.drama-merge-${opId}.txt`);
    const listBody = inputs
      .map((input) => `file '${input.absolutePath.replace(/'/g, "'\\''")}'`)
      .join('\n');
    await writeFile(listFile, `${listBody}\n`, 'utf8');

    const ffmpeg = await runProcess(ffmpegPath(), [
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
    ]);
    if (ffmpeg.code !== 0) {
      throw new Error(
        `ffmpeg 合并失败（退出码 ${ffmpeg.code}）：${ffmpeg.stderr.trim().slice(0, 500)}`,
      );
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

    // Publish atomically. A merged row owns the canonical name for append merges;
    // with no row we refuse to overwrite a file that appeared meanwhile.
    if (!mergedRow && (await pathExists(canonicalAbsolutePath))) {
      throw new Error('canonical 在合并期间出现，拒绝覆盖未知文件');
    }
    await rename(tempOutput, canonicalAbsolutePath);
    tempOutput = null;
    published = true;

    const newMergedCount = normalizeSegmentIndex(
      newSegmentRows[newSegmentRows.length - 1]?.segment_index,
    );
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
              verify_state = 'verified', segment_index = NULL, merged_at = ?,
              merged_segment_count = ?, duration_seconds = ?
        WHERE id = ?`,
      input.quality,
      input.canonicalRelativePath,
      input.sizeBytes,
      input.sha256,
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
      throw new Error(
        `合并产物媒体记录哈希冲突（${record.mediaFile.sha256.slice(0, 12)}…）`,
      );
    }
    mediaId = record.mediaFile.id;
    // An existing ordinary row at the canonical path (unlikely, but a stale row
    // must never lose the merge marker).
    run(
      `UPDATE media_files
          SET task_id = NULL, quality = ?, segment_index = NULL, merged_at = ?,
              merged_segment_count = ?, duration_seconds = ?, verify_state = 'verified'
        WHERE id = ?`,
      input.quality,
      mergedAt,
      input.mergedSegmentCount,
      input.durationSeconds,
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
    throw new Error(
      `canonical 大小与合并记录不一致（${info.size} ≠ ${mergedRow.size_bytes}），拒绝清理分段`,
    );
  }
  const sha256 = await sha256File(canonicalAbsolutePath);
  if (sha256 !== mergedRow.sha256) {
    throw new Error('canonical 哈希与合并记录不一致，拒绝清理分段');
  }
  const removed = await deleteCoveredSegments(
    episode.id,
    mergedSegmentCount,
    canonicalAbsolutePath,
  );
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

  const mapsByDrama = new Map<number, ReturnType<typeof queryUnitSegmentMaps>>();
  let skippedAny = false;
  for (const unit of unitRows) {
    let maps = mapsByDrama.get(unit.drama_id);
    if (maps === undefined) {
      maps = queryUnitSegmentMaps({ dramaId: unit.drama_id });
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
        markJobSkipped(
          unit.episode_id,
          '同一日期单元存在多个分段组（期1/期2），需人工拆分，已跳过合并',
        );
        recordEvent({
          category: 'media',
          severity: 'warning',
          refType: 'episode',
          refId: unit.episode_id,
          message:
            'media.merge_skipped：同一日期单元存在多个分段组（期1/期2），需人工拆分，已跳过合并',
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
    if (!mergeMapsComplete(maps, mapsKey)) continue;

    const mergedRow = loadMergedRow(unit.episode_id);
    const mergedCount = mergedRow
      ? Math.max(0, Math.trunc(Number(mergedRow.merged_segment_count ?? 0)))
      : 0;
    const segmentRows = loadSegmentRows(unit.episode_id);
    const appendRows = segmentRows.filter(
      (row) => normalizeSegmentIndex(row.segment_index) > mergedCount,
    );
    const coveredRows = segmentRows.filter(
      (row) => normalizeSegmentIndex(row.segment_index) <= mergedCount,
    );
    if (mergedRow && segmentRows.length === 0) continue;
    if (!mergedRow && segmentRows.length < 2) continue;
    const hasWork = mergedRow ? appendRows.length > 0 || coveredRows.length > 0 : true;
    if (!hasWork) continue;

    const job = selectDueJob(unit.episode_id, unit.drama_id, hasWork, nowMs);
    if (!job) continue;

    markJobRunning(unit.episode_id);
    try {
      // D3: the merge/DB write succeeded but the process died before deleting
      // the covered segment rows. Cleanup-only tick, no ffmpeg.
      if (mergedRow && appendRows.length === 0) {
        await cleanupCoveredUnit(
          episode,
          mergedRow,
          mergedCount,
          resolveMediaAbsolutePath(mergedRow.path),
        );
        markJobDone(unit.episode_id);
        return { processed: true, outcome: 'cleaned', episodeId: unit.episode_id };
      }
      const outcome = await processUnit(unit);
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
    }
  }

  return { processed: false, outcome: skippedAny ? 'skipped' : 'idle' };
}

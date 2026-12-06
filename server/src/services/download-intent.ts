/**
 * Download intent — the one owner of "turn a download click into a task".
 *
 * Three HTTP surfaces ask for a download (`POST /api/dramas/:id/episodes/:season
 * /:episode/download`, `POST /api/candidates/:id/download`, `POST
 * /api/dramas/:id/movie/download`) and used to keep three copies of the same
 * ladder: subscription/availability/candidate checks → one source refresh →
 * `requestUnits` / `queueUnit` / `requestMovie` → `BlockedReason` → Chinese
 * message → HTTP status → `details`.
 *
 * This module owns that ladder end to end. A route now only parses its
 * arguments, awaits `requestDownload(intent)` and renders the answer
 * (`refusalError()` turns a refusal into the very same `AppError` the routes
 * used to throw by hand, so status codes / messages / details are unchanged).
 *
 * What stays surface-local on purpose: the *argument* validation of an explicit
 * `candidateId` ("does it belong to this subscription", "is its episode the one
 * requested", "is it only below the size floor"). That is validation of the
 * stated intent, so it lives next to the surface it validates instead of in the
 * route — it is not queueing policy (`queueing.ts` still decides everything
 * about "may this unit become a task").
 *
 * Contract: docs/implementation/api-contract.md §4 ("手动扫描与手动任务").
 */

import { AppError, errors } from '../lib/errors.ts';
import { optionalInt, optionalString } from '../lib/validate.ts';
import { normalizeSegmentIndex } from './archive.ts';
import { syncAiredCompletion } from './coverage.ts';
import { candidateEpisodeNumbers, findCandidate, findDrama, type CandidateRow } from './download.ts';
import { formatBytes } from './matcher.ts';
import {
  pickBestCandidate,
  queueUnit,
  requestMovie,
  requestUnits,
  type BlockedReason,
  type QueueUnit,
  type UnitOutcome,
} from './queueing.ts';
import {
  findSubscriptionByDrama,
  scanSubscriptionNow,
  startMovieDownload,
  type ManualScanResult,
} from './scheduler.ts';
import { minDownloadSizeBytes } from './settings.ts';
import {
  findSizeBlockedResource,
  isSizeBlockedCandidate,
  pickSizeBlockedMovieCandidate,
  sizeFloorBytesForSubscription,
  type SizeBlockedResource,
} from './size-blocked.ts';
import { subscriptionForQueue } from './subscriptions.ts';
import type { TaskDTO } from './task-queue.ts';
import { isUnitCovered, unitState } from './units.ts';

/* ------------------------------------------------------------- interface */

/** What the caller is asking for — one member per download surface. */
export type DownloadIntent =
  | {
      surface: 'episode';
      dramaId: number;
      season: number;
      episode: number;
      candidateId?: number | null;
      /** `false` = never refresh the source before deciding (default `true`). */
      allowScan?: boolean;
      ignoreSizeFloor?: boolean;
    }
  | {
      surface: 'candidate';
      candidateId: number;
      /**
       * Raw, unparsed body fields (`unknown` on purpose). WHEN they are parsed is
       * part of this endpoint's behaviour: `findCandidate` (404) and
       * `candidateEpisodeNumbers` (409) both outrank an invalid `season` /
       * `episode` / `quality`, and a field sent as JSON `null` still counts as an
       * explicit override (only an absent field does not).
       */
      season?: unknown;
      episode?: unknown;
      quality?: unknown;
    }
  | {
      surface: 'movie';
      dramaId: number;
      candidateId?: number | null;
      ignoreSizeFloor?: boolean;
    };

/** A refusal: the status code, message and `details` the route renders. */
export interface DownloadFailure {
  ok: false;
  status: 400 | 404 | 409;
  message: string;
  details?: unknown;
}

/**
 * One 集 click succeeded. Carries exactly what the route puts on the wire (task
 * + candidate rows, the refresh result, every per-segment task) so no route has
 * to re-derive a decision.
 */
export interface EpisodeDownload {
  ok: true;
  surface: 'episode';
  /** At least one task row was created by this request (201 vs 200). */
  created: boolean;
  /** The first unit that ended up with a task was an existing one. */
  duplicate: boolean;
  task: TaskDTO;
  candidate: CandidateRow;
  /** Result of the optional single source refresh (`null` = none ran). */
  scan: ManualScanResult | null;
  /** Every task of this unit, one per missing segment. */
  tasks: TaskDTO[];
}

/** One candidate click succeeded. */
export interface CandidateDownload {
  ok: true;
  surface: 'candidate';
  created: boolean;
  duplicate: boolean;
  task: TaskDTO;
}

/** One movie click succeeded. */
export interface MovieDownload {
  ok: true;
  surface: 'movie';
  created: boolean;
  message: string;
  task: TaskDTO;
  targetPath: string;
}

/** The module's whole answer. */
export type DownloadOutcome = EpisodeDownload | CandidateDownload | MovieDownload | DownloadFailure;

/** The surface members, so each internal step takes only its own intent. */
type EpisodeIntent = Extract<DownloadIntent, { surface: 'episode' }>;
type CandidateIntent = Extract<DownloadIntent, { surface: 'candidate' }>;
type MovieIntent = Extract<DownloadIntent, { surface: 'movie' }>;
type RefusalStatus = DownloadFailure['status'];

/**
 * A refused body read (`optionalInt` / `optionalString`) is the route's 400, not
 * a refusal of the intent: it carries only the validator's message.
 */
function validationRefusal(error: unknown): DownloadFailure {
  if (!(error instanceof AppError)) throw error;
  return refuse(400, error.message, error.details);
}

/**
 * Route-side rendering of a refusal: the same `AppError` the three routes used
 * to build by hand (status → code, message, optional `details`).
 */
export function refusalError(failure: DownloadFailure): AppError {
  if (failure.status === 404) return errors.notFound(failure.message);
  if (failure.status === 400) return errors.badRequest(failure.message, failure.details);
  return errors.conflict(failure.message, failure.details);
}

/* ------------------------------------------------------------ entrypoint */

/**
 * Decide → queue → answer. One call per download click, whatever the surface;
 * the overloads keep the answer narrowed to the surface the caller asked for.
 */
export async function requestDownload(
  intent: EpisodeIntent,
): Promise<EpisodeDownload | DownloadFailure>;
export async function requestDownload(
  intent: CandidateIntent,
): Promise<CandidateDownload | DownloadFailure>;
export async function requestDownload(
  intent: MovieIntent,
): Promise<MovieDownload | DownloadFailure>;
export async function requestDownload(intent: DownloadIntent): Promise<DownloadOutcome> {
  if (intent.surface === 'episode') return episodeDownload(intent);
  if (intent.surface === 'candidate') return candidateDownload(intent);
  return movieDownload(intent);
}

/* --------------------------------------------------------------- episode */

function refuse(
  status: RefusalStatus,
  message: string,
  details?: unknown,
): DownloadFailure {
  return details === undefined
    ? { ok: false, status, message }
    : { ok: false, status, message, details };
}

/**
 * One 集 click: reuse/adopt a candidate for every missing segment, refreshing the
 * source once when nothing downloadable is observed yet.
 */
async function episodeDownload(intent: EpisodeIntent): Promise<DownloadOutcome> {
  const { dramaId, season, episode } = intent;
  const candidateId = intent.candidateId ?? null;
  const allowScan = intent.allowScan ?? true;
  const ignoreSizeFloor = intent.ignoreSizeFloor ?? false;

  const drama = findDrama(dramaId);
  if (!drama) return refuse(404, '剧集不存在');
  const subscription = findSubscriptionByDrama(dramaId);
  if (!subscription) {
    return refuse(409, '请先保存该剧的订阅规则（来源与匹配规则）后再手动下载');
  }
  // "Already archived" means the whole 期 is complete: a partial split-期
  // (seg1 only) must still allow the remaining segments to be downloaded.
  if (isUnitCovered({ dramaId, season, episode })) {
    return refuse(409, '该集已入库，无需重复下载');
  }

  // Request-parameter validation for an explicitly chosen candidate stays
  // argument validation. Everything about "may this unit become a task" is
  // `requestUnits()`.
  let explicitCandidate: CandidateRow | null = null;
  if (candidateId !== null) {
    explicitCandidate = findCandidate(candidateId);
    if (!explicitCandidate) return refuse(404, '候选资源不存在');
    if (explicitCandidate.subscription_id !== subscription.id) {
      return refuse(409, '该候选不属于这部剧的订阅');
    }
    if (
      explicitCandidate.episode_number !== null &&
      explicitCandidate.episode_number !== episode
    ) {
      return refuse(409, '候选的集号与请求不一致');
    }
    if (ignoreSizeFloor) {
      if (!isSizeBlockedCandidate(explicitCandidate, subscription.id)) {
        return refuse(409, '该候选不是被体积下限挡住的小体积资源，无法强制下载');
      }
    } else if (
      explicitCandidate.verdict !== 'matched' &&
      explicitCandidate.review_state !== 'confirmed'
    ) {
      return refuse(409, '该候选处于待核对状态，请先在详情页确认后再下载');
    }
  }

  const pinned = explicitCandidate;
  const unitsFor = (missing: readonly number[]): QueueUnit[] =>
    pinned
      ? [
          {
            season,
            episode,
            segment: normalizeSegmentIndex(pinned.segment_index),
            candidateId: pinned.id,
          },
        ]
      : (missing.length > 0 ? missing : [1]).map((segment) => ({ season, episode, segment }));

  let demand = unitState({ subscriptionId: subscription.id, dramaId, season, episode });
  let units = unitsFor(demand.missing);
  // Refresh the source once when nothing downloadable is observed yet, then
  // replay the same demand (the scan may just have persisted the candidates and
  // the auto-completed boundary).
  const hasPick = units.some(
    (unit) =>
      pickBestCandidate(subscription.id, {
        season,
        episode,
        segment: unit.segment ?? 1,
      }) !== null,
  );
  let scanResult: ManualScanResult | null = null;
  let scanError: string | null = null;
  if (!hasPick && allowScan && pinned === null) {
    try {
      scanResult = await scanSubscriptionNow(subscription.id, { queueMissing: false });
    } catch (error) {
      scanError = (error as Error).message;
    }
    demand = unitState({ subscriptionId: subscription.id, dramaId, season, episode });
    units = unitsFor(demand.missing);
  }

  // task-21 v2: the boundary is synced *after* the optional source refresh so an
  // episode the scan just observed is not judged against a stale value.
  // `syncAiredCompletion()` is a write path; read-only endpoints use the derived
  // boundary instead.
  const aired = syncAiredCompletion(dramaId);
  const airedBoundary = aired.boundary.boundary;
  const outcome = requestUnits(subscription, drama, units, {
    mode: ignoreSizeFloor ? 'forced' : 'manual',
    airedBoundary,
  });
  const withTask = outcome.units.filter(
    (unit): unit is UnitOutcome & { task: TaskDTO } => unit.task !== null,
  );
  const first = withTask[0];
  if (first === undefined) {
    return episodeRefusal(outcome.blocked.map((blocked) => blocked.reason), {
      dramaId,
      subscriptionId: subscription.id,
      season,
      episode,
      airedBoundary,
      boundarySource: aired.boundary.source,
      pinned,
      scanError,
    });
  }

  const firstCandidate = first.candidate;
  if (firstCandidate === null) {
    return refuse(409, `未找到第 ${episode} 集可下载候选：请确认频道中存在该集，或稍后重试`);
  }
  return {
    ok: true,
    surface: 'episode',
    created: outcome.created > 0,
    duplicate: first.status === 'duplicate',
    task: first.task,
    candidate: firstCandidate,
    scan: scanResult,
    tasks: withTask.map((unit) => unit.task),
  };
}

/**
 * The blocked ladder of a 集 click, in the historical priority order.
 *
 * A size-floor skip is the only actionable refusal (it names the resource that
 * could be forced instead), and it outranks the aired guard so an
 * observed-only `0` boundary — every resource below the floor — still yields
 * `size_floor`.
 */
function episodeRefusal(
  reasons: readonly BlockedReason[],
  context: {
    dramaId: number;
    subscriptionId: number;
    season: number;
    episode: number;
    airedBoundary: number;
    boundarySource: string;
    pinned: CandidateRow | null;
    scanError: string | null;
  },
): DownloadFailure {
  const { season, episode, airedBoundary, pinned, scanError } = context;
  const blockedReasons = new Set(reasons);
  if (blockedReasons.has('size_floor')) {
    const blocked = findSizeBlockedResource({
      dramaId: context.dramaId,
      subscriptionId: context.subscriptionId,
      airedBoundary,
      boundarySource: context.boundarySource,
      season,
      episode,
    });
    if (blocked) {
      return refuse(
        409,
        `文件仅 ${formatBytes(blocked.sizeBytes)}，小于最小下载限制 ${formatBytes(blocked.minSizeBytes)}；可强制下载该小体积资源`,
        sizeFloorDetails(blocked, { season, episode }),
      );
    }
    if (pinned !== null && typeof pinned.size_bytes === 'number' && pinned.size_bytes > 0) {
      const minBytes = minDownloadSizeBytes();
      return refuse(
        409,
        `文件仅 ${formatBytes(pinned.size_bytes)}，小于最小下载限制 ${formatBytes(minBytes)}，已跳过`,
        { sizeBytes: pinned.size_bytes, minSizeBytes: minBytes },
      );
    }
  }
  if (blockedReasons.has('not_aired')) {
    return refuse(
      409,
      `第 ${episode} 集尚未在来源中出现（可能尚未播出），已跳过（已播边界=${airedBoundary}）；未找到第 ${episode} 集可下载候选`,
    );
  }
  if (blockedReasons.has('rejected_candidate')) {
    return refuse(409, '该候选处于待核对状态，请先在详情页确认后再下载');
  }
  if (blockedReasons.has('already_archived')) {
    return refuse(409, '该集已入库，无需重复下载');
  }
  return refuse(
    409,
    scanError
      ? `未找到第 ${episode} 集可下载候选，且刷新来源失败：${scanError}`
      : `未找到第 ${episode} 集可下载候选：请确认频道中存在该集，或稍后重试`,
  );
}

/* ------------------------------------------------------------- candidate */

/** One candidate click: the candidate's own subscription/floor owns the decision. */
function candidateDownload(intent: CandidateIntent): DownloadOutcome {
  const candidate = findCandidate(intent.candidateId);
  if (!candidate) return refuse(404, '候选资源不存在');
  // Parsed here — after the candidate lookup — because the order of these
  // refusals is this endpoint's contract: a missing candidate (404) and an
  // unparseable 季集号 (409) both outrank an invalid `season`/`episode`. The
  // three reads keep the historical `optionalInt`/`optionalString` options, and
  // `null` stays distinguishable from an absent field.
  const body: Record<string, unknown> = {
    season: intent.season,
    episode: intent.episode,
    quality: intent.quality,
  };
  let seasonParam: number | null | undefined;
  let episodeParam: number | null | undefined;
  try {
    seasonParam = optionalInt(body, 'season', { min: 1, max: 99 });
    episodeParam = optionalInt(body, 'episode', { min: 1, max: 9999 });
  } catch (error) {
    return validationRefusal(error);
  }
  const numbers = candidateEpisodeNumbers(candidate, {
    season: seasonParam,
    episode: episodeParam,
  });
  if (!numbers) {
    return refuse(409, '候选资源缺少可用的季集号，请先确认候选', {
      seasonNumber: candidate.season_number,
      episodeNumber: candidate.episode_number,
    });
  }
  const drama = findDrama(candidate.drama_id);
  if (!drama) return refuse(404, '候选资源关联的剧集不存在');
  // A candidate always belongs to its own subscription (FK); the floor and the
  // idempotency key are that subscription's, never the global default.
  const subscription = subscriptionForQueue(candidate.subscription_id);
  if (!subscription) return refuse(404, '候选资源关联的订阅不存在');

  // Read at the historical position: after the drama/subscription lookups, so
  // those 404s keep outranking an invalid `quality`.
  let quality: string | null | undefined;
  try {
    quality = optionalString(body, 'quality', { max: 32 });
  } catch (error) {
    return validationRefusal(error);
  }
  const entry = queueUnit(
    subscription,
    drama,
    {
      season: numbers.season,
      episode: numbers.episode,
      segment: candidate.segment_index ?? 1,
      candidateId: candidate.id,
    },
    {
      mode: 'manual',
      candidateId: candidate.id,
      quality,
      // Only an explicit body field is an override; otherwise the candidate must
      // match the unit it is requested for.
      ...(seasonParam === undefined && episodeParam === undefined
        ? {}
        : { episodeOverride: { season: numbers.season, episode: numbers.episode } }),
    },
  );

  if (entry.task !== null && (entry.status === 'created' || entry.status === 'duplicate')) {
    const duplicate = entry.status === 'duplicate';
    return {
      ok: true,
      surface: 'candidate',
      created: !duplicate,
      duplicate,
      task: entry.task,
    };
  }

  // Blocked: each reason keeps the message/details this endpoint always sent.
  if (entry.reason === 'candidate_excluded') {
    return refuse(409, '候选资源已被排除，不能下载', { verdict: candidate.verdict });
  }
  if (entry.reason === 'candidate_needs_confirmation') {
    return refuse(409, '候选资源需要人工确认季集映射后才能下载', {
      verdict: candidate.verdict,
      reviewState: candidate.review_state,
    });
  }
  if (entry.reason === 'size_floor') {
    const minSizeBytes = sizeFloorBytesForSubscription(subscription.id);
    const sizeBytes = Number(candidate.size_bytes ?? 0);
    return refuse(
      409,
      `文件仅 ${formatBytes(sizeBytes)}，小于最小下载限制 ${formatBytes(minSizeBytes)}，已跳过`,
      { sizeBytes: candidate.size_bytes, minSizeBytes },
    );
  }
  if (entry.reason === 'already_archived') return refuse(409, '该集已入库，无需重复下载');
  return refuse(409, '候选资源暂时无法下载');
}

/* ----------------------------------------------------------------- movie */

/**
 * One movie click. `ignoreSizeFloor` is the forced variant: it names the
 * below-floor resource to download *now*; the plain click reuses the historical
 * `startMovieDownload()` wrapper (its codes/messages are the contract).
 */
function movieDownload(intent: MovieIntent): DownloadOutcome {
  const candidateId = intent.candidateId ?? null;
  if (intent.ignoreSizeFloor ?? false) {
    return forcedMovieDownload(intent.dramaId, candidateId);
  }

  const result = startMovieDownload(intent.dramaId, { automated: false });
  if (!result.ok) {
    if (result.code === 'not_movie') return refuse(400, result.message);
    if (result.code === 'no_candidate') {
      const subscription = findSubscriptionByDrama(intent.dramaId);
      const blocked = subscription
        ? findSizeBlockedResource({
            dramaId: intent.dramaId,
            subscriptionId: subscription.id,
            airedBoundary: 0,
          })
        : null;
      if (blocked) {
        return refuse(
          409,
          `文件仅 ${formatBytes(blocked.sizeBytes)}，小于最小下载限制 ${formatBytes(blocked.minSizeBytes)}；可强制下载该小体积资源`,
          sizeFloorDetails(blocked),
        );
      }
    }
    return refuse(409, result.message);
  }
  const task = result.task;
  if (task === undefined) {
    // Unreachable: `startMovieDownload()` always carries the task row on `ok`
    // (every movie mode creates). Kept so the outcome stays task-shaped.
    return refuse(409, '未找到可下载的电影资源：请先在详情页「扫描电影资源」或稍后重试');
  }
  return {
    ok: true,
    surface: 'movie',
    created: result.created === true,
    message: result.message,
    task,
    targetPath: task.targetPath,
  };
}

/** `ignoreSizeFloor` movie click: force the named (or best) below-floor resource. */
function forcedMovieDownload(dramaId: number, candidateId: number | null): DownloadOutcome {
  const drama = findDrama(dramaId);
  // Historically this branch answered 400 for a missing drama (not 404).
  if (!drama) return refuse(400, '剧集不存在');
  if (drama.media_type !== 'movie') {
    return refuse(400, '该剧不是电影类型（mediaType=movie），请使用剧集下载接口');
  }
  const subscription = findSubscriptionByDrama(dramaId);
  if (!subscription) return refuse(409, '请先保存该剧的订阅规则（来源与匹配规则）');
  // Argument validation only: which resource the operator wants to force is the
  // caller's stated intent. Availability, liveness and task creation are
  // `requestMovie(mode:'forced')`.
  const candidate =
    candidateId !== null ? findCandidate(candidateId) : pickSizeBlockedMovieCandidate(subscription.id);
  if (!candidate) return refuse(409, '未找到被体积下限挡住的小体积电影资源');
  if (candidate.drama_id !== dramaId || candidate.subscription_id !== subscription.id) {
    return refuse(409, '该候选不属于这部电影的订阅');
  }
  if (!isSizeBlockedCandidate(candidate, subscription.id)) {
    return refuse(409, '该候选不是被体积下限挡住的小体积资源，无法强制下载');
  }

  const outcome = requestMovie(subscription, drama, {
    mode: 'forced',
    candidateId: candidate.id,
  });
  const entry = outcome.units[0];
  if (entry === undefined) return refuse(409, '未找到被体积下限挡住的小体积电影资源');
  if (entry.reason === 'already_archived') {
    return refuse(409, '该电影已入库，无需重复下载');
  }
  if (entry.reason === 'live_task') return refuse(409, '该电影已有进行中的下载任务');
  if (entry.task === null) return refuse(409, '未找到被体积下限挡住的小体积电影资源');
  const duplicate = entry.status === 'duplicate';
  return {
    ok: true,
    surface: 'movie',
    created: !duplicate,
    message: duplicate ? '该电影已有下载任务' : '已创建电影下载任务，开始下载',
    task: entry.task,
    targetPath: entry.task.targetPath,
  };
}

/* --------------------------------------------------------------- helpers */

/**
 * Additive 409 payload for "blocked only by the size floor": the UI uses it to
 * offer the explicit force download instead of a dead end.
 */
function sizeFloorDetails(
  resource: SizeBlockedResource,
  overrides: { season?: number; episode?: number } = {},
): Record<string, unknown> {
  return {
    reason: 'size_floor',
    candidateId: resource.candidateId,
    season: resource.season ?? overrides.season ?? null,
    episode: resource.episode ?? overrides.episode ?? null,
    airDate: resource.airDate,
    part: resource.part,
    sizeBytes: resource.sizeBytes,
    minSizeBytes: resource.minSizeBytes,
    quality: resource.quality,
    messageLink: resource.messageLink,
  };
}

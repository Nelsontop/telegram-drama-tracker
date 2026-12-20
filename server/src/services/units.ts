/**
 * units — the single owner of the unit-coverage projection.
 *
 * One question was answered from six places before this module: "for
 * (season, episode), which segments are *expected* (observed candidates), which
 * are *archived* (usable media, merge products folded in) and which are
 * *missing*?". The same projection also owns unit *identity*, because a row, a
 * decision and a media set must agree on which unit they describe:
 *
 *  - a date-named variety 期 is `season 1` plus the synthetic key
 *    `YYYYMMDD * 10 + part` (`dateEpisodeKey`);
 *  - a split 期 segment defaults to 1 (`normalizeSegmentIndex`), so legacy NULL
 *    rows and explicit `seg1` rows are the same unit;
 *  - the projection key is `${season}x${episode}` (`unitKey`).
 *
 * Interface:
 *  - `identify()` — identity entry point. Two adapters, one rule: `MatchDecision`
 *    (ingest, before the row exists) and `CandidateRow` (every read path).
 *  - `segmentMaps()` — bulk projection (three grouped queries); coverage and
 *    media-merge both read it.
 *  - `unitState()` / `isUnitCovered()` — single-unit reads. `unitState()` also
 *    answers "who owns the remaining work" (`owner`), so a caller never has to
 *    combine "is it archived" with a second liveness query.
 *  - `unitOwners()` / `maxLiveEpisode()` — the same owner answer for a whole
 *    drama in one query (never call `unitState()` in a loop).
 *  - `liveOwner()` — the owner answer for one scope *and the row that owns it*:
 *    one unit, one segment of a split 期, or the whole drama (the movie unit).
 *    It is what `queueing`'s decision loop asks before it may create a task.
 *  - `archivedSegmentsByUnit()` / `archivedSnapshot()` — the bulk archived fact
 *    of one drama (one grouped read pair, merges folded in on demand).
 *    `alreadyHave()` accepts a snapshot, so a caller looping over a drama's
 *    units or candidates answers from one read; the negative short-circuit
 *    ("nothing usable is archived for this unit, so it cannot be had") is part
 *    of that answer and no longer a caller's pre-check.
 *  - `alreadyHave()` — the one answer to "do we already have this unit?"
 *    (ADR 0007). Policy (may this become a task, and why not) stays in
 *    `queueing.ts`; this module only answers the fact.
 *  - `usableMediaSql()` — the SQL conjunct of that same availability rule, for
 *    the modules that need the *rows* instead of the unit answer (merge
 *    products, reconciliation's audit): they interpolate it instead of
 *    restating the column.
 *
 * Rules (the first one was widened by the media-inventory slice: `conflict` now
 * joins `missing` on the "not availability" side):
 *  - archived means `media_files.verify_state` is not in `UNUSABLE_VERIFY_STATES`
 *    (`services/media-files.ts`): a row flagged `missing` (file gone, ADR 0006)
 *    and a row flagged `conflict` (media inventory found the file truncated or
 *    its content changed — see `services/inventory.ts`) are both audit
 *    evidence, never availability. A `conflict` file is present but wrong, so
 *    counting it would let a broken library read as "已收齐/已完结";
 *  - a merge product (`merged_at IS NOT NULL`) is not a segment row: it covers
 *    `1..merged_segment_count` (variety-multiseg plan §11.3), so it is folded
 *    into the archived set instead of being read as segment 1;
 *  - a unit without any observed segment is a single-file unit (expected `[1]`);
 *  - "covered" = every expected segment is archived (merges included).
 */

import { all, get } from '../db/index.ts';
import { usableCandidates } from './candidates.ts';
import type { CandidateRow } from './download.ts';
import type { MatchDecision } from './matcher.ts';
import { isRevivableTask, type TaskRow } from './task-queue.ts';
import { UNUSABLE_VERIFY_STATES } from './media-files.ts';

/* ------------------------------------------------------- segment vocabulary */

/**
 * Normalise a split-期 segment to `1..99`; `null`/invalid values mean segment 1
 * (the historical single-file unit). Old rows store NULL and are read through
 * `COALESCE(segment_index, 1)`, so every caller agrees on the same default.
 * Re-exported by `archive.ts`, which is where the media path historically read
 * it from.
 */
export function normalizeSegmentIndex(value: number | null | undefined): number {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return 1;
  const integer = Math.trunc(raw);
  return integer >= 1 && integer <= 99 ? integer : 1;
}

/**
 * Synthetic episode key of a date unit (`2026-11-05 上` → `202611051`) — see
 * docs/implementation/variety-date-mode-plan.md §2.2:
 * `episodes.season_number = 1`, `episode_number = YYYYMMDD * 10 + (part ?? 0)`.
 */
export function dateEpisodeKey(airDate: string, part: number | null | undefined): number {
  const compact = Number.parseInt(airDate.replace(/-/g, ''), 10);
  const partKey = part === 1 || part === 2 ? part : 0;
  return compact * 10 + partKey;
}

/** Projection key of one unit: `${season}x${episode}`. */
export function unitKey(season: number, episode: number): string {
  return `${season}x${episode}`;
}

/* --------------------------------------------------------------- identity */

/**
 * What a source row/decision says about the unit it belongs to.
 *
 * `episode` is the unit *key*, not necessarily a 集号: a date unit carries its
 * synthetic key, and a source without any episode number (a movie, or a post the
 * parser could not number) is the single-resource anchor `1`. Ingest still
 * persists `candidates.episode_number = NULL` for that last case (audit), so
 * `identify()` must not be used as an INSERT value.
 */
export interface UnitIdentity {
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for a date-named variety unit; `null` otherwise. */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期 / not a date unit. */
  part: number | null;
  /** Split-期 segment (1..99); 1 for a single-file / legacy unit. */
  segment: number;
  /**
   * Split-期 group key (`candidates.segment_base`), i.e. the file-name group a
   * `segN` continuation belongs to. Only a stored row carries it: a
   * `MatchDecision` has no group key (the ingest computes it from the file name).
   */
  segmentBase: string | null;
}

export interface IdentifyContext {
  /**
   * The drama is a variety, so `air_date`/`part` are identity. Only variety may
   * use date identity: legacy/externally written `air_date` rows on a tv/movie
   * drama stay plain episodes.
   */
  variety?: boolean;
}

function isMatchDecision(source: MatchDecision | CandidateRow): source is MatchDecision {
  return 'parsed' in source;
}

/**
 * Identity of one unit from either authoring source.
 *
 * `MatchDecision`: mirrors what the ingest stores — a date unit (variety + air
 * date + no 期号) becomes season 1 with the synthetic key, every other decision
 * keeps its parsed season/期号.
 *
 * `CandidateRow`: the row is already normalised by the ingest (`season_number`,
 * `episode_number`, `air_date`, `part`, `segment_index`); a date row that lost
 * its synthetic key (legacy/hand-written) is re-derived from the date so the
 * unit still matches its media.
 */
export function identify(
  source: MatchDecision | CandidateRow,
  context: IdentifyContext = {},
): UnitIdentity {
  const variety = context.variety === true;
  if (isMatchDecision(source)) {
    const airDate = variety ? (source.airDate ?? null) : null;
    const part = variety ? (source.part ?? null) : null;
    const dateUnit = airDate !== null && source.episodeNumber === null;
    return {
      season: dateUnit ? 1 : (source.seasonNumber ?? 1),
      episode: dateUnit
        ? dateEpisodeKey(airDate, part)
        : (source.episodeNumber ?? 1),
      airDate,
      part,
      segment: normalizeSegmentIndex(source.segment),
      segmentBase: null,
    };
  }
  const airDate = variety ? (source.air_date ?? null) : null;
  const part = variety ? (source.part ?? null) : null;
  return {
    season: source.season_number ?? 1,
    episode:
      source.episode_number ?? (airDate === null ? 1 : dateEpisodeKey(airDate, part)),
    airDate,
    part,
    segment: normalizeSegmentIndex(source.segment_index),
    segmentBase: source.segment_base ?? null,
  };
}

/* ------------------------------------------------------ projection (SQL) */

/**
 * SQL conjunct of the one availability rule (ADR 0007): a media row counts only
 * while it is not flagged `missing` **or** `conflict`.
 *
 *  - `missing` — reconciliation (or the media inventory) saw no file at the
 *    recorded path;
 *  - `conflict` — the media inventory saw a file that is *not the recorded one*
 *    (size differs, or a hash pass proved the content differs). The bytes exist
 *    but are not this episode, so availability must not count them either:
 *    otherwise a truncated/replaced file still reads as "已入库/已收齐".
 *
 * Both are audit evidence, never availability.
 *
 * `alreadyHave()` / `archivedSnapshot()` answer for units; this form exists for
 * the few modules that need the rows themselves (which segments can be merged,
 * which files the reconcile audit should look at). They interpolate it with the
 * `media_files` alias in scope — `WHERE ${usableMediaSql('m')} AND ...` — so the
 * column/value pair stays here instead of being restated in six modules.
 */
export function usableMediaSql(alias: string): string {
  return `${alias}.verify_state NOT IN (${UNUSABLE_VERIFY_STATES.map((state) => `'${state}'`).join(', ')})`;
}

/** Which units a projection read covers. */
export interface SegmentScope {
  dramaId: number;
  /** Narrow to one season (`null`/absent = every season). */
  season?: number | null;
  /** Narrow to one episode (needs `season`); `null`/absent = every unit. */
  episode?: number | null;
  /** Restrict to date-named variety units (`air_date IS NOT NULL`). */
  dateOnly?: boolean;
}

/**
 * Bulk segment state of a drama, keyed by `unitKey`.
 *
 * `expected` comes from matched/confirmed candidates, `archived` from usable
 * media segment rows, and `merged` from usable merge products
 * (`MAX(merged_segment_count)` per unit). The maps are deliberately *not*
 * folded together: media-merge needs to see which segments are real rows and
 * how far the merge product reaches. Callers that only care about coverage use
 * `archivedSegments()` / `unitState()`, which fold.
 */
export interface SegmentMaps {
  expected: Map<string, Set<number>>;
  archived: Map<string, Set<number>>;
  merged: Map<string, number>;
}

function addSegment(map: Map<string, Set<number>>, key: string, segment: number): void {
  let bucket = map.get(key);
  if (bucket === undefined) {
    bucket = new Set<number>();
    map.set(key, bucket);
  }
  bucket.add(segment);
}

/** Which units of a {@link SegmentScope} the expected-half fold keeps. */
export interface ExpectedScope {
  /** Narrow to one season (`null`/absent = every season). */
  season?: number | null;
  /** Narrow to one episode; `null`/absent = every unit. */
  episode?: number | null;
}

/**
 * Expected segments per unit from candidate rows the caller already holds —
 * the pure half of the projection, so a caller that just read the usable
 * candidates (`coverage.coverageFacts`) does not scan them again.
 */
export function expectedSegmentsFrom(
  rows: readonly CandidateRow[],
  scope: ExpectedScope = {},
): Map<string, Set<number>> {
  const map: Map<string, Set<number>> = new Map();
  for (const row of rows) {
    const season = row.season_number ?? 1;
    const episode = Number(row.episode_number);
    if (scope.season !== null && scope.season !== undefined && season !== Math.trunc(scope.season)) {
      continue;
    }
    if (
      scope.episode !== null &&
      scope.episode !== undefined &&
      episode !== Math.trunc(scope.episode)
    ) {
      continue;
    }
    addSegment(map, unitKey(season, episode), normalizeSegmentIndex(row.segment_index));
  }
  return map;
}

/** Expected segments per unit (usable candidates; the gate is `candidates.ts`). */
function expectedRows(scope: SegmentScope, subscriptionId?: number): Map<string, Set<number>> {
  const candidateScope = {
    episodesOnly: true,
    ...(subscriptionId === undefined ? {} : { subscriptionId }),
    ...(scope.dateOnly === true ? { dateOnly: true } : {}),
  };
  return expectedSegmentsFrom(usableCandidates(scope.dramaId, candidateScope), {
    season: scope.season,
    episode: scope.episode,
  });
}

/** Archived segment rows per unit (usable media, merge products excluded). */
function archivedRows(scope: SegmentScope): Map<string, Set<number>> {
  const params: number[] = [scope.dramaId];
  let sql = `SELECT e.season_number AS season, e.episode_number AS episode,
                    COALESCE(m.segment_index, 1) AS segment
               FROM media_files m
               JOIN episodes e ON e.id = m.episode_id
              WHERE e.drama_id = ? AND ${usableMediaSql('m')}
                AND m.merged_at IS NULL`;
  if (scope.dateOnly === true) sql += ' AND e.air_date IS NOT NULL';
  if (scope.season !== null && scope.season !== undefined) {
    sql += ' AND e.season_number = ?';
    params.push(Math.trunc(scope.season));
  }
  if (scope.episode !== null && scope.episode !== undefined) {
    sql += ' AND e.episode_number = ?';
    params.push(Math.trunc(scope.episode));
  }
  sql += ' GROUP BY season, episode, segment';
  const map: Map<string, Set<number>> = new Map();
  for (const row of all<{ season: number; episode: number; segment: number }>(sql, ...params)) {
    addSegment(
      map,
      unitKey(Number(row.season), Number(row.episode)),
      normalizeSegmentIndex(Number(row.segment)),
    );
  }
  return map;
}

/**
 * Merge coverage per unit: `MAX(merged_segment_count)` of a usable merge
 * product. Only usable rows count; the max covers an append merge.
 */
function mergedCounts(scope: SegmentScope): Map<string, number> {
  const params: number[] = [scope.dramaId];
  let sql = `SELECT e.season_number AS season, e.episode_number AS episode,
                    MAX(m.merged_segment_count) AS merged_count
               FROM media_files m
               JOIN episodes e ON e.id = m.episode_id
              WHERE e.drama_id = ? AND ${usableMediaSql('m')}
                AND m.merged_at IS NOT NULL
                AND m.merged_segment_count IS NOT NULL`;
  if (scope.dateOnly === true) sql += ' AND e.air_date IS NOT NULL';
  if (scope.season !== null && scope.season !== undefined) {
    sql += ' AND e.season_number = ?';
    params.push(Math.trunc(scope.season));
  }
  if (scope.episode !== null && scope.episode !== undefined) {
    sql += ' AND e.episode_number = ?';
    params.push(Math.trunc(scope.episode));
  }
  sql += ' GROUP BY season, episode';
  const map = new Map<string, number>();
  for (const row of all<{ season: number; episode: number; merged_count: number }>(
    sql,
    ...params,
  )) {
    const count = Number(row.merged_count);
    if (!Number.isFinite(count) || count <= 0) continue;
    map.set(unitKey(Number(row.season), Number(row.episode)), Math.trunc(count));
  }
  return map;
}

/** Three grouped queries → the whole projection of one drama (no N+1). */
export function segmentMaps(scope: SegmentScope): SegmentMaps {
  return segmentMapsWithExpected(scope, expectedRows(scope));
}

/**
 * The same projection with its candidate half supplied by the caller
 * (`expectedSegmentsFrom` of rows it just read). Only the two media reads remain,
 * so a coverage caller that already holds the usable candidates pays for one
 * candidate scan instead of two.
 */
export function segmentMapsWithExpected(
  scope: SegmentScope,
  expected: Map<string, Set<number>>,
): SegmentMaps {
  return {
    expected,
    archived: archivedRows(scope),
    merged: mergedCounts(scope),
  };
}

/**
 * `true` when every expected segment of the unit is archived, where a merge
 * product covers `1..mergedCount`. A unit with no observed segment is the
 * historical single-file unit (segment 1).
 */
export function unitComplete(maps: SegmentMaps, key: string): boolean {
  const archived = maps.archived.get(key);
  const mergedCount = maps.merged.get(key) ?? 0;
  if ((archived === undefined || archived.size === 0) && mergedCount <= 0) return false;
  const expected = maps.expected.get(key);
  if (expected === undefined || expected.size === 0) {
    return mergedCount >= 1 || archived?.has(1) === true;
  }
  for (const segment of expected) {
    if (segment <= mergedCount) continue;
    if (archived?.has(segment) === true) continue;
    return false;
  }
  return true;
}

/** Archived rows with merge coverage (`1..mergedCount`) folded in. */
function foldMerged(
  archived: Map<string, Set<number>>,
  merged: Map<string, number>,
): Map<string, Set<number>> {
  const folded = new Map<string, Set<number>>();
  for (const [key, segments] of archived) folded.set(key, new Set(segments));
  for (const [key, count] of merged) {
    const bucket = folded.get(key) ?? new Set<number>();
    for (let segment = 1; segment <= count; segment += 1) bucket.add(segment);
    folded.set(key, bucket);
  }
  return folded;
}

/* --------------------------------------------------- unit state (single) */

export interface UnitStateInput {
  /**
   * Narrow the expected side to one subscription's candidates. Omitted = every
   * subscription of the drama (coverage semantics). The archived side is always
   * drama-wide: media belongs to the unit, not to a subscription.
   */
  subscriptionId?: number;
  dramaId: number;
  season: number;
  episode: number;
}

/** Expected / archived / missing segments of one unit. */
export interface UnitSegmentState {
  expected: number[];
  archived: number[];
  missing: number[];
  /** Who still has work for this unit (`none` = nobody, and `missing` is real). */
  owner: UnitOwner;
}

function toSegmentList(values: Iterable<number>): number[] {
  return [...values].sort((left, right) => left - right);
}

/** Expected segments of one unit; `[1]` when nothing was observed. */
export function expectedSegments(input: UnitStateInput): number[] {
  const map = expectedRows(
    { dramaId: input.dramaId, season: input.season, episode: input.episode },
    input.subscriptionId,
  );
  const key = unitKey(Math.trunc(input.season), Math.trunc(input.episode));
  const observed = toSegmentList(map.get(key) ?? []);
  return observed.length > 0 ? observed : [1];
}

/** Archived segments of one unit, merge products folded in. */
export function archivedSegments(
  dramaId: number,
  season: number,
  episode: number,
): Set<number> {
  const scope: SegmentScope = { dramaId, season, episode };
  const folded = foldMerged(archivedRows(scope), mergedCounts(scope));
  return folded.get(unitKey(Math.trunc(season), Math.trunc(episode))) ?? new Set<number>();
}

export function unitState(input: UnitStateInput): UnitSegmentState {
  const expected = expectedSegments(input);
  const archived = archivedSegments(input.dramaId, input.season, input.episode);
  return {
    expected,
    archived: toSegmentList(archived),
    missing: expected.filter((segment) => !archived.has(segment)),
    owner: unitOwner(input.dramaId, input.season, input.episode),
  };
}

/**
 * `true` when the unit is a complete 期 (every expected segment archived).
 *
 * Deliberately not `unitState().missing.length === 0`: availability
 * (`alreadyHave`, ADR 0007) must not pay for the ownership query, and ownership
 * says nothing about whether the media is there.
 */
export function isUnitCovered(input: UnitStateInput): boolean {
  const expected = expectedSegments(input);
  const archived = archivedSegments(input.dramaId, input.season, input.episode);
  return expected.every((segment) => archived.has(segment));
}

/* --------------------------------------------------------------- ownership */

/**
 * Who still has work for a unit — the second half of the one unit answer.
 *
 *  - `live`: a task row owns the unit: a worker/queue holds it, or it is parked
 *    (`needs_review` with a non-media code, `awaiting_manual`). A scan will not
 *    re-queue it (`liveOwner()` reports the same row).
 *  - `retryable`: every row is revivable by an explicit signal — `failed`,
 *    `cancelled`, or `needs_review(media_invalid)` — so nothing is working on it
 *    and the scan/manual click may rebuild it. This is why
 *    `needs_review(media_invalid)` must not count as coverage (ADR 0007 follow-up).
 *    (The contract sketch spells this member `revivable`; the name stays
 *    `retryable` because `unitState().owner` already exposes it.)
 *  - `none`: no task at all.
 *
 * The rule is `task-queue`'s own vocabulary and nothing else: a row owns its unit
 * exactly when it is **not** revivable. Restating state strings here is what let
 * `scheduler` and `queueing` answer the same unit differently.
 */
export type UnitOwner = 'live' | 'retryable' | 'none';

/** The two columns the ownership rule reads. */
type OwnerRow = Pick<TaskRow, 'state' | 'error_code'>;

function foldOwner(rows: readonly OwnerRow[]): UnitOwner {
  let revivable = false;
  for (const row of rows) {
    if (!isRevivableTask(row)) return 'live';
    revivable = true;
  }
  return revivable ? 'retryable' : 'none';
}

/**
 * What an owner question is about.
 *
 * `season` + `episode` name one unit. Both absent name the whole drama — the
 * movie case, where the single resource is anchored at `(1, 1)` but "is anything
 * downloading this drama" is the question (that is what the retired
 * `queueing.liveMovieTask` asked, and `size-blocked` still asks).
 */
export interface LiveOwnerInput {
  dramaId: number;
  season?: number | null;
  episode?: number | null;
  /**
   * Split-期 segment. Given = exactly that segment (every segment of a 期 gets its
   * own task, so the scan needs the per-segment answer); absent = unit level,
   * where a live segment owns the whole unit — the same fold `unitOwners()` and
   * `unitState().owner` apply.
   */
  segment?: number | null;
}

export interface LiveOwnerAnswer {
  /** Same vocabulary as `unitOwners()` / `unitState().owner`. */
  owner: UnitOwner;
  /** The oldest row that owns the scope when `owner === 'live'`; `null` otherwise. */
  task: TaskRow | null;
}

/** Task rows of one ownership scope, oldest first. */
function ownerTasks(input: LiveOwnerInput): TaskRow[] {
  const season = input.season === null || input.season === undefined
    ? null
    : Math.trunc(input.season);
  const episode = input.episode === null || input.episode === undefined
    ? null
    : Math.trunc(input.episode);
  if (season === null || episode === null) {
    return all<TaskRow>(
      'SELECT t.* FROM download_tasks t WHERE t.drama_id = ? ORDER BY t.id ASC',
      input.dramaId,
    );
  }
  const segment = input.segment === null || input.segment === undefined
    ? null
    : normalizeSegmentIndex(input.segment);
  const params: number[] = [input.dramaId, season, episode];
  let sql = `SELECT t.* FROM download_tasks t
               JOIN episodes e ON e.id = t.episode_id
              WHERE t.drama_id = ? AND e.season_number = ? AND e.episode_number = ?`;
  if (segment !== null) {
    sql += ' AND COALESCE(t.segment_index, 1) = ?';
    params.push(segment);
  }
  sql += ' ORDER BY t.id ASC';
  return all<TaskRow>(sql, ...params);
}

/**
 * Who owns one scope, plus the row that does — the single owner of the liveness
 * rule for every "may this unit become a task" decision. `owner` is the verdict
 * (`unitOwners()` is the bulk form of the same fold); `task` is the oldest
 * owning row, because the caller reports its id.
 */
export function liveOwner(input: LiveOwnerInput): LiveOwnerAnswer {
  const rows = ownerTasks(input);
  const owner = foldOwner(rows);
  if (owner !== 'live') return { owner, task: null };
  return { owner, task: rows.find((row) => !isRevivableTask(row)) ?? null };
}

/** Owner of exactly one unit (the `unitState().owner` half). */
function unitOwner(dramaId: number, season: number, episode: number): UnitOwner {
  return liveOwner({ dramaId, season, episode }).owner;
}

/**
 * Owners of every unit of one drama, keyed by `unitKey` — ONE query for the whole
 * drama. A caller iterating the unit space (a subscription, a movie's single
 * unit, the size-floor rescue list) must use this, never `unitState()` per
 * episode.
 *
 * Segments are folded into the unit here: segment 2 having the only live task
 * makes the whole unit `live`.
 */
export function unitOwners(dramaId: number): Map<string, UnitOwner> {
  const rows = all<OwnerRow & { season_number: number; episode_number: number }>(
    `SELECT e.season_number AS season_number, e.episode_number AS episode_number,
            t.state AS state, t.error_code AS error_code
       FROM download_tasks t
       JOIN episodes e ON e.id = t.episode_id
      WHERE t.drama_id = ?`,
    dramaId,
  );
  const grouped = new Map<string, OwnerRow[]>();
  for (const row of rows) {
    const key = unitKey(Number(row.season_number), Number(row.episode_number));
    const bucket = grouped.get(key);
    if (bucket === undefined) grouped.set(key, [row]);
    else bucket.push(row);
  }
  const owners = new Map<string, UnitOwner>();
  for (const [key, bucket] of grouped) owners.set(key, foldOwner(bucket));
  return owners;
}

/**
 * Highest episode number of `season` (`null`/absent = every season) whose
 * `owner === 'live'`; `0` when no episode is live.
 *
 * `retryable` does **not** count as covered: it means *nobody* is working on the
 * unit (the scan may rebuild the row), so counting it would restore the old
 * disagreement — `scheduler` called a `needs_review(media_invalid)` episode
 * covered (`state NOT IN ('failed','cancelled')`) while
 * `liveOwner()` said the scan may re-queue it. `unitState().owner` answers
 * both. Named `maxLiveEpisode` (not "owned") so the next reader cannot
 * mistake it for "any owner", which would include `retryable`.
 */
export function maxLiveEpisode(dramaId: number, season?: number | null): number {
  const narrow = season === null || season === undefined ? null : Math.trunc(season);
  let max = 0;
  for (const [key, owner] of unitOwners(dramaId)) {
    if (owner !== 'live') continue;
    const [seasonPart, episodePart] = key.split('x').map(Number);
    if (narrow !== null && seasonPart !== narrow) continue;
    const episode = episodePart as number;
    if (episode > max) max = episode;
  }
  return max;
}

/* ------------------------------------------------------------- bulk reads */

/**
 * The archived half of the projection, read once for a whole drama: which
 * segments of which unit have usable media (`rows`), and how far a merge product
 * reaches (`merged`).
 *
 * It is the bulk *fact* behind `alreadyHave()`, so a caller iterating a drama's
 * units or candidates answers every one of them from a single read instead of
 * paying a query per unit. Both maps are kept unfolded (like `SegmentMaps`) so a
 * unit's coverage can still be asked per key; `snapshotSegments()` folds.
 */
export interface ArchivedSnapshot {
  /** The drama this fact was read for. A snapshot never answers another drama. */
  dramaId: number;
  /** `unitKey` → usable archived segment rows (merge products excluded). */
  rows: Map<string, Set<number>>;
  /** `unitKey` → `MAX(merged_segment_count)` of a usable merge product. */
  merged: Map<string, number>;
}

const NO_SEGMENTS: ReadonlySet<number> = new Set<number>();

/**
 * Archived segments of one unit with `1..mergedCount` folded in, read from a
 * snapshot on demand: most units have no merge product, so pre-folding the whole
 * map would allocate for every unit of the drama.
 */
function snapshotSegments(snapshot: ArchivedSnapshot, key: string): ReadonlySet<number> {
  const rows = snapshot.rows.get(key);
  const merged = snapshot.merged.get(key) ?? 0;
  if (merged <= 0) return rows ?? NO_SEGMENTS;
  const folded = new Set<number>(rows ?? []);
  for (let segment = 1; segment <= merged; segment += 1) folded.add(segment);
  return folded;
}

/**
 * Bulk archived fact of one drama: one grouped query pair (segment rows + merge
 * counts). Read it once per drama and pass it to `alreadyHave({snapshot})`.
 */
export function archivedSnapshot(dramaId: number): ArchivedSnapshot {
  const scope: SegmentScope = { dramaId };
  return {
    dramaId,
    rows: archivedRows(scope),
    merged: mergedCounts(scope),
  };
}

/**
 * The folded view of a snapshot: `unitKey` → archived segments, with every merge
 * product expanded to `1..merged_segment_count`.
 *
 * Pure (no query): a caller that iterates a whole drama reads the snapshot once
 * and folds it once, instead of taking a second read shape for the same fact
 * (`archivedSegmentsByUnit()` is exactly this over a fresh snapshot). The merge
 * rule stays here so no caller re-implements "a merge covers 1..N".
 */
export function archivedSegmentsOf(snapshot: ArchivedSnapshot): Map<string, Set<number>> {
  return foldMerged(snapshot.rows, snapshot.merged);
}

/**
 * Archived segments of every unit of a drama, merge products folded in. One
 * grouped query pair (rows + merge counts), so a caller iterating a whole
 * subscription never runs the projection per episode.
 */
export function archivedSegmentsByUnit(dramaId: number): Map<string, Set<number>> {
  return archivedSegmentsOf(archivedSnapshot(dramaId));
}

/**
 * `true` when a usable media row exists for exactly this segment. A merge
 * product answers for segment 1 only (its `merged_segment_count` reach is
 * `unitState()`'s business, not this existence check).
 */
export function hasSegmentMedia(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): boolean {
  const normalized = normalizeSegmentIndex(segment);
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_files m
     JOIN episodes e ON e.id = m.episode_id
     WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND ${usableMediaSql('m')}
       AND (COALESCE(m.segment_index, 1) = ?
            OR (? = 1 AND m.merged_at IS NOT NULL))`,
    dramaId,
    season,
    episode,
    normalized,
    normalized,
  );
  return Number(row?.n ?? 0) > 0;
}

/* ---------------------------------------------------------- availability */

export interface AlreadyHaveInput {
  dramaId: number;
  /**
   * `dramas.media_type`. Exactly `'movie'` is the single-resource path; every
   * other value (tv / variety / unknown) is episodic. Deliberately required,
   * not looked up: callers already hold the drama row, and a hidden read would
   * make the fact depend on a second table.
   */
  mediaType: 'tv' | 'movie' | 'variety' | string;
  season?: number | null;
  episode?: number | null;
  /** Split-期 segment (defaults to 1). Ignored for a movie. */
  segment?: number | null;
  /**
   * Bulk archived fact of the *same* drama (`archivedSnapshot`). Omitted = this
   * answer reads the projection itself. A snapshot of another drama is ignored
   * (never mixed), so a stale/wrong one can only cost a query, not a wrong fact.
   */
  snapshot?: ArchivedSnapshot;
}

/**
 * The one answer to "do we already have this unit?" (ADR 0007).
 *
 *  - movie: a single resource, so any usable `media_files` row of the drama
 *    answers for it — no episode/segment requirement (ADR 0006);
 *  - episodic: this segment has usable media, or the whole unit is covered
 *    (every expected segment archived, merge products folded in). The second
 *    half is what makes a fully merged 期 — which has no segment rows left —
 *    count as archived;
 *  - a unit with no usable media at all cannot be had, whatever its expected
 *    segments are. That negative short-circuit used to be each caller's own
 *    `archivedByUnit.get(...).size === 0` pre-check; it lives here now.
 *
 * Rows in `UNUSABLE_VERIFY_STATES` are audit evidence only: a unit whose media is
 * all `missing`/`conflict` is *not* had, so scan/manual/forced may download it
 * again (a truncated or replaced file is a gap, not coverage).
 *
 * Deliberately no `mode` parameter: this answers a fact. "May it become a task
 * anyway (and why not)" is queueing policy and stays in `./queueing.ts`.
 */
export function alreadyHave(input: AlreadyHaveInput): boolean {
  if (input.mediaType === 'movie') {
    // A movie is one resource and a snapshot is the episodic projection, so this
    // answer is always the single count (callers looping over episodes never
    // pass a movie here).
    const row = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM media_files
        WHERE drama_id = ? AND ${usableMediaSql('media_files')}`,
      input.dramaId,
    );
    return Number(row?.n ?? 0) > 0;
  }
  const season = Math.trunc(input.season ?? 1);
  const episode = Math.trunc(input.episode ?? 1);
  const snapshot = input.snapshot?.dramaId === input.dramaId ? input.snapshot : undefined;
  if (snapshot === undefined) {
    if (hasSegmentMedia(input.dramaId, season, episode, input.segment ?? 1)) return true;
    return isUnitCovered({ dramaId: input.dramaId, season, episode });
  }
  const key = unitKey(season, episode);
  const archived = snapshotSegments(snapshot, key);
  if (archived.size === 0) return false;
  // The same two halves as the read above, answered from the bulk fact: this
  // segment has its own row (a merge product answers for segment 1 only), or
  // every expected segment is covered.
  const segment = normalizeSegmentIndex(input.segment ?? 1);
  if (snapshot.rows.get(key)?.has(segment) === true) return true;
  if (segment === 1 && (snapshot.merged.get(key) ?? 0) >= 1) return true;
  return expectedSegments({ dramaId: input.dramaId, season, episode }).every((expected) =>
    archived.has(expected),
  );
}

/** Unit keys (`${season}x${episode}`) with more than one expected segment. */
export function multiSegmentUnits(dramaId: number): Set<string> {
  const segmentsByUnit = new Map<string, Set<number>>();
  for (const row of usableCandidates(dramaId, { episodesOnly: true })) {
    const key = unitKey(row.season_number ?? 1, Number(row.episode_number));
    addSegment(segmentsByUnit, key, normalizeSegmentIndex(row.segment_index));
  }
  const units = new Set<string>();
  for (const [key, segments] of segmentsByUnit) {
    if (segments.size > 1) units.add(key);
  }
  return units;
}

/**
 * True when this unit's usable (matched/confirmed) candidates cover more than one
 * distinct segment. Archive uses it to decide whether segments must stay in the
 * merge staging area (`@staging/...`) instead of entering the resource directory.
 */
export function isMultiSegmentUnit(dramaId: number, season: number, episode: number): boolean {
  return multiSegmentUnits(dramaId).has(unitKey(Math.trunc(season), Math.trunc(episode)));
}

/**
 * Episodes of `season` that are complete units (every expected segment usable).
 * Iterates expected ∪ archived ∪ merged keys: a fully merged unit has no
 * segment rows left, so iterating archived alone would drop it (plan §11.3).
 */
export function completeEpisodes(dramaId: number, season: number): Set<number> {
  return completeEpisodesFrom(segmentMaps({ dramaId, season }), season);
}

/**
 * {@link completeEpisodes} over a projection the caller already holds (see
 * `segmentMapsWithExpected`); pure, no query.
 */
export function completeEpisodesFrom(maps: SegmentMaps, season: number): Set<number> {
  const episodes = new Set<number>();
  const keys = new Set<string>([
    ...maps.expected.keys(),
    ...maps.archived.keys(),
    ...maps.merged.keys(),
  ]);
  for (const key of keys) {
    const [seasonPart, episodePart] = key.split('x').map(Number);
    if (seasonPart !== Math.trunc(season)) continue;
    if (!unitComplete(maps, key)) continue;
    episodes.add(episodePart as number);
  }
  return episodes;
}

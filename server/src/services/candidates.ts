/**
 * candidates — the single owner of "may this candidate be downloaded?".
 *
 * The answer is one predicate: the matcher accepted the row (`verdict='matched'`)
 * or a human confirmed it (`review_state='confirmed'`). Before this module that
 * predicate was hand-copied into coverage, queueing, media-merge, scheduler,
 * size-blocked and the units projection, so every change of policy ("a confirmed
 * row counts even when its verdict is needs_review") had to be repeated six
 * times — and one of the six always disagreed.
 *
 * Interface (read-only; the *write* side that produces `matched`/`excluded`
 * stays in `matcher.ts` and the ingest):
 *
 *  - `isUsable(row)` — the predicate, for callers that already hold a row;
 *  - `usableCandidates(dramaId, scope)` — usable rows of one drama, optionally
 *    narrowed to one subscription / season / unit / date rows;
 *  - `usableEpisodeRefs(dramaId, opts)` — the distinct (season, episode) units a
 *    task could be built from;
 *  - `maxUsableEpisode(dramaId, opts)` — the highest usable episode number.
 *
 * Two deliberate limits keep this module a leaf:
 *
 *  - callers pass *scope options*, never a WHERE fragment or a table alias (no
 *    SQL leaks out of here);
 *  - no import of `queueing` / `coverage` / `scheduler` / `task-queue` (nor of
 *    `units`, which consumes this module) — so the gate can be used by every
 *    layer without a cycle.
 *
 * Unit *identity* (season/期号, date keys, segments) belongs to `units.ts`; this
 * module only reports which rows carry an episode number. A row without one is
 * the single-resource anchor (movie / a post the parser could not number), not a
 * downloadable gap.
 */

import { all, get } from '../db/index.ts';
import type { CandidateRow } from './download.ts';

/**
 * The download gate. The literal lives here and only here; `services/**` callers
 * ask for rows through this module instead of re-writing it.
 */
const USABLE_PREDICATE = "(verdict = 'matched' OR review_state = 'confirmed')";

/** Which usable rows a caller needs. Every field narrows; none changes the gate. */
export interface UsableCandidateScope {
  /** One subscription (a drama may have several: primary + per-episode fallbacks). */
  subscriptionId?: number;
  /** Season of the unit, compared as `COALESCE(season_number, 1)`. */
  season?: number | null;
  /** Episode of the unit; a date-named variety 期 carries its synthetic key here. */
  episode?: number | null;
  /** Only date-named variety rows (`air_date` present). */
  dateOnly?: boolean;
  /**
   * Only rows carrying an episode number. Use this where the caller iterates
   * *units*: the single-resource anchor (movie / un-numbered post) has no
   * episode and must never become a gap.
   */
  episodesOnly?: boolean;
}

/** One unit a task could be built from. */
export interface UsableEpisodeRef {
  /** `COALESCE(season_number, 1)`: a date-named 期 is season 1. */
  season: number;
  /** Episode/期号 — the synthetic date key for a date unit. */
  episode: number;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期 / not a date unit. */
  part: number | null;
  /** First usable row of this unit (audit handle for the caller). */
  candidateId: number;
}

/**
 * The one download gate, in row form.
 *
 * `verdict='matched'` is the matcher's own acceptance; `review_state='confirmed'`
 * is a human override that also covers rows the matcher left in `needs_review`.
 * Everything else — `excluded`, `needs_review`+`auto`, `rejected` — is not
 * downloadable.
 */
export function isUsable(row: { verdict: string; review_state: string }): boolean {
  return row.verdict === 'matched' || row.review_state === 'confirmed';
}

/** Unit scope clauses of `usableCandidates` (kept next to the gate they extend). */
function scopeClauses(
  scope: UsableCandidateScope,
  params: (string | number | null)[],
): string[] {
  const clauses = ['drama_id = ?', USABLE_PREDICATE];
  if (scope.subscriptionId !== undefined) {
    clauses.push('subscription_id = ?');
    params.push(Math.trunc(scope.subscriptionId));
  }
  if (scope.season !== null && scope.season !== undefined) {
    clauses.push('COALESCE(season_number, 1) = ?');
    params.push(Math.trunc(scope.season));
  }
  if (scope.episode !== null && scope.episode !== undefined) {
    clauses.push('episode_number = ?');
    params.push(Math.trunc(scope.episode));
  }
  if (scope.dateOnly === true) clauses.push('air_date IS NOT NULL');
  if (scope.episodesOnly === true) clauses.push('episode_number IS NOT NULL');
  return clauses;
}

/**
 * Usable candidate rows of one drama, in unit order (season, episode, id).
 *
 * Callers rank/filter for their own purpose (the scheduler and queueing sort by
 * `updated_at` before applying the quality preference); the order here is the
 * stable unit order so read paths that iterate candidates see the same sequence
 * a coverage gap does.
 */
export function usableCandidates(
  dramaId: number,
  scope: UsableCandidateScope = {},
): CandidateRow[] {
  const params: (string | number | null)[] = [dramaId];
  const clauses = scopeClauses(scope, params);
  return all<CandidateRow>(
    `SELECT * FROM candidates
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(season_number, 1) ASC, episode_number ASC, id ASC`,
    ...params,
  );
}

/**
 * Distinct (season, episode) units of a drama that already have a usable
 * candidate — i.e. a download task could be built for them.
 *
 * A date-named 期 whose season column is NULL (`season_number IS NULL`) is
 * still found: season falls back to 1 exactly like `units.identify()` and every
 * coverage query does, so a legacy/hand-written row keeps its unit.
 */
export function usableEpisodeRefs(
  dramaId: number,
  opts: { subscriptionId?: number; season?: number | null } = {},
): UsableEpisodeRef[] {
  const scope: UsableCandidateScope = { episodesOnly: true };
  if (opts.subscriptionId !== undefined) scope.subscriptionId = opts.subscriptionId;
  if (opts.season !== undefined) scope.season = opts.season;
  const byUnit = new Map<string, UsableEpisodeRef>();
  for (const row of usableCandidates(dramaId, scope)) {
    const season = row.season_number ?? 1;
    const episode = Number(row.episode_number);
    const key = `${season}x${episode}`;
    if (byUnit.has(key)) continue;
    byUnit.set(key, {
      season,
      episode,
      part: row.part === 1 || row.part === 2 ? row.part : null,
      candidateId: row.id,
    });
  }
  return [...byUnit.values()].sort(
    (left, right) => left.season - right.season || left.episode - right.episode,
  );
}

/**
 * Highest usable episode number of a drama (`0` when there is none).
 *
 * `season` narrows to one season (`COALESCE(season_number, 1)`); `subscriptionId`
 * and `sourceId` narrow to one subscription/source, which is how the scheduler
 * compares "this source's latest" with "the library's latest". Date-named
 * variety keys are excluded by the caller (their synthetic keys are not counts).
 */
export function maxUsableEpisode(
  dramaId: number,
  opts: { season?: number | null; subscriptionId?: number; sourceId?: number } = {},
): number {
  const params: (string | number | null)[] = [dramaId];
  const clauses = ['drama_id = ?', USABLE_PREDICATE, 'episode_number IS NOT NULL'];
  if (opts.season !== null && opts.season !== undefined) {
    clauses.push('COALESCE(season_number, 1) = ?');
    params.push(Math.trunc(opts.season));
  }
  if (opts.subscriptionId !== undefined) {
    clauses.push('subscription_id = ?');
    params.push(Math.trunc(opts.subscriptionId));
  }
  if (opts.sourceId !== undefined) {
    clauses.push('source_id = ?');
    params.push(Math.trunc(opts.sourceId));
  }
  const row = get<{ ep: number | null }>(
    `SELECT MAX(episode_number) AS ep FROM candidates WHERE ${clauses.join(' AND ')}`,
    ...params,
  );
  const value = row?.ep;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * Progress projection owner: "how far along is this drama?".
 *
 * Before this module the same question had three answers that could disagree:
 *
 *  - `catalog.archiveProgressByDrama()` — a drama-wide `COUNT(DISTINCT episode_id)`
 *    over **every** `media_files` row (a `verify_state='missing'` row was counted
 *    as archived media), plus `MAX(archived_at)`;
 *  - `catalog.missingByDrama()` and `routes/home.ts` — two hand-written copies of
 *    the same `subscription_missing` JOIN;
 *  - `coverage.coverageFor()` — the only assembly that applies the ADR-0007
 *    availability rule, but it answers a different shape (`WireCoverage`).
 *
 * The persisted `subscription_missing` projection had three write sites too
 * (`scan-run`, `archive`, `catalog.recomputeCoverage`), each recomputing its own
 * coverage before writing. `refreshProgress()` is now the single write entry; the
 * read side is one batched `progressOf()` for the whole list.
 *
 * `availability` keeps the two historical readings apart instead of silently
 * picking one — this module must not change a number any caller sees today:
 *
 *  - `'all'`      — every `media_files` row of the drama counts (the library grid's
 *                   current reading; a row reconciliation flagged `missing` is
 *                   still counted). Product decision, not a default to copy;
 *  - `'usable'`   — only rows that pass ADR-0007 (`units.usableMediaSql`:
 *                   `verify_state NOT IN ('missing', 'conflict')`). The conjunct is
 *                   interpolated from that owner below, never restated here.
 *
 * `progressOf()` defaults to `'usable'`, so a new caller gets the ADR-correct
 * answer without choosing anything. Only one of today's two call sites names a
 * reading: `catalog.listDramas` passes `'all'` because the library card has always
 * counted a `missing` row (changing that is a product decision, not this module's
 * default). `routes/home.ts` takes the default — it reads only `missing`, which
 * comes from `subscription_missing` and is identical under either reading, so
 * passing `'all'` there would imply a choice it does not make.
 *
 * Note that `'usable'` is per *media row*, not per unit: it counts distinct
 * episodes with at least one usable file, while `coverage.have` counts complete
 * units (a split 期 with one segment archived is "have" here, "missing" there).
 */

import { all, get, run, transaction, getDb } from '../db/index.ts';
import { usableMediaSql } from './units.ts';
import { visibleMediaSql } from './media-files.ts';
import { coverageFor } from './coverage.ts';
import type { SubscriptionRow } from './subscriptions.ts';
import { unitKey } from './units.ts';

/** One drama's library-card progress (wire shape lives in `shared/wire.ts`). */
export interface DramaProgress {
  /** Distinct episodes with an archived media row (see `availability`). */
  have: number;
  /** `total_episodes`, or 1 for a movie without one; `null` = unknown. */
  total: number | null;
  /** `subscription_missing` rows of the drama's enabled primary subscriptions. */
  missing: number;
  /** `MAX(archived_at)` of the counted rows; `null` when nothing is archived. */
  latest: string | null;
}

/** Which `media_files` rows count as archived media (see the module comment). */
export type Availability = 'usable' | 'all';

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

/** `total_episodes`, or a single resource for a movie without one. */
function totalOf(row: { total_episodes: number | null; media_type: string | null }): number | null {
  if (typeof row.total_episodes === 'number' && row.total_episodes > 0) return row.total_episodes;
  if (row.media_type === 'movie') return 1;
  return null;
}

/**
 * Progress of the requested dramas, read in three grouped queries (dramas,
 * media, persisted gaps) no matter how many ids are asked for.
 *
 * Every requested id gets an entry; a drama without archived media or gaps reads
 * as `{ have: 0, latest: null, missing: 0 }`.
 */
export function progressOf(
  dramaIds: readonly number[],
  options: { availability?: Availability } = {},
): Map<number, DramaProgress> {
  const availability = options.availability ?? 'usable';
  const ids = [
    ...new Set(
      dramaIds.map((id) => Math.trunc(Number(id))).filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  const progress = new Map<number, DramaProgress>();
  if (ids.length === 0) return progress;

  const marks = placeholders(ids.length);
  const dramaRows = all<{ id: number; total_episodes: number | null; media_type: string | null }>(
    `SELECT id, total_episodes, media_type FROM dramas WHERE id IN (${marks})`,
    ...ids,
  );
  // `'all'` counts every row (the historical library-grid reading); `'usable'`
  // applies ADR-0007. Same aggregate shape either way, so the two readings only
  // differ by the WHERE clause.
  const mediaRows = all<{ drama_id: number; have: number; latest: string | null }>(
    availability === 'usable'
      ? `SELECT m.drama_id AS drama_id, COUNT(DISTINCT m.episode_id) AS have,
                MAX(m.archived_at) AS latest
           FROM media_files m
          WHERE m.drama_id IN (${marks}) AND ${usableMediaSql('m')} AND ${visibleMediaSql('m')}
          GROUP BY m.drama_id`
      : `SELECT drama_id, COUNT(DISTINCT episode_id) AS have, MAX(archived_at) AS latest
           FROM media_files
          WHERE drama_id IN (${marks}) AND ${visibleMediaSql('media_files')}
          GROUP BY drama_id`,
    ...ids,
  );
  // A fallback subscription never carries coverage gaps (`kind = 'primary'`), and
  // a disabled rule is not tracking anything.
  const missingRows = all<{ drama_id: number; n: number }>(
    `SELECT s.drama_id AS drama_id, COUNT(m.episode) AS n
       FROM subscriptions s
       JOIN subscription_missing m ON m.subscription_id = s.id
      WHERE s.enabled = 1 AND s.kind = 'primary' AND s.drama_id IN (${marks})
      GROUP BY s.drama_id`,
    ...ids,
  );

  const mediaById = new Map(mediaRows.map((row) => [Number(row.drama_id), row]));
  const missingById = new Map(missingRows.map((row) => [Number(row.drama_id), Number(row.n)]));
  const totalsById = new Map(dramaRows.map((row) => [Number(row.id), totalOf(row)]));
  for (const id of ids) {
    const media = mediaById.get(id);
    progress.set(id, {
      have: Number(media?.have ?? 0),
      total: totalsById.get(id) ?? null,
      missing: missingById.get(id) ?? 0,
      latest: media?.latest ?? null,
    });
  }
  return progress;
}

/** Reuse the caller's transaction when there is one (node:sqlite has no nesting). */
function atomically<T>(fn: () => T): T {
  return getDb().isTransaction ? fn() : transaction(fn);
}

/** Ordered, de-duplicated `{season, episode}` refs (the table's primary key). */
function uniqueEpisodes(
  values: readonly { season: number; episode: number }[],
): { season: number; episode: number }[] {
  const seen = new Set<string>();
  const result: { season: number; episode: number }[] = [];
  for (const raw of values) {
    const season = Math.trunc(Number(raw?.season));
    const episode = Math.trunc(Number(raw?.episode));
    if (!Number.isFinite(season) || !Number.isFinite(episode)) continue;
    const key = unitKey(season, episode);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ season, episode });
  }
  return result.sort((left, right) => left.season - right.season || left.episode - right.episode);
}

/** Replace the persisted gap projection of one subscription. */
function replaceMissing(
  subscriptionId: number,
  missing: readonly { season: number; episode: number }[],
): void {
  const values = uniqueEpisodes(missing);
  atomically(() => {
    run('DELETE FROM subscription_missing WHERE subscription_id = ?', subscriptionId);
    for (const item of values) {
      run(
        'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
        subscriptionId,
        item.season,
        item.episode,
      );
    }
  });
}

/**
 * The one write entry of the gap projection: recompute coverage of the
 * subscription's drama and persist its missing episodes.
 *
 * `season` defaults to the drama's primary season (what every caller but the
 * explicit `?season=` recompute passes). A subscription that is not `primary`
 * (a per-episode fallback) persists an empty list: fallbacks target explicit
 * episodes and never publish drama coverage.
 */
export function refreshProgress(
  subscriptionId: number,
  options: { season?: number | null } = {},
): void {
  const subscription = get<{ id: number; drama_id: number; kind: string }>(
    'SELECT id, drama_id, kind FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) return;
  if (subscription.kind !== 'primary') {
    replaceMissing(subscription.id, []);
    return;
  }
  const coverage = coverageFor(subscription.drama_id, options.season ?? null);
  replaceMissing(subscription.id, coverage.missingEpisodes);
}

/**
 * The drama's primary subscription row — the single answer to "which rule owns
 * this drama". Oldest row wins (`ORDER BY id ASC LIMIT 1`), which is the order
 * every copy of this query used.
 */
export function primarySubscriptionOf(dramaId: number): SubscriptionRow | null {
  return (
    get<SubscriptionRow>(
      "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
      dramaId,
    ) ?? null
  );
}

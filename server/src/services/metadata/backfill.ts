/**
 * Daily metadata refresh sweep (docs/implementation/metadata-backfill-plan.md,
 * second revision).
 *
 * Drama creation enqueues one enrichment attempt, but after that the stored
 * metadata never changes. Provider data does change (e.g.《嫁金钗》first reported
 * 33 episodes, the wiki page now says 30), so a periodic sweep re-runs the
 * existing enrichment job for every drama whose `metadata_fetched_at` is older
 * than the retry window. Manual edits participate too (user decision): the
 * existing audit note records「覆盖了手动值」when that happens.
 *
 * Finished dramas (`status='completed'`, the UI's「已完结」) are skipped — their
 * metadata does not change anymore — while `paused`/`dropped`/`planned` keep
 * participating; flipping a drama back to「追更中」makes it due again.
 *
 * `force: true` is mandatory: the provider success cache lives 30 days, and
 * without bypassing it a daily refresh would just re-read the stale cached
 * payload instead of seeing the provider's new values.
 *
 * The retry anchor is the existing `metadata_fetched_at` column (success and
 * failure both update it), so a drama is retried at most once per
 * `METADATA_BACKFILL_RETRY_HOURS` (default 24h) — no schema change is needed.
 */

import { all } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { isMaintenanceActive } from '../task-queue.ts';
import { getMetadataDeps } from './deps.ts';
import { enqueueDramaMetadata } from './queue.ts';

export interface MetadataRefreshSweepResult {
  /** 本轮 SQL 命中的到期剧集数（已按 batch 截断）。 */
  candidates: number;
  /** 实际调用 enqueueDramaMetadata 的剧集数。 */
  scheduled: number;
  /** 因开关/维护/batch 之外原因未排队的数量（candidates - scheduled，正常为 0）。 */
  skipped: number;
  dramaIds: number[];
}

const HOUR_MS = 60 * 60 * 1000;

const DEFAULT_INTERVAL_SECONDS = 600;
const DEFAULT_RETRY_HOURS = 24;
const DEFAULT_BATCH = 3;

/** Same convention as `services/scheduler.ts`: read at call time, clamp, fallback. */
function clampEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Opt-out only: any explicit "off" value disables the timer. */
function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** `METADATA_BACKFILL_ENABLED` (default true). */
export function metadataBackfillEnabled(): boolean {
  return envBool('METADATA_BACKFILL_ENABLED', true);
}

/** `METADATA_BACKFILL_INTERVAL_SECONDS` (default 600, clamp 60..86400) in ms. */
export function metadataBackfillIntervalMs(): number {
  return clampEnvInt('METADATA_BACKFILL_INTERVAL_SECONDS', DEFAULT_INTERVAL_SECONDS, 60, 86_400) * 1000;
}

/** `METADATA_BACKFILL_RETRY_HOURS` (default 24, clamp 1..720) in ms. */
export function metadataBackfillRetryMs(): number {
  return clampEnvInt('METADATA_BACKFILL_RETRY_HOURS', DEFAULT_RETRY_HOURS, 1, 720) * HOUR_MS;
}

/** `METADATA_BACKFILL_BATCH` (default 3, clamp 1..20). */
export function metadataBackfillBatchSize(): number {
  return clampEnvInt('METADATA_BACKFILL_BATCH', DEFAULT_BATCH, 1, 20);
}

/**
 * Due = not finished and (never enriched (`metadata_fetched_at` NULL) or last
 * attempt older than the retry window). `status='completed'`（界面「已完结」)
 * is skipped; `paused`/`dropped`/`planned` still participate. No field/poster/
 * provider filter otherwise: manual rows are included too (the refresh audit
 * note records the overwrite).
 */
const DUE_DRAMAS_SQL = `
  SELECT d.id AS id
    FROM dramas d
   WHERE COALESCE(d.status, '') <> 'completed'
     AND (d.metadata_fetched_at IS NULL OR d.metadata_fetched_at <= ?)
   ORDER BY CASE WHEN d.metadata_fetched_at IS NULL THEN 0 ELSE 1 END,
            d.metadata_fetched_at ASC,
            d.id ASC
   LIMIT ?`;

const EMPTY_RESULT: MetadataRefreshSweepResult = {
  candidates: 0,
  scheduled: 0,
  skipped: 0,
  dramaIds: [],
};

/**
 * One sweep pass: enqueue a forced refresh for every due drama. Never awaits the
 * network jobs (the worker tick must stay responsive) and never throws for a
 * single drama.
 */
export function refreshDueDramaMetadata(options: {
  now?: Date;
  max?: number;
  retryAfterMs?: number;
} = {}): MetadataRefreshSweepResult {
  if (!metadataBackfillEnabled()) return { ...EMPTY_RESULT, dramaIds: [] };
  if (!getMetadataDeps().autoEnrich()) return { ...EMPTY_RESULT, dramaIds: [] };
  if (isMaintenanceActive()) return { ...EMPTY_RESULT, dramaIds: [] };

  const now = options.now ?? new Date();
  const requestedRetry = options.retryAfterMs ?? metadataBackfillRetryMs();
  const retryAfterMs = Number.isFinite(requestedRetry) ? Math.max(0, Math.trunc(requestedRetry)) : 0;
  const requestedBatch = options.max === undefined ? metadataBackfillBatchSize() : options.max;
  const batch =
    Number.isFinite(requestedBatch) && requestedBatch >= 1 ? Math.trunc(requestedBatch) : 1;
  const cutoff = new Date(now.getTime() - retryAfterMs).toISOString();

  const rows = all<{ id: number }>(DUE_DRAMAS_SQL, cutoff, batch);
  const dramaIds = rows.map((row) => Number(row.id));
  let scheduled = 0;
  for (const dramaId of dramaIds) {
    try {
      // `force` bypasses the 30-day provider success cache so the sweep sees
      // provider updates; queue only, so the tick never blocks on the network.
      void enqueueDramaMetadata(dramaId, { force: true }).catch(() => undefined);
      scheduled += 1;
    } catch {
      // A single drama must never abort the sweep (timer keeps its cadence).
    }
  }

  const result: MetadataRefreshSweepResult = {
    candidates: dramaIds.length,
    scheduled,
    skipped: dramaIds.length - scheduled,
    dramaIds,
  };

  if (result.scheduled > 0) {
    recordEvent({
      category: 'metadata',
      message: `每日元数据重抓：发现 ${result.candidates} 部剧集到期，已排队 ${result.scheduled} 部`,
      data: {
        dramaIds: result.dramaIds,
        retryAfterHours: retryAfterMs / HOUR_MS,
        batch,
      },
    });
  }
  return result;
}

import { registerTickHandler } from './registry.ts';
import { runMetadataMaintenance } from '../services/metadata/index.ts';
import {
  metadataBackfillIntervalMs,
  refreshDueDramaMetadata,
} from '../services/metadata/backfill.ts';

/**
 * Metadata maintenance tick (task-24): drops expired `metadata_cache` rows and
 * releases the shared Chromium after inactivity. Throttled and never blocks
 * startup — cache maintenance is best-effort housekeeping.
 *
 * The same handler also runs the daily metadata refresh sweep
 * (docs/implementation/metadata-backfill-plan.md): every
 * `METADATA_BACKFILL_INTERVAL_SECONDS` (default 10 min) it force-refreshes the
 * dramas whose last attempt is older than the retry window. The sweep only
 * queues jobs — it never awaits the provider budget, so the shared tick pump
 * (download/schedule) keeps moving.
 */

let lastMaintenanceAt = 0;
let lastSweepAt = 0;
const MAINTENANCE_INTERVAL_MS = 60_000;

registerTickHandler('metadata-maintenance', async () => {
  const now = Date.now();
  if (now - lastMaintenanceAt >= MAINTENANCE_INTERVAL_MS) {
    lastMaintenanceAt = now;
    await runMetadataMaintenance();
  }
  if (now - lastSweepAt >= metadataBackfillIntervalMs()) {
    lastSweepAt = now;
    try {
      refreshDueDramaMetadata();
    } catch {
      // The sweep is best-effort: a scan failure must not fail the worker tick.
    }
  }
});

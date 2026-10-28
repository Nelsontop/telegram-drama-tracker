import { registerTickHandler } from './registry.ts';
import { runMetadataMaintenance } from '../services/metadata/index.ts';

/**
 * Metadata maintenance tick (task-24): drops expired `metadata_cache` rows and
 * releases the shared Chromium after inactivity. Throttled and never blocks
 * startup — cache maintenance is best-effort housekeeping.
 */

let lastMaintenanceAt = 0;
const MAINTENANCE_INTERVAL_MS = 60_000;

registerTickHandler('metadata-maintenance', async () => {
  const now = Date.now();
  if (now - lastMaintenanceAt < MAINTENANCE_INTERVAL_MS) return;
  lastMaintenanceAt = now;
  await runMetadataMaintenance();
});

import { registerTickHandler } from './registry.ts';
import { getRuntime } from '../runtime.ts';
import {
  ensureStartupReconcile,
  promoteWaitingTasks,
  reclaimExpiredLeases,
} from '../services/reconcile.ts';
import { claimAndProcessOne } from '../services/download.ts';
import { isMaintenanceActive } from '../services/task-queue.ts';

/**
 * Download worker tick (contract §5 worker). Registration happens at import
 * time so `workers/registry.ts` autoloads it without touching index.ts.
 *
 * Order matters:
 *  1. startup reconciliation (once per process/database);
 *  2. reclaim expired leases (crash recovery);
 *  3. promote waiting tasks whose blocker cleared;
 *  4. claim and fully process one task (single execution path).
 */
const LEASE_MS = 60_000;

async function tick(): Promise<void> {
  // VS09 backup/restore maintenance: no claiming and no state changes. The
  // marker lives in settings, so the next tick after the backup resumes
  // automatically without a restart.
  if (isMaintenanceActive()) return;
  const runtime = getRuntime();
  await ensureStartupReconcile();
  const now = new Date();
  await reclaimExpiredLeases(now);
  await promoteWaitingTasks({ owner: runtime.workerLeaseOwner, leaseMs: LEASE_MS, now });
  await claimAndProcessOne({
    owner: runtime.workerLeaseOwner,
    leaseMs: LEASE_MS,
    now: () => new Date(),
  });
}

registerTickHandler('download', tick);

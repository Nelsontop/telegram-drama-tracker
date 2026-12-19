/**
 * Maintenance marker — the single owner of the `maintenance_state` row.
 *
 * While active, workers must not claim tasks or change task state. Backup and
 * restore write the marker here; workers, scheduler, watchdog and media-merge
 * ask `isMaintenanceActive()` from this module. Keeping the marker here (a leaf
 * over `db`) lets task-queue read it without importing `backup.ts` (which
 * imports task-queue), so the old duplicated SQL is gone.
 */

import { getDb } from '../db/index.ts';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../lib/util.ts';

export interface MaintenanceState {
  active: boolean;
  reason: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

export function getMaintenanceState(): MaintenanceState {
  const row = getDb()
    .prepare('SELECT active, reason, started_at, updated_at FROM maintenance_state WHERE id = 1')
    .get() as
    | { active: number; reason: string | null; started_at: string | null; updated_at: string | null }
    | undefined;
  if (!row) {
    return { active: false, reason: null, startedAt: null, updatedAt: null };
  }
  return {
    active: Number(row.active) === 1,
    reason: row.reason,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

/** Worker/scheduler integration point: skip claiming while this is true. */
export function isMaintenanceActive(): boolean {
  return getMaintenanceState().active;
}

/** Write the marker; `startedAt` is kept from the previous run while active. */
export function setMaintenanceState(active: boolean, reason: string | null): MaintenanceState {
  const previous = getMaintenanceState();
  const now = nowIso();
  const next: MaintenanceState = {
    active,
    reason,
    startedAt: active ? now : previous.startedAt,
    updatedAt: now,
  };
  getDb()
    .prepare(
      `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         active = excluded.active,
         reason = excluded.reason,
         started_at = excluded.started_at,
         updated_at = excluded.updated_at`,
    )
    .run(next.active ? 1 : 0, next.reason, next.startedAt, next.updatedAt);
  return next;
}

/**
 * Remove the run-scoped marker from a backup snapshot file (opened outside the
 * live DB): a restored instance must not believe a backup is still running.
 */
export function clearMaintenanceStateInSnapshot(snapshotPath: string): void {
  const snapshot = new DatabaseSync(snapshotPath);
  try {
    snapshot.exec('PRAGMA journal_mode = DELETE');
    snapshot.prepare('DELETE FROM maintenance_state').run();
  } finally {
    snapshot.close();
  }
}

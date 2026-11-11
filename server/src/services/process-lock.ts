/**
 * Single-instance lock (database-backed, survives port/container changes).
 *
 * The lock row lives in `instance_lock` (id = 1) so two processes sharing one
 * data directory cannot both download, archive or reply. Notifications about a
 * conflict/startup failure stay in `alerts.ts`: this module owns the lock and
 * only records an `events` row on takeover.
 */

import { hostname } from 'node:os';
import { get, getDb, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { newId } from '../lib/util.ts';

export const INSTANCE_LOCK_HEARTBEAT_MS = 30_000;
export const INSTANCE_LOCK_TTL_MS = 90_000;

export interface InstanceLockInfo {
  ownerId: string;
  pid: number;
  hostname: string;
  startedAt: string;
  heartbeatAt: string;
}

export interface AcquireInstanceLockOptions {
  now?: () => Date;
  ttlMs?: number;
  ownerId?: string;
}

export interface AcquireInstanceLockResult {
  acquired: boolean;
  ownerId?: string;
  tookOver?: boolean;
  /** Why a stale lock was taken over (test/diagnostics aid). */
  reason?: 'holder_pid_dead' | 'heartbeat_expired';
  current?: InstanceLockInfo;
}

interface InstanceLockDbRow {
  owner_id: string;
  pid: number;
  hostname: string;
  started_at: string;
  heartbeat_at: string;
}

function toLockInfo(row: InstanceLockDbRow): InstanceLockInfo {
  return {
    ownerId: row.owner_id,
    pid: Number(row.pid),
    hostname: row.hostname,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
  };
}

/**
 * Liveness probe for a lock holder on this host.
 *
 * `process.kill(pid, 0)` throws ESRCH only when the PID does not exist. EPERM
 * means it exists but we may not signal it, and anything else is treated
 * conservatively as alive. Invalid PIDs are "unknown" and never trigger a
 * takeover.
 */
function isHolderProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Acquire the single-instance lock. A fresh heartbeat means another process
 * owns the data directory: the caller must fail startup and must not run
 * workers. Takeover is allowed when either:
 *  - the heartbeat is stale (TTL expired), or
 *  - the holder is on this host and its PID no longer exists (crashed or was
 *    force-killed without running shutdown handlers).
 * A different hostname always waits for the TTL: a shared data directory may be
 * mounted in another container where a local PID says nothing.
 */
export function acquireInstanceLock(
  options: AcquireInstanceLockOptions = {},
): AcquireInstanceLockResult {
  const db = getDb();
  const now = options.now?.() ?? new Date();
  const ttlMs = options.ttlMs ?? INSTANCE_LOCK_TTL_MS;
  const currentHost = hostname();
  const ownerId = options.ownerId ?? `${currentHost}:${process.pid}:${newId()}`;
  const timestamp = now.toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare('SELECT * FROM instance_lock WHERE id = 1')
      .get() as InstanceLockDbRow | undefined;
    if (!row) {
      db.prepare(
        `INSERT INTO instance_lock (id, owner_id, pid, hostname, started_at, heartbeat_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
      ).run(ownerId, process.pid, currentHost, timestamp, timestamp);
      db.exec('COMMIT');
      return { acquired: true, ownerId, tookOver: false };
    }
    const heartbeatMs = Date.parse(row.heartbeat_at);
    const fresh = Number.isFinite(heartbeatMs) && now.getTime() - heartbeatMs < ttlMs;
    let reason: 'holder_pid_dead' | 'heartbeat_expired';
    if (fresh) {
      const holderPid = Number(row.pid);
      const holderDead = row.hostname === currentHost && !isHolderProcessAlive(holderPid);
      if (!holderDead) {
        db.exec('ROLLBACK');
        return { acquired: false, current: toLockInfo(row) };
      }
      reason = 'holder_pid_dead';
    } else {
      reason = 'heartbeat_expired';
    }
    db.prepare(
      `UPDATE instance_lock
          SET owner_id = ?, pid = ?, hostname = ?, started_at = ?, heartbeat_at = ?
        WHERE id = 1`,
    ).run(ownerId, process.pid, currentHost, timestamp, timestamp);
    db.exec('COMMIT');
    recordEvent({
      severity: 'warning',
      category: 'instance.lock_takeover',
      message:
        reason === 'holder_pid_dead'
          ? `实例锁持有进程已不存在（PID ${Number(row.pid)}），PID ${process.pid} 已接管`
          : `实例锁心跳已过期，PID ${process.pid} 已接管`,
      data: {
        reason,
        previousOwner: row.owner_id,
        previousPid: Number(row.pid),
        previousHost: row.hostname,
        previousHeartbeatAt: row.heartbeat_at,
      },
    });
    return { acquired: true, ownerId, tookOver: true, reason };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }
}

export function getInstanceLock(): InstanceLockInfo | null {
  const row = get<InstanceLockDbRow>('SELECT * FROM instance_lock WHERE id = 1');
  return row ? toLockInfo(row) : null;
}

/** Refresh the heartbeat only when this process still owns the lock. */
export function heartbeatInstanceLock(ownerId: string, now: Date = new Date()): boolean {
  const result = run(
    'UPDATE instance_lock SET heartbeat_at = ? WHERE id = 1 AND owner_id = ?',
    now.toISOString(),
    ownerId,
  );
  return result.changes > 0;
}

export function releaseInstanceLock(ownerId: string): void {
  run('DELETE FROM instance_lock WHERE id = 1 AND owner_id = ?', ownerId);
}

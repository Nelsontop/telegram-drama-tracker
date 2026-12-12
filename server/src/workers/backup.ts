/**
 * Daily automatic backup (gap-review R1) + the oneshot entry point for
 * `deploy/systemd/drama-backup.service`.
 *
 * Why this exists: `POST /api/backup` was the only trigger, so a box that never
 * clicked it had **zero** backups — the one failure mode this system cannot
 * recover from. This worker owns the unattended path:
 *
 *  1. **Opt-in.** `APP_BACKUP_ENABLED` (default off). A disabled instance must
 *     cost nothing: no directory, no `backups` row, no event. The slot still
 *     ticks (registry cadence), it just returns `disabled` before any IO.
 *  2. **Once per day, after the configured local time** (`APP_BACKUP_HOUR` /
 *     `APP_BACKUP_MINUTE`, default 04:30). "Already done today" is read from the
 *     database (`backups.created_at` of the newest completed row), not from
 *     memory, so a restart at 06:00 does not back up a second time. The module
 *     level `inFlight` flag closes the re-entrancy window `runTickOnce()` leaves
 *     open (it deliberately ignores the slot `inFlight`), and `createBackup()`
 *     itself refuses a second concurrent run through the maintenance marker.
 *  3. **Verify every automatic backup** with the existing `verifyBackup()`.
 *     A hash mismatch means the new snapshot is untrustworthy, so the result is
 *     reported as `degraded`, an event is written, and **retention pruning is
 *     skipped** — deleting an old backup to make room for a broken one is how a
 *     single bad run becomes total data loss.
 *  4. **Retention** (`APP_BACKUP_RETENTION`, default 7) by `created_at`, newest
 *     always kept (`services/backup.ts#pruneBackups` refuses to touch anything
 *     outside the managed directory).
 *  5. **Same-device warning.** A backup next to the database shares its failure
 *     domain; `st_dev` equality is recorded on the result and as an event, and
 *     never blocks the run.
 *
 * Everything is dependency-injectable (`BackupTickDeps`) so the schedule, the
 * pruning-skip and the same-device paths are testable with an injected `now` and
 * a tampered manifest — no waiting for 04:30.
 *
 * The file is also a CLI (`node server/src/workers/backup.ts`), which is what the
 * systemd timer runs; the `invokedAsScript()` guard below keeps that branch inert
 * when `workers/registry.ts` autoloads the module.
 */

import path from 'node:path';
import {
  BACKUP_DEFAULTS,
  backupSettings,
  clampInt,
  loadConfig,
  type BackupSettings,
} from '../config.ts';
import { closeDb, get, initDb, isDbInitialized } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { getConfig, initRuntime } from '../runtime.ts';
import {
  backupDirectory,
  createBackup,
  detectBackupSameDevice,
  pruneBackups,
  verifyBackup,
  type BackupDeviceProbe,
  type BackupDTO,
  type BackupPruneResult,
  type BackupVerifyResult,
} from '../services/backup.ts';
import { registerTickHandler } from './registry.ts';

export const BACKUP_WORKER_NAME = 'backup';

/** After a failed attempt, wait this long before the slot tries again. */
export const BACKUP_FAILURE_BACKOFF_MS = 15 * 60 * 1000;

/** Local `YYYY-MM-DD` of a date, the unit the "once per day" rule works in. */
export function localDateKey(date: Date): string | null {
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type BackupGateReason = 'due' | 'before_scheduled_time' | 'already_today';

export interface BackupGate {
  due: boolean;
  reason: BackupGateReason;
}

/** `true` when `lastSuccessAt` falls on the same **local** calendar day as `now`. */
export function hasBackupForLocalDay(lastSuccessAt: string | null, now: Date): boolean {
  if (lastSuccessAt === null || lastSuccessAt === '') return false;
  const lastKey = localDateKey(new Date(lastSuccessAt));
  const nowKey = localDateKey(now);
  return lastKey !== null && nowKey !== null && lastKey === nowKey;
}

/**
 * The whole schedule as one pure function: local wall clock `>= hour:minute` and
 * no completed backup carrying today's local date.
 *
 * A manual backup at 02:00 therefore satisfies 04:30 as well — "the snapshot for
 * today exists" is the property that matters, not which trigger produced it.
 * `lastSuccessAt` is a UTC ISO-8601 timestamp (`nowIso()`); the comparison is
 * done in local dates on both sides, so it is timezone-safe.
 */
export function shouldRunDailyBackup(options: {
  now: Date;
  hour: number;
  minute: number;
  lastSuccessAt: string | null;
}): BackupGate {
  const scheduledMinutes = options.hour * 60 + options.minute;
  const nowMinutes = options.now.getHours() * 60 + options.now.getMinutes();
  if (nowMinutes < scheduledMinutes) {
    return { due: false, reason: 'before_scheduled_time' };
  }
  if (hasBackupForLocalDay(options.lastSuccessAt, options.now)) {
    return { due: false, reason: 'already_today' };
  }
  return { due: true, reason: 'due' };
}

export type BackupTickReason =
  | 'disabled'
  | 'no_db'
  | 'busy'
  | 'backoff'
  | 'not_due'
  | 'already_today'
  | 'backed_up'
  | 'duplicate'
  | 'degraded'
  | 'failed';

export interface BackupTickResult {
  /** `true` when this tick actually ran `createBackup()`. */
  ran: boolean;
  reason: BackupTickReason;
  enabled: boolean;
  /** `true` when the daily gate said "go" (regardless of the outcome). */
  due: boolean;
  backupId: number | null;
  duplicate: boolean;
  /** `null` when no verification ran (create failed, or verify threw). */
  verifyOk: boolean | null;
  /** Verification failed or could not run → pruning skipped. */
  degraded: boolean;
  sameDevice: boolean;
  /** Backup directories removed by retention during this tick. */
  pruned: string[];
  error: string | null;
}

export interface BackupTickDeps {
  now?: Date;
  /** Override the config switch (tests / CLI). */
  enabled?: boolean;
  /**
   * Ignore the hour-of-day gate (manual `systemctl --user start`). The
   * "today's backup exists" marker still applies: one backup per day.
   */
  force?: boolean;
  retention?: number;
  hour?: number;
  minute?: number;
  retryBackoffMs?: number;
  createBackup?: (options: { notes?: string | null }) => Promise<{
    backup: BackupDTO;
    duplicate: boolean;
  }>;
  verifyBackup?: (id: number) => Promise<BackupVerifyResult>;
  pruneBackups?: (options: { retention: number; root: string }) => Promise<BackupPruneResult>;
  detectSameDevice?: () => Promise<BackupDeviceProbe>;
  /** Newest completed backup timestamp; defaults to a `backups` query. */
  lastSuccessAt?: () => string | null;
}

/** Re-entrancy guard: `runTickOnce()` may call this while the slot is running. */
let inFlight = false;
/** Failure backoff, so a broken disk is not retried on every tick. */
let nextAttemptAt = 0;

/** Test hook: forget the in-process guard and the failure backoff. */
export function resetBackupSchedulerForTests(): void {
  inFlight = false;
  nextAttemptAt = 0;
}

/** `created_at` of the newest completed backup, or `null`. */
export function newestCompletedBackupAt(): string | null {
  if (!isDbInitialized()) return null;
  const row = get<{ created_at: string }>(
    "SELECT created_at FROM backups WHERE state = 'completed' ORDER BY created_at DESC, id DESC LIMIT 1",
  );
  return row?.created_at ?? null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Resolved backup settings, or `null` before `initRuntime()` (nothing can run yet). */
function currentSettings(): BackupSettings | null {
  try {
    return backupSettings(getConfig());
  } catch {
    return null;
  }
}

function baseResult(enabled: boolean): BackupTickResult {
  return {
    ran: false,
    reason: 'disabled',
    enabled,
    due: false,
    backupId: null,
    duplicate: false,
    verifyOk: null,
    degraded: false,
    sameDevice: false,
    pruned: [],
    error: null,
  };
}

function failedProbe(error: unknown): BackupDeviceProbe {
  let dataDir = '';
  try {
    dataDir = getConfig().dataDir;
  } catch {
    dataDir = '';
  }
  return {
    sameDevice: false,
    backupDir: dataDir === '' ? '' : path.join(dataDir, 'backups'),
    databasePath: dataDir === '' ? '' : path.join(dataDir, 'app.db'),
    backupDevice: null,
    databaseDevice: null,
    reason: `probe_failed: ${describeError(error)}`,
  };
}

/**
 * Run at most one daily backup, then verify, warn and prune it.
 *
 * Order of decisions (each one exits before any IO): no runtime/db → disabled →
 * in flight → backoff → daily gate → already-today.
 */
export async function runBackupTick(deps: BackupTickDeps = {}): Promise<BackupTickResult> {
  const settings = currentSettings();
  const enabled = deps.enabled ?? settings?.enabled ?? false;
  const result = baseResult(enabled);
  if (!settings) return { ...result, reason: 'no_db' };
  if (!enabled) return result;
  if (!isDbInitialized()) return { ...result, reason: 'no_db' };
  if (inFlight) return { ...result, reason: 'busy' };

  const now = deps.now ?? new Date();
  const force = deps.force === true;
  const retryBackoffMs = Math.max(0, deps.retryBackoffMs ?? BACKUP_FAILURE_BACKOFF_MS);
  if (!force && now.getTime() < nextAttemptAt) {
    return { ...result, reason: 'backoff' };
  }

  const hour = clampInt(deps.hour ?? settings.hour, 0, 23);
  const minute = clampInt(deps.minute ?? settings.minute, 0, 59);
  // Cheap hour gate first: before `h:mm` there is nothing to decide, so the once
  // per-tick `backups` read (synchronous `node:sqlite`) never happens overnight.
  if (!force) {
    const hourGate = shouldRunDailyBackup({ now, hour, minute, lastSuccessAt: null });
    if (hourGate.reason === 'before_scheduled_time') return { ...result, reason: 'not_due' };
  }
  const lastSuccessAt = deps.lastSuccessAt ? deps.lastSuccessAt() : newestCompletedBackupAt();
  const gate = shouldRunDailyBackup({ now, hour, minute, lastSuccessAt });
  // "One backup per day" is absolute: `force` only skips the hour-of-day gate,
  // so a manual `systemctl --user start` at 02:00 cannot add a second snapshot
  // after today's run already finished. `POST /api/backup` stays the explicit
  // "back up right now, again" path.
  if (gate.reason === 'already_today' || hasBackupForLocalDay(lastSuccessAt, now)) {
    return { ...result, reason: 'already_today' };
  }
  if (!gate.due && !force) return { ...result, reason: 'not_due' };

  inFlight = true;
  try {
    const create = deps.createBackup ?? createBackup;
    let created: { backup: BackupDTO; duplicate: boolean };
    try {
      created = await create({ notes: 'daily automatic backup' });
    } catch (error) {
      const message = describeError(error);
      nextAttemptAt = now.getTime() + retryBackoffMs;
      recordEvent({
        severity: 'error',
        category: 'backup',
        refType: 'backup',
        refId: null,
        message: `backup.auto.failed：自动备份失败：${message}`,
        data: { reason: 'create_failed', error: message, scheduledFor: `${hour}:${minute}` },
      });
      return { ...result, ran: true, due: true, reason: 'failed', error: message };
    }

    const backupId = created.backup.id;
    const verify = deps.verifyBackup ?? verifyBackup;
    let verifyResult: BackupVerifyResult | null = null;
    let verifyError: string | null = null;
    try {
      verifyResult = await verify(backupId);
    } catch (error) {
      verifyError = describeError(error);
    }
    const verifyOk = verifyResult?.ok === true;
    const degraded = !verifyOk;

    let probe: BackupDeviceProbe;
    try {
      probe = await (deps.detectSameDevice ?? (() => detectBackupSameDevice()))();
    } catch (error) {
      probe = failedProbe(error);
    }

    recordEvent({
      severity: 'info',
      category: 'backup',
      refType: 'backup',
      refId: backupId,
      message: `backup.auto.completed：每日备份完成（校验${verifyOk ? '通过' : '未通过'}）`,
      data: {
        path: created.backup.path,
        sizeBytes: created.backup.sizeBytes,
        duplicate: created.duplicate,
        verifyOk,
        sameDevice: probe.sameDevice,
        backupDir: probe.backupDir,
      },
    });

    if (degraded) {
      recordEvent({
        severity: 'warning',
        category: 'backup',
        refType: 'backup',
        refId: backupId,
        message: 'backup.auto.verify_failed：自动备份校验未通过，已停止清理旧备份',
        data: {
          path: created.backup.path,
          verifyOk: false,
          verifyError,
          mismatches: verifyResult?.mismatches ?? [],
          missing: verifyResult?.missing ?? [],
          retainedOldBackups: true,
        },
      });
    }

    if (probe.sameDevice) {
      recordEvent({
        severity: 'warning',
        category: 'backup',
        refType: 'backup',
        refId: backupId,
        message: 'backup.auto.same_device：备份目录与业务库在同一设备，盘损会同时丢失两份',
        data: {
          backupDir: probe.backupDir,
          databasePath: probe.databasePath,
          device: probe.backupDevice,
        },
      });
    }

    let pruned: string[] = [];
    if (!degraded) {
      const prune = deps.pruneBackups ?? pruneBackups;
      const retention = Math.max(
        1,
        Math.trunc(deps.retention ?? settings.retention ?? BACKUP_DEFAULTS.retention),
      );
      let pruneResult: BackupPruneResult;
      try {
        pruneResult = await prune({ retention, root: backupDirectory() });
      } catch (error) {
        pruneResult = {
          retention,
          kept: [],
          deleted: [],
          skipped: [{ id: -1, path: backupDirectory(), reason: describeError(error) }],
          orphansRemoved: [],
        };
      }
      pruned = pruneResult.deleted.map((entry) => entry.path);
      if (pruneResult.deleted.length > 0 || pruneResult.orphansRemoved.length > 0) {
        // Orphans are crashed runs from before slice 11: no row, no manifest,
        // older than the retention window. Reported on the same event so an
        // operator can see the reclaim in one place.
        const orphanNote =
          pruneResult.orphansRemoved.length > 0
            ? `，清理未登记孤儿目录 ${pruneResult.orphansRemoved.length} 个`
            : '';
        recordEvent({
          severity: 'info',
          category: 'backup',
          refType: 'backup',
          refId: backupId,
          message: `backup.auto.retention：保留 ${pruneResult.retention} 份，删除最旧 ${pruneResult.deleted.length} 份${orphanNote}`,
          data: {
            retention: pruneResult.retention,
            deleted: pruneResult.deleted,
            skipped: pruneResult.skipped,
            orphansRemoved: pruneResult.orphansRemoved,
          },
        });
      }
    }

    return {
      ...result,
      ran: true,
      due: true,
      reason: degraded ? 'degraded' : created.duplicate ? 'duplicate' : 'backed_up',
      backupId,
      duplicate: created.duplicate,
      verifyOk,
      degraded,
      sameDevice: probe.sameDevice,
      pruned,
    };
  } finally {
    inFlight = false;
  }
}

registerTickHandler(BACKUP_WORKER_NAME, async () => {
  await runBackupTick();
});

/* ------------------------------------------------------------------ */
/* systemd oneshot entry point                                        */
/* ------------------------------------------------------------------ */

/**
 * One run in a short-lived process (`deploy/systemd/drama-backup.service`).
 *
 * `force` skips only the hour-of-day gate: the systemd timer already decided the
 * time, while the "today's backup exists" marker still makes a second invocation
 * (worker + timer both enabled, or a manual `systemctl --user start`) a no-op.
 */
export async function runBackupCli(options: { now?: Date } = {}): Promise<BackupTickResult> {
  const config = loadConfig();
  await initRuntime(config);
  if (!isDbInitialized()) initDb(path.join(config.dataDir, 'app.db'));
  try {
    return await runBackupTick({ force: true, now: options.now });
  } finally {
    closeDb();
  }
}

/** `true` when this module is the process entry (`node server/src/workers/backup.ts`). */
function invokedAsScript(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(import.meta.filename);
  } catch {
    return false;
  }
}

if (invokedAsScript()) {
  const result = await runBackupCli();
  process.stdout.write(`${JSON.stringify({ event: 'backup.cli', ...result })}\n`);
  // A degraded snapshot is a real incident: let systemd mark the unit failed.
  process.exitCode = result.reason === 'failed' || result.degraded ? 1 : 0;
}

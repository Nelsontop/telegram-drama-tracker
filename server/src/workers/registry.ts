import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { reportIncident } from '../services/incident.ts';

export type TickHandler = () => Promise<void>;

/** Per-handler scheduling options (additive: existing call sites stay valid). */
export interface TickHandlerOptions {
  /**
   * Cadence of this handler's own slot. Omitted = the interval passed to
   * `startWorkerLoop()`, i.e. exactly the cadence every handler had while a
   * single pump drove all of them.
   */
  everyMs?: number;
}

/**
 * One handler plus its own schedule.
 *
 * The old loop ran every handler inside one `runTickOnce()` pass and skipped the
 * whole pass while `pumping` was set, so a handler that *waited* on the network
 * (a scheduler scan: up to 5 subscriptions × paginated adapter reads) starved
 * download / merge / watchdog / metadata / traffic-alert for its entire
 * duration. Each handler now owns a slot: same cadence, and a handler waiting on
 * IO only delays itself.
 *
 * That is a statement about **waiting**, not about synchronous work: a long
 * synchronous stretch (a wide `node:sqlite` query, file hashing) still blocks
 * the whole event loop — every other slot *and* the HTTP server.
 * `startWorkerLoop`'s doc spells out the boundary and how to observe it.
 *
 * `inFlight` is the one mutex that remains: a single handler must never overlap
 * itself (the scheduler mutates its cursor/tasks in steps that assume it is the
 * only scheduler, and the download tick's own `inFlight` guard is one statement
 * deep). Different handlers *may* overlap: every cross-handler write path is
 * fenced (see the concurrency note on `pumpSlot`).
 */
interface HandlerSlot {
  name: string;
  run: TickHandler;
  /** `null` = inherit the loop interval. */
  everyMs: number | null;
  /** Epoch-ms of the next allowed run. */
  nextDueAt: number;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const slots: HandlerSlot[] = [];
const workersDir = path.join(import.meta.dirname);

/**
 * Heartbeat cadence. The dev finalizer treats a heartbeat older than 60s as a
 * dead process, but a healthy worker can legitimately spend longer than that
 * inside one pass (multi-GB download, ffmpeg merge, source scan). The liveness
 * interval below keeps `lastTickAt` fresh while such work is still in flight;
 * a genuinely wedged process is caught by the `/api/health` HTTP probe, not by
 * this timestamp.
 *
 * This timer is **unconditional** and predates the per-handler slots: it is the
 * primary liveness source, and neither loop shape (one pump or N slots) can
 * stall it. `runTickOnce()` and every finished slot additionally touch the same
 * timestamp (`pumpSlot`), so a reader can tell "a handler really completed"
 * from "the process is still running". Neither signal detects a process wedged
 * *inside* one handler — that stays the HTTP probe's job, exactly as before.
 */
const HEARTBEAT_INTERVAL_MS = 15_000;

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatIntervalOverrideMs: number | null = null;
let running = false;
/** Loop interval (`startWorkerLoop`); the default cadence of every slot. */
let loopIntervalMs: number = 1_000;
let loaded = false;
/** Last time the worker process proved it was alive (health heartbeat). */
let lastTickAt: string | null = null;

/** Worker modules call this at import time (see server/src/workers/*.ts). */
export function registerTickHandler(
  name: string,
  run: TickHandler,
  options: TickHandlerOptions = {},
): void {
  if (slots.some((slot) => slot.name === name)) return;
  const slot: HandlerSlot = {
    name,
    run,
    everyMs: options.everyMs ?? null,
    nextDueAt: 0,
    inFlight: false,
    timer: null,
  };
  slots.push(slot);
  // A handler registered after the loop started (a late import, a test) joins
  // the schedule with a full interval, exactly like the old pump would have
  // picked it up on its next pass.
  if (running) scheduleSlot(slot, Date.now() + slotIntervalMs(slot));
}

export async function autoloadWorkers(): Promise<void> {
  if (loaded) return;
  loaded = true;
  const files = readdirSync(workersDir)
    .filter((file) => file.endsWith('.ts') && file !== 'registry.ts' && file !== 'index.ts')
    .sort();
  for (const file of files) {
    await import(pathToFileURL(path.join(workersDir, file)).href);
  }
}

/** Mark the worker process as alive (health heartbeat / dev finalizer gate). */
export function touchWorkerHeartbeat(): void {
  lastTickAt = new Date().toISOString();
}

/**
 * One serial pass over every handler, in registration order.
 *
 * **Semantics are frozen** (tests 72/73 depend on it): each handler is awaited
 * once, a throw is reported as one incident and does not stop the pass, and the
 * pass ends with the same heartbeat touch it always had (pre-existing, not what
 * keeps `lastTickAt` fresh — the liveness timer above does that).
 *
 * It deliberately does **not** consult the slots' `inFlight`: `POST
 * /api/_test/tick` can therefore run a handler at the same time as that
 * handler's own slot. HEAD had the same property (the old `pumping` flag only
 * guarded the loop, never a manual tick), so this is not new — which is exactly
 * why the shared write paths are fenced in the services rather than relying on
 * "there is only one caller".
 */
export async function runTickOnce(): Promise<void> {
  if (slots.length === 0) {
    touchWorkerHeartbeat();
    return;
  }
  for (const slot of slots) {
    try {
      await slot.run();
    } catch (error) {
      reportIncident({
        kind: 'incident.worker_tick_failed',
        title: '后台任务异常',
        error,
        context: { worker: slot.name, location: slot.name },
      });
    }
  }
  touchWorkerHeartbeat();
}

export interface WorkerHeartbeat {
  lastTickAt: string | null;
}

export function getWorkerHeartbeat(): WorkerHeartbeat {
  return { lastTickAt };
}

/** Test hook: forget the in-memory heartbeat. */
export function resetWorkerHeartbeatForTests(): void {
  lastTickAt = null;
}

/** Test seam: shorten the liveness interval so tests need not wait 15s. */
export function setWorkerHeartbeatIntervalForTests(ms: number | null): void {
  heartbeatIntervalOverrideMs = ms;
}

/** Read-only slot view (tests/diagnostics): cadence and in-flight state. */
export interface WorkerSlotSnapshot {
  name: string;
  inFlight: boolean;
  /** Configured cadence, or `null` when the slot inherits the loop interval. */
  everyMs: number | null;
  /** Effective cadence (configured value or the loop interval). */
  intervalMs: number;
  nextDueAt: number;
}

export function workerSlotsForTests(): WorkerSlotSnapshot[] {
  return slots.map((slot) => ({
    name: slot.name,
    inFlight: slot.inFlight,
    everyMs: slot.everyMs,
    intervalMs: slotIntervalMs(slot),
    nextDueAt: slot.nextDueAt,
  }));
}

/**
 * Test seam: drop every registered handler with its slot timer.
 *
 * Needed because `startWorkerLoop()` autoloads the real workers: a test that
 * wants to observe *only* its own two handlers must clear the registry after
 * `autoloadWorkers()` (which has already run for any app-based test).
 *
 * **Only safe while the loop is idle.** A slot that is in flight when this runs
 * is removed from `slots` but its `pumpSlot` is still awaiting the handler; its
 * `finally` then calls `scheduleSlot()` again and the removed handler keeps
 * running at its own cadence (measured: 7 further runs in the 600ms after a
 * reset of a 50ms slot, zero once the loop is stopped). Call
 * `stopWorkerLoop()` first and let in-flight slots settle before asserting on
 * counts.
 */
export function resetTickHandlersForTests(): void {
  for (const slot of slots) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
  }
  slots.length = 0;
}

function slotIntervalMs(slot: HandlerSlot): number {
  return Math.max(50, slot.everyMs ?? loopIntervalMs);
}

/**
 * Arm the slot's next run — **one timer chain per slot, always**.
 *
 * The previous timer is cleared before the new one is set. Without that, the
 * `stopWorkerLoop()` → `startWorkerLoop()` path would leave two chains: `start`
 * arms one, and a run that was in flight across the stop arms a second from its
 * `finally`. Whether those two chains then collide (one dying on the `inFlight`
 * check) would depend on timing, i.e. a slot could silently tick at twice its
 * cadence. Clearing first turns "exactly one chain" into a code guarantee; the
 * net result of that race is a single chain whose phase comes from the moment
 * the old run finished.
 *
 * `slot.timer` is therefore also the only handle `stopWorkerLoop()` has to
 * clear, and it always points at the armed timer — never at a stale one.
 */
function scheduleSlot(slot: HandlerSlot, dueAt: number): void {
  slot.nextDueAt = dueAt;
  if (slot.timer) {
    clearTimeout(slot.timer);
    slot.timer = null;
  }
  if (!running) return;
  const delay = Math.max(0, dueAt - Date.now());
  slot.timer = setTimeout(() => {
    slot.timer = null;
    void pumpSlot(slot);
  }, delay);
  // Liveness must never be what keeps a short-lived process alive (tests).
  slot.timer.unref?.();
}

/**
 * Run one handler in its own slot.
 *
 * **Concurrency note (why this is safe without a cross-handler lock):**
 *  - `node:sqlite` is synchronous: a statement (and a whole `transaction()`
 *    body — every one of them is sync) runs to completion on the event loop, so
 *    two handlers can only interleave at `await` boundaries, never inside a
 *    statement. Nothing in this codebase holds a `BEGIN` across an `await`
 *    (the only manual `BEGIN`s are startup-only and do sync work). The flip
 *    side is the known limit that no slot can dodge: while one slow synchronous
 *    statement runs, no other handler and no HTTP request can run — see
 *    `startWorkerLoop`.
 *  - task rows are fenced optimistically: `claimNextTask` is one `UPDATE … WHERE
 *    id = ? AND state = ? AND generation = ?`, `transitionTask` is `WHERE id = ?
 *    AND generation = ?`, `claimWaitingTask` is `WHERE id = ? AND state = ?`.
 *    A concurrent scheduler rebuild and a download claim cannot both win.
 *  - download and media-merge each own an independent process-wide media lane
 *    (`tryAcquireMediaLane('download' | 'merge')`): heavy work within one lane is
 *    mutually exclusive, while a download and a merge may run concurrently.
 *    Neither is serialized by the tick loop.
 *  - one handler never overlaps itself: `inFlight` is checked before running and
 *    the next slot is only scheduled after the previous run settled.
 */
async function pumpSlot(slot: HandlerSlot): Promise<void> {
  if (!running || slot.inFlight) return;
  slot.inFlight = true;
  try {
    await slot.run();
  } catch (error) {
    // Incident reporting must never break the pump (same guard as the download
    // worker): a failing reporter would otherwise surface as an unhandled
    // rejection inside a timer.
    try {
      reportIncident({
        kind: 'incident.worker_tick_failed',
        title: '后台任务异常',
        error,
        context: { worker: slot.name, location: slot.name },
      });
    } catch {
      /* the slot must keep its schedule no matter what */
    }
  } finally {
    slot.inFlight = false;
    // Record "a handler actually finished" on the same timestamp the 15s
    // liveness timer already refreshes: the timer says the process is running,
    // this says real work completed. It is **not** what keeps `lastTickAt`
    // fresh (that timer is unconditional and existed before the slots), and it
    // likewise cannot detect a process wedged inside one handler — the
    // `/api/health` HTTP probe is what covers that.
    touchWorkerHeartbeat();
    if (running) scheduleSlot(slot, Date.now() + slotIntervalMs(slot));
  }
}

/**
 * Start the independent per-handler schedule.
 *
 * **What the slots fix, and what they do not.**
 *
 * They fix *waiting*: a handler that is `await`-ing — adapter page reads, file
 * IO, timers, anything genuinely asynchronous — no longer makes the other
 * handlers queue behind it. That is the whole improvement.
 *
 * They do **not** bound a handler's synchronous work. `node:sqlite` is
 * synchronous end to end (`prepare`/`get`/`all`/`run`), so one statement that
 * scans ~25 MB and sorts ~14k wide rows holds the event loop for seconds, and
 * while it runs *everything* stops — every other slot **and** the HTTP server.
 * Observed on the live instance: a `curl /api/health` took 10.99 s on the client
 * while the server logged `REQ 06:41:12.816 → RES 200 1 ms`, i.e. the request was
 * not dispatched until the scan finished. The old pump stopped in the same
 * situation, just in a different shape (one serialized pass): per-slot
 * scheduling changes the *shape of the waiting*, not the cost of one synchronous
 * piece of work.
 *
 * A fresh heartbeat therefore proves nothing about long synchronous sections:
 * both heartbeat writers (the unconditional 15 s timer and each finished slot)
 * are callbacks on that same event loop, so a starved loop stops the heartbeat
 * too. The observable signature is in `logs/app.log` — a server-side
 * `responseTime` of a few ms next to a client that waited seconds means the loop
 * was held between dispatch points.
 *
 * Known limitation, not a TODO: the lever is to keep the heaviest read path off
 * the loop (narrower queries, deferred wide columns, an index that avoids the
 * wide-row sort) or to move that work off the main thread. Neither is done here.
 *
 * Idempotent like the old pump (`startWorkerLoop` twice = one loop). Each slot's
 * first run happens one interval after start, matching `setInterval`'s first
 * fire, so a short-lived process never ticks at boot.
 */
export async function startWorkerLoop(intervalMs: number): Promise<void> {
  await autoloadWorkers();
  if (running) return;
  running = true;
  loopIntervalMs = Math.max(50, intervalMs);
  const heartbeatMs = Math.max(5, heartbeatIntervalOverrideMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeatTimer = setInterval(() => touchWorkerHeartbeat(), heartbeatMs);
  // Liveness must never be what keeps a short-lived process alive (tests).
  heartbeatTimer.unref?.();
  const now = Date.now();
  for (const slot of slots) scheduleSlot(slot, now + slotIntervalMs(slot));
}

export function stopWorkerLoop(): void {
  running = false;
  for (const slot of slots) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
  }
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

export function registeredWorkerNames(): string[] {
  return slots.map((slot) => slot.name);
}

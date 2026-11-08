import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { reportIncident } from '../services/incident.ts';

export type TickHandler = () => Promise<void>;

interface RegisteredHandler {
  name: string;
  run: TickHandler;
}

const handlers: RegisteredHandler[] = [];
const workersDir = path.join(import.meta.dirname);

/**
 * Heartbeat cadence. The dev finalizer treats a heartbeat older than 60s as a
 * dead process, but a healthy worker can legitimately spend longer than that
 * inside one pass (multi-GB download, ffmpeg merge, source scan). The liveness
 * interval below keeps `lastTickAt` fresh while such work is still in flight;
 * a genuinely wedged process is caught by the `/api/health` HTTP probe, not by
 * this timestamp.
 */
const HEARTBEAT_INTERVAL_MS = 15_000;

let timer: ReturnType<typeof setInterval> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatIntervalOverrideMs: number | null = null;
let pumping = false;
let loaded = false;
/** Last time the worker process proved it was alive (health heartbeat). */
let lastTickAt: string | null = null;

/** Worker modules call this at import time (see server/src/workers/*.ts). */
export function registerTickHandler(name: string, run: TickHandler): void {
  if (handlers.some((handler) => handler.name === name)) return;
  handlers.push({ name, run });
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

export async function runTickOnce(): Promise<void> {
  if (handlers.length === 0) {
    touchWorkerHeartbeat();
    return;
  }
  for (const handler of handlers) {
    try {
      await handler.run();
    } catch (error) {
      reportIncident({
        kind: 'incident.worker_tick_failed',
        title: '后台任务异常',
        error,
        context: { worker: handler.name, location: handler.name },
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

export async function startWorkerLoop(intervalMs: number): Promise<void> {
  await autoloadWorkers();
  if (timer) return;
  const heartbeatMs = Math.max(5, heartbeatIntervalOverrideMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeatTimer = setInterval(() => touchWorkerHeartbeat(), heartbeatMs);
  // Liveness must never be what keeps a short-lived process alive (tests).
  heartbeatTimer.unref?.();
  timer = setInterval(() => {
    if (pumping) return;
    pumping = true;
    void runTickOnce()
      .catch((error) =>
        reportIncident({
          kind: 'incident.worker_tick_failed',
          title: '后台任务异常',
          error,
          context: { worker: 'loop' },
        }),
      )
      .finally(() => {
        pumping = false;
      });
  }, Math.max(50, intervalMs));
}

export function stopWorkerLoop(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

export function registeredWorkerNames(): string[] {
  return handlers.map((handler) => handler.name);
}

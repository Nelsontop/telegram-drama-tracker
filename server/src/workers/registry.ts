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

let timer: ReturnType<typeof setInterval> | null = null;
let pumping = false;
let loaded = false;
/** Last time a tick pass finished (health heartbeat for the dev finalizer). */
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

export async function runTickOnce(): Promise<void> {
  if (handlers.length === 0) {
    lastTickAt = new Date().toISOString();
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
  lastTickAt = new Date().toISOString();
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

export async function startWorkerLoop(intervalMs: number): Promise<void> {
  await autoloadWorkers();
  if (timer) return;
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
}

export function registeredWorkerNames(): string[] {
  return handlers.map((handler) => handler.name);
}

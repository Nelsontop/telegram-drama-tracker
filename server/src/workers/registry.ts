import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { recordEvent } from '../events.ts';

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
  if (handlers.length === 0) return;
  for (const handler of handlers) {
    try {
      await handler.run();
    } catch (error) {
      recordEvent({
        severity: 'error',
        category: 'worker',
        message: `后台任务 ${handler.name} 执行失败: ${(error as Error).message}`,
      });
    }
  }
}

export async function startWorkerLoop(intervalMs: number): Promise<void> {
  await autoloadWorkers();
  if (timer) return;
  timer = setInterval(() => {
    if (pumping) return;
    pumping = true;
    void runTickOnce().finally(() => {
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

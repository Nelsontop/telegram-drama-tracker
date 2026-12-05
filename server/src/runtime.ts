import { randomUUID } from 'node:crypto';
import type { AppConfig } from './config.ts';
import type { WebAdapter } from './adapters/types.ts';
import { createAdapter } from './adapters/index.ts';

interface Runtime {
  config: AppConfig;
  adapter: WebAdapter;
  startedAt: string;
  workerLeaseOwner: string;
}

let runtime: Runtime | null = null;

/**
 * Lease owner of this process. It must be unique across processes *and* across
 * restarts: lease recovery skips every lease whose owner equals ours, so a PID
 * reuse plus the same millisecond would make a fresh process permanently ignore
 * the dead process's tasks. `randomUUID` (not the clock) provides that entropy;
 * the PID prefix keeps the value readable in logs/events.
 */
function newWorkerLeaseOwner(): string {
  return `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
}

export async function initRuntime(config: AppConfig): Promise<Runtime> {
  const adapter = await createAdapter(config);
  runtime = {
    config,
    adapter,
    startedAt: new Date().toISOString(),
    workerLeaseOwner: newWorkerLeaseOwner(),
  };
  return runtime;
}

export function getRuntime(): Runtime {
  if (!runtime) throw new Error('runtime not initialized');
  return runtime;
}

export function getConfig(): AppConfig {
  return getRuntime().config;
}

export function getAdapter(): WebAdapter {
  return getRuntime().adapter;
}

export function setAdapterForTests(adapter: WebAdapter): void {
  getRuntime().adapter = adapter;
}

export function resetRuntimeForTests(): void {
  runtime = null;
}

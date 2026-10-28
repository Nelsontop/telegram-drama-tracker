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

export async function initRuntime(config: AppConfig): Promise<Runtime> {
  const adapter = await createAdapter(config);
  runtime = {
    config,
    adapter,
    startedAt: new Date().toISOString(),
    workerLeaseOwner: `worker-${process.pid}-${Date.now().toString(36)}`,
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

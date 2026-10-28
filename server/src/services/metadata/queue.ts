/**
 * Global serial metadata queue (task-24).
 *
 * Enrichment is strictly serialised across the process (one Chromium page at a
 * time, one provider request at a time) with a bounded total budget per job.
 * Drama creation enqueues a background job and returns immediately; manual
 * refresh joins the same queue so the two never run concurrently.
 */

import { getMetadataDeps } from './deps.ts';
import { closeBaikeBrowser } from './deps.ts';
import { refreshDramaMetadata, type MetadataRefreshResult } from './index.ts';

let chain: Promise<unknown> = Promise.resolve();
let pendingJobs = 0;
const pendingByDrama = new Map<number, Promise<MetadataRefreshResult | null>>();
let stopped = false;

/** Queue any metadata work; previous failures never poison the chain. */
export function runMetadataSerial<T>(job: () => Promise<T>): Promise<T> {
  const next = chain.then(job, job);
  chain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export interface EnqueueOptions {
  force?: boolean;
}

/**
 * Fire-and-forget enrichment for a newly created drama. Resolves to `null` when
 * auto-enrichment is disabled (test-mode apps) or the drama was already queued.
 */
export function enqueueDramaMetadata(
  dramaId: number,
  options: EnqueueOptions = {},
): Promise<MetadataRefreshResult | null> {
  if (stopped) return Promise.resolve(null);
  if (!options.force && !getMetadataDeps().autoEnrich()) return Promise.resolve(null);
  const existing = pendingByDrama.get(dramaId);
  if (existing) return existing;
  pendingJobs += 1;
  const promise = runMetadataSerial(async () => {
    try {
      return await refreshDramaMetadata(dramaId, { force: options.force === true });
    } catch {
      // Background enrichment must never crash the request path or the queue.
      return null;
    }
  }).finally(() => {
    pendingJobs -= 1;
    pendingByDrama.delete(dramaId);
  });
  pendingByDrama.set(dramaId, promise);
  return promise;
}

/** Number of jobs currently queued/running (diagnostics + tests). */
export function metadataQueueSize(): number {
  return pendingJobs;
}

/** Wait until the queue is idle (tests and graceful shutdown). */
export async function metadataQueueIdle(): Promise<void> {
  while (pendingJobs > 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await chain.catch(() => undefined);
}

/** Graceful stop: let the current job finish, then close the shared Chromium. */
export async function stopMetadataQueue(): Promise<void> {
  stopped = true;
  await chain.catch(() => undefined);
  await closeBaikeBrowser();
}

export function resetMetadataQueueForTests(): void {
  stopped = false;
  pendingByDrama.clear();
  pendingJobs = 0;
  chain = Promise.resolve();
}

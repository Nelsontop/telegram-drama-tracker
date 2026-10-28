import { registerTickHandler } from './registry.ts';
import { tickScheduler } from '../services/scheduler.ts';

/**
 * Subscription scheduler tick (contract §5 "调度", VS05). Registered at import
 * time; the registry drives it from the same loop as the download worker.
 */
async function tick(): Promise<void> {
  await tickScheduler();
}

registerTickHandler('scheduler', tick);

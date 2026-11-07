import { registerTickHandler } from './registry.ts';
import { runMergeTick } from '../services/media-merge.ts';

/**
 * Split-期 segment merge worker (docs/implementation/variety-multiseg-plan.md
 * §11.4). The file name sorts after `download-worker.ts`, so every tick first
 * finishes an archive, then this tick gets a chance to merge one complete unit.
 *
 * `runMergeTick()` itself skips maintenance mode, is a no-op when
 * `MEDIA_MERGE_ENABLED=0`, and processes at most one due unit per call.
 */
async function tick(): Promise<void> {
  await runMergeTick();
}

registerTickHandler('media-merge', tick);

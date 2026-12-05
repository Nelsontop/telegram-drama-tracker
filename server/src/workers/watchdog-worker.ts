/**
 * Watchdog worker (Slice 3). Registered at import time so
 * `workers/registry.ts` autoloads it without touching `index.ts`.
 *
 * A tick only decides whether a scan may start; `watchdogTick` launches the scan
 * in the background and returns immediately, so the shared tick pump keeps
 * serving download/scheduler/metadata workers.
 */

import { watchdogTick } from '../services/watchdog/tick.ts';
import { registerTickHandler } from './registry.ts';

registerTickHandler('watchdog', watchdogTick);

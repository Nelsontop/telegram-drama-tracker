import type { FastifyInstance } from 'fastify';
import { all, get } from '../db/index.ts';
import { getAdapter } from '../runtime.ts';
import { bodyObject, optionalString } from '../lib/validate.ts';
import { errors } from '../lib/errors.ts';
import { getSettings, probeStorage, type StorageDiagnosis } from '../services/settings.ts';
import { ACTIVE_TASK_STATES, ATTENTION_TASK_STATES } from '../services/task-queue.ts';
import { progressOf } from '../services/drama-progress.ts';
import type { WireHomeSummary } from '../../../shared/wire.ts';

/**
 * Home dashboard summary + storage diagnostics (contract §5 路由).
 *
 * `completedToday` uses a UTC day boundary on purpose: task timestamps are
 * stored in UTC and the first version does not maintain a timezone-aware
 * calendar index (documented simplification).
 *
 * Both task counters read `task-queue`'s vocabulary: `active` = a worker holds
 * the lease, `attention` = something needs a human or an external condition.
 */

const HOME_ACTIVE_STATES = ACTIVE_TASK_STATES;
const HOME_ATTENTION_STATES = ATTENTION_TASK_STATES;

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

export function register(app: FastifyInstance): void {
  app.get('/api/home/summary', async (): Promise<WireHomeSummary> => {
    const settings = getSettings();
    const now = new Date();
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();

    const storage = await probeStorage('media', settings.mediaDir);
    let telegramState = 'unknown';
    try {
      telegramState = (await getAdapter().status()).state;
    } catch {
      telegramState = 'error';
    }

    // Fallback subscriptions (migration 015) and disabled rules never contribute:
    // `drama-progress.ts` owns that reading (`kind = 'primary' AND enabled = 1`) and the
    // persisted gap projection it counts.
    const progress = progressOf(all<{ id: number }>('SELECT id FROM dramas').map((row) => row.id));
    let missingTotal = 0;
    for (const entry of progress.values()) missingTotal += entry.missing;

    return {
      tracking: count('SELECT COUNT(*) AS n FROM dramas'),
      completedToday: count(
        'SELECT COUNT(*) AS n FROM media_files WHERE archived_at >= ?',
        dayStart,
      ),
      downloading: count(
        `SELECT COUNT(*) AS n FROM download_tasks WHERE state IN (${HOME_ACTIVE_STATES.map(() => '?').join(',')})`,
        ...HOME_ACTIVE_STATES,
      ),
      needsAttention: count(
        `SELECT COUNT(*) AS n FROM download_tasks WHERE state IN (${HOME_ATTENTION_STATES.map(() => '?').join(',')})`,
        ...HOME_ATTENTION_STATES,
      ),
      storage: { mediaOk: storage.ok, reason: storage.reason },
      telegram: { state: telegramState },
      sources: {
        count: count('SELECT COUNT(*) AS n FROM sources'),
        healthy: count("SELECT COUNT(*) AS n FROM sources WHERE health IN ('healthy', 'ok')"),
      },
      missingTotal,
    };
  });

  /** Storage diagnostics shared with VS01's `probeStorage` implementation. */
  app.post('/api/storage/check', async (request) => {
    const body = bodyObject(request.body ?? {});
    const kind = optionalString(body, 'kind', { max: 16 }) ?? undefined;
    if (kind !== undefined && kind !== 'media' && kind !== 'downloads') {
      throw errors.badRequest('kind 必须是 media 或 downloads');
    }
    const pathOverride = optionalString(body, 'path', { max: 1024 }) ?? undefined;
    const settings = getSettings();
    const downloadsPath =
      kind === 'downloads' && pathOverride ? pathOverride : settings.downloadsDir;
    const mediaPath = kind === 'media' && pathOverride ? pathOverride : settings.mediaDir;
    const downloads: StorageDiagnosis = await probeStorage('downloads', downloadsPath);
    const media: StorageDiagnosis = await probeStorage('media', mediaPath);
    return { downloads, media };
  });
}

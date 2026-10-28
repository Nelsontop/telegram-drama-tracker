import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bodyObject, optionalBool, optionalString } from '../lib/validate.ts';
import { errors } from '../lib/errors.ts';
import {
  buildLegacyPlan,
  currentMediaDir,
  defaultLegacyDir,
  listImportBatches,
  runLegacyImport,
  toLegacyPreview,
} from '../services/import.ts';

/**
 * VS08 routes (contract §6).
 *
 * - GET  /api/import/legacy/preview   dry-run: parse + explain, never writes.
 * - POST /api/import/legacy/run       idempotent import; body {dir?, dryRun?, confirm}
 * - GET  /api/import/batches          import history with mappings summary.
 *
 * The legacy JSON files and old video files are opened read-only; only the new
 * business database receives writes.
 */

interface PreviewQuery {
  dir?: string;
}

interface RunBody {
  dir?: string;
  dryRun?: boolean;
  confirm?: boolean;
  mediaDir?: string;
}

export function register(app: FastifyInstance): void {
  app.get('/api/import/legacy/preview', async (request: FastifyRequest) => {
    const query = (request.query ?? {}) as PreviewQuery;
    const dir = optionalString(query as Record<string, unknown>, 'dir', { max: 4096 });
    const plan = await buildLegacyPlan({
      dir: dir ?? defaultLegacyDir(),
      mediaDir: currentMediaDir(),
    });
    return toLegacyPreview(plan);
  });

  app.post('/api/import/legacy/run', async (request: FastifyRequest) => {
    const body = bodyObject(request.body ?? {}) as RunBody & Record<string, unknown>;
    const dir = optionalString(body, 'dir', { max: 4096 });
    const mediaDir = optionalString(body, 'mediaDir', { max: 4096 });
    const dryRun = optionalBool(body, 'dryRun') ?? false;
    const confirm = body.confirm;
    if (!dryRun && confirm !== true) {
      throw errors.badRequest('正式导入需要显式传入 confirm:true（可先用 dryRun:true 预览）');
    }
    const result = await runLegacyImport({
      dir: dir ?? undefined,
      mediaDir: mediaDir ?? undefined,
      dryRun,
      confirm: confirm === true,
    });
    if (result.dryRun) return result;
    return result;
  });

  app.get('/api/import/batches', async () => {
    return { batches: listImportBatches() };
  });
}

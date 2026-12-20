import type { FastifyInstance } from 'fastify';
import { bodyObject } from '../lib/validate.ts';
import { buildEnvironmentStatus, startEnvironmentInstall } from '../services/environment.ts';

/**
 * Environment wizard API (admin session only; the app's onRequest hook handles
 * authentication and rejects anonymous callers with 401).
 *
 * - GET  /api/environment?refresh=1  detect runtime environment (refresh clears Chromium probe cache)
 * - POST /api/environment/install    start a background Chromium/ffmpeg install job (202 `{ job }`)
 */
export function register(app: FastifyInstance): void {
  app.get('/api/environment', async (request) => {
    const query = request.query as Record<string, unknown> | undefined;
    const refresh = query?.refresh === '1' || query?.refresh === 'true';
    return buildEnvironmentStatus({ refresh });
  });

  app.post('/api/environment/install', async (request, reply) => {
    const body = bodyObject(request.body ?? {});
    const job = await startEnvironmentInstall(body.tool);
    reply.code(202);
    return { job };
  });
}

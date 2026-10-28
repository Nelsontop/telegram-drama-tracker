import type { FastifyInstance } from 'fastify';
import { bodyObject, idParam, requiredString } from '../lib/validate.ts';
import {
  addSource,
  deleteSource,
  listSources,
  scanSource,
  syncSourcesWithAdapterState,
} from '../services/sources.ts';

/** VS02 source management. Every route mirrors adapter authorization state. */
export function register(app: FastifyInstance): void {
  app.get('/api/sources', async () => {
    await syncSourcesWithAdapterState();
    return { sources: listSources() };
  });

  app.post('/api/sources', async (request, reply) => {
    const body = bodyObject(request.body);
    const channel = requiredString(body, 'channel', { min: 1, max: 200, label: '频道' });
    const result = await addSource(channel);
    reply.code(result.duplicate ? 200 : 201);
    return { source: result.source, duplicate: result.duplicate };
  });

  app.delete('/api/sources/:id', async (request, reply) => {
    const params = request.params as { id?: string };
    deleteSource(idParam(params.id));
    return reply.code(204).send();
  });

  app.post('/api/sources/:id/scan', async (request) => {
    const params = request.params as { id?: string };
    return scanSource(idParam(params.id));
  });
}

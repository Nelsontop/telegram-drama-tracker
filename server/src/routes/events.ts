import type { FastifyInstance } from 'fastify';
import { recentEvents, subscribeEvents, type AppEvent } from '../events.ts';

const HEARTBEAT_MS = 15_000;

export function register(app: FastifyInstance): void {
  app.get('/api/events/recent', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Number(query.limit ?? 50) || 50, 200);
    return { events: recentEvents(limit) };
  });

  /** Server-sent events for task/state changes; clients re-read REST on reconnect. */
  app.get('/api/events', (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    raw.write(': connected\n\n');
    const send = (event: AppEvent): void => {
      raw.write(`event: app-event\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const unsubscribe = subscribeEvents(send);
    const heartbeat = setInterval(() => {
      raw.write(': ping\n\n');
    }, HEARTBEAT_MS);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      raw.end();
    });
  });
}

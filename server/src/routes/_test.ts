import type { FastifyInstance } from 'fastify';
import { getConfig, getAdapter } from '../runtime.ts';
import { MockTelegramAdapter, type MockFaults } from '../adapters/mock.ts';
import { runTickOnce } from '../workers/registry.ts';
import { awaitDownloadWorkerIdle } from '../workers/download-worker.ts';
import { errors } from '../lib/errors.ts';

/**
 * Test-only control surface. Only registered when APP_ALLOW_TEST_ROUTES or the
 * mock adapter is active; never available against the real Telegram adapter.
 */
export function register(app: FastifyInstance): void {
  const config = getConfig();
  if (!config.allowTestRoutes) {
    app.all('/api/_test/*', async () => {
      throw errors.notFound('测试接口未启用');
    });
    return;
  }

  const mock = (): MockTelegramAdapter => {
    const adapter = getAdapter();
    if (!(adapter instanceof MockTelegramAdapter)) {
      throw errors.conflict('当前不是 mock 适配器');
    }
    return adapter;
  };

  app.post('/api/_test/mock/qr-scanned', async () => {
    return { status: await mock().simulateQrScanned() };
  });

  app.post('/api/_test/mock/revoke', async () => {
    await mock().simulateRevoked();
    return { status: await mock().status() };
  });

  app.post('/api/_test/mock/faults', async (request) => {
    const body = (request.body ?? {}) as MockFaults;
    return { faults: await mock().setFaults(body) };
  });

  app.post('/api/_test/mock/reset', async () => {
    await mock().resetFixtures();
    return { ok: true };
  });

  app.post('/api/_test/tick', async () => {
    await runTickOnce();
    // Production ticks return as soon as a download is handed to the
    // background; controlled E2E scripts expect one request to have processed
    // the claimed task, so the test route drains it explicitly.
    await awaitDownloadWorkerIdle();
    return { ok: true };
  });

  // Controlled 5xx for the incident/alert pipeline E2E (never in production:
  // the whole module is inert unless allowTestRoutes).
  app.post('/api/_test/boom', async () => {
    throw new Error('controlled boom');
  });
}

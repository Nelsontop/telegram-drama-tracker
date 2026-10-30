/**
 * task-24 controlled E2E: full backend flow with fake providers + real SQLite and
 * real poster files (no external network).
 *
 * Flow: create drama → background enrichment (baike captcha → douban fallback) →
 * total episodes + local poster written → GET detail/poster → repeated refresh is
 * cached → manual override wins over later refresh → breaker prevents re-crawling
 * → global queue stays serial.
 *
 * Run: node --test server/test/23-metadata-e2e.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import {
  resetMetadataRuntimeForTests,
} from '../src/services/metadata/index.ts';
import {
  metadataQueueIdle,
  resetMetadataQueueForTests,
} from '../src/services/metadata/queue.ts';
import { resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import type {
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(96, 0x22),
  Buffer.from([0xff, 0xd9]),
]);

const DOUBAN_JSON = JSON.stringify([
  {
    id: '35861007',
    title: '尚公主',
    subTitle: '尚公主',
    year: '2026',
    episode: '40',
    img: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2936873942.jpg',
    type: 'movie',
  },
]);

const BAIKE_CAPTCHA_HTML = '<!doctype html><html><head><title>百度安全验证</title></head><body>百度安全验证 请完成下方验证</body></html>';

interface E2EState {
  doubanCalls: number;
  baikeCalls: number;
  posterCalls: number;
  active: number;
  maxActive: number;
}

function installE2EDeps(state: E2EState): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (input.url.includes('/j/subject_suggest')) {
        state.doubanCalls += 1;
        return {
          status: 200,
          url: input.url,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(DOUBAN_JSON, 'utf8'),
        };
      }
      if (input.url.includes('poster')) {
        state.posterCalls += 1;
        return {
          status: 200,
          url: input.url,
          headers: { 'content-type': 'image/jpeg' },
          body: JPEG_BYTES,
        };
      }
      return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
    } finally {
      state.active -= 1;
    }
  };
  const baikeLoader: NonNullable<MetadataDeps['baikeLoader']> = async (
    url: string,
    _options: { timeoutMs: number },
  ) => {
    state.baikeCalls += 1;
    return { status: 403, finalUrl: url, html: BAIKE_CAPTCHA_HTML };
  };
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: () => true,
    logger: () => undefined,
  });
}

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

interface DramaDetailBody {
  id: number;
  title: string;
  totalEpisodes: number | null;
  posterUrl: string | null;
  metadataProvider: string | null;
  metadataConfidence: number | null;
  metadataFetchedAt: string | null;
  metadataNote: string | null;
}

async function detail(t: TestApp, dramaId: number): Promise<DramaDetailBody> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DramaDetailBody;
}

test('E2E：创建后后台补齐集数+本地封面（百科熔断 → 豆瓣回退），详情/海报可读', async () => {
  const state: E2EState = { doubanCalls: 0, baikeCalls: 0, posterCalls: 0, active: 0, maxActive: 0 };
  installE2EDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const created = await t.client.post('/api/dramas', { title: '尚公主', year: 2026 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;

    // Background enrichment completes shortly after the response.
    await metadataQueueIdle();
    const enriched = await detail(t, dramaId);
    assert.equal(enriched.totalEpisodes, 40);
    assert.equal(enriched.posterUrl, `/api/dramas/${dramaId}/poster`);
    assert.equal(enriched.metadataProvider, 'douban');
    assert.ok((enriched.metadataConfidence ?? 0) >= 0.7);
    assert.ok(enriched.metadataFetchedAt);
    assert.ok(enriched.metadataNote?.includes('熔断'), enriched.metadataNote ?? '');

    // Poster is stored content-addressed under <dataDir>/posters and served.
    const poster = await t.client.get(`/api/dramas/${dramaId}/poster`);
    assert.equal(poster.status, 200);
    assert.match(String(poster.headers['content-type']), /image\/jpeg/);
    assert.equal((poster.body as Buffer).length, JPEG_BYTES.length);
    assert.equal(state.baikeCalls, 1);
    assert.equal(state.doubanCalls, 1);
    assert.equal(state.posterCalls, 1);

    // Repeated manual refresh (no force) is served from cache: no new provider I/O.
    const refreshed = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, {});
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal((refreshed.body as { status: string }).status, 'applied');
    assert.equal(state.doubanCalls, 1, '缓存命中不得重复请求豆瓣');
    // task-30: refresh re-validates the poster bytes before deciding whether to
    // replace it, so a second download is expected; the DB value must not change.
    assert.equal(state.posterCalls, 2, '刷新会重新校验封面字节（task-30 覆盖策略）');
    const stillEnriched = await detail(t, dramaId);
    assert.equal(stillEnriched.totalEpisodes, 40);
    assert.equal(stillEnriched.posterUrl, `/api/dramas/${dramaId}/poster`);

    // Breaker survives across jobs: forced refresh must not crawl baike again.
    await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, { force: true });
    assert.equal(state.baikeCalls, 1, '熔断后不得再次请求百科');
  } finally {
    await resetMetadataRuntimeForTests();
    resetMetadataQueueForTests();
    resetMetadataDeps();
    await t.close();
  }
});

test('E2E：高置信自动覆盖已有 24→40；manual 46 后被高置信刷新覆盖并记录', async () => {
  const state: E2EState = { doubanCalls: 0, baikeCalls: 0, posterCalls: 0, active: 0, maxActive: 0 };
  installE2EDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const created = await t.client.post('/api/dramas', {
      title: '尚公主',
      year: 2026,
      totalEpisodes: 24,
      posterUrl: 'https://example.com/user-poster.jpg',
    });
    assert.equal(created.status, 201);
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;
    await metadataQueueIdle();

    // task-30: high-confidence suggestions overwrite existing values (24 → 40).
    const enriched = await detail(t, dramaId);
    assert.equal(enriched.totalEpisodes, 40, '高置信自动覆盖 24 → 40');
    assert.equal(enriched.posterUrl, `/api/dramas/${dramaId}/poster`);
    assert.ok((enriched.metadataNote ?? '').includes('24 → 40'), enriched.metadataNote ?? '');

    // Manual API override is audited; a later high-confidence refresh may still
    // correct it (user chose option 2) and records “覆盖了手动值”.
    const manual = await t.client.put(`/api/dramas/${dramaId}/metadata`, { totalEpisodes: 46 });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    const overridden = await detail(t, dramaId);
    assert.equal(overridden.totalEpisodes, 46);
    assert.equal(overridden.metadataProvider, 'manual');
    assert.equal(overridden.metadataConfidence, 1);

    const refreshed = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, { force: true });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const corrected = await detail(t, dramaId);
    assert.equal(corrected.totalEpisodes, 40, '高置信刷新覆盖 manual 46 → 40');
    assert.ok((corrected.metadataNote ?? '').includes('覆盖了手动值'), corrected.metadataNote ?? '');
  } finally {
    await resetMetadataRuntimeForTests();
    resetMetadataQueueForTests();
    resetMetadataDeps();
    await t.close();
  }
});

test('E2E：多剧并发创建时富集串行；poster 文件落在临时 dataDir 内', async () => {
  const state: E2EState = { doubanCalls: 0, baikeCalls: 0, posterCalls: 0, active: 0, maxActive: 0 };
  installE2EDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const first = await t.client.post('/api/dramas', { title: '尚公主', year: 2026 });
    const second = await t.client.post('/api/dramas', { title: '尚公主', year: 2026 });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    await metadataQueueIdle();
    assert.equal(state.maxActive, 1, 'provider 请求必须全局串行');
    assert.ok(state.baikeCalls <= 2, '每个词条最多 2 次尝试');
    assert.ok(state.baikeCalls >= 1);

    const firstId = (first.body as { drama: DramaDTO }).drama.id;
    const firstDetail = await detail(t, firstId);
    assert.equal(firstDetail.totalEpisodes, 40);
    const poster = await t.client.get(`/api/dramas/${firstId}/poster`);
    assert.equal(poster.status, 200);
    // The fixture app dataDir holds the content-addressed poster file and the
    // index now lives in `poster_assets` (no more `posters/index.json`).
    const postersDir = path.join(t.dataDir, 'posters');
    assert.equal(existsSync(postersDir), true);
    const asset = get<{
      sha256: string;
      ext: string;
      local_path: string;
      bytes: number;
    }>('SELECT sha256, ext, local_path, bytes FROM poster_assets WHERE drama_id = ?', firstId);
    assert.ok(asset, 'poster_assets must hold the linked poster');
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.equal(asset.local_path, `posters/${asset.sha256}.${asset.ext}`);
    assert.equal(existsSync(path.join(t.dataDir, asset.local_path)), true);
    assert.equal(existsSync(path.join(postersDir, 'index.json')), false);
  } finally {
    await resetMetadataRuntimeForTests();
    resetMetadataQueueForTests();
    resetMetadataDeps();
    await t.close();
  }
});

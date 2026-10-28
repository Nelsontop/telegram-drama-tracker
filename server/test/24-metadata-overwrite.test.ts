/**
 * task-30: high-confidence metadata OVERWRITE rules.
 *
 * - confidence ≥ 0.7 && !ambiguous && totalEpisodes != null → overwrite existing
 *   `dramas.total_episodes` (record before/after in note + one category=metadata event).
 * - poster download validated at the same confidence → overwrite `poster_url`
 *   (old content-addressed file stays in `posters/`).
 * - task-43: low confidence / ambiguous suggestions are now applied by default too;
 *   provider/confidence/ambiguity stay in the audit note/event.
 * - manual values may be overwritten by a later high-confidence refresh, recorded
 *   as “覆盖了手动值” in the audit note/event.
 * - `aired_episodes` is never touched.
 *
 * Fixtures required by the task: douban 40 @ confidence 0.75 (no year) and baike 40.
 *
 * Run: node --test server/test/24-metadata-overwrite.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { metadataQueueIdle, resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import { resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import type {
  DramaMetadataSuggestion,
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
  MetadataLogEvent,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const JPEG_A = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x31), Buffer.from([0xff, 0xd9])]);
const JPEG_B = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(80, 0x42), Buffer.from([0xff, 0xd9])]);

function doubanJson(options: { episode?: string; year?: string; title?: string; id?: string } = {}): string {
  return JSON.stringify([
    {
      id: options.id ?? '35861007',
      title: options.title ?? '尚公主',
      subTitle: options.title ?? '尚公主',
      year: options.year ?? '2026',
      episode: options.episode ?? '40',
      img: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2936873942.jpg',
      type: 'movie',
    },
  ]);
}

const DOUBAN_MULTI_SEASON = JSON.stringify([
  { id: '1', title: '庆余年 第一季', subTitle: '庆余年 第一季', year: '2019', episode: '46', img: 'https://img3.doubanio.com/1.jpg', type: 'movie' },
  { id: '2', title: '庆余年 第二季', subTitle: '庆余年 第二季', year: '2024', episode: '36', img: 'https://img3.doubanio.com/2.jpg', type: 'movie' },
]);

function baikeFixture(episodes = 40, firstAir = '2026年10月23日'): string {
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
<dl class="basicInfoBlock_a1b2"><div class="itemWrapper_c3d4">
  <dt class="basicInfoItem_e5f6">集&nbsp;&nbsp;数</dt><dd>${episodes} 集</dd>
</div><div class="itemWrapper_c3d4">
  <dt class="basicInfoItem_e5f6">首播时间</dt><dd>${firstAir}</dd>
</div></dl>
</body></html>`;
}

/* ------------------------------------------------------------------ */
/* fake deps                                                          */
/* ------------------------------------------------------------------ */

interface State {
  doubanJson: () => string | null;
  posterBytes: Buffer;
  posterContentType: string;
  baikeResults: Array<{ status: number; html: string }>;
  baikeCalls: number;
  doubanCalls: number;
  posterCalls: number;
  logEvents: MetadataLogEvent[];
}

function makeState(overrides: Partial<State> = {}): State {
  const state: State = {
    doubanJson: () => doubanJson(),
    posterBytes: JPEG_A,
    posterContentType: 'image/jpeg',
    baikeResults: [{ status: 403, html: '<html><head><title>百度安全验证</title></head><body>百度安全验证</body></html>' }],
    baikeCalls: 0,
    doubanCalls: 0,
    posterCalls: 0,
    logEvents: [],
    ...overrides,
  };
  return state;
}

function installDeps(state: State): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    if (input.url.includes('/j/subject_suggest')) {
      state.doubanCalls += 1;
      const json = state.doubanJson();
      return {
        status: json === null ? 500 : 200,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(json ?? '', 'utf8'),
      };
    }
    if (input.url.includes('poster')) {
      state.posterCalls += 1;
      return {
        status: 200,
        url: input.url,
        headers: { 'content-type': state.posterContentType },
        body: state.posterBytes,
      };
    }
    return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
  };
  const baikeLoader: NonNullable<MetadataDeps['baikeLoader']> = async (
    url: string,
    _options: { timeoutMs: number },
  ) => {
    state.baikeCalls += 1;
    const entry = state.baikeResults[Math.min(state.baikeCalls - 1, state.baikeResults.length - 1)];
    const value = entry ?? { status: 404, html: '' };
    return { status: value.status, finalUrl: url, html: value.html };
  };
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: () => false,
    logger: (event) => {
      state.logEvents.push(event);
    },
  });
}

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

async function createDrama(t: TestApp, payload: Record<string, unknown>): Promise<DramaDTO> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO }).drama;
}

interface RefreshBody {
  status: string;
  applied: {
    totalEpisodes?: { before: number | null; after: number };
    poster?: { replaced: boolean; before: string | null; after: string };
    posterUrl?: string;
    totalEpisodesValue?: number;
    firstAirDate?: { before: string | null; after: string };
  };
  suggestion: DramaMetadataSuggestion | null;
  suggestions: DramaMetadataSuggestion[];
  message: string;
  providerNotes: string[];
}

async function refresh(
  t: TestApp,
  dramaId: number,
  body: { force?: boolean } = {},
): Promise<RefreshBody> {
  const response = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as RefreshBody;
}

interface DramaDetail {
  totalEpisodes: number | null;
  posterUrl: string | null;
  firstAirDate: string | null;
  metadataProvider: string | null;
  metadataConfidence: number | null;
  metadataNote: string | null;
  airedEpisodes: number | null;
}

async function detail(t: TestApp, dramaId: number): Promise<DramaDetail> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DramaDetail;
}

function eventCount(dramaId: number): number {
  const row = get<{ total: number }>(
    "SELECT COUNT(*) AS total FROM events WHERE category = 'metadata' AND ref_id = ?",
    String(dramaId),
  );
  return row ? Number(row.total) : 0;
}

interface MetadataEvent {
  message: string;
  data_json: string;
}

function latestEvent(dramaId: number): MetadataEvent | undefined {
  return get<MetadataEvent>(
    "SELECT message, data_json FROM events WHERE category = 'metadata' AND ref_id = ? ORDER BY id DESC LIMIT 1",
    String(dramaId),
  );
}

async function resetAll(): Promise<void> {
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  resetMetadataDeps();
  clearMetadataCache();
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('豆瓣 40 / confidence 0.75：覆盖已有总集数 36 → 40，note/event 记录 before→after', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const refreshed = await refresh(t, drama.id);

    assert.equal(refreshed.status, 'applied');
    assert.deepEqual(refreshed.applied.totalEpisodes, { before: 36, after: 40 });
    assert.equal(refreshed.applied.totalEpisodesValue, 40);
    assert.ok(refreshed.suggestion);
    assert.equal(refreshed.suggestion?.provider, 'douban');
    assert.equal(refreshed.suggestion?.confidence, 0.75);
    assert.ok(refreshed.message.includes('36 → 40'), refreshed.message);

    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.ok(after.metadataNote?.includes('总集数 36 → 40'), after.metadataNote ?? '');

    const event = latestEvent(drama.id);
    assert.ok(event);
    const data = JSON.parse(event?.data_json ?? '{}') as {
      before?: { totalEpisodes?: number | null };
      after?: { totalEpisodes?: number | null };
      provider?: string;
      confidence?: number;
    };
    assert.equal(data.before?.totalEpisodes, 36);
    assert.equal(data.after?.totalEpisodes, 40);
    assert.equal(data.provider, 'douban');
    assert.equal(data.confidence, 0.75);
    assert.equal(eventCount(drama.id), 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('百科 40 fixture：覆盖 36 → 40（confidence 0.9），并记录代理/直连诊断事件', async () => {
  const state = makeState({
    doubanJson: () => null,
    baikeResults: [{ status: 200, html: baikeFixture(40) }],
  });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026, totalEpisodes: 36 });
    const refreshed = await refresh(t, drama.id, { force: true });
    assert.equal(refreshed.status, 'applied');
    assert.deepEqual(refreshed.applied.totalEpisodes, { before: 36, after: 40 });
    assert.equal((await detail(t, drama.id)).totalEpisodes, 40);

    const proxyEvent = state.logEvents.find(
      (event) => event.provider === 'baike' && event.event === 'proxy',
    );
    assert.ok(proxyEvent, '百科取页前必须记录 proxy/direct 诊断事件');
    assert.ok(['proxy', 'direct'].includes(proxyEvent?.message ?? ''), String(proxyEvent?.message));
  } finally {
    await resetAll();
    await t.close();
  }
});

test('低置信度（0.4，包含匹配）默认自动应用并留痕（task-43）', async () => {
  const state = makeState({
    doubanJson: () => doubanJson({ title: '尚公主 特别篇', episode: '40' }),
  });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const refreshed = await refresh(t, drama.id);
    assert.equal(refreshed.status, 'applied');
    assert.ok((refreshed.suggestions[0]?.confidence ?? 1) < 0.7);
    assert.deepEqual(refreshed.applied.totalEpisodes, { before: 36, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.ok(after.metadataNote?.includes('自动应用'), after.metadataNote ?? '');
    assert.ok(after.metadataNote?.includes('置信度 0.40'), after.metadataNote ?? '');
    assert.equal(eventCount(drama.id), 1, '真实变化写一条事件');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('ambiguous（多季）默认自动应用并保留歧义审计（task-43）', async () => {
  const state = makeState({ doubanJson: () => DOUBAN_MULTI_SEASON });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '庆余年', totalEpisodes: 10 });
    const refreshed = await refresh(t, drama.id);
    assert.equal(refreshed.status, 'applied');
    assert.equal((refreshed.suggestions[0]?.ambiguous ?? false), true);
    assert.ok(refreshed.applied.totalEpisodes, JSON.stringify(refreshed.applied));
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, refreshed.applied.totalEpisodes?.after);
    assert.notEqual(after.totalEpisodes, 10, '歧义建议也不再被拦截');
    assert.ok(after.metadataNote?.includes('歧义'), after.metadataNote ?? '');
    assert.equal(eventCount(drama.id), 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('manual 值被高置信刷新覆盖，note/event 明确“覆盖了手动值”', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const manual = await t.client.put(`/api/dramas/${drama.id}/metadata`, { totalEpisodes: 46 });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal((await detail(t, drama.id)).metadataProvider, 'manual');

    const refreshed = await refresh(t, drama.id, { force: true });
    assert.deepEqual(refreshed.applied.totalEpisodes, { before: 46, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.equal(after.metadataProvider, 'douban');
    assert.ok(after.metadataNote?.includes('覆盖了手动值'), after.metadataNote ?? '');
    const event = latestEvent(drama.id);
    const data = JSON.parse(event?.data_json ?? '{}') as { overwroteManual?: boolean };
    assert.equal(data.overwroteManual, true);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('海报替换：新图 sha 不同 → replaced=true，旧文件按 sha 保留', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const first = await refresh(t, drama.id);
    assert.equal(first.status, 'applied');
    assert.equal(first.applied.poster?.replaced, false, '首次补齐不算替换');
    assert.equal((await detail(t, drama.id)).posterUrl, `/api/dramas/${drama.id}/poster`);
    const postersDir = path.join(t.dataDir, 'posters');
    const filesAfterFirst = (await readdir(postersDir)).filter((name) => /\.(jpg|png|webp)$/.test(name));
    assert.equal(filesAfterFirst.length, 1);

    // Change the provider image → next forced refresh replaces the poster.
    state.posterBytes = JPEG_B;
    const second = await refresh(t, drama.id, { force: true });
    assert.equal(second.status, 'applied');
    assert.equal(second.applied.poster?.replaced, true);
    assert.equal(second.applied.poster?.before, `/api/dramas/${drama.id}/poster`);
    assert.equal(second.applied.poster?.after, `/api/dramas/${drama.id}/poster`);
    const filesAfterSecond = (await readdir(postersDir)).filter((name) => /\.(jpg|png|webp)$/.test(name));
    assert.equal(filesAfterSecond.length, 2, '旧封面按 sha 保留（内容寻址）');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('海报下载失败不阻塞集数覆盖（36 → 40），海报保持原状', async () => {
  const state = makeState({
    posterBytes: Buffer.from('<html>not an image</html>'),
    posterContentType: 'text/html',
  });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const refreshed = await refresh(t, drama.id);
    assert.deepEqual(refreshed.applied.totalEpisodes, { before: 36, after: 40 });
    assert.equal(refreshed.applied.poster, undefined);
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.equal(after.posterUrl, null);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('重复 refresh 幂等：无变化不写库、不重复写事件；aired_episodes 不被覆盖', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const aired = await t.client.patch(`/api/dramas/${drama.id}`, { airedEpisodes: 8 });
    assert.equal(aired.status, 200, JSON.stringify(aired.body));

    const first = await refresh(t, drama.id);
    assert.equal(first.status, 'applied');
    assert.equal(eventCount(drama.id), 1);

    const second = await refresh(t, drama.id, { force: true });
    // task-43: suggestion still applied → status applied; no change → applied={}.
    assert.equal(second.status, 'applied');
    assert.deepEqual(second.applied, {});
    assert.equal(eventCount(drama.id), 1, '值未变化不得重复写事件');
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.equal(after.airedEpisodes, 8, ' aired_episodes 由人工/扫描决定，元数据不得覆盖');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('豆瓣占位日期（YYYY-01-01）不覆盖已有真实日期（task-48）', async () => {
  const state = makeState({ doubanJson: () => doubanJson({ title: '尚公主', episode: '40' }) });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const manual = await t.client.put(`/api/dramas/${drama.id}/metadata`, {
      firstAirDate: '2026-10-23',
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));

    const refreshed = await refresh(t, drama.id, { force: true });
    assert.equal(refreshed.status, 'applied', JSON.stringify(refreshed));
    assert.equal(refreshed.applied.firstAirDate, undefined, '占位日期不得覆盖真实日期');
    const after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-10-23');
    assert.ok(
      after.metadataNote?.includes('跳过豆瓣占位') || after.metadataNote?.includes('占位日期'),
      after.metadataNote ?? '',
    );
  } finally {
    await resetAll();
    await t.close();
  }
});

/**
 * task-35: drama media type (tv / movie / unknown) — model, classification and
 * manual/API handling.
 *
 * Covers:
 *  - POST / GET / PATCH / PUT metadata mediaType contract (default unknown,
 *    manual PATCH audited as provider=manual/confidence=1);
 *  - baike infoBox 类型/描述 classification (tv, movie, conflict → ambiguous, none);
 *  - douban `sub_type`/title hint classification;
 *  - high-confidence auto-classification (unknown→tv), low-confidence no-write,
 *    and high-confidence overwrite of a manual value with an explicit note;
 *  - refresh `applied.mediaType {before,after}` + event data.
 *
 * Run: node --test server/test/27-media-type.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import { parseBaikeHtml, resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { parseDoubanSuggest } from '../src/services/metadata/douban.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import type {
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(48, 0x33),
  Buffer.from([0xff, 0xd9]),
]);

function baikeHtml(options: {
  type?: string;
  episodes?: number | null;
  title?: string;
  description?: string;
}): string {
  const rows: string[] = [];
  if (options.episodes !== null && options.episodes !== undefined) {
    rows.push(
      `<div class="itemWrapper"><dt class="basicInfoItem">集&nbsp;&nbsp;数</dt><dd>${options.episodes} 集</dd></div>`,
    );
  }
  rows.push(
    '<div class="itemWrapper"><dt class="basicInfoItem">首播时间</dt><dd>2026年10月23日</dd></div>',
  );
  if (options.type) {
    rows.push(`<div class="itemWrapper"><dt class="basicInfoItem">类型</dt><dd>${options.type}</dd></div>`);
  }
  const description =
    options.description !== undefined
      ? `<meta name="description" content="${options.description}" />`
      : '';
  return `<!doctype html><html><head>
<title>${options.title ?? '尚公主'}_百度百科</title>
${description}
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body><dl class="basicInfoBlock_a1b2">${rows.join('')}</dl></body></html>`;
}

function doubanJson(subType: string, title = '尚公主'): string {
  return JSON.stringify([
    {
      id: '35861007',
      title,
      subTitle: title,
      year: '2026',
      episode: '40',
      img: 'https://img3.doubanio.com/poster.jpg',
      type: 'movie',
      sub_type: subType,
    },
  ]);
}

/* ------------------------------------------------------------------ */
/* fake deps                                                          */
/* ------------------------------------------------------------------ */

interface State {
  baikeHtml: string;
}

function installDeps(state: State): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    if (input.url.includes('/j/subject_suggest')) {
      return { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
    }
    if (input.url.includes('poster')) {
      return { status: 200, url: input.url, headers: { 'content-type': 'image/jpeg' }, body: JPEG };
    }
    return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
  };
  const baikeLoader: NonNullable<MetadataDeps['baikeLoader']> = async (url) => ({
    status: 200,
    finalUrl: url,
    html: state.baikeHtml,
  });
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: () => false,
    logger: () => undefined,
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

async function createDrama(t: TestApp, payload: Record<string, unknown>): Promise<DramaDTO & { mediaType?: string }> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO & { mediaType?: string } }).drama;
}

interface DetailBody {
  totalEpisodes: number | null;
  mediaType: string;
  metadataProvider: string | null;
  metadataConfidence: number | null;
  metadataNote: string | null;
}

async function detail(t: TestApp, dramaId: number): Promise<DetailBody> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DetailBody;
}

interface RefreshBody {
  status: string;
  applied: {
    totalEpisodes?: { before: number | null; after: number };
    mediaType?: { before: string; after: string };
  };
  suggestion: { mediaType?: string | null; ambiguous?: boolean; confidence?: number } | null;
  suggestions: Array<{ mediaType?: string | null; ambiguous?: boolean; confidence?: number }>;
}

async function refresh(t: TestApp, dramaId: number): Promise<RefreshBody> {
  const response = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, { force: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as RefreshBody;
}

function latestEventData(dramaId: number): Record<string, unknown> {
  const row = get<{ data_json: string }>(
    "SELECT data_json FROM events WHERE category = 'metadata' AND ref_id = ? ORDER BY id DESC LIMIT 1",
    String(dramaId),
  );
  return row ? (JSON.parse(row.data_json) as Record<string, unknown>) : {};
}

async function resetAll(): Promise<void> {
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  resetMetadataDeps();
  clearMetadataCache();
}

/* ------------------------------------------------------------------ */
/* classification unit tests                                          */
/* ------------------------------------------------------------------ */

test('百科分类：类型=电视剧/电影，冲突标 ambiguous，无信号为 null 且不污染歧义', () => {
  const tv = parseBaikeHtml(baikeHtml({ type: '电视剧', episodes: 40 }));
  assert.equal(tv.mediaType, 'tv');
  assert.equal(tv.ambiguous, false);

  const movie = parseBaikeHtml(baikeHtml({ type: '电影', episodes: 120, title: '尚公主' }));
  assert.equal(movie.mediaType, 'movie');

  const conflict = parseBaikeHtml(
    baikeHtml({ type: '电影', episodes: 40, description: '尚公主是一部电视剧' }),
  );
  assert.equal(conflict.mediaType, null);
  assert.equal(conflict.ambiguous, true);

  const none = parseBaikeHtml(baikeHtml({ episodes: 40 }));
  assert.equal(none.mediaType, null);
  assert.equal(none.ambiguous, false, '无信号不应把整体建议标为歧义');
});

test('作品类型（task-45）参与 mediaType 分类信号：电视剧/电影/古装不误判', () => {
  const fixture = (type: string): string =>
    `<!doctype html><html><head><title>尚公主_百度百科</title></head><body>
<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt class="basicInfoItem">集&nbsp;&nbsp;数</dt><dd>40 集</dd></div>
  <div class="itemWrapper"><dt class="basicInfoItem">作品类型</dt><dd>${type}</dd></div>
</dl></body></html>`;

  const tv = parseBaikeHtml(fixture('电视剧'));
  assert.equal(tv.mediaType, 'tv');
  assert.deepEqual(tv.genres, ['电视剧']);

  const movie = parseBaikeHtml(fixture('电影、动作'));
  assert.equal(movie.mediaType, 'movie');
  assert.deepEqual(movie.genres, ['电影', '动作']);

  const neutral = parseBaikeHtml(fixture('古装、传奇'));
  assert.equal(neutral.mediaType, null, '古装/传奇不是 tv/movie 信号');
  assert.deepEqual(neutral.genres, ['古装', '传奇']);
});

test('豆瓣分类：sub_type 优先，标题标记兜底，无信号为 null', () => {
  const movie = parseDoubanSuggest(doubanJson('movie'), '尚公主');
  assert.equal(movie.hit?.mediaType, 'movie');

  const tv = parseDoubanSuggest(doubanJson('tv'), '尚公主');
  assert.equal(tv.hit?.mediaType, 'tv');

  const movieTitle = parseDoubanSuggest(doubanJson('', '尚公主 电影版'), '尚公主 电影版');
  assert.equal(movieTitle.hit?.mediaType, 'movie');

  const none = parseDoubanSuggest(doubanJson(''), '尚公主');
  assert.equal(none.hit?.mediaType, null, '通用 type=movie 不作为可写信号');
});

/* ------------------------------------------------------------------ */
/* API contract tests                                                 */
/* ------------------------------------------------------------------ */

test('API：创建默认 unknown、显式 tv/movie、GET/list 返回；非法值 400', async () => {
  const t = await createAuthedApp();
  try {
    const plain = await createDrama(t, { title: '默认剧' });
    assert.equal(plain.mediaType, 'unknown');
    assert.equal((await detail(t, plain.id)).mediaType, 'unknown');

    const tv = await createDrama(t, { title: '电视剧A', mediaType: 'tv' });
    assert.equal(tv.mediaType, 'tv');
    assert.equal((await detail(t, tv.id)).mediaType, 'tv');

    const movie = await createDrama(t, { title: '电影A', mediaType: 'movie' });
    assert.equal((await detail(t, movie.id)).mediaType, 'movie');

    const list = await t.client.get('/api/dramas');
    assert.equal(list.status, 200);
    const rows = (list.body as { dramas: Array<{ id: number; mediaType?: string }> }).dramas;
    assert.equal(rows.find((row) => row.id === tv.id)?.mediaType, 'tv');
    assert.equal(rows.find((row) => row.id === movie.id)?.mediaType, 'movie');

    const invalid = await t.client.post('/api/dramas', { title: '坏类型', mediaType: 'anime' });
    assert.equal(invalid.status, 400);
  } finally {
    await t.close();
  }
});

test('API：PATCH 手动设置 mediaType（audit=manual/1），PUT metadata 同理，非法值 400', async () => {
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '手动剧' });
    const patched = await t.client.patch(`/api/dramas/${drama.id}`, { mediaType: 'movie' });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((patched.body as { drama: { mediaType: string } }).drama.mediaType, 'movie');
    const afterPatch = await detail(t, drama.id);
    assert.equal(afterPatch.mediaType, 'movie');
    assert.equal(afterPatch.metadataProvider, 'manual');
    assert.equal(afterPatch.metadataConfidence, 1);
    assert.ok(afterPatch.metadataNote?.includes('手动'), afterPatch.metadataNote ?? '');

    const put = await t.client.put(`/api/dramas/${drama.id}/metadata`, { mediaType: 'tv' });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const afterPut = await detail(t, drama.id);
    assert.equal(afterPut.mediaType, 'tv');
    assert.equal(afterPut.metadataProvider, 'manual');

    const badPatch = await t.client.patch(`/api/dramas/${drama.id}`, { mediaType: 'anime' });
    assert.equal(badPatch.status, 400);
    const badPut = await t.client.put(`/api/dramas/${drama.id}/metadata`, { mediaType: 'anime' });
    assert.equal(badPut.status, 400);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* auto-classification via refresh                                    */
/* ------------------------------------------------------------------ */

test('高置信自动分类：电视剧 unknown→tv，applied/note/event 记录', async () => {
  const state: State = { baikeHtml: baikeHtml({ type: '电视剧', episodes: 40 }) };
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.mediaType, { before: 'unknown', after: 'tv' });
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.mediaType, 'tv');
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.metadataNote?.includes('媒体类型：电视剧'), after.metadataNote ?? '');
    const event = latestEventData(drama.id);
    assert.deepEqual(event.mediaType, { before: 'unknown', after: 'tv' });
  } finally {
    await resetAll();
    await t.close();
  }
});

test('低置信分类（D3 无集数 → 0.4）默认自动应用（task-43）', async () => {
  const state: State = { baikeHtml: baikeHtml({ type: '电影', episodes: null }) };
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026, mediaType: 'unknown' });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.mediaType, { before: 'unknown', after: 'movie' });
    assert.ok((body.suggestions[0]?.confidence ?? 1) <= 0.4);
    assert.equal((await detail(t, drama.id)).mediaType, 'movie');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('手动 movie 被高置信电视剧覆盖：applied before/after + “覆盖了手动媒体类型”', async () => {
  const state: State = { baikeHtml: baikeHtml({ type: '电视剧', episodes: 40 }) };
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const manual = await t.client.patch(`/api/dramas/${drama.id}`, { mediaType: 'movie' });
    assert.equal(manual.status, 200);
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.mediaType, { before: 'movie', after: 'tv' });
    const after = await detail(t, drama.id);
    assert.equal(after.mediaType, 'tv');
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.metadataNote?.includes('覆盖了手动媒体类型'), after.metadataNote ?? '');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('冲突信号（电影+电视剧描述）→ 媒体类型不写，其它字段仍自动应用（歧义留痕）', async () => {
  const state: State = {
    baikeHtml: baikeHtml({ type: '电影', episodes: 40, description: '尚公主是一部电视剧' }),
  };
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.equal(body.applied.mediaType, undefined, '冲突时分类为 null，不写媒体类型');
    assert.equal(body.suggestions[0]?.ambiguous, true);
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.mediaType, 'unknown');
    assert.ok(after.metadataNote?.includes('歧义'), after.metadataNote ?? '');
  } finally {
    await resetAll();
    await t.close();
  }
});

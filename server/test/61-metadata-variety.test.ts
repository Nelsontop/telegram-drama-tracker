/**
 * variety plan §4: metadata classification of 综艺节目 (variety).
 *
 * Covers:
 *  - 百度百科 infoBox 类型「真人秀」/「友情治愈纪实真人秀」→ variety;
 *    variety wins over same-page 季播/分集 (tv) hints and does not turn a
 *    tv+movie page into a conflict;
 *  - 豆瓣 `sub_type='真人秀'` → variety; generic `type:'movie'` alone stays null;
 *  - refresh applies variety: drama.mediaType + applied.mediaType
 *    {before:'unknown', after:'variety'} + audit note/event;
 *  - tv/movie classification regression.
 *
 * Run: node --test server/test/61-metadata-variety.test.ts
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
    '<div class="itemWrapper"><dt class="basicInfoItem">首播时间</dt><dd>2026年11月05日</dd></div>',
  );
  if (options.type) {
    rows.push(`<div class="itemWrapper"><dt class="basicInfoItem">类型</dt><dd>${options.type}</dd></div>`);
  }
  const description =
    options.description !== undefined
      ? `<meta name="description" content="${options.description}" />`
      : '';
  return `<!doctype html><html><head>
<title>${options.title ?? '后会友期'}_百度百科</title>
${description}
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body><dl class="basicInfoBlock_a1b2">${rows.join('')}</dl></body></html>`;
}

function doubanJson(subType: string, title = '后会友期'): string {
  return JSON.stringify([
    {
      id: '99999999',
      title,
      subTitle: title,
      year: '2026',
      episode: '12',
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

async function createDrama(
  t: TestApp,
  payload: Record<string, unknown>,
): Promise<DramaDTO & { mediaType?: string }> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO & { mediaType?: string } }).drama;
}

interface DetailBody {
  totalEpisodes: number | null;
  mediaType: string;
  metadataProvider: string | null;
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

test('百科分类：类型=真人秀 / 友情治愈纪实真人秀 → variety', () => {
  const variety = parseBaikeHtml(baikeHtml({ type: '真人秀', episodes: 12 }));
  assert.equal(variety.mediaType, 'variety');
  assert.equal(variety.ambiguous, false);

  const realValue = parseBaikeHtml(baikeHtml({ type: '友情治愈纪实真人秀', episodes: 12 }));
  assert.equal(realValue.mediaType, 'variety');
  assert.equal(realValue.ambiguous, false);
});

test('百科分类：variety 优先于同页 季播/分集 弱信号，且不与电影信号冲突', () => {
  const weakTv = parseBaikeHtml(
    baikeHtml({ type: '真人秀', episodes: 12, description: '季播节目，分集播出' }),
  );
  assert.equal(weakTv.mediaType, 'variety');
  assert.equal(weakTv.ambiguous, false);

  const withMovieWord = parseBaikeHtml(
    baikeHtml({ type: '综艺', episodes: 12, description: '院线上映的电影版另见词条' }),
  );
  assert.equal(withMovieWord.mediaType, 'variety', 'variety 不应被判成 tv∧movie 冲突');
  assert.equal(withMovieWord.ambiguous, false);
});

test('百科分类回归：类型=电视剧 → tv，类型=电影 → movie', () => {
  const tv = parseBaikeHtml(baikeHtml({ type: '电视剧', episodes: 40 }));
  assert.equal(tv.mediaType, 'tv');
  assert.equal(tv.ambiguous, false);

  const movie = parseBaikeHtml(baikeHtml({ type: '电影', episodes: 120 }));
  assert.equal(movie.mediaType, 'movie');
  assert.equal(movie.ambiguous, false);
});

test('豆瓣分类：sub_type=真人秀 → variety；通用 type=movie 无其它信号 → null', () => {
  const variety = parseDoubanSuggest(doubanJson('真人秀'), '后会友期');
  assert.equal(variety.hit?.mediaType, 'variety');

  const titleMarker = parseDoubanSuggest(doubanJson('', '后会友期 综艺'), '后会友期 综艺');
  assert.equal(titleMarker.hit?.mediaType, 'variety');

  const none = parseDoubanSuggest(doubanJson(''), '后会友期');
  assert.equal(none.hit?.mediaType, null, '通用 type=movie 不作为可写信号');
});

test('豆瓣分类回归：sub_type=tv/movie 仍按原逻辑', () => {
  assert.equal(parseDoubanSuggest(doubanJson('tv'), '后会友期').hit?.mediaType, 'tv');
  assert.equal(parseDoubanSuggest(doubanJson('movie'), '后会友期').hit?.mediaType, 'movie');
});

/* ------------------------------------------------------------------ */
/* refresh applies variety                                            */
/* ------------------------------------------------------------------ */

test('refresh：百科真人秀 → drama.mediaType=variety，applied before/after + 审计', async () => {
  const state: State = { baikeHtml: baikeHtml({ type: '友情治愈纪实真人秀', episodes: 12 }) };
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '后会友期', year: 2026 });
    assert.equal(drama.mediaType, 'unknown');
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.mediaType, { before: 'unknown', after: 'variety' });
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 12 });
    const after = await detail(t, drama.id);
    assert.equal(after.mediaType, 'variety');
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.metadataNote?.includes('媒体类型：综艺节目'), after.metadataNote ?? '');
    const event = latestEventData(drama.id);
    assert.deepEqual(event.mediaType, { before: 'unknown', after: 'variety' });
  } finally {
    await resetAll();
    await t.close();
  }
});

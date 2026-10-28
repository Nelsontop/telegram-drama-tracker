/**
 * task-24: metadata enrichment providers + orchestration (fake providers, no
 * external network). Covers parsing, confidence/ambiguity, cache (positive,
 * negative), captcha circuit breaker, auto-apply rules (empty field + confidence
 * ≥0.7), manual override priority, poster download/validation and queue
 * serialisation.
 *
 * Run: node --test server/test/22-metadata.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get, run } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import {
  resetMetadataRuntimeForTests,
  computeSuggestion,
  type MetadataDramaContext,
} from '../src/services/metadata/index.ts';
import { resetMetadataQueueForTests, metadataQueueIdle } from '../src/services/metadata/queue.ts';
import { parseBaikeHtml, fetchBaikeMetadata, resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { parseDoubanSuggest, parseDoubanSubjectEpisodes } from '../src/services/metadata/douban.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import type {
  DramaMetadataSuggestion,
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
  RawMetadataHit,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const DOUBAN_SHANG_GONGZHU_JSON = JSON.stringify([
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

const DOUBAN_QINGYU_MULTI_SEASON_JSON = JSON.stringify([
  { id: '1', title: '庆余年 第一季', subTitle: '庆余年 第一季', year: '2019', episode: '46', img: 'https://img3.doubanio.com/1.jpg', type: 'movie' },
  { id: '2', title: '庆余年 第二季', subTitle: '庆余年 第二季', year: '2024', episode: '36', img: 'https://img3.doubanio.com/2.jpg', type: 'movie' },
  { id: '3', title: '庆余年 第三季', subTitle: '庆余年 第三季', year: '2026', episode: '', img: 'https://img3.doubanio.com/3.jpg', type: 'movie' },
]);

function baikeDomFixture(): string {
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
<dl class="basicInfoBlock_a1b2"><div class="itemWrapper_c3d4">
  <dt class="basicInfoItem_e5f6">集&nbsp;&nbsp;数</dt><dd>40 集</dd>
</div><div class="itemWrapper_c3d4">
  <dt class="basicInfoItem_e5f6">首播时间</dt><dd>2026年10月23日</dd>
</div></dl>
</body></html>`;
}

function baikeEmbeddedJsonFixture(): string {
  return `<!doctype html><html><head><title>庆余年 第二季_百度百科</title></head><body>
<script>window.__DATA__ = {"moduleList":[{"title":"集数","value":"46 集"},{"title":"首播时间","value":"2024年5月16日"}]};</script>
<div id="app"></div></body></html>`;
}

function baikeCaptchaFixture(): string {
  return `<!doctype html><html><head><title>百度安全验证</title></head><body>百度安全验证 请完成下方验证后继续操作</body></html>`;
}

const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 0x11),
  Buffer.from([0xff, 0xd9]),
]);

/* ------------------------------------------------------------------ */
/* harness                                                            */
/* ------------------------------------------------------------------ */

interface FakeHttpOptions {
  doubanJson?: () => string | null;
  doubanStatus?: number;
  subjectHtml?: string;
  posterBytes?: Buffer;
  posterContentType?: string;
  delayMs?: number;
}

interface FakeHttp {
  fetcher: MetadataFetcher;
  calls: string[];
  concurrency: { active: number; max: number };
}

function makeFakeHttp(options: FakeHttpOptions = {}): FakeHttp {
  const calls: string[] = [];
  const concurrency = { active: 0, max: 0 };
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    calls.push(input.url);
    concurrency.active += 1;
    concurrency.max = Math.max(concurrency.max, concurrency.active);
    try {
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      if (input.url.includes('/j/subject_suggest')) {
        const json = options.doubanJson ? options.doubanJson() : DOUBAN_SHANG_GONGZHU_JSON;
        const status = options.doubanStatus ?? (json === null ? 500 : 200);
        return {
          status,
          url: input.url,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(json ?? '', 'utf8'),
        };
      }
      if (input.url.includes('/subject/')) {
        return {
          status: 200,
          url: input.url,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(options.subjectHtml ?? '<html><body>集数:</span>40 集</body></html>', 'utf8'),
        };
      }
      if (input.url.includes('poster')) {
        return {
          status: 200,
          url: input.url,
          headers: { 'content-type': options.posterContentType ?? 'image/jpeg' },
          body: options.posterBytes ?? JPEG_BYTES,
        };
      }
      return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
    } finally {
      concurrency.active -= 1;
    }
  };
  return { fetcher, calls, concurrency };
}

interface FakeBaike {
  loader: NonNullable<MetadataDeps['baikeLoader']>;
  calls: string[];
}

function makeFakeBaike(results: Array<{ status: number; html: string } | (() => { status: number; html: string })>): FakeBaike {
  const calls: string[] = [];
  let index = 0;
  const loader: NonNullable<MetadataDeps['baikeLoader']> = async (
    url: string,
    _options: { timeoutMs: number },
  ) => {
    calls.push(url);
    const entry = results[Math.min(index, results.length - 1)];
    index += 1;
    const value = typeof entry === 'function' ? entry() : entry;
    return { status: value.status, finalUrl: url, html: value.html };
  };
  return { loader, calls };
}

const sleepCalls: number[] = [];

function installDeps(input: {
  http?: FakeHttp;
  baike?: FakeBaike;
  autoEnrich?: boolean;
}): void {
  const http = input.http ?? makeFakeHttp();
  configureMetadataDeps({
    fetcher: http.fetcher,
    baikeLoader:
      input.baike?.loader ??
      (async () => ({ status: 404, finalUrl: '', html: '' })),
    now: () => new Date(),
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    autoEnrich: () => input.autoEnrich === true,
    logger: () => undefined,
  });
}

async function createMetadataApp(): Promise<TestApp> {
  // Deps must already be installed by the test (installDeps) so its fake
  // providers/counters are the ones actually used by the app.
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

interface MetadataDramaBody {
  totalEpisodes: number | null;
  posterUrl: string | null;
  metadataProvider: string | null;
  metadataConfidence: number | null;
  metadataFetchedAt: string | null;
  metadataNote: string | null;
}

async function getMetadataDrama(t: TestApp, dramaId: number): Promise<MetadataDramaBody> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as MetadataDramaBody;
}

function contextOf(overrides: Partial<MetadataDramaContext> = {}): MetadataDramaContext {
  return {
    id: 1,
    title: '尚公主',
    aliases: [],
    year: null,
    totalEpisodes: null,
    posterUrl: null,
    ...overrides,
  };
}

function rawHit(overrides: Partial<RawMetadataHit> = {}): RawMetadataHit {
  return {
    provider: 'douban',
    providerItemId: '35861007',
    matchedTitle: '尚公主',
    totalEpisodes: 40,
    season: null,
    firstAirDate: '2026-01-01',
    posterUrl: 'https://img3.doubanio.com/poster.jpg',
    sourceUrl: 'https://movie.douban.com/subject/35861007/',
    ambiguous: false,
    note: null,
    ...overrides,
  };
}

function resetAll(): Promise<void> {
  return (async () => {
    await resetMetadataRuntimeForTests();
    resetMetadataQueueForTests();
    resetMetadataDeps();
    clearMetadataCache();
  })();
}

/** Number of `category='metadata'` audit events for a drama. */
function metadataEventCount(dramaId: number): number {
  const row = get<{ total: number }>(
    "SELECT COUNT(*) AS total FROM events WHERE category = 'metadata' AND ref_id = ?",
    String(dramaId),
  );
  return row ? Number(row.total) : 0;
}

/* ------------------------------------------------------------------ */
/* parser tests (fixtures from artifacts/metadata-probe snippets)      */
/* ------------------------------------------------------------------ */

test('百科解析：DOM infoBox（NBSP 键名）+ og:image + 首播日期', () => {
  const parsed = parseBaikeHtml(baikeDomFixture(), 'https://baike.baidu.com/item/尚公主');
  assert.equal(parsed.captcha, false);
  assert.equal(parsed.matchedTitle, '尚公主');
  assert.equal(parsed.totalEpisodes, 40);
  assert.equal(parsed.firstAirDate, '2026-10-23');
  assert.equal(parsed.posterUrl, 'https://bkimg.cdn.bcebos.com/pic/poster.jpg');
});

test('百科解析：嵌入 JSON 兜底、季号识别与验证码页', () => {
  const embedded = parseBaikeHtml(baikeEmbeddedJsonFixture());
  assert.equal(embedded.totalEpisodes, 46);
  assert.equal(embedded.season, 2);
  assert.equal(embedded.firstAirDate, '2024-05-16');

  const captcha = parseBaikeHtml(baikeCaptchaFixture(), 'https://baike.baidu.com/item/x');
  assert.equal(captcha.captcha, true);
  assert.equal(captcha.totalEpisodes, null);
});

test('豆瓣解析：suggest 字段映射、多季歧义与 subject 兜底集数', () => {
  const single = parseDoubanSuggest(DOUBAN_SHANG_GONGZHU_JSON, '尚公主');
  assert.ok(single.hit);
  assert.equal(single.hit?.totalEpisodes, 40);
  assert.equal(single.hit?.providerItemId, '35861007');
  assert.equal(single.hit?.posterUrl?.includes('doubanio'), true);
  assert.equal(single.hit?.ambiguous, false);

  const multi = parseDoubanSuggest(DOUBAN_QINGYU_MULTI_SEASON_JSON, '庆余年');
  assert.ok(multi.hit);
  assert.equal(multi.hit?.ambiguous, true, '多季条目需要人工确认');
  assert.equal(multi.hit?.season, 1);
  assert.equal(multi.hit?.totalEpisodes, 46);

  const empty = parseDoubanSuggest('[]', '不存在');
  assert.equal(empty.empty, true);
  assert.equal(empty.hit, null);

  assert.equal(parseDoubanSubjectEpisodes('<p><span>集数:</span> 36 集</p>'), 36);
});

test('confidence/ambiguous 规则（报告 §5）', () => {
  const exactWithYear = computeSuggestion(contextOf({ year: 2026 }), rawHit(), '2026-10-27T00:00:00.000Z');
  assert.equal(exactWithYear.confidence, 0.9);
  assert.equal(exactWithYear.ambiguous, false);

  const exactNoYear = computeSuggestion(contextOf({ year: null }), rawHit(), '2026-10-27T00:00:00.000Z');
  assert.equal(exactNoYear.confidence, 0.75);

  // 第一季度剧名 vs 命中「第二季」→ 降置信 + ambiguous。
  const seasonMismatch = computeSuggestion(
    contextOf({ title: '庆余年', year: 2019 }),
    rawHit({ matchedTitle: '庆余年 第二季', totalEpisodes: 36, season: 2, firstAirDate: '2024-01-01' }),
    '2026-10-27T00:00:00.000Z',
  );
  assert.equal(seasonMismatch.ambiguous, true);
  assert.ok(seasonMismatch.confidence <= 0.6);

  const containsOnly = computeSuggestion(
    contextOf({ title: '公主' }),
    rawHit({ matchedTitle: '尚公主' }),
    '2026-10-27T00:00:00.000Z',
  );
  assert.equal(containsOnly.confidence, 0.4);
  assert.equal(containsOnly.ambiguous, true);
});

/* ------------------------------------------------------------------ */
/* provider runtime: rate limit + breaker                              */
/* ------------------------------------------------------------------ */

test('百科限速 ≥5s、最多 2 次尝试；验证码立即熔断 24h 且不再请求', async () => {
  resetBaikeRuntimeForTests();
  sleepCalls.length = 0;
  const baike = makeFakeBaike([
    { status: 200, html: '<html><head><title>尚公主_百度百科</title></head><body>无信息</body></html>' },
    { status: 200, html: baikeDomFixture() },
  ]);
  installDeps({ baike });
  const result = await fetchBaikeMetadata('尚公主', { deadlineMs: Date.now() + 20_000 });
  assert.equal(result.attempts, 2);
  assert.equal(result.hit?.totalEpisodes, 40);
  // The limiter computes the remaining wait from wall-clock ms; allow 1ms of
  // truncation between the elapsed-time measurement and the sleep call.
  assert.ok(
    sleepCalls.some((ms) => ms >= 4_999),
    `需 ≥5s 间隔，实际 ${sleepCalls.join(',')}`,
  );

  // Captcha → breaker; the next call must not touch the loader again.
  resetBaikeRuntimeForTests();
  const captchaBaike = makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]);
  installDeps({ baike: captchaBaike });
  const first = await fetchBaikeMetadata('尚公主', { deadlineMs: Date.now() + 20_000 });
  assert.equal(first.captcha, true);
  assert.equal(first.breakerOpen, true);
  assert.equal(captchaBaike.calls.length, 1);
  const second = await fetchBaikeMetadata('尚公主', { deadlineMs: Date.now() + 20_000 });
  assert.equal(second.breakerOpen, true);
  assert.equal(second.attempts, 0);
  assert.equal(captchaBaike.calls.length, 1, '熔断后不得再请求百科');
});

/* ------------------------------------------------------------------ */
/* orchestration via HTTP                                             */
/* ------------------------------------------------------------------ */

test('自动补齐：空字段 + 高置信度才写入（集数 + 本地封面 + 审计列）', async () => {
  const http = makeFakeHttp();
  const baike = makeFakeBaike([{ status: 400, html: '' }]);
  installDeps({ http, baike });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const refreshed = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const body = refreshed.body as {
      status: string;
      applied: {
        totalEpisodes?: { before: number | null; after: number };
        poster?: { replaced: boolean; before: string | null; after: string };
      };
      suggestions: DramaMetadataSuggestion[];
      suggestion: DramaMetadataSuggestion | null;
      message: string;
    };
    assert.equal(body.status, 'applied');
    // task-30: applied carries before/after (first fill: before=null).
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 });
    assert.deepEqual(body.applied.poster, {
      replaced: false,
      before: null,
      after: `/api/dramas/${drama.id}/poster`,
    });
    assert.equal(body.suggestion?.provider, 'douban');
    assert.ok(body.message.includes('总集数'));
    assert.equal(metadataEventCount(drama.id), 1);
    const suggestion = body.suggestions.find((item) => item.provider === 'douban');
    assert.ok(suggestion);
    assert.equal(suggestion?.totalEpisodes, 40);
    assert.equal(suggestion?.confidence, 0.9);
    assert.ok(suggestion?.poster?.localPath.startsWith('posters/'));

    const detail = await getMetadataDrama(t, drama.id);
    assert.equal(detail.totalEpisodes, 40);
    assert.equal(detail.posterUrl, `/api/dramas/${drama.id}/poster`);
    assert.equal(detail.metadataProvider, 'douban');
    assert.equal(detail.metadataConfidence, 0.9);
    assert.ok(detail.metadataFetchedAt);

    // Poster is served locally with the right content type/bytes.
    const poster = await t.client.get(`/api/dramas/${drama.id}/poster`);
    assert.equal(poster.status, 200);
    assert.match(String(poster.headers['content-type']), /image\/jpeg/);
    assert.deepEqual((poster.body as Buffer).length, JPEG_BYTES.length);
    const posterFiles = http.calls.filter((url) => url.includes('poster'));
    assert.equal(posterFiles.length, 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('task-30：高置信度覆盖已有总集数/海报，重复 refresh 幂等且不重复写事件', async () => {
  const http = makeFakeHttp();
  installDeps({ http, baike: makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]) });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, {
      title: '尚公主',
      year: 2026,
      totalEpisodes: 10,
      posterUrl: 'https://example.com/manual-poster.jpg',
    });
    const first = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstBody = first.body as {
      status: string;
      applied: {
        totalEpisodes?: { before: number | null; after: number };
        poster?: { replaced: boolean; before: string | null; after: string };
      };
    };
    // Higher confidence overwrites an existing (non-manual) value (task-30).
    assert.equal(firstBody.status, 'applied');
    assert.deepEqual(firstBody.applied.totalEpisodes, { before: 10, after: 40 });
    assert.deepEqual(firstBody.applied.poster, {
      replaced: true,
      before: 'https://example.com/manual-poster.jpg',
      after: `/api/dramas/${drama.id}/poster`,
    });
    const afterFirst = await getMetadataDrama(t, drama.id);
    assert.equal(afterFirst.totalEpisodes, 40);
    assert.equal(afterFirst.posterUrl, `/api/dramas/${drama.id}/poster`);
    assert.ok(afterFirst.metadataNote?.includes('10 → 40'), afterFirst.metadataNote ?? '');
    assert.equal(metadataEventCount(drama.id), 1);

    const callsAfterFirst = http.calls.filter((url) => url.includes('/j/subject_suggest')).length;
    assert.equal(callsAfterFirst, 1);
    const second = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(second.status, 200);
    // task-43: suggestions are always "applied"; unchanged values → applied with {}.
    assert.equal((second.body as { status: string }).status, 'applied', '有建议时 status=applied');
    assert.deepEqual((second.body as { applied: unknown }).applied, {});
    const callsAfterSecond = http.calls.filter((url) => url.includes('/j/subject_suggest')).length;
    assert.equal(callsAfterSecond, 1, '缓存命中不应再次请求 provider');
    assert.equal(metadataEventCount(drama.id), 1, '无变化不重复写事件');
    const afterSecond = await getMetadataDrama(t, drama.id);
    assert.equal(afterSecond.totalEpisodes, 40);
    assert.ok(
      (second.body as { suggestions: DramaMetadataSuggestion[] }).suggestions.length > 0,
      '仍应返回建议供 UI 展示',
    );
  } finally {
    await resetAll();
    await t.close();
  }
});

test('ambiguous/低置信默认自动应用（task-43）；熔断后走豆瓣回退', async () => {
  const http = makeFakeHttp({ doubanJson: () => DOUBAN_QINGYU_MULTI_SEASON_JSON });
  const baike = makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]);
  installDeps({ http, baike });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, { title: '庆余年' });
    const refreshed = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const body = refreshed.body as {
      status: string;
      applied: { totalEpisodes?: { before: number | null; after: number } };
      suggestions: DramaMetadataSuggestion[];
      providerNotes: string[];
    };
    // task-43: ambiguous suggestions are applied by default (no manual gate).
    assert.equal(body.status, 'applied');
    assert.ok(body.applied.totalEpisodes, JSON.stringify(body.applied));
    assert.ok(body.suggestions.some((item) => item.ambiguous));
    assert.ok(body.providerNotes.some((note) => note.includes('熔断')));
    const detail = await getMetadataDrama(t, drama.id);
    assert.equal(detail.totalEpisodes, body.applied.totalEpisodes?.after);
    assert.ok(detail.metadataNote?.includes('自动应用'), detail.metadataNote ?? '');
    assert.ok(detail.metadataNote?.includes('歧义'), detail.metadataNote ?? '');

    // Breaker: a forced refresh must not call the baike loader again.
    const before = baike.calls.length;
    const forced = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, { force: true });
    assert.equal(forced.status, 200);
    assert.equal(baike.calls.length, before, '熔断期内不得再请求百科');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('封面下载/校验失败不影响集数写入；无封面时海报路由 404', async () => {
  const http = makeFakeHttp({
    posterBytes: Buffer.from('<html>not an image</html>'),
    posterContentType: 'text/html',
  });
  installDeps({ http, baike: makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]) });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const refreshed = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const body = refreshed.body as {
      applied: {
        totalEpisodes?: { before: number | null; after: number };
        poster?: unknown;
      };
    };
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 }, '封面失败不阻塞集数');
    assert.equal(body.applied.poster, undefined);
    const detail = await getMetadataDrama(t, drama.id);
    assert.equal(detail.totalEpisodes, 40);
    assert.equal(detail.posterUrl, null);

    const poster = await t.client.get(`/api/dramas/${drama.id}/poster`);
    assert.equal(poster.status, 404);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('手动覆盖 provider=manual/confidence=1；高置信刷新可覆盖 manual 值并记录', async () => {
  const http = makeFakeHttp();
  installDeps({ http, baike: makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]) });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, { title: '尚公主' });
    const manual = await t.client.put(`/api/dramas/${drama.id}/metadata`, {
      totalEpisodes: 46,
      poster: `/api/dramas/${drama.id}/poster`,
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    const detail = await getMetadataDrama(t, drama.id);
    assert.equal(detail.totalEpisodes, 46);
    assert.equal(detail.metadataProvider, 'manual');
    assert.equal(detail.metadataConfidence, 1);
    assert.ok(detail.metadataNote?.includes('手动'));

    // task-30: a high-confidence refresh MAY overwrite manual values, with audit.
    const refreshed = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, { force: true });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.deepEqual((refreshed.body as { applied: { totalEpisodes?: unknown } }).applied.totalEpisodes, {
      before: 46,
      after: 40,
    });
    const afterRefresh = await getMetadataDrama(t, drama.id);
    assert.equal(afterRefresh.totalEpisodes, 40);
    assert.ok(afterRefresh.metadataNote?.includes('覆盖了手动值'), afterRefresh.metadataNote ?? '');

    // Validation: invalid poster scheme / out-of-range episodes.
    const badPoster = await t.client.put(`/api/dramas/${drama.id}/metadata`, { poster: 'ftp://x' });
    assert.equal(badPoster.status, 400);
    const badEpisodes = await t.client.put(`/api/dramas/${drama.id}/metadata`, { totalEpisodes: 0 });
    assert.equal(badEpisodes.status, 400);
    const empty = await t.client.put(`/api/dramas/${drama.id}/metadata`, {});
    assert.equal(empty.status, 400);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('创建剧集不阻塞（<2s），后台队列最终补齐且全局串行', async () => {
  const http = makeFakeHttp({ delayMs: 120 });
  installDeps({ http, baike: makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]), autoEnrich: true });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const startedAt = Date.now();
    const first = await createDrama(t, { title: '尚公主', year: 2026 });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 2_000, `创建请求不应被 enrichment 阻塞（${elapsed}ms）`);

    // A second drama while the first job is still queued → still serial.
    const second = await createDrama(t, { title: '尚公主 2' });
    await metadataQueueIdle();
    assert.equal(http.concurrency.max, 1, 'provider 请求必须串行');

    const firstDetail = await getMetadataDrama(t, first.id);
    assert.equal(firstDetail.totalEpisodes, 40);
    assert.equal(firstDetail.metadataProvider, 'douban');
    // Second drama matches the same suggest fixture (contains match → not applied).
    const secondDetail = await getMetadataDrama(t, second.id);
    assert.equal(secondDetail.metadataProvider !== null, true);
  } finally {
    await resetAll();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* cache internals                                                    */
/* ------------------------------------------------------------------ */

test('负缓存：provider 失败 1 天内不再请求（force 可绕过）', async () => {
  let fail = true;
  const http = makeFakeHttp({
    doubanJson: () => (fail ? null : DOUBAN_SHANG_GONGZHU_JSON),
  });
  installDeps({ http, baike: makeFakeBaike([{ status: 403, html: baikeCaptchaFixture() }]) });
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createMetadataApp();
  try {
    const drama = await createDrama(t, { title: '尚公主' });
    const first = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(first.status, 200);
    assert.equal((first.body as { status: string }).status, 'no_match');
    const callsAfterFirst = http.calls.filter((url) => url.includes('/j/subject_suggest')).length;
    assert.equal(callsAfterFirst, 1);

    fail = false;
    const cached = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, {});
    assert.equal(cached.status, 200);
    assert.equal((cached.body as { status: string }).status, 'no_match', '命中负缓存');
    assert.equal(
      http.calls.filter((url) => url.includes('/j/subject_suggest')).length,
      callsAfterFirst,
      '负缓存期内不应重新请求',
    );

    const forced = await t.client.post(`/api/dramas/${drama.id}/metadata/refresh`, { force: true });
    assert.equal(forced.status, 200);
    assert.equal((forced.body as { status: string }).status, 'applied', 'force 绕过缓存');
    assert.equal((await getMetadataDrama(t, drama.id)).totalEpisodes, 40);
  } finally {
    await resetAll();
    await t.close();
  }
});

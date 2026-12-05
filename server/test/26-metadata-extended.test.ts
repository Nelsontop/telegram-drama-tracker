/**
 * task-32: extended metadata (synopsis / cast / directors / first air date /
 * genres / region / language / episode runtime).
 *
 * Covers:
 *  - baike infoBox parsing incl. NBSP/full-width keys, aliases, reference markers,
 *    synopsis extraction + 500-char truncation and generic-logo filtering;
 *  - D3 hardening: a hit without 集数 is low-confidence (≤0.4) and never overwrites;
 *  - D2: metadata browser proxy resolution honours application settings first;
 *  - high-confidence overwrite of existing values for the new fields, manual
 *    override API and `applied`/GET exposure contract.
 *
 * Run: node --test server/test/26-metadata-extended.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import {
  computeSuggestion,
  resetMetadataRuntimeForTests,
  type MetadataDramaContext,
} from '../src/services/metadata/index.ts';
import { metadataQueueIdle, resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import { baikeUsesProxy, parseBaikeHtml, resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { metadataUsesProxy } from '../src/services/metadata/deps.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import { updateSettings } from '../src/services/settings.ts';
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

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(64, 0x21),
  Buffer.from([0xff, 0xd9]),
]);

function infoBox(extraRows = ''): string {
  return `<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt class="basicInfoItem">集&nbsp;&nbsp;数</dt><dd>40 集</dd></div>
  <div class="itemWrapper"><dt class="basicInfoItem">首播时间</dt><dd>2026年10月23日</dd></div>
  ${extraRows}
</dl>`;
}

function fullExtraRows(): string {
  return [
    '<div class="itemWrapper"><dt>主演</dt><dd>张三[1]、李四、张三</dd></div>',
    '<div class="itemWrapper"><dt>导演</dt><dd>王五、赵六</dd></div>',
    '<div class="itemWrapper"><dt>类型</dt><dd>古装 / 爱情</dd></div>',
    '<div class="itemWrapper"><dt>制片国家/地区</dt><dd>中国大陆</dd></div>',
    '<div class="itemWrapper"><dt>语言</dt><dd>汉语普通话</dd></div>',
    '<div class="itemWrapper"><dt>单集片长</dt><dd>45分钟</dd></div>',
  ].join('\n  ');
}

function synopsisSection(text = '长公主与将军相知相守的古装爱情故事。'): string {
  return `<h2 class="heading"><span>剧情简介</span></h2>
<div class="para"><p>${text}</p><p>第二段剧情补充。</p></div>
<h2>演员表</h2>`;
}

function fullBaikeFixture(): string {
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
${infoBox(fullExtraRows())}
${synopsisSection()}
</body></html>`;
}

function minimalBaikeFixture(): string {
  return `<!doctype html><html><head><title>尚公主_百度百科</title></head><body>
${infoBox('')}
${synopsisSection()}
</body></html>`;
}

function noEpisodesBaikeFixture(): string {
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
<dl class="basicInfoBlock_a1b2"><div class="itemWrapper">
  <dt>主演</dt><dd>张三</dd>
</div></dl>
${synopsisSection()}
</body></html>`;
}

/** Only 集数/首播时间 — used to prove provider-null fields never clear values. */
function plainEpisodesFixture(): string {
  return `<!doctype html><html><head><title>尚公主_百度百科</title></head><body>
${infoBox('')}
</body></html>`;
}

function genericLogoFixture(): string {
  const longText = '这是一段用于验证截断的剧情简介。'.repeat(40);
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://baikebcs.bdimg.com/baike-front-resources/static/logo/baike.png" />
</head><body>
${infoBox('<div class="itemWrapper"><dt>主演</dt><dd>张三</dd></div>')}
${synopsisSection(longText)}
</body></html>`;
}

/* ------------------------------------------------------------------ */
/* fake deps                                                          */
/* ------------------------------------------------------------------ */

interface DepsState {
  baikeHtml: string;
  baikeStatus: number;
  posterBytes: Buffer;
  posterCalls: number;
  logEvents: Array<{ event: string; message?: string }>;
}

function makeState(overrides: Partial<DepsState> = {}): DepsState {
  return {
    baikeHtml: fullBaikeFixture(),
    baikeStatus: 200,
    posterBytes: JPEG,
    posterCalls: 0,
    logEvents: [],
    ...overrides,
  };
}

function installDeps(state: DepsState): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    // Douban is intentionally unavailable in these tests: the baike path wins.
    if (input.url.includes('/j/subject_suggest')) {
      return { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
    }
    if (input.url.includes('poster')) {
      state.posterCalls += 1;
      return {
        status: 200,
        url: input.url,
        headers: { 'content-type': 'image/jpeg' },
        body: state.posterBytes,
      };
    }
    return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
  };
  const baikeLoader: NonNullable<MetadataDeps['baikeLoader']> = async (url) => ({
    status: state.baikeStatus,
    finalUrl: url,
    html: state.baikeHtml,
  });
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: () => false,
    logger: (event) => {
      state.logEvents.push({ event: event.event, message: event.message });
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

interface ExtraAppliedField<T> {
  before: T;
  after: T;
}

interface RefreshBody {
  status: string;
  applied: {
    totalEpisodes?: { before: number | null; after: number };
    synopsis?: ExtraAppliedField<string | null>;
    cast?: ExtraAppliedField<string[]>;
    directors?: ExtraAppliedField<string[]>;
    genres?: ExtraAppliedField<string[]>;
    firstAirDate?: ExtraAppliedField<string | null>;
    region?: ExtraAppliedField<string | null>;
    language?: ExtraAppliedField<string | null>;
    episodeRuntime?: ExtraAppliedField<string | null>;
  };
  suggestion: DramaMetadataSuggestion | null;
  suggestions: DramaMetadataSuggestion[];
  message: string;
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
  metadataProvider: string | null;
  metadataNote: string | null;
  synopsis: string | null;
  cast: string[];
  directors: string[];
  firstAirDate: string | null;
  genres: string[];
  region: string | null;
  language: string | null;
  episodeRuntime: string | null;
}

async function detail(t: TestApp, dramaId: number): Promise<DramaDetail> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DramaDetail;
}

function latestEventData(dramaId: number): Record<string, unknown> {
  const row = get<{ data_json: string }>(
    "SELECT data_json FROM events WHERE category = 'metadata' AND ref_id = ? ORDER BY id DESC LIMIT 1",
    String(dramaId),
  );
  return row ? (JSON.parse(row.data_json) as Record<string, unknown>) : {};
}

function eventCount(dramaId: number): number {
  const row = get<{ total: number }>(
    "SELECT COUNT(*) AS total FROM events WHERE category = 'metadata' AND ref_id = ?",
    String(dramaId),
  );
  return Number(row?.total ?? 0);
}

async function resetAll(): Promise<void> {
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  resetMetadataDeps();
  clearMetadataCache();
}

/* ------------------------------------------------------------------ */
/* parser tests                                                       */
/* ------------------------------------------------------------------ */

test('百科解析扩展：infoBox 全字段（NBSP 键名/引用标记/数组去重/剧情简介）', () => {
  const parsed = parseBaikeHtml(fullBaikeFixture(), 'https://baike.baidu.com/item/尚公主');
  assert.equal(parsed.captcha, false);
  assert.equal(parsed.matchedTitle, '尚公主');
  assert.equal(parsed.totalEpisodes, 40);
  assert.equal(parsed.firstAirDate, '2026-10-23');
  assert.deepEqual(parsed.cast, ['张三', '李四']);
  assert.deepEqual(parsed.directors, ['王五', '赵六']);
  assert.deepEqual(parsed.genres, ['古装', '爱情']);
  assert.equal(parsed.region, '中国大陆');
  assert.equal(parsed.language, '汉语普通话');
  assert.equal(parsed.episodeRuntime, '45分钟');
  assert.ok(parsed.synopsis?.includes('长公主与将军相知相守'), parsed.synopsis ?? '');
  assert.ok(parsed.synopsis?.includes('第二段剧情补充'), 'multi-paragraph synopsis kept');
});

test('百科解析扩展：缺字段返回 null/空数组，不编造；通用 logo 不算海报；简介截断 500 字', () => {
  const minimal = parseBaikeHtml(minimalBaikeFixture());
  assert.equal(minimal.totalEpisodes, 40);
  assert.equal(minimal.cast.length, 0);
  assert.equal(minimal.directors.length, 0);
  assert.equal(minimal.genres.length, 0);
  assert.equal(minimal.region, null);
  assert.equal(minimal.language, null);
  assert.equal(minimal.episodeRuntime, null);

  const generic = parseBaikeHtml(genericLogoFixture());
  assert.equal(generic.posterUrl, null, '通用 baike.png logo 必须被过滤');
  assert.ok((generic.synopsis?.length ?? 0) <= 500, `synopsis too long: ${generic.synopsis?.length}`);
  assert.equal(generic.synopsis?.endsWith('…'), true, '超长简介必须截断并加省略号');
  assert.deepEqual(generic.cast, ['张三']);
});

test('D3：未解析到总集数的命中按低置信（≤0.4），不能覆盖已有数据', () => {
  const context: MetadataDramaContext = {
    id: 1,
    title: '尚公主',
    aliases: [],
    year: 2026,
    totalEpisodes: 36,
    posterUrl: null,
  };
  const hit: RawMetadataHit = {
    provider: 'baike',
    providerItemId: 'x',
    matchedTitle: '尚公主',
    totalEpisodes: null,
    season: null,
    firstAirDate: '2026-10-23',
    synopsis: '简介',
    cast: ['张三'],
    directors: [],
    genres: [],
    region: '中国大陆',
    language: null,
    episodeRuntime: null,
    posterUrl: 'https://bkimg.cdn.bcebos.com/pic/poster.jpg',
    sourceUrl: 'https://baike.baidu.com/item/尚公主',
    ambiguous: false,
    note: null,
  };
  const suggestion = computeSuggestion(context, hit, '2026-10-27T00:00:00.000Z');
  assert.ok(suggestion.confidence <= 0.4, `confidence=${suggestion.confidence}`);
  assert.equal(suggestion.synopsis, '简介', '扩展字段仍保留在建议里供 UI 展示');
});

test('D2：metadata 浏览器代理优先读应用设置，env 兜底；代理日志与实际一致', async () => {
  const originalEnv = process.env.TELEGRAM_PROXY_SERVER;
  delete process.env.TELEGRAM_PROXY_SERVER;
  const t = await createAuthedApp();
  try {
    updateSettings({
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 3067,
      networkProxyProtocol: 'socks5',
    });
    assert.equal(metadataUsesProxy(), true, '应用设置中的代理必须生效');
    assert.equal(baikeUsesProxy(), true);

    const state = makeState();
    installDeps(state);
    await refresh(t, (await createDrama(t, { title: '尚公主', year: 2026 })).id, { force: true });
    const proxyLog = state.logEvents.find((event) => event.event === 'proxy');
    assert.equal(proxyLog?.message, 'proxy', '诊断日志必须与实际代理一致');

    updateSettings({ networkProxyEnabled: false });
    assert.equal(metadataUsesProxy(), false);
  } finally {
    if (originalEnv === undefined) delete process.env.TELEGRAM_PROXY_SERVER;
    else process.env.TELEGRAM_PROXY_SERVER = originalEnv;
    await resetAll();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* apply / API tests                                                  */
/* ------------------------------------------------------------------ */

test('高置信百科命中：覆盖扩展字段并写入 applied/note/事件；GET 详情暴露新字段', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026, totalEpisodes: 36 });
    const body = await refresh(t, drama.id, { force: true });
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.totalEpisodes, { before: 36, after: 40 });
    assert.equal(body.applied.synopsis?.before, null);
    assert.ok(body.applied.synopsis?.after?.includes('长公主'));
    assert.deepEqual(body.applied.cast, { before: [], after: ['张三', '李四'] });
    assert.deepEqual(body.applied.directors, { before: [], after: ['王五', '赵六'] });
    assert.deepEqual(body.applied.genres, { before: [], after: ['古装', '爱情'] });
    assert.deepEqual(body.applied.firstAirDate, { before: null, after: '2026-10-23' });
    assert.deepEqual(body.applied.region, { before: null, after: '中国大陆' });
    assert.deepEqual(body.applied.language, { before: null, after: '汉语普通话' });
    assert.deepEqual(body.applied.episodeRuntime, { before: null, after: '45分钟' });

    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.synopsis?.includes('长公主'));
    assert.deepEqual(after.cast, ['张三', '李四']);
    assert.deepEqual(after.directors, ['王五', '赵六']);
    assert.deepEqual(after.genres, ['古装', '爱情']);
    assert.equal(after.firstAirDate, '2026-10-23');
    assert.equal(after.region, '中国大陆');
    assert.equal(after.language, '汉语普通话');
    assert.equal(after.episodeRuntime, '45分钟');
    assert.ok(after.metadataNote?.includes('36 → 40'), after.metadataNote ?? '');
    assert.ok(after.metadataNote?.includes('剧情简介'), after.metadataNote ?? '');
    assert.ok(after.metadataNote?.includes('主演'), after.metadataNote ?? '');

    const event = latestEventData(drama.id);
    assert.deepEqual(
      [...((event.fields as string[]) ?? [])].sort(),
      ['cast', 'directors', 'episodeRuntime', 'firstAirDate', 'genres', 'language', 'region', 'synopsis'],
    );
    assert.equal(eventCount(drama.id), 1);

    // Second refresh (cache/force) → no duplicated event when nothing changes.
    const again = await refresh(t, drama.id, { force: true });
    assert.deepEqual(again.applied, {});
    assert.equal(eventCount(drama.id), 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('无总集数命中（D3）：扩展字段仍自动应用，但不写总集数', async () => {
  const state = makeState({ baikeHtml: noEpisodesBaikeFixture() });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026, totalEpisodes: 36 });
    const body = await refresh(t, drama.id, { force: true });
    // task-43: no manual gate — the suggestion's non-empty fields are applied.
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.ok((body.suggestions[0]?.confidence ?? 1) <= 0.4);
    assert.equal(body.applied.totalEpisodes, undefined, '没有集数建议时不得写总集数');
    assert.ok(body.applied.synopsis, JSON.stringify(body.applied));
    assert.deepEqual(body.applied.cast?.after, ['张三']);
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 36, '无集数建议时保留已有总集数');
    assert.ok(after.synopsis?.includes('长公主'));
    assert.deepEqual(after.cast, ['张三']);
    assert.ok(after.metadataNote?.includes('自动应用'), after.metadataNote ?? '');
    assert.ok(after.metadataNote?.includes('0.40'), after.metadataNote ?? '');
    assert.equal(eventCount(drama.id), 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('手动覆盖扩展字段 + 高置信刷新覆盖 manual 并记录 before/after', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const manual = await t.client.put(`/api/dramas/${drama.id}/metadata`, {
      synopsis: '手动简介',
      cast: ['手动演员'],
      directors: ['手动导演'],
      genres: ['手动类型'],
      firstAirDate: '2026-01-01',
      region: '手动地区',
      language: '手动语言',
      episodeRuntime: '40分钟',
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    const manualDetail = await detail(t, drama.id);
    assert.equal(manualDetail.synopsis, '手动简介');
    assert.deepEqual(manualDetail.cast, ['手动演员']);
    assert.equal(manualDetail.metadataProvider, 'manual');

    const list = await t.client.get(`/api/dramas?q=${encodeURIComponent('尚公主')}`);
    assert.equal(list.status, 200);
    const entries = (list.body as { dramas: Array<{ id: number; synopsis: string | null }> }).dramas;
    assert.equal(entries.find((entry) => entry.id === drama.id)?.synopsis, '手动简介');

    const body = await refresh(t, drama.id, { force: true });
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.equal(body.applied.synopsis?.before, '手动简介');
    assert.ok(body.applied.synopsis?.after?.includes('长公主'));
    assert.deepEqual(body.applied.cast, { before: ['手动演员'], after: ['张三', '李四'] });
    const after = await detail(t, drama.id);
    assert.deepEqual(after.cast, ['张三', '李四']);
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.metadataNote?.includes('覆盖了手动值'), after.metadataNote ?? '');
    const event = latestEventData(drama.id);
    assert.equal(event.overwroteManual, true);

    // Validation: invalid date / empty payload / too-long synopsis.
    const badDate = await t.client.put(`/api/dramas/${drama.id}/metadata`, { firstAirDate: '2026/01/01' });
    assert.equal(badDate.status, 400);
    const empty = await t.client.put(`/api/dramas/${drama.id}/metadata`, {});
    assert.equal(empty.status, 400);
    const tooLong = await t.client.put(`/api/dramas/${drama.id}/metadata`, {
      synopsis: 'x'.repeat(2001),
    });
    assert.equal(tooLong.status, 400);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('缺字段命中不破坏已有手动值（provider null 不清空）', async () => {
  const state = makeState({ baikeHtml: plainEpisodesFixture() });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    await t.client.put(`/api/dramas/${drama.id}/metadata`, { synopsis: '保留我' });
    const body = await refresh(t, drama.id, { force: true });
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.equal(body.applied.synopsis, undefined, 'null 值的字段不得出现在 applied');
    const after = await detail(t, drama.id);
    assert.equal(after.synopsis, '保留我', '缺失字段不能清空已有值');
    assert.equal(after.totalEpisodes, 40);
  } finally {
    await resetAll();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* task-45: real 2026 baike DOM (long 主演 dd + 作品类型)              */
/* ------------------------------------------------------------------ */

/** Real credits order observed on the 尚公主 lemma (24 names, then padded). */
const REAL_DOM_CAST_NAMES = [
  '陈星旭',
  '张予曦',
  '王子奇',
  '李九霖',
  '李欣泽',
  '赵志伟',
  '王弘毅',
  '李沐宸',
  '张可盈',
  '于波',
  '李颖',
  '王槊',
  '李建义',
  '陈创',
  '史兰芽',
  '张彤',
  '刘惠',
  '张棪琰',
  '马赫',
  '赵芮菡',
  '李泽',
  '王奕盛',
  '张国庆',
  '徐玉兰',
];

/** Real DOM markup: every actor is <a>+<sup>[n]</sup>, joined by 、. */
function longCastDdInnerHtml(): string {
  const inner = REAL_DOM_CAST_NAMES.map(
    (name, index) =>
      `<a href="https://baike.baidu.com/item/${encodeURIComponent(name)}" ` +
      `target="_blank" class="innerLink">${name}</a>` +
      `<sup class="sup--normal" data-sup="${index + 1}">[${index + 1}]</sup>`,
  ).join('、');
  const pad = 2656 - inner.length;
  return inner + (pad > 8 ? `<!--${'x'.repeat(pad - 7)}-->` : '');
}

function realDomLongCastFixture(): string {
  return `<!doctype html><html><head>
<title>尚公主_百度百科</title>
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt class="basicInfoItem"><span class="itemName">集&nbsp;&nbsp;数</span></dt><dd>40 集</dd></div>
  <div class="itemWrapper"><dt class="basicInfoItem"><span class="itemName">主&nbsp;&nbsp;演</span></dt><dd class="basicInfoItem_value">${longCastDdInnerHtml()}</dd></div>
  <div class="itemWrapper"><dt class="basicInfoItem"><span class="itemName">作品类型</span></dt><dd>古装、传奇</dd></div>
</dl>
${synopsisSection()}
</body></html>`;
}

test('真实 DOM（task-45）：~2656 字符主演 dd 仍解析，作品类型→genres', async () => {
  const inner = longCastDdInnerHtml();
  assert.ok(inner.length >= 2656, `fixture dd 应 >=2656 字符，实际 ${inner.length}`);
  const expectedCast = REAL_DOM_CAST_NAMES.slice(0, 20);

  const parsed = parseBaikeHtml(realDomLongCastFixture(), null);
  assert.deepEqual(parsed.cast, expectedCast, '超长 dd 不再导致整对匹配失败');
  assert.deepEqual(parsed.genres, ['古装', '传奇'], '作品类型 参与 genres 解析');
  assert.equal(parsed.mediaType, null, '古装/传奇不包含 tv/movie 信号');

  const state = makeState({ baikeHtml: realDomLongCastFixture() });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const body = await refresh(t, drama.id, { force: true });
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.cast?.after, expectedCast);
    assert.deepEqual(body.applied.genres?.after, ['古装', '传奇']);
    const after = await detail(t, drama.id);
    assert.deepEqual(after.cast, expectedCast);
    assert.deepEqual(after.genres, ['古装', '传奇']);
    assert.ok(after.metadataNote?.includes('主演'), after.metadataNote ?? '');
    assert.ok(after.metadataNote?.includes('类型'), after.metadataNote ?? '');
  } finally {
    await resetAll();
    await t.close();
  }
});

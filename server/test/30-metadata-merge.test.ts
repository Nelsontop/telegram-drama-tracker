/**
 * task-48: provider merge policy — douban must not clobber 百科 data.
 *
 * Covers:
 *  - 百科 firstAirDate 2026-10-23 is NOT overwritten by douban's `YYYY-01-01`
 *    placeholder (note explains「保留百科日期」), while an empty date may be filled
 *    by douban with a「占位日期（仅年份）」note;
 *  - reverse direction (douban date → 百科 real date) is allowed;
 *  - 百科 suggestions without a field never clear douban values;
 *  - repeated refresh is idempotent (status=applied, applied={}, no new event).
 *
 * Run: node --test server/test/30-metadata-merge.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import { resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import type {
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

const PASSWORD = 'test-password-123';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function baikeFixture(options: { airDate?: string | null; withExtras?: boolean } = {}): string {
  const airDate = options.airDate === undefined ? '2026年10月23日' : options.airDate;
  const rows: string[] = [
    '<div class="itemWrapper"><dt class="basicInfoItem">集&nbsp;&nbsp;数</dt><dd>40 集</dd></div>',
  ];
  if (airDate !== null) {
    rows.push(
      `<div class="itemWrapper"><dt class="basicInfoItem">首播时间</dt><dd>${airDate}</dd></div>`,
    );
  }
  if (options.withExtras === true) {
    rows.push(
      '<div class="itemWrapper"><dt>主演</dt><dd>陈星旭、张予曦[1]</dd></div>',
      '<div class="itemWrapper"><dt>导演</dt><dd>秦榛</dd></div>',
      '<div class="itemWrapper"><dt>作品类型</dt><dd>古装、传奇</dd></div>',
      '<div class="itemWrapper"><dt>制片国家/地区</dt><dd>中国大陆</dd></div>',
      '<div class="itemWrapper"><dt>语言</dt><dd>汉语普通话</dd></div>',
      '<div class="itemWrapper"><dt>单集片长</dt><dd>45分钟</dd></div>',
    );
  }
  return `<!doctype html><html><head><title>尚公主_百度百科</title></head><body>
<dl class="basicInfoBlock_a1b2">${rows.join('')}</dl>
<h2><span>剧情简介</span></h2>
<div><p>长公主与将军相知相守的古装故事。</p></div>
</body></html>`;
}

function doubanSuggestJson(): string {
  return JSON.stringify([
    {
      id: '35861007',
      title: '尚公主',
      subTitle: '尚公主',
      year: '2026',
      episode: '40',
      type: 'movie',
    },
  ]);
}

const CAPTCHA_HTML = '<html><head><title>百度安全验证</title></head><body>百度安全验证</body></html>';

interface State {
  baikeStatus: number;
  baikeHtml: string;
  doubanJson: string | null;
}

function makeState(overrides: Partial<State> = {}): State {
  return {
    baikeStatus: 200,
    baikeHtml: baikeFixture({ withExtras: true }),
    doubanJson: doubanSuggestJson(),
    ...overrides,
  };
}

function installDeps(state: State): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    if (input.url.includes('/j/subject_suggest')) {
      if (state.doubanJson === null) {
        return { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
      }
      return {
        status: 200,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(state.doubanJson),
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
    logger: () => undefined,
  });
}

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

interface RefreshBody {
  status: string;
  applied: {
    totalEpisodes?: { before: number | null; after: number };
    firstAirDate?: { before: string | null; after: string };
  };
  message: string;
  suggestions: Array<{ provider: string; confidence: number }>;
}

async function refresh(t: TestApp, dramaId: number): Promise<RefreshBody> {
  const response = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, {
    force: true,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as RefreshBody;
}

interface DetailBody {
  totalEpisodes: number | null;
  firstAirDate: string | null;
  cast: string[];
  genres: string[];
  synopsis: string | null;
  metadataProvider: string | null;
  metadataNote: string | null;
}

async function detail(t: TestApp, dramaId: number): Promise<DetailBody> {
  const response = await t.client.get(`/api/dramas/${dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DetailBody;
}

async function createDrama(t: TestApp, payload: Record<string, unknown>): Promise<DramaDTO> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO }).drama;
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
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('百科 10-23 后豆瓣 01-01 占位不覆盖；note 记录保留原因且无新事件', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const baikeRefresh = await refresh(t, drama.id);
    assert.equal(baikeRefresh.status, 'applied', JSON.stringify(baikeRefresh));
    let after = await detail(t, drama.id);
    assert.equal(after.metadataProvider, 'baike');
    assert.equal(after.firstAirDate, '2026-10-23');
    assert.deepEqual(after.cast, ['陈星旭', '张予曦']);
    assert.deepEqual(after.genres, ['古装', '传奇']);
    assert.equal(eventCount(drama.id), 1);

    // Phase B: baike unavailable (captcha/breaker) → douban 0.75 suggestion with
    // its `YYYY-01-01` placeholder date must NOT overwrite the 百科 real date.
    state.baikeStatus = 403;
    state.baikeHtml = CAPTCHA_HTML;
    const doubanRefresh = await refresh(t, drama.id);
    assert.equal(doubanRefresh.status, 'applied', JSON.stringify(doubanRefresh));
    assert.equal(doubanRefresh.applied.firstAirDate, undefined);
    after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-10-23', '百科真实日期不得被豆瓣占位覆盖');
    assert.deepEqual(after.cast, ['陈星旭', '张予曦']);
    assert.ok(
      after.metadataNote?.includes('保留百科日期') ||
        after.metadataNote?.includes('跳过豆瓣占位'),
      after.metadataNote ?? '',
    );
    assert.equal(eventCount(drama.id), 1, '无真实变化 → 不写事件');
    assert.equal(after.totalEpisodes, 40);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('空值 + 豆瓣占位日期可写入，并在 note 标注占位（仅年份）', async () => {
  const state = makeState({ baikeStatus: 403, baikeHtml: CAPTCHA_HTML });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.firstAirDate, { before: null, after: '2026-01-01' });
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-01-01');
    assert.equal(after.metadataProvider, 'douban');
    assert.ok(
      after.metadataNote?.includes('占位日期') || after.metadataNote?.includes('仅年份'),
      after.metadataNote ?? '',
    );
  } finally {
    await resetAll();
    await t.close();
  }
});

test('豆瓣已有日期 → 百科真实日期允许覆盖（百科优先）', async () => {
  const state = makeState({ baikeStatus: 403, baikeHtml: CAPTCHA_HTML });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    await refresh(t, drama.id);
    let after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-01-01');
    assert.equal(after.metadataProvider, 'douban');

    // Baike breaker is reset so the real date can be fetched in phase B.
    resetBaikeRuntimeForTests();
    state.baikeStatus = 200;
    state.baikeHtml = baikeFixture({ withExtras: true });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    assert.deepEqual(body.applied.firstAirDate, {
      before: '2026-01-01',
      after: '2026-10-23',
    });
    after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-10-23');
    assert.equal(after.metadataProvider, 'baike');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('百科缺字段不覆盖豆瓣已有值；重复 refresh 幂等', async () => {
  const state = makeState({ baikeStatus: 403, baikeHtml: CAPTCHA_HTML });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', year: 2026 });
    await refresh(t, drama.id);
    assert.equal((await detail(t, drama.id)).firstAirDate, '2026-01-01');

    resetBaikeRuntimeForTests();
    state.baikeStatus = 200;
    // 百科命中但没有首播时间/扩展字段 → 不得清空豆瓣已有日期。
    state.baikeHtml = baikeFixture({ airDate: null, withExtras: false });
    const body = await refresh(t, drama.id);
    assert.equal(body.applied.firstAirDate, undefined);
    let after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-01-01', '百科空字段不得清空已有日期');

    // Idempotent: a repeated douban refresh changes nothing.
    resetBaikeRuntimeForTests();
    state.baikeStatus = 403;
    state.baikeHtml = CAPTCHA_HTML;
    const repeated = await refresh(t, drama.id);
    assert.equal(repeated.status, 'applied');
    assert.deepEqual(repeated.applied, {});
    after = await detail(t, drama.id);
    assert.equal(after.firstAirDate, '2026-01-01');
  } finally {
    await resetAll();
    await t.close();
  }
});

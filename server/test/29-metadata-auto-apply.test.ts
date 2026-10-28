/**
 * task-43: metadata is applied by default — including low-confidence (0.40) and
 * ambiguous suggestions — with no "needs manual review" semantics.
 *
 * Covers:
 *  - ambiguous/0.4 suggestion applies every non-empty field (36 → 40 + cast + synopsis);
 *  - audit note/event format「自动应用：百度百科（置信度 0.40，歧义）更新 总集数 36 → 40、主演、剧情简介」;
 *  - empty provider fields never overwrite/clear existing values;
 *  - manual values are overwritten and recorded as “覆盖了手动值”;
 *  - repeated refresh is idempotent (status=applied, applied={}, no duplicate event);
 *  - no suggestion → status=no_match; `aired_episodes` is never touched.
 *
 * Run: node --test server/test/29-metadata-auto-apply.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { metadataQueueIdle, resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import { resetBaikeRuntimeForTests } from '../src/services/metadata/baike.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import type {
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
} from '../src/services/metadata/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

const PASSWORD = 'test-password-123';
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(48, 0x55),
  Buffer.from([0xff, 0xd9]),
]);

/**
 * Baike page that yields a 0.40 ambiguous suggestion with 40 episodes + extras:
 * - title is a contains-match ("尚公主 电视剧" vs query "尚公主") → 0.40;
 * - classification conflict (电影 type + 电视剧 description) → ambiguous=true.
 */
function ambiguousLowConfidenceBaike(): string {
  return `<!doctype html><html><head>
<title>尚公主 电视剧_百度百科</title>
<meta name="description" content="尚公主是一部电视剧" />
<meta property="og:image" content="https://bkimg.cdn.bcebos.com/pic/poster.jpg" />
</head><body>
<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt>集&nbsp;&nbsp;数</dt><dd>40 集</dd></div>
  <div class="itemWrapper"><dt>类型</dt><dd>电影</dd></div>
  <div class="itemWrapper"><dt>主演</dt><dd>张三、李四</dd></div>
</dl>
<h2><span>剧情简介</span></h2>
<div><p>长公主与将军相知相守的古装故事。</p></div>
</body></html>`;
}

function minimalBaike(): string {
  return `<!doctype html><html><head><title>尚公主_百度百科</title></head><body>
<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt>集&nbsp;&nbsp;数</dt><dd>40 集</dd></div>
</dl></body></html>`;
}

interface State {
  baikeHtml: string;
  baikeStatus: number;
  posterBytes: Buffer;
}

function makeState(overrides: Partial<State> = {}): State {
  return { baikeHtml: ambiguousLowConfidenceBaike(), baikeStatus: 200, posterBytes: JPEG, ...overrides };
}

function installDeps(state: State): void {
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    if (input.url.includes('/j/subject_suggest')) {
      return { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
    }
    if (input.url.includes('poster')) {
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
    logger: () => undefined,
  });
}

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
    cast?: { before: string[]; after: string[] };
    synopsis?: { before: string | null; after: string };
    poster?: { replaced: boolean };
    mediaType?: { before: string; after: string };
  };
  suggestions: Array<{ confidence: number; ambiguous: boolean; provider: string }>;
  message: string;
}

async function refresh(t: TestApp, dramaId: number, force = true): Promise<RefreshBody> {
  const response = await t.client.post(`/api/dramas/${dramaId}/metadata/refresh`, { force });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as RefreshBody;
}

interface DetailBody {
  totalEpisodes: number | null;
  airedEpisodes: number | null;
  synopsis: string | null;
  cast: string[];
  region: string | null;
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

test('低置信+歧义（0.40/ambiguous）：默认应用 36→40 与扩展字段，note/事件留痕', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied', JSON.stringify(body));
    const suggestion = body.suggestions[0];
    assert.ok(suggestion && suggestion.confidence <= 0.4, JSON.stringify(suggestion));
    assert.equal(suggestion?.ambiguous, true);
    assert.deepEqual(body.applied.totalEpisodes, { before: 36, after: 40 });
    assert.deepEqual(body.applied.cast?.after, ['张三', '李四']);
    assert.ok(body.applied.synopsis?.after.includes('长公主'));

    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.deepEqual(after.cast, ['张三', '李四']);
    assert.ok(after.synopsis?.includes('长公主'));
    assert.equal(after.metadataProvider, 'baike');
    assert.ok((after.metadataConfidence ?? 1) <= 0.4);
    const note = after.metadataNote ?? '';
    assert.match(note, /自动应用：百度百科（置信度 0\.40，歧义）更新/);
    assert.match(note, /总集数 36 → 40/);
    assert.match(note, /主演/);
    assert.match(note, /剧情简介/);
    assert.equal(note.includes('人工'), false, '不再出现人工核对语义');

    const event = latestEventData(drama.id);
    assert.equal(event.provider, 'baike');
    assert.equal(event.overwroteManual, false);
    const before = event.before as { totalEpisodes?: number | null };
    const afterData = event.after as { totalEpisodes?: number | null };
    assert.equal(before.totalEpisodes, 36);
    assert.equal(afterData.totalEpisodes, 40);
    assert.equal(eventCount(drama.id), 1);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('空值不写：provider 没有的字段不清空、不新增；status 仍 applied', async () => {
  const state = makeState({ baikeHtml: minimalBaike() });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主' });
    await t.client.put(`/api/dramas/${drama.id}/metadata`, { synopsis: '保留我' });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied');
    assert.equal(body.applied.synopsis, undefined);
    assert.equal(body.applied.cast, undefined);
    assert.deepEqual(body.applied.totalEpisodes, { before: null, after: 40 });
    const after = await detail(t, drama.id);
    assert.equal(after.synopsis, '保留我', '不会被 null 覆盖');
    assert.deepEqual(after.cast, []);
    assert.equal(after.region, null);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('manual 值被低置信自动建议覆盖并记录“覆盖了手动值”', async () => {
  const state = makeState();
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });
    const manual = await t.client.put(`/api/dramas/${drama.id}/metadata`, {
      totalEpisodes: 46,
      synopsis: '手动简介',
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'applied');
    assert.deepEqual(body.applied.totalEpisodes, { before: 46, after: 40 });
    assert.equal(body.applied.synopsis?.before, '手动简介');
    assert.ok(body.applied.synopsis?.after.includes('长公主'));
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, 40);
    assert.equal(after.metadataProvider, 'baike');
    assert.ok(after.metadataNote?.includes('覆盖了手动值'), after.metadataNote ?? '');
  } finally {
    await resetAll();
    await t.close();
  }
});

test('重复 refresh 幂等：status=applied、applied={}、不重复写事件；aired_episodes 不动', async () => {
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

    const second = await refresh(t, drama.id);
    assert.equal(second.status, 'applied', '有建议 → applied');
    assert.deepEqual(second.applied, {}, '无字段变化');
    assert.equal(eventCount(drama.id), 1, '无变化不重复写事件');
    const after = await detail(t, drama.id);
    assert.equal(after.airedEpisodes, 8, 'aired_episodes 不被元数据覆盖');
    assert.equal(after.totalEpisodes, 40);
  } finally {
    await resetAll();
    await t.close();
  }
});

test('无建议 → status=no_match，不写事件，不产生 suggested 语义', async () => {
  const state = makeState({ baikeHtml: '<html><head></head><body>空</body></html>', baikeStatus: 404 });
  installDeps(state);
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  const t = await createAuthedApp();
  try {
    const drama = await createDrama(t, { title: '尚公主' });
    const body = await refresh(t, drama.id);
    assert.equal(body.status, 'no_match', JSON.stringify(body));
    assert.deepEqual(body.applied, {});
    assert.equal(eventCount(drama.id), 0);
    const after = await detail(t, drama.id);
    assert.equal(after.totalEpisodes, null);
  } finally {
    await resetAll();
    await t.close();
  }
});

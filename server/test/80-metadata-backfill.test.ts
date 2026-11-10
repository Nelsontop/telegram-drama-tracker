/**
 * 元数据每日自动重抓（定时器）
 * docs/implementation/metadata-backfill-plan.md（第二次修订）§5.
 *
 * Covers:
 *  1. 到期剧集（metadata_fetched_at IS NULL）→ 命中、排队，provider 最新值写回；
 *  2. metadata_fetched_at 在 24h 内 → 不命中；早于 24h → 命中；
 *  3. force 证据：预置 30 天成功缓存（旧总集数 33），provider 返回 30，
 *     重抓后 DB=30 且 provider 确实被调用（证明绕过了缓存）；
 *  4. metadata_provider='manual' 且到期 → 参与重抓，值被覆盖，note 含「覆盖了手动值」；
 *  5. 已有封面的剧集同样参与（不再以缺封面为条件）；
 *  6. autoEnrich=false / METADATA_BACKFILL_ENABLED=0 / 维护中 → 全 0 且不写事件；
 *  7. batch 上限（max=1）只排队一部；
 *  8. provider 失败不抛错、metadata_fetched_at 更新、窗口内不再命中；
 *  9. 事件只在命中时写一条，message/data 符合契约；
 * 10. 综艺/电影同样参与，且不改变 media_type；
 * 11. 已完结（status='completed'）跳过，改回 watching 后恢复参与（paused/dropped/planned 仍参与）；
 * 12. 环境变量默认值与夹取范围。
 *
 * Run: node --test server/test/80-metadata-backfill.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get, run } from '../src/db/index.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { metadataQueueIdle, resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import {
  clearMetadataCache,
  readMetadataCache,
  writeMetadataCache,
} from '../src/services/metadata/cache.ts';
import {
  metadataBackfillBatchSize,
  metadataBackfillEnabled,
  metadataBackfillIntervalMs,
  metadataBackfillRetryMs,
  refreshDueDramaMetadata,
} from '../src/services/metadata/backfill.ts';
import type {
  BaikePageLoader,
  MetadataFetcher,
  MetadataFetchResponse,
  RawMetadataHit,
} from '../src/services/metadata/types.ts';

/**
 * The suite asserts default tuning (batch 3, 24h retry); a host that exports
 * `METADATA_BACKFILL_*` (e.g. BATCH=1) would otherwise make the batch/retry
 * cases fail. Start from a clean environment and restore the host values when
 * the file finishes, whatever the outcome.
 */
const BACKFILL_ENV_KEYS = [
  'METADATA_BACKFILL_ENABLED',
  'METADATA_BACKFILL_INTERVAL_SECONDS',
  'METADATA_BACKFILL_RETRY_HOURS',
  'METADATA_BACKFILL_BATCH',
] as const;

const savedBackfillEnv = BACKFILL_ENV_KEYS.map((key) => [key, process.env[key]] as const);

function clearBackfillEnv(): void {
  for (const key of BACKFILL_ENV_KEYS) delete process.env[key];
}

clearBackfillEnv();

test.after(() => {
  for (const [key, value] of savedBackfillEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const PASSWORD = 'test-password-123';
const HOUR_MS = 60 * 60 * 1000;

/** Minimal valid JPEG (magic bytes + sentinel) so poster validation passes. */
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(48, 0x55),
  Buffer.from([0xff, 0xd9]),
]);

const POSTER_URL = 'https://bkimg.cdn.bcebos.com/pic/poster.jpg';

interface FakeState {
  /** Mutable so a test can prove creation-time enrichment stays off first. */
  autoEnrich: boolean;
  /** 'ok' → a page with og:image + 集数; 'empty' → no usable fields (provider miss). */
  baikeMode: 'ok' | 'empty';
  /** 集数 written into the fake 百科 page (provider's "latest" value). */
  totalEpisodes: number;
  posterOk: boolean;
  /** How often the fake 百科 loader was called (force evidence). */
  loaderCalls: number;
}

const state: FakeState = {
  autoEnrich: false,
  baikeMode: 'ok',
  totalEpisodes: 40,
  posterOk: true,
  loaderCalls: 0,
};

function baikePage(title: string): string {
  return `<!doctype html><html><head>
<title>${title}_百度百科</title>
<meta property="og:image" content="${POSTER_URL}" />
</head><body>
<dl class="basicInfoBlock_a1b2">
  <div class="itemWrapper"><dt>集&nbsp;&nbsp;数</dt><dd>${state.totalEpisodes} 集</dd></div>
</dl>
<h2><span>剧情简介</span></h2>
<div><p>测试简介，用于验证每日重抓。</p></div>
</body></html>`;
}

const EMPTY_BAIKE = '<html><head></head><body>空</body></html>';

/** Never touches the network: baike page + poster come from local fakes. */
function installDeps(): void {
  resetState();
  const fetcher: MetadataFetcher = async (input): Promise<MetadataFetchResponse> => {
    if (input.url.includes('poster')) {
      return state.posterOk
        ? {
            status: 200,
            url: input.url,
            headers: { 'content-type': 'image/jpeg' },
            body: JPEG,
          }
        : { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
    }
    // douban suggest: a hard miss keeps the failure path deterministic.
    return { status: 500, url: input.url, headers: {}, body: Buffer.alloc(0) };
  };
  const baikeLoader: BaikePageLoader = async (url) => {
    state.loaderCalls += 1;
    if (state.baikeMode === 'empty') {
      return { status: 404, finalUrl: url, html: EMPTY_BAIKE };
    }
    const match = /\/item\/([^/?#]+)/.exec(url);
    const title = match ? decodeURIComponent(match[1] ?? '未知') : '未知';
    return { status: 200, finalUrl: url, html: baikePage(title) };
  };
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: () => state.autoEnrich,
    logger: () => undefined,
  });
}

function resetState(): void {
  state.autoEnrich = false;
  state.baikeMode = 'ok';
  state.totalEpisodes = 40;
  state.posterOk = true;
  state.loaderCalls = 0;
}

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

async function cleanup(t: TestApp): Promise<void> {
  await metadataQueueIdle();
  resetMetadataQueueForTests();
  resetMetadataDeps();
  await resetMetadataRuntimeForTests();
  clearMetadataCache();
  await t.close();
}

async function createDrama(t: TestApp, payload: Record<string, unknown>): Promise<number> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: { id: number } }).drama.id;
}

interface DramaRow {
  total_episodes: number | null;
  poster_url: string | null;
  metadata_provider: string | null;
  metadata_fetched_at: string | null;
  metadata_note: string | null;
  media_type: string;
}

function dramaRow(dramaId: number): DramaRow {
  const row = get<DramaRow>(
    `SELECT total_episodes, poster_url, metadata_provider, metadata_fetched_at,
            metadata_note, media_type
       FROM dramas WHERE id = ?`,
    dramaId,
  );
  assert.ok(row, `drama ${dramaId} 不存在`);
  return row;
}

function setFetchedAt(dramaId: number, iso: string | null): void {
  run('UPDATE dramas SET metadata_fetched_at = ? WHERE id = ?', iso, dramaId);
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

function localPosterUrl(dramaId: number): string {
  return `/api/dramas/${dramaId}/poster`;
}

function sweepEventCount(): number {
  const row = get<{ total: number }>(
    "SELECT COUNT(*) AS total FROM events WHERE category = 'metadata' AND message LIKE '每日元数据重抓%'",
  );
  return Number(row?.total ?? 0);
}

/** Mirrors `services/backup.ts`: the marker row is created on first use. */
function setMaintenance(active: boolean): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       active = excluded.active,
       reason = excluded.reason,
       started_at = excluded.started_at,
       updated_at = excluded.updated_at`,
    active ? 1 : 0,
    active ? 'test-backup' : null,
    active ? now : null,
    now,
  );
}

function cachedHit(totalEpisodes: number): RawMetadataHit {
  return {
    provider: 'baike',
    providerItemId: 'cached',
    matchedTitle: '嫁金钗',
    totalEpisodes,
    season: null,
    firstAirDate: null,
    posterUrl: null,
    sourceUrl: 'https://baike.baidu.com/item/嫁金钗',
    ambiguous: false,
    note: '30 天成功缓存中的旧值',
  };
}

function sweep(overrides: { max?: number } = {}): ReturnType<typeof refreshDueDramaMetadata> {
  return refreshDueDramaMetadata(overrides);
}

/* ------------------------------------------------------------------ */

test('到期剧集（从未抓取）→ 命中排队，provider 最新值写回', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const dramaId = await createDrama(t, { title: '尚公主', totalEpisodes: 36 });

    state.autoEnrich = true;
    const result = sweep();
    assert.equal(result.candidates, 1);
    assert.equal(result.scheduled, 1);
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.dramaIds, [dramaId]);

    await metadataQueueIdle();
    const after = dramaRow(dramaId);
    assert.equal(after.total_episodes, 40, '写回 provider 最新总集数');
    assert.equal(after.metadata_provider, 'baike');
    assert.notEqual(after.metadata_fetched_at, null);
  } finally {
    await cleanup(t);
  }
});

test('24h 重试窗口：窗口内不命中，超过窗口才命中', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const stale = await createDrama(t, { title: '超窗剧' });
    const fresh = await createDrama(t, { title: '窗口内剧' });
    setFetchedAt(stale, hoursAgo(25));
    setFetchedAt(fresh, hoursAgo(1));

    state.autoEnrich = true;
    const first = sweep();
    assert.deepEqual(first.dramaIds, [stale], JSON.stringify(first));

    // 从未抓取过的排在最前：清空新鲜剧的锚点后可优先命中。
    setFetchedAt(fresh, hoursAgo(25));
    setFetchedAt(stale, hoursAgo(26));
    const second = sweep();
    assert.deepEqual(second.dramaIds, [stale, fresh]);

    // 窗口内（默认 24h）的剧集不再命中。
    setFetchedAt(fresh, hoursAgo(1));
    const third = sweep();
    assert.deepEqual(third.dramaIds, [stale]);
  } finally {
    await cleanup(t);
  }
});

test('force 证据：30 天成功缓存里的旧集数被 provider 新值覆盖', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const dramaId = await createDrama(t, { title: '嫁金钗', totalEpisodes: 33 });
    // 30 天有效的成功缓存：若不 force，重抓会直接读它（33）。
    writeMetadataCache('baike', '嫁金钗', {
      hit: cachedHit(33),
      captcha: false,
      reason: null,
      failed: false,
    });
    assert.ok(readMetadataCache('baike', '嫁金钗'), '缓存预置成功');
    const cached = readMetadataCache('baike', '嫁金钗');
    assert.equal(cached?.hit?.totalEpisodes, 33);

    // provider 的"最新"值变成 30。
    state.totalEpisodes = 30;
    state.loaderCalls = 0;
    state.autoEnrich = true;

    const result = sweep();
    assert.equal(result.candidates, 1);
    assert.equal(result.scheduled, 1);
    await metadataQueueIdle();

    const after = dramaRow(dramaId);
    assert.equal(after.total_episodes, 30, '必须写入 provider 新值，而不是缓存里的 33');
    assert.ok(state.loaderCalls >= 1, 'force 应真实调用 provider');
    assert.match(after.metadata_provider ?? '', /^baike$/);
    console.info(
      `[force-evidence] cacheHitTotalEpisodes=33 dbTotalEpisodes=${after.total_episodes} ` +
        `providerLoaderCalls=${state.loaderCalls} provider=${after.metadata_provider}`,
    );
  } finally {
    await cleanup(t);
  }
});

test('metadata_provider=manual 且到期 → 参与重抓，覆盖并记录「覆盖了手动值」', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const dramaId = await createDrama(t, { title: '手动剧' });
    const manual = await t.client.put(`/api/dramas/${dramaId}/metadata`, {
      totalEpisodes: 46,
      synopsis: '手动简介',
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal(dramaRow(dramaId).metadata_provider, 'manual');
    // 手动剧也必须到期参与：锚点推到 48h 前。
    setFetchedAt(dramaId, hoursAgo(48));

    state.autoEnrich = true;
    const result = sweep();
    assert.equal(result.candidates, 1);
    assert.deepEqual(result.dramaIds, [dramaId]);

    await metadataQueueIdle();
    const after = dramaRow(dramaId);
    assert.equal(after.total_episodes, 40, 'provider 值覆盖手动 46');
    assert.equal(after.metadata_provider, 'baike');
    assert.match(after.metadata_note ?? '', /覆盖了手动值/, after.metadata_note ?? '');
  } finally {
    await cleanup(t);
  }
});

test('已有封面的剧集同样参与重抓（不再以缺封面为条件）', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const dramaId = await createDrama(t, {
      title: '已有封面剧',
      totalEpisodes: 36,
      posterUrl: 'https://example.com/cover.jpg',
    });
    assert.equal(dramaRow(dramaId).poster_url, 'https://example.com/cover.jpg');

    state.autoEnrich = true;
    const result = sweep();
    assert.equal(result.candidates, 1);
    assert.deepEqual(result.dramaIds, [dramaId]);

    await metadataQueueIdle();
    const after = dramaRow(dramaId);
    assert.equal(after.total_episodes, 40);
    assert.equal(after.poster_url, localPosterUrl(dramaId), 'provider 封面覆盖外部封面');
  } finally {
    await cleanup(t);
  }
});

test('autoEnrich=false / METADATA_BACKFILL_ENABLED=0 / 维护中 → 全 0 且不写事件', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    await createDrama(t, { title: '等待重抓剧' });

    // 1) 总开关 autoEnrich=false（测试默认）。
    state.autoEnrich = false;
    const disabledByEnrich = sweep();
    assert.equal(disabledByEnrich.candidates, 0);
    assert.equal(disabledByEnrich.scheduled, 0);
    assert.equal(disabledByEnrich.skipped, 0);

    // 2) METADATA_BACKFILL_ENABLED=0。
    state.autoEnrich = true;
    process.env.METADATA_BACKFILL_ENABLED = '0';
    const disabledByEnv = sweep();
    assert.equal(disabledByEnv.candidates, 0);
    assert.equal(disabledByEnv.scheduled, 0);

    // 3) 备份/恢复维护中。
    delete process.env.METADATA_BACKFILL_ENABLED;
    setMaintenance(true);
    const disabledByMaintenance = sweep();
    assert.equal(disabledByMaintenance.candidates, 0);
    assert.equal(disabledByMaintenance.scheduled, 0);
    assert.equal(disabledByMaintenance.skipped, 0);

    assert.equal(sweepEventCount(), 0, '未命中不得写事件');
    // 维护结束后能恢复命中（证明前面的 0 是开关/维护造成的）。
    setMaintenance(false);
    const recovered = sweep();
    assert.equal(recovered.scheduled, 1);
    assert.equal(sweepEventCount(), 1);
    await metadataQueueIdle();
  } finally {
    setMaintenance(false);
    // 本用例只改过 METADATA_BACKFILL_ENABLED；恢复成文件入口的干净环境。
    clearBackfillEnv();
    await cleanup(t);
  }
});

test('batch 上限：两部到期、max=1 时只排队一部', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const first = await createDrama(t, { title: '批量剧一' });
    await createDrama(t, { title: '批量剧二' });

    state.autoEnrich = true;
    const result = sweep({ max: 1 });
    assert.equal(result.candidates, 1);
    assert.equal(result.scheduled, 1);
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.dramaIds, [first], '从未抓取 → 按 id 升序取第一部');
    await metadataQueueIdle();
    assert.equal(dramaRow(first).total_episodes, 40);
  } finally {
    await cleanup(t);
  }
});

test('provider 失败不抛错：metadata_fetched_at 更新，重试窗口内不再命中', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const dramaId = await createDrama(t, { title: '失败剧', totalEpisodes: 36 });
    state.autoEnrich = true;
    state.baikeMode = 'empty';
    state.posterOk = false;

    // 扫描本身必须同步返回、不因 provider 失败抛错（抛错则本测试直接失败）。
    const result = sweep();
    assert.equal(result.candidates, 1);
    assert.equal(result.scheduled, 1);
    await metadataQueueIdle();

    const after = dramaRow(dramaId);
    assert.equal(after.total_episodes, 36, '抓取失败保留原值');
    assert.notEqual(after.metadata_fetched_at, null, '失败也要刷新重试锚点');

    const again = sweep();
    assert.equal(again.candidates, 0, '24h 窗口内不再命中');
    assert.equal(again.scheduled, 0);
  } finally {
    await cleanup(t);
  }
});

test('事件只在命中时写一条，message/data 符合契约', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    state.autoEnrich = true;
    // 无候选 → 不写事件（避免每 10 分钟刷屏）。
    const empty = sweep();
    assert.equal(empty.candidates, 0);
    assert.equal(sweepEventCount(), 0);

    const dramaId = await createDrama(t, { title: '事件剧' });
    const result = sweep();
    assert.equal(result.scheduled, 1);
    assert.equal(sweepEventCount(), 1);

    const event = get<{
      category: string;
      ref_type: string | null;
      ref_id: string | null;
      message: string;
      data_json: string;
    }>(
      "SELECT category, ref_type, ref_id, message, data_json FROM events WHERE message LIKE '每日元数据重抓%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(event);
    assert.equal(event?.category, 'metadata');
    assert.equal(event?.ref_type, null);
    assert.equal(event?.ref_id, null);
    assert.equal(event?.message, '每日元数据重抓：发现 1 部剧集到期，已排队 1 部');
    const data = JSON.parse(event?.data_json ?? '{}') as {
      dramaIds?: number[];
      retryAfterHours?: number;
      batch?: number;
    };
    assert.deepEqual(data.dramaIds, [dramaId]);
    assert.equal(data.retryAfterHours, 24);
    assert.equal(data.batch, 3);

    await metadataQueueIdle();
    // 重抓成功后再次扫描：无候选 → 不追加事件。
    const second = sweep();
    assert.equal(second.candidates, 0);
    assert.equal(sweepEventCount(), 1);
  } finally {
    await cleanup(t);
  }
});

test('综艺/电影同样参与，且不改变 media_type', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    const variety = await createDrama(t, { title: '综艺节目', mediaType: 'variety' });
    const movie = await createDrama(t, { title: '电影作品', mediaType: 'movie' });

    state.autoEnrich = true;
    const result = sweep();
    assert.deepEqual(result.dramaIds, [variety, movie]);

    await metadataQueueIdle();
    assert.equal(dramaRow(variety).total_episodes, 40);
    assert.equal(dramaRow(movie).total_episodes, 40);
    assert.equal(dramaRow(variety).media_type, 'variety', 'media_type 不被重抓改写');
    assert.equal(dramaRow(movie).media_type, 'movie', 'media_type 不被重抓改写');
  } finally {
    await cleanup(t);
  }
});

test('已完结跳过：status=completed 不重抓，改回 watching 后恢复参与', async () => {
  installDeps();
  const t = await createAuthedApp();
  try {
    // 已完结 + 锚点已过窗（封面有无不影响判定）。
    const completed = await createDrama(t, {
      title: '已完结剧',
      totalEpisodes: 36,
      posterUrl: 'https://example.com/cover.jpg',
    });
    const oldAnchor = hoursAgo(48);
    setFetchedAt(completed, oldAnchor);
    run("UPDATE dramas SET status = 'completed' WHERE id = ?", completed);

    state.autoEnrich = true;
    state.loaderCalls = 0;
    const skipped = sweep();
    assert.equal(skipped.candidates, 0);
    assert.equal(skipped.scheduled, 0);
    assert.equal(skipped.skipped, 0);
    assert.deepEqual(skipped.dramaIds, []);
    assert.equal(state.loaderCalls, 0, '已完结不调用 provider');
    assert.equal(sweepEventCount(), 0, '已完结不写事件');
    assert.equal(dramaRow(completed).total_episodes, 36, '原值不变');
    assert.equal(dramaRow(completed).metadata_fetched_at, oldAnchor, '锚点不变');

    // 其它状态仍参与：paused / dropped / planned。
    state.autoEnrich = false;
    const paused = await createDrama(t, { title: '暂停剧' });
    const dropped = await createDrama(t, { title: '弃剧' });
    const planned = await createDrama(t, { title: '待看剧' });
    run("UPDATE dramas SET status = 'paused' WHERE id = ?", paused);
    run("UPDATE dramas SET status = 'dropped' WHERE id = ?", dropped);
    run("UPDATE dramas SET status = 'planned' WHERE id = ?", planned);

    state.autoEnrich = true;
    const others = sweep({ max: 10 });
    assert.deepEqual(others.dramaIds, [paused, dropped, planned], JSON.stringify(others));
    await metadataQueueIdle();

    // 改回「追更中」→ 同一部剧恢复命中并被重抓。
    run("UPDATE dramas SET status = 'watching' WHERE id = ?", completed);
    const restored = sweep();
    assert.equal(restored.candidates, 1);
    assert.equal(restored.scheduled, 1);
    assert.deepEqual(restored.dramaIds, [completed]);

    await metadataQueueIdle();
    assert.equal(dramaRow(completed).total_episodes, 40, '恢复参与后写入 provider 值');
    assert.notEqual(dramaRow(completed).metadata_fetched_at, oldAnchor);
  } finally {
    await cleanup(t);
  }
});

test('环境变量：默认值与夹取范围', () => {
  try {
    clearBackfillEnv();
    assert.equal(metadataBackfillEnabled(), true);
    assert.equal(metadataBackfillIntervalMs(), 600_000);
    assert.equal(metadataBackfillRetryMs(), 24 * HOUR_MS);
    assert.equal(metadataBackfillBatchSize(), 3);

    process.env.METADATA_BACKFILL_ENABLED = '0';
    assert.equal(metadataBackfillEnabled(), false);
    process.env.METADATA_BACKFILL_ENABLED = 'true';
    assert.equal(metadataBackfillEnabled(), true);

    process.env.METADATA_BACKFILL_INTERVAL_SECONDS = '10';
    assert.equal(metadataBackfillIntervalMs(), 60_000);
    process.env.METADATA_BACKFILL_INTERVAL_SECONDS = '999999';
    assert.equal(metadataBackfillIntervalMs(), 86_400_000);

    process.env.METADATA_BACKFILL_RETRY_HOURS = '0';
    assert.equal(metadataBackfillRetryMs(), HOUR_MS);
    process.env.METADATA_BACKFILL_RETRY_HOURS = '9999';
    assert.equal(metadataBackfillRetryMs(), 720 * HOUR_MS);

    process.env.METADATA_BACKFILL_BATCH = '0';
    assert.equal(metadataBackfillBatchSize(), 1);
    process.env.METADATA_BACKFILL_BATCH = '99';
    assert.equal(metadataBackfillBatchSize(), 20);
  } finally {
    // 文件级 `test.after` 负责把宿主原值写回；用例之间保持干净环境。
    clearBackfillEnv();
  }
});

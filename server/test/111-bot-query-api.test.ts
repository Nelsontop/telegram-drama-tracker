/**
 * feat-12-05-bot-query S2 — API 端到端（`createTestApp` + scripted mock bot）。
 *
 * 覆盖 design §3 的四条接口与错误映射，以及来源隔离：
 *   search → resolve → import → 候选下载 → 任务完成；
 *   bot 来源不出现在 `/api/sources`、扫描它 409 `bot_source_not_scannable`、
 *   频道来源照旧可见；
 *   未启用 409 `bot_disabled`、未连接 409 `not_connected`、无回复 422
 *   `bot_no_result`、无效 token 409 `bot_resource_unavailable`、
 *   订阅门槛 409 `bot_subscription_required`。
 *
 * 不访问真实 Telegram：bot 会话由 `<dataDir>/mock/telegram/bot.json` 驱动
 * （见 `adapters/mock.ts` 的 `MockBotFixture`）。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { MockTelegramAdapter } from '../src/adapters/mock.ts';
import type { DownloadRequest, DownloadResult } from '../src/adapters/types.ts';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { getAdapter, setAdapterForTests } from '../src/runtime.ts';
import { resetBotQueryStateForTests } from '../src/services/bot-query.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  waitFor,
  type TestApp,
} from '../src/testing/harness.ts';

const PASSWORD = 'test-password-123';
const QUERY = '白色黑手党时代';
const RESOURCE_TOKEN = '8pZ8mP1yVEptkbkT2L929lqZjuPg7TGH';
const GATE_TOKEN = 'gatetoken00000000000000000000001';
const UNKNOWN_TOKEN = 'unknown0000000000000000000000001';

const RESOURCE_CAPTION = `片名：Doctor X：白色黑手党时代 01
又名：닥터X: 하얀 마피아의 시대 / Doctor X: Age of the White Mafia / 医生X：白色黑手党时代 / X医生：外科医生大门未知子(韩版) / DoctorX:하얀 마피아의 시대
地区：韩国
首映：2026-10-09(韩国)
主演：金智媛 / 李姃垠 / 孙贤周 / 金宇锡 / 李真熙 / 金永敏 【导演: 李正林】
类型：剧情
简介：在一间充斥着自负与腐败的医院里，一名神秘却医术高超的外科医生现身。她不顾重重阻挠，接手一个又一个看似无解的病例。
#DoctorX #白色黑手党时代 #医生X #X医生 #电视剧 #韩剧 #金智媛
🔍站内搜索： @movies_metamm`;

const GATE_CAPTION = `⚠️观看影片，请先订阅以下2个频道 👇

👉🎬影视导航👈

👉🎬影视推介👈

成功订阅以上2个频道后，回到此界面即可点击播放`;

const MEDIA_FILE_NAME = '[youxiu]【tvzongheba】E01.mp4';
const DOCUMENT_ID = '90001';
const RESULT_MID = 2472;
const RESOURCE_MID = 2474;

type Api = {
  get(url: string): Promise<{ status: number; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
};

interface Scene {
  t: TestApp;
  api: Api;
  media: Buffer;
  channelMedia: Buffer;
  close(): Promise<void>;
}

/** The mock adapter is the assertion surface for what `download.ts` propagated. */
function mockAdapter(): MockTelegramAdapter {
  const adapter = getAdapter();
  assert.ok(adapter instanceof MockTelegramAdapter, '测试必须运行在 mock 适配器上');
  return adapter;
}

/**
 * CAVEAT-C 服务级替身：模拟 Playwright 适配器「下载有界等待 bot 会话结束」。
 *
 * 生产实现是 `adapters/playwright.ts` 的 `waitForBotChatIdle()`（纯逻辑由
 * `10-playwright-adapter.test.ts` 锁住）；这里只验证服务层在下载被延后时
 * 不会把它当成失败重试（attempts / hard_failures 不得变化）。
 */
class BotChatHoldMockAdapter extends MockTelegramAdapter {
  private botChatHoldUntil = 0;
  waitedMs = 0;

  /** 模拟一个持续 ms 的机器人会话动作。 */
  holdBotChatFor(ms: number): void {
    this.botChatHoldUntil = Date.now() + Math.max(0, ms);
  }

  override async download(request: DownloadRequest): Promise<DownloadResult> {
    const startedAt = Date.now();
    while (Date.now() < this.botChatHoldUntil) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const waited = Date.now() - startedAt;
    if (waited > 0) this.waitedMs = waited;
    return super.download(request);
  }
}

function pageText(): string {
  const lines = Array.from({ length: 12 }, (_, index) => {
    const no = String(index + 1).padStart(2, '0');
    return `${no} Doctor X：白色黑手党时代 ${no} 2026 韩国`;
  });
  return `[广告]G7com🏆放心赢6\n\n${lines.join('\n')}\n\n第 1/21 页·影片 404 部`;
}

function pageEntities(text: string): Array<{
  kind: string;
  offset: number;
  length: number;
  url: string;
}> {
  const entities = [
    { kind: 'messageEntityTextUrl', offset: 3, length: 17, url: 'https://www.6g603.com/?cid=7' },
  ];
  for (let episode = 1; episode <= 12; episode += 1) {
    const anchor = `Doctor X：白色黑手党时代 ${String(episode).padStart(2, '0')}`;
    const offset = text.indexOf(anchor);
    assert.ok(offset >= 0, `anchor missing: ${anchor}`);
    entities.push({
      kind: 'messageEntityTextUrl',
      offset,
      length: anchor.length,
      url: `https://t.me/Youxiu_bot?start=resulttoken${String(episode).padStart(5, '0')}`,
    });
  }
  return entities;
}

async function seedBotFixture(dataDir: string, media: Buffer): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(path.join(root, 'media'), { recursive: true });
  await writeFile(path.join(root, 'media', 'bot-e01.mp4'), media);
  const text = pageText();
  const fixture = {
    peerKey: '@Youxiu_bot',
    peerId: 7487350635,
    username: 'Youxiu_bot',
    title: '优影臻享',
    queries: {
      [QUERY]: {
        mid: RESULT_MID,
        date: 1796443233,
        text,
        entities: pageEntities(text),
        buttons: [
          { text: '玩嗨电报 一键搜索', type: 'keyboardInlineButton' },
          { text: '下一页', type: 'keyboardInlineButton' },
          { text: '8GCOM新人注册送38U', type: 'keyboardInlineButton' },
        ],
      },
    },
    resources: {
      [RESOURCE_TOKEN]: {
        mid: RESOURCE_MID,
        date: 1796443300,
        text: RESOURCE_CAPTION,
        media: {
          documentId: DOCUMENT_ID,
          fileName: MEDIA_FILE_NAME,
          mimeType: 'video/mp4',
          sizeBytes: media.length,
        },
        mediaFile: path.join('media', 'bot-e01.mp4'),
      },
      [GATE_TOKEN]: {
        mid: 2473,
        date: 1796443290,
        text: GATE_CAPTION,
      },
    },
  };
  await writeFile(path.join(root, 'bot.json'), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
}

async function createScene(options: { withChannel?: boolean } = {}): Promise<Scene> {
  // 进程内的单飞锁/资源缓存跨 app 存活：每个场景清一次，保证每次都真的走
  // mock 适配器（而不是复用上一个场景解析好的资源）。
  resetBotQueryStateForTests();
  const t = await createTestApp({ telegramReady: true });
  // 合成 MP4 只有几 KB：生产默认 500 MiB 体积下限会让它连下载闸门都过不去。
  updateSettings({ minDownloadSizeMb: 0, botQueryTimeoutMs: 2_000 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  const api: Api = {
    get: (url) => t.client.get(url, { cookie }),
    post: (url, body) => t.client.post(url, body, { cookie }),
  };
  const media = makeMp4({ episode: 1, paddingBytes: 4096 });
  const channelMedia = makeMp4({ episode: 1, paddingBytes: 2048 });
  if (options.withChannel) {
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: 'mock_drama', title: '测试剧频道', username: 'mock_drama' }],
      messages: {
        mock_drama: [
          {
            messageKey: '101',
            text: '频道测试剧 第1集 1080p',
            attachments: [
              { attachmentKey: 'att-1', fileName: 'ep01.mp4', content: channelMedia },
            ],
          },
        ],
      },
    });
  }
  await seedBotFixture(t.dataDir, media);
  return { t, api, media, channelMedia, close: () => t.close() };
}

function one<T>(sql: string, ...params: (string | number | null)[]): T {
  const row = getDb().prepare(sql).get(...params) as T | undefined;
  assert.ok(row, `row not found: ${sql}`);
  return row;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/* ------------------------------------------------------------------ 主链路 */

test('bot 查询 → 取资源 → 建剧导入 → 候选下载归档（数据行逐项校验）', async () => {
  const scene = await createScene();
  try {
    const initial = await scene.api.get('/api/bot/status');
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.deepEqual(initial.body, {
      enabled: true,
      sessionReady: true,
      botUsername: 'Youxiu_bot',
      cachedQueries: 0,
    });

    const search = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.equal(search.body.query, QUERY);
    assert.equal(search.body.page, 1);
    assert.equal(search.body.totalPages, 21);
    assert.equal(search.body.totalCount, 404);
    assert.equal(search.body.cached, false);
    assert.equal(search.body.results.length, 12);
    assert.deepEqual(search.body.results[0], {
      index: 1,
      title: 'Doctor X：白色黑手党时代',
      episode: 1,
      year: 2026,
      region: '韩国',
      token: 'resulttoken00001',
    });
    assert.ok(
      search.body.results.every((entry: { token: string }) => entry.token.startsWith('resulttoken')),
      '广告行/广告按钮不得出现在结果里',
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM bot_queries'), 1);

    // 第二次同参数查询走缓存：不再给 bot 发消息（`bot_queries` 仍只有 1 行）。
    const cached = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(cached.status, 200, JSON.stringify(cached.body));
    assert.equal(cached.body.cached, true);
    assert.equal(cached.body.results.length, 12);
    assert.equal(count('SELECT COUNT(*) AS n FROM bot_queries'), 1);

    const resolve = await scene.api.post('/api/bot/resolve', { token: RESOURCE_TOKEN });
    assert.equal(resolve.status, 200, JSON.stringify(resolve.body));
    assert.equal(resolve.body.messageKey, String(RESOURCE_MID));
    assert.equal(resolve.body.attachmentKey, DOCUMENT_ID);
    assert.equal(resolve.body.fileName, MEDIA_FILE_NAME);
    assert.equal(resolve.body.sizeBytes, scene.media.length);
    assert.equal(resolve.body.mimeType, 'video/mp4');
    assert.equal(resolve.body.metadata.title, 'Doctor X：白色黑手党时代');
    assert.equal(resolve.body.metadata.region, '韩国');
    assert.equal(resolve.body.metadata.director, '李正林');
    assert.equal(resolve.body.metadata.aliases.length, 5);

    const imported = await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.duplicate, false);
    const { dramaId, episodeId, candidateId } = imported.body as {
      dramaId: number;
      episodeId: number;
      candidateId: number;
    };

    // 重复导入幂等：同一候选、同一集，不再建第二条记录。
    const again = await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.candidateId, candidateId);
    assert.equal(again.body.episodeId, episodeId);
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM episodes'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 1);

    // ---- dramas：标题去掉尾部集数、年份/地区/首映/简介/别名/阵容
    const drama = one<{
      title: string;
      year: number | null;
      region: string | null;
      synopsis: string | null;
      first_air_date: string | null;
    }>('SELECT * FROM dramas WHERE id = ?', dramaId);
    assert.equal(drama.title, 'Doctor X：白色黑手党时代');
    assert.equal(drama.year, 2026);
    assert.equal(drama.region, '韩国');
    assert.equal(drama.first_air_date, '2026-10-09');
    assert.ok(drama.synopsis?.startsWith('在一间充斥着自负与腐败的医院里'));
    // 阵容/导演/类型在子表（migration 016/017），不在 dramas 的 JSON 列里。
    const names = (table: string, column: string): string[] =>
      (
        getDb()
          .prepare(`SELECT ${column} AS value FROM ${table} WHERE drama_id = ? ORDER BY sort_order`)
          .all(dramaId) as { value: string }[]
      ).map((row) => row.value);
    assert.deepEqual(names('drama_cast', 'name'), [
      '金智媛',
      '李姃垠',
      '孙贤周',
      '金宇锡',
      '李真熙',
      '金永敏',
    ]);
    assert.deepEqual(names('drama_directors', 'name'), ['李正林']);
    assert.deepEqual(names('drama_genres', 'genre'), ['剧情']);
    const aliases = getDb()
      .prepare('SELECT alias FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order')
      .all(dramaId) as { alias: string }[];
    assert.equal(aliases.length, 5);
    assert.ok(aliases.some((row) => row.alias === '医生X：白色黑手党时代'));

    // ---- episodes
    const episode = one<{ drama_id: number; season_number: number; episode_number: number }>(
      'SELECT * FROM episodes WHERE id = ?',
      episodeId,
    );
    assert.equal(episode.drama_id, dramaId);
    assert.equal(episode.season_number, 1);
    assert.equal(episode.episode_number, 1);

    // ---- sources / subscriptions：bot 来源 + kind='bot' 且 enabled=0 的订阅
    const source = one<{ id: number; channel_key: string; kind: string; title: string; username: string | null; health: string }>(
      "SELECT * FROM sources WHERE kind = 'bot'",
    );
    assert.equal(source.channel_key, '@Youxiu_bot');
    assert.equal(source.username, 'Youxiu_bot');
    assert.equal(source.title, '优影臻享（机器人）');
    assert.equal(source.health, 'healthy');

    const subscriptionId = one<{ subscription_id: number }>(
      'SELECT * FROM candidates WHERE id = ?',
      candidateId,
    ).subscription_id;
    const subscription = one<{
      id: number;
      source_id: number;
      kind: string;
      enabled: number;
      drama_id: number;
    }>('SELECT * FROM subscriptions WHERE id = ?', subscriptionId);
    assert.equal(subscription.source_id, source.id);
    assert.equal(subscription.drama_id, dramaId);
    assert.equal(subscription.kind, 'bot');
    assert.equal(Number(subscription.enabled), 0, '机器人订阅不得被调度扫描');

    // ---- candidates：命中/已确认 + bot 的 message/attachment 键
    const candidate = one<{
      subscription_id: number;
      source_id: number;
      drama_id: number;
      message_key: string;
      message_link: string | null;
      attachment_key: string;
      attachment_name: string | null;
      size_bytes: number | null;
      verdict: string;
      review_state: string;
      season_number: number | null;
      episode_number: number | null;
      parsed_episode: number | null;
    }>('SELECT * FROM candidates WHERE id = ?', candidateId);
    assert.equal(candidate.subscription_id, subscription.id);
    assert.equal(candidate.source_id, source.id);
    assert.equal(candidate.drama_id, dramaId);
    assert.equal(candidate.message_key, String(RESOURCE_MID));
    assert.equal(candidate.attachment_key, DOCUMENT_ID);
    assert.equal(candidate.attachment_name, MEDIA_FILE_NAME);
    assert.equal(candidate.size_bytes, scene.media.length);
    assert.equal(candidate.message_link, `https://t.me/Youxiu_bot?start=${RESOURCE_TOKEN}`);
    assert.equal(candidate.verdict, 'matched');
    assert.equal(candidate.review_state, 'confirmed');
    assert.equal(candidate.season_number, 1);
    assert.equal(candidate.episode_number, 1);
    assert.equal(candidate.parsed_episode, 1);

    // ---- 来源隔离：bot 来源不出现在 /api/sources，也不能按频道扫描
    const sources = await scene.api.get('/api/sources');
    assert.equal(sources.status, 200);
    assert.deepEqual(sources.body.sources, []);
    const scan = await scene.api.post(`/api/sources/${source.id}/scan`);
    assert.equal(scan.status, 409, JSON.stringify(scan.body));
    assert.equal(scan.body.error.code, 'bot_source_not_scannable');

    // ---- 下载：候选闸门 → 任务 → 归档字节/哈希
    const download = await scene.api.post(`/api/candidates/${candidateId}/download`);
    assert.equal(download.status, 201, JSON.stringify(download.body));
    const taskId = download.body.task.id as number;
    assert.equal(download.body.task.state, 'queued');
    const task = one<{ candidate_id: number; episode_id: number; drama_id: number; state: string }>(
      'SELECT * FROM download_tasks WHERE id = ?',
      taskId,
    );
    assert.equal(task.candidate_id, candidateId);
    assert.equal(task.episode_id, episodeId);
    assert.equal(task.drama_id, dramaId);
    assert.equal(task.state, 'queued');

    const tick = await scene.api.post('/api/_test/tick');
    assert.equal(tick.status, 200);
    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body.task));
    const list = await scene.api.get('/api/tasks?state=completed&limit=1');
    assert.equal(list.status, 200);
    assert.equal(list.body.tasks[0]?.id, taskId);
    assert.deepEqual(list.body.tasks[0]?.source, {
      kind: 'bot', title: '优影臻享（机器人）', username: 'Youxiu_bot',
    });
    assert.deepEqual(detail.body.task.source, list.body.tasks[0]?.source);
    assert.equal(detail.body.task.progressBytes, scene.media.length);
    assert.equal(detail.body.mediaFile.sizeBytes, scene.media.length);
    assert.equal(detail.body.mediaFile.sha256, sha256(scene.media));

    // 关键断言：`services/download.ts` 必须把来源 kind 传给适配器——机器人资源
    // 在 user peer 里，重启后回到队列的任务只有靠它才不会走成频道路径。
    const recorded = mockAdapter().downloadRequests;
    assert.equal(recorded.length, 1, JSON.stringify(recorded));
    assert.deepEqual(recorded[0], {
      channelKey: '@Youxiu_bot',
      messageKey: String(RESOURCE_MID),
      attachmentKey: DOCUMENT_ID,
      peerKind: 'bot',
    });

    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.size, scene.media.length);
    assert.equal(facts[0]?.sha256, sha256(scene.media));
    assert.match(facts[0]?.relativePath ?? '', /S01E01/);

    const status = await scene.api.get('/api/bot/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.cachedQueries, 1);
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------------- 来源隔离 */

test('来源隔离：频道来源照旧可见，bot 来源只在导入后落库且隐藏', async () => {
  const scene = await createScene({ withChannel: true });
  try {
    const added = await scene.api.post('/api/sources', { channel: '@mock_drama' });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.source.channelKey, 'mock_drama');

    // 只查询不导入：还没有 bot 来源。
    await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'bot'"), 0);
    let listed = await scene.api.get('/api/sources');
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.body.sources.map((source: { channelKey: string }) => source.channelKey),
      ['mock_drama'],
    );

    await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'bot'"), 1);
    listed = await scene.api.get('/api/sources');
    assert.deepEqual(
      listed.body.sources.map((source: { channelKey: string }) => source.channelKey),
      ['mock_drama'],
      'bot 来源不进入频道来源列表',
    );
    const status = await scene.api.get('/api/telegram/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.sources.count, 1, '来源计数只统计频道来源');
    // 新来源在第一次扫描前是 unknown，所以健康数为 0（与 bot 来源无关）。
    assert.equal(status.body.sources.healthy, 0);
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------------- 错误路径 */

test('错误映射：bot_disabled / not_connected / bot_no_result / 无效 token / 订阅门槛', async () => {
  const scene = await createScene();
  try {
    // 没有配置回复的查询：bot 收下消息但不回复 → 422 bot_no_result
    const empty = await scene.api.post('/api/bot/search', { query: '不存在的片名' });
    assert.equal(empty.status, 422, JSON.stringify(empty.body));
    assert.equal(empty.body.error.code, 'bot_no_result');

    // 未缓存的第 2 页：明确报错，不把第 1 页当第 2 页返回
    const page2 = await scene.api.post('/api/bot/search', { query: QUERY, page: 2 });
    assert.equal(page2.status, 422, JSON.stringify(page2.body));
    assert.equal(page2.body.error.code, 'bot_no_result');

    // 超过 botQueryMaxPages（默认 3）
    const tooFar = await scene.api.post('/api/bot/search', { query: QUERY, page: 99 });
    assert.equal(tooFar.status, 400, JSON.stringify(tooFar.body));
    assert.equal(tooFar.body.error.code, 'bad_request');

    // 空片名 / 非法 token
    const blank = await scene.api.post('/api/bot/search', { query: '   ' });
    assert.equal(blank.status, 400);
    const badToken = await scene.api.post('/api/bot/resolve', { token: 'a' });
    assert.equal(badToken.status, 400, JSON.stringify(badToken.body));

    // 字符集由 `services/bot-query.ts` 的 `isBotResourceToken` 独占（路由不自带
    // 正则）：长度合法但含非法字符 → 400，且 resolve/import 走同一处、文案不变。
    const badCharset = await scene.api.post('/api/bot/resolve', { token: 'ab cd' });
    assert.equal(badCharset.status, 400, JSON.stringify(badCharset.body));
    assert.equal(badCharset.body.error.code, 'bad_request');
    assert.equal(badCharset.body.error.message, '资源 token 格式不正确');
    const badCharsetImport = await scene.api.post('/api/bot/import', { token: 'abcd/efg' });
    assert.equal(badCharsetImport.status, 400, JSON.stringify(badCharsetImport.body));
    assert.equal(badCharsetImport.body.error.message, '资源 token 格式不正确');

    // 未知 token：机器人没有可下载资源
    const unknown = await scene.api.post('/api/bot/resolve', { token: UNKNOWN_TOKEN });
    assert.equal(unknown.status, 409, JSON.stringify(unknown.body));
    assert.equal(unknown.body.error.code, 'bot_resource_unavailable');

    // 门槛文案优先于「没有媒体」：UI 才能提示去订阅
    const gate = await scene.api.post('/api/bot/resolve', { token: GATE_TOKEN });
    assert.equal(gate.status, 409, JSON.stringify(gate.body));
    assert.equal(gate.body.error.code, 'bot_subscription_required');

    // 未启用 → 409 bot_disabled（status 仍然可读，enabled=false）
    updateSettings({ botQueryEnabled: false });
    const disabledSearch = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(disabledSearch.status, 409, JSON.stringify(disabledSearch.body));
    assert.equal(disabledSearch.body.error.code, 'bot_disabled');
    const disabledStatus = await scene.api.get('/api/bot/status');
    assert.equal(disabledStatus.status, 200);
    assert.equal(disabledStatus.body.enabled, false);
    updateSettings({ botQueryEnabled: true });

    // 会话被撤销 → 409 not_connected
    const revoked = await scene.api.post('/api/_test/mock/revoke');
    assert.equal(revoked.status, 200);
    const offline = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(offline.status, 409, JSON.stringify(offline.body));
    assert.equal(offline.body.error.code, 'not_connected');
    const offlineStatus = await scene.api.get('/api/bot/status');
    assert.equal(offlineStatus.status, 200);
    assert.equal(offlineStatus.body.enabled, true);
    assert.equal(offlineStatus.body.sessionReady, false);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- 下载来源 kind 传播 */

test('频道来源仍传 peerKind=channel（下载链路回归）', async () => {
  const scene = await createScene({ withChannel: true });
  try {
    const added = await scene.api.post('/api/sources', { channel: '@mock_drama' });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const sourceId = added.body.source.id as number;

    const now = new Date().toISOString();
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
           VALUES (?, ?, NULL, 'watching', ?, ?)`,
        )
        .run('频道测试剧', 2026, now, now).lastInsertRowid,
    );
    const subscriptionId = Number(
      getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, schedule_interval_seconds, timezone, enabled, rule_version,
              created_at, updated_at)
           VALUES (?, ?, 3600, 'Asia/Shanghai', 0, 1, ?, ?)`,
        )
        .run(dramaId, sourceId, now, now).lastInsertRowid,
    );
    const candidateId = Number(
      getDb()
        .prepare(
          `INSERT INTO candidates
             (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
              quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
              season_number, episode_number, first_seen_at, updated_at)
           VALUES (?, ?, ?, '101', NULL, ?, '1080p', ?, 'att-1', 'ep01.mp4', 'matched', ?, 'auto',
                   1, 1, ?, ?)`,
        )
        .run(
          subscriptionId,
          sourceId,
          dramaId,
          '频道测试剧 第1集 1080p',
          scene.channelMedia.length,
          '频道来源回归',
          now,
          now,
        ).lastInsertRowid,
    );

    const download = await scene.api.post(`/api/candidates/${candidateId}/download`);
    assert.equal(download.status, 201, JSON.stringify(download.body));
    const tick = await scene.api.post('/api/_test/tick');
    assert.equal(tick.status, 200);

    const recorded = mockAdapter().downloadRequests;
    assert.equal(recorded.length, 1, JSON.stringify(recorded));
    assert.deepEqual(recorded[0], {
      channelKey: 'mock_drama',
      messageKey: '101',
      attachmentKey: 'att-1',
      peerKind: 'channel',
    });
    const detail = await scene.api.get(`/api/tasks/${download.body.task.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body.task));
    const list = await scene.api.get('/api/tasks?state=completed&limit=1');
    assert.equal(list.status, 200);
    assert.equal(list.body.tasks[0]?.id, download.body.task.id);
    assert.deepEqual(list.body.tasks[0]?.source, {
      kind: 'channel', title: added.body.source.title, username: added.body.source.username,
    });
    assert.deepEqual(detail.body.task.source, list.body.tasks[0]?.source);
  } finally {
    await scene.close();
  }
});

/* --------------------------------- 下载在飞时的机器人查询（issue-12-05） */

test('下载在飞时 bot 查询照常执行：不返回 adapter_busy，下载流不被打断', async () => {
  const scene = await createScene();
  try {
    const adapter = mockAdapter();
    const imported = await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const candidateId = imported.body.candidateId as number;

    const created = await scene.api.post(`/api/candidates/${candidateId}/download`);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const taskId = created.body.task.id as number;

    // 每块字节都慢下来（2s/块 × 4 块 ≈ 8s 窗口），bot 查询必须落在这个窗口里。
    // 200ms/块 只有 800ms：并行跑测试时 HTTP/事件循环排队就能把窗口耗掉，
    // 下载先完成 → botActionsDuringDownload 为空 → 偶发失败（CAVEAT-2）。
    await writeFile(
      path.join(scene.t.dataDir, 'mock', 'telegram', 'faults.json'),
      `${JSON.stringify({ downloadChunkDelayMs: 2_000 })}\n`,
      'utf8',
    );

    const tick = scene.api.post('/api/_test/tick');
    await waitFor(
      async () => {
        const row = getDb()
          .prepare('SELECT state FROM download_tasks WHERE id = ?')
          .get(taskId) as { state: string } | undefined;
        return row?.state === 'downloading';
      },
      { timeoutMs: 3000, label: 'task downloading' },
    );
    // 任务行先落 downloading，适配器侧计数要等 download() 真正被调用才 +1；
    // 并行负载下这一段调度可能跨过好几个 tick，必须轮询到「适配器在飞」再断言
    // （CAVEAT-2：只等 DB 状态会在并行跑时偶发 0 !== 1）。
    await waitFor(async () => adapter.downloadsInFlight === 1, {
      timeoutMs: 5_000,
      label: 'adapter download in flight',
    });

    // 事故现场复现：频道 0 命中 → 机器人兜底那一刻，另一个下载正占着会话。
    // 真实适配器修复前会在这里抛 `unsupported(…占用…)` → 503 `adapter_busy`
    // （群里回「当前有下载/扫描在跑，稍后再试。」）。适配器侧的准入判定由
    // `10-playwright-adapter.test.ts` 的 `botChatGate` + 结构性断言锁住，
    // 这条端到端用例锁的是服务层与适配器的契约：下载在飞时 bot 查询照常成功，
    // 且不会打断在飞的下载。
    const search = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.equal(search.body.results.length, 12);
    assert.equal(search.body.cached, false);

    // 适配器侧证词：bot 动作确实发生在下载进行中，且下载没有被取消。
    const botActions = adapter.botActionsDuringDownload;
    assert.ok(botActions.includes('sendPeerText'), `发送必须在下载进行中执行：${botActions}`);
    assert.ok(
      botActions.filter((action) => action === 'readPeerMessages').length >= 2,
      `基线读取与回读都必须在下载进行中执行：${botActions}`,
    );
    assert.deepEqual(
      [...new Set(botActions)].sort(),
      ['readPeerMessages', 'sendPeerText'],
      '下载期间只允许 bot 会话动作，不得有额外的下载/取消动作',
    );
    assert.equal(adapter.downloadsInFlight, 1, 'bot 动作不得结束或取消在飞的下载流');

    const ticked = await tick;
    assert.equal(ticked.status, 200, JSON.stringify(ticked.body));

    const done = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(done.body.task.state, 'completed', JSON.stringify(done.body.task));
    assert.equal(done.body.task.progressBytes, scene.media.length);
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.size, scene.media.length);
    assert.equal(facts[0]?.sha256, sha256(scene.media), '字节必须完整：下载流没有被会话切换打断');
  } finally {
    await scene.close();
  }
});

test('bot 会话动作在飞时下载有界等待后成功：attempts=1、hard_failures=0（CAVEAT-C）', async () => {
  const scene = await createScene();
  try {
    const imported = await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const candidateId = imported.body.candidateId as number;

    const created = await scene.api.post(`/api/candidates/${candidateId}/download`);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const taskId = created.body.task.id as number;

    // bot 查询在飞（模拟 1s）：适配器有界等待它结束再开始下载。
    // 1s 给 tick 前的 reconcile/门禁留出余量，避免并行负载下窗口提前耗尽。
    const adapter = new BotChatHoldMockAdapter(scene.t.dataDir);
    adapter.holdBotChatFor(1_000);
    setAdapterForTests(adapter);

    const ticked = await scene.api.post('/api/_test/tick');
    assert.equal(ticked.status, 200, JSON.stringify(ticked.body));
    assert.ok(adapter.waitedMs >= 500, `下载必须真的等过 bot 会话：${adapter.waitedMs}ms`);

    const row = one<{
      state: string;
      attempts: number;
      hard_failures: number;
      progress_bytes: number;
    }>(
      'SELECT state, attempts, hard_failures, progress_bytes FROM download_tasks WHERE id = ?',
      taskId,
    );
    assert.equal(row.state, 'completed', JSON.stringify(row));
    assert.equal(row.attempts, 1, '等待后必须一次完成，不得 retry');
    assert.equal(row.hard_failures, 0, '等待不得消耗 hard_failures（max_attempts=3）');
    assert.equal(Number(row.progress_bytes), scene.media.length);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId),
      1,
      '只允许一次尝试记录',
    );
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------------- 缓存 */

test('缓存：TTL 内命中、过期后重新查询，且始终只有一行（upsert）', async () => {
  const scene = await createScene();
  try {
    updateSettings({ botQueryCacheTtlSeconds: 1 });
    const first = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.cached, false);

    const hit = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(hit.status, 200, JSON.stringify(hit.body));
    assert.equal(hit.body.cached, true);
    assert.equal(hit.body.results.length, 12);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const expired = await scene.api.post('/api/bot/search', { query: QUERY });
    assert.equal(expired.status, 200, JSON.stringify(expired.body));
    assert.equal(expired.body.cached, false, 'TTL 过期后必须重新问 bot');
    assert.equal(expired.body.results.length, 12);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM bot_queries'),
      1,
      '同一 (bot, query, page) 只有一行',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------ 设置校验 */

test('设置：五个新字段有默认值，updateSettings 拒绝非法值', async () => {
  const scene = await createScene();
  try {
    const settings = await scene.api.get('/api/settings');
    assert.equal(settings.status, 200);
    assert.equal(settings.body.botQueryEnabled, true);
    assert.equal(settings.body.botQueryUsername, 'Youxiu_bot');
    assert.equal(settings.body.botQueryTimeoutMs, 2_000);
    assert.equal(settings.body.botQueryCacheTtlSeconds, 1_800);
    assert.equal(settings.body.botQueryMaxPages, 3);

    assert.throws(() => updateSettings({ botQueryUsername: '@' }), /机器人用户名/);
    assert.throws(() => updateSettings({ botQueryTimeoutMs: 10 }), /必须在 2000–120000/);
    assert.throws(() => updateSettings({ botQueryCacheTtlSeconds: -1 }), /必须在 0–604800/);
    assert.throws(() => updateSettings({ botQueryMaxPages: 999 }), /必须在 1–20/);
    assert.throws(
      () => updateSettings({ botQueryEnabled: 'yes' as unknown as boolean }),
      /必须是布尔值/,
    );

    // 合法值落库（`@` 前缀被规范化掉）
    updateSettings({ botQueryUsername: '@Other_bot', botQueryMaxPages: 5 });
    const updated = await scene.api.get('/api/settings');
    assert.equal(updated.body.botQueryUsername, 'Other_bot');
    assert.equal(updated.body.botQueryMaxPages, 5);
    // bot 来源的 channel_key 跟随设置变化
    const imported = await scene.api.post('/api/bot/import', { token: RESOURCE_TOKEN });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const source = one<{ channel_key: string; title: string }>(
      "SELECT * FROM sources WHERE kind = 'bot'",
    );
    assert.equal(source.channel_key, '@Other_bot');
    assert.equal(source.title, 'Other_bot（机器人）');
  } finally {
    await scene.close();
  }
});

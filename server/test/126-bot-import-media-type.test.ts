/**
 * feat-media-type-inference 接线 — `importBotResource` 用资源自己的 caption/文件名
 * 判 `dramas.media_type`（tv → variety → movie 阶梯，判不出保持 unknown）。
 *
 * 覆盖：
 *  1. 三条真实式 caption：电影形态（含 `首映` 字段块）→ movie、tv 形态（`第3集`）
 *     → tv、综艺形态（`2026-11-26 上`）→ variety，各落一条 `category='metadata'`
 *     事件（含 inferredMediaType/duplicate/createdDrama）；重复导入不再记第二条；
 *  2. CAS：已定 `movie` 的剧再导入 tv 形态资源 → 仍是 `movie`，且不写事件；
 *  3. 判不出（caption 没有身份字段）→ 保持 `unknown`，且不写事件。
 *
 * 机器人会话由 `<dataDir>/mock/telegram/bot.json` 的 `resources` 驱动
 * （`adapters/mock.ts` 的 `MockBotFixture`），不访问真实 Telegram；直接调用
 * `importBotResource`，不走下载闸门（本切片不建任务）。
 *
 * Run: node --test --test-concurrency=1 server/test/126-bot-import-media-type.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { createDrama } from '../src/services/catalog.ts';
import {
  importBotResource,
  resetBotQueryStateForTests,
  type BotImportResult,
} from '../src/services/bot-query.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ 夹具 */

interface BotResourceFixture {
  mid: number;
  text: string;
  media?: { documentId: string; fileName: string; mimeType: string; sizeBytes: number };
}

/** `<dataDir>/mock/telegram/bot.json`：`/start <token>` 的结构化资源回复。 */
async function seedBotResources(
  dataDir: string,
  resources: Record<string, BotResourceFixture>,
): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(root, { recursive: true });
  const fixture = {
    peerKey: '@Youxiu_bot',
    peerId: 7487350635,
    username: 'Youxiu_bot',
    title: '优影臻享',
    resources,
  };
  await writeFile(path.join(root, 'bot.json'), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
}

function media(fileName: string, documentId: string) {
  return { documentId, fileName, mimeType: 'video/mp4', sizeBytes: 8 * 1024 * 1024 };
}

const MOVIE_TOKEN = 'movieToken00000000000000000000001';
const TV_TOKEN = 'tvToken000000000000000000000000002';
const VARIETY_TOKEN = 'varietyToken0000000000000000000003';
const UNKNOWN_TOKEN = 'unknownToken00000000000000000000004';

/** 真实式电影 caption：身份字段 + 首映/地区字段块（首映不得被读成播出日期）。 */
const MOVIE_CAPTION = ['片名：不汗党', '又名：Undercover', '首映：2017-05-17', '地区：韩国'].join(
  '\n',
);
const TV_CAPTION = '片名：某剧 第3集';
const VARIETY_CAPTION = '片名：某综艺 2026-11-26 上';
/** 判不出：没有任何身份字段，文件名也不带片名。 */
const UNKNOWN_CAPTION = ['地区：韩国', '首映：2017-05-17', '#某标签'].join('\n');

function resources(): Record<string, BotResourceFixture> {
  return {
    [MOVIE_TOKEN]: {
      mid: 3001,
      text: MOVIE_CAPTION,
      media: media('[youxiu]不汗党 蓝光.mp4', 'doc-movie'),
    },
    [TV_TOKEN]: {
      mid: 3002,
      text: TV_CAPTION,
      media: media('某剧.S01E03.1080p.mkv', 'doc-tv'),
    },
    [VARIETY_TOKEN]: {
      mid: 3003,
      text: VARIETY_CAPTION,
      media: media('某综艺.2026.11.26.1080p.mp4', 'doc-variety'),
    },
    [UNKNOWN_TOKEN]: {
      mid: 3004,
      text: UNKNOWN_CAPTION,
      media: media('x.mp4', 'doc-unknown'),
    },
  };
}

/* ------------------------------------------------------------------ 断言工具 */

function one<T>(sql: string, ...params: (string | number | null)[]): T {
  const row = getDb().prepare(sql).get(...params) as T | undefined;
  assert.ok(row, `row not found: ${sql}`);
  return row;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function mediaTypeOf(dramaId: number): string {
  return one<{ media_type: string }>('SELECT media_type FROM dramas WHERE id = ?', dramaId)
    .media_type;
}

function metadataEventsOf(dramaId: number): Array<{ message: string; data_json: string }> {
  return getDb()
    .prepare(
      `SELECT message, data_json FROM events
        WHERE category = 'metadata' AND ref_type = 'drama' AND ref_id = ?
        ORDER BY id`,
    )
    .all(String(dramaId)) as Array<{ message: string; data_json: string }>;
}

async function withApp(fn: (app: TestApp) => Promise<void>): Promise<void> {
  // 单飞锁/资源缓存跨 app 存活，每个场景清一次（同 111 的做法）。
  resetBotQueryStateForTests();
  const app = await createTestApp({ telegramReady: true });
  try {
    await seedBotResources(app.dataDir, resources());
    await fn(app);
  } finally {
    await app.close();
  }
}

/* ------------------------------------------------------------------ 用例 */

test('三种 caption → movie / tv / variety，各一条 metadata 事件；重复导入不再记', async () => {
  await withApp(async () => {
    const movie: BotImportResult = await importBotResource({ token: MOVIE_TOKEN });
    const tv: BotImportResult = await importBotResource({ token: TV_TOKEN });
    const variety: BotImportResult = await importBotResource({ token: VARIETY_TOKEN });

    assert.equal(mediaTypeOf(movie.dramaId), 'movie', '电影形态');
    assert.equal(mediaTypeOf(tv.dramaId), 'tv', 'tv 形态');
    assert.equal(mediaTypeOf(variety.dramaId), 'variety', '综艺形态');

    const movieEvents = metadataEventsOf(movie.dramaId);
    assert.equal(movieEvents.length, 1);
    assert.equal(movieEvents[0]!.message, '机器人资源类型已判定为电影');
    const data = JSON.parse(movieEvents[0]!.data_json) as Record<string, unknown>;
    assert.equal(data.inferredMediaType, 'movie');
    assert.equal(data.dramaId, movie.dramaId);
    assert.equal(data.duplicate, false);
    assert.equal(data.createdDrama, true);

    assert.equal(metadataEventsOf(tv.dramaId).length, 1);
    assert.equal(metadataEventsOf(tv.dramaId)[0]!.message, '机器人资源类型已判定为电视剧');
    assert.equal(metadataEventsOf(variety.dramaId).length, 1);
    assert.equal(metadataEventsOf(variety.dramaId)[0]!.message, '机器人资源类型已判定为综艺');

    // 重复导入同一资源：剧已定类型，CAS 命中 0 行 → 不写第二条事件。
    const again = await importBotResource({ token: MOVIE_TOKEN });
    assert.equal(again.duplicate, true);
    assert.equal(again.dramaId, movie.dramaId);
    assert.equal(mediaTypeOf(movie.dramaId), 'movie');
    assert.equal(metadataEventsOf(movie.dramaId).length, 1);

    assert.equal(count(`SELECT COUNT(*) AS n FROM events WHERE category = 'metadata'`), 3);
  });
});

test('CAS 不覆盖已定类型：预先设为 movie 的剧导入 tv 形态资源 → 仍是 movie 且不记事件', async () => {
  await withApp(async () => {
    const existing = createDrama({
      title: '用户已定类型的剧',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    getDb()
      .prepare(`UPDATE dramas SET media_type = 'movie', updated_at = ? WHERE id = ?`)
      .run('2026-01-01T00:00:00.000Z', existing.id);

    const imported = await importBotResource({ token: TV_TOKEN, dramaId: existing.id });

    assert.equal(imported.dramaId, existing.id);
    assert.equal(mediaTypeOf(existing.id), 'movie', 'CAS 只更新 unknown 的剧');
    assert.equal(metadataEventsOf(existing.id).length, 0, '没有落库就不记事件');
    assert.equal(count(`SELECT COUNT(*) AS n FROM events WHERE category = 'metadata'`), 0);
  });
});

test('判不出（caption 没有身份字段）→ 保持 unknown 且不记事件', async () => {
  await withApp(async () => {
    const imported = await importBotResource({ token: UNKNOWN_TOKEN });

    assert.equal(mediaTypeOf(imported.dramaId), 'unknown');
    assert.equal(metadataEventsOf(imported.dramaId).length, 0);
    assert.equal(count(`SELECT COUNT(*) AS n FROM events WHERE category = 'metadata'`), 0);
    // 导入本身照旧成功：类型判不出不影响建剧/建集/候选。
    assert.equal(count(`SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?`, imported.dramaId), 1);
    assert.equal(count(`SELECT COUNT(*) AS n FROM dramas`), 1);
  });
});

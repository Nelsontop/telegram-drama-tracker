import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { scanSubscriptionNow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * VS05 — enabled subscriptions scan, only fill missing episodes, idempotent
 * scheduling, pause and missed-run catch-up (contract §5 "调度").
 */

const CHANNEL_KEY = 'dramachannel';
const PASSWORD = 'test-password-123';

interface Api {
  get(url: string): Promise<{ status: number; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
}

interface MessageSpec {
  messageKey: string;
  attachmentKey: string;
  fileName: string;
  text: string;
  content: Buffer;
}

interface DramaSpec {
  title: string;
  year?: number | null;
  totalEpisodes?: number | null;
  enabled?: boolean;
  intervalSeconds?: number;
  timezone?: string;
  include?: string[];
  exclude?: string[];
  nextRunAt?: string | null;
}

interface ScheduleScene {
  t: TestApp;
  api: Api;
  sourceId: number;
  addDrama(spec: DramaSpec): { dramaId: number; subscriptionId: number };
  preseedMedia(dramaId: number, season: number, episode: number, content: Buffer): Promise<void>;
  tick(): Promise<void>;
  close(): Promise<void>;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function video(episode: number): Buffer {
  return makeMp4({ episode, paddingBytes: 2048 });
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function insertSource(): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, created_at, updated_at)
       VALUES (?, '测试频道', '@testdrama', 'healthy', ?, NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, JSON.stringify(null), now, now);
  return Number(result.lastInsertRowid);
}

async function createScheduleScene(messages: MessageSpec[]): Promise<ScheduleScene> {
  const t = await createTestApp({ telegramReady: true });
  // The synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // classify every one of them as "too small" and no test could match anything.
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  const api: Api = {
    get: (url) => t.client.get(url, { cookie }),
    post: (url, body) => t.client.post(url, body, { cookie }),
  };
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '测试频道', username: '@testdrama', accessible: true }],
    messages: {
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: [
          { attachmentKey: message.attachmentKey, fileName: message.fileName, content: message.content },
        ],
      })),
    },
  });
  const sourceId = insertSource();
  return {
    t,
    api,
    sourceId,
    addDrama: (spec) => {
      const now = nowIso();
      const dramaResult = getDb()
        .prepare(
          `INSERT INTO dramas (title, year, aliases_json, total_episodes, status, created_at, updated_at)
           VALUES (?, ?, '[]', ?, 'watching', ?, ?)`,
        )
        .run(spec.title, spec.year ?? 2026, spec.totalEpisodes ?? null, now, now);
      const dramaId = Number(dramaResult.lastInsertRowid);
      const subscriptionResult = getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, include_json, exclude_json, quality_pref, start_episode,
              schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
              missing_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, 1, NULL, ?, '[]', ?, ?)`,
        )
        .run(
          dramaId,
          sourceId,
          JSON.stringify(spec.include ?? []),
          JSON.stringify(spec.exclude ?? []),
          spec.intervalSeconds ?? 3600,
          spec.timezone ?? 'Asia/Shanghai',
          spec.enabled ? 1 : 0,
          spec.nextRunAt ?? null,
          now,
          now,
        );
      return { dramaId, subscriptionId: Number(subscriptionResult.lastInsertRowid) };
    },
    preseedMedia: async (dramaId, season, episode, content) => {
      const episodeRow = ensureEpisode(dramaId, season, episode);
      const relativePath = `preseed/drama-${dramaId}-S${season}E${episode}.mp4`;
      const absolute = path.join(t.mediaDir, relativePath);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, content);
      const now = nowIso();
      getDb()
        .prepare(
          `INSERT INTO media_files
             (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
              archived_at, created_at)
           VALUES (?, ?, NULL, NULL, ?, ?, ?, 'verified', ?, ?)`,
        )
        .run(dramaId, episodeRow.id, relativePath, content.length, sha256(content), now, now);
    },
    tick: async () => {
      const result = await api.post('/api/_test/tick');
      assert.equal(result.status, 200);
    },
    close: () => t.close(),
  };
}

function setSubscriptionEnabled(subscriptionId: number, enabled: boolean, nextRunAt: string | null): void {
  getDb()
    .prepare('UPDATE subscriptions SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, nextRunAt, nowIso(), subscriptionId);
}

test('VS05: 启用订阅 → 扫描候选、只下缺集、自动任务幂等、next_run_at 按时区/间隔推进', async () => {
  const ep1 = video(1);
  const ep2 = video(2);
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: ep1 },
    { messageKey: '102', attachmentKey: 'att-2', fileName: 'ep02.mp4', text: '测试剧 第2集 1080p', content: ep2 },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '测试剧', totalEpisodes: 2, enabled: true });
    await scene.preseedMedia(dramaId, 1, 1, ep1);

    const before = Date.now();
    await scene.tick();

    const subscription = getDb()
      .prepare('SELECT * FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as any;
    const missing = JSON.parse(subscription.missing_json) as Array<{ season: number; episode: number }>;
    assert.deepEqual(missing, [{ season: 1, episode: 2 }]);
    assert.ok(subscription.last_scan_at, 'last_scan_at must be set');
    const nextRun = Date.parse(subscription.next_run_at);
    assert.ok(nextRun >= before + 3500_000 && nextRun <= Date.now() + 3700_000, 'next_run_at ≈ now + interval');

    const tasks = getDb().prepare('SELECT * FROM download_tasks').all() as any[];
    assert.equal(tasks.length, 1, JSON.stringify(tasks));
    assert.equal(tasks[0].automated, 1);
    assert.equal(tasks[0].drama_id, dramaId);
    assert.equal(tasks[0].state, 'queued');
    assert.match(tasks[0].idempotency_key, /^subscription:\d+:episode:1x2$/);

    const candidates = getDb().prepare('SELECT * FROM candidates').all() as any[];
    assert.equal(candidates.length, 2);
    assert.equal(count("SELECT COUNT(*) AS n FROM candidates WHERE verdict = 'matched'"), 2);

    // Next tick runs the queued auto task; no new task is created.
    await scene.tick();
    const done = getDb().prepare('SELECT * FROM download_tasks').all() as any[];
    assert.equal(done.length, 1);
    assert.equal(done[0].state, 'completed');

    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 2, JSON.stringify(facts));
    const downloaded = facts.find((fact) => !fact.relativePath.startsWith('preseed/'));
    assert.ok(downloaded, 'downloaded episode missing');
    assert.equal(downloaded.sha256, sha256(ep2));
    assert.match(downloaded.relativePath, /S01E02/);

    // Repeated tick with a due subscription: no duplicate tasks.
    setSubscriptionEnabled(subscriptionId, true, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 2);
  } finally {
    await scene.close();
  }
});

test('VS05: 停机错过计划时间后只补查一次', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: video(1) },
  ]);
  try {
    const missed = new Date(Date.now() - 3 * 3600_000).toISOString();
    const { subscriptionId } = scene.addDrama({
      title: '测试剧',
      totalEpisodes: 1,
      enabled: true,
      nextRunAt: missed,
    });
    await scene.tick();
    const afterFirst = getDb()
      .prepare('SELECT last_scan_at, next_run_at FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as any;
    assert.ok(afterFirst.last_scan_at, 'missed run should be caught up once');
    assert.ok(Date.parse(afterFirst.next_run_at) > Date.now());

    await scene.tick();
    const afterSecond = getDb()
      .prepare('SELECT last_scan_at, next_run_at FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as any;
    assert.equal(afterSecond.last_scan_at, afterFirst.last_scan_at, 'no re-scan before next_run_at');
    assert.equal(afterSecond.next_run_at, afterFirst.next_run_at);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('VS05: 暂停订阅不新增自动任务，已存在任务保留', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: video(1) },
  ]);
  try {
    const { subscriptionId } = scene.addDrama({ title: '测试剧', totalEpisodes: 1, enabled: false });
    setSubscriptionEnabled(subscriptionId, false, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 0, 'paused subscription must not scan');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);

    setSubscriptionEnabled(subscriptionId, true, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);

    // Pause again: the queued task is retained (processed by the download
    // worker), but no *new* task appears.
    setSubscriptionEnabled(subscriptionId, false, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    await scene.tick();
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'completed'"), 1);
  } finally {
    await scene.close();
  }
});

test('VS05: 未知总集数不编造缺集', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: video(1) },
  ]);
  try {
    const { subscriptionId } = scene.addDrama({ title: '测试剧', totalEpisodes: null, enabled: true });
    await scene.tick();
    const subscription = getDb()
      .prepare('SELECT missing_json FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as { missing_json: string };
    const missing = JSON.parse(subscription.missing_json) as Array<{ season: number; episode: number }>;
    // Coverage view: total episodes unknown ⇒ no invented gaps (VS03 contract).
    assert.deepEqual(missing, []);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE episode_number > 1'),
      0,
      'must not invent episodes beyond what was scanned',
    );
  } finally {
    await scene.close();
  }
});

test('VS05: 同一目标的自动任务与手动任务去重（不同幂等键不重复下载）', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: video(1) },
  ]);
  try {
    scene.addDrama({ title: '测试剧', totalEpisodes: 1, enabled: true });
    await scene.tick();
    const candidate = getDb().prepare('SELECT id FROM candidates').get() as { id: number };
    const automated = getDb().prepare('SELECT id, target_path FROM download_tasks').get() as {
      id: number;
      target_path: string;
    };
    const manual = await scene.api.post(`/api/candidates/${candidate.id}/download`);
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
    assert.equal(manual.body.duplicate, true);
    assert.equal(manual.body.task.id, automated.id);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('VS05: 兼容 sources.cursor_json 的字符串格式（VS02 写入）与旧对象格式', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '测试剧 第1集 1080p', content: video(1) },
  ]);
  try {
    const { subscriptionId } = scene.addDrama({ title: '测试剧', totalEpisodes: 1, enabled: true });
    // VS02 `services/sources.ts` persists JSON scalar strings ("null"/"12").
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify(null), scene.sourceId);

    await scene.tick();
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates'),
      1,
      'scheduler must not throw on a scalar-string cursor',
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);

    const cursorJson = (
      getDb().prepare('SELECT cursor_json FROM sources WHERE id = ?').get(scene.sourceId) as {
        cursor_json: string;
      }
    ).cursor_json;
    const parsed = JSON.parse(cursorJson) as unknown;
    assert.ok(
      parsed === null || typeof parsed === 'string',
      `canonical scalar cursor expected, got ${cursorJson}`,
    );

    // Legacy `{"cursor": ...}` rows from earlier builds remain readable.
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify({ cursor: null }), scene.sourceId);
    setSubscriptionEnabled(subscriptionId, true, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('VS05: 两部剧同来源互不串（仅启用的订阅产生任务）', async () => {
  const scene = await createScheduleScene([
    { messageKey: '101', attachmentKey: 'att-a', fileName: 'a01.mp4', text: '剧A 第1集 1080p', content: video(1) },
    {
      messageKey: '102',
      attachmentKey: 'att-b',
      fileName: 'b01.mp4',
      text: '剧B 第1集 1080p',
      content: makeMp4({ episode: 1, paddingBytes: 4096 }),
    },
  ]);
  try {
    const dramaA = scene.addDrama({ title: '剧A', totalEpisodes: 1, enabled: true });
    const dramaB = scene.addDrama({ title: '剧B', totalEpisodes: 1, enabled: false });
    await scene.tick();

    let tasks = getDb().prepare('SELECT * FROM download_tasks').all() as any[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].drama_id, dramaA.dramaId);

    // Enable B: both dramas now download their own episode, no mixing.
    setSubscriptionEnabled(dramaB.subscriptionId, true, new Date(Date.now() - 1000).toISOString());
    await scene.tick();
    await scene.tick();
    tasks = getDb().prepare('SELECT * FROM download_tasks ORDER BY drama_id').all() as any[];
    assert.equal(tasks.length, 2);
    assert.deepEqual(
      tasks.map((task) => task.drama_id).sort((a: number, b: number) => a - b),
      [dramaA.dramaId, dramaB.dramaId].sort((a, b) => a - b),
    );
    const mediaRows = getDb().prepare('SELECT drama_id FROM media_files ORDER BY drama_id').all() as any[];
    assert.deepEqual(
      mediaRows.map((row) => row.drama_id).sort((a: number, b: number) => a - b),
      [dramaA.dramaId, dramaB.dramaId].sort((a, b) => a - b),
    );

    const excludedForA = count(
      "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'excluded'",
      dramaA.subscriptionId,
    );
    assert.ok(excludedForA >= 1, 'message for the other drama must be excluded for A');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- task-12: fromLatest scans */

interface SchedulerEventRow {
  message: string;
  data_json: string;
}

function lastSchedulerEvent(): SchedulerEventRow {
  const row = getDb()
    .prepare("SELECT message, data_json FROM events WHERE category = 'scheduler' ORDER BY id DESC LIMIT 1")
    .get() as SchedulerEventRow | undefined;
  assert.ok(row, 'scheduler event must exist');
  return row;
}

test('VS05/task12: fromLatest 从最新页扫描 movie 并建 1 个任务，不覆盖历史 cursor', async () => {
  const movie = makeMp4({ episode: 1, paddingBytes: 2048 });
  const scene = await createScheduleScene([
    {
      messageKey: '920001',
      attachmentKey: 'att-m1',
      fileName: '空枪.国语音轨.4K.mp4',
      text: '空枪 国语音轨 4K',
      content: movie,
    },
    {
      messageKey: '920002',
      attachmentKey: 'att-m2',
      fileName: '空枪.粤语音轨.4K.mp4',
      text: '空枪 粤语音轨 4K',
      content: movie,
    },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({
      title: '空枪',
      include: ['空枪'],
      enabled: true,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(dramaId);
    // 生产复现：source cursor 已推进到更老历史（mock 用偏移量表示，2 跳过最新两条）。
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify('2'), scene.sourceId);

    const scan = await scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true });
    assert.equal(scan.mediaType, 'movie');
    assert.equal(scan.tasksCreated, 1, 'fromLatest 必须看到最新电影文件并建 1 个 movie 任务');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched'",
        subscriptionId,
      ),
      2,
    );

    const cursorRow = getDb()
      .prepare('SELECT cursor_json FROM sources WHERE id = ?')
      .get(scene.sourceId) as { cursor_json: string };
    assert.equal(cursorRow.cursor_json, JSON.stringify('2'), 'fromLatest 不得覆盖历史 cursor');

    const event = lastSchedulerEvent();
    assert.match(event.message, /电影候选 2 个/);
    assert.match(event.message, /任务 1 个/);
    assert.match(event.message, /fromLatest/);
    assert.match(event.data_json, /"matchedCandidates":2/);
    assert.match(event.data_json, /"fromLatest":true/);
  } finally {
    await scene.close();
  }
});

test('VS05/task12: fromLatest TV 扫描最新集；默认扫描先扫最新页并独立推进订阅回补位', async () => {
  const ep3 = makeMp4({ episode: 3, paddingBytes: 2048 });
  const ep4 = makeMp4({ episode: 4, paddingBytes: 2048 });
  const messages: MessageSpec[] = [
    { messageKey: '930004', attachmentKey: 'a4', fileName: 'ep04.mp4', text: '测试剧 第4集 1080p', content: ep4 },
    { messageKey: '930003', attachmentKey: 'a3', fileName: 'ep03.mp4', text: '测试剧 第3集 1080p', content: ep3 },
  ];

  const latestScene = await createScheduleScene(messages);
  try {
    const { subscriptionId } = latestScene.addDrama({
      title: '测试剧',
      include: ['测试剧'],
      enabled: true,
    });
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify('1'), latestScene.sourceId);
    const scan = await scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true });
    assert.equal(scan.mediaType, 'tv');
    assert.equal(scan.tasksCreated, 2, 'fromLatest 应看到最新两集');
    const cursorRow = getDb()
      .prepare('SELECT cursor_json FROM sources WHERE id = ?')
      .get(latestScene.sourceId) as { cursor_json: string };
    assert.equal(cursorRow.cursor_json, JSON.stringify('1'), 'fromLatest 不得覆盖历史 cursor');
    // 包一：fromLatest 只扫最新页，不得推进该订阅的回补位。新契约：回补位不再
    // 继承 legacy source cursor，初始保持 NULL。
    const subscriptionCursor = getDb()
      .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
      .get(subscriptionId) as {
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
    };
    assert.equal(subscriptionCursor.backfill_cursor, null, '不再是 legacy cursor');
    assert.equal(subscriptionCursor.backfill_pages, 0);
    assert.equal(subscriptionCursor.backfill_done, 0);
    assert.match(lastSchedulerEvent().message, /匹配候选 2 个/);
  } finally {
    await latestScene.close();
  }

  // 默认（fromLatest=false）语义：先扫最新页（新集不漏），再按该订阅自己的
  // 回补位向更早历史推进一页；共享的 sources.cursor_json 不再由调度器推进。
  const defaultScene = await createScheduleScene(messages);
  try {
    const { subscriptionId } = defaultScene.addDrama({
      title: '测试剧',
      include: ['测试剧'],
      enabled: true,
    });
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify('1'), defaultScene.sourceId);
    const scan = await scanSubscriptionNow(subscriptionId, { queueMissing: true });
    assert.equal(scan.tasksCreated, 2, '默认扫描先扫最新页，应看到第4集与第3集');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND message_key = '930003'",
        subscriptionId,
      ),
      1,
      '默认扫描的回补页仍命中 cursor 之后的老消息',
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND message_key = '930004'",
        subscriptionId,
      ),
      1,
      '默认扫描的最新页必须命中最新一集',
    );
    const cursorRow = getDb()
      .prepare('SELECT cursor_json FROM sources WHERE id = ?')
      .get(defaultScene.sourceId) as { cursor_json: string };
    assert.equal(
      cursorRow.cursor_json,
      JSON.stringify('1'),
      '包一后调度器不再推进 sources.cursor_json（兼容读取保留）',
    );
    const subscriptionCursor = getDb()
      .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
      .get(subscriptionId) as {
      latest_cursor: string | null;
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
      latest_scanned_at: string | null;
      backfill_scanned_at: string | null;
    };
    assert.ok(subscriptionCursor.latest_scanned_at, '最新位必须被记录');
    assert.equal(subscriptionCursor.latest_cursor, null, '最新页已到结尾');
    // 新契约：首次回补从最新页末尾（此处为 null）起步，忽略 legacy cursor；
    // 最新页已含全部消息，因此回补直接标记完成、不重复扫描。
    assert.equal(subscriptionCursor.backfill_cursor, null, '回补位从最新页末尾起步');
    assert.equal(subscriptionCursor.backfill_pages, 0);
    assert.equal(subscriptionCursor.backfill_done, 1, '最新页已到历史结尾');
    assert.ok(subscriptionCursor.backfill_scanned_at, '回补位必须被记录');
  } finally {
    await defaultScene.close();
  }
});

test('VS05/task12: 电影扫描事件使用实际候选/任务数（0 任务不再写「已匹配」）', async () => {
  const scene = await createScheduleScene([
    {
      messageKey: '940001',
      attachmentKey: 'att-other',
      fileName: '其他剧.1080p.mp4',
      text: '其他剧 1080p',
      content: video(1),
    },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({
      title: '空枪',
      include: ['空枪'],
      enabled: true,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(dramaId);

    const scan = await scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true });
    assert.equal(scan.tasksCreated, 0);
    const event = lastSchedulerEvent();
    assert.match(event.message, /电影候选 0 个/);
    assert.match(event.message, /任务 0 个/);
    assert.doesNotMatch(event.message, /电影资源已匹配/);
  } finally {
    await scene.close();
  }
});

test('VS05: 订阅排除词命中的候选不生成任务', async () => {
  const scene = await createScheduleScene([
    {
      messageKey: '101',
      attachmentKey: 'att-1',
      fileName: 'ep01.mp4',
      text: '测试剧 第1集 预告 1080p',
      content: video(1),
    },
    { messageKey: '102', attachmentKey: 'att-2', fileName: 'ep02.mp4', text: '测试剧 第2集 1080p', content: video(2) },
  ]);
  try {
    const { subscriptionId } = scene.addDrama({
      title: '测试剧',
      totalEpisodes: 2,
      enabled: true,
      exclude: ['预告'],
    });
    await scene.tick();
    const excluded = getDb()
      .prepare("SELECT COUNT(*) AS n FROM candidates WHERE verdict = 'excluded' AND subscription_id = ?")
      .get(subscriptionId) as { n: number };
    assert.equal(Number(excluded.n), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
    const missing = JSON.parse(
      (getDb().prepare('SELECT missing_json FROM subscriptions WHERE id = ?').get(subscriptionId) as any)
        .missing_json,
    ) as Array<{ season: number; episode: number }>;
    // Coverage view lists the whole [startEpisode..totalEpisodes] range; the
    // excluded episode has no matched candidate, so no task is created for it.
    assert.deepEqual(missing, [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ]);
  } finally {
    await scene.close();
  }
});

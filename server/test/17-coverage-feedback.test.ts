/**
 * Actionable-feedback tests for the two buttons the user reported as "没效果":
 * - `POST /api/dramas/:id/coverage/recompute` → `{ coverage, hint }` (hint codes)
 * - `POST /api/dramas/:id/scan` → `{ scan, subscription, hint? }`
 *
 * Rationale (diagnosis of data/app.db): 尚公主 has `total_episodes = NULL` and no
 * episodes/media/candidates, so coverage is empty by contract while the UI still
 * said "已重算"; and the Telegram adapter currently returns 0 messages for every
 * scan, so "立即扫描补集" could never create tasks.
 *
 * Run: node --test server/test/17-coverage-feedback.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestApp,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TelemetryFixtureSpec,
  type TestApp,
} from '../src/testing/harness.ts';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { updateSettings } from '../src/services/settings.ts';
import type { DramaDTO } from '../src/services/catalog.ts';
import type { CoverageDTO } from '../src/services/coverage.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

interface HintLike {
  code: string;
  message: string;
  suggestion?: string;
}

interface RecomputeBody {
  coverage: CoverageDTO;
  hint: HintLike;
}

interface ScanBody {
  scan: {
    scanned: number;
    ingested: number;
    matchedCandidates: number;
    tasksCreated: number;
    taskIds: number[];
  };
  subscription: { id: number; enabled: boolean };
  hint?: HintLike;
}

async function createAuthedApp(
  options: Parameters<typeof createTestApp>[0] = {},
): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, ...options });
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate as "too small" and no task could ever be created.
  updateSettings({ minDownloadSizeMb: 0 });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

function insertSource(channelKey: string, title = '测试频道'): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    channelKey,
    title,
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

async function createDrama(t: TestApp, payload: Record<string, unknown>): Promise<DramaDTO> {
  const response = await t.client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO }).drama;
}

async function saveSubscription(
  t: TestApp,
  dramaId: number,
  sourceId: number,
  rules: Record<string, unknown> = {},
): Promise<void> {
  const response = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
    sourceId,
    include: [],
    exclude: [],
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
    ...rules,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

function dbCount(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ total: number }>(sql, ...params);
  return row ? Number(row.total) : 0;
}

function singleMessageFixtures(
  channelKey: string,
  messages: MockMessageSpec[],
): TelemetryFixtureSpec {
  return {
    channels: [{ channelKey, title: `${channelKey} 频道` }],
    messages: { [channelKey]: messages },
  };
}

function attachedMessage(messageKey: string, text: string): MockMessageSpec {
  return {
    messageKey,
    text,
    attachments: [{ attachmentKey: `${messageKey}-att`, fileName: `${messageKey}.mp4` }],
  };
}

/* ------------------------------------------------------------------ */
/* recompute hints                                                    */
/* ------------------------------------------------------------------ */

test('重算缺集 hint：未填总集数且无集数记录 → no_episode_records', async () => {
  const t = await createAuthedApp();
  try {
    const sourceId = insertSource('feedback-empty-a');
    const drama = await createDrama(t, { title: '尚公主' });
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 8 });

    const response = await t.client.post(`/api/dramas/${drama.id}/coverage/recompute`, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as RecomputeBody;
    assert.equal(body.hint.code, 'no_episode_records');
    assert.ok(body.hint.message.includes('总集数'), body.hint.message);
    assert.ok((body.hint.suggestion ?? '').includes('总集数'), body.hint.suggestion);
    assert.equal(body.coverage.totalKnown, false);
    assert.equal(body.coverage.total, 0);
    assert.equal(body.coverage.missingTotal, 0);
    assert.deepEqual(body.coverage.missing, []);

    // 事件文案不再出现数组插值产生的 “缺  集” 双空格。
    const event = get<{ message: string }>(
      "SELECT message FROM events WHERE category = 'catalog' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(event);
    assert.ok(!event.message.includes('缺  集'), event.message);
    assert.ok(event.message.includes('缺 0 集'), event.message);
  } finally {
    await t.close();
  }
});

test('重算缺集 hint：未填总集数但有集数记录 → total_episodes_unknown', async () => {
  const t = await createAuthedApp();
  try {
    const sourceId = insertSource('feedback-empty-b');
    const drama = await createDrama(t, { title: '有集无总集数' });
    await saveSubscription(t, drama.id, sourceId);
    run('INSERT INTO seasons (drama_id, number) VALUES (?, 1)', drama.id);
    run(
      'INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, 1)',
      drama.id,
    );

    const response = await t.client.post(`/api/dramas/${drama.id}/coverage/recompute`, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as RecomputeBody;
    assert.equal(body.hint.code, 'total_episodes_unknown');
    assert.ok(body.hint.message.includes('总集数'), body.hint.message);
    assert.ok(body.hint.message.includes('不会推断'), body.hint.message);
    assert.ok((body.hint.suggestion ?? '').length > 0);
    assert.equal(body.coverage.totalKnown, false);
    assert.deepEqual(body.coverage.missing, []);

    // 仍不编造未知范围缺集：subscription_missing 无行。
    const stored = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM subscription_missing m
         JOIN subscriptions s ON s.id = m.subscription_id
        WHERE s.drama_id = ?`,
      drama.id,
    );
    assert.equal(Number(stored?.n ?? -1), 0);
  } finally {
    await t.close();
  }
});

test('重算缺集 hint：总集数已知 → ok 且正常返回缺集', async () => {
  const t = await createAuthedApp();
  try {
    const sourceId = insertSource('feedback-known');
    const drama = await createDrama(t, { title: '已知总集数', totalEpisodes: 12 });
    // v2 边界：人工已播 12 集，保留原“总集数已知正常算缺集”意图
    // （无候选/媒体时 observedMax=0，否则会被判为全部未播出）。
    const aired = await t.client.patch(`/api/dramas/${drama.id}`, { airedEpisodes: 12 });
    assert.equal(aired.status, 200, JSON.stringify(aired.body));
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 3 });

    const response = await t.client.post(`/api/dramas/${drama.id}/coverage/recompute`, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as RecomputeBody;
    assert.equal(body.hint.code, 'ok');
    assert.ok(body.hint.message.includes('缺 10 集'), body.hint.message);
    assert.equal(body.hint.suggestion, undefined);
    assert.equal(body.coverage.totalKnown, true);
    assert.equal(body.coverage.total, 12);
    assert.equal(body.coverage.have, 0);
    assert.equal(body.coverage.missingTotal, 10);
    assert.deepEqual(body.coverage.missing[0], { season: 1, episode: 3 });

    const stored = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM subscription_missing m
         JOIN subscriptions s ON s.id = m.subscription_id
        WHERE s.drama_id = ?`,
      drama.id,
    );
    assert.ok(stored);
    assert.equal(Number(stored.n), 10);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* scan hints                                                         */
/* ------------------------------------------------------------------ */

test('立即扫描 hint：频道 0 条消息 → no_messages_scanned 并指向来源诊断', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: 'empty-channel', title: '空频道' }],
      messages: {},
    });
    const sourceId = insertSource('empty-channel');
    const drama = await createDrama(t, { title: '尚公主', totalEpisodes: 24 });
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 1 });

    const response = await t.client.post(`/api/dramas/${drama.id}/scan`, {
      queueMissing: true,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as ScanBody;
    assert.equal(body.scan.scanned, 0);
    assert.equal(body.scan.ingested, 0);
    assert.equal(body.scan.tasksCreated, 0);
    assert.ok(body.hint, '0 条消息时必须返回 hint');
    assert.equal(body.hint.code, 'no_messages_scanned');
    assert.ok(body.hint.message.includes('未读到任何消息'), body.hint.message);
    assert.ok(body.hint.message.includes('适配器'), body.hint.message);
    assert.ok((body.hint.suggestion ?? '').includes('诊断'), body.hint.suggestion);
  } finally {
    await t.close();
  }
});

test('立即扫描 hint：有候选但没有可补缺集 → no_missing_to_queue', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(
      t.dataDir,
      singleMessageFixtures('queue-channel', [
        attachedMessage('m-q1', '庆余年 第01集 1080p'),
      ]),
    );
    const sourceId = insertSource('queue-channel');
    const drama = await createDrama(t, { title: '庆余年', totalEpisodes: 12 });
    // 起始集 5 → 第 1 集被判 excluded（不进 matched），有候选但无可下载缺集。
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 5 });

    const response = await t.client.post(`/api/dramas/${drama.id}/scan`, {
      queueMissing: true,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as ScanBody;
    assert.equal(body.scan.scanned, 1);
    assert.equal(body.scan.ingested, 1, '排除的候选也会入库用于追溯');
    assert.equal(body.scan.tasksCreated, 0);
    assert.ok(body.hint);
    assert.equal(body.hint.code, 'no_missing_to_queue');
    assert.ok(body.hint.message.includes('已发现 1 条候选'), body.hint.message);
    assert.ok(body.hint.message.includes('缺集'), body.hint.message);
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM download_tasks WHERE drama_id = ?', drama.id),
      0,
    );
  } finally {
    await t.close();
  }
});

test('立即扫描 hint：读到消息但没有候选命中 → no_candidates_matched', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: 'plain-channel', title: '纯文字频道' }],
      messages: {
        'plain-channel': [{ messageKey: 'm-plain', text: '庆余年 本周停更通知', attachments: [] }],
      },
    });
    const sourceId = insertSource('plain-channel');
    const drama = await createDrama(t, { title: '庆余年', totalEpisodes: 12 });
    await saveSubscription(t, drama.id, sourceId);

    const response = await t.client.post(`/api/dramas/${drama.id}/scan`, {
      queueMissing: true,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as ScanBody;
    assert.equal(body.scan.scanned, 1);
    assert.equal(body.scan.ingested, 0);
    assert.equal(body.scan.matchedCandidates, 0, '首次扫描零命中时没有已存候选');
    assert.ok(body.hint);
    assert.equal(body.hint.code, 'no_candidates_matched');
    assert.ok(body.hint.message.includes('1 条消息'), body.hint.message);
  } finally {
    await t.close();
  }
});

test('立即扫描 hint：正常创建任务时不返回 hint', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(
      t.dataDir,
      singleMessageFixtures('happy-channel', [
        attachedMessage('m-h1', '庆余年 第01集 1080p'),
      ]),
    );
    const sourceId = insertSource('happy-channel');
    const drama = await createDrama(t, { title: '庆余年', totalEpisodes: 12 });
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 1 });

    const response = await t.client.post(`/api/dramas/${drama.id}/scan`, {
      queueMissing: true,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as ScanBody;
    assert.equal(body.scan.scanned, 1);
    assert.equal(body.scan.ingested, 1);
    assert.equal(body.scan.tasksCreated, 1);
    assert.equal(body.hint, undefined, '有任务创建时不应带 hint');
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM download_tasks WHERE drama_id = ?', drama.id),
      1,
    );
  } finally {
    await t.close();
  }
});

test('立即扫描 hint：重复扫描已有匹配候选 → no_missing_to_queue（不是 no_candidates_matched）', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(
      t.dataDir,
      singleMessageFixtures('repeat-channel', [
        attachedMessage('m-r1', '庆余年 第01集 1080p'),
        attachedMessage('m-r2', '庆余年 第02集 1080p'),
      ]),
    );
    const sourceId = insertSource('repeat-channel');
    const drama = await createDrama(t, { title: '庆余年', totalEpisodes: 4 });
    await saveSubscription(t, drama.id, sourceId, { startEpisode: 1 });

    const first = await t.client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstBody = first.body as ScanBody;
    assert.equal(firstBody.scan.ingested, 2);
    assert.equal(firstBody.scan.tasksCreated, 2);
    assert.equal(firstBody.hint, undefined);

    // Repeat scan: the stored candidates are unchanged, so `ingested` is 0 —
    // but they are still matched candidates, not "no match".
    const repeat = await t.client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    const body = repeat.body as ScanBody;
    assert.equal(body.scan.ingested, 0, '重复扫描没有新增/变化行');
    assert.equal(body.scan.matchedCandidates, 2, '新增只读字段：订阅已有匹配候选总数');
    assert.equal(body.scan.tasksCreated, 0);
    assert.ok(body.hint, '无任务可建时应给出 hint');
    assert.equal(body.hint.code, 'no_missing_to_queue');
    assert.ok(!body.hint.message.includes('没有匹配到新候选'), body.hint.message);
    assert.ok(body.hint.message.includes('已发现 2 条候选'), body.hint.message);
    assert.ok(body.hint.message.includes('尚未播出'), body.hint.message);
  } finally {
    await t.close();
  }
});

test('立即扫描 hint：电影重复扫描已有候选 → no_missing_to_queue（不是 no_candidates_matched）', async () => {
  const t = await createAuthedApp({ telegramReady: true });
  try {
    await seedTelegramFixtures(
      t.dataDir,
      singleMessageFixtures('repeat-movie-channel', [
        attachedMessage('m-mv1', '尚公主 2160p'),
      ]),
    );
    const sourceId = insertSource('repeat-movie-channel');
    const drama = await createDrama(t, {
      title: '尚公主',
      year: 2026,
      totalEpisodes: 1,
      mediaType: 'movie',
    });
    await saveSubscription(t, drama.id, sourceId);

    const first = await t.client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const firstBody = first.body as ScanBody;
    assert.equal(firstBody.scan.tasksCreated, 1);
    assert.equal(firstBody.hint, undefined);

    const repeat = await t.client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    const body = repeat.body as ScanBody;
    assert.equal(body.scan.ingested, 0);
    assert.equal(body.scan.matchedCandidates, 1);
    assert.equal(body.scan.tasksCreated, 0);
    assert.ok(body.hint);
    assert.equal(body.hint.code, 'no_missing_to_queue');
    assert.ok(!body.hint.message.includes('没有匹配到电影资源'), body.hint.message);
    assert.ok(body.hint.message.includes('已发现 1 条电影候选'), body.hint.message);
  } finally {
    await t.close();
  }
});

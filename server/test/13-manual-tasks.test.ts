import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';

function channelFixture() {
  return {
    channels: [
      { channelKey: 'test_channel', title: '测试频道', username: 'test_channel' },
    ],
    messages: {
      test_channel: [
        {
          messageKey: '101',
          text: '测试剧 第01集 1080p',
          attachments: [{ attachmentKey: 'att-101', fileName: 'ep01.mp4' }],
        },
        {
          messageKey: '102',
          text: '测试剧 第02集 1080p',
          attachments: [{ attachmentKey: 'att-102', fileName: 'ep02.mp4' }],
        },
      ],
    },
  };
}

async function setupDrama(t: TestApp) {
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate as "too small" before any task can be created.
  updateSettings({ minDownloadSizeMb: 0 });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200);
  const source = await t.client.post('/api/sources', { channel: '@test_channel' });
  assert.equal(source.status, 201);
  const sourceId = (source.body as { source: { id: number } }).source.id;
  const drama = await t.client.post('/api/dramas', { title: '测试剧', totalEpisodes: 2 });
  assert.equal(drama.status, 201);
  const dramaId = (drama.body as { drama: { id: number } }).drama.id;
  const rules = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
    sourceId,
    include: ['测试剧'],
    qualityPref: '1080p',
    startEpisode: 1,
    enabled: false,
  });
  assert.equal(rules.status, 200);
  return { sourceId, dramaId };
}

test('手动扫描：不等待调度即可生成候选并可补建任务', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    await seedTelegramFixtures(t.dataDir, channelFixture());
    const { dramaId } = await setupDrama(t);

    // queueMissing=true (default): scan + tasks for episodes with candidates.
    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as {
      scan: { scanned: number; tasksCreated: number; taskIds: number[] };
      subscription: { enabled: boolean };
    };
    assert.equal(body.scan.scanned, 2);
    assert.ok(body.scan.tasksCreated >= 2, `expected manual tasks, got ${body.scan.tasksCreated}`);
    assert.equal(body.subscription.enabled, false, '手动扫描不应自动启用订阅');
    const tasks = all<{ id: number; automated: number; state: string }>(
      'SELECT id, automated, state FROM download_tasks ORDER BY id ASC',
    );
    assert.ok(tasks.length >= 2);
    assert.equal(tasks[0]?.state, 'queued');

    // Manual tasks are marked automated=0 so the UI can distinguish them.
    assert.ok(tasks.every((task) => task.automated === 0));

    // queueMissing=false: scan only, no new tasks.
    const before = tasks.length;
    const scanOnly = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: false });
    assert.equal(scanOnly.status, 200);
    assert.equal((scanOnly.body as { scan: { tasksCreated: number } }).scan.tasksCreated, 0);
    const after = all<{ id: number }>('SELECT id FROM download_tasks');
    assert.equal(after.length, before);
  } finally {
    await t.close();
  }
});

test('手动创建单集任务：幂等、自动刷新来源、拒绝已入库与无候选', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    await seedTelegramFixtures(t.dataDir, channelFixture());
    const { dramaId, sourceId } = await setupDrama(t);

    // No candidates yet: the endpoint scans automatically and then creates it.
    const first = await t.client.post(`/api/dramas/${dramaId}/episodes/1/1/download`);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const firstBody = first.body as { task: { id: number; automated: number }; duplicate: boolean; candidate: { id: number } };
    assert.equal(firstBody.duplicate, false);
    assert.equal(Boolean(firstBody.task.automated), false);
    assert.ok(firstBody.candidate.id > 0);

    // Repeating the request is idempotent (same target/episode).
    const repeat = await t.client.post(`/api/dramas/${dramaId}/episodes/1/1/download`);
    assert.equal(repeat.status, 200);
    assert.equal((repeat.body as { duplicate: boolean }).duplicate, true);
    assert.equal((repeat.body as { task: { id: number } }).task.id, firstBody.task.id);
    const count = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM download_tasks WHERE idempotency_key = ?',
      `subscription:${(get<{ id: number }>('SELECT id FROM subscriptions WHERE drama_id = ?', dramaId)!).id}:episode:1x1`,
    );
    assert.equal(Number(count?.n), 1);

    // A candidate can be chosen explicitly.
    const candidate = get<{ id: number }>(
      'SELECT id FROM candidates WHERE episode_number = 2 LIMIT 1',
    );
    assert.ok(candidate);
    const explicit = await t.client.post(`/api/dramas/${dramaId}/episodes/1/2/download`, {
      candidateId: candidate.id,
    });
    assert.equal(explicit.status, 201, JSON.stringify(explicit.body));

    // Unknown episode (no candidate, refresh finds nothing) → 409 with reason.
    const missing = await t.client.post(`/api/dramas/${dramaId}/episodes/1/9/download`);
    assert.equal(missing.status, 409);
    assert.match(String((missing.body as { error: { message: string } }).error.message), /未找到第 9 集/);

    // Archived episode cannot be downloaded again.
    const episodeRow = run(
      `INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, 3)`,
      dramaId,
    );
    run(
      `INSERT INTO media_files (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, '1080p', '测试剧/测试剧 - S01E03 - 1080p.mp4', 10, 'abc', 'verified', ?, ?)`,
      dramaId,
      Number(episodeRow.lastInsertRowid),
      nowIso(),
      nowIso(),
    );
    const archived = await t.client.post(`/api/dramas/${dramaId}/episodes/1/3/download`);
    assert.equal(archived.status, 409);
    assert.match(String((archived.body as { error: { message: string } }).error.message), /已入库/);

    // Manual scan on a drama without subscription rules is rejected.
    const bare = await t.client.post('/api/dramas', { title: '没有规则的剧' });
    const bareId = (bare.body as { drama: { id: number } }).drama.id;
    const noRules = await t.client.post(`/api/dramas/${bareId}/scan`);
    assert.equal(noRules.status, 409);
    assert.match(String((noRules.body as { error: { message: string } }).error.message), /订阅规则/);
    void sourceId;
  } finally {
    await t.close();
  }
});

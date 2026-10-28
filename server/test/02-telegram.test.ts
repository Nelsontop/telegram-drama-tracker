import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { resetSettingsCache } from '../src/services/settings.ts';
import {
  createTestApp,
  seedTelegramFixtures,
  TestClient,
  type TelemetryFixtureSpec,
  type TestApp,
} from '../src/testing/harness.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';
const MOCK_PASSCODE = 'mock-passcode';

const FIXTURES: TelemetryFixtureSpec = {
  channels: [
    { channelKey: 'mock_drama', title: '测试剧频道', username: 'mock_drama' },
    {
      channelKey: 'private_one',
      title: '私有频道',
      username: 'private_one',
      accessible: false,
      reason: '当前账号无权访问',
    },
  ],
  messages: {
    mock_drama: [
      {
        messageKey: '101',
        text: '测试剧 第1集 1080p',
        attachments: [{ attachmentKey: 'a1', fileName: 'ep01.mp4' }],
      },
      {
        messageKey: '102',
        text: '测试剧 第2集 1080p',
        attachments: [{ attachmentKey: 'a2', fileName: 'ep02.mp4' }],
      },
      { messageKey: '103', text: '测试剧 第3集 无附件' },
    ],
  },
};

interface TelegramStatusDto {
  state: string;
  mode: string;
  accountLabel: string | null;
  accountId: string | null;
  lastError: string | null;
  lastStateAt: string;
  buildFingerprint: string | null;
  capabilities: {
    qrLogin: boolean;
    scan: boolean;
    download: boolean;
    linkProbe: boolean;
  };
}

interface StatusBody {
  status: TelegramStatusDto;
  profile: { dirLabel: string; persisted: boolean };
  sources: { count: number; healthy: number };
}

interface SourceDto {
  id: number;
  channelKey: string;
  title: string;
  username: string | null;
  health: string;
  lastScanAt: string | null;
  lastError: string | null;
  cursor: string | null;
  createdAt: string;
}

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

function dbCount(sql: string): number {
  const row = getDb().prepare(sql).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

async function login(t: TestApp): Promise<void> {
  const result = await t.client.login(ADMIN, PASSWORD);
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

/** App with fixtures + completed QR authorization. */
async function readyApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true });
  await seedTelegramFixtures(t.dataDir, FIXTURES);
  await login(t);
  const connect = await t.client.post('/api/telegram/connect');
  assert.equal(connect.status, 200, JSON.stringify(connect.body));
  assert.equal((connect.body as { status: TelegramStatusDto }).status.state, 'qr_pending');
  const scanned = await t.client.post('/api/_test/mock/qr-scanned');
  assert.equal(scanned.status, 200);
  const status = await t.client.get('/api/telegram/status');
  assert.equal(status.status, 200);
  assert.equal((status.body as StatusBody).status.state, 'ready');
  return t;
}

async function addSource(t: TestApp, channel = '@mock_drama'): Promise<SourceDto> {
  const added = await t.client.post('/api/sources', { channel });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return (added.body as { source: SourceDto }).source;
}

test('未授权：状态 disconnected、二维码 404、加来源/扫描 409 not_connected', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    const status = await t.client.get('/api/telegram/status');
    assert.equal(status.status, 200);
    const body = status.body as StatusBody;
    assert.equal(body.status.state, 'disconnected');
    assert.equal(body.status.mode, 'mock');
    assert.equal(body.profile.dirLabel, 'browser-profile');
    assert.equal(body.profile.persisted, true);
    assert.deepEqual(body.sources, { count: 0, healthy: 0 });

    const qr = await t.client.get('/api/telegram/qr');
    assert.equal(qr.status, 404);

    const add = await t.client.post('/api/sources', { channel: '@mock_drama' });
    assert.equal(add.status, 409);
    assert.equal((add.body as ErrorBody).error.code, 'not_connected');

    // 直接构造一个历史来源，确认扫描同样被 409 not_connected 拦截。
    const now = nowIso();
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, created_at, updated_at)
         VALUES ('legacy_channel', '历史频道', 'legacy_channel', 'unknown', ?, ?)`,
      )
      .run(now, now);
    const scan = await t.client.post('/api/sources/1/scan');
    assert.equal(scan.status, 409);
    assert.equal((scan.body as ErrorBody).error.code, 'not_connected');

    const sources = await t.client.get('/api/sources');
    assert.equal(sources.status, 200);
    const list = (sources.body as { sources: SourceDto[] }).sources;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.health, 'reauth_required');

    // 诊断接口在未授权时仍可读，不抛 500。
    const diagnostics = await t.client.post('/api/telegram/diagnostics');
    assert.equal(diagnostics.status, 200);
    const diag = diagnostics.body as {
      adapter: { ok: boolean; reason: string | null };
      channels: { accessible: unknown[]; inaccessible: unknown[] };
      probe: { ok: boolean; reason: string | null };
    };
    assert.equal(diag.adapter.ok, false);
    assert.deepEqual(diag.channels.accessible, []);
    assert.equal(diag.probe.ok, false);
  } finally {
    await t.close();
  }
});

test('扫码授权：connect → qr 轮询 → mock 扫码 → ready', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await seedTelegramFixtures(t.dataDir, FIXTURES);
    await login(t);

    const connect = await t.client.post('/api/telegram/connect');
    assert.equal(connect.status, 200);
    assert.equal((connect.body as { status: TelegramStatusDto }).status.state, 'qr_pending');

    const qr = await t.client.get('/api/telegram/qr');
    assert.equal(qr.status, 200);
    const qrBody = qr.body as { qr: { dataUrl: string; expiresAt: string } };
    assert.ok(qrBody.qr.dataUrl.startsWith('data:image/svg+xml;base64,'));
    assert.ok(Date.parse(qrBody.qr.expiresAt) > Date.now());
    // 二维码响应不得包含 profile 目录等绝对路径。
    assert.equal(JSON.stringify(qr.body).includes(t.dataDir), false);

    const scanned = await t.client.post('/api/_test/mock/qr-scanned');
    assert.equal(scanned.status, 200);
    assert.equal((scanned.body as { status: TelegramStatusDto }).status.state, 'ready');

    const status = await t.client.get('/api/telegram/status');
    assert.equal(status.status, 200);
    const body = status.body as StatusBody;
    assert.equal(body.status.state, 'ready');
    assert.equal(body.status.accountLabel, '@mock_channel_owner');
    assert.equal(body.status.capabilities.scan, true);
    assert.equal(JSON.stringify(status.body).includes(t.dataDir), false);

    // ready 之后没有待扫码二维码。
    const noQr = await t.client.get('/api/telegram/qr');
    assert.equal(noQr.status, 404);
  } finally {
    await t.close();
  }
});

test('来源：可访问 201、重复 200、不可访问 422、扫描写游标且不产生下载', async () => {
  const t = await readyApp();
  try {
    const source = await addSource(t);
    assert.equal(source.channelKey, 'mock_drama');
    assert.equal(source.title, '测试剧频道');
    assert.equal(source.username, 'mock_drama');

    const duplicate = await t.client.post('/api/sources', { channel: 'https://t.me/mock_drama' });
    assert.equal(duplicate.status, 200);
    const duplicateBody = duplicate.body as { source: SourceDto; duplicate: boolean };
    assert.equal(duplicateBody.duplicate, true);
    assert.equal(duplicateBody.source.id, source.id);

    const inaccessible = await t.client.post('/api/sources', { channel: '@private_one' });
    assert.equal(inaccessible.status, 422);
    assert.equal((inaccessible.body as ErrorBody).error.code, 'unprocessable');

    const missing = await t.client.post('/api/sources', { channel: '@does_not_exist' });
    assert.equal(missing.status, 422);

    const listBeforeScan = await t.client.get('/api/sources');
    assert.equal((listBeforeScan.body as { sources: SourceDto[] }).sources.length, 1);

    const scan = await t.client.post(`/api/sources/${source.id}/scan`);
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const scanBody = scan.body as {
      scanned: boolean;
      messages: number;
      cursor: string | null;
      health: string;
    };
    assert.equal(scanBody.scanned, true);
    assert.equal(scanBody.messages, 3);
    assert.equal(scanBody.cursor, null);
    assert.equal(scanBody.health, 'healthy');

    const list = await t.client.get('/api/sources');
    const listBody = (list.body as { sources: SourceDto[] }).sources;
    assert.equal(listBody.length, 1);
    assert.equal(listBody[0]?.health, 'healthy');
    assert.ok(listBody[0]?.lastScanAt);
    assert.equal(listBody[0]?.lastError, null);

    // 扫描只读消息，绝不产生下载任务。
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM download_tasks'), 0);

    const removed = await t.client.del(`/api/sources/${source.id}`);
    assert.equal(removed.status, 204);
    const after = await t.client.get('/api/sources');
    assert.deepEqual((after.body as { sources: SourceDto[] }).sources, []);

    const missingDelete = await t.client.del(`/api/sources/${source.id}`);
    assert.equal(missingDelete.status, 404);
  } finally {
    await t.close();
  }
});

test('删除来源：仍被订阅引用时 409', async () => {
  const t = await readyApp();
  try {
    const source = await addSource(t);
    const now = nowIso();
    getDb()
      .prepare(
        `INSERT INTO dramas (title, aliases_json, status, created_at, updated_at)
         VALUES ('测试剧', '[]', 'watching', ?, ?)`,
      )
      .run(now, now);
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, include_json, exclude_json, schedule_interval_seconds, timezone,
            enabled, rule_version, missing_json, created_at, updated_at)
         VALUES (1, ?, '[]', '[]', 3600, 'Asia/Shanghai', 0, 1, '[]', ?, ?)`,
      )
      .run(source.id, now, now);

    const removed = await t.client.del(`/api/sources/${source.id}`);
    assert.equal(removed.status, 409);
    assert.equal((removed.body as ErrorBody).error.code, 'conflict');
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM sources'), 1);
  } finally {
    await t.close();
  }
});

test('两步验证：password_pending → 错误密码 401（不泄露）→ 正确密码 ready', async () => {
  const previous = process.env.MOCK_TELEGRAM_REQUIRE_PASSWORD;
  process.env.MOCK_TELEGRAM_REQUIRE_PASSWORD = '1';
  let t: TestApp | null = null;
  try {
    t = await createTestApp({ initialized: true });
    await seedTelegramFixtures(t.dataDir, FIXTURES);
    await login(t);

    const connect = await t.client.post('/api/telegram/connect');
    assert.equal(connect.status, 200);
    const scanned = await t.client.post('/api/_test/mock/qr-scanned');
    assert.equal(scanned.status, 200);
    assert.equal((scanned.body as { status: TelegramStatusDto }).status.state, 'password_pending');

    const status = await t.client.get('/api/telegram/status');
    assert.equal((status.body as StatusBody).status.state, 'password_pending');

    const wrong = await t.client.post('/api/telegram/password', { password: 'not-the-passcode' });
    assert.equal(wrong.status, 401);
    assert.equal((wrong.body as ErrorBody).error.code, 'unauthorized');
    const wrongText = JSON.stringify(wrong.body);
    assert.equal(wrongText.includes(MOCK_PASSCODE), false);
    assert.equal(wrongText.includes('not-the-passcode'), false);

    const missingField = await t.client.post('/api/telegram/password', {});
    assert.equal(missingField.status, 400);

    const correct = await t.client.post('/api/telegram/password', { password: MOCK_PASSCODE });
    assert.equal(correct.status, 200, JSON.stringify(correct.body));
    assert.equal((correct.body as { status: TelegramStatusDto }).status.state, 'ready');

    const finalStatus = await t.client.get('/api/telegram/status');
    assert.equal((finalStatus.body as StatusBody).status.state, 'ready');
  } finally {
    if (t) await t.close();
    if (previous === undefined) delete process.env.MOCK_TELEGRAM_REQUIRE_PASSWORD;
    else process.env.MOCK_TELEGRAM_REQUIRE_PASSWORD = previous;
  }
});

test('撤销授权：状态 disconnected 且来源 health=reauth_required', async () => {
  const t = await readyApp();
  try {
    const source = await addSource(t);
    const scan = await t.client.post(`/api/sources/${source.id}/scan`);
    assert.equal(scan.status, 200);

    const revoked = await t.client.post('/api/_test/mock/revoke');
    assert.equal(revoked.status, 200);
    assert.equal((revoked.body as { status: TelegramStatusDto }).status.state, 'disconnected');

    const status = await t.client.get('/api/telegram/status');
    assert.equal((status.body as StatusBody).status.state, 'disconnected');

    const list = await t.client.get('/api/sources');
    const sources = (list.body as { sources: SourceDto[] }).sources;
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.health, 'reauth_required');

    const scanAfterRevoke = await t.client.post(`/api/sources/${source.id}/scan`);
    assert.equal(scanAfterRevoke.status, 409);
    assert.equal((scanAfterRevoke.body as ErrorBody).error.code, 'not_connected');
  } finally {
    await t.close();
  }
});

test('诊断：已授权时返回可访问/不可访问频道与 probe', async () => {
  const t = await readyApp();
  try {
    const diagnostics = await t.client.post('/api/telegram/diagnostics');
    assert.equal(diagnostics.status, 200);
    const diag = diagnostics.body as {
      adapter: { ok: boolean; reason: string | null };
      channels: {
        accessible: { channelKey: string; title: string }[];
        inaccessible: { channelKey: string; reason: string | null }[];
        error: string | null;
      };
      probe: { ok: boolean; reason: string | null };
    };
    assert.equal(diag.adapter.ok, true);
    assert.equal(diag.probe.ok, true);
    assert.deepEqual(
      diag.channels.accessible.map((channel) => channel.channelKey),
      ['mock_drama'],
    );
    assert.deepEqual(
      diag.channels.inaccessible.map((channel) => channel.channelKey),
      ['private_one'],
    );
    assert.equal(diag.channels.inaccessible[0]?.reason, '当前账号无权访问');
    assert.equal(diag.channels.error, null);
    assert.equal(JSON.stringify(diagnostics.body).includes(t.dataDir), false);
  } finally {
    await t.close();
  }
});

test('重建 app：同一 dataDir 下授权状态保持 ready', async () => {
  const t = await readyApp();
  let extraApp: FastifyInstance | null = null;
  let primaryOpen = true;
  try {
    const profileRow = getDb()
      .prepare('SELECT state FROM telegram_profile WHERE id = 1')
      .get() as { state: string } | undefined;
    assert.equal(profileRow?.state, 'ready');

    await t.app.close();
    primaryOpen = false;
    resetSettingsCache();

    const rebuilt = await buildApp({ config: t.config });
    extraApp = rebuilt.app;
    const client = new TestClient(rebuilt.app);
    await client.login(ADMIN, PASSWORD);
    const status = await client.get('/api/telegram/status');
    assert.equal(status.status, 200);
    const body = status.body as StatusBody;
    assert.equal(body.status.state, 'ready');
    assert.equal(body.status.accountLabel, '@mock_channel_owner');
    assert.equal(body.profile.dirLabel, 'browser-profile');
  } finally {
    if (primaryOpen) await t.app.close().catch(() => undefined);
    if (extraApp) await extraApp.close().catch(() => undefined);
    resetSettingsCache();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test('敏感信息：响应与事件中不出现 profile 绝对路径或两步验证密码', async () => {
  const t = await readyApp();
  try {
    const source = await addSource(t);
    await t.client.post(`/api/sources/${source.id}/scan`);

    const payloads: unknown[] = [];
    payloads.push((await t.client.get('/api/telegram/status')).body);
    payloads.push((await t.client.post('/api/telegram/diagnostics')).body);
    payloads.push((await t.client.get('/api/sources')).body);
    payloads.push((await t.client.get('/api/settings')).body);
    payloads.push((await t.client.get('/api/diagnostics')).body);
    payloads.push((await t.client.get('/api/telegram/qr')).body);

    const serialized = JSON.stringify(payloads);
    const profilePath = path.join(t.dataDir, 'browser-profile');
    assert.equal(serialized.includes(profilePath), false);
    assert.equal(serialized.includes('browser-profile'), true); // 仅允许目录标签
    assert.equal(serialized.includes('mock-passcode'), false);
    assert.equal(serialized.includes('password'), false);

    const eventRows = getDb().prepare('SELECT message, data_json FROM events').all() as {
      message: string;
      data_json: string | null;
    }[];
    for (const row of eventRows) {
      const text = `${row.message} ${row.data_json ?? ''}`;
      assert.equal(text.includes(profilePath), false, text);
      assert.equal(text.includes(t.dataDir), false, text);
      assert.equal(text.includes('mock-passcode'), false, text);
    }

    // 内部持久化的 profile 目录确实位于 dataDir 之下（供运维核对，不返回给 API）。
    const profileRow = getDb()
      .prepare('SELECT profile_dir FROM telegram_profile WHERE id = 1')
      .get() as { profile_dir: string } | undefined;
    assert.ok(profileRow?.profile_dir.startsWith(t.dataDir));
  } finally {
    await t.close();
  }
});

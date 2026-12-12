import assert from 'node:assert/strict';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { getDb, schemaVersion } from '../src/db/index.ts';
import { resetSettingsCache, type AppSettings, type StorageDiagnosis } from '../src/services/settings.ts';
import { createTestApp, TestClient } from '../src/testing/harness.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';

interface SetupBody {
  admin: { id: number; username: string };
  /** 与 `GET /api/settings` 同一个公开形状：停用项不出现。 */
  settings: Omit<AppSettings, 'workerConcurrency'>;
  storage: { downloads: StorageDiagnosis; media: StorageDiagnosis };
}

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

interface SetupDiagnosisDetails {
  diagnosis?: { downloads: StorageDiagnosis; media: StorageDiagnosis };
}

/** `/api/settings` 的公开形状：`workerConcurrency` 已停用，响应里不再有它。 */
type SettingsBody = Omit<AppSettings, 'workerConcurrency'> & {
  storage: { downloads: StorageDiagnosis; media: StorageDiagnosis };
};

function dbCount(sql: string): number {
  const row = getDb().prepare(sql).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

test('空库初始化：状态未初始化 → 创建管理员、settings 与媒体标识', async () => {
  const t = await createTestApp();
  try {
    const before = await t.client.get('/api/setup/status');
    assert.equal(before.status, 200);
    assert.deepEqual(before.body, { initialized: false });

    // 未初始化时受保护接口被拒绝。
    const anonymous = await t.client.get('/api/settings');
    assert.equal(anonymous.status, 401);
    assert.equal((anonymous.body as ErrorBody).error.code, 'unauthorized');

    // 参数校验：用户名 3–32、密码 ≥ 8。
    const shortUsername = await t.client.post('/api/setup', {
      username: 'ab',
      password: PASSWORD,
    });
    assert.equal(shortUsername.status, 400);
    const shortPassword = await t.client.post('/api/setup', {
      username: 'adminuser',
      password: 'short',
    });
    assert.equal(shortPassword.status, 400);

    const setup = await t.client.setupAdmin(ADMIN, PASSWORD);
    assert.equal(setup.status, 201, JSON.stringify(setup.body));
    const body = setup.body as SetupBody;
    assert.equal(body.admin.username, ADMIN);
    assert.equal(body.settings.timezone, 'Asia/Shanghai');
    // G5：`/api/setup` 与 `/api/settings` 必须是同一个公开形状，否则初始化阶段
    // 又会把停用的并发数交回网页。
    assert.equal(
      Object.hasOwn(body.settings, 'workerConcurrency'),
      false,
      '/api/setup 的 settings 不得包含停用项',
    );
    // 其余字段原样返回（没有行为回归）。
    assert.equal(typeof body.settings.schedulerIntervalSeconds, 'number');
    assert.equal(typeof body.settings.downloadsDir, 'string');
    assert.equal(body.storage.downloads.ok, true);
    assert.equal(body.storage.media.ok, true);
    assert.equal(typeof body.settings.mediaIdentityLabel, 'string');
    assert.ok((body.settings.mediaIdentityLabel as string).length > 0);

    assert.equal(dbCount('SELECT COUNT(*) AS n FROM admins'), 1);
    assert.equal(dbCount("SELECT COUNT(*) AS n FROM app_settings WHERE key = 'timezone'"), 1);

    // 媒体目录内只留下已声明的存储标识，没有探针文件残留。
    const entries = await readdir(t.mediaDir);
    assert.ok(entries.includes('.drama-storage-id'));
    assert.equal(entries.filter((name) => name.startsWith('.probe-')).length, 0);

    const after = await t.client.get('/api/setup/status');
    assert.deepEqual(after.body, { initialized: true, adminUsername: ADMIN });
  } finally {
    await t.close();
  }
});

test('重复初始化返回 409 且不覆盖既有管理员', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const again = await t.client.setupAdmin('admin2', 'another-password');
    assert.equal(again.status, 409);
    assert.equal((again.body as ErrorBody).error.code, 'conflict');

    assert.equal(dbCount('SELECT COUNT(*) AS n FROM admins'), 1);
    assert.equal(dbCount("SELECT COUNT(*) AS n FROM admins WHERE username = 'admin'"), 1);

    // 原管理员仍可登录，新用户名不存在。
    const original = await t.client.login(ADMIN, PASSWORD);
    assert.equal(original.status, 200);
    const intruder = await t.client.login('admin2', 'another-password');
    assert.equal(intruder.status, 401);
  } finally {
    await t.close();
  }
});

test('并发初始化：只有一个请求成功，另一个 409', async () => {
  const t = await createTestApp();
  try {
    const [first, second] = await Promise.all([
      t.client.post('/api/setup', { username: ADMIN, password: PASSWORD }),
      t.client.post('/api/setup', { username: 'admin2', password: PASSWORD }),
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM admins'), 1);
    assert.ok(dbCount('SELECT COUNT(*) AS n FROM app_settings') > 0);
    const status = await t.client.get('/api/setup/status');
    assert.equal((status.body as { initialized: boolean }).initialized, true);
    // 媒体目录只保留一个标识文件。
    const entries = await readdir(t.mediaDir);
    assert.deepEqual(entries, ['.drama-storage-id']);
  } finally {
    await t.close();
  }
});

test('登录、会话与注销；失败信息不泄露账号是否存在', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const wrong = await t.client.login(ADMIN, 'wrong-password');
    assert.equal(wrong.status, 401);
    const missing = await t.client.login('nobody-here', 'wrong-password');
    assert.equal(missing.status, 401);
    assert.equal(
      (wrong.body as ErrorBody).error.message,
      (missing.body as ErrorBody).error.message,
    );

    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);
    const loginBody = login.body as { admin: { id: number; username: string; createdAt: string } };
    assert.equal(loginBody.admin.username, ADMIN);
    assert.equal(loginBody.admin.id, 1);
    assert.ok(loginBody.admin.createdAt);

    const me = await t.client.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal((me.body as { admin: { username: string } }).admin.username, ADMIN);

    const logout = await t.client.post('/api/auth/logout');
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.body, { ok: true });

    const afterLogout = await t.client.get('/api/auth/me');
    assert.equal(afterLogout.status, 401);
  } finally {
    await t.close();
  }
});

test('登录失败 5 次/分钟后返回 429', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await t.client.login(ADMIN, 'bad-password');
      assert.equal(result.status, 401, `attempt ${attempt}`);
    }
    const blocked = await t.client.login(ADMIN, PASSWORD);
    assert.equal(blocked.status, 429);
    const body = blocked.body as ErrorBody & { error: { details?: { retryAfterSeconds?: number } } };
    assert.equal(body.error.code, 'rate_limited');
    assert.ok((body.error.details?.retryAfterSeconds ?? 0) > 0);
  } finally {
    await t.close();
  }
});

test('未登录时受保护接口统一 401', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const routes: [('GET' | 'PATCH'), string][] = [
      ['GET', '/api/settings'],
      ['GET', '/api/diagnostics'],
      ['GET', '/api/sources'],
      ['GET', '/api/telegram/status'],
      ['GET', '/api/auth/me'],
      // 优先级入口与其它任务写操作同门禁：未登录先 401，而不是 404/400。
      ['PATCH', '/api/tasks/1'],
    ];
    for (const [method, url] of routes) {
      const result = await t.client.request(method, url);
      assert.equal(result.status, 401, `${method} ${url}`);
    }
    const check = await t.client.post('/api/settings/storage/check', { kind: 'media' });
    assert.equal(check.status, 401);
  } finally {
    await t.close();
  }
});

test('设置更新持久化：重建 app 后仍一致，非法值被拒绝', async () => {
  const t = await createTestApp({ initialized: true });
  let extraApp: FastifyInstance | null = null;
  let primaryOpen = true;
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);

    const invalidInterval = await t.client.put('/api/settings', { schedulerIntervalSeconds: 5 });
    assert.equal(invalidInterval.status, 400);
    const invalidTimezone = await t.client.put('/api/settings', { timezone: 'Not/AZone' });
    assert.equal(invalidTimezone.status, 400);
    const invalidAttempts = await t.client.put('/api/settings', { maxTaskAttempts: 99 });
    assert.equal(invalidAttempts.status, 400);
    // G5：`workerConcurrency` 已停用 —— 旧范围里的值（2）和越界值（9）都拒绝，
    // 不再回 200 然后什么都不做。
    const retiredConcurrency = await t.client.put('/api/settings', { workerConcurrency: 2 });
    assert.equal(retiredConcurrency.status, 400, JSON.stringify(retiredConcurrency.body));
    assert.match(JSON.stringify(retiredConcurrency.body), /workerConcurrency/);
    const invalidConcurrency = await t.client.put('/api/settings', { workerConcurrency: 9 });
    assert.equal(invalidConcurrency.status, 400);

    const updated = await t.client.put('/api/settings', {
      timezone: 'UTC',
      schedulerIntervalSeconds: 120,
      maxTaskAttempts: 5,
      autoArchive: false,
      allowLanAccess: false,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const updatedBody = updated.body as SettingsBody;
    assert.equal(updatedBody.timezone, 'UTC');
    assert.equal(updatedBody.schedulerIntervalSeconds, 120);
    assert.equal(updatedBody.autoArchive, false);
    assert.equal(
      Object.hasOwn(updatedBody, 'workerConcurrency'),
      false,
      '停用项不再出现在 /api/settings 的响应里',
    );
    assert.equal(updatedBody.storage.media.ok, true);

    // 模拟容器重启：同一 dataDir 重建 app。
    await t.app.close();
    primaryOpen = false;
    resetSettingsCache();
    const rebuilt = await buildApp({ config: t.config });
    extraApp = rebuilt.app;
    const client = new TestClient(rebuilt.app);
    const relogin = await client.login(ADMIN, PASSWORD);
    assert.equal(relogin.status, 200);
    const persisted = await client.get('/api/settings');
    assert.equal(persisted.status, 200);
    const persistedBody = persisted.body as SettingsBody;
    assert.equal(persistedBody.timezone, 'UTC');
    assert.equal(persistedBody.schedulerIntervalSeconds, 120);
    assert.equal(persistedBody.maxTaskAttempts, 5);
    assert.equal(persistedBody.autoArchive, false);
    assert.equal(Object.hasOwn(persistedBody, 'workerConcurrency'), false);
    // 字段与库行保留（迁移不改）：仍有一行，值停在默认 1。
    const storedConcurrency = getDb()
      .prepare("SELECT value FROM app_settings WHERE key = 'workerConcurrency'")
      .get() as { value: string } | undefined;
    assert.equal(storedConcurrency?.value, '1');
    assert.equal(persistedBody.allowLanAccess, false);
    assert.equal(persistedBody.storage.downloads.ok, true);
    assert.equal(persistedBody.storage.media.ok, true);
  } finally {
    if (primaryOpen) await t.app.close().catch(() => undefined);
    if (extraApp) await extraApp.close().catch(() => undefined);
    resetSettingsCache();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test('媒体/下载目录不可用时初始化 422，且不写入任何设置', async () => {
  const t = await createTestApp();
  try {
    const blockingFile = path.join(t.dataDir, 'blocking-file');
    await writeFile(blockingFile, 'not a directory');

    const blockedMedia = await t.client.setupAdmin(ADMIN, PASSWORD, { mediaDir: blockingFile });
    assert.equal(blockedMedia.status, 422, JSON.stringify(blockedMedia.body));
    const mediaError = blockedMedia.body as {
      error: { code: string; details: SetupDiagnosisDetails };
    };
    assert.equal(mediaError.error.code, 'unprocessable');
    const mediaDiagnosis = mediaError.error.details?.diagnosis;
    assert.ok(mediaDiagnosis);
    assert.equal(mediaDiagnosis.media.ok, false);

    const blockedDownloads = await t.client.setupAdmin(ADMIN, PASSWORD, {
      downloadsDir: blockingFile,
    });
    assert.equal(blockedDownloads.status, 422);
    const downloadsError = blockedDownloads.body as {
      error: { details: SetupDiagnosisDetails };
    };
    assert.equal(downloadsError.error.details?.diagnosis?.downloads.ok, false);

    // 事务式：失败后没有管理员、没有设置行，初始化状态仍为未初始化。
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM admins'), 0);
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM app_settings'), 0);
    const status = await t.client.get('/api/setup/status');
    assert.deepEqual(status.body, { initialized: false });

    // 修正路径后可再次初始化。
    const ok = await t.client.setupAdmin(ADMIN, PASSWORD, {
      mediaDir: path.join(t.dataDir, 'media-ok'),
      downloadsDir: path.join(t.dataDir, 'downloads-ok'),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const okBody = ok.body as SetupBody;
    assert.equal(okBody.storage.media.ok, true);
    assert.equal(okBody.storage.downloads.ok, true);
    assert.equal(dbCount('SELECT COUNT(*) AS n FROM admins'), 1);
  } finally {
    await t.close();
  }
});

test('存储诊断、探针清理与 /api/diagnostics', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);

    const checkMedia = await t.client.post('/api/settings/storage/check', { kind: 'media' });
    assert.equal(checkMedia.status, 200);
    const media = checkMedia.body as StorageDiagnosis;
    assert.equal(media.kind, 'media');
    assert.equal(media.path, t.config.mediaDir);
    assert.equal(media.ok, true);
    assert.equal(media.writable, true);

    const checkDownloads = await t.client.post('/api/settings/storage/check', {
      kind: 'downloads',
    });
    assert.equal(checkDownloads.status, 200);
    assert.equal((checkDownloads.body as StorageDiagnosis).ok, true);

    const missingDir = path.join(t.dataDir, 'missing-media-dir');
    const checkMissing = await t.client.post('/api/settings/storage/check', {
      kind: 'media',
      path: missingDir,
    });
    assert.equal(checkMissing.status, 200);
    assert.equal((checkMissing.body as StorageDiagnosis).ok, false);
    // 媒体目录诊断绝不自动创建目录（VS01 场景 3）。
    await assert.rejects(readdir(missingDir));

    const badKind = await t.client.post('/api/settings/storage/check', { kind: 'bogus' });
    assert.equal(badKind.status, 400);

    const diagnostics = await t.client.get('/api/diagnostics');
    assert.equal(diagnostics.status, 200);
    const diag = diagnostics.body as {
      node: string;
      platform: string;
      arch: string;
      sqlite: string;
      versions: { node: string; sqlite: string | null };
      adapter: { mode: string; state: string };
      storage: { downloads: StorageDiagnosis; media: StorageDiagnosis };
      counts: { dramas: number; sources: number; tasks: number; mediaFiles: number };
    };
    assert.ok(diag.node.startsWith('v'));
    assert.equal(diag.platform, process.platform);
    assert.equal(diag.arch, process.arch);
    assert.match(diag.sqlite, /^\d+_.*\.sql$/);
    assert.equal(diag.sqlite, schemaVersion());
    assert.equal(diag.adapter.mode, 'mock');
    assert.equal(diag.storage.media.ok, true);
    assert.deepEqual(diag.counts, { dramas: 0, sources: 0, tasks: 0, mediaFiles: 0 });

    const entries = await readdir(t.mediaDir);
    assert.equal(entries.filter((name) => name.startsWith('.probe-')).length, 0);
  } finally {
    await t.close();
  }
});

test('PUT 设置：目录变更先诊断，不可写 422 且不保存', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);
    const initial = await t.client.get('/api/settings');
    const initialMedia = (initial.body as SettingsBody).mediaDir;

    const missingDir = path.join(t.dataDir, 'missing-media');
    const rejected = await t.client.put('/api/settings', { mediaDir: missingDir });
    assert.equal(rejected.status, 422);
    const error = rejected.body as {
      error: { code: string; details?: { kind?: string; diagnosis?: StorageDiagnosis } };
    };
    assert.equal(error.error.code, 'unprocessable');
    assert.equal(error.error.details?.kind, 'media');
    assert.equal(error.error.details?.diagnosis?.ok, false);

    const afterReject = await t.client.get('/api/settings');
    assert.equal((afterReject.body as SettingsBody).mediaDir, initialMedia);

    // 下载目录属于应用自身，可以创建；创建成功后保存生效。
    const newDownloads = path.join(t.dataDir, 'downloads-new');
    const accepted = await t.client.put('/api/settings', { downloadsDir: newDownloads });
    assert.equal(accepted.status, 200);
    assert.equal((accepted.body as SettingsBody).downloadsDir, newDownloads);
    assert.equal((accepted.body as SettingsBody).storage.downloads.ok, true);
  } finally {
    await t.close();
  }
});

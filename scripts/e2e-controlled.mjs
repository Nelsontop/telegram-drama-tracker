#!/usr/bin/env node
/**
 * VS01–VS09 controlled application E2E (contract §8, plan §12).
 *
 * Evidence level: **controlled application E2E**. It starts the real server
 * process (`server/src/index.ts`) against a temporary data directory, with the
 * mock Telegram adapter and the real SQLite database, real filesystem staging /
 * archive directories and real HTTP calls. Database and file facts are asserted
 * read-only alongside HTTP responses; the runner never edits the database to
 * fabricate a success.
 *
 * Per-slice artifacts:
 *   artifacts/e2e/<VSxx>/<runId>/report.json
 *   artifacts/e2e/<VSxx>/<runId>/summary.md
 * Aggregate:
 *   artifacts/e2e/summary.json
 *
 * This runner does NOT prove: real Telegram Web QR authorization, real NAS
 * share semantics, ARM64 native execution, large-file memory behaviour, or
 * Docker image build/run. Those stay 待验收 (see docs/implementation/verification.md).
 *
 * Usage: node scripts/e2e-controlled.mjs [--keep-data]
 * Env:   E2E_PORT (fixed port), E2E_TIMEOUT_MS, E2E_KEEP_DATA=1
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const ARTIFACT_ROOT = path.join(REPO_ROOT, 'artifacts', 'e2e');
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = 'e2e-password-123';
const CHANNEL_KEY = 'tengxun4k';
const CHANNEL_TITLE = '4K影视剧场';
const DRAMA_TITLE = '尚公主';
const KEEP_DATA = process.env.E2E_KEEP_DATA === '1' || process.argv.includes('--keep-data');
const WAIT_TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 30_000);

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const RUN_STARTED_AT = new Date().toISOString();
const REQUEST_LOG = [];
const NOTE_LOG = [];

/** Anything this runner does NOT prove, repeated in every per-slice report. */
const NOT_COVERED = [
  '真实 Telegram Web K 扫码授权、两步验证与真实频道分页（本报告使用 mock 适配器）',
  '真实 NAS 共享的挂载/掉线/重挂载语义（本报告用本地目录与临时移走模拟）',
  'Linux amd64 / arm64 原生运行（本报告为 win32 dev host）',
  'Docker 镜像构建与容器运行（本机没有 Docker CLI，未构建镜像）',
  '大文件（约 1 GB/集）下载的内存占用、吞吐与磁盘耐久性',
  '跨 CPU 架构恢复后的浏览器授权保持（可能需要重新扫码）',
  '前端在真实 Safari/iOS 实机上的布局与兼容性',
];

let WEB_BUILD = null;


/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Buffer(content) {
  return createHash('sha256').update(content).digest('hex');
}

function sha256File(target) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(target);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function mp4Buffer(size, seed) {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(24, 0);
  header.write('ftyp', 4, 'ascii');
  header.write('isom', 8, 'ascii');
  header.writeUInt32BE(0x200, 12);
  header.write('isomiso2avc1mp41', 16, 'ascii');
  const payload = Buffer.alloc(Math.max(0, size - 32), seed);
  return Buffer.concat([header, payload]);
}

function jsonSafe(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function truncate(value, max = 4000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined || text === null) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function waitFor(probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? 150;
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
      if (options.fatalOn) throw error;
    }
    await sleep(intervalMs);
  }
  const error = new Error(
    `等待超时（${timeoutMs}ms）：${options.label ?? '条件未满足'}${lastError ? `；最后错误: ${lastError.message}` : ''}`,
  );
  error.lastError = lastError?.message ?? null;
  throw error;
}

class AssertionFailedError extends Error {
  constructor(name, detail) {
    super(`断言失败: ${name}`);
    this.name = 'AssertionFailedError';
    this.assertionName = name;
    this.detail = detail ?? null;
  }
}

class BlockedDependencyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedDependencyError';
  }
}

/* ------------------------------------------------------------------ */
/* HTTP client with cookie jar + request log                           */
/* ------------------------------------------------------------------ */

class ApiClient {
  constructor(baseUrl, cookie = null) {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
  }

  async request(method, urlPath, options = {}) {
    const url = new URL(urlPath, this.baseUrl);
    const headers = { 'x-dsh-client': 'web' };
    if (this.cookie) headers.cookie = this.cookie;
    const init = { method, headers, redirect: 'manual' };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new Error(`HTTP 请求失败 ${method} ${urlPath}: ${error.message}`);
    }
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
    for (const raw of setCookies) {
      const pair = String(raw).split(';')[0] ?? '';
      if (!pair.includes('=')) continue;
      const name = pair.slice(0, pair.indexOf('=')).trim();
      if (name !== 'drama_session') continue;
      const value = pair.slice(pair.indexOf('=') + 1);
      this.cookie = value === '' ? null : pair;
    }
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    REQUEST_LOG.push({ method, path: urlPath, status: response.status, at: new Date().toISOString() });
    return { status: response.status, body, headers: response.headers, method, path: urlPath };
  }

  get(urlPath) {
    return this.request('GET', urlPath);
  }

  post(urlPath, body) {
    return this.request('POST', urlPath, { body: body ?? {} });
  }

  put(urlPath, body) {
    return this.request('PUT', urlPath, { body: body ?? {} });
  }

  patch(urlPath, body) {
    return this.request('PATCH', urlPath, { body: body ?? {} });
  }
}

/* ------------------------------------------------------------------ */
/* Server process management                                           */
/* ------------------------------------------------------------------ */

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(options) {
  const { dataDir, mediaDir, downloadsDir, port, legacyDir } = options;
  const env = {
    ...process.env,
    APP_DATA_DIR: dataDir,
    APP_MEDIA_DIR: mediaDir,
    APP_DOWNLOADS_DIR: downloadsDir,
    APP_PORT: String(port),
    APP_HOST: '127.0.0.1',
    APP_ADAPTER: 'mock',
    TELEGRAM_ADAPTER: 'mock',
    APP_WORKER_ENABLED: '1',
    APP_WORKER_INTERVAL_MS: '150',
    APP_LOG_LEVEL: 'warn',
    APP_ALLOW_TEST_ROUTES: '1',
    APP_SESSION_SECRET: `e2e-controlled-session-secret-${dataDir}`,
    APP_LEGACY_DIR: legacyDir ?? path.join(dataDir, 'legacy-fixture'),
  };
  const child = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logChunks = [];
  child.stdout.on('data', (chunk) => logChunks.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logChunks.push(chunk.toString()));
  child.on('exit', (code, signal) => {
    logChunks.push(`\n[server exited code=${code} signal=${signal}]\n`);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = {
    child,
    baseUrl,
    port,
    dataDir,
    logTail: () => logChunks.join('').slice(-8000),
  };
  try {
    await waitFor(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`服务进程已退出 code=${child.exitCode}\n${server.logTail()}`);
        }
        try {
          const response = await fetch(`${baseUrl}/api/health`);
          return response.status === 200;
        } catch {
          return false;
        }
      },
      { timeoutMs: 40_000, intervalMs: 150, label: 'server /api/health' },
    );
  } catch (error) {
    await stopChild(server);
    throw error;
  }
  return server;
}

async function stopChild(server) {
  if (!server || !server.child || server.child.exitCode !== null) return;
  const exited = new Promise((resolve) => server.child.once('exit', resolve));
  server.child.kill('SIGTERM');
  await Promise.race([exited, sleep(10_000)]);
  if (server.child.exitCode === null) {
    server.child.kill('SIGKILL');
    await Promise.race([exited, sleep(3_000)]);
  }
  await sleep(150);
}

class Harness {
  constructor(options) {
    this.dataDir = options.dataDir;
    this.mediaDir = options.mediaDir;
    this.downloadsDir = options.downloadsDir;
    this.legacyDir = options.legacyDir;
    this.server = null;
    this.api = null;
    this.serverStarts = 0;
    this.lastPort = null;
  }

  async start(options = {}) {
    this.serverStarts += 1;
    this.server = await startServer({
      dataDir: this.dataDir,
      mediaDir: this.mediaDir,
      downloadsDir: this.downloadsDir,
      legacyDir: this.legacyDir,
      port: options.port ?? (await freePort()),
    });
    this.lastPort = this.server.port;
    this.api = new ApiClient(this.server.baseUrl, this.api?.cookie ?? null);
    return this.server;
  }

  async stop() {
    if (this.server) await stopChild(this.server);
    this.server = null;
  }

  async restart() {
    const cookie = this.api?.cookie ?? null;
    await this.stop();
    await this.start();
    if (cookie) this.api.cookie = cookie;
  }

  db() {
    return openDb(this.dataDir);
  }

  count(table, where = '') {
    return this.db().count(table, where);
  }

  requestCount() {
    return REQUEST_LOG.length;
  }
}

/* ------------------------------------------------------------------ */
/* Read-only database facts                                            */
/* ------------------------------------------------------------------ */

function openDb(dataDir) {
  const dbPath = path.join(dataDir, 'app.db');
  let db;
  let mode = 'readonly';
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
  } catch {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    mode = 'read-write-connection (read-only queries only)';
  }
  let closed = false;
  return {
    mode,
    query(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    get(sql, ...params) {
      return db.prepare(sql).get(...params);
    },
    count(table, where = '') {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where ? `WHERE ${where}` : ''}`).get();
      return Number(row?.n ?? 0);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

function dbCounts(dataDir) {
  const db = openDb(dataDir);
  try {
    return {
      schema: db.get('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')?.version ?? null,
      admins: db.count('admins'),
      settings: db.count('app_settings'),
      sources: db.count('sources'),
      dramas: db.count('dramas'),
      episodes: db.count('episodes'),
      subscriptions: db.count('subscriptions'),
      candidates: db.count('candidates'),
      tasks: db.count('download_tasks'),
      mediaFiles: db.count('media_files'),
      archiveOps: db.count('archive_operations'),
      events: db.count('events'),
      importBatches: db.count('import_batches'),
      backups: db.count('backups'),
    };
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ */
/* Mock Telegram fixtures                                              */
/* ------------------------------------------------------------------ */

async function prepareMockTelegram(dataDir) {
  const root = path.join(dataDir, 'mock', 'telegram');
  const mediaRoot = path.join(root, 'media');
  await mkdir(mediaRoot, { recursive: true });
  const channels = [
    {
      channelKey: CHANNEL_KEY,
      title: CHANNEL_TITLE,
      username: CHANNEL_KEY,
      accessible: true,
      reason: null,
    },
  ];
  const episodes = [];
  const messages = [];
  for (let episode = 1; episode <= 7; episode += 1) {
    const fileName = `尚公主.E${String(episode).padStart(2, '0')}.4K.mp4`;
    const content = mp4Buffer(2048 + episode * 256, episode);
    await writeFile(path.join(mediaRoot, fileName), content);
    episodes.push({
      episode,
      fileName,
      messageKey: `m${1000 + episode}`,
      attachmentKey: `att-${episode}`,
      size: content.length,
      sha256: sha256Buffer(content),
    });
    messages.push({
      messageKey: `m${1000 + episode}`,
      link: `https://t.me/${CHANNEL_KEY}/${1000 + episode}`,
      text: `#尚公主     第${episode}集    #电视剧   #4k     需要其他集数点击 蓝色剧名  评论区网盘`,
      postedAt: '2026-10-20T12:00:00.000Z',
      attachments: [
        {
          attachmentKey: `att-${episode}`,
          fileName,
          mimeType: 'video/mp4',
          sizeBytes: content.length,
          mediaFile: path.join('media', fileName),
        },
      ],
    });
  }
  // Decoy: 1080p duplicate of episode 2 must be excluded by the rule draft.
  const decoyName = '尚公主.E02.1080p.mp4';
  const decoyContent = mp4Buffer(1024, 99);
  await writeFile(path.join(mediaRoot, decoyName), decoyContent);
  messages.push({
    messageKey: 'm1080',
    link: `https://t.me/${CHANNEL_KEY}/1080`,
    text: '#尚公主     第2集    #电视剧   #1080',
    postedAt: '2026-10-20T12:05:00.000Z',
    attachments: [
      {
        attachmentKey: 'att-2-1080',
        fileName: decoyName,
        mimeType: 'video/mp4',
        sizeBytes: decoyContent.length,
        mediaFile: path.join('media', decoyName),
      },
    ],
  });
  await writeFile(path.join(root, 'channels.json'), `${JSON.stringify(channels, null, 2)}\n`);
  await writeFile(path.join(root, 'messages.json'), `${JSON.stringify({ [CHANNEL_KEY]: messages }, null, 2)}\n`);
  return { episodes, decoy: { fileName: decoyName, sha256: sha256Buffer(decoyContent) } };
}

/* ------------------------------------------------------------------ */
/* Slice recorder                                                      */
/* ------------------------------------------------------------------ */

class SliceRecorder {
  constructor(id, title, requestStart) {
    this.id = id;
    this.title = title;
    this.requestStart = requestStart;
    this.assertions = [];
    this.evidence = {};
    this.notes = [];
  }

  assert(name, condition, detail) {
    const ok = Boolean(condition);
    this.assertions.push({ name, ok, detail: ok ? null : jsonSafe(detail) });
    if (!ok) throw new AssertionFailedError(name, detail);
    return true;
  }

  addEvidence(key, value) {
    this.evidence[key] = jsonSafe(value);
  }

  note(text) {
    this.notes.push(text);
    NOTE_LOG.push(`${this.id}: ${text}`);
  }
}

async function expectStatus(rec, response, expected, label, options = {}) {
  if (response.status === 404 && options.dependency) {
    throw new BlockedDependencyError(
      `${label}: 404，依赖路由尚未实现（${response.method} ${response.path}）`,
    );
  }
  rec.assert(`${label} → HTTP ${expected}`, response.status === expected, {
    actualStatus: response.status,
    body: response.body,
  });
  return response.body;
}

async function tick(h, times = 1) {
  for (let index = 0; index < times; index += 1) {
    await h.api.post('/api/_test/tick');
  }
}

async function waitTaskState(h, taskId, wantedStates, options = {}) {
  return waitFor(
    async () => {
      if (options.tick !== false) await tick(h).catch(() => undefined);
      const response = await h.api.get(`/api/tasks/${taskId}`);
      if (response.status !== 200) return false;
      const task = response.body?.task;
      if (!task) return false;
      if (wantedStates.includes(task.state)) return response.body;
      if (['failed', 'cancelled'].includes(task.state) && !wantedStates.includes(task.state)) {
        if (options.stopOnTerminal !== false) {
          throw new Error(
            `任务 #${taskId} 进入未预期终态 ${task.state}: ${task.errorCode ?? ''} ${task.errorMessage ?? ''}`,
          );
        }
      }
      return false;
    },
    {
      timeoutMs: options.timeoutMs ?? WAIT_TIMEOUT_MS,
      intervalMs: options.intervalMs ?? 200,
      label: options.label ?? `任务 #${taskId} 状态 → ${wantedStates.join('/')}`,
      fatalOn: true,
    },
  );
}

async function findCandidate(h, dramaId, episode, verdict = 'matched') {
  const response = await h.api.get(`/api/dramas/${dramaId}/candidates`);
  const candidates = response.body?.candidates ?? [];
  return (
    candidates.find(
      (candidate) => candidate.episodeNumber === episode && candidate.verdict === verdict,
    ) ?? null
  );
}

/**
 * Updates the known total episode count and re-runs the preview so candidates
 * beyond the earlier draft total (deliberately excluded in VS03) are re-judged.
 * This mirrors a user correcting "总集数" from the UI — never a direct DB edit.
 */
async function raiseTotalEpisodes(rec, h, dramaId, totalEpisodes) {
  await expectStatus(
    rec,
    await h.api.patch(`/api/dramas/${dramaId}`, { totalEpisodes }),
    200,
    `PATCH /api/dramas（总集数 → ${totalEpisodes}）`,
    { dependency: true },
  );
  await expectStatus(
    rec,
    await h.api.post(`/api/dramas/${dramaId}/preview`, { limit: 50 }),
    200,
    '总集数更新后重新预览',
    { dependency: true },
  );
}

async function downloadCandidate(h, rec, candidate, label) {
  const response = await h.api.post(`/api/candidates/${candidate.id}/download`, {});
  const body = await expectStatus(rec, response, 201, label, { dependency: true });
  return body.task;
}

/* ------------------------------------------------------------------ */
/* Slices                                                              */
/* ------------------------------------------------------------------ */

async function sliceVS01(rec, h) {
  const health = await expectStatus(rec, await h.api.get('/api/health'), 200, 'GET /api/health', {
    dependency: true,
  });
  rec.assert('健康接口报告 schemaVersion', typeof health.schemaVersion === 'string' && health.schemaVersion.length > 0, health);
  rec.assert('适配器为 mock 受控模式', health.adapter?.mode === 'mock', health.adapter);
  rec.addEvidence('health', health);

  const diagnostics = await h.api.get('/api/diagnostics');
  if (diagnostics.status === 200) rec.addEvidence('diagnostics', diagnostics.body);

  const setupStatus = await expectStatus(
    rec,
    await h.api.get('/api/setup/status'),
    200,
    'GET /api/setup/status',
    { dependency: true },
  );
  rec.assert('初始化前 initialized=false', setupStatus.initialized === false, setupStatus);

  const setup = await expectStatus(
    rec,
    await h.api.post('/api/setup', {
      username: ADMIN_USER,
      password: ADMIN_PASSWORD,
      timezone: 'Asia/Shanghai',
    }),
    201,
    'POST /api/setup',
    { dependency: true },
  );
  rec.assert('初始化返回管理员账号', setup.admin?.username === ADMIN_USER, setup.admin);
  rec.assert('下载目录诊断通过', setup.storage?.downloads?.ok === true, setup.storage?.downloads);
  rec.assert('媒体目录诊断通过', setup.storage?.media?.ok === true, setup.storage?.media);

  await expectStatus(
    rec,
    await h.api.post('/api/setup', { username: 'second', password: 'second-password' }),
    409,
    '重复初始化被拒绝',
    { dependency: true },
  );
  await expectStatus(
    rec,
    await h.api.post('/api/auth/login', { username: ADMIN_USER, password: 'definitely-wrong' }),
    401,
    '错误密码登录被拒绝',
    { dependency: true },
  );
  const login = await expectStatus(
    rec,
    await h.api.post('/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD }),
    200,
    '管理员登录',
    { dependency: true },
  );
  rec.assert('登录返回管理员', login.admin?.username === ADMIN_USER, login.admin);
  await expectStatus(rec, await h.api.get('/api/auth/me'), 200, 'GET /api/auth/me（会话有效）', {
    dependency: true,
  });

  const settings = await expectStatus(
    rec,
    await h.api.get('/api/settings'),
    200,
    'GET /api/settings',
    { dependency: true },
  );
  rec.assert('默认时区已保存', settings.timezone === 'Asia/Shanghai', settings.timezone);
  rec.assert('设置返回存储诊断', typeof settings.storage?.media?.ok === 'boolean', settings.storage);

  const updated = await expectStatus(
    rec,
    await h.api.put('/api/settings', { timezone: 'Asia/Tokyo' }),
    200,
    'PUT /api/settings（时区）',
    { dependency: true },
  );
  rec.assert('时区更新生效', updated.timezone === 'Asia/Tokyo', updated.timezone);
  await expectStatus(
    rec,
    await h.api.put('/api/settings', { timezone: 'Asia/Shanghai' }),
    200,
    '时区恢复 Asia/Shanghai',
    { dependency: true },
  );

  // Production-mode SPA: the built frontend must be served from public/ by the
  // same server, with history fallback for client routes.
  const homePage = await h.api.get('/');
  const homeText = typeof homePage.body === 'string' ? homePage.body : JSON.stringify(homePage.body);
  const homeContentType = String(homePage.headers?.get?.('content-type') ?? '');
  rec.assert(
    'GET / 返回已构建的前端 HTML',
    homePage.status === 200 && homeContentType.includes('text/html') && homeText.includes('<div id="root"'),
    { status: homePage.status, contentType: homeContentType, length: homeText.length, webBuild: WEB_BUILD },
  );
  const spaRoute = await h.api.get('/tasks');
  const spaText = typeof spaRoute.body === 'string' ? spaRoute.body : JSON.stringify(spaRoute.body);
  rec.assert(
    'SPA 历史回退路由返回 HTML（/tasks）',
    spaRoute.status === 200 && spaText.includes('<div id="root"'),
    { status: spaRoute.status },
  );
  const unknownApi = await h.api.get('/api/definitely-missing');
  rec.assert(
    '未知 API 返回 404 JSON（不回退成前端页面）',
    unknownApi.status === 404 && unknownApi.body?.error?.code === 'not_found',
    unknownApi.body,
  );
  rec.addEvidence('frontend', {
    webBuild: WEB_BUILD,
    homeStatus: homePage.status,
    homeContentType,
    spaFallbackStatus: spaRoute.status,
    unknownApiStatus: unknownApi.status,
  });

  const identityPath = path.join(h.mediaDir, '.drama-storage-id');
  rec.assert('媒体卷标识文件已在媒体目录建立', existsSync(identityPath), identityPath);

  const db = h.db();
  try {
    const adminCount = db.count('admins');
    const setupEvents = db.count('events', "category = 'setup'");
    const settingsRow = db.count('app_settings');
    rec.assert('数据库只有 1 个管理员', adminCount === 1, { adminCount });
    rec.assert('设置行已持久化', settingsRow >= 1, { settingsRow });
    rec.assert('初始化事件已记录', setupEvents >= 1, { setupEvents });
    rec.addEvidence('db', { adminCount, setupEvents, settingsRow });
  } finally {
    db.close();
  }

  // Restart → settings/session must survive.
  await h.restart();
  const statusAfterRestart = await expectStatus(
    rec,
    await h.api.get('/api/setup/status'),
    200,
    '重启后 GET /api/setup/status',
    { dependency: true },
  );
  rec.assert('重启后仍为已初始化', statusAfterRestart.initialized === true, statusAfterRestart);
  const settingsAfterRestart = await expectStatus(
    rec,
    await h.api.get('/api/settings'),
    200,
    '重启后 GET /api/settings（会话仍有效）',
    { dependency: true },
  );
  rec.assert(
    '重启后时区设置仍在',
    settingsAfterRestart.timezone === 'Asia/Shanghai',
    settingsAfterRestart.timezone,
  );
  await expectStatus(rec, await h.api.get('/api/auth/me'), 200, '重启后 GET /api/auth/me', {
    dependency: true,
  });
  rec.addEvidence('restart', { serverStarts: h.serverStarts, persistedTimezone: settingsAfterRestart.timezone });
}

async function sliceVS02(rec, h) {
  const statusBefore = await expectStatus(
    rec,
    await h.api.get('/api/telegram/status'),
    200,
    'GET /api/telegram/status（未授权）',
    { dependency: true },
  );
  rec.assert('未授权状态为 disconnected', statusBefore.status?.state === 'disconnected', statusBefore.status);
  const statusText = JSON.stringify(statusBefore);
  rec.assert('状态响应不泄露数据目录绝对路径', !statusText.includes(h.dataDir), null);
  rec.assert('状态响应给出 profile 目录标签且标明持久化', typeof statusBefore.profile?.dirLabel === 'string' && statusBefore.profile?.persisted === true, statusBefore.profile);

  const connected = await expectStatus(
    rec,
    await h.api.post('/api/telegram/connect', {}),
    200,
    'POST /api/telegram/connect',
    { dependency: true },
  );
  rec.assert('连接后进入 qr_pending', connected.status?.state === 'qr_pending', connected.status);

  const qr = await expectStatus(rec, await h.api.get('/api/telegram/qr'), 200, 'GET /api/telegram/qr', {
    dependency: true,
  });
  rec.assert('二维码为 data URL', String(qr.qr?.dataUrl ?? '').startsWith('data:'), {
    prefix: String(qr.qr?.dataUrl ?? '').slice(0, 24),
  });
  rec.assert('二维码带过期时间', typeof qr.qr?.expiresAt === 'string', qr.qr?.expiresAt);

  const scanned = await expectStatus(
    rec,
    await h.api.post('/api/_test/mock/qr-scanned', {}),
    200,
    'POST /api/_test/mock/qr-scanned（mock 扫码）',
    { dependency: true },
  );
  rec.assert('mock 扫码后状态 ready', scanned.status?.state === 'ready', scanned.status);

  const ready = await expectStatus(
    rec,
    await h.api.get('/api/telegram/status'),
    200,
    'GET /api/telegram/status（已授权）',
    { dependency: true },
  );
  rec.assert('授权就绪', ready.status?.state === 'ready', ready.status);
  rec.assert('账号标识存在', typeof ready.status?.accountLabel === 'string', ready.status?.accountLabel);

  const added = await expectStatus(
    rec,
    await h.api.post('/api/sources', { channel: CHANNEL_KEY }),
    201,
    'POST /api/sources（添加频道）',
    { dependency: true },
  );
  const sourceId = added.source?.id;
  rec.assert('来源已创建', Number.isInteger(sourceId), added.source);
  const duplicate = await h.api.post('/api/sources', { channel: `@${CHANNEL_KEY}` });
  await expectStatus(rec, duplicate, 200, '重复添加同一频道');
  rec.assert('重复添加返回 duplicate=true', duplicate.body?.duplicate === true, duplicate.body);

  const scan = await expectStatus(
    rec,
    await h.api.post(`/api/sources/${sourceId}/scan`, {}),
    200,
    'POST /api/sources/:id/scan',
    { dependency: true },
  );
  rec.assert('扫描至少读到 8 条消息', Number(scan.messages ?? 0) >= 8, scan);
  rec.assert('扫描返回游标字段', 'cursor' in scan, scan);

  const db = h.db();
  try {
    const sourceRows = db.query('SELECT channel_key, health FROM sources');
    const profile = db.get('SELECT state, account_label FROM telegram_profile WHERE id = 1');
    rec.assert('数据库来源行存在', sourceRows.length === 1 && sourceRows[0].channel_key === CHANNEL_KEY, sourceRows);
    rec.assert('telegram_profile 状态为 ready', profile?.state === 'ready', profile);
    rec.addEvidence('db', { sourceRows, profile });
  } finally {
    db.close();
  }

  await h.restart();
  const statusAfterRestart = await expectStatus(
    rec,
    await h.api.get('/api/telegram/status'),
    200,
    '重启后 GET /api/telegram/status',
    { dependency: true },
  );
  rec.assert(
    '重启后授权状态保持 ready（profile/夹具持久化）',
    statusAfterRestart.status?.state === 'ready',
    statusAfterRestart.status,
  );
  const sourcesAfterRestart = await h.api.get('/api/sources');
  rec.assert('重启后来源仍在', (sourcesAfterRestart.body?.sources ?? []).length === 1, {
    count: (sourcesAfterRestart.body?.sources ?? []).length,
  });
  rec.addEvidence('restart', { serverStarts: h.serverStarts, telegramState: statusAfterRestart.status?.state });
  rec.note('受控 E2E 使用 mock 适配器扫码，不代表真实 Telegram Web 扫码已验收');
}

async function sliceVS03(rec, h) {
  const sourceId = (await h.api.get('/api/sources')).body?.sources?.[0]?.id;
  rec.assert('来源已就绪（VS02 前置）', Number.isInteger(sourceId), { sourceId });

  const created = await expectStatus(
    rec,
    await h.api.post('/api/dramas', {
      title: DRAMA_TITLE,
      aliases: ['尚公主'],
      totalEpisodes: 3,
      status: 'watching',
    }),
    201,
    'POST /api/dramas',
    { dependency: true },
  );
  const dramaId = created.drama?.id;
  rec.assert('剧集已创建', Number.isInteger(dramaId), created.drama);

  const subscription = await expectStatus(
    rec,
    await h.api.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: ['#尚公主'],
      exclude: ['#1080'],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: false,
    }),
    200,
    'PUT /api/dramas/:id/subscription',
    { dependency: true },
  );
  rec.assert('订阅规则已保存', subscription.subscription?.enabled === false, subscription.subscription);

  const preview = await expectStatus(
    rec,
    await h.api.post(`/api/dramas/${dramaId}/preview`, { limit: 50 }),
    200,
    'POST /api/dramas/:id/preview',
    { dependency: true },
  );
  const candidates = preview.candidates ?? [];
  rec.assert('预览读到多页/多条消息', Number(preview.scanned?.messages ?? 0) >= 8, preview.scanned);
  rec.assert('候选数量覆盖 7 集 + 1 条被排除', candidates.length >= 8, { count: candidates.length });
  const matched = candidates.filter((candidate) => candidate.verdict === 'matched');
  const matchedEpisodes = [...new Set(matched.map((candidate) => candidate.episodeNumber))].sort((a, b) => a - b);
  rec.assert(
    '总集数内的第 1–3 集为 matched',
    [1, 2, 3].every((episode) => matchedEpisodes.includes(episode)),
    { matchedEpisodes },
  );
  const beyondTotal = candidates.filter(
    (candidate) =>
      candidate.verdict === 'excluded' &&
      Number(candidate.episodeNumber) > 3 &&
      String(candidate.reason ?? '').includes('总集数'),
  );
  rec.assert('超出总集数的编号按规则排除', beyondTotal.length >= 4, {
    count: beyondTotal.length,
    episodes: beyondTotal.map((candidate) => candidate.episodeNumber),
  });
  const excluded = candidates.filter((candidate) => candidate.verdict === 'excluded');
  rec.assert('排除词 #1080 生效', excluded.some((candidate) => String(candidate.rawText ?? '').includes('#1080')), {
    excluded: excluded.map((item) => item.rawText),
  });
  rec.assert('每条候选都有中文解释', candidates.every((candidate) => typeof candidate.reason === 'string' && candidate.reason.length > 0), null);
  rec.assert(
    '候选带原消息链接',
    candidates.every((candidate) => String(candidate.messageLink ?? '').startsWith('https://t.me/')),
    null,
  );
  rec.addEvidence('preview', {
    scanned: preview.scanned,
    buildFingerprint: preview.buildFingerprint,
    verdicts: candidates.reduce((acc, candidate) => {
      acc[candidate.verdict] = (acc[candidate.verdict] ?? 0) + 1;
      return acc;
    }, {}),
  });

  let db = h.db();
  try {
    rec.assert('预览不创建下载任务', db.count('download_tasks') === 0, {
      tasks: db.count('download_tasks'),
    });
  } finally {
    db.close();
  }

  const episodeOne = matched.find((candidate) => candidate.episodeNumber === 1);
  rec.assert('存在第 1 集候选', Boolean(episodeOne), null);
  const confirmed = await expectStatus(
    rec,
    await h.api.post(`/api/candidates/${episodeOne.id}/confirm`, { season: 1, episode: 1 }),
    200,
    'POST /api/candidates/:id/confirm',
    { dependency: true },
  );
  rec.assert('确认后建立第 1 集记录', confirmed.episode?.episode === 1, confirmed.episode);
  const episodes = (await h.api.get(`/api/dramas/${dramaId}/episodes`)).body?.episodes ?? [];
  rec.assert('集数列表包含第 1 集且尚无媒体', episodes.some((row) => row.episode === 1 && row.hasMedia === false), episodes);

  const previewAgain = await h.api.post(`/api/dramas/${dramaId}/preview`, { limit: 50 });
  rec.assert(
    '重复预览不重复候选（幂等）',
    (previewAgain.body?.candidates ?? []).length === candidates.length,
    { after: (previewAgain.body?.candidates ?? []).length, before: candidates.length },
  );
  db = h.db();
  try {
    rec.assert('重复预览后仍无下载任务', db.count('download_tasks') === 0, null);
    rec.addEvidence('db', {
      candidates: db.count('candidates'),
      episodes: db.count('episodes'),
      tasks: db.count('download_tasks'),
    });
  } finally {
    db.close();
  }
  rec.addEvidence('dramaId', dramaId);
  rec.addEvidence('dramaTitle', DRAMA_TITLE);
}

async function sliceVS04(rec, h) {
  const dramaId = rec.evidence.dramaId ?? (await h.api.get('/api/dramas')).body?.dramas?.[0]?.id;
  const candidate = await findCandidate(h, dramaId, 2);
  rec.assert('存在第 2 集 matched 候选', Boolean(candidate), { dramaId });

  const task = await downloadCandidate(h, rec, candidate, 'POST /api/candidates/:id/download');
  rec.assert('任务已创建', Number.isInteger(task?.id), task);
  const duplicate = await h.api.post(`/api/candidates/${candidate.id}/download`, {});
  await expectStatus(rec, duplicate, 200, '重复提交下载（幂等）');
  rec.assert('重复提交返回同一任务', duplicate.body?.task?.id === task.id, {
    first: task.id,
    duplicate: duplicate.body?.task?.id,
  });

  const detail = await waitTaskState(h, task.id, ['completed'], { label: '任务 #2 下载并入库完成' });
  rec.assert('任务状态 completed', detail.task?.state === 'completed', detail.task);
  rec.assert('任务有尝试记录', (detail.attempts ?? []).length >= 1, detail.attempts);
  const mediaFile = detail.mediaFile;
  rec.assert('任务 detail 带媒体文件记录', Boolean(mediaFile), detail);
  rec.assert('媒体文件哈希与来源一致', mediaFile.sha256 === h.fixtures.episodes[1].sha256, {
    expected: h.fixtures.episodes[1].sha256,
    actual: mediaFile?.sha256,
  });

  const absolutePath = mediaFile.absolutePath ?? path.join(h.mediaDir, mediaFile.path);
  const mediaStat = await stat(absolutePath);
  rec.assert('媒体文件实际写入媒体卷', mediaStat.size === h.fixtures.episodes[1].size, {
    size: mediaStat.size,
    expected: h.fixtures.episodes[1].size,
  });
  const mediaSha = await sha256File(absolutePath);
  rec.assert('媒体文件字节哈希可由文件系统复算', mediaSha === h.fixtures.episodes[1].sha256, {
    expected: h.fixtures.episodes[1].sha256,
    actual: mediaSha,
  });

  const library = await expectStatus(rec, await h.api.get('/api/library'), 200, 'GET /api/library', {
    dependency: true,
  });
  const group = (library.groups ?? []).find((item) => item.dramaId === dramaId);
  rec.assert('库存按剧集分组', Boolean(group), library);
  const episodeTwo = group?.seasons?.flatMap((season) => season.episodes ?? []).find((episode) => episode.episodeNumber === 2);
  rec.assert('库存包含第 2 集文件', (episodeTwo?.mediaFiles ?? []).length >= 1, episodeTwo);

  const db = h.db();
  try {
    const taskRow = db.get('SELECT state, target_path FROM download_tasks WHERE id = ?', task.id);
    const mediaRows = db.query('SELECT path, sha256, size_bytes FROM media_files');
    const attempts = db.count('task_attempts');
    rec.assert('数据库任务 completed', taskRow?.state === 'completed', taskRow);
    rec.assert('数据库 media_files 有 1 行', mediaRows.length === 1, mediaRows);
    rec.assert(
      '媒体记录路径与任务目标一致',
      mediaRows[0]?.path === taskRow?.target_path,
      { dbPath: mediaRows[0]?.path, targetPath: taskRow?.target_path },
    );
    rec.assert('尝试记录已落库', attempts >= 1, { attempts });
    const stagingEntries = await readdir(h.downloadsDir).catch(() => []);
    rec.assert(
      '成功后暂存目录无残留任务目录',
      !stagingEntries.some((entry) => entry.startsWith('task-')),
      { stagingEntries },
    );
    rec.addEvidence('db', { taskRow, mediaRows, attempts, stagingEntries });
  } finally {
    db.close();
  }
  rec.addEvidence('media', { path: absolutePath, sha256: mediaSha, size: mediaStat.size });
}

async function sliceVS05(rec, h) {
  const dramaId = rec.evidence.dramaId ?? (await h.api.get('/api/dramas')).body?.dramas?.[0]?.id;
  const sourceId = (await h.api.get('/api/sources')).body?.sources?.[0]?.id;
  const dbBefore = h.db();
  let tasksBefore;
  try {
    tasksBefore = dbBefore.count('download_tasks');
  } finally {
    dbBefore.close();
  }

  await expectStatus(
    rec,
    await h.api.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: ['#尚公主'],
      exclude: ['#1080'],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 60,
      timezone: 'Asia/Shanghai',
      enabled: true,
    }),
    200,
    '启用订阅',
    { dependency: true },
  );

  let completed;
  try {
    completed = await waitFor(
      async () => {
        await tick(h).catch(() => undefined);
        const db = h.db();
        try {
          const mediaFiles = db.count('media_files', `drama_id = ${dramaId}`);
          const automatedTasks = db.count('download_tasks', 'automated = 1');
          return mediaFiles >= 3 && automatedTasks >= 2 ? { mediaFiles, automatedTasks } : false;
        } finally {
          db.close();
        }
      },
      { timeoutMs: WAIT_TIMEOUT_MS, intervalMs: 250, label: '订阅自动补齐第 1、3 集' },
    );
  } catch (error) {
    const debugDb = h.db();
    try {
      rec.addEvidence('timeoutDiagnostics', {
        subscription: debugDb.get(
          `SELECT s.id, s.enabled, s.next_run_at, s.last_scan_at,
                  (SELECT COUNT(*) FROM subscription_missing m WHERE m.subscription_id = s.id) AS missing_count
             FROM subscriptions s WHERE s.drama_id = ?`,
          dramaId,
        ),
        tasks: debugDb.query(
          'SELECT id, state, automated, episode_id, error_code, error_message FROM download_tasks ORDER BY id',
        ),
        candidates: debugDb.count('candidates'),
        mediaFiles: debugDb.count('media_files'),
        recentEvents: debugDb.query(
          'SELECT created_at, category, severity, message FROM events ORDER BY id DESC LIMIT 25',
        ),
      });
    } finally {
      debugDb.close();
    }
    throw error;
  }
  rec.assert('订阅自动任务已创建并完成', completed.automatedTasks >= 2, completed);

  const db = h.db();
  try {
    const automated = db.query('SELECT id, state, target_path, attempts FROM download_tasks WHERE automated = 1 ORDER BY id');
    rec.assert('自动任务均为 completed', automated.length >= 2 && automated.every((row) => row.state === 'completed'), automated);
    const mediaRows = db.query('SELECT path, sha256 FROM media_files ORDER BY id');
    rec.assert('第 1–3 集均已入库', mediaRows.length >= 3, mediaRows);
    const expectedByEpisode = new Map(h.fixtures.episodes.map((episode) => [episode.episode, episode]));
    const resolved = [];
    for (const row of mediaRows) {
      const match = row.path.match(/S(\d{2})E(\d{2})/);
      if (!match) continue;
      const expected = expectedByEpisode.get(Number(match[2]));
      if (!expected) continue;
      resolved.push({
        episode: Number(match[2]),
        hashMatches: row.sha256 === expected.sha256,
      });
    }
    rec.assert('自动下载文件哈希与来源一致', resolved.length >= 3 && resolved.every((item) => item.hashMatches), resolved);
    rec.addEvidence('db', { automated, mediaRows, resolved });
    for (const row of mediaRows) {
      if (!row.path.match(/S01E0[1-3]/)) continue;
      const filePath = path.isAbsolute(row.path) ? row.path : path.join(h.mediaDir, row.path);
      rec.assert(`文件可读取: ${row.path}`, existsSync(filePath), row.path);
    }
  } finally {
    db.close();
  }

  // Pause: no new automated tasks on subsequent ticks.
  await expectStatus(
    rec,
    await h.api.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: ['#尚公主'],
      exclude: ['#1080'],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 60,
      timezone: 'Asia/Shanghai',
      enabled: false,
    }),
    200,
    '暂停订阅',
    { dependency: true },
  );
  const tasksAtPause = (await h.api.get('/api/tasks?limit=100')).body?.tasks?.length ?? 0;
  await tick(h, 2);
  await sleep(400);
  const tasksAfterPause = (await h.api.get('/api/tasks?limit=100')).body?.tasks?.length ?? 0;
  rec.assert('暂停后不新增自动任务', tasksAfterPause === tasksAtPause, {
    tasksAtPause,
    tasksAfterPause,
  });
  const db2 = h.db();
  try {
    const subscription = db2.get(
      `SELECT s.enabled, s.last_scan_at, s.next_run_at,
              (SELECT COUNT(*) FROM subscription_missing m WHERE m.subscription_id = s.id) AS missing_count
         FROM subscriptions s WHERE s.drama_id = ?`,
      dramaId,
    );
    rec.assert('数据库订阅已停用', subscription?.enabled === 0, subscription);
    rec.assert('订阅扫描时间已推进', typeof subscription?.last_scan_at === 'string', subscription);
    rec.addEvidence('subscriptionAfterPause', subscription);
  } finally {
    db2.close();
  }
  rec.note('暂停验证：暂停后两次 tick 无新增任务；受控 mock 来源中第 4–7 集不在总集数内，调度本不应为其建任务');
}

async function sliceVS06(rec, h) {
  const dramaId = rec.evidence.dramaId ?? (await h.api.get('/api/dramas')).body?.dramas?.[0]?.id;
  await raiseTotalEpisodes(rec, h, dramaId, 7);

  // 1) 断网 → waiting_network → 恢复 → 重构下载并入库
  const candidateFour = await findCandidate(h, dramaId, 4);
  rec.assert('存在第 4 集候选', Boolean(candidateFour), { dramaId });
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { networkDown: true }), 200, '注入断网故障', { dependency: true });
  const networkTask = await downloadCandidate(h, rec, candidateFour, '断网场景提交下载');
  const networkDetail = await waitTaskState(h, networkTask.id, ['waiting_network'], {
    label: '断网后任务进入 waiting_network',
  });
  rec.assert('断网后任务等待网络', networkDetail.task?.state === 'waiting_network', networkDetail.task);
  rec.assert('断网错误码可解释', networkDetail.task?.errorCode === 'network', networkDetail.task);
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { networkDown: false }), 200, '清除断网故障');
  await expectStatus(rec, await h.api.post(`/api/tasks/${networkTask.id}/retry`, {}), 200, '网络恢复后手动重试', {
    dependency: true,
  });
  const networkDone = await waitTaskState(h, networkTask.id, ['completed'], {
    label: '断网恢复后任务完成',
  });
  rec.assert('断网恢复后正确入库', networkDone.task?.state === 'completed', networkDone.task);

  // 2) 授权失效 → 扫描/下载被拒绝 → 恢复 → 可继续
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { unauthorized: true }), 200, '注入授权失效');
  const sourceId = (await h.api.get('/api/sources')).body?.sources?.[0]?.id;
  const unauthorizedScan = await h.api.post(`/api/sources/${sourceId}/scan`, {});
  rec.assert(
    '授权失效时扫描被明确拒绝',
    [401, 409].includes(unauthorizedScan.status),
    { status: unauthorizedScan.status, body: unauthorizedScan.body },
  );
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { unauthorized: false }), 200, '清除授权故障');
  const recoveredScan = await h.api.post(`/api/sources/${sourceId}/scan`, {});
  rec.assert('授权恢复后扫描成功', recoveredScan.status === 200, recoveredScan.body);

  // 3) 下载中取消 → 终态 cancelled 且不产出正式文件 → 重试后正确入库
  const candidateFive = await findCandidate(h, dramaId, 5);
  rec.assert('存在第 5 集候选', Boolean(candidateFive));
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { downloadChunkDelayMs: 250 }), 200, '注入下载延迟');
  const cancelTask = await downloadCandidate(h, rec, candidateFive, '取消场景提交下载');
  await waitFor(
    async () => {
      const response = await h.api.get(`/api/tasks/${cancelTask.id}`);
      return response.status === 200 && response.body?.task?.state === 'downloading';
    },
    { timeoutMs: 8_000, intervalMs: 40, label: '任务进入 downloading' },
  );
  const cancelled = await h.api.post(`/api/tasks/${cancelTask.id}/cancel`, {});
  rec.assert('取消请求被接受', cancelled.status === 202, cancelled.body);
  const cancelledDetail = await waitTaskState(h, cancelTask.id, ['cancelled'], {
    label: '取消后任务终态 cancelled',
  });
  rec.assert('取消后任务为 cancelled', cancelledDetail.task?.state === 'cancelled', cancelledDetail.task);
  await sleep(800);
  const db = h.db();
  try {
    const mediaRows = db.query("SELECT id FROM media_files WHERE task_id = ?", cancelTask.id);
    const archiveRows = db.query("SELECT state FROM archive_operations WHERE task_id = ?", cancelTask.id);
    rec.assert('取消后没有正式媒体记录', mediaRows.length === 0, { mediaRows });
    rec.assert(
      '取消后没有已发布归档操作',
      archiveRows.every((row) => row.state !== 'published'),
      archiveRows,
    );
    const taskRow = db.get('SELECT target_path, state FROM download_tasks WHERE id = ?', cancelTask.id);
    const targetPath = path.join(h.mediaDir, taskRow.target_path);
    rec.assert('取消后目标文件不存在', !existsSync(targetPath), targetPath);
    rec.addEvidence('cancel', { taskRow, mediaRows, archiveRows });
  } finally {
    db.close();
  }
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { downloadChunkDelayMs: 0 }), 200, '清除下载延迟');
  await expectStatus(rec, await h.api.post(`/api/tasks/${cancelTask.id}/retry`, {}), 200, '取消后重试', {
    dependency: true,
  });
  const retried = await waitTaskState(h, cancelTask.id, ['completed'], {
    label: '取消重试后任务完成',
  });
  rec.assert('取消重试后最终正确入库', retried.task?.state === 'completed', retried.task);
  rec.assert(
    '重试后媒体文件哈希正确',
    retried.mediaFile?.sha256 === h.fixtures.episodes[4].sha256,
    { expected: h.fixtures.episodes[4].sha256, actual: retried.mediaFile?.sha256 },
  );
  const dbRetry = h.db();
  try {
    rec.assert(
      '取消重试产生新的尝试记录',
      dbRetry.count('task_attempts', `task_id = ${cancelTask.id}`) >= 2,
      { attempts: dbRetry.count('task_attempts', `task_id = ${cancelTask.id}`) },
    );
    rec.addEvidence('db', dbCounts(h.dataDir));
  } finally {
    dbRetry.close();
  }
}

async function sliceVS07(rec, h) {
  const dramaId = rec.evidence.dramaId ?? (await h.api.get('/api/dramas')).body?.dramas?.[0]?.id;
  await raiseTotalEpisodes(rec, h, dramaId, 7);
  const offlineMediaDir = `${h.mediaDir}-offline`;

  // 1) 媒体卷不可用 → waiting_storage + 保留暂存 → 恢复后继续入库
  const candidateSix = await findCandidate(h, dramaId, 6);
  rec.assert('存在第 6 集候选', Boolean(candidateSix));
  await rename(h.mediaDir, offlineMediaDir);
  try {
    const storageTask = await downloadCandidate(h, rec, candidateSix, '存储故障场景提交下载');
    const storageDetail = await waitTaskState(h, storageTask.id, ['waiting_storage'], {
      label: '媒体卷不可用时进入 waiting_storage',
    });
    rec.assert('媒体卷不可用 → waiting_storage', storageDetail.task?.state === 'waiting_storage', storageDetail.task);
    rec.assert('存储故障错误码可解释', storageDetail.task?.errorCode === 'storage_unavailable', storageDetail.task);
    rec.assert('故障期间没有媒体记录', (storageDetail.mediaFile ?? null) === null, storageDetail.mediaFile);
    const stagedPath = storageDetail.attempts?.at(-1)?.stagedPath ?? null;
    rec.assert('故障期间暂存文件保留', Boolean(stagedPath) && existsSync(stagedPath), { stagedPath });
    rec.addEvidence('storageFault', {
      taskState: storageDetail.task?.state,
      errorCode: storageDetail.task?.errorCode,
      stagedPath,
      stagedSize: stagedPath && existsSync(stagedPath) ? (await stat(stagedPath)).size : null,
    });
    rec.addEvidence('storageTaskId', storageTask.id);
  } finally {
    await rename(offlineMediaDir, h.mediaDir);
  }
  await expectStatus(rec, await h.api.post(`/api/tasks/${rec.evidence.storageTaskId}/retry`, {}), 200, '存储恢复后重试', {
    dependency: true,
  });
  const storageDone = await waitTaskState(h, rec.evidence.storageTaskId, ['completed'], {
    label: '存储恢复后完成入库',
  });
  rec.assert('存储恢复后继续入库成功', storageDone.task?.state === 'completed', storageDone.task);

  // 2) 同名不同内容 → 冲突，保留原文件，不覆盖；修复后重试成功
  const candidateSeven = await findCandidate(h, dramaId, 7);
  rec.assert('存在第 7 集候选', Boolean(candidateSeven));
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { downloadChunkDelayMs: 200 }), 200, '注入下载延迟以稳定制造冲突');
  const conflictTask = await downloadCandidate(h, rec, candidateSeven, '冲突场景提交下载');
  const targetAbsolute = path.join(h.mediaDir, conflictTask.targetPath);
  await mkdir(path.dirname(targetAbsolute), { recursive: true });
  const decoyBytes = mp4Buffer(4096, 200);
  await writeFile(targetAbsolute, decoyBytes);
  const decoySha = sha256Buffer(decoyBytes);
  const conflictDetail = await waitTaskState(h, conflictTask.id, ['needs_review'], {
    label: '同名不同内容进入 needs_review',
    tick: true,
  });
  rec.assert('同名不同内容进入 needs_review', conflictDetail.task?.state === 'needs_review', conflictDetail.task);
  rec.assert('冲突错误码可解释', conflictDetail.task?.errorCode === 'archive_conflict', conflictDetail.task);
  rec.assert(
    '冲突时原文件未被覆盖',
    (await sha256File(targetAbsolute)) === decoySha,
    { decoySha, actual: await sha256File(targetAbsolute) },
  );
  const db = h.db();
  try {
    const mediaRows = db.query("SELECT id FROM media_files WHERE task_id = ?", conflictTask.id);
    const ops = db.query("SELECT state FROM archive_operations WHERE task_id = ?", conflictTask.id);
    rec.assert('冲突时不写 media_files', mediaRows.length === 0, { mediaRows });
    rec.assert('归档操作标记 conflict', ops.some((row) => row.state === 'conflict'), ops);
    rec.addEvidence('conflict', { taskState: conflictDetail.task?.state, decoySha, ops });
  } finally {
    db.close();
  }
  await expectStatus(rec, await h.api.post('/api/_test/mock/faults', { downloadChunkDelayMs: 0 }), 200, '清除下载延迟');
  await rm(targetAbsolute, { force: true });
  await expectStatus(rec, await h.api.post(`/api/tasks/${conflictTask.id}/retry`, {}), 200, '冲突处理后重试', {
    dependency: true,
  });
  const conflictDone = await waitTaskState(h, conflictTask.id, ['completed'], {
    label: '冲突处理后完成入库',
  });
  rec.assert('冲突处理后正确入库', conflictDone.task?.state === 'completed', conflictDone.task);
  rec.assert(
    '冲突处理后文件为正确内容',
    conflictDone.mediaFile?.sha256 === h.fixtures.episodes[6].sha256,
    { expected: h.fixtures.episodes[6].sha256, actual: conflictDone.mediaFile?.sha256 },
  );
  const dbAfter = h.db();
  try {
    rec.addEvidence('db', dbCounts(h.dataDir));
  } finally {
    dbAfter.close();
  }
  rec.note('受控故障注入：媒体目录临时移走、同名文件由测试预置；真实 NAS 卸载/竞争写入仍需真实共享环境验收');
}

async function sliceVS08(rec, h) {
  const legacyDir = path.join(h.dataDir, 'legacy-project');
  await mkdir(legacyDir, { recursive: true });
  const episodesPlan = [
    { episode: 9, fileName: '尚公主.E09.4K.mp4', inSubdir: true, claim: true },
    { episode: 10, fileName: '尚公主.E10.4K.mp4', inSubdir: false, claim: true },
    { episode: 11, fileName: '尚公主.E11.4K.mp4', inSubdir: true, claim: false },
    { episode: 12, fileName: '尚公主.E12.4K.mp4', inSubdir: false, claim: false },
  ];
  const written = [];
  for (const plan of episodesPlan) {
    if (plan.episode <= 10) {
      const content = mp4Buffer(2048 + plan.episode * 64, plan.episode);
      const absolute = plan.inSubdir
        ? path.join(h.mediaDir, DRAMA_TITLE, plan.fileName)
        : path.join(h.mediaDir, plan.fileName);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, content);
      written.push({ ...plan, absolute, sha256: sha256Buffer(content), size: content.length });
    } else {
      written.push({ ...plan, absolute: null, sha256: 'c'.repeat(64), size: 3000 });
    }
  }
  const unc = (name) => `\\\\legacy-nas\\影视\\电视剧\\${DRAMA_TITLE}\\${name}`;
  const entries = [9, 10, 11, 12].map((episode) => {
    const item = written.find((row) => row.episode === episode);
    return {
      mid: 4294977400 + episode,
      id: 10100 + episode,
      text: `#尚公主     第${episode}集    #电视剧   #4k`,
      date: 1792928000 + episode,
      documentId: `62648540248${episode}573066`,
      size: item.size,
      video: true,
      width: 3840,
      height: 2160,
      episode,
    };
  });
  const completed = {};
  for (const item of written) {
    if (item.claim) {
      completed[String(item.episode)] = {
        filename: unc(item.fileName),
        size: item.size,
        documentId: `62648540248${item.episode}573066`,
        messageUrl: `https://t.me/${CHANNEL_KEY}/${10100 + item.episode}`,
        completedAt: '2026-10-25T15:40:24.401Z',
        sha256: item.sha256,
        archivedAt: '2026-10-25T15:42:14.166Z',
      };
    } else if (item.episode === 11) {
      completed['11'] = {
        filename: unc(item.fileName),
        size: item.size,
        documentId: '6264854024811573066',
        messageUrl: `https://t.me/${CHANNEL_KEY}/10111`,
        completedAt: '2026-10-25T15:40:24.401Z',
        sha256: item.sha256,
        archivedAt: '2026-10-25T15:42:14.166Z',
      };
    } else {
      completed['12'] = {
        filename: unc(item.fileName),
        size: item.size,
        documentId: '6264854024812573066',
        messageUrl: `https://t.me/${CHANNEL_KEY}/10112`,
        completedAt: '2026-10-25T15:40:24.401Z',
        archivedAt: '2026-10-25T15:42:14.166Z',
      };
    }
  }
  const docs = {
    'config.json': {
      title: DRAMA_TITLE,
      query: '#尚公主',
      channel: CHANNEL_KEY,
      quality: '4k',
      dailyTime: '22:30',
      downloadDir: 'D:\\电视剧\\尚公主',
      nasDir: '\\\\legacy-nas\\影视\\电视剧\\尚公主',
    },
    'episodes.json': { checkedAt: '2026-10-25T14:45:52.044Z', channel: CHANNEL_KEY, query: '#尚公主', entries },
    'state.json': { completed },
    'archive-state.json': {
      completed: Object.fromEntries(
        Object.entries(completed).map(([episode, value]) => [
          episode,
          { filename: value.filename, size: value.size, sha256: value.sha256, archivedAt: value.archivedAt },
        ]),
      ),
    },
  };
  const legacyHashesBefore = {};
  for (const [name, doc] of Object.entries(docs)) {
    const raw = `${JSON.stringify(doc, null, 2)}\n`;
    await writeFile(path.join(legacyDir, name), raw);
    legacyHashesBefore[name] = sha256Buffer(raw);
  }
  const mediaHashesBefore = {};
  for (const item of written) {
    if (item.absolute) mediaHashesBefore[item.absolute] = await sha256File(item.absolute);
  }

  const preview = await expectStatus(
    rec,
    await h.api.get(`/api/import/legacy/preview?dir=${encodeURIComponent(legacyDir)}`),
    200,
    'GET /api/import/legacy/preview（dry-run）',
    { dependency: true },
  );
  rec.assert('预览标记 dryRun', preview.dryRun === true, preview.dryRun);
  rec.assert('预览识别 2 个可认领文件', preview.summary?.mediaClaimed === 2, preview.summary);
  rec.assert('预览识别 2 个待核对项', preview.summary?.mediaNeedsReview === 2, preview.summary);
  rec.addEvidence('preview', {
    summary: preview.summary,
    conflicts: preview.conflicts,
    media: (preview.media ?? []).map((item) => ({
      episode: item.episode,
      decision: item.decision,
      verified: item.verified,
      reason: item.reason,
    })),
  });
  const dbAfterPreview = h.db();
  try {
    rec.assert('dry-run 不写 import_batches', dbAfterPreview.count('import_batches') === 0, {
      batches: dbAfterPreview.count('import_batches'),
    });
    rec.assert('dry-run 不写 media_files', dbAfterPreview.count('media_files', 'task_id IS NULL') === 0, null);
  } finally {
    dbAfterPreview.close();
  }

  const run = await expectStatus(
    rec,
    await h.api.post('/api/import/legacy/run', { dir: legacyDir, confirm: true }),
    200,
    'POST /api/import/legacy/run',
    { dependency: true },
  );
  rec.assert('正式导入非重复批次', run.duplicate === false, run.duplicate);
  rec.assert('导入认领 2 个文件', run.summary?.mediaClaimed === 2, run.summary);
  rec.assert('导入产生待核对项', run.summary?.mediaNeedsReview === 2, run.summary);

  const runAgain = await h.api.post('/api/import/legacy/run', { dir: legacyDir, confirm: true });
  rec.assert('重复导入幂等（duplicate=true）', runAgain.body?.duplicate === true, runAgain.body);
  rec.assert('重复导入不产生新批次', runAgain.body?.batchId === run.batchId, {
    first: run.batchId,
    second: runAgain.body?.batchId,
  });
  const batches = await expectStatus(rec, await h.api.get('/api/import/batches'), 200, 'GET /api/import/batches', {
    dependency: true,
  });
  rec.assert('导入批次列表有 1 条完成记录', (batches.batches ?? []).length === 1 && batches.batches[0].state === 'completed', batches.batches);

  for (const [name, hash] of Object.entries(legacyHashesBefore)) {
    rec.assert(`旧 JSON 未被修改: ${name}`, (await sha256File(path.join(legacyDir, name))) === hash, null);
  }
  for (const [absolute, hash] of Object.entries(mediaHashesBefore)) {
    rec.assert(`旧视频未被修改: ${path.basename(absolute)}`, (await sha256File(absolute)) === hash, null);
  }

  const db = h.db();
  try {
    const importedEpisodes = db.query('SELECT episode_number FROM episodes WHERE season_number = 1 ORDER BY episode_number');
    rec.assert(
      '导入创建第 9–12 集记录',
      [9, 10, 11, 12].every((episode) => importedEpisodes.some((row) => row.episode_number === episode)),
      importedEpisodes,
    );
    const claimed = db.query("SELECT path, sha256 FROM media_files WHERE verify_state = 'verified' AND task_id IS NULL");
    rec.assert('导入认领的媒体记录带可信哈希', claimed.length === 2, claimed);
    for (const row of claimed) {
      const expected = written.find((item) => item.absolute && path.basename(item.absolute) === path.basename(row.path));
      rec.assert(`导入媒体哈希正确: ${path.basename(row.path)}`, Boolean(expected) && row.sha256 === expected.sha256, row);
    }
    const mappingRows = db.count('import_mappings');
    rec.assert('导入映射可追溯', mappingRows >= 4, { mappingRows });
    rec.addEvidence('db', {
      batches: db.count('import_batches'),
      episodes: importedEpisodes,
      claimed,
      mappingRows,
      tasks: db.count('download_tasks'),
    });
  } finally {
    db.close();
  }
  rec.note('导入夹具模拟旧项目 JSON 结构；旧 JSON 与旧视频未变更，缺文件/缺哈希项进入待核对');
}

async function sliceVS09(rec, h) {
  const restoreDir = await mkdtemp(path.join(tmpdir(), 'drama-e2e-restore-'));
  let restoredServer = null;
  let restoredClient = null;
  try {
    const factsBefore = dbCounts(h.dataDir);
    const cookieBefore = h.api.cookie;
    const mediaRowsBefore = h.db();
    let mediaSnapshot;
    try {
      mediaSnapshot = mediaRowsBefore.query('SELECT path, sha256, size_bytes FROM media_files ORDER BY id');
      rec.addEvidence('sourceMediaRows', mediaSnapshot);
    } finally {
      mediaRowsBefore.close();
    }

    const backup = await expectStatus(rec, await h.api.post('/api/backup', { notes: 'e2e controlled' }), 200, 'POST /api/backup', {
      dependency: true,
    });
    const backupId = backup.backup?.id;
    const backupPath = backup.backup?.path;
    rec.assert('备份记录已创建', Number.isInteger(backupId) && typeof backupPath === 'string', backup.backup);
    rec.assert('备份包含数据库文件', (backup.backup?.fileCount ?? 0) >= 1, backup.backup);
    rec.assert('备份包含浏览器 profile 状态说明', typeof backup.backup?.includesBrowserProfile === 'boolean', backup.backup);
    const manifestRaw = await readFile(path.join(backupPath, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    rec.assert(
      'manifest schemaVersion 正确',
      manifest.schemaVersion === factsBefore.schema,
      { expected: factsBefore.schema, actual: manifest.schemaVersion },
    );
    rec.assert(
      'manifest 记录数据库快照哈希',
      typeof manifest.database?.sha256 === 'string' && manifest.database.sha256.length === 64,
      manifest.database,
    );
    rec.assert(
      'manifest 给出恢复步骤',
      (manifest.restore?.steps ?? []).some((step) => String(step).includes('restore-backup.mjs')),
      manifest.restore,
    );
    rec.addEvidence('manifest', {
      backupId,
      backupPath,
      files: (manifest.files ?? []).length,
      database: manifest.database,
      browserProfile: manifest.browserProfile,
      restoreSteps: manifest.restore?.steps,
    });

    const verify = await expectStatus(
      rec,
      await h.api.post(`/api/backups/${backupId}/verify`, {}),
      200,
      'POST /api/backups/:id/verify',
      { dependency: true },
    );
    rec.assert('备份校验通过', verify.ok === true, verify);
    rec.assert('校验覆盖数据库/profile 文件', Number(verify.checked ?? 0) >= 1, verify.checked);
    rec.assert('维护态已释放', backup.maintenance?.active !== true, backup.maintenance);
    const dbMaintenance = h.db();
    try {
      const state = dbMaintenance.get(
        'SELECT active, reason, started_at, updated_at FROM maintenance_state WHERE id = 1',
      );
      rec.assert('维护标记已恢复为 inactive', !state || state.active === 0, state);
      rec.addEvidence('db', {
        backups: dbMaintenance.count('backups'),
        maintenance: state,
      });
    } finally {
      dbMaintenance.close();
    }

    // Restore requires the source instance to be stopped (no two writers).
    await h.stop();
    const restoreResult = await runNodeScript([
      'scripts/restore-backup.mjs',
      '--backup',
      backupPath,
      '--data-dir',
      restoreDir,
    ]);
    rec.assert('恢复脚本退出码 0', restoreResult.code === 0, {
      code: restoreResult.code,
      stdout: restoreResult.stdout.slice(-3000),
      stderr: restoreResult.stderr.slice(-3000),
    });
    rec.assert('恢复输出 RESTORE_COMPLETED', restoreResult.stdout.includes('RESTORE_COMPLETED'), null);
    rec.assert('恢复输出 RESTORE_VERIFY_OK', restoreResult.stdout.includes('RESTORE_VERIFY_OK'), null);
    rec.assert(
      '恢复提示浏览器可能需重新授权',
      restoreResult.stdout.includes('BROWSER_REAUTH_REQUIRED') || restoreResult.stdout.includes('BROWSER_REAUTH_CHECK_REQUIRED'),
      null,
    );
    rec.assert('恢复数据库快照哈希一致', restoreResult.stdout.includes('databaseShaMatchesManifest: true'), null);

    const restoredFacts = dbCounts(restoreDir);
    rec.assert('恢复后 schema 版本一致', restoredFacts.schema === factsBefore.schema, {
      before: factsBefore.schema,
      after: restoredFacts.schema,
    });
    for (const key of ['admins', 'dramas', 'episodes', 'subscriptions', 'sources', 'mediaFiles', 'tasks', 'importBatches', 'backups']) {
      rec.assert(`恢复后 ${key} 数量一致`, restoredFacts[key] === factsBefore[key], {
        before: factsBefore[key],
        after: restoredFacts[key],
      });
    }
    const restoredDb = openDb(restoreDir);
    try {
      const mediaRowsAfter = restoredDb.query('SELECT path, sha256, size_bytes FROM media_files ORDER BY id');
      rec.assert('恢复后媒体记录逐行一致', JSON.stringify(mediaRowsAfter) === JSON.stringify(mediaSnapshot), {
        before: mediaSnapshot,
        after: mediaRowsAfter,
      });
      rec.addEvidence('restoredDb', restoredFacts);
      rec.addEvidence('restoredMediaRows', mediaRowsAfter);
    } finally {
      restoredDb.close();
    }

    // Boot a second instance on the restored directory and log in with the restored admin.
    restoredServer = await startServer({
      dataDir: restoreDir,
      mediaDir: h.mediaDir,
      downloadsDir: h.downloadsDir,
      legacyDir: h.legacyDir,
      port: await freePort(),
    });
    restoredClient = new ApiClient(restoredServer.baseUrl, cookieBefore);
    const restoredHealth = await expectStatus(
      rec,
      await restoredClient.get('/api/health'),
      200,
      '恢复实例 GET /api/health',
      { dependency: true },
    );
    rec.assert(
      '恢复实例 schemaVersion 正确',
      restoredHealth.schemaVersion === factsBefore.schema,
      { expected: factsBefore.schema, actual: restoredHealth.schemaVersion },
    );
    const restoredMe = await restoredClient.get('/api/auth/me');
    rec.assert(
      '恢复实例接受备份前的会话 Cookie（会话表已恢复）',
      restoredMe.status === 200,
      { status: restoredMe.status, body: restoredMe.body },
    );
    const restoredClient2 = new ApiClient(restoredServer.baseUrl);
    const restoredLogin = await expectStatus(
      rec,
      await restoredClient2.post('/api/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD }),
      200,
      '恢复实例管理员登录',
      { dependency: true },
    );
    rec.assert('恢复实例管理员用户名正确', restoredLogin.admin?.username === ADMIN_USER, restoredLogin.admin);
    const restoredLibrary = await expectStatus(
      rec,
      await restoredClient2.get('/api/library'),
      200,
      '恢复实例 GET /api/library',
      { dependency: true },
    );
    const restoredGroup = (restoredLibrary.groups ?? []).find((group) => group.title === DRAMA_TITLE);
    rec.assert('恢复实例库存包含剧集与文件', Boolean(restoredGroup), { groups: (restoredLibrary.groups ?? []).map((group) => group.title) });
    const restoredFiles = (restoredGroup?.seasons ?? []).flatMap((season) => season.episodes ?? []).flatMap((episode) => episode.mediaFiles ?? []);
    rec.assert('恢复实例媒体文件数量与源一致', restoredFiles.length === mediaSnapshot.length, {
      before: mediaSnapshot.length,
      after: restoredFiles.length,
    });
    for (const file of restoredFiles) {
      rec.assert(
        `恢复实例媒体文件可读取: ${file.path}`,
        Boolean(file.absolutePath) && existsSync(file.absolutePath),
        file.path,
      );
      rec.assert(
        `恢复实例媒体哈希一致: ${file.path}`,
        (await sha256File(file.absolutePath)) === file.sha256,
        file.path,
      );
    }
    const restoredSettings = await expectStatus(
      rec,
      await restoredClient2.get('/api/settings'),
      200,
      '恢复实例 GET /api/settings',
      { dependency: true },
    );
    rec.assert('恢复实例设置可用', restoredSettings.timezone === 'Asia/Shanghai', restoredSettings.timezone);
    rec.note('恢复实例与源实例从未同时运行；跨架构/真实 NAS 恢复仍需原生平台验收');
  } finally {
    if (restoredServer) await stopChild(restoredServer);
    if (!KEEP_DATA) await rm(restoreDir, { recursive: true, force: true });
    if (KEEP_DATA) rec.note(`恢复目录保留: ${restoreDir}`);
  }
}

/* ------------------------------------------------------------------ */
/* Running the slices                                                  */
/* ------------------------------------------------------------------ */

const SLICES = [
  { id: 'VS01', title: '首次部署、管理员、设置与存储诊断', run: sliceVS01 },
  { id: 'VS02', title: 'Telegram 授权与频道来源', run: sliceVS02 },
  { id: 'VS03', title: '建剧、规则预览与人工确认', run: sliceVS03 },
  { id: 'VS04', title: '手动下载一集并安全入库', run: sliceVS04 },
  { id: 'VS05', title: '订阅自动补集与暂停', run: sliceVS05 },
  { id: 'VS06', title: '下载中断、取消与恢复', run: sliceVS06 },
  { id: 'VS07', title: '存储故障与同名冲突恢复', run: sliceVS07 },
  { id: 'VS08', title: '旧项目导入（dry-run/幂等/待核对）', run: sliceVS08 },
  { id: 'VS09', title: '备份、校验与空目录恢复', run: sliceVS09 },
];

async function runNodeScript(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
  });
}

/**
 * Builds the SPA into `public/` (the server's default staticDir) so the
 * production-mode frontend can be verified over plain HTTP. Uses the local vite
 * binary directly: no shell, no extra npm invocation.
 */
async function ensureWebBuild() {
  const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const publicIndex = path.join(REPO_ROOT, 'public', 'index.html');
  if (!existsSync(viteBin)) {
    return {
      action: 'skipped',
      reason: '未找到 node_modules/vite/bin/vite.js（请先 npm ci）',
      publicIndexExists: existsSync(publicIndex),
    };
  }
  const started = Date.now();
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [viteBin, 'build'], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
    return {
      action: 'vite build (npm run build:web)',
      code: result.code,
      durationMs: Date.now() - started,
      publicIndexExists: existsSync(publicIndex),
      stdoutTail: result.stdout.slice(-1200),
      stderrTail: result.stderr.slice(-1200),
    };
  } catch (error) {
    return {
      action: 'vite build (npm run build:web)',
      code: -1,
      error: error.message,
      durationMs: Date.now() - started,
      publicIndexExists: existsSync(publicIndex),
    };
  }
}

function renderSliceMarkdown(result) {
  const passed = result.assertions.filter((item) => item.ok).length;
  const lines = [
    `# ${result.id}: ${result.title}`,
    '',
    `- 运行: \`${RUN_ID}\``,
    `- 状态: **${result.status}**`,
    `- 证据等级: 受控应用 E2E（真实服务器进程 + 真实 SQLite + 真实文件系统 + mock Telegram）`,
    `- 时间: ${result.startedAt} → ${result.finishedAt}（${result.durationMs}ms）`,
    `- 断言: ${passed}/${result.assertions.length}`,
    '',
  ];
  if (result.blockedBy) lines.push(`- 阻塞依赖: ${result.blockedBy}`, '');
  if (result.error) {
    lines.push('## 失败信息', '', '```', String(result.error.message ?? result.error), '```', '');
  }
  lines.push('## 断言', '');
  for (const item of result.assertions) {
    lines.push(`- ${item.ok ? '✅' : '❌'} ${item.name}`);
    if (!item.ok && item.detail !== null && item.detail !== undefined) {
      lines.push('', '  ```json', `  ${truncate(item.detail, 1200).replace(/\n/g, '\n  ')}`, '  ```');
    }
  }
  if (Object.keys(result.evidence ?? {}).length > 0) {
    lines.push('', '## 证据（HTTP/DB/文件事实）', '', '```json', truncate(result.evidence, 12_000), '```');
  }
  if ((result.notes ?? []).length > 0) {
    lines.push('', '## 说明', '');
    for (const note of result.notes) lines.push(`- ${note}`);
  }
  if ((result.notCovered ?? []).length > 0) {
    lines.push('', '## 本片未验证（不能据此声明通过）', '');
    for (const item of result.notCovered) lines.push(`- ${item}`);
  }
  if ((result.requests ?? []).length > 0) {
    lines.push('', '## 请求轨迹', '');
    for (const request of result.requests) {
      lines.push(`- ${request.method} ${request.path} → ${request.status}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function writeSliceArtifacts(result) {
  const dir = path.join(ARTIFACT_ROOT, result.id, RUN_ID);
  await mkdir(dir, { recursive: true });
  const reportPath = path.join(dir, 'report.json');
  const summaryPath = path.join(dir, 'summary.md');
  await writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  await writeFile(summaryPath, renderSliceMarkdown(result), 'utf8');
  return { reportPath, summaryPath };
}

function sqliteVersion() {
  try {
    const db = new DatabaseSync(':memory:');
    const row = db.prepare('SELECT sqlite_version() AS version').get();
    db.close();
    return row?.version ?? null;
  } catch {
    return null;
  }
}

async function main() {
  await mkdir(ARTIFACT_ROOT, { recursive: true });
  // Build the SPA first so production-mode frontend checks are real (the server
  // serves public/ from the repository root by default).
  WEB_BUILD = await ensureWebBuild();
  if (WEB_BUILD.action !== 'skipped') {
    const label = WEB_BUILD.code === 0 ? 'OK' : `FAILED(code=${WEB_BUILD.code})`;
    console.log(`[web] vite build: ${label} (${WEB_BUILD.durationMs}ms)`);
  }
  const dataDir = await mkdtemp(path.join(tmpdir(), 'drama-e2e-'));
  const mediaDir = path.join(dataDir, 'media');
  const downloadsDir = path.join(dataDir, 'downloads');
  await mkdir(mediaDir, { recursive: true });
  await mkdir(downloadsDir, { recursive: true });
  const fixtures = await prepareMockTelegram(dataDir);
  const harness = new Harness({
    dataDir,
    mediaDir,
    downloadsDir,
    legacyDir: path.join(dataDir, 'legacy-fixture'),
  });
  harness.fixtures = fixtures;

  const results = [];
  let fatalError = null;
  const serverLogs = [];
  try {
    await harness.start();
    for (const slice of SLICES) {
      const recorder = new SliceRecorder(slice.id, slice.title, harness.requestCount());
      const startedAt = new Date().toISOString();
      const started = Date.now();
      let status = 'passed';
      let error = null;
      let blockedBy = null;
      try {
        await slice.run(recorder, harness);
      } catch (caught) {
        if (caught instanceof BlockedDependencyError) {
          status = 'blocked-dependency';
          blockedBy = caught.message;
        } else {
          status = 'failed';
          error = {
            name: caught?.name ?? 'Error',
            message: caught?.message ?? String(caught),
            stack: String(caught?.stack ?? '').split('\n').slice(0, 12).join('\n'),
          };
        }
      }
      const finishedAt = new Date().toISOString();
      const sliceRequests = REQUEST_LOG.slice(recorder.requestStart);
      const cappedRequests =
        sliceRequests.length <= 120
          ? sliceRequests
          : [
              ...sliceRequests.slice(0, 60),
              {
                method: '…',
                path: `（省略 ${sliceRequests.length - 120} 条重复请求）`,
                status: 0,
                at: finishedAt,
              },
              ...sliceRequests.slice(-60),
            ];
      const result = {
        id: slice.id,
        title: slice.title,
        status,
        blockedBy,
        error,
        evidenceLevel: 'controlled-app-e2e',
        notCovered: NOT_COVERED,
        startedAt,
        finishedAt,
        durationMs: Date.now() - started,
        assertions: recorder.assertions,
        evidence: recorder.evidence,
        notes: recorder.notes,
        requests: cappedRequests,
        artifacts: {},
      };
      const artifacts = await writeSliceArtifacts(result);
      result.artifacts = artifacts;
      results.push(result);
      const passed = result.assertions.filter((item) => item.ok).length;
      const marker = status === 'passed' ? 'PASS' : status === 'blocked-dependency' ? 'BLOCKED' : 'FAIL';
      console.log(
        `[${marker}] ${slice.id} ${slice.title} — ${passed}/${result.assertions.length} 断言 (${result.durationMs}ms)`,
      );
      if (result.error) console.log(`         ${result.error.message.split('\n')[0]}`);
      if (blockedBy) console.log(`         ${blockedBy}`);
    }
  } catch (caught) {
    fatalError = {
      name: caught?.name ?? 'Error',
      message: caught?.message ?? String(caught),
      stack: String(caught?.stack ?? '').split('\n').slice(0, 12).join('\n'),
    };
    console.error(`FATAL: ${fatalError.message}`);
  } finally {
    if (harness.server) serverLogs.push(harness.server.logTail());
    await harness.stop();
    if (!KEEP_DATA) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    } else {
      NOTE_LOG.push(`临时数据目录保留: ${dataDir}`);
    }
  }

  const finishedAt = new Date().toISOString();
  const counts = { passed: 0, failed: 0, blocked: 0 };
  for (const result of results) {
    if (result.status === 'passed') counts.passed += 1;
    else if (result.status === 'blocked-dependency') counts.blocked += 1;
    else counts.failed += 1;
  }
  let appVersion = null;
  try {
    appVersion = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    appVersion = null;
  }
  const vs01Evidence = results.find((result) => result.id === 'VS01')?.evidence ?? {};
  const observedSchemaVersion = vs01Evidence.health?.schemaVersion ?? vs01Evidence.db?.schema ?? null;
  const summary = {
    runner: 'scripts/e2e-controlled.mjs',
    runId: RUN_ID,
    appRevision: {
      appVersion,
      source: 'working tree (本仓库不做 git 提交；以 package.json version + runId + schemaVersion 标识本次证据)',
      entrypoint: 'server/src/index.ts',
      schemaVersion: observedSchemaVersion,
    },
    startedAt: RUN_STARTED_AT,
    finishedAt,
    evidenceLevel: 'controlled-app-e2e',
    disclaimer:
      '受控应用 E2E：真实服务器进程/HTTP/SQLite/文件系统 + mock Telegram。不证明真实 Telegram Web 扫码授权、真实 NAS 共享语义、ARM64 原生运行、大文件内存占用或 Docker 构建/运行；这些仍为待验收。',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sqlite: sqliteVersion(),
      adapter: 'mock (TELEGRAM_ADAPTER=mock / APP_ADAPTER=mock)',
      workerEnabled: true,
      schemaVersion: observedSchemaVersion,
      frontend: WEB_BUILD,
    },
    server: {
      mode: 'child process: node server/src/index.ts',
      port: harness.lastPort,
      dataDir: KEEP_DATA ? dataDir : '<temporary, removed>',
      mediaDir: KEEP_DATA ? mediaDir : '<temporary, removed>',
      staticDir: path.join(REPO_ROOT, 'public'),
      workerConcurrency: 1,
    },
    statuses: {
      passed: counts.passed,
      failed: counts.failed,
      blockedDependency: counts.blocked,
      total: results.length,
    },
    legend: {
      passed: '该片全部受控断言通过（受控证据，不等于真实接入/原生平台验收）',
      failed: '该片有断言失败，需修复后重跑',
      'blocked-dependency': '该片依赖的路由尚未实现（404），未伪造通过',
    },
    slices: results.map((result) => ({
      id: result.id,
      title: result.title,
      status: result.status,
      evidenceLevel: result.evidenceLevel,
      blockedBy: result.blockedBy,
      error: result.error?.message ?? null,
      assertions: {
        total: result.assertions.length,
        passed: result.assertions.filter((item) => item.ok).length,
      },
      artifacts: result.artifacts,
      durationMs: result.durationMs,
      notCovered: result.notCovered,
    })),
    notCovered: NOT_COVERED,
    fatalError,
    notes: NOTE_LOG,
    serverLogTail: counts.failed > 0 || fatalError ? serverLogs.join('\n').slice(-8000) : null,
  };
  const summaryPath = path.join(ARTIFACT_ROOT, 'summary.json');
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  console.log('');
  console.log(
    `E2E ${RUN_ID}: passed=${counts.passed} failed=${counts.failed} blocked=${counts.blocked} / ${results.length}`,
  );
  console.log(`合计报告: ${path.relative(REPO_ROOT, summaryPath)}`);
  if (counts.failed > 0 || fatalError) {
    console.log('结果: 存在失败片，退出码 1（详见报告）');
    process.exitCode = 1;
  } else if (counts.blocked > 0) {
    console.log('结果: 存在依赖未就绪的任务片，已标记 blocked-dependency（退出码 0，待依赖实现后重跑）');
  } else {
    console.log('结果: 受控应用 E2E 全部通过（真实接入/原生平台仍待验收）');
  }
}

await main();

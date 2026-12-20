#!/usr/bin/env node
/**
 * Performance baseline harness — telegram-drama-tracker.
 *
 * One command, one JSON: cold start, authenticated HTTP latency, raw SQLite
 * micro-benchmarks, write throughput and static-asset delivery for one target
 * checkout. The same command run against an optimized checkout produces the
 * same schema, so two files can be diffed field by field.
 *
 *   node tools/perf/bench.mjs --target <项目目录> --out <json路径> [--port 8791]
 *
 * Everything the run writes stays inside <target>/data/.perf-bench/<runId>/ and
 * is deleted afterwards (see README for the exact fixture mutations). The
 * target's own data/app.db is only ever read, never opened as a database.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { cpus, hostname, release, totalmem } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 'perf-bench/1';
const HARNESS_VERSION = '1.0.0';

/* ------------------------------------------------------------------ args */

function parseArgs(argv) {
  const opts = {
    target: null,
    out: null,
    db: null,
    port: null,
    label: null,
    rounds: 3,
    warmup: 5,
    samples: 30,
    warmIterations: 10,
    writeRows: 2000,
    coldRounds: 5,
    acceptEncoding: 'br',
    copyMode: 'reflink',
    only: ['cold', 'http', 'db', 'write', 'static'],
    timeoutMs: 240_000,
    keepScratch: false,
    hashDb: true,
    warmSchema: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`缺少参数值: ${arg}`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--target': opts.target = next(); break;
      case '--out': opts.out = next(); break;
      case '--db': opts.db = next(); break;
      case '--port': opts.port = Number(next()); break;
      case '--label': opts.label = next(); break;
      case '--rounds': opts.rounds = Number(next()); break;
      case '--warmup': opts.warmup = Number(next()); break;
      case '--samples': opts.samples = Number(next()); break;
      case '--warm-iterations': opts.warmIterations = Number(next()); break;
      case '--write-rows': opts.writeRows = Number(next()); break;
      case '--cold-rounds': opts.coldRounds = Number(next()); break;
      case '--accept-encoding': opts.acceptEncoding = next(); break;
      case '--copy-mode': opts.copyMode = next(); break;
      case '--timeout-ms': opts.timeoutMs = Number(next()); break;
      case '--only': opts.only = next().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--keep-scratch': opts.keepScratch = true; break;
      case '--no-db-hash': opts.hashDb = false; break;
      case '--no-warm-schema': opts.warmSchema = false; break;
      case '--help':
      case '-h':
        process.stdout.write(helpText());
        process.exit(0);
      // eslint-disable-next-line no-fallthrough
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!opts.target) throw new Error('必须提供 --target <项目目录>');
  if (!opts.out) throw new Error('必须提供 --out <json路径>');
  if (!Number.isInteger(opts.rounds) || opts.rounds < 1) throw new Error('--rounds 必须是正整数');
  return opts;
}

function helpText() {
  return `用法: node tools/perf/bench.mjs --target <项目目录> --out <json路径> [选项]

  --target <dir>         被测项目目录（含 server/src/index.ts、data/app.db）
  --out <file>           结果 JSON 路径
  --db <file>            改用指定 db 文件作为数据源（默认 <target>/data/app.db）。
                         跨 checkout 对比时用它锁住同一份数据，避免数据集漂移。
  --port <n>             固定端口；省略则在 8801-8899 里自动挑空闲端口
  --label <str>          写进 JSON 的标签（例：baseline / optimized）
  --rounds <n>           每个测量组的轮数（默认 3）
  --samples <n>          每轮每端点采样数（默认 30）
  --warmup <n>           每端点每轮预热次数（默认 5）
  --warm-iterations <n>  DB 查询每轮热跑次数（默认 10）
  --write-rows <n>       写吞吐每组行数（默认 2000）
  --cold-rounds <n>      冷启动计轮数（默认 5；另外先跑 1 次预热并单独记为 primerMs）
  --accept-encoding <s>  HTTP 测量的 Accept-Encoding（默认 br）
  --copy-mode <mode>     reflink | copy（默认 reflink，btrfs 上为 CoW 秒级复制）
  --only <list>          cold,http,db,write,static 的子集
  --timeout-ms <n>       单次启动/请求超时（默认 240000）
  --keep-scratch         保留 <target>/data/.perf-bench 下的临时目录（排障用）
  --no-db-hash           跳过源 db 的前后 sha256（省 30-60s，仅调试用）
  --no-warm-schema       跳过"先用被测代码把副本迁移到最新 schema"的步骤（默认开启）
`;
}

/* ----------------------------------------------------------------- utils */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nowIso() {
  return new Date().toISOString();
}

function utcStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Nearest-rank percentile (p in 0..100). */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank - 1, 0), sorted.length - 1)];
}

function round(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function stats(values, digits = 2) {
  return {
    samples: values.length,
    min: round(Math.min(...values), digits),
    p50: round(percentile(values, 50), digits),
    p95: round(percentile(values, 95), digits),
    max: round(Math.max(...values), digits),
    mean: round(mean(values), digits),
  };
}

/**
 * Stability of a repeated measurement group. `high` keys off the per-round
 * percentiles, not the raw sample CV: this box has a shared slow disk and other
 * tenants, so single-request stalls inflate CV even when p50 is rock steady.
 * A group counts as noisy when round p50 spread >1.2x or round p95 spread >1.5x.
 */
function varianceOf(roundMedians, samples, roundP95s = []) {
  const valid = roundMedians.filter((v) => typeof v === 'number');
  const max = valid.length > 0 ? Math.max(...valid) : null;
  const min = valid.length > 0 ? Math.min(...valid) : null;
  const m = mean(samples);
  const sd = samples.length > 1
    ? Math.sqrt(samples.reduce((sum, v) => sum + (v - m) ** 2, 0) / (samples.length - 1))
    : 0;
  const ratio = max && min ? round(max / min, 3) : null;
  const p95Valid = roundP95s.filter((v) => typeof v === 'number');
  const p95Spread = p95Valid.length > 0 && Math.min(...p95Valid) > 0
    ? round(Math.max(...p95Valid) / Math.min(...p95Valid), 3)
    : null;
  return {
    roundP50: valid.map((v) => round(v)),
    roundP50Spread: ratio,
    roundP95: p95Valid.map((v) => round(v)),
    roundP95Spread: p95Spread,
    cv: mean(samples) ? round(sd / mean(samples), 4) : null,
    // 亚毫秒级测量（0.03ms vs 0.05ms）的比值没有意义，加 1ms 绝对量护栏。
    // p95 只由每轮 30 个样本里最大的 2 个决定，本身就不稳，所以阈值放到 3x。
    high: Boolean(
      (ratio !== null && ratio > 1.2 && (max ?? 0) > 1) || (p95Spread !== null && p95Spread > 3),
    ),
  };
}

function loadAverage() {
  try {
    const [one, five, fifteen] = readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    return { one: Number(one), five: Number(five), fifteen: Number(fifteen) };
  } catch {
    return null;
  }
}

function fileSha256(file) {
  const hash = createHash('sha256');
  const buffer = readFileSync(file);
  hash.update(buffer);
  return hash.digest('hex');
}

function runSync(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', ...options });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

/* ------------------------------------------------------------- DB helpers */

function openDb(dbPath, { readOnly = false } = {}) {
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function tableCount(db, table) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } catch {
    return null;
  }
}

/**
 * Copy one SQLite database (plus a live -wal sibling if present). On btrfs
 * `cp --reflink=auto` gives a CoW copy in milliseconds, so seven fresh database
 * files per run do not turn into hundreds of MB of writeback.
 */
function copyDatabase(src, dst, copyMode) {
  mkdirSync(path.dirname(dst), { recursive: true });
  const started = performance.now();
  let mode = copyMode;
  if (copyMode === 'reflink') {
    const result = runSync('cp', ['--reflink=auto', '--', src, dst]);
    if (!result.ok) {
      copyFileSync(src, dst);
      mode = 'copy-fallback';
    }
  } else {
    copyFileSync(src, dst);
  }
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${src}${suffix}`)) copyFileSync(`${src}${suffix}`, `${dst}${suffix}`);
  }
  return { ms: round(performance.now() - started), mode, bytes: statSync(dst).size };
}

const SESSION_COOKIE = 'drama_session';

/** Convert a raw session token into the row the app looks up. */
function insertSession(db, token) {
  let admin = db.prepare('SELECT id FROM admins ORDER BY id LIMIT 1').get();
  if (!admin) {
    db.prepare(
      'INSERT INTO admins (id, username, password_hash, password_salt, created_at) VALUES (1, ?, ?, ?, ?)',
    ).run('perf', '0'.repeat(128), '0'.repeat(32), nowIso());
    admin = { id: 1 };
  }
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO admin_sessions (token_hash, admin_id, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    createHash('sha256').update(token).digest('hex'),
    Number(admin.id),
    nowIso(),
    expiresAt,
    nowIso(),
  );
  return { adminId: Number(admin.id), expiresAt };
}

/**
 * Drop the single-instance lock row in the copy. The copied database may carry a
 * *live* lock from the checkout's running server (same host, live PID), which
 * makes `acquireInstanceLock()` refuse to start — a benchmark fixture must boot
 * on its own copy, so the runtime liveness fact is normalized away here.
 */
function clearInstanceLock(db) {
  try {
    db.exec('DELETE FROM instance_lock');
  } catch {
    /* older schema without the table: nothing to clear */
  }
}

/** Point storage settings at scratch dirs so the app never probes the real NAS path. */
function retargetStorageSettings(db, scratchRoot) {
  const upsert = db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const mediaDir = path.join(scratchRoot, 'media');
  const downloadsDir = path.join(scratchRoot, 'downloads');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  const previous = {};
  for (const key of ['mediaDir', 'downloadsDir']) {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    previous[key] = row?.value ?? null;
  }
  upsert.run('mediaDir', mediaDir, nowIso());
  upsert.run('downloadsDir', downloadsDir, nowIso());
  return { mediaDir, downloadsDir, previous };
}

/**
 * Build a throw-away data directory: fresh database copy, a known admin session
 * and storage settings redirected into the scratch tree.
 */
function prepareDataDir({ sourceDb, dir, token, copyMode, retargetStorage }) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'app.db');
  const copy = copyDatabase(sourceDb, dbPath, copyMode);
  const db = openDb(dbPath);
  let session;
  let storage = null;
  try {
    clearInstanceLock(db);
    session = insertSession(db, token);
    if (retargetStorage) storage = retargetStorageSettings(db, dir);
  } finally {
    db.close();
  }
  return { dir, dbPath, copy, session, storage };
}

/* ----------------------------------------------------------- HTTP helpers */

function pickFreePort(start = 8801, end = 8899) {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      if (port > end) {
        reject(new Error(`端口区间 ${start}-${end} 全部被占用`));
        return;
      }
      const server = net.createServer();
      server.once('error', () => tryPort(port + 1));
      server.once('listening', () => server.close(() => resolve(port)));
      server.listen(port, '127.0.0.1');
    };
    tryPort(start);
  });
}

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`端口 ${port} 已被占用`)));
    server.once('listening', () => server.close(() => resolve()));
    server.listen(port, '127.0.0.1');
  });
}

async function startServer({ target, dataDir, port, logFile, extraEnv = {} }) {
  const env = {
    ...process.env,
    APP_PORT: String(port),
    APP_DATA_DIR: dataDir,
    TELEGRAM_ADAPTER: 'mock',
    APP_WORKER_ENABLED: '0',
    APP_HOST: '127.0.0.1',
    APP_LOG_LEVEL: 'warn',
    ...extraEnv,
  };
  const startedAt = performance.now();
  const child = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: target,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  let bytes = 0;
  const collect = (buf) => {
    bytes += buf.length;
    if (bytes <= 4 * 1024 * 1024) chunks.push(buf);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', () => {
    writeFileSync(logFile, Buffer.concat(chunks));
  });
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal, at: performance.now() }));
  });
  return { child, startedAt, exitPromise, logFile, getLogBytes: () => bytes };
}

async function waitForHealth({ port, server, timeoutMs }) {
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = performance.now() + timeoutMs;
  let lastError = null;
  while (performance.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`服务提前退出 code=${server.child.exitCode}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        await response.arrayBuffer();
        return performance.now();
      }
      lastError = new Error(`/api/health -> ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(20);
  }
  throw new Error(`等待 /api/health 超时 (${timeoutMs}ms): ${lastError?.message ?? 'unknown'}`);
}

/**
 * SIGTERM first; the app's own graceful path can sit on its 20s watchdog when a
 * subsystem refuses to close, which is irrelevant to every metric here, so we
 * escalate to SIGKILL after 5s and record which path was taken.
 */
async function stopServer(server, timeoutMs = 5_000) {
  if (!server || server.child.exitCode !== null) return { alreadyExited: true, killed: false };
  const startedAt = performance.now();
  server.child.kill('SIGTERM');
  const timedOut = await Promise.race([
    server.exitPromise.then(() => false),
    sleep(timeoutMs).then(() => true),
  ]);
  if (timedOut) {
    server.child.kill('SIGKILL');
    await Promise.race([server.exitPromise, sleep(5000)]);
    return { alreadyExited: false, killed: true, gracefulMs: round(performance.now() - startedAt), code: server.child.exitCode };
  }
  return { alreadyExited: false, killed: false, gracefulMs: round(performance.now() - startedAt), code: server.child.exitCode };
}

async function httpGet(url, { cookie, acceptEncoding, timeoutMs = 120_000 }) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (acceptEncoding) headers['accept-encoding'] = acceptEncoding;
  const started = performance.now();
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  const body = Buffer.from(await response.arrayBuffer());
  const elapsed = performance.now() - started;
  return {
    ms: elapsed,
    status: response.status,
    bytes: body.length,
    contentLength: Number(response.headers.get('content-length') ?? '0') || null,
    contentEncoding: response.headers.get('content-encoding'),
    body,
  };
}

/* -------------------------------------------------------------- the runs */

/**
 * One boot: fresh data dir (new database copy + fresh admin session), spawn,
 * wait for the first 200 from /api/health, stop.
 */
async function coldBoot({ target, sourceDb, scratchRoot, port, opts, tag }) {
  const dataDir = path.join(scratchRoot, tag);
  const token = randomBytes(32).toString('base64url');
  const logFile = path.join(scratchRoot, `${tag}.log`);
  const prepareStarted = performance.now();
  const fixture = prepareDataDir({
    sourceDb,
    dir: dataDir,
    token,
    copyMode: opts.copyMode,
    retargetStorage: true,
  });
  const prepareMs = performance.now() - prepareStarted;
  const server = await startServer({ target, dataDir, port, logFile });
  let healthAt = null;
  let error = null;
  try {
    healthAt = await waitForHealth({ port, server, timeoutMs: opts.timeoutMs });
  } catch (failure) {
    error = failure.message;
  }
  const stop = await stopServer(server);
  const cleanupStarted = performance.now();
  rmSync(dataDir, { recursive: true, force: true });
  const cleanupMs = performance.now() - cleanupStarted;
  const result = {
    prepareMs: round(prepareMs),
    cleanupMs: round(cleanupMs),
    readyMs: healthAt === null ? null : round(healthAt - server.startedAt),
    error,
    dbCopyMs: fixture.copy.ms,
    copyMode: fixture.copy.mode,
    logBytes: server.getLogBytes(),
    stop,
  };
  return result;
}

async function measureColdStart({ opts, target, sourceDb, scratchRoot, port }) {
  // The first spawn of a run also pays for a cold module cache (this NAS serves
  // ~0.8 MB/s on a cold read), which would swamp the app's own startup cost and
  // make baseline/optimized runs incomparable. One discarded primer brings the
  // page cache into the same state for every measured round.
  const primer = await coldBoot({ target, sourceDb, scratchRoot, port, opts, tag: 'cold-primer' });
  const runs = [];
  for (let i = 0; i < opts.coldRounds; i += 1) {
    const run = await coldBoot({ target, sourceDb, scratchRoot, port, opts, tag: `cold-${i + 1}` });
    runs.push({ round: i + 1, ...run });
    if (run.error) break;
    await sleep(150);
  }
  const samples = runs.map((run) => run.readyMs).filter((value) => typeof value === 'number');
  return {
    definition:
      'spawn(node server/src/index.ts) 到 /api/health 首次返回 200 的毫秒数；每轮使用全新的 data 目录 + 全新 db 副本。primerMs 是预热页缓存的那一次（不计入统计）',
    primerMs: primer.readyMs,
    primerError: primer.error,
    runs,
    readyMs: stats(samples),
    medianMs: round(median(samples)),
    variance: varianceOf(samples, samples),
    errorCount: runs.filter((run) => run.error).length,
  };
}

/**
 * Bring the measured database to the target's own schema before any timing
 * starts. An optimized checkout usually adds a migration (e.g. a new index);
 * without this step every fresh copy would pay that migration inside the cold
 * start and inside every DB round, which is a schema difference, not a
 * performance difference. One throw-away boot applies it once; the migrated
 * file becomes the source for all measured copies.
 */
function versionsOf(file) {
  const db = openDb(file, { readOnly: true });
  try {
    return db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

async function warmSchemaCopy({ target, sourceDb, scratchRoot, port, opts }) {
  const dir = path.join(scratchRoot, 'schema');
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'app.db');
  const copy = copyDatabase(sourceDb, dbPath, opts.copyMode);
  // Read the "before" versions from the copy, never from the source: opening a
  // WAL database read-only still creates its -shm sibling, and the source file
  // must stay untouched.
  const before = versionsOf(dbPath);
  const server = await startServer({ target, dataDir: dir, port, logFile: path.join(scratchRoot, 'schema.log') });
  let bootMs = null;
  let error = null;
  try {
    const healthAt = await waitForHealth({ port, server, timeoutMs: opts.timeoutMs });
    bootMs = round(healthAt - server.startedAt);
  } catch (failure) {
    error = failure.message;
  }
  await stopServer(server);

  const after = versionsOf(dbPath);
  return {
    dbPath,
    copy,
    bootMs,
    error,
    schemaBefore: before.at(-1) ?? null,
    schemaAfter: after.at(-1) ?? null,
    applied: after.filter((version) => !before.includes(version)),
  };
}

function buildEndpoints(db) {
  const drama = db.prepare('SELECT id FROM dramas ORDER BY id LIMIT 1').get();
  const task = db.prepare('SELECT id FROM download_tasks ORDER BY id DESC LIMIT 1').get();
  const candidates = db.prepare(
    'SELECT drama_id, source_id, episode_number FROM candidates WHERE episode_number IS NOT NULL ORDER BY id DESC LIMIT 1',
  ).get();
  const endpoints = [
    { id: 'home_summary', path: '/api/home/summary' },
    { id: 'dramas', path: '/api/dramas' },
    { id: 'library', path: '/api/library' },
    { id: 'tasks', path: '/api/tasks' },
    { id: 'sources', path: '/api/sources' },
    { id: 'settings', path: '/api/settings' },
    {
      id: 'events_recent_limit_100',
      path: '/api/events/recent?limit=100',
      note: '/api/events?limit=100 是 SSE 流（reply.hijack），不能当请求/响应端点计时；这里用同一数据源的 REST 版本',
    },
    { id: 'watchdog_summary', path: '/api/watchdog/summary' },
  ];
  if (drama) endpoints.push({ id: 'drama_detail', path: `/api/dramas/${drama.id}` });
  if (drama) endpoints.push({ id: 'drama_candidates', path: `/api/dramas/${drama.id}/candidates` });
  if (drama) endpoints.push({ id: 'drama_episodes', path: `/api/dramas/${drama.id}/episodes` });
  if (task) endpoints.push({ id: 'task_detail', path: `/api/tasks/${task.id}` });
  return { endpoints, ids: { drama: drama?.id ?? null, task: task?.id ?? null, candidate: candidates ?? null } };
}

async function measureHttp({ opts, target, sourceDb, scratchRoot, port }) {
  const results = { endpoints: [], skipped: [], ids: null };
  const dataDir = path.join(scratchRoot, 'http');
  const token = randomBytes(32).toString('base64url');
  const logFile = path.join(scratchRoot, 'http.log');
  const fixture = prepareDataDir({
    sourceDb,
    dir: dataDir,
    token,
    copyMode: opts.copyMode,
    retargetStorage: true,
  });
  const server = await startServer({ target, dataDir, port, logFile });
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}`;
  try {
    await waitForHealth({ port, server, timeoutMs: opts.timeoutMs });
    const db = openDb(path.join(dataDir, 'app.db'), { readOnly: true });
    const { endpoints, ids } = buildEndpoints(db);
    db.close();
    results.ids = ids;

    const base = `http://127.0.0.1:${port}`;
    // Round-major ordering: every endpoint contributes one sample per pass, so a
    // 2s stall from another tenant smears across all endpoints instead of wiping
    // out one endpoint's whole round. Warmup happens once per endpoint, before
    // the measured rounds.
    const state = new Map(
      endpoints.map((endpoint) => [
        endpoint.id,
        {
          endpoint,
          url: `${base}${endpoint.path}`,
          allSamples: [],
          perRound: [],
          status: null,
          bytes: 0,
          encodedBytes: null,
          contentEncoding: null,
          failure: null,
        },
      ]),
    );
    for (const entry of state.values()) {
      try {
        for (let w = 0; w < opts.warmup; w += 1) {
          await httpGet(entry.url, { cookie, acceptEncoding: opts.acceptEncoding });
        }
      } catch (error) {
        entry.failure = `warmup failed: ${error.message}`;
      }
    }
    for (let r = 0; r < opts.rounds; r += 1) {
      for (const entry of state.values()) {
        if (entry.failure) continue;
        const samples = [];
        for (let s = 0; s < opts.samples; s += 1) {
          try {
            const response = await httpGet(entry.url, { cookie, acceptEncoding: opts.acceptEncoding });
            samples.push(response.ms);
            entry.status = response.status;
            entry.bytes = response.bytes;
            entry.encodedBytes = response.contentLength;
            entry.contentEncoding = response.contentEncoding;
          } catch (error) {
            entry.failure = error.message;
            break;
          }
          await sleep(2);
        }
        entry.allSamples.push(...samples);
        entry.perRound.push({
          round: r + 1,
          samples: samples.length,
          p50: samples.length > 0 ? round(percentile(samples, 50)) : null,
          p95: samples.length > 0 ? round(percentile(samples, 95)) : null,
          max: samples.length > 0 ? round(Math.max(...samples)) : null,
        });
      }
    }
    for (const entry of state.values()) {
      const { perRound, allSamples } = entry;
      results.endpoints.push({
        id: entry.endpoint.id,
        path: entry.endpoint.path,
        note: entry.endpoint.note ?? null,
        status: entry.status,
        contentEncoding: entry.contentEncoding,
        bodyBytesDecoded: entry.bytes,
        bodyBytesEncoded: entry.encodedBytes,
        warmup: opts.warmup,
        samplesPerRound: opts.samples,
        rounds: perRound,
        p50: allSamples.length > 0 ? round(percentile(allSamples, 50)) : null,
        p95: allSamples.length > 0 ? round(percentile(allSamples, 95)) : null,
        max: allSamples.length > 0 ? round(Math.max(...allSamples)) : null,
        mean: allSamples.length > 0 ? round(mean(allSamples)) : null,
        samples: allSamples.length,
        variance: varianceOf(
          perRound.map((roundEntry) => roundEntry.p50),
          allSamples,
          perRound.map((roundEntry) => roundEntry.p95),
        ),
        failure: entry.failure,
      });
    }

    // Documented-but-not-measurable endpoints: probe once and record what happens.
    for (const probe of [
      { id: 'events_sse', path: '/api/events?limit=100', reason: 'SSE 流（reply.hijack + text/event-stream），不会按请求/响应结束，无法计入延迟分布' },
      { id: 'scan_plan', path: '/api/scan-plan', reason: '路由不存在（server/src/routes 下只有 POST /api/dramas/:id/scan，没有 GET /api/scan-plan）' },
    ]) {
      let observed = null;
      try {
        const response = await httpGet(`${base}${probe.path}`, { cookie, acceptEncoding: opts.acceptEncoding, timeoutMs: 1500 });
        observed = { status: response.status, contentType: null, ms: round(response.ms) };
      } catch (error) {
        observed = { error: error.name === 'TimeoutError' ? 'timeout (stream 未结束，符合 SSE 预期)' : error.message };
      }
      results.skipped.push({ id: probe.id, path: probe.path, skipped: probe.reason, probe: observed });
    }
  } finally {
    await stopServer(server);
  }
  return results;
}


/* -------------------------------------------------------------- DB bench */

function queryPlan(db, sql, params) {
  try {
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
    return rows.map((row) => row.detail ?? JSON.stringify(row)).join(' | ');
  } catch (error) {
    return `plan error: ${error.message}`;
  }
}

function runQueryRound({ dbPath, query, warmIterations }) {
  const db = openDb(dbPath);
  try {
    const plan = queryPlan(db, query.sql, query.params);
    const prepareStarted = performance.now();
    const stmt = db.prepare(query.sql);
    const prepareMs = performance.now() - prepareStarted;
    const coldStarted = performance.now();
    const coldRows = stmt.all(...query.params);
    const coldMs = performance.now() - coldStarted;
    const warm = [];
    let rows = coldRows.length;
    for (let i = 0; i < warmIterations; i += 1) {
      const started = performance.now();
      const result = stmt.all(...query.params);
      warm.push(performance.now() - started);
      rows = result.length;
    }
    return {
      plan,
      prepareMs: round(prepareMs),
      coldMs: round(coldMs),
      warmMs: warm.map((value) => round(value)),
      rows,
    };
  } finally {
    db.close();
  }
}

function measureDb({ opts, sourceDb, scratchRoot, ids, dataset }) {
  const queries = [
    {
      id: 'candidates_by_subscription_wide',
      sql: 'SELECT * FROM candidates WHERE subscription_id = ?',
      params: [ids.subscriptionId],
      note: '宽列（整行 40+ 列）；索引 (subscription_id, review_state) 只能定位区间，仍要回表取整行',
    },
    {
      id: 'candidates_by_subscription_narrow',
      sql: 'SELECT id, verdict, episode_number, air_date FROM candidates WHERE subscription_id = ?',
      params: [ids.subscriptionId],
      note: '窄列：仍走同一索引，但少了整行回表',
    },
    {
      id: 'candidates_by_verdict',
      sql: "SELECT * FROM candidates WHERE verdict = 'matched'",
      params: [],
      note: 'verdict 无索引，预期全表扫',
    },
    {
      id: 'candidates_by_message_key',
      sql: 'SELECT * FROM candidates WHERE message_key = ?',
      params: [ids.messageKey],
      note: 'message_key 只在唯一约束 (subscription_id, message_key, attachment_key) 的组合里出现，单列查询无法用索引',
    },
    {
      id: 'candidates_by_drama_source_episode',
      sql: 'SELECT * FROM candidates WHERE drama_id=? AND source_id=? AND episode_number=?',
      params: [ids.dramaId, ids.sourceId, ids.episodeNumber],
      note: '与索引 (drama_id, air_date)/(drama_id, segment_base) 前缀不匹配',
    },
    {
      id: 'candidates_count',
      sql: 'SELECT COUNT(*) FROM candidates',
      params: [],
      note: '无 WHERE 的计数',
    },
    {
      id: 'events_latest_100',
      sql: 'SELECT * FROM events ORDER BY id DESC LIMIT 100',
      params: [],
      note: 'events 只有 created_at 索引，id 是 rowid，倒序走主键 b-tree',
    },
    {
      id: 'download_tasks_by_state',
      sql: 'SELECT * FROM download_tasks WHERE state = ? ORDER BY priority DESC, created_at ASC',
      params: [ids.taskState],
      note: '索引 idx_tasks_state(state, priority, created_at) 提供 state 前缀 + priority ASC，DESC 需要反向或排序',
    },
  ];

  const rounds = [];
  for (let r = 0; r < opts.rounds; r += 1) {
    const dataDir = path.join(scratchRoot, `db-${r + 1}`);
    const fixture = prepareDataDir({
      sourceDb,
      dir: dataDir,
      token: 'db-round',
      copyMode: opts.copyMode,
      retargetStorage: false,
    });
    // Instance/session fixtures are irrelevant here; keep only the copy.
    const roundResult = { round: r + 1, copyMs: fixture.copy.ms, queries: {} };
    for (const query of queries) {
      roundResult.queries[query.id] = runQueryRound({
        dbPath: fixture.dbPath,
        query,
        warmIterations: opts.warmIterations,
      });
    }
    rounds.push(roundResult);
    rmSync(dataDir, { recursive: true, force: true });
  }

  const measured = queries.map((query) => {
    const perRound = rounds.map((roundEntry) => roundEntry.queries[query.id]);
    const cold = perRound.map((entry) => entry.coldMs);
    const warm = perRound.flatMap((entry) => entry.warmMs);
    const warmRoundMedians = perRound.map((entry) => round(median(entry.warmMs)));
    const plans = [...new Set(perRound.map((entry) => entry.plan))];
    return {
      id: query.id,
      sql: query.sql,
      params: query.params,
      note: query.note,
      plan: plans.length === 1 ? plans[0] : plans,
      planStable: plans.length === 1,
      rows: perRound[0].rows,
      prepareMs: round(median(perRound.map((entry) => entry.prepareMs))),
      coldMs: cold[0] ?? null,
      coldMsAllRounds: cold,
      warm: {
        samples: warm.length,
        min: round(Math.min(...warm)),
        median: round(median(warm)),
        mean: round(mean(warm)),
        p95: round(percentile(warm, 95)),
        max: round(Math.max(...warm)),
        roundMedians: warmRoundMedians,
      },
      variance: varianceOf(warmRoundMedians, warmRoundMedians),
    };
  });

  return {
    definition:
      '直接 node:sqlite 打开 db 副本（PRAGMA journal_mode=WAL, busy_timeout=5000，与应用一致）；coldMs = prepare+首次执行；warm = 复用 stmt 连跑 warmIterations 次；每轮用全新 db 副本',
    warmIterations: opts.warmIterations,
    rounds: opts.rounds,
    dataset,
    queries: measured,
  };
}

function measureWrites({ opts, sourceDb, scratchRoot }) {
  const dataDir = path.join(scratchRoot, 'write');
  const fixture = prepareDataDir({
    sourceDb,
    dir: dataDir,
    token: 'write-round',
    copyMode: opts.copyMode,
    retargetStorage: false,
  });
  const db = openDb(fixture.dbPath);
  const modes = [
    { id: 'prepare_each_row_no_txn', note: '每条都 db.prepare() + run()，无显式事务（每条一次隐式提交/fsync）' },
    { id: 'reuse_stmt_no_txn', note: '复用同一个 stmt，单条 run()，无显式事务' },
    { id: 'reuse_stmt_single_txn', note: '复用 stmt，全部包在一个 BEGIN/COMMIT 里' },
  ];
  const insertSql = 'INSERT INTO events (created_at, severity, category, message) VALUES (?, ?, ?, ?)';
  const results = [];
  try {
    for (const mode of modes) {
      const rounds = [];
      for (let r = 0; r < opts.rounds; r += 1) {
        const checkpointStarted = performance.now();
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const checkpointMs = performance.now() - checkpointStarted;
        const createdAt = nowIso();
        const started = performance.now();
        if (mode.id === 'prepare_each_row_no_txn') {
          for (let i = 0; i < opts.writeRows; i += 1) {
            db.prepare(insertSql).run(createdAt, 'info', `perf.write.${mode.id}`, `row-${r}-${i}`);
          }
        } else if (mode.id === 'reuse_stmt_no_txn') {
          const stmt = db.prepare(insertSql);
          for (let i = 0; i < opts.writeRows; i += 1) {
            stmt.run(createdAt, 'info', `perf.write.${mode.id}`, `row-${r}-${i}`);
          }
        } else {
          const stmt = db.prepare(insertSql);
          db.exec('BEGIN');
          for (let i = 0; i < opts.writeRows; i += 1) {
            stmt.run(createdAt, 'info', `perf.write.${mode.id}`, `row-${r}-${i}`);
          }
          db.exec('COMMIT');
        }
        const totalMs = performance.now() - started;
        rounds.push({
          round: r + 1,
          rows: opts.writeRows,
          totalMs: round(totalMs),
          rowsPerSecond: round((opts.writeRows / totalMs) * 1000),
          checkpointMs: round(checkpointMs),
        });
      }
      results.push({
        id: mode.id,
        note: mode.note,
        rowsPerRound: opts.writeRows,
        rounds,
        rowsPerSecond: {
          samples: rounds.length,
          min: round(Math.min(...rounds.map((entry) => entry.rowsPerSecond))),
          median: round(median(rounds.map((entry) => entry.rowsPerSecond))),
          max: round(Math.max(...rounds.map((entry) => entry.rowsPerSecond))),
        },
        totalMsMedian: round(median(rounds.map((entry) => entry.totalMs))),
        variance: varianceOf(
          rounds.map((entry) => entry.rowsPerSecond),
          rounds.map((entry) => entry.rowsPerSecond),
        ),
      });
    }
    const tableTotal = tableCount(db, 'events');
    return {
      definition:
        '对 events 表插入 N 行；每轮前 PRAGMA wal_checkpoint(TRUNCATE) 统一起点；synchronous 保持 SQLite 默认（WAL 下 = FULL，与应用一致）',
      dbPath: path.relative(path.dirname(scratchRoot), fixture.dbPath),
      rowsPerRound: opts.writeRows,
      modes: results,
      eventsRowsAfter: tableTotal,
    };
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------- static files */

function curlProbe(url, { acceptEncoding, samples, headerTimeoutMs = 10_000 }) {
  const measurements = [];
  for (let i = 0; i < samples; i += 1) {
    const args = [
      '-sS',
      '-o', '/dev/null',
      '-w', '%{http_code} %{size_download} %{time_starttransfer} %{time_total} %{content_type}',
      '--max-time', String(Math.ceil(headerTimeoutMs / 1000)),
    ];
    if (acceptEncoding) args.push('-H', `accept-encoding: ${acceptEncoding}`);
    args.push(url);
    const result = runSync('curl', args);
    if (!result.ok) {
      measurements.push({ error: result.stderr || `curl exit ${result.status}` });
      continue;
    }
    const [status, size, ttfb, total, contentType] = result.stdout.split(' ');
    measurements.push({
      status: Number(status),
      bytes: Number(size),
      ttfbMs: round(Number(ttfb) * 1000),
      totalMs: round(Number(total) * 1000),
      contentType,
    });
  }
  const ok = measurements.filter((entry) => !entry.error);
  return {
    samples: ok.length,
    errors: measurements.filter((entry) => entry.error),
    status: ok[0]?.status ?? null,
    contentType: ok[0]?.contentType ?? null,
    bytes: ok[0]?.bytes ?? null,
    ttfb: stats(ok.map((entry) => entry.ttfbMs)),
    total: stats(ok.map((entry) => entry.totalMs)),
    variance: varianceOf(ok.map((entry) => entry.ttfbMs), ok.map((entry) => entry.ttfbMs)),
  };
}

async function measureStatic({ opts, target, sourceDb, scratchRoot, port }) {
  const assetsDir = path.join(target, 'public', 'assets');
  const pick = (pattern) => {
    if (!existsSync(assetsDir)) return null;
    return readdirSync(assetsDir).filter((name) => pattern.test(name)).sort()[0] ?? null;
  };
  const mainJs = pick(/^index-.*\.js$/);
  const mainCss = pick(/^index-.*\.css$/);
  const assets = [
    { id: 'index_html', urlPath: '/', diskPath: path.join(target, 'public', 'index.html') },
    ...(mainJs ? [{ id: 'main_js', urlPath: `/assets/${mainJs}`, diskPath: path.join(assetsDir, mainJs) }] : []),
    ...(mainCss ? [{ id: 'main_css', urlPath: `/assets/${mainCss}`, diskPath: path.join(assetsDir, mainCss) }] : []),
  ];

  const dataDir = path.join(scratchRoot, 'static');
  const token = randomBytes(32).toString('base64url');
  const fixture = prepareDataDir({
    sourceDb,
    dir: dataDir,
    token,
    copyMode: opts.copyMode,
    retargetStorage: false,
  });
  const server = await startServer({ target, dataDir, port, logFile: path.join(scratchRoot, 'static.log') });
  void fixture;
  const results = [];
  try {
    await waitForHealth({ port, server, timeoutMs: opts.timeoutMs });
    const base = `http://127.0.0.1:${port}`;
    for (const asset of assets) {
      const rawSize = existsSync(asset.diskPath) ? statSync(asset.diskPath).size : null;
      const brPath = `${asset.diskPath}.br`;
      const gzPath = `${asset.diskPath}.gz`;
      results.push({
        id: asset.id,
        path: asset.urlPath,
        disk: {
          rawBytes: rawSize,
          brBytes: existsSync(brPath) ? statSync(brPath).size : null,
          gzipBytes: existsSync(gzPath) ? statSync(gzPath).size : null,
        },
        raw: curlProbe(`${base}${asset.urlPath}`, { acceptEncoding: 'identity', samples: opts.samples }),
        br: curlProbe(`${base}${asset.urlPath}`, { acceptEncoding: 'br', samples: opts.samples }),
      });
    }
  } finally {
    await stopServer(server);
  }
  return { definition: 'curl -o /dev/null -w "%{http_code} %{size_download} %{time_starttransfer} %{time_total}"；raw=不带 Accept-Encoding，br=带 br；TTFB 取 time_starttransfer', assets: results };
}

/* ----------------------------------------------------------------- main */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const target = path.resolve(opts.target);
  const outPath = path.resolve(opts.out);
  const serverEntry = path.join(target, 'server', 'src', 'index.ts');
  const sourceDb = opts.db ? path.resolve(opts.db) : path.join(target, 'data', 'app.db');
  if (!existsSync(serverEntry)) throw new Error(`找不到 ${serverEntry}`);
  if (!existsSync(sourceDb)) throw new Error(`找不到 ${sourceDb}`);

  const sourceDbStat = statSync(sourceDb);
  const sourceDbHashBefore = opts.hashDb ? fileSha256(sourceDb) : null;

  const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${process.pid}`;
  const scratchRoot = path.join(target, 'data', '.perf-bench', runId);
  mkdirSync(scratchRoot, { recursive: true });

  let port = opts.port;
  if (port) await assertPortFree(port);
  else port = await pickFreePort(8801, 8899);

  const gitHead = runSync('git', ['-C', target, 'rev-parse', 'HEAD']).stdout || null;
  const startedAt = nowIso();
  const runStarted = performance.now();

  // Normalize the schema once (see warmSchemaCopy) and measure every group from
  // that migrated file, so baseline and optimized runs differ only in code.
  let measuredDb = sourceDb;
  let schemaWarm = null;
  const earlyWarnings = [];
  if (opts.warmSchema) {
    schemaWarm = await warmSchemaCopy({ target, sourceDb, scratchRoot, port, opts });
    if (schemaWarm.error) earlyWarnings.push(`schema warmup 失败，回落到源 db: ${schemaWarm.error}`);
    else measuredDb = schemaWarm.dbPath;
  }

  // Dataset facts are read from a copy so the target database is never opened.
  const probeDir = path.join(scratchRoot, 'probe');
  const probeFixture = prepareDataDir({
    sourceDb: measuredDb,
    dir: probeDir,
    token: 'probe',
    copyMode: opts.copyMode,
    retargetStorage: false,
  });
  const probeDb = openDb(probeFixture.dbPath, { readOnly: true });
  const dataset = {
    candidates: tableCount(probeDb, 'candidates'),
    events: tableCount(probeDb, 'events'),
    download_tasks: tableCount(probeDb, 'download_tasks'),
    subscriptions: tableCount(probeDb, 'subscriptions'),
    dramas: tableCount(probeDb, 'dramas'),
    episodes: tableCount(probeDb, 'episodes'),
    sources: tableCount(probeDb, 'sources'),
    candidatesByVerdict: probeDb
      .prepare('SELECT verdict, COUNT(*) AS n FROM candidates GROUP BY verdict ORDER BY n DESC')
      .all()
      .map((row) => ({ verdict: row.verdict, n: Number(row.n) })),
  };
  const idsRow = {
    subscriptionId:
      Number(
        probeDb
          .prepare('SELECT subscription_id FROM candidates GROUP BY subscription_id ORDER BY COUNT(*) DESC LIMIT 1')
          .get()?.subscription_id ?? 0,
      ) || null,
  };
  const sampleCandidate = probeDb
    .prepare(
      'SELECT message_key, drama_id, source_id, episode_number FROM candidates WHERE episode_number IS NOT NULL ORDER BY id DESC LIMIT 1',
    )
    .get();
  const sampleTask = probeDb.prepare('SELECT state FROM download_tasks ORDER BY id DESC LIMIT 1').get();
  probeDb.close();
  rmSync(probeDir, { recursive: true, force: true });

  const ids = {
    subscriptionId: idsRow.subscriptionId,
    messageKey: sampleCandidate?.message_key ?? null,
    dramaId: Number(sampleCandidate?.drama_id ?? 0) || null,
    sourceId: Number(sampleCandidate?.source_id ?? 0) || null,
    episodeNumber: Number(sampleCandidate?.episode_number ?? 0) || null,
    taskState: sampleTask?.state ?? null,
  };

  const result = {
    schemaVersion: SCHEMA_VERSION,
    harness: {
      script: 'tools/perf/bench.mjs',
      version: HARNESS_VERSION,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      osRelease: release(),
      hostname: hostname(),
      cpuModel: cpus()[0]?.model ?? null,
      cpuCount: cpus().length,
      memTotalMb: Math.round(totalmem() / 1024 / 1024),
    },
    target: {
      path: target,
      label: opts.label ?? path.basename(target),
      gitHead,
      serverEntry: path.relative(target, serverEntry),
      sourceDb: path.relative(target, sourceDb),
      sourceDbBytes: sourceDbStat.size,
      sourceDbMtime: sourceDbStat.mtime.toISOString(),
      sourceDbSha256Before: sourceDbHashBefore,
      measuredDb: schemaWarm && !schemaWarm.error ? path.relative(target, schemaWarm.dbPath) : path.relative(target, sourceDb),
      schemaWarm: schemaWarm
        ? {
            bootMs: schemaWarm.bootMs,
            error: schemaWarm.error,
            schemaBefore: schemaWarm.schemaBefore,
            schemaAfter: schemaWarm.schemaAfter,
            appliedMigrations: schemaWarm.applied,
          }
        : null,
    },
    options: {
      port,
      rounds: opts.rounds,
      coldRounds: opts.coldRounds,
      warmup: opts.warmup,
      samplesPerRound: opts.samples,
      warmIterations: opts.warmIterations,
      writeRows: opts.writeRows,
      acceptEncoding: opts.acceptEncoding,
      copyMode: opts.copyMode,
      only: opts.only,
    },
    dataset,
    ids,
    environment: {
      serverEnv: {
        TELEGRAM_ADAPTER: 'mock',
        APP_WORKER_ENABLED: '0',
        APP_HOST: '127.0.0.1',
        APP_LOG_LEVEL: 'warn',
        APP_DATA_DIR: '<target>/data/.perf-bench/<runId>/<group>',
      },
      fixture:
        'db 副本 + 清空 instance_lock + admin_sessions 插入已知 token + app_settings 的 mediaDir/downloadsDir 指向 scratch；不修改源 db 文件',
    },
    startedAt,
    groups: {},
    skipped: [],
    warnings: [...earlyWarnings],
  };

  const mark = (name) => {
    result.load = result.load ?? {};
    result.load[name] = loadAverage();
  };
  mark('start');

  let serverPort = port;
  try {
    if (opts.only.includes('cold')) {
      result.groups.coldStart = await measureColdStart({
        opts,
        target,
        sourceDb: measuredDb,
        scratchRoot,
        port: serverPort,
      });
      mark('afterCold');
    }
    if (opts.only.includes('http')) {
      result.groups.http = await measureHttp({ opts, target, sourceDb: measuredDb, scratchRoot, port: serverPort });
      result.skipped.push(...result.groups.http.skipped);
      mark('afterHttp');
    }
    if (opts.only.includes('db')) {
      result.groups.db = measureDb({ opts, sourceDb: measuredDb, scratchRoot, ids, dataset });
      mark('afterDb');
    }
    if (opts.only.includes('write')) {
      result.groups.write = measureWrites({ opts, sourceDb: measuredDb, scratchRoot });
      mark('afterWrite');
    }
    if (opts.only.includes('static')) {
      result.groups.static = await measureStatic({ opts, target, sourceDb: measuredDb, scratchRoot, port: serverPort });
      mark('afterStatic');
    }
  } finally {
    if (!opts.keepScratch) rmSync(path.join(target, 'data', '.perf-bench'), { recursive: true, force: true });
  }

  result.finishedAt = nowIso();
  result.durationMs = round(performance.now() - runStarted, 0);
  const sourceDbHashAfter = opts.hashDb ? fileSha256(sourceDb) : null;
  result.target.sourceDbSha256After = sourceDbHashAfter;
  result.target.sourceDbUnchanged = opts.hashDb ? sourceDbHashAfter === sourceDbHashBefore : null;

  const noisy = [];
  for (const [group, payload] of Object.entries(result.groups)) {
    if (group === 'http') {
      for (const endpoint of payload.endpoints) {
        if (endpoint.variance?.high) noisy.push(`http:${endpoint.id}`);
      }
    } else if (payload?.variance?.high) {
      noisy.push(group);
    }
  }
  result.varianceSummary = {
    noisyGroups: noisy,
    threshold: '轮间 p50 极差 >1.2x（且 >1ms）或轮间 p95 极差 >3x；cv 只作参考（共享磁盘上单次停顿会放大 cv）',
  };
  if (noisy.length > 0) result.warnings.push(`高方差测量项: ${noisy.join(', ')}`);

  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    out: outPath,
    port,
    durationMs: result.durationMs,
    coldStartMedianMs: result.groups.coldStart?.medianMs ?? null,
    httpEndpoints: result.groups.http?.endpoints.length ?? 0,
    noisy: noisy.length,
  }, null, 2)}\n`);
  void serverPort;
}

main().catch((error) => {
  process.stderr.write(`bench failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});

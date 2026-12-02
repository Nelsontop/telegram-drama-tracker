#!/usr/bin/env node
/**
 * Push one real "追剧日报" test alert to the running app (task-26).
 *
 * Why this exists: the daily report is a P1 alert that normally only fires at the
 * 19:00 window, so the plain-text card layout could not be verified end-to-end by
 * hand. This tool inserts exactly one `level='P0'`, `state='pending'` row into
 * `alert_messages`; the alert scheduler that the running process already owns
 * (60s maintenance tick) delivers it to the recent QQ groups, after which we poll
 * until the row leaves `pending` and print id / state / last_error.
 *
 * Safety:
 *  - the target database must already be migrated; if any migration is pending the
 *    tool refuses to run instead of applying it (`工具不得改 schema`);
 *  - the only write is one INSERT into `alert_messages` (settings/schema untouched);
 *  - P0 is used so the running scheduler delivers it immediately rather than
 *    waiting for the 19:00 daily window; the DB row still records the real level.
 *
 * Usage:
 *   node tools/alert-test-send.mjs                # data/app.db
 *   node tools/alert-test-send.mjs --db=D:\path\app.db
 *   node tools/alert-test-send.mjs --timeout-ms=180000 --interval-ms=2000
 *
 * Exit codes: 0 = delivered (sent) or skipped (no recent group), 1 = failed/timeout
 * or preflight problem.
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** ESM on Windows needs file:// URLs (not bare `D:\...` paths). */
function moduleUrl(...segments) {
  return pathToFileURL(path.join(REPO_ROOT, ...segments)).href;
}

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return found === undefined ? fallback : found.slice(prefix.length);
}

const dbArg = argValue('db', '');
const DB_PATH = dbArg === '' ? path.join(REPO_ROOT, 'data', 'app.db') : path.resolve(dbArg);
const TIMEOUT_MS = Number(argValue('timeout-ms', '120000')) || 120_000;
const INTERVAL_MS = Number(argValue('interval-ms', '2000')) || 2_000;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`错误：${message}\n`);
  process.exit(1);
}

const { initDb, getDb } = await import(moduleUrl('server/src/db/index.ts'));
const { loadConfig } = await import(moduleUrl('server/src/config.ts'));
const { initRuntime } = await import(moduleUrl('server/src/runtime.ts'));
const alerts = await import(moduleUrl('server/src/services/alerts.ts'));
const dailyReport = await import(moduleUrl('server/src/services/daily-report.ts'));

// --- preflight: never let this tool run migrations on the production database ---
let db;
try {
  const { DatabaseSync } = await import('node:sqlite');
  const probe = new DatabaseSync(DB_PATH, { readOnly: true });
  const applied = new Set(
    (probe.prepare('SELECT version FROM schema_migrations').all() ?? []).map((row) => row.version),
  );
  probe.close();
  const files = readdirSync(path.join(REPO_ROOT, 'server/src/db/migrations'))
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
  const pending = files.filter((file) => !applied.has(file));
  if (pending.length > 0) {
    fail(
      `数据库存在未应用的迁移（${pending.join(', ')}）。请先重启应用让迁移生效，再运行本工具（本工具不会改动 schema）。`,
    );
  }
  db = initDb(DB_PATH);
} catch (error) {
  fail(`无法打开数据库 ${DB_PATH}：${error instanceof Error ? error.message : String(error)}`);
}

// --- build the exact card content from live data ---
// `buildDailySummary` reads settings, which needs a runtime config. Use a mock
// adapter (never connects/launches anything) and a placeholder session secret so
// no extra files are written next to the database.
process.env.APP_SESSION_SECRET ||= 'alert-test-send-placeholder-secret';
const dataDir = path.dirname(DB_PATH);
await initRuntime(
  loadConfig({
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    adapterMode: 'mock',
    workerEnabled: false,
    allowTestRoutes: false,
    logLevel: 'silent',
  }),
);
const summary = alerts.buildDailySummary(new Date());
const content = alerts.buildDailySummaryContent(summary);
// 标题必须与线上日报一致：中文日期，避免 QQ 客户端把 ISO 日期识别成可点击日期/链接。
const title = `追剧日报 ${dailyReport.formatDailyTitleDate(summary.dateKey)}`;
const stamp = new Date().toISOString();
const dedupeKey = `P0:daily:test:${stamp}:${process.pid}`;

const result = getDb()
  .prepare(
    `INSERT INTO alert_messages
       (level, event_type, dedupe_key, title, content, state, attempts,
        last_error, next_attempt_at, created_at, updated_at, sent_at)
     VALUES ('P0', 'daily.summary.test', ?, ?, ?, 'pending', 0, NULL, ?, ?, ?, NULL)`,
  )
  .run(dedupeKey, title, content, stamp, stamp, stamp);
const id = Number(result.lastInsertRowid);

log(`已插入测试日报告警 id=${id}`);
log('--- 标题 ---');
log(title);
log('--- 正文 ---');
log(content);
log('--- 等待运行中的告警调度发送（维护循环 60s 内会处理 P0） ---');

// Generic messages include the title line; the card content starts with the emoji
// headline, so the stored title is prepended unless the content repeats it.
const start = Date.now();
let row = null;
while (Date.now() - start < TIMEOUT_MS) {
  row = getDb()
    .prepare('SELECT id, state, attempts, last_error, sent_at FROM alert_messages WHERE id = ?')
    .get(id);
  if (row && row.state !== 'pending') break;
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
}

if (!row) fail(`告警 ${id} 插入后读取失败`);
log(`id=${id} state=${row.state} attempts=${row.attempts} sent_at=${row.sent_at ?? 'null'}`);
log(`last_error=${row.last_error ?? 'null'}`);

if (row.state === 'pending') {
  fail(`等待 ${Math.round((Date.now() - start) / 1000)}s 后仍为 pending；请确认应用正在运行且告警调度已启动。`);
}
if (row.state === 'failed') {
  fail('告警发送失败，见上方 last_error（用户未收到消息）。');
}
log(
  row.state === 'sent'
    ? '✅ 已真实推送到最近有交互的 QQ 群，可用于人工核对排版。'
    : '⚠️ 状态为 skipped（最近 7 天没有群与机器人交互）：未实际推送。',
);
process.exit(0);

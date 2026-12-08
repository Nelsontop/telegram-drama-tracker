/**
 * Weekly log rotation (`scripts/rotate-logs.mjs`).
 *
 * The production service appends to `logs/app.log` through a systemd-held
 * append fd, so rotation must be copy+truncate: every byte lands in
 * `<name>-<ISO year>-W<ISO week>.log`, then the live file is truncated to 0 and
 * keeps receiving writes. These tests drive the real script in a throwaway
 * directory and cover:
 * - byte-identical copy + truncate of a non-empty log;
 * - ISO week-year boundary labels (2025-12-31 -> 2026-W01);
 * - empty files are ignored;
 * - a second run in the same week appends instead of overwriting;
 * - `--keep` retention only removes `*-YYYY-Www.log` files;
 * - `--dry-run` changes nothing;
 * - a fresh `.rotate.lock` makes the run a no-op with exit 0, a stale one does not;
 * - invalid arguments exit 2.
 *
 * Run: node --test --test-concurrency=1 server/test/58-log-rotate.test.ts
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/rotate-logs.mjs', import.meta.url));
const TMP_ROOT = '/vol3/1000/workspace/trash/tmp/opencode';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function makeWorkdir(): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'log-rotate-'));
  fs.mkdirSync(path.join(dir, 'logs'));
  return dir;
}

function runScript(cwd: string, args: string[]): RunResult {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function jsonLines(prefix: string, count: number): string {
  let text = '';
  for (let i = 1; i <= count; i += 1) {
    text += `${JSON.stringify({ level: 30, msg: `${prefix}-${i}` })}\n`;
  }
  return text;
}

/** Independent ISO-8601 week label from a local date (UTC maths, no DST drift). */
function isoWeekLabel(date: Date): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday);
  const isoYear = d.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

function countLines(text: string): number {
  return text === '' ? 0 : text.split('\n').filter((line) => line !== '').length;
}

function weekFilesIn(dir: string): string[] {
  return fs
    .readdirSync(path.join(dir, 'logs'))
    .filter((name) => /-(\d{4})-W(\d{2})\.log$/.test(name))
    .sort();
}

function snapshot(dir: string): Record<string, { size: number; mtimeMs: number; content: string }> {
  const out: Record<string, { size: number; mtimeMs: number; content: string }> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    out[name] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      content: stat.isFile() ? fs.readFileSync(full, 'utf8') : '<dir>',
    };
  }
  return out;
}

function setMtime(file: string, date: Date): void {
  fs.utimesSync(file, date, date);
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('rotates non-empty *.log into the ISO week file and truncates the source', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const live = path.join(dir, 'logs', 'app.log');
  const payload = jsonLines('line', 3);
  fs.writeFileSync(live, payload);

  const expected = isoWeekLabel(new Date());
  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^log-rotate: dir=.*rotated=\[app\.log -> app-\d{4}-W\d{2}\.log/m);

  const weekly = path.join(dir, 'logs', `app-${expected}.log`);
  assert.ok(fs.existsSync(weekly), `expected ${weekly} to exist`);
  assert.equal(fs.readFileSync(weekly, 'utf8'), payload);
  assert.equal(fs.statSync(live).size, 0);
  assert.ok(result.stdout.includes(`app-${expected}.log`));
});

test('labels the week from mtime and handles ISO week-year boundaries', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const live = path.join(dir, 'logs', 'app.log');
  fs.writeFileSync(live, jsonLines('boundary', 2));
  // 2025-12-31 (Wednesday) belongs to ISO week 2026-W01.
  setMtime(live, new Date(2025, 11, 31, 12, 0, 0));

  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(weekFilesIn(dir), ['app-2026-W01.log']);
});

test('ignores empty *.log files and reports nothing rotated', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'logs', 'app.log'), '');
  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(weekFilesIn(dir), []);
  assert.equal(fs.statSync(path.join(dir, 'logs', 'app.log')).size, 0);
  assert.ok(result.stdout.includes('rotated=[none]'));
});

test('a second run in the same week appends to the existing week file', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const live = path.join(dir, 'logs', 'app.log');
  const first = jsonLines('first', 2);
  fs.writeFileSync(live, first);
  assert.equal(runScript(dir, ['--dir', 'logs']).status, 0);
  assert.equal(fs.statSync(live).size, 0);

  const second = jsonLines('second', 3);
  fs.appendFileSync(live, second);
  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  const files = weekFilesIn(dir);
  assert.equal(files.length, 1, `unexpected week files: ${files.join(', ')}`);
  const weekly = fs.readFileSync(path.join(dir, 'logs', files[0]), 'utf8');
  assert.equal(weekly, first + second);
  assert.equal(countLines(weekly), 5);
  assert.equal(fs.statSync(live).size, 0);
});

test('--keep retention removes only stale weekly files', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  for (const label of ['2025-W01', '2025-W02', '2025-W03']) {
    fs.writeFileSync(path.join(logs, `app-${label}.log`), jsonLines(label, 1));
  }
  fs.writeFileSync(path.join(logs, 'run.pid'), '2295952');
  fs.writeFileSync(path.join(logs, 'other.txt'), 'keep me');
  fs.writeFileSync(path.join(logs, 'app.log'), jsonLines('current', 4));

  const current = isoWeekLabel(new Date());
  const result = runScript(dir, ['--dir', 'logs', '--keep', '2']);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(weekFilesIn(dir), [`app-2025-W03.log`, `app-${current}.log`]);

  assert.equal(fs.readFileSync(path.join(logs, 'run.pid'), 'utf8'), '2295952');
  assert.equal(fs.readFileSync(path.join(logs, 'other.txt'), 'utf8'), 'keep me');
  assert.equal(fs.statSync(path.join(logs, 'app.log')).size, 0);
  assert.ok(result.stdout.includes('app-2025-W01.log'));
  assert.ok(result.stdout.includes('app-2025-W02.log'));
});

test('--dry-run prints the plan and leaves every file untouched', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  fs.writeFileSync(path.join(logs, 'app.log'), jsonLines('dry', 3));
  fs.writeFileSync(path.join(logs, 'app-2025-W01.log'), jsonLines('old', 1));
  fs.writeFileSync(path.join(logs, 'run.pid'), '2295952');
  const before = snapshot(logs);

  const result = runScript(dir, ['--dir', 'logs', '--keep', '1', '--dry-run']);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('dry-run'));
  assert.ok(result.stdout.includes('app.log -> app-'));
  assert.deepEqual(snapshot(logs), before);
  assert.ok(!fs.existsSync(path.join(logs, '.rotate.lock')));
  assert.deepEqual(weekFilesIn(dir), ['app-2025-W01.log']);
});

test('a fresh lock file makes the run a no-op with exit code 0', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  fs.writeFileSync(path.join(logs, 'app.log'), jsonLines('locked', 2));
  fs.writeFileSync(path.join(logs, '.rotate.lock'), '{"pid":1}\n');

  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skipped/);
  assert.match(result.stdout, /lock/);
  assert.deepEqual(weekFilesIn(dir), []);
  assert.equal(fs.statSync(path.join(logs, 'app.log')).size, jsonLines('locked', 2).length);
  assert.ok(fs.existsSync(path.join(logs, '.rotate.lock')));
});

test('a stale lock (older than 10 minutes) is reclaimed', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  fs.writeFileSync(path.join(logs, 'app.log'), jsonLines('stale', 2));
  const lock = path.join(logs, '.rotate.lock');
  fs.writeFileSync(lock, '{"pid":1}\n');
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, old, old);

  const result = runScript(dir, ['--dir', 'logs']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(weekFilesIn(dir).length, 1);
  assert.equal(fs.statSync(path.join(logs, 'app.log')).size, 0);
  assert.ok(!fs.existsSync(lock));
});

test('invalid arguments exit with code 2', (t) => {
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'logs', 'app.log'), jsonLines('args', 1));

  for (const args of [
    ['--keep', '0'],
    ['--keep', 'abc'],
    ['--keep'],
    ['--bogus'],
  ]) {
    const result = runScript(dir, args);
    assert.equal(result.status, 2, `args ${args.join(' ')} -> ${result.status}`);
    assert.ok(result.stderr.includes('log-rotate:'), result.stderr);
  }
  assert.equal(fs.statSync(path.join(dir, 'logs', 'app.log')).size, jsonLines('args', 1).length);
});

test('同 year+week 的多个 base 名：不崩，且按 name 降序参与 retention', (t) => {
  // Production shape that crashed the 2026-12-07 weekly run: three
  // `dev-finalizer-*-2026-W45.log` files next to `app-2026-W45.log`.
  // `sortWeekFilesDesc` reaches its `name` tie-break exactly here, and the
  // `weekly` entries used to be built without a `name` -> TypeError.
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  fs.writeFileSync(path.join(logs, 'app-2026-W45.log'), jsonLines('w45-app', 1));
  fs.writeFileSync(path.join(logs, 'dev-finalizer-6-2026-W45.log'), jsonLines('w45-dev6', 1));
  fs.writeFileSync(path.join(logs, 'dev-finalizer-7-2026-W45.log'), jsonLines('w45-dev7', 1));
  fs.writeFileSync(path.join(logs, 'app-2026-W46.log'), jsonLines('w46-app', 1));
  fs.writeFileSync(path.join(logs, 'app.log'), jsonLines('current', 2));

  const current = isoWeekLabel(new Date());
  const result = runScript(dir, ['--dir', 'logs', '--keep', '2']);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes('TypeError'), result.stderr);

  // Newest two survive: this week's rotation target, then W46.
  assert.deepEqual(weekFilesIn(dir), [`app-2026-W46.log`, `app-${current}.log`]);

  // The tie-break is name-desc inside one week: dev-7, dev-6, app.
  assert.ok(
    result.stdout.includes(
      'deleted=[dev-finalizer-7-2026-W45.log, dev-finalizer-6-2026-W45.log, app-2026-W45.log]',
    ),
    result.stdout,
  );
});

test('rotation target 与已有周文件同名：Map 按 name 去重，内容追加、只保留一条记录', (t) => {
  // `weekly` is keyed by file name, so a same-week re-run cannot produce two
  // entries for the same week file — the second `set` replaces the first. The
  // observable contract: one file, appended bytes, retention sees it once.
  const dir = makeWorkdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = path.join(dir, 'logs');
  const current = isoWeekLabel(new Date());
  const weekly = path.join(logs, `app-${current}.log`);
  fs.writeFileSync(weekly, 'old\n');
  fs.writeFileSync(path.join(logs, 'app.log'), 'new\n');

  const result = runScript(dir, ['--dir', 'logs', '--keep', '1']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(weekly, 'utf8'), 'old\nnew\n');
  assert.deepEqual(weekFilesIn(dir), [`app-${current}.log`]);
  assert.equal(fs.statSync(path.join(logs, 'app.log')).size, 0);
  assert.ok(result.stdout.includes('deleted=[none]'), result.stdout);
  assert.ok(result.stdout.includes(`app.log -> app-${current}.log`), result.stdout);
});

#!/usr/bin/env node
/**
 * Weekly log rotation for the runtime log directory.
 *
 * The service keeps `logs/app.log` open with an append fd (systemd
 * `StandardOutput=append:` / `StandardError=append:`), so the file can never be
 * renamed out from under it. This script therefore uses logrotate-style
 * copy+truncate: copy every byte into `<name>-<ISO year>-W<ISO week>.log`, fsync
 * the copy, then truncate the live file to 0. The append fd keeps writing to the
 * same path, so the service is never interrupted and no line is dropped.
 *
 * Week label comes from the live file's mtime (local calendar, ISO-8601 weeks).
 * Running twice in the same week appends to the existing week file.
 *
 * Retention keeps the newest `--keep` week files (default 12) matching
 * `*-YYYY-Www.log`; nothing else in the directory is ever touched.
 *
 * Usage:
 *   node scripts/rotate-logs.mjs [--dir logs] [--keep 12] [--dry-run]
 *
 * Exit codes: 0 ok (including "lock held, skipped"), 1 runtime failure,
 * 2 invalid arguments.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const DEFAULT_DIR = 'logs';
const DEFAULT_KEEP = 12;
const LOCK_NAME = '.rotate.lock';
const STALE_LOCK_MS = 10 * 60 * 1000;
const CHUNK_BYTES = 64 * 1024;
const MAX_CATCHUP_ROUNDS = 50;
/** Files this script produces. They are never rotated again. */
const WEEK_FILE_RE = /^(.+)-(\d{4})-W(\d{2})\.log$/;

const USAGE = `usage: node scripts/rotate-logs.mjs [--dir <path>] [--keep <n>] [--dry-run]

  --dir <path>   log directory (default: ${DEFAULT_DIR})
  --keep <n>     keep the newest n weekly files (default: ${DEFAULT_KEEP})
  --dry-run      print the plan without touching any file
`;

function fail(message, code) {
  process.stderr.write(`log-rotate: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const options = { dir: DEFAULT_DIR, keep: DEFAULT_KEEP, dryRun: false };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);

    const takeValue = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) fail(`missing value for ${flag}\n\n${USAGE}`, 2);
      i += 1;
      return argv[i];
    };

    if (flag === '--dir') {
      const value = takeValue();
      if (!value) fail(`empty value for --dir\n\n${USAGE}`, 2);
      options.dir = value;
    } else if (flag === '--keep') {
      const value = takeValue();
      if (!/^\d+$/.test(value) || Number(value) < 1) {
        fail(`--keep expects a positive integer, got "${value}"\n\n${USAGE}`, 2);
      }
      options.keep = Number(value);
    } else if (flag === '--dry-run') {
      if (inline !== undefined) fail(`--dry-run takes no value\n\n${USAGE}`, 2);
      options.dryRun = true;
    } else if (flag === '--help' || flag === '-h') {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      fail(`unknown argument "${raw}"\n\n${USAGE}`, 2);
    }
  }

  return options;
}

/** ISO-8601 week of a local date. */
function isoWeek(date) {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const weekday = (day.getDay() + 6) % 7; // Monday = 0
  const thursday = new Date(day.getFullYear(), day.getMonth(), day.getDate() - weekday + 3);
  const isoYear = thursday.getFullYear();
  const jan4 = new Date(isoYear, 0, 4);
  const jan4Weekday = (jan4.getDay() + 6) % 7;
  const week1Monday = new Date(isoYear, 0, 4 - jan4Weekday);
  const week = Math.round((thursday - week1Monday) / (7 * 24 * 60 * 60 * 1000)) + 1;
  return { year: isoYear, week };
}

function weekLabel(date) {
  const { year, week } = isoWeek(date);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function acquireLock(dir) {
  const lockPath = path.join(dir, LOCK_NAME);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
      fs.closeSync(fd);
      return { acquired: true, lockPath };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stat;
      try {
        stat = fs.statSync(lockPath);
      } catch {
        continue; // lock disappeared between open and stat, retry
      }
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs > STALE_LOCK_MS) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // someone else cleaned it up; fall through to retry
        }
        continue;
      }
      return {
        acquired: false,
        lockPath,
        reason: `lock ${lockPath} is held (age ${Math.round(ageMs / 1000)}s)`,
      };
    }
  }

  return { acquired: false, lockPath, reason: `lock ${lockPath} is held by another process` };
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Copy `size` bytes from `srcPath` into `targetPath` (append), then truncate the
 * source. If anything fails before the truncate, the source is left untouched.
 */
function copyThenTruncate(srcPath, targetPath) {
  const srcFd = fs.openSync(srcPath, 'r+');
  let dstFd;
  let copied = 0;

  try {
    dstFd = fs.openSync(targetPath, 'a');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = 0;
    let rounds = 0;

    for (;;) {
      const size = fs.fstatSync(srcFd).size;
      while (position < size) {
        const chunk = Math.min(CHUNK_BYTES, size - position);
        const read = fs.readSync(srcFd, buffer, 0, chunk, position);
        if (read === 0) break;
        fs.writeSync(dstFd, buffer, 0, read);
        position += read;
        copied += read;
      }
      // The service may have appended while we were copying; drain and settle.
      if (position >= fs.fstatSync(srcFd).size) break;
      rounds += 1;
      if (rounds > MAX_CATCHUP_ROUNDS) {
        throw new Error(`${srcPath} kept growing during copy; source left intact`);
      }
    }

    fs.fsyncSync(dstFd);
    fs.closeSync(dstFd);
    dstFd = undefined;
    fs.ftruncateSync(srcFd, 0);
  } finally {
    if (dstFd !== undefined) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // best effort
      }
    }
    fs.closeSync(srcFd);
  }

  return copied;
}

function listRotateCandidates(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log') && !WEEK_FILE_RE.test(entry.name))
    .map((entry) => {
      const full = path.join(dir, entry.name);
      const stat = fs.statSync(full);
      return { name: entry.name, full, size: stat.size, mtime: stat.mtime };
    })
    .filter((entry) => entry.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function listWeekFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && WEEK_FILE_RE.test(entry.name))
    .map((entry) => {
      const match = WEEK_FILE_RE.exec(entry.name);
      const full = path.join(dir, entry.name);
      return {
        name: entry.name,
        full,
        year: Number(match[2]),
        week: Number(match[3]),
        size: fs.existsSync(full) ? fs.statSync(full).size : 0,
      };
    });
}

/**
 * Newest first: ISO week desc, then name desc for the (common) same-week tie.
 *
 * Two files can share a year+week whenever the directory holds several bases
 * (`app-2026-W45.log` next to `dev-finalizer-6-2026-W45.log`), so the tie-break
 * runs in production daily. `weekly` entries always carry `name`; the
 * `path.basename` fallback is defense in depth for a future caller that builds
 * an entry without it — the same spelling `deleted` already uses — because a
 * missing name used to crash the whole rotation (2026-12-07).
 */
function sortWeekFilesDesc(files) {
  const nameOf = (entry) => entry.name ?? path.basename(entry.full);
  return [...files].sort((a, b) => {
    if (a.year !== b.year) return b.year - a.year;
    if (a.week !== b.week) return b.week - a.week;
    return nameOf(b).localeCompare(nameOf(a));
  });
}

function rotate({ dir, keep, dryRun }) {
  const rotated = [];
  const deleted = [];

  // Plan rotation targets. In dry-run nothing is written, so the plan is just data.
  const weekly = new Map();
  // Every entry carries `name`: retention sorts *and* reports by it, and the
  // target below overwrites the entry with the same key, so one week file is
  // exactly one map entry.
  for (const file of listWeekFiles(dir)) {
    weekly.set(file.name, { name: file.name, year: file.year, week: file.week, full: file.full });
  }

  for (const candidate of listRotateCandidates(dir)) {
    const label = weekLabel(candidate.mtime);
    const base = candidate.name.slice(0, -'.log'.length);
    const targetName = `${base}-${label}.log`;
    const targetPath = path.join(dir, targetName);

    if (dryRun) {
      rotated.push({ source: candidate.name, target: targetName, label, bytes: candidate.size });
    } else {
      const bytes = copyThenTruncate(candidate.full, targetPath);
      if (fs.statSync(candidate.full).size !== 0) {
        throw new Error(`${candidate.name} was not truncated to 0 bytes`);
      }
      rotated.push({ source: candidate.name, target: targetName, label, bytes });
    }

    const [yearPart, weekPart] = label.split('-W');
    weekly.set(targetName, {
      name: targetName,
      year: Number(yearPart),
      week: Number(weekPart),
      full: targetPath,
    });
  }

  const ordered = sortWeekFilesDesc([...weekly.values()]);
  for (const stale of ordered.slice(keep)) {
    if (!dryRun) {
      try {
        fs.unlinkSync(stale.full);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        continue;
      }
    }
    deleted.push(stale.name ?? path.basename(stale.full));
  }

  return { rotated, deleted, keep };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const dir = path.resolve(options.dir);

  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    fail(`directory not found: ${dir}`, 1);
  }
  if (!stat.isDirectory()) fail(`not a directory: ${dir}`, 1);

  if (options.dryRun) {
    const plan = rotate({ dir, keep: options.keep, dryRun: true });
    const parts = plan.rotated.map(
      (item) => `${item.source} -> ${item.target} (${item.label}, ${item.bytes} bytes)`,
    );
    const deleted = plan.deleted.length > 0 ? plan.deleted.join(', ') : 'none';
    process.stdout.write(
      `log-rotate dry-run: dir=${dir} rotated=[${parts.join('; ') || 'none'}] would-delete=[${deleted}] keep=${plan.keep}\n`,
    );
    return;
  }

  const lock = acquireLock(dir);
  if (!lock.acquired) {
    process.stdout.write(`log-rotate: skipped, ${lock.reason}\n`);
    return;
  }

  let result;
  try {
    result = rotate({ dir, keep: options.keep, dryRun: false });
  } finally {
    releaseLock(lock.lockPath);
  }

  const parts = result.rotated.map(
    (item) => `${item.source} -> ${item.target} (${item.label}, ${item.bytes} bytes)`,
  );
  const deleted = result.deleted.length > 0 ? result.deleted.join(', ') : 'none';
  process.stdout.write(
    `log-rotate: dir=${dir} rotated=[${parts.join('; ') || 'none'}] deleted=[${deleted}] keep=${result.keep}\n`,
  );
}

main();

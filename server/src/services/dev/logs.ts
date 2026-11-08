/**
 * Read-only log access for the admin dev-task page.
 *
 * Executor logs are written below the per-job workspace
 * (`<tmp>/drama-tracker-dev/<id>/logs`). The HTTP layer only exposes the path
 * already persisted on the job row, and this module re-checks containment so a
 * malformed/legacy `log_path` can never turn into arbitrary file disclosure.
 */

import { open, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getConfig } from '../../runtime.ts';
import type { DevJob } from './types.ts';

const MAX_BYTES = 256 * 1024;
const MAX_LINES = 500;

export interface DevJobLogs {
  jobId: number;
  files: string[];
  lines: string[];
  text: string;
  empty: boolean;
  truncated: boolean;
  updatedAt: string | null;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function allowedLogRoots(jobId: number): string[] {
  return [
    path.join(os.tmpdir(), 'drama-tracker-dev', String(jobId)),
    path.join(getConfig().dataDir, 'dev-logs', String(jobId)),
  ];
}

function redact(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(
      /("?(?:api[_-]?key|token|secret|password)"?\s*[:=]\s*")[^"]+/gi,
      '$1***',
    )
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, '$1***');
}

async function readTail(file: string, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    const size = Number(info.size);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return { text: '', truncated: false };
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    // Never start the view in the middle of a UTF-8 sequence/line.
    if (start > 0) {
      const newline = text.indexOf('\n');
      if (newline >= 0) text = text.slice(newline + 1);
    }
    return { text, truncated: start > 0 };
  } finally {
    await handle.close();
  }
}

/** Empty result for jobs that have not run yet. */
function emptyLogs(jobId: number): DevJobLogs {
  return {
    jobId,
    files: [],
    lines: [],
    text: '',
    empty: true,
    truncated: false,
    updatedAt: null,
  };
}

export async function readJobLogs(job: DevJob): Promise<DevJobLogs> {
  const rawPath = job.logPath;
  if (!rawPath) return emptyLogs(job.id);

  let target: string;
  try {
    target = await realpath(path.resolve(rawPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyLogs(job.id);
    throw error;
  }
  const roots = await Promise.all(
    allowedLogRoots(job.id).map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return path.resolve(root);
      }
    }),
  );
  if (!roots.some((root) => isInside(root, target))) return emptyLogs(job.id);

  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyLogs(job.id);
    throw error;
  }

  const files: Array<{ name: string; path: string }> = [];
  if (info.isFile()) {
    files.push({ name: path.basename(target), path: target });
  } else if (info.isDirectory()) {
    const entries = await readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
      files.push({ name: entry.name, path: path.join(target, entry.name) });
    }
    files.sort((left, right) => left.name.localeCompare(right.name));
  }
  if (files.length === 0) return emptyLogs(job.id);

  const perFileBudget = Math.max(16 * 1024, Math.floor(MAX_BYTES / files.length));
  const sections: string[] = [];
  let truncated = false;
  let updatedAt: string | null = null;
  for (const file of files) {
    const fileStat = await stat(file.path);
    if (updatedAt === null || fileStat.mtime.toISOString() > updatedAt) {
      updatedAt = fileStat.mtime.toISOString();
    }
    const tail = await readTail(file.path, perFileBudget);
    if (tail.truncated) truncated = true;
    const body = redact(tail.text).replace(/\s+$/, '');
    sections.push(files.length === 1 ? body : `--- ${file.name} ---\n${body}`);
  }

  const text = sections.filter((section) => section !== '').join('\n\n');
  let lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length > MAX_LINES) {
    lines = lines.slice(-MAX_LINES);
    truncated = true;
  }
  return {
    jobId: job.id,
    files: files.map((file) => file.name),
    lines,
    text: lines.join('\n'),
    empty: lines.length === 0,
    truncated,
    updatedAt,
  };
}

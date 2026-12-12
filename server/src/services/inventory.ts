/**
 * Media inventory — "does every `media_files` row still describe a file on disk?"
 *
 * Why this module exists: `reconcile` only validates the *target path of an
 * archive operation* (its own publication window). A file that was copied in by
 * hand, renamed outside the app, or deleted by the user was never looked at
 * again, so a `verify_state='verified'` row could point at nothing and no
 * surface said so. This is the read-only audit that answers it — and the input
 * for the "重新下载该集 / 手动处理" decision the media library page shows.
 *
 * Three deliberate rules:
 *
 *  - **Bounded, not sweeping.** One call inspects one window of the table
 *    (`limit`/`offset`, ordered by `media_files.id`). A caller that wants the
 *    whole library advances `offset` by `checked`.
 *  - **Cheap by default.** A `stat` per row is all a default pass costs. File
 *    *contents* are only read when `hash:true`, and then the window is clamped
 *    to {@link INVENTORY_HASH_BUDGET} rows: hashing a 7 GB episode takes long
 *    enough that a bigger batch would hold the event loop's I/O queue.
 *  - **Two states carry the answer.** `missing` and `verified` are written
 *    straight to `verify_state`; the two *mismatch* kinds are written as
 *    `conflict` (the archive's own word for "record and file disagree") and told
 *    apart when read back: a size difference is visible from `stat`, a hash
 *    difference is not — so the reader re-stats a `conflict` row and calls it
 *    `size_mismatch` when the size differs, `hash_mismatch` when it does not.
 *    Nothing else is rewritten: a healthy `unverified`/`pending` row keeps its
 *    state, because a `stat` pass cannot stand in for a content check.
 *
 * Nothing here deletes a row or a file: a problem is a report plus a state flag,
 * never a repair. The only repair this phase offers is the existing
 * re-download path in the drama detail page.
 */

import { stat } from 'node:fs/promises';
import { all, run } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { nowIso, sha256File } from '../lib/util.ts';
import { recordEvent } from '../events.ts';
import { resolveMediaAbsolutePath } from './archive.ts';
import {
  WIRE_MEDIA_PROBLEM_TYPES,
  type WireInventoryScanResult,
  type WireMediaProblem,
  type WireMediaProblemType,
} from '../../../shared/wire.ts';

/** Default window of one scan (the route's default). */
export const INVENTORY_LIMIT_DEFAULT = 200;
/** Hard ceiling of one scan window. */
export const INVENTORY_LIMIT_MAX = 1000;
/**
 * Files hashed per call. Hashing is the only expensive step, so a `hash:true`
 * window is clamped to this many rows: a caller sweeping the library advances
 * `offset` by `checked`, exactly like the unhashed pass.
 */
export const INVENTORY_HASH_BUDGET = 20;
/** How many problem rows a scan answer carries back (the first N of its window). */
export const INVENTORY_SAMPLE_LIMIT = 20;
/** Default page size of `GET /api/library/problems`. */
export const PROBLEM_LIMIT_DEFAULT = 50;
/** Hard ceiling of a problems page. */
export const PROBLEM_LIMIT_MAX = 500;

/** One `media_files` row plus the joins a problem row needs. */
interface InventoryRow {
  id: number;
  drama_id: number;
  path: string;
  size_bytes: number;
  sha256: string;
  verify_state: string;
  quality: string | null;
  archived_at: string;
  season_number: number;
  episode_number: number;
  air_date: string | null;
  part: number | null;
  drama_title: string;
}

const INVENTORY_SELECT = `SELECT m.id, m.drama_id, m.path, m.size_bytes, m.sha256, m.verify_state,
       m.quality, m.archived_at,
       e.season_number, e.episode_number, e.air_date, e.part,
       d.title AS drama_title
  FROM media_files m
  JOIN episodes e ON e.id = m.episode_id
  JOIN dramas d ON d.id = m.drama_id`;

/** `missing` for an unreadable path: an EACCES file cannot be replayed either. */
type VerifyOutcome = 'ok' | WireMediaProblemType;

function problemDto(row: InventoryRow, outcome: WireMediaProblemType, verifyState: string): WireMediaProblem {
  return {
    mediaFileId: row.id,
    dramaId: row.drama_id,
    dramaTitle: row.drama_title,
    season: row.season_number,
    episode: row.episode_number,
    airDate: row.air_date ?? null,
    part: row.part ?? null,
    quality: row.quality ?? null,
    sizeBytes: row.size_bytes,
    relativePath: row.path,
    verifyState,
    outcome,
    archivedAt: row.archived_at,
  };
}

/** Absolute path of a row; a path escaping the media root is treated as absent. */
function absoluteOf(row: InventoryRow): string | null {
  try {
    return resolveMediaAbsolutePath(row.path);
  } catch {
    return null;
  }
}

/**
 * One row against the filesystem: existence → size → (optional) content.
 *
 * The order is the cheap-to-expensive order and also the precedence of the
 * outcome: a file that is not there cannot have a wrong size, and a file of the
 * wrong size is already reported without reading a byte of it.
 */
async function inspectRow(row: InventoryRow, hash: boolean): Promise<VerifyOutcome> {
  const absolute = absoluteOf(row);
  if (absolute === null) return 'missing';
  let size: number;
  try {
    const info = await stat(absolute);
    if (!info.isFile()) return 'missing';
    size = Number(info.size);
  } catch {
    return 'missing';
  }
  if (size !== Number(row.size_bytes)) return 'size_mismatch';
  if (!hash) return 'ok';
  try {
    const actual = await sha256File(absolute);
    return actual === row.sha256 ? 'ok' : 'hash_mismatch';
  } catch {
    return 'missing';
  }
}

/** The `verify_state` an outcome is stored as (see the module note). */
function storedStateOf(outcome: VerifyOutcome): string {
  if (outcome === 'ok') return 'verified';
  if (outcome === 'missing') return 'missing';
  return 'conflict';
}

/**
 * Inspect one window of `media_files`, write the state back, and answer a summary.
 *
 * Event contract: exactly one `storage` event per call, carrying counts only —
 * no path, no title (the media library page is where paths are shown).
 */
export async function scanMediaInventory(
  options: {
    dramaId?: number | null;
    limit?: number;
    offset?: number;
    hash?: boolean;
  } = {},
): Promise<WireInventoryScanResult> {
  const dramaId = options.dramaId ?? null;
  const offset = options.offset ?? 0;
  const hash = options.hash === true;
  const requestedLimit = options.limit ?? INVENTORY_LIMIT_DEFAULT;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > INVENTORY_LIMIT_MAX) {
    throw errors.badRequest(`每批条数必须是 1–${INVENTORY_LIMIT_MAX} 的整数`);
  }
  if (!Number.isInteger(offset) || offset < 0) throw errors.badRequest('偏移必须是不小于 0 的整数');
  // A hashed pass reads every file's content; keep the batch small enough that
  // the request stays interactive (see INVENTORY_HASH_BUDGET).
  const limit = hash ? Math.min(requestedLimit, INVENTORY_HASH_BUDGET) : requestedLimit;

  const where = dramaId === null ? '' : 'WHERE m.drama_id = ?';
  const windowParams: (string | number)[] = dramaId === null ? [] : [dramaId];
  const rows = all<InventoryRow>(
    `${INVENTORY_SELECT}
       ${where}
      ORDER BY m.id ASC
      LIMIT ? OFFSET ?`,
    ...windowParams,
    limit,
    offset,
  );

  let ok = 0;
  let missing = 0;
  let sizeMismatch = 0;
  let hashMismatch = 0;
  let restored = 0;
  const samples: WireMediaProblem[] = [];

  for (const row of rows) {
    const outcome = await inspectRow(row, hash);
    if (outcome === 'ok') ok += 1;
    else if (outcome === 'missing') missing += 1;
    else if (outcome === 'size_mismatch') sizeMismatch += 1;
    else hashMismatch += 1;

    const stored = storedStateOf(outcome);
    const current = row.verify_state;
    // Only two transitions are written: a problem state the audit can settle, and
    // a problem outcome. A healthy row that was `unverified`/`pending` is left
    // alone on purpose — a `stat` cannot confirm file *contents*, and rewriting it
    // to `verified` would claim a check this pass never made.
    const target =
      outcome === 'ok'
        ? current === 'missing' || current === 'conflict'
          ? 'verified'
          : null
        : current === stored
          ? null
          : stored;
    if (target !== null) {
      run('UPDATE media_files SET verify_state = ? WHERE id = ?', target, row.id);
      if (target === 'verified') restored += 1;
    }
    if (outcome !== 'ok' && samples.length < INVENTORY_SAMPLE_LIMIT) {
      samples.push(problemDto(row, outcome, target ?? current));
    }
  }

  const scannedAt = nowIso();
  const result: WireInventoryScanResult = {
    checked: rows.length,
    ok,
    missing,
    sizeMismatch,
    hashMismatch,
    restored,
    scannedAt,
    limit,
    offset,
    hash,
    samples,
  };

  recordEvent({
    category: 'storage',
    severity: missing + sizeMismatch + hashMismatch > 0 ? 'warning' : 'info',
    refType: dramaId === null ? 'media_file' : 'drama',
    refId: dramaId,
    message:
      `媒体库盘点：检查 ${rows.length} 个文件，缺失 ${missing}、大小不符 ${sizeMismatch}、` +
      `哈希不符 ${hashMismatch}，恢复 ${restored}${hash ? '（含哈希校验）' : ''}`,
    data: {
      checked: rows.length,
      ok,
      missing,
      sizeMismatch,
      hashMismatch,
      restored,
      offset,
      limit,
      hash,
      dramaId,
    },
  });
  return result;
}

/**
 * Every row that is a problem *right now*, classified by live truth.
 *
 * The query only narrows to rows the DB already flags (`missing`/`conflict`) —
 * a verified row is never stat-ed here — and then each one is re-checked, so the
 * list answers the current filesystem instead of a stale flag:
 *
 *  - file gone (or unreadable) → `missing`, whatever the flag said;
 *  - file present but a different size → `size_mismatch`;
 *  - file present at the recorded size but flagged `conflict` → `hash_mismatch`
 *    (a hash pass is the only thing that can have produced that flag);
 *  - file present at the recorded size and flagged `missing` → no longer a
 *    problem, dropped (the next scan will restore its state).
 *
 * Conflicts are few by construction (only a scan creates them), so the per-row
 * `stat` stays cheap; the page window is applied after classification so the
 * `total` of a type is exact.
 */
async function classifyProblemRows(dramaId: number | null): Promise<WireMediaProblem[]> {
  const where = dramaId === null ? '' : 'AND m.drama_id = ?';
  const params: (string | number)[] = dramaId === null ? [] : [dramaId];
  const rows = all<InventoryRow>(
    `${INVENTORY_SELECT}
      WHERE m.verify_state IN ('missing', 'conflict') ${where}
      ORDER BY m.id ASC`,
    ...params,
  );
  const problems: WireMediaProblem[] = [];
  for (const row of rows) {
    const absolute = absoluteOf(row);
    let size: number | null = null;
    if (absolute !== null) {
      try {
        const info = await stat(absolute);
        if (info.isFile()) size = Number(info.size);
      } catch {
        size = null;
      }
    }
    if (size === null) {
      problems.push(problemDto(row, 'missing', 'missing'));
      continue;
    }
    if (size !== Number(row.size_bytes)) {
      problems.push(problemDto(row, 'size_mismatch', 'conflict'));
      continue;
    }
    if (row.verify_state === 'conflict') {
      problems.push(problemDto(row, 'hash_mismatch', 'conflict'));
    }
  }
  return problems;
}

/**
 * One page of `GET /api/library/problems`.
 *
 * `counts` rides along because classification already walked every problem row:
 * three per-kind totals cost nothing extra here, and without them the page would
 * have to ask three more times just to label its own tabs.
 */
export interface MediaProblemPage {
  problems: WireMediaProblem[];
  /** Rows of the requested kind, ignoring the page window. */
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  counts: Record<WireMediaProblemType, number>;
}

export async function listMediaProblems(options: {
  type?: WireMediaProblemType;
  limit?: number;
  offset?: number;
  dramaId?: number | null;
}): Promise<MediaProblemPage> {
  const type = options.type ?? 'missing';
  if (!(WIRE_MEDIA_PROBLEM_TYPES as readonly string[]).includes(type)) {
    throw errors.badRequest(`问题类型必须是 ${WIRE_MEDIA_PROBLEM_TYPES.join(' / ')} 之一`);
  }
  const limit = options.limit ?? PROBLEM_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > PROBLEM_LIMIT_MAX) {
    throw errors.badRequest(`每页条数必须是 1–${PROBLEM_LIMIT_MAX} 的整数`);
  }
  const offset = options.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw errors.badRequest('偏移必须是不小于 0 的整数');

  const classified = await classifyProblemRows(options.dramaId ?? null);
  const counts: Record<WireMediaProblemType, number> = {
    missing: 0,
    size_mismatch: 0,
    hash_mismatch: 0,
  };
  for (const problem of classified) counts[problem.outcome] += 1;
  const matching = classified.filter((problem) => problem.outcome === type);
  const problems = matching.slice(offset, offset + limit);
  return {
    problems,
    total: matching.length,
    limit,
    offset,
    truncated: offset + problems.length < matching.length,
    counts,
  };
}

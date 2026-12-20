/**
 * Media-file facts — the one owner of the `media_files` row shape, the
 * `verify_state` vocabulary, the verify-state transitions, and the
 * "row × disk → ok / missing / size_mismatch / hash_mismatch" classification.
 *
 * Why this module exists: the media inventory (scan + problem page) and the
 * startup reconcile each stat-ed a media row and each carried its own copy of
 * the state rules; the availability literal was restated too. Here:
 *
 *  - {@link classifyMediaFile} is the single existence → size → content ladder.
 *  - {@link auditMediaFile} records the transition a scan earned and answers
 *    whether the row was restored.
 *  - {@link classifyFlaggedMediaFile} is the problem page's read for a row the
 *    DB already flags.
 *  - {@link markMediaFileMissing} / {@link markMediaFileMissingByPath} are the
 *    named transitions reconcile uses.
 *
 * Availability is deliberately NOT answered here: `units.alreadyHave` /
 * `units.usableMediaSql` stay the only availability entry (ADR-0007). This
 * module owns the vocabulary those consume.
 */

import { stat } from 'node:fs/promises';
import { run } from '../db/index.ts';
import { STAGED_MEDIA_PREFIX } from '../lib/media.ts';
import { sha256File } from '../lib/util.ts';
import { resolveMediaAbsolutePath } from './archive.ts';

/** Every `verify_state` this system writes. */
export const VERIFY_STATES = {
  verified: 'verified',
  missing: 'missing',
  conflict: 'conflict',
} as const;

export type VerifyState = (typeof VERIFY_STATES)[keyof typeof VERIFY_STATES];

/**
 * The states that make a row unavailable (ADR-0007): `missing` (no file at the
 * recorded path) and `conflict` (a file is there, but not the recorded episode).
 * The availability rule lives in `units.usableMediaSql()`; other modules refer
 * to this set instead of restating the literal.
 */
export const UNUSABLE_VERIFY_STATES = [VERIFY_STATES.missing, VERIFY_STATES.conflict] as const;

/**
 * The unusable set as a SQL predicate for a `media_files` alias in scope —
 * used by audit reads that only need the currently flagged rows.
 */
export function unusableVerifyStatesSql(alias: string): string {
  return `${alias}.verify_state IN (${UNUSABLE_VERIFY_STATES.map((state) => `'${state}'`).join(', ')})`;
}

/**
 * 用户可见媒体的单一 SQL 谓词：把 `@staging/...` 暂存分段挡在库/进度/日报/
 * 完成卡等面向用户的读取之外。
 *
 * 暂存行仍是「已归档、可用」的内部事实（`usableMediaSql` / units / 合并完整性
 * 继续包含它们，防重下并触发合并），所以在这些内部读取上不要叠这个谓词。
 * 前缀字面量只从 `lib/media.ts` 来，这里不复制字符串。
 */
export function visibleMediaSql(alias: string): string {
  return `${alias}.path NOT LIKE '${STAGED_MEDIA_PREFIX}%'`;
}

/** One `media_files` row. The only declaration of this shape in the codebase. */
export interface MediaFileRow {
  id: number;
  drama_id: number;
  episode_id: number;
  task_id: number | null;
  quality: string | null;
  path: string;
  size_bytes: number;
  sha256: string;
  verify_state: VerifyState;
  /** Split-期 segment (migration 027); NULL/1 = single or legacy row. */
  segment_index: number | null;
  /** Merge product marker (migration 028); NULL = ordinary segment/single row. */
  merged_at: string | null;
  /** Highest segment number covered by this merge product (migration 028). */
  merged_segment_count: number | null;
  /** Merged output duration in seconds (migration 028); NULL for segment rows. */
  duration_seconds: number | null;
  archived_at: string;
  created_at: string;
}

/** What one row × disk lookup says. */
export type MediaFileOutcome = 'ok' | 'missing' | 'size_mismatch' | 'hash_mismatch';
/** The problem subset of {@link MediaFileOutcome}. */
export type MediaFileProblemOutcome = Exclude<MediaFileOutcome, 'ok'>;

type ClassifiableRow = Pick<MediaFileRow, 'path' | 'size_bytes' | 'sha256'>;
type AuditableRow = Pick<MediaFileRow, 'id' | 'path' | 'size_bytes' | 'sha256' | 'verify_state'>;
type FlaggedRow = Pick<MediaFileRow, 'path' | 'size_bytes' | 'sha256' | 'verify_state'>;

/** Absolute path of a row; a path escaping the media root is treated as absent. */
function absoluteOf(row: Pick<MediaFileRow, 'path'>): string | null {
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
 * wrong size is already reported without reading a byte of it. An unreadable
 * path is `missing` — an EACCES file cannot be replayed either.
 */
export async function classifyMediaFile(
  row: ClassifiableRow,
  options: { hash?: boolean } = {},
): Promise<MediaFileOutcome> {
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
  if (options.hash !== true) return 'ok';
  try {
    const actual = await sha256File(absolute);
    return actual === row.sha256 ? 'ok' : 'hash_mismatch';
  } catch {
    return 'missing';
  }
}

/** The `verify_state` a problem outcome is stored as. */
function verifyStateForOutcome(outcome: MediaFileProblemOutcome): VerifyState {
  return outcome === 'missing' ? VERIFY_STATES.missing : VERIFY_STATES.conflict;
}

export interface MediaFileAuditResult {
  outcome: MediaFileOutcome;
  /** The `verify_state` the row holds after this audit's transition. */
  verifyState: VerifyState;
  /** Whether the audit rewrote the row. */
  changed: boolean;
  /** Whether a previously unusable row was restored to `verified`. */
  restored: boolean;
}

/**
 * Audit one row and write the one transition it earned.
 *
 * Only two transitions are written: a problem state the audit can settle
 * (`missing`/`conflict` → `verified`) and a problem outcome. A healthy row that
 * was `unverified`/`pending` is left alone on purpose — a `stat` pass cannot
 * confirm file *contents*, so rewriting it to `verified` would claim a check
 * this pass never made.
 */
export async function auditMediaFile(
  row: AuditableRow,
  options: { hash?: boolean } = {},
): Promise<MediaFileAuditResult> {
  const outcome = await classifyMediaFile(row, options);
  const current = row.verify_state;
  if (outcome === 'ok') {
    if (!(UNUSABLE_VERIFY_STATES as readonly VerifyState[]).includes(current)) {
      return { outcome, verifyState: current, changed: false, restored: false };
    }
    run('UPDATE media_files SET verify_state = ? WHERE id = ?', VERIFY_STATES.verified, row.id);
    return { outcome, verifyState: VERIFY_STATES.verified, changed: true, restored: true };
  }
  const stored = verifyStateForOutcome(outcome);
  if (current === stored) return { outcome, verifyState: current, changed: false, restored: false };
  run('UPDATE media_files SET verify_state = ? WHERE id = ?', stored, row.id);
  return { outcome, verifyState: stored, changed: true, restored: false };
}

export interface FlaggedMediaFileProblem {
  outcome: MediaFileProblemOutcome;
  /** The `verify_state` the problem is reported with (what the row is now). */
  verifyState: VerifyState;
}

/**
 * Classify a row the DB already flags (`missing`/`conflict`), answering what it
 * is *now*:
 *
 *  - file gone (or unreadable) → `missing`, whatever the flag said;
 *  - file present but a different size → `size_mismatch`;
 *  - file present at the recorded size but flagged `conflict` → `hash_mismatch`
 *    (a hash pass is the only thing that can have produced that flag);
 *  - file present at the recorded size and flagged `missing` → null, no longer
 *    a problem (the next scan will restore its state).
 */
export async function classifyFlaggedMediaFile(row: FlaggedRow): Promise<FlaggedMediaFileProblem | null> {
  const outcome = await classifyMediaFile(row, { hash: false });
  if (outcome === 'ok') {
    if (row.verify_state !== VERIFY_STATES.conflict) return null;
    return { outcome: 'hash_mismatch', verifyState: VERIFY_STATES.conflict };
  }
  return { outcome, verifyState: verifyStateForOutcome(outcome) };
}

/** Named transition: flag a media row missing by id (startup reconcile). */
export function markMediaFileMissing(id: number): boolean {
  return run('UPDATE media_files SET verify_state = ? WHERE id = ?', VERIFY_STATES.missing, id).changes > 0;
}

/**
 * Named transition: flag the row recorded at a path missing (a published
 * target that vanished before the operation could be finalized).
 */
export function markMediaFileMissingByPath(relativePath: string): boolean {
  return (
    run('UPDATE media_files SET verify_state = ? WHERE path = ?', VERIFY_STATES.missing, relativePath)
      .changes > 0
  );
}

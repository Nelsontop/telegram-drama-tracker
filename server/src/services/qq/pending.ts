/**
 * Pending-question codec (GLOSSARY: **pending-question codec**).
 *
 * One pending question is a discriminated union stored in three places:
 * `qq_commands.pending_*` scalars plus the choice / size-episode / size-message /
 * size-attachment child tables. This module is the only place that knows those
 * table and column names, the "absent key stays absent" wire rule, and the
 * `kind: 'drama' | 'source'` discriminator the web client consumes.
 *
 * Write: `savePendingQuestion` (scalars + child rows in one transaction).
 * Read:  `loadPendingQuestion` / `loadPendingQuestions` (columns → union).
 * Wire:  `pendingQuestionWire` (union → the exact `args` JSON the UI reads).
 *
 * The loader keeps absent optionals as `undefined`; only the wire drops them.
 * That way the absent-key rule exists once (here) and the loader still exposes
 * the same `typeof x !== 'number'` / `x ?? fallback` behaviour callers rely on.
 */

import { all, get, getDb, run, transaction } from '../../db/index.ts';
import type { AttachmentInfo, WebMessage } from '../../adapters/types.ts';
import type { Quality } from '../matcher.ts';
import type { SizeBlockedMatch } from './bind.ts';

/** One selectable candidate: a drama (`kind: 'drama'`) or a source (`'source'`). */
export interface ChoiceCandidate {
  kind: 'drama' | 'source';
  dramaId?: number;
  title?: string;
  sourceId?: number;
  matchedEpisodes?: number;
  bestQuality?: string | null;
  qualityFallback?: boolean;
}

/** "Which drama / which source?" question. `kind` is the existing wire value. */
export interface ChoiceArgs {
  kind: 'drama' | 'source';
  candidates: ChoiceCandidate[];
}

/** "These episodes are below the size floor — accept?" question. */
export interface SizeAcceptArgs {
  kind: 'size_accept';
  title: string;
  sourceId: number;
  sourceTitle: string;
  sizeFloorBytes: number;
  /** Set when the question came from an existing drama (`continueWatch`). */
  dramaId: number | null;
  episodes: SizeBlockedMatch[];
  /**
   * The discovery messages themselves (serializable WebMessage shape). Storing
   * them lets acceptance ingest the exact posts even when they are far outside
   * the initial catch-up window.
   */
  messages: WebMessage[];
}

export type PendingQuestion = ChoiceArgs | SizeAcceptArgs;

/** The local complement of `pending` on one command (answer bookkeeping). */
export interface SavePendingOptions {
  /**
   * Value of `pending_action` (e.g. `accept`). Pending saves reset it to NULL
   * unless given; an explicit answer wins over the reset (same precedence the
   * old inline scalar write had).
   */
  action?: string | null;
}

/** Answer metadata the UI appends once the user has answered. */
export interface PendingAnswerMeta {
  action?: string | null;
  subscriptionId?: number | null;
}

/* --------------------------------------------------------------- scalars */

/** Scalar columns of `qq_commands` owned by the pending question. */
const PENDING_SCALAR_COLUMNS = [
  'pending_kind',
  'pending_action',
  'pending_title',
  'pending_source_id',
  'pending_source_title',
  'pending_size_floor_bytes',
  'pending_drama_id',
] as const;

function pendingScalarValues(
  pending: PendingQuestion | null,
  action: string | null,
): (string | number | null)[] {
  if (pending !== null && pending.kind === 'size_accept') {
    return [
      'size_accept',
      action,
      pending.title,
      pending.sourceId,
      pending.sourceTitle,
      pending.sizeFloorBytes,
      pending.dramaId,
    ];
  }
  return [pending === null ? null : pending.kind, action, null, null, null, null, null];
}

interface PendingScalarRow {
  id: number;
  pending_kind: string | null;
  pending_title: string | null;
  pending_source_id: number | null;
  pending_source_title: string | null;
  pending_size_floor_bytes: number | null;
  pending_drama_id: number | null;
}

const PENDING_SCALAR_SELECT = `id, pending_kind, pending_title, pending_source_id,
            pending_source_title, pending_size_floor_bytes, pending_drama_id`;

/* ---------------------------------------------------------------- writes */

const PENDING_CHILD_TABLES = [
  'qq_command_choices',
  'qq_command_size_episodes',
  'qq_command_size_messages',
  'qq_command_size_attachments',
] as const;

function clearPendingChildren(commandId: number): void {
  for (const table of PENDING_CHILD_TABLES) {
    run(`DELETE FROM ${table} WHERE command_id = ?`, commandId);
  }
}

/**
 * Rewrites the child rows of a pending question (`sort_order` = array index,
 * `message_order` = index in the messages array). Caller owns the transaction.
 */
function replacePendingChildren(commandId: number, pending: PendingQuestion | null): void {
  clearPendingChildren(commandId);
  if (pending === null) return;
  if (pending.kind === 'size_accept') {
    pending.episodes.forEach((episode, index) => {
      const sizeBytes =
        typeof episode.sizeBytes === 'number' && Number.isFinite(episode.sizeBytes)
          ? Math.trunc(episode.sizeBytes)
          : 0;
      run(
        `INSERT INTO qq_command_size_episodes
           (command_id, sort_order, season, episode, quality, size_bytes, file_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        commandId,
        index,
        Math.trunc(episode.season),
        Math.trunc(episode.episode),
        episode.quality ?? null,
        sizeBytes,
        typeof episode.fileName === 'string' ? episode.fileName : '',
      );
    });
    pending.messages.forEach((message, messageOrder) => {
      run(
        `INSERT INTO qq_command_size_messages
           (command_id, sort_order, message_key, link, text, posted_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        commandId,
        messageOrder,
        String(message.messageKey ?? ''),
        typeof message.link === 'string' ? message.link : null,
        String(message.text ?? ''),
        String(message.postedAt ?? ''),
      );
      (message.attachments ?? []).forEach((attachment, sortOrder) => {
        run(
          `INSERT INTO qq_command_size_attachments
             (command_id, message_order, sort_order, attachment_key, file_name, size_bytes, mime_type)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          commandId,
          messageOrder,
          sortOrder,
          String(attachment.attachmentKey ?? ''),
          String(attachment.fileName ?? ''),
          typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
            ? Math.trunc(attachment.sizeBytes)
            : null,
          attachment.mimeType ?? null,
        );
      });
    });
    return;
  }
  pending.candidates.forEach((candidate, index) => {
    run(
      `INSERT INTO qq_command_choices
         (command_id, sort_order, kind, drama_id, title, source_id, matched_episodes,
          best_quality, quality_fallback)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commandId,
      index,
      candidate.kind,
      typeof candidate.dramaId === 'number' ? candidate.dramaId : null,
      candidate.title ?? null,
      typeof candidate.sourceId === 'number' ? candidate.sourceId : null,
      typeof candidate.matchedEpisodes === 'number' ? candidate.matchedEpisodes : null,
      candidate.bestQuality ?? null,
      // `undefined`/`null` means "key absent"; 0/false stays explicit.
      candidate.qualityFallback === undefined || candidate.qualityFallback === null
        ? null
        : candidate.qualityFallback
          ? 1
          : 0,
    );
  });
}

/**
 * Replaces the whole pending question of one command: the seven scalar columns
 * and every child table, atomically. `null` clears it (stale child rows too).
 *
 * `updated_at` is deliberately not touched: the caller owns that column (the
 * workflow sets it in the surrounding command update).
 *
 * S9a: no production caller passes `null` (only `test/82` covers the clear path), so the `null` branch below is a later deletion candidate.
 */
export function savePendingQuestion(
  commandId: number,
  pending: PendingQuestion | null,
  options: SavePendingOptions = {},
): void {
  const apply = (): void => {
    const values = pendingScalarValues(pending, options.action ?? null);
    run(
      `UPDATE qq_commands SET ${PENDING_SCALAR_COLUMNS.map((column) => `${column} = ?`).join(', ')}
        WHERE id = ?`,
      ...values,
      commandId,
    );
    replacePendingChildren(commandId, pending);
  };
  // Scalars + child rows of one question must land together (and merge into an
  // outer command transaction instead of nesting BEGIN).
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

/* ----------------------------------------------------------------- reads */

interface ChoiceRow {
  command_id: number;
  kind: string;
  drama_id: number | null;
  title: string | null;
  source_id: number | null;
  matched_episodes: number | null;
  best_quality: string | null;
  quality_fallback: number | null;
}

interface SizeEpisodeRow {
  command_id: number;
  season: number;
  episode: number;
  quality: string | null;
  size_bytes: number | null;
  file_name: string;
}

interface SizeMessageRow {
  command_id: number;
  sort_order: number;
  message_key: string;
  link: string | null;
  text: string;
  posted_at: string;
}

interface SizeAttachmentRow {
  command_id: number;
  message_order: number;
  attachment_key: string;
  file_name: string;
  size_bytes: number | null;
  mime_type: string | null;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * Single "absent key stays absent" rule: own keys whose value is `undefined` or
 * `null` are dropped, everything else (including `false` and `0`) survives.
 * Used by the loader and the wire so the rule exists once.
 */
function stripAbsent<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined && item !== null) out[key] = item;
  }
  return out as T;
}

function choiceCandidateFromRow(
  row: ChoiceRow,
  fallbackKind: 'drama' | 'source',
): ChoiceCandidate {
  return stripAbsent<ChoiceCandidate>({
    kind: row.kind === 'drama' || row.kind === 'source' ? row.kind : fallbackKind,
    dramaId: row.drama_id === null ? undefined : Number(row.drama_id),
    title: row.title ?? undefined,
    sourceId: row.source_id === null ? undefined : Number(row.source_id),
    matchedEpisodes: row.matched_episodes === null ? undefined : Number(row.matched_episodes),
    bestQuality: row.best_quality ?? undefined,
    qualityFallback:
      row.quality_fallback === null ? undefined : Number(row.quality_fallback) !== 0,
  });
}

function sizeAcceptFromRows(
  row: PendingScalarRow,
  episodes: SizeEpisodeRow[],
  messages: SizeMessageRow[],
  attachments: SizeAttachmentRow[],
): SizeAcceptArgs | null {
  const title = (row.pending_title ?? '').trim();
  if (title === '') return null;
  if (row.pending_source_id === null || !Number.isInteger(row.pending_source_id)) return null;

  const episodesOut: SizeBlockedMatch[] = episodes.map((item) => ({
    season: Number(item.season),
    episode: Number(item.episode),
    quality: item.quality as Quality | null,
    sizeBytes: Number(item.size_bytes ?? 0) > 0 ? Number(item.size_bytes) : 0,
    fileName: item.file_name,
  }));
  if (episodesOut.length === 0) return null;

  const attachmentsByMessage = new Map<number, AttachmentInfo[]>();
  for (const attachment of attachments) {
    const list = attachmentsByMessage.get(Number(attachment.message_order)) ?? [];
    list.push({
      attachmentKey: attachment.attachment_key,
      fileName: attachment.file_name,
      sizeBytes: attachment.size_bytes === null ? null : Number(attachment.size_bytes),
      mimeType: attachment.mime_type,
    });
    attachmentsByMessage.set(Number(attachment.message_order), list);
  }

  const messagesOut: WebMessage[] = messages.map((item) => ({
    messageKey: item.message_key,
    link: item.link,
    text: item.text,
    postedAt: item.posted_at,
    attachments: attachmentsByMessage.get(Number(item.sort_order)) ?? [],
  }));

  return {
    kind: 'size_accept',
    title,
    sourceId: Number(row.pending_source_id),
    sourceTitle: row.pending_source_title ?? '',
    sizeFloorBytes:
      Number(row.pending_size_floor_bytes ?? 0) > 0
        ? Number(row.pending_size_floor_bytes)
        : 0,
    dramaId: row.pending_drama_id === null ? null : Number(row.pending_drama_id),
    episodes: episodesOut,
    messages: messagesOut,
  };
}

function groupByCommand<T extends { command_id: number }>(rows: T[]): Map<number, T[]> {
  const grouped = new Map<number, T[]>();
  for (const row of rows) {
    const list = grouped.get(row.command_id) ?? [];
    list.push(row);
    grouped.set(row.command_id, list);
  }
  return grouped;
}

/**
 * Batch read for list endpoints: one query per table for the whole page (no
 * N+1) and the exact same union values `loadPendingQuestion` returns.
 */
export function loadPendingQuestions(commandIds: number[]): Map<number, PendingQuestion> {
  const result = new Map<number, PendingQuestion>();
  const ids = [...new Set(commandIds)];
  if (ids.length === 0) return result;

  const rows = all<PendingScalarRow>(
    `SELECT ${PENDING_SCALAR_SELECT} FROM qq_commands WHERE id IN (${placeholders(ids.length)})`,
    ...ids,
  );
  const choiceIds = rows
    .filter((row) => row.pending_kind === 'drama' || row.pending_kind === 'source')
    .map((row) => Number(row.id));
  const sizeIds = rows
    .filter((row) => row.pending_kind === 'size_accept')
    .map((row) => Number(row.id));

  const choicesByCommand =
    choiceIds.length === 0
      ? new Map<number, ChoiceRow[]>()
      : groupByCommand(
          all<ChoiceRow>(
            `SELECT command_id, kind, drama_id, title, source_id, matched_episodes,
                    best_quality, quality_fallback
               FROM qq_command_choices WHERE command_id IN (${placeholders(choiceIds.length)})
              ORDER BY command_id ASC, sort_order ASC`,
            ...choiceIds,
          ),
        );
  const episodesByCommand =
    sizeIds.length === 0
      ? new Map<number, SizeEpisodeRow[]>()
      : groupByCommand(
          all<SizeEpisodeRow>(
            `SELECT command_id, season, episode, quality, size_bytes, file_name
               FROM qq_command_size_episodes
              WHERE command_id IN (${placeholders(sizeIds.length)})
              ORDER BY command_id ASC, sort_order ASC`,
            ...sizeIds,
          ),
        );
  const messagesByCommand =
    sizeIds.length === 0
      ? new Map<number, SizeMessageRow[]>()
      : groupByCommand(
          all<SizeMessageRow>(
            `SELECT command_id, sort_order, message_key, link, text, posted_at
               FROM qq_command_size_messages
              WHERE command_id IN (${placeholders(sizeIds.length)})
              ORDER BY command_id ASC, sort_order ASC`,
            ...sizeIds,
          ),
        );
  const attachmentsByCommand =
    sizeIds.length === 0
      ? new Map<number, SizeAttachmentRow[]>()
      : groupByCommand(
          all<SizeAttachmentRow>(
            `SELECT command_id, message_order, attachment_key, file_name, size_bytes, mime_type
               FROM qq_command_size_attachments
              WHERE command_id IN (${placeholders(sizeIds.length)})
              ORDER BY command_id ASC, message_order ASC, sort_order ASC`,
            ...sizeIds,
          ),
        );

  for (const row of rows) {
    const commandId = Number(row.id);
    if (row.pending_kind === 'drama' || row.pending_kind === 'source') {
      const candidates = (choicesByCommand.get(commandId) ?? []).map((item) =>
        choiceCandidateFromRow(item, row.pending_kind === 'source' ? 'source' : 'drama'),
      );
      result.set(commandId, { kind: row.pending_kind, candidates });
      continue;
    }
    if (row.pending_kind === 'size_accept') {
      const sizeAccept = sizeAcceptFromRows(
        row,
        episodesByCommand.get(commandId) ?? [],
        messagesByCommand.get(commandId) ?? [],
        attachmentsByCommand.get(commandId) ?? [],
      );
      if (sizeAccept !== null) result.set(commandId, sizeAccept);
    }
  }
  return result;
}

/** Rebuilds the pending question of one command, or `null` when there is none. */
export function loadPendingQuestion(commandId: number): PendingQuestion | null {
  return loadPendingQuestions([commandId]).get(Number(commandId)) ?? null;
}

/* ------------------------------------------------------------------ wire */

/**
 * Absent-key rule (single implementation): a candidate key exists only when the
 * value is present. `null` never survives into the wire shape; `false` does.
 */
function choiceCandidateWire(candidate: ChoiceCandidate): Record<string, unknown> {
  return stripAbsent<Record<string, unknown>>({ ...candidate });
}

/**
 * The exact `args` object the web client reads. Pending questions rebuild it
 * from the columns/child rows (migration 021 shape), not from `args_json`.
 */
export function pendingQuestionWire(
  pending: PendingQuestion,
  answer: PendingAnswerMeta = {},
): Record<string, unknown> {
  if (pending.kind !== 'size_accept') {
    return { kind: pending.kind, candidates: pending.candidates.map(choiceCandidateWire) };
  }
  const wire: Record<string, unknown> = {
    kind: 'size_accept',
    title: pending.title,
    sourceId: pending.sourceId,
    sourceTitle: pending.sourceTitle,
    sizeFloorBytes: pending.sizeFloorBytes,
    dramaId: pending.dramaId,
    episodes: pending.episodes.map((episode) => ({
      season: Number(episode.season),
      episode: Number(episode.episode),
      quality: episode.quality,
      sizeBytes: Number(episode.sizeBytes),
      fileName: episode.fileName,
    })),
    messages: pending.messages.map((message) => ({
      messageKey: message.messageKey,
      link: message.link,
      text: message.text,
      postedAt: message.postedAt,
      attachments: (message.attachments ?? []).map((attachment) => ({
        attachmentKey: attachment.attachmentKey,
        fileName: attachment.fileName,
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
      })),
    })),
  };
  // The accepted answer is only meaningful once the user answered.
  if (answer.action !== undefined && answer.action !== null) {
    wire.action = answer.action;
    wire.subscriptionId = answer.subscriptionId ?? null;
  }
  return wire;
}

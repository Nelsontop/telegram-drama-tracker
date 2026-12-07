import type { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { getDb, isDbInitialized, run, transaction } from './db/index.ts';
import { nowIso } from './lib/util.ts';

export type EventSeverity = 'info' | 'warning' | 'error';

export interface AppEvent {
  id: number;
  createdAt: string;
  severity: EventSeverity;
  category: string;
  refType: string | null;
  refId: string | null;
  message: string;
  data: unknown;
}

/** Everything one `events` row needs, without the database handle. */
export interface RecordEventInput {
  severity?: EventSeverity;
  category: string;
  refType?: string | null;
  refId?: string | number | null;
  message: string;
  data?: unknown;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(200);

/** Monotonic counter for `publishEvent` ids (negative: not persisted). */
let ephemeralEventId = 0;

const INSERT_EVENT_SQL = `INSERT INTO events (created_at, severity, category, ref_type, ref_id, message, data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** The seven bound values of one `events` row, in statement order. */
function eventValues(input: RecordEventInput, createdAt: string): (string | null)[] {
  return [
    createdAt,
    input.severity ?? 'info',
    input.category,
    input.refType ?? null,
    input.refId == null ? null : String(input.refId),
    input.message,
    input.data === undefined ? null : JSON.stringify(input.data),
  ];
}

/**
 * Insert one row and answer the value both the SSE fanout and the caller see.
 *
 * The shared handle deliberately goes through `run()`: that is the statement
 * seam of `db/index.ts` (a `prepare()` per call today, a statement cache later),
 * so the single-event path inherits whatever that seam gains. A caller-supplied
 * handle (tests opening their own `DatabaseSync`) prepares on that connection.
 */
function writeEventRow(db: DatabaseSync, input: RecordEventInput, createdAt: string): AppEvent {
  const values = eventValues(input, createdAt);
  const id =
    isDbInitialized() && db === getDb()
      ? run(INSERT_EVENT_SQL, ...values).lastInsertRowid
      : Number(db.prepare(INSERT_EVENT_SQL).run(...values).lastInsertRowid);
  return {
    id,
    createdAt,
    severity: input.severity ?? 'info',
    category: input.category,
    refType: input.refType ?? null,
    refId: input.refId == null ? null : String(input.refId),
    message: input.message,
    data: input.data ?? null,
  };
}

/**
 * Join the caller's transaction, or open exactly one for the whole batch.
 *
 * `node:sqlite` refuses a nested `BEGIN`, so "a transaction is already open" is
 * asked of the connection itself (`db.isTransaction`) rather than tracked in a
 * module flag — a flag desyncs the moment another module opens a transaction
 * around this call, which is exactly what the rest of the codebase does (see the
 * `atomically` helpers in `catalog` / `subscriptions` / `task-queue` /
 * `drama-progress`).
 */
function atomically<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  // The shared handle goes through the one transaction primitive in `db/index`,
  // so a future change there (busy retry, savepoints) also lands here.
  if (isDbInitialized() && db === getDb()) return transaction(fn);
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function recordEvent(input: RecordEventInput & { db?: DatabaseSync }): AppEvent {
  const db = input.db ?? getDb();
  const event = writeEventRow(db, input, nowIso());
  emitter.emit('event', event);
  return event;
}

/**
 * Write a batch of events; the same rows/ids/`data_json` as calling
 * `recordEvent()` once per item, at one commit instead of N.
 *
 * Contract:
 *  - **joins the caller's transaction** when the handle is already inside one
 *    (never opens a nested `BEGIN`);
 *  - otherwise the whole batch is **one** transaction, so a caller that forgot
 *    to open one still pays a single WAL commit instead of one per row;
 *  - SSE emissions keep their order and happen after the rows were written — a
 *    batch this call wrapped emits after `COMMIT`. A caller that joined an outer
 *    transaction emits before that outer commit: subscribers can then see an
 *    event whose caller transaction rolls back afterwards (the same window
 *    `recordEvent` has always had when called inside any transaction).
 *
 * The batch must stay small and synchronous: no `await`/network IO between the
 * rows, or the transaction would be held open across the event loop.
 */
export function recordEvents(
  batch: readonly RecordEventInput[],
  db: DatabaseSync = getDb(),
): AppEvent[] {
  if (batch.length === 0) return [];
  const events = atomically(db, () => batch.map((input) => writeEventRow(db, input, nowIso())));
  for (const event of events) emitter.emit('event', event);
  return events;
}

/** Server-sent-events fanout. A late subscriber must re-read full state via REST. */
export function subscribeEvents(listener: (event: AppEvent) => void): () => void {
  emitter.on('event', listener);
  return () => emitter.off('event', listener);
}

/**
 * Broadcast-only event: goes to the live SSE subscribers but is never written to
 * the `events` table. Used for high-frequency refresh hints (download progress)
 * that must not pollute the activity log. Ephemeral ids are negative so a client
 * can tell them apart from persisted rows.
 */
export function publishEvent(input: {
  category: string;
  message?: string;
  severity?: EventSeverity;
  refType?: string | null;
  refId?: string | number | null;
  data?: unknown;
}): AppEvent {
  const event: AppEvent = {
    id: -(++ephemeralEventId),
    createdAt: nowIso(),
    severity: input.severity ?? 'info',
    category: input.category,
    refType: input.refType ?? null,
    refId: input.refId == null ? null : String(input.refId),
    message: input.message ?? input.category,
    data: input.data ?? null,
  };
  emitter.emit('event', event);
  return event;
}

export function recentEvents(limit = 50): AppEvent[] {
  const rows = getDb()
    .prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
    .all(limit) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: Number(row.id),
    createdAt: String(row.created_at),
    severity: String(row.severity) as EventSeverity,
    category: String(row.category),
    refType: row.ref_type == null ? null : String(row.ref_type),
    refId: row.ref_id == null ? null : String(row.ref_id),
    message: String(row.message),
    data: row.data_json == null ? null : JSON.parse(String(row.data_json)),
  }));
}

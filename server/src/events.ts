import type { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { getDb } from './db/index.ts';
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

const emitter = new EventEmitter();
emitter.setMaxListeners(200);

/** Monotonic counter for `publishEvent` ids (negative: not persisted). */
let ephemeralEventId = 0;

export function recordEvent(input: {
  severity?: EventSeverity;
  category: string;
  refType?: string | null;
  refId?: string | number | null;
  message: string;
  data?: unknown;
  db?: DatabaseSync;
}): AppEvent {
  const db = input.db ?? getDb();
  const createdAt = nowIso();
  const result = db
    .prepare(
      `INSERT INTO events (created_at, severity, category, ref_type, ref_id, message, data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      createdAt,
      input.severity ?? 'info',
      input.category,
      input.refType ?? null,
      input.refId == null ? null : String(input.refId),
      input.message,
      input.data === undefined ? null : JSON.stringify(input.data),
    );
  const event: AppEvent = {
    id: Number(result.lastInsertRowid),
    createdAt,
    severity: input.severity ?? 'info',
    category: input.category,
    refType: input.refType ?? null,
    refId: input.refId == null ? null : String(input.refId),
    message: input.message,
    data: input.data ?? null,
  };
  emitter.emit('event', event);
  return event;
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

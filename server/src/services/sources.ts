import { all, get, run } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';
import { AppError, errors } from '../lib/errors.ts';
import { getAdapter } from '../runtime.ts';
import { recordEvent } from '../events.ts';
import {
  isAdapterError,
  type ChannelInfo,
  type TelegramConnectionState,
} from '../adapters/types.ts';
import {
  ensureReady,
  isTelegramSessionRevoked,
  markAuthRequired,
  refreshStatusFromAdapter,
  sanitizeTelegramText,
  toTelegramAppError,
} from './telegram.ts';

/** Source health vocabulary (contract §3). */
export type SourceHealth = 'unknown' | 'healthy' | 'reauth_required' | 'error';

export interface SourceDto {
  id: number;
  channelKey: string;
  title: string;
  username: string | null;
  health: SourceHealth;
  lastScanAt: string | null;
  lastError: string | null;
  cursor: string | null;
  createdAt: string;
}

export interface ScanSourceResult {
  scanned: boolean;
  messages: number;
  cursor: string | null;
  health: SourceHealth;
}

interface SourceRow {
  id: number;
  channel_key: string;
  /** `channel` | `bot`（migration 029）。机器人来源不参与扫描。 */
  kind: string;
  title: string;
  username: string | null;
  health: string;
  last_scan_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function toDto(row: SourceRow): SourceDto {
  return {
    id: row.id,
    channelKey: row.channel_key,
    title: row.title,
    username: row.username,
    health: row.health as SourceHealth,
    lastScanAt: row.last_scan_at,
    lastError: sanitizeTelegramText(row.last_error),
    // Kept in the DTO for API compatibility. `subscription_cursors` is the
    // authoritative scan position (migration 010); the legacy per-source JSON
    // column is no longer read or written.
    cursor: null,
    createdAt: row.created_at,
  };
}

function getRow(id: number): SourceRow | undefined {
  return get<SourceRow>('SELECT * FROM sources WHERE id = ?', id);
}

function getRowByChannelKey(channelKey: string): SourceRow | undefined {
  return get<SourceRow>('SELECT * FROM sources WHERE channel_key = ?', channelKey);
}

/**
 * 频道来源列表。机器人来源（`kind='bot'`，feat-12-05-bot-query）是资源查询
 * 入口而不是可扫描来源：它不出现在 `/api/sources`，扫描返回 409
 * `bot_source_not_scannable`，调度也不会选中它（见 `applyAdapterStateToSources`）。
 */
export function listSources(): SourceDto[] {
  return all<SourceRow>(
    "SELECT * FROM sources WHERE kind = 'channel' ORDER BY id ASC",
  ).map(toDto);
}

/**
 * Reflect the live authorization state onto persisted sources: after a revoke
 * (or explicit disconnect) every source asks for re-authorization; after a
 * successful connect it becomes unknown until the next successful scan.
 *
 * A freshly started process reports `disconnected` with `lastError === null`
 * before it has restored the persisted browser profile. That transient state
 * must not demote healthy sources — an explicit revocation, an adapter-reported
 * authorization error, or an admin logout does.
 */
export function applyAdapterStateToSources(
  state: TelegramConnectionState,
  context: { authError?: string | null } = {},
): void {
  const now = nowIso();
  if (state === 'ready') {
    run(
      `UPDATE sources SET health = 'unknown', last_error = NULL, updated_at = ?
       WHERE health = 'reauth_required' AND kind = 'channel'`,
      now,
    );
    return;
  }
  const revoked = isTelegramSessionRevoked() || Boolean(context.authError);
  if (state === 'disconnected' && !revoked) {
    // Restart / not-yet-reconnected window: keep the persisted health.
    return;
  }
  run(
    `UPDATE sources SET health = 'reauth_required',
       last_error = COALESCE(last_error, 'Telegram 授权已失效，请重新授权'),
       updated_at = ?
     WHERE health != 'reauth_required' AND kind = 'channel'`,
    now,
  );
}

/** Refresh adapter state and apply it to source health. Never throws. */
export async function syncSourcesWithAdapterState(): Promise<TelegramConnectionState> {
  let state: TelegramConnectionState = 'disconnected';
  let authError: string | null = null;
  try {
    const status = await refreshStatusFromAdapter();
    state = status.state;
    authError = status.lastError;
  } catch {
    state = 'disconnected';
  }
  applyAdapterStateToSources(state, { authError });
  return state;
}

export function sourceHealthSummary(): { count: number; healthy: number } {
  const countRow = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sources WHERE kind = 'channel'",
  );
  const healthyRow = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sources WHERE health = 'healthy' AND kind = 'channel'",
  );
  return { count: Number(countRow?.n ?? 0), healthy: Number(healthyRow?.n ?? 0) };
}

export function markAllSourcesReauthRequired(message: string): void {
  run(
    `UPDATE sources SET health = 'reauth_required', last_error = ?, updated_at = ?`,
    message,
    nowIso(),
  );
}

export function getSource(id: number): SourceDto | null {
  const row = getRow(id);
  return row ? toDto(row) : null;
}

/**
 * Adds a source after proving the channel is readable through the adapter.
 * A channel that resolves to the same stable key is returned as-is
 * (`duplicate: true`) instead of creating a second row.
 */
export async function addSource(
  channelQuery: string,
): Promise<{ source: SourceDto; duplicate: boolean }> {
  try {
    await ensureReady();
  } catch (error) {
    throw toTelegramAppError(error);
  }

  let resolved: ChannelInfo | null;
  try {
    resolved = await getAdapter().resolveChannel(channelQuery);
  } catch (error) {
    throw toTelegramAppError(error);
  }
  if (!resolved) {
    throw errors.unprocessable('频道不存在或无法访问，未创建来源', { channel: channelQuery });
  }
  if (!resolved.accessible) {
    throw errors.unprocessable(resolved.reason ?? '频道不可访问，未创建来源', {
      channel: resolved.channelKey,
      reason: resolved.reason,
    });
  }

  const existing = getRowByChannelKey(resolved.channelKey);
  if (existing) {
    return { source: toDto(existing), duplicate: true };
  }

  const now = nowIso();
  let insertedId: number;
  try {
    const result = run(
      `INSERT INTO sources
         (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'unknown', NULL, NULL, ?, ?)`,
      resolved.channelKey,
      resolved.title,
      resolved.username,
      now,
      now,
    );
    insertedId = result.lastInsertRowid;
  } catch (error) {
    // Concurrent add of the same channel: return the winner's row.
    const winner = getRowByChannelKey(resolved.channelKey);
    if (winner) return { source: toDto(winner), duplicate: true };
    throw error;
  }

  const row = getRow(insertedId);
  if (!row) throw errors.internal('来源写入后无法读取');
  recordEvent({
    category: 'sources',
    refType: 'source',
    refId: row.id,
    message: `新增来源「${row.title}」`,
    data: { channelKey: row.channel_key },
  });
  return { source: toDto(row), duplicate: false };
}

/** Deletes a source unless a subscription still references it (409). */
export function deleteSource(id: number): void {
  const row = getRow(id);
  if (!row) throw errors.notFound('来源不存在');
  const refs = get<{ n: number }>('SELECT COUNT(*) AS n FROM subscriptions WHERE source_id = ?', id);
  const referenceCount = Number(refs?.n ?? 0);
  if (referenceCount > 0) {
    throw errors.conflict('来源仍被订阅引用，无法删除', { subscriptions: referenceCount });
  }
  run('DELETE FROM sources WHERE id = ?', id);
  recordEvent({
    category: 'sources',
    refType: 'source',
    refId: id,
    message: `删除来源「${row.title}」`,
    data: { channelKey: row.channel_key },
  });
}

/**
 * Scans one page from a source immediately, persisting last_scan_at / health.
 * Deliberately never creates download tasks (contract §3). The page cursor is
 * only returned to the caller; there is no shared source-level cursor any more
 * (`sources.cursor_json` was dropped by migration 017; per-subscription cursors
 * are authoritative).
 */
export async function scanSource(id: number): Promise<ScanSourceResult> {
  const row = getRow(id);
  if (!row) throw errors.notFound('来源不存在');
  if (row.kind === 'bot') {
    // 机器人来源不是频道：扫描它只会把片单消息误当成资源候选。
    throw new AppError(
      409,
      'bot_source_not_scannable',
      '机器人来源不能按频道扫描，请使用机器人查询接口',
      { sourceId: row.id, channelKey: row.channel_key },
    );
  }

  try {
    await ensureReady();
    const page = await getAdapter().scan({ channelKey: row.channel_key, cursor: null });
    const now = nowIso();
    run(
      `UPDATE sources
         SET last_scan_at = ?, health = 'healthy', last_error = NULL, updated_at = ?
       WHERE id = ?`,
      now,
      now,
      id,
    );
    recordEvent({
      category: 'sources',
      refType: 'source',
      refId: id,
      message: `来源「${row.title}」扫描完成，读取 ${page.messages.length} 条消息`,
      data: { messages: page.messages.length, cursor: page.nextCursor },
    });
    return {
      scanned: true,
      messages: page.messages.length,
      cursor: page.nextCursor,
      health: 'healthy',
    };
  } catch (error) {
    const now = nowIso();
    const code = isAdapterError(error) ? error.code : 'unknown';
    const message = sanitizeTelegramText(error instanceof Error ? error.message : String(error));
    const health: SourceHealth =
      code === 'unauthorized' || code === 'not_connected' ? 'reauth_required' : 'error';
    run(
      'UPDATE sources SET health = ?, last_error = ?, updated_at = ? WHERE id = ?',
      health,
      message,
      now,
      id,
    );
    if (code === 'unauthorized') markAuthRequired('授权已失效，请重新授权');
    recordEvent({
      severity: 'warning',
      category: 'sources',
      refType: 'source',
      refId: id,
      message: `来源「${row.title}」扫描失败`,
      data: { code, health },
    });
    throw toTelegramAppError(error);
  }
}

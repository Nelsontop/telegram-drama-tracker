/**
 * 常驻值守异常单存储层（Slice 1）。
 *
 * 只做持久化与状态机执行：规则产出 `WatchdogFinding` 后由 `upsertFinding`
 * 去重落库；后续切片通过本模块读取/迁移/静音/结案，并追加审计事件。
 * 所有公开写函数都接受显式 `now: Date`，测试可以完全不依赖真实时间。
 */

import { all, get, getDb, run, transaction } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { safeJsonParse } from '../../lib/util.ts';
import {
  WATCHDOG_INCIDENT_STATUSES,
  canTransitionWatchdog,
  isWatchdogIncidentStatus,
  isWatchdogSeverity,
} from './types.ts';
import type {
  WatchdogFinding,
  WatchdogIncident,
  WatchdogIncidentEvent,
  WatchdogIncidentRow,
  WatchdogIncidentStatus,
} from './types.ts';

/** fingerprint 列的上限（超过即视为规则层 bug，直接拒绝写入）。 */
export const WATCHDOG_FINGERPRINT_MAX_LENGTH = 200;
/** evidence_json 超过该字符数时只保留截断标记，保证仍是合法 JSON。 */
export const WATCHDOG_EVIDENCE_MAX_LENGTH = 8192;
const TRUNCATED_EVIDENCE_JSON = '{"truncated":true}';
/** 展示字段防呆上限：异常标题/详情来自规则，超长会撑爆列表与通知。 */
const WATCHDOG_TITLE_MAX_LENGTH = 200;
const WATCHDOG_DETAIL_MAX_LENGTH = 4000;

interface WatchdogIncidentEventRow {
  id: number;
  incident_id: number;
  kind: string;
  message: string;
  data_json: string | null;
  created_at: string;
}

export interface UpsertFindingResult {
  incident: WatchdogIncident;
  created: boolean;
  reopened: boolean;
}

export interface ListWatchdogIncidentsOptions {
  status?: WatchdogIncidentStatus;
  kind?: string;
  limit?: number;
  offset?: number;
}

export interface ListWatchdogIncidentsResult {
  items: WatchdogIncident[];
  total: number;
}

export interface UpdateWatchdogIncidentPatch {
  detail?: string;
  evidence?: Record<string, unknown>;
  devJobId?: number | null;
  fixAttempts?: number;
  lastFixAt?: string | null;
  settleUntil?: string | null;
  mutedUntil?: string | null;
  resolution?: string | null;
  resolvedAt?: string | null;
}

/** 坏 JSON / 非对象 / null 都归一为 `{}`，读取路径永远不抛。 */
export function parseEvidence(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  const value = safeJsonParse<unknown>(raw, null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function serializeEvidence(evidence: Record<string, unknown> | undefined): string {
  let json: string;
  try {
    json = JSON.stringify(evidence ?? {});
  } catch {
    return '{}';
  }
  if (json.length > WATCHDOG_EVIDENCE_MAX_LENGTH) return TRUNCATED_EVIDENCE_JSON;
  return json;
}

function normalizeFingerprint(raw: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') throw errors.badRequest('值守异常指纹不能为空');
  if (value.length > WATCHDOG_FINGERPRINT_MAX_LENGTH) {
    throw errors.badRequest(`值守异常指纹长度不能超过 ${WATCHDOG_FINGERPRINT_MAX_LENGTH}`);
  }
  return value;
}

/**
 * 分页参数归一：非有限数字（NaN / 'abc' / Infinity）回落默认值，
 * 合法值再截断到 [min, max]。直接传给 SQLite 会报 datatype mismatch。
 */
function clampPageNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function truncateText(raw: unknown, max: number): string {
  const value = typeof raw === 'string' ? raw : String(raw ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

/** 事件 data 序列化：循环引用不外抛，超长同样落截断标记。 */
function serializeEventData(data: unknown): string | null {
  if (data === undefined) return null;
  let json: string;
  try {
    const encoded = JSON.stringify(data);
    // JSON.stringify(undefined/函数) 返回 undefined（运行时），按无数据处理。
    if (typeof encoded !== 'string') return null;
    json = encoded;
  } catch {
    return JSON.stringify({ unserializable: true });
  }
  if (json.length > WATCHDOG_EVIDENCE_MAX_LENGTH) return TRUNCATED_EVIDENCE_JSON;
  return json;
}

function atomically<T>(fn: () => T): T {
  // node:sqlite 不支持嵌套事务：调用方已开启事务时直接加入。
  return getDb().isTransaction ? fn() : transaction(fn);
}

function rowById(id: number): WatchdogIncidentRow | undefined {
  return get<WatchdogIncidentRow>('SELECT * FROM ops_incidents WHERE id = ?', id);
}

/** 行 → DTO。数字列统一 `Number(...)`，布尔列走 `=== 1`。 */
export function toIncident(row: WatchdogIncidentRow): WatchdogIncident {
  return {
    id: Number(row.id),
    fingerprint: row.fingerprint,
    dedupeGroup: row.dedupe_group,
    kind: row.kind,
    severity: isWatchdogSeverity(row.severity) ? row.severity : 'P1',
    title: row.title,
    detail: row.detail ?? '',
    evidence: parseEvidence(row.evidence_json),
    status: isWatchdogIncidentStatus(row.status) ? row.status : 'open',
    autoFixable: Number(row.auto_fixable) === 1,
    occurrences: Number(row.occurrences ?? 0),
    consecutiveSeen: Number(row.consecutive_seen ?? 0),
    absentScans: Number(row.absent_scans ?? 0),
    reopenCount: Number(row.reopen_count ?? 0),
    devJobId:
      row.dev_job_id === null || row.dev_job_id === undefined ? null : Number(row.dev_job_id),
    fixAttempts: Number(row.fix_attempts ?? 0),
    lastFixAt: row.last_fix_at ?? null,
    settleUntil: row.settle_until ?? null,
    mutedUntil: row.muted_until ?? null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    resolvedAt: row.resolved_at ?? null,
    resolution: row.resolution ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 规则发现一条异常：首次插入 `open` 并写 `detected` 事件；已存在则累加
 * `occurrences` / `consecutive_seen` 并清空缺席计数。已结案的重开并写
 * `reopened` 事件，`reopen_count` 用来观察规则抖动。
 */
export function upsertFinding(finding: WatchdogFinding, now: Date): UpsertFindingResult {
  const fingerprint = normalizeFingerprint(finding.fingerprint);
  const stamp = now.toISOString();
  const evidenceJson = serializeEvidence(finding.evidence);
  const title = truncateText(finding.title, WATCHDOG_TITLE_MAX_LENGTH);
  const detail = truncateText(finding.detail, WATCHDOG_DETAIL_MAX_LENGTH);
  const autoFixable = finding.autoFixable ? 1 : 0;

  return atomically(() => {
    const existing = get<WatchdogIncidentRow>(
      'SELECT * FROM ops_incidents WHERE fingerprint = ?',
      fingerprint,
    );

    if (!existing) {
      const inserted = run(
        `INSERT INTO ops_incidents
           (fingerprint, dedupe_group, kind, severity, title, detail, evidence_json, status,
            auto_fixable, occurrences, consecutive_seen, absent_scans, reopen_count,
            fix_attempts, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, 1, 1, 0, 0, 0, ?, ?, ?, ?)`,
        fingerprint,
        finding.dedupeGroup,
        finding.kind,
        finding.severity,
        title,
        detail,
        evidenceJson,
        autoFixable,
        stamp,
        stamp,
        stamp,
        stamp,
      );
      const row = rowById(inserted.lastInsertRowid);
      if (!row) throw errors.internal('值守异常写入失败');
      appendIncidentEvent(row.id, 'detected', '检测到值守异常', undefined, now);
      return { incident: toIncident(row), created: true, reopened: false };
    }

    const reopened = existing.status === 'resolved';
    if (reopened) {
      run(
        `UPDATE ops_incidents
            SET status = 'open', occurrences = occurrences + 1,
                consecutive_seen = consecutive_seen + 1, absent_scans = 0,
                reopen_count = reopen_count + 1, resolved_at = NULL, resolution = NULL,
                last_seen_at = ?, evidence_json = ?, title = ?, detail = ?, severity = ?,
                auto_fixable = ?, updated_at = ?
          WHERE id = ?`,
        stamp,
        evidenceJson,
        title,
        detail,
        finding.severity,
        autoFixable,
        stamp,
        Number(existing.id),
      );
    } else {
      run(
        `UPDATE ops_incidents
            SET occurrences = occurrences + 1, consecutive_seen = consecutive_seen + 1,
                absent_scans = 0, last_seen_at = ?, evidence_json = ?, title = ?, detail = ?,
                severity = ?, auto_fixable = ?, updated_at = ?
          WHERE id = ?`,
        stamp,
        evidenceJson,
        title,
        detail,
        finding.severity,
        autoFixable,
        stamp,
        Number(existing.id),
      );
    }

    const row = rowById(Number(existing.id));
    if (!row) throw errors.internal('值守异常写入失败');
    if (reopened) appendIncidentEvent(row.id, 'reopened', '值守异常重新打开', undefined, now);
    return { incident: toIncident(row), created: false, reopened };
  });
}

/** 本轮扫描没有再次发现该异常：缺席计数 +1，连续命中清零。 */
export function markAbsent(id: number, now: Date): WatchdogIncident | null {
  const result = run(
    `UPDATE ops_incidents
        SET absent_scans = absent_scans + 1, consecutive_seen = 0, updated_at = ?
      WHERE id = ?`,
    now.toISOString(),
    id,
  );
  if (result.changes === 0) return null;
  const row = rowById(id);
  return row ? toIncident(row) : null;
}

export function getIncident(id: number): WatchdogIncident | null {
  const row = rowById(id);
  return row ? toIncident(row) : null;
}

export function getIncidentByFingerprint(fingerprint: string): WatchdogIncident | null {
  const row = get<WatchdogIncidentRow>(
    'SELECT * FROM ops_incidents WHERE fingerprint = ?',
    String(fingerprint ?? '').trim(),
  );
  return row ? toIncident(row) : null;
}

/** 列表：P0 优先，其次最近发现时间倒序；limit 默认 50、上限 200。 */
export function listIncidents(
  options: ListWatchdogIncidentsOptions = {},
): ListWatchdogIncidentsResult {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  if (options.kind) {
    where.push('kind = ?');
    params.push(options.kind);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ops_incidents ${clause}`,
    ...params,
  );
  const limit = clampPageNumber(options.limit, 50, 1, 200);
  const offset = clampPageNumber(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const rows = all<WatchdogIncidentRow>(
    `SELECT * FROM ops_incidents ${clause}
      ORDER BY CASE severity WHEN 'P0' THEN 0 ELSE 1 END ASC, last_seen_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );
  return { items: rows.map(toIncident), total: Number(totalRow?.n ?? 0) };
}

/**
 * 迁移状态并附带可选字段。迁移非法抛 409；目标不存在抛 404。
 * `to === 'resolved'` 且未显式给 `resolvedAt` 时用 `now`；
 * `to === 'open'`（人工重开）时清掉 `resolved_at` / `resolution`，除非 patch 显式提供。
 */
export function updateIncident(
  id: number,
  to: WatchdogIncidentStatus,
  patch: UpdateWatchdogIncidentPatch = {},
  now: Date = new Date(),
): WatchdogIncident {
  if (!isWatchdogIncidentStatus(to)) throw errors.badRequest('值守异常状态不合法');
  const existing = rowById(id);
  if (!existing) throw errors.notFound('值守异常不存在');
  const from = existing.status as WatchdogIncidentStatus;
  if (!canTransitionWatchdog(from, to)) {
    throw errors.conflict(`值守异常状态不能从 ${from} 变为 ${to}`, { from, to });
  }

  const stamp = now.toISOString();
  const sets: string[] = ['status = ?', 'updated_at = ?'];
  const params: (string | number | null)[] = [to, stamp];
  if (patch.detail !== undefined) {
    sets.push('detail = ?');
    params.push(patch.detail);
  }
  if (patch.evidence !== undefined) {
    sets.push('evidence_json = ?');
    params.push(serializeEvidence(patch.evidence));
  }
  if (patch.devJobId !== undefined) {
    sets.push('dev_job_id = ?');
    params.push(patch.devJobId);
  }
  if (patch.fixAttempts !== undefined) {
    // NaN 绑成 NULL 会触发 NOT NULL；非法值回落 0。
    const attempts = Number.isFinite(patch.fixAttempts)
      ? Math.max(0, Math.trunc(patch.fixAttempts))
      : 0;
    sets.push('fix_attempts = ?');
    params.push(attempts);
  }
  if (patch.lastFixAt !== undefined) {
    sets.push('last_fix_at = ?');
    params.push(patch.lastFixAt);
  }
  if (patch.settleUntil !== undefined) {
    sets.push('settle_until = ?');
    params.push(patch.settleUntil);
  }
  if (patch.mutedUntil !== undefined) {
    sets.push('muted_until = ?');
    params.push(patch.mutedUntil);
  }
  if (patch.resolution !== undefined) {
    sets.push('resolution = ?');
    params.push(patch.resolution);
  } else if (to === 'open') {
    // 人工重开与 upsertFinding 的重开语义一致：清掉上次结案信息。
    sets.push('resolution = NULL');
  }
  const resolvedAt =
    patch.resolvedAt !== undefined
      ? patch.resolvedAt
      : to === 'resolved'
        ? stamp
        : to === 'open'
          ? null
          : undefined;
  if (resolvedAt !== undefined) {
    sets.push('resolved_at = ?');
    params.push(resolvedAt);
  }
  params.push(id);
  run(`UPDATE ops_incidents SET ${sets.join(', ')} WHERE id = ?`, ...params);

  const row = rowById(id);
  if (!row) throw errors.notFound('值守异常不存在');
  return toIncident(row);
}

/** 结案：open/fix_queued/fixing/observing/escalated → resolved。 */
export function resolveIncident(
  id: number,
  resolution: string,
  now: Date = new Date(),
): WatchdogIncident {
  return updateIncident(id, 'resolved', { resolution }, now);
}

/** 静音窗口只写 `muted_until`，不改变异常单状态。 */
export function setIncidentMutedUntil(
  id: number,
  until: string | null,
  now: Date = new Date(),
): WatchdogIncident {
  const result = run(
    'UPDATE ops_incidents SET muted_until = ?, updated_at = ? WHERE id = ?',
    until,
    now.toISOString(),
    id,
  );
  if (result.changes === 0) throw errors.notFound('值守异常不存在');
  const row = rowById(id);
  if (!row) throw errors.notFound('值守异常不存在');
  return toIncident(row);
}

export function appendIncidentEvent(
  incidentId: number,
  kind: string,
  message: string,
  data?: unknown,
  now: Date = new Date(),
): WatchdogIncidentEvent {
  const exists = get<{ id: number }>('SELECT id FROM ops_incidents WHERE id = ?', incidentId);
  if (!exists) throw errors.notFound('值守异常不存在');
  const createdAt = now.toISOString();
  const kindValue = String(kind ?? 'note');
  const messageValue = String(message ?? '');
  const dataJson = serializeEventData(data);
  const result = run(
    `INSERT INTO ops_incident_events (incident_id, kind, message, data_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    incidentId,
    kindValue,
    messageValue,
    dataJson,
    createdAt,
  );
  return {
    id: result.lastInsertRowid,
    incidentId,
    kind: kindValue,
    message: messageValue,
    data: dataJson === null ? null : safeJsonParse<unknown>(dataJson, null),
    createdAt,
  };
}

/** 事件按写入顺序（id ASC）返回；limit 默认 100、上限 500，非法值回落默认。 */
export function listIncidentEvents(incidentId: number, limit = 100): WatchdogIncidentEvent[] {
  const capped = clampPageNumber(limit, 100, 1, 500);
  return all<WatchdogIncidentEventRow>(
    `SELECT id, incident_id, kind, message, data_json, created_at
       FROM ops_incident_events WHERE incident_id = ? ORDER BY id ASC LIMIT ?`,
    incidentId,
    capped,
  ).map((row) => ({
    id: Number(row.id),
    incidentId: Number(row.incident_id),
    kind: row.kind,
    message: row.message,
    data: row.data_json === null ? null : safeJsonParse<unknown>(row.data_json, null),
    createdAt: row.created_at,
  }));
}

/** 所有状态键都存在（缺省 0），供状态卡片/统计直接使用。 */
export function countIncidentsByStatus(): Record<WatchdogIncidentStatus, number> {
  const counts = {} as Record<WatchdogIncidentStatus, number>;
  for (const status of WATCHDOG_INCIDENT_STATUSES) counts[status] = 0;
  const rows = all<{ status: string; n: number }>(
    'SELECT status, COUNT(*) AS n FROM ops_incidents GROUP BY status',
  );
  for (const row of rows) {
    if (isWatchdogIncidentStatus(row.status)) counts[row.status] = Number(row.n);
  }
  return counts;
}

/** 统计 `sinceIso` 之后结案的异常数（统计用途，不参与每日任务限额判定）。 */
export function countResolvedSince(sinceIso: string): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ops_incidents
      WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at >= ?`,
    sinceIso,
  );
  return Number(row?.n ?? 0);
}

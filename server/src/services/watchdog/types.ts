/**
 * 常驻值守（ops watchdog）的领域类型与状态机（Slice 1 地基）。
 *
 * 后续切片会依赖这些导出：规则层产出 `WatchdogFinding`，存储层把它落成
 * `WatchdogIncident`，tick/调度层只允许沿 `WATCHDOG_TRANSITIONS` 迁移状态。
 * 时间字段统一是 ISO 8601 UTC 字符串，与仓库其它模块一致。
 */

/** 异常单状态；顺序即状态机文档顺序，前端/统计可直接复用。 */
export const WATCHDOG_INCIDENT_STATUSES = [
  'open',
  'fix_queued',
  'fixing',
  'observing',
  'resolved',
  'escalated',
] as const;

export type WatchdogIncidentStatus = (typeof WATCHDOG_INCIDENT_STATUSES)[number];

/** 只区分需要立即人工介入（P0）与可自动修复（P1）两档。 */
export const WATCHDOG_SEVERITIES = ['P0', 'P1'] as const;

export type WatchdogSeverity = (typeof WATCHDOG_SEVERITIES)[number];

export function isWatchdogIncidentStatus(value: unknown): value is WatchdogIncidentStatus {
  return (
    typeof value === 'string' &&
    (WATCHDOG_INCIDENT_STATUSES as readonly string[]).includes(value)
  );
}

export function isWatchdogSeverity(value: unknown): value is WatchdogSeverity {
  return typeof value === 'string' && (WATCHDOG_SEVERITIES as readonly string[]).includes(value);
}

/** `ops_incidents` 的原始行：列名与迁移 031 一一对应（snake_case）。 */
export interface WatchdogIncidentRow {
  id: number;
  fingerprint: string;
  dedupe_group: string;
  kind: string;
  severity: string;
  title: string;
  detail: string;
  evidence_json: string;
  status: string;
  auto_fixable: number;
  occurrences: number;
  consecutive_seen: number;
  absent_scans: number;
  reopen_count: number;
  dev_job_id: number | null;
  fix_attempts: number;
  last_fix_at: string | null;
  settle_until: string | null;
  muted_until: string | null;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  resolution: string | null;
  created_at: string;
  updated_at: string;
}

/** 存储层 DTO（camelCase），API/规则层只接触这个形状。 */
export interface WatchdogIncident {
  id: number;
  fingerprint: string;
  dedupeGroup: string;
  kind: string;
  severity: WatchdogSeverity;
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
  status: WatchdogIncidentStatus;
  autoFixable: boolean;
  occurrences: number;
  consecutiveSeen: number;
  absentScans: number;
  reopenCount: number;
  devJobId: number | null;
  fixAttempts: number;
  lastFixAt: string | null;
  settleUntil: string | null;
  mutedUntil: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WatchdogIncidentEvent {
  id: number;
  incidentId: number;
  kind: string;
  message: string;
  data: unknown;
  createdAt: string;
}

/** 规则层输出；Slice 2 会构造它。 */
export interface WatchdogFinding {
  fingerprint: string;
  dedupeGroup: string;
  kind: string;
  severity: WatchdogSeverity;
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
  autoFixable: boolean;
  /** 规则对应的期望行为，切片 3 用于拼 brief。 */
  expected: string;
}

/**
 * 状态机（主计划固定）：
 *   open        → fix_queued | escalated | resolved
 *   fix_queued  → fixing | escalated | resolved
 *   fixing      → observing | escalated | resolved
 *   observing   → resolved | escalated
 *   escalated   → fix_queued | resolved | open
 *   resolved    → open
 * 自迁移不算迁移（`from === to` 返回 false）。
 */
export const WATCHDOG_TRANSITIONS: Record<
  WatchdogIncidentStatus,
  readonly WatchdogIncidentStatus[]
> = {
  open: ['fix_queued', 'escalated', 'resolved'],
  fix_queued: ['fixing', 'escalated', 'resolved'],
  fixing: ['observing', 'escalated', 'resolved'],
  observing: ['resolved', 'escalated'],
  escalated: ['fix_queued', 'resolved', 'open'],
  resolved: ['open'],
};

export function canTransitionWatchdog(
  from: WatchdogIncidentStatus,
  to: WatchdogIncidentStatus,
): boolean {
  if (from === to) return false;
  return (WATCHDOG_TRANSITIONS[from] ?? []).includes(to);
}

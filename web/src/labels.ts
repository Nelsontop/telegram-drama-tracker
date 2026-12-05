/** Chinese labels + semantic tones for server state machine values. */

import type { CandidateVerdict } from '../../shared/taxonomy.ts';
import { DEV_JOB_STATUS_META } from './devStatus.ts';
import { TASK_STATUS_META } from './taskStatus.ts';

export type Tone = 'blue' | 'green' | 'orange' | 'red' | 'gray' | 'purple' | 'teal';

export interface StatusMeta {
  label: string;
  tone: Tone;
}

const TONES: readonly Tone[] = ['blue', 'green', 'orange', 'red', 'gray', 'purple', 'teal'];

/** Narrow a taxonomy tone string (e.g. `shared/taxonomy.ts` meta) to a web tone. */
export function asTone(value?: string): Tone {
  return value && (TONES as readonly string[]).includes(value) ? (value as Tone) : 'gray';
}

function pick(map: Record<string, StatusMeta>, value?: string | null, fallback = '未知'): StatusMeta {
  if (value && map[value]) return map[value];
  return { label: value ?? fallback, tone: 'gray' };
}

/** Task copy comes from `taskStatus.ts`; unknown values fall back to the raw string. */
export function taskStateMeta(value?: string | null): StatusMeta {
  if (!value) return { label: '未知', tone: 'gray' };
  const meta = TASK_STATUS_META[value];
  if (!meta) return { label: value, tone: 'gray' };
  return { label: meta.label, tone: asTone(meta.tone) };
}

const TELEGRAM_STATES: Record<string, StatusMeta> = {
  disconnected: { label: '未连接', tone: 'gray' },
  starting: { label: '启动中', tone: 'blue' },
  qr_pending: { label: '等待扫码', tone: 'blue' },
  password_pending: { label: '等待两步验证', tone: 'orange' },
  ready: { label: '已连接', tone: 'green' },
  error: { label: '连接异常', tone: 'red' },
};

export function telegramStateMeta(value?: string | null): StatusMeta {
  return pick(TELEGRAM_STATES, value);
}

const SOURCE_HEALTH: Record<string, StatusMeta> = {
  healthy: { label: '正常', tone: 'green' },
  ok: { label: '正常', tone: 'green' },
  reauth_required: { label: '需重新授权', tone: 'orange' },
  error: { label: '异常', tone: 'red' },
  degraded: { label: '受限', tone: 'orange' },
  unknown: { label: '未知', tone: 'gray' },
};

export function sourceHealthMeta(value?: string | null): StatusMeta {
  return pick(SOURCE_HEALTH, value);
}

/**
 * Copy per candidate verdict. The key set is `CANDIDATE_VERDICTS` in
 * `shared/taxonomy.ts` (`Record<CandidateVerdict, …>`), so a verdict without copy
 * stops `tsc` instead of rendering a bare token.
 */
const VERDICTS: Record<CandidateVerdict, StatusMeta> = {
  matched: { label: '已匹配', tone: 'green' },
  needs_review: { label: '待核对', tone: 'orange' },
  excluded: { label: '已排除', tone: 'gray' },
};

export function verdictMeta(value?: string | null): StatusMeta {
  return pick(VERDICTS, value);
}

const REVIEW_STATES: Record<string, StatusMeta> = {
  auto: { label: '自动判定', tone: 'blue' },
  confirmed: { label: '已确认', tone: 'green' },
  rejected: { label: '已排除', tone: 'gray' },
};

export function reviewStateMeta(value?: string | null): StatusMeta {
  return pick(REVIEW_STATES, value);
}

const DRAMA_STATUS: Record<string, StatusMeta> = {
  watching: { label: '追更中', tone: 'green' },
  completed: { label: '已完结', tone: 'blue' },
  paused: { label: '已暂停', tone: 'orange' },
  dropped: { label: '已弃剧', tone: 'gray' },
  planned: { label: '待开播', tone: 'blue' },
};

export function dramaStatusMeta(value?: string | null): StatusMeta {
  return pick(DRAMA_STATUS, value);
}

/** Dev job copy comes from `devStatus.ts`; unknown values fall back to the raw string. */
export function devJobStatusMeta(value?: string | null): StatusMeta {
  if (!value) return { label: '未知', tone: 'gray' };
  const meta = DEV_JOB_STATUS_META[value];
  if (!meta) return { label: value, tone: 'gray' };
  return { label: meta.label, tone: asTone(meta.tone) };
}

/** Ops watchdog incidents (`WATCHDOG_INCIDENT_STATUSES`). */
const WATCHDOG_STATUSES: Record<string, StatusMeta> = {
  open: { label: '待处理', tone: 'orange' },
  fix_queued: { label: '已排队', tone: 'blue' },
  fixing: { label: '修复中', tone: 'blue' },
  observing: { label: '观察中', tone: 'teal' },
  resolved: { label: '已解决', tone: 'green' },
  escalated: { label: '需人工', tone: 'red' },
};

export function watchdogStatusMeta(value?: string | null): StatusMeta {
  return pick(WATCHDOG_STATUSES, value);
}

const WATCHDOG_SEVERITIES: Record<string, StatusMeta> = {
  P0: { label: 'P0', tone: 'red' },
  P1: { label: 'P1', tone: 'orange' },
};

export function watchdogSeverityMeta(value?: string | null): StatusMeta {
  return pick(WATCHDOG_SEVERITIES, value, 'P1');
}

const BACKUP_STATES: Record<string, StatusMeta> = {
  completed: { label: '已完成', tone: 'green' },
  verified: { label: '已校验', tone: 'green' },
  running: { label: '备份中', tone: 'blue' },
  verifying: { label: '校验中', tone: 'blue' },
  failed: { label: '失败', tone: 'red' },
  pending: { label: '等待中', tone: 'orange' },
};

export function backupStateMeta(value?: string | null): StatusMeta {
  return pick(BACKUP_STATES, value);
}

const SEVERITIES: Record<string, StatusMeta> = {
  info: { label: '信息', tone: 'blue' },
  warning: { label: '提醒', tone: 'orange' },
  error: { label: '错误', tone: 'red' },
};

export function severityMeta(value?: string | null): StatusMeta {
  return pick(SEVERITIES, value, '信息');
}

const VERIFY_STATES: Record<string, StatusMeta> = {
  verified: { label: '已校验', tone: 'green' },
  unverified: { label: '未校验', tone: 'orange' },
  missing: { label: '文件缺失', tone: 'red' },
  conflict: { label: '冲突', tone: 'red' },
  pending: { label: '待校验', tone: 'orange' },
};

export function verifyStateMeta(value?: string | null): StatusMeta {
  return pick(VERIFY_STATES, value);
}

const EVENT_CATEGORIES: Record<string, string> = {
  alert: '告警',
  telegram: 'Telegram',
  qq: 'QQ',
  task: '任务',
  archive: '归档',
  scheduler: '调度',
  source: '来源',
  sources: '来源',
  subscription: '订阅',
  metadata: '元数据',
  recovery: '恢复',
  reconcile: '对账',
  storage: '存储',
  import: '导入',
  backup: '备份',
  settings: '设置',
  setup: '初始化',
  adapter: '适配器',
  worker: 'Worker',
  instance: '实例',
  catalog: '目录',
  incident: '异常',
  maintenance: '维护',
};

/**
 * Human label for an event category. Only the root segment is translated:
 * `alert.failed` reads as `告警`, never as the raw dotted string.
 */
export function eventCategoryLabel(value?: string | null): string {
  if (!value) return '系统';
  const root = value.split('.')[0] ?? value;
  return EVENT_CATEGORIES[root] ?? root;
}

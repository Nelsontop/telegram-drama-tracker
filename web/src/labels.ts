/** Chinese labels + semantic tones for server state machine values. */

export type Tone = 'blue' | 'green' | 'orange' | 'red' | 'gray' | 'purple' | 'teal';

export interface StatusMeta {
  label: string;
  tone: Tone;
}

function pick(map: Record<string, StatusMeta>, value?: string | null, fallback = '未知'): StatusMeta {
  if (value && map[value]) return map[value];
  return { label: value ?? fallback, tone: 'gray' };
}

const TASK_STATES: Record<string, StatusMeta> = {
  queued: { label: '排队中', tone: 'blue' },
  downloading: { label: '下载中', tone: 'blue' },
  verifying: { label: '校验中', tone: 'teal' },
  archiving: { label: '入库中', tone: 'purple' },
  completed: { label: '已入库', tone: 'green' },
  waiting_network: { label: '等待网络', tone: 'orange' },
  waiting_storage: { label: '等待存储', tone: 'orange' },
  waiting_auth: { label: '等待授权', tone: 'orange' },
  retry_scheduled: { label: '稍后重试', tone: 'orange' },
  failed: { label: '失败', tone: 'red' },
  cancelled: { label: '已取消', tone: 'gray' },
  needs_review: { label: '待核对', tone: 'purple' },
};

export function taskStateMeta(value?: string | null): StatusMeta {
  return pick(TASK_STATES, value);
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

const VERDICTS: Record<string, StatusMeta> = {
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

const DEV_JOB_STATES: Record<string, StatusMeta> = {
  received: { label: '已收到', tone: 'blue' },
  clarifying: { label: '待澄清', tone: 'orange' },
  queued: { label: '待运行', tone: 'blue' },
  provisioning: { label: '准备中', tone: 'blue' },
  running: { label: '运行中', tone: 'blue' },
  testing: { label: '验收中', tone: 'blue' },
  merging: { label: '合并中', tone: 'orange' },
  restarting: { label: '重启中', tone: 'orange' },
  verifying: { label: '校验中', tone: 'orange' },
  pushing: { label: '推送中', tone: 'orange' },
  succeeded: { label: '成功', tone: 'green' },
  branch_ready: { label: '分支就绪', tone: 'green' },
  push_failed: { label: '推送失败', tone: 'red' },
  deploy_failed: { label: '部署失败', tone: 'red' },
  blocked: { label: '已阻塞', tone: 'orange' },
  superseded: { label: '已过期', tone: 'gray' },
  cancelled: { label: '已取消', tone: 'gray' },
  timed_out: { label: '已超时', tone: 'orange' },
  failed: { label: '失败', tone: 'red' },
  paused: { label: '已暂停', tone: 'orange' },
  rolling_back: { label: '回滚中', tone: 'orange' },
  rolled_back: { label: '已回滚', tone: 'orange' },
  rollback_failed: { label: '回滚失败', tone: 'red' },
  interrupted: { label: '已中断', tone: 'orange' },
  deploy_interrupted: { label: '部署中断', tone: 'red' },
};

export function devJobStatusMeta(value?: string | null): StatusMeta {
  return pick(DEV_JOB_STATES, value);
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

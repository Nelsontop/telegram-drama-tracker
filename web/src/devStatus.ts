/**
 * Dev job status vocabulary — the single source for the web UI, the API
 * normaliser and the deploy tooling.
 *
 * Mirrors `server/src/services/dev/types.ts` (statuses, terminal, active) and
 * `server/src/services/dev/jobs.ts` (delete gate). `server/test/86-dev-status-
 * vocabulary.test.ts` fails the suite when those drift, so this file never
 * quietly grows a sixth copy: change the server list first, then this one.
 *
 * Plain TypeScript with no imports, so tooling and tests can load it under
 * Node's type stripping without pulling React or the app shell in.
 */

const DEV_JOB_STATUS_LIST = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'interrupted',
  'deploy_interrupted',
] as const;

/** Union derived from the list above; `types.ts` re-exports it. */
export type DevJobStatus = (typeof DEV_JOB_STATUS_LIST)[number];

export const DEV_JOB_STATUSES: readonly DevJobStatus[] = DEV_JOB_STATUS_LIST;

/** Terminal states never transition again; live durations stop advancing. */
export const DEV_TERMINAL_STATUSES: readonly DevJobStatus[] = [
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolled_back',
  'rollback_failed',
];

/** Active states still hold the group: cancelling is legal, a second job is not. */
export const DEV_ACTIVE_STATUSES: readonly DevJobStatus[] = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'interrupted',
  'deploy_interrupted',
];

/**
 * Statuses a web delete must never touch: a worker or finalizer still owns the
 * row, or a human must reconcile the live service first.
 */
export const DELETE_BLOCKED_STATUSES: readonly DevJobStatus[] = [
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'push_failed',
  'rollback_failed',
  'deploy_interrupted',
];

/**
 * Copy + tone per status. Where the two former tables disagreed the more
 * accurate wording won: `clarifying` is 澄清中 (the job is waiting), `queued`
 * stays 待运行 (matches the list filter), `running` stays 运行中, and
 * `succeeded` is 已上线 (the job only succeeds after deploy + push).
 */
export const DEV_JOB_STATUS_META: Record<string, { label: string; tone?: string }> = {
  received: { label: '已收到', tone: 'blue' },
  clarifying: { label: '澄清中', tone: 'orange' },
  queued: { label: '待运行', tone: 'blue' },
  provisioning: { label: '准备中', tone: 'blue' },
  running: { label: '运行中', tone: 'blue' },
  testing: { label: '验收中', tone: 'blue' },
  merging: { label: '合并中', tone: 'orange' },
  restarting: { label: '重启中', tone: 'orange' },
  verifying: { label: '校验中', tone: 'orange' },
  pushing: { label: '推送中', tone: 'orange' },
  succeeded: { label: '已上线', tone: 'green' },
  push_failed: { label: '推送失败', tone: 'red' },
  deploy_failed: { label: '部署失败', tone: 'red' },
  branch_ready: { label: '分支就绪', tone: 'green' },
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

const TERMINAL_LOOKUP: ReadonlySet<string> = new Set<string>(DEV_TERMINAL_STATUSES);

export function isDevTerminal(status: string): boolean {
  return TERMINAL_LOOKUP.has(status);
}

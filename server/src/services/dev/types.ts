/**
 * Dev agent domain types and the only legal job-state transitions
 * (docs/implementation/qq-dev-agent-plan.md §2).
 *
 * Slice 1 owns intake/clarification/queueing only. Slice 2A adds the injectable
 * executor: `testing -> branch_ready` is its Phase A terminal state (a branch
 * was pushed, nothing merged). Every timing field is an ISO 8601 UTC string,
 * matching the rest of the codebase.
 */

export const DEV_JOB_STATUSES = [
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
  /** Slice 3A: live deploy ok but `push origin main` failed (manual retry). */
  'push_failed',
  /** Slice 3A: deploy failed and there is no restorable rollback. */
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
  // Slice 3A: finalizer died mid-deploy; live state must be re-verified.
  'deploy_interrupted',
] as const;

export type DevJobStatus = (typeof DEV_JOB_STATUSES)[number];

export function isDevJobStatus(value: unknown): value is DevJobStatus {
  return typeof value === 'string' && (DEV_JOB_STATUSES as readonly string[]).includes(value);
}

/** Terminal states never transition again (a new job is required instead). */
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

/**
 * Slice 3B1 G1: an unfinished auto-deploy blocks every new dev brief. These
 * states mean the previous run left the live service or `main` in a state a
 * human must resolve before another job may start.
 */
export const DEV_BLOCKING_STATUSES: readonly DevJobStatus[] = [
  'push_failed',
  'rollback_failed',
  'deploy_interrupted',
];

/** Active states block a second job in the same group (plan §4 G1). */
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

const ABORTS: readonly DevJobStatus[] = [
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
];

/** Abort states reachable from every non-terminal state (plan: `any -> …`). */
function withAborts(next: readonly DevJobStatus[]): readonly DevJobStatus[] {
  return [...next, ...ABORTS];
}

/**
 * The explicit state machine from plan §2. `any -> blocked | superseded |
 * cancelled | timed_out | failed` is encoded on every non-terminal state;
 * terminal rows are immutable.
 */
export const DEV_JOB_TRANSITIONS: Record<DevJobStatus, readonly DevJobStatus[]> = {
  received: withAborts(['clarifying', 'queued', 'paused']),
  clarifying: withAborts(['queued', 'paused']),
  queued: withAborts(['provisioning', 'interrupted']),
  provisioning: withAborts(['running', 'interrupted']),
  running: withAborts(['testing', 'interrupted']),
  testing: withAborts(['branch_ready', 'merging', 'interrupted']),
  merging: withAborts(['restarting', 'rolling_back', 'interrupted', 'deploy_interrupted']),
  restarting: withAborts([
    'verifying',
    'rolling_back',
    'interrupted',
    'deploy_interrupted',
    'deploy_failed',
  ]),
  verifying: withAborts([
    'pushing',
    'rolling_back',
    'interrupted',
    'deploy_interrupted',
    'deploy_failed',
  ]),
  pushing: withAborts(['succeeded', 'push_failed', 'interrupted', 'deploy_interrupted']),
  rolling_back: ['rolled_back', 'rollback_failed', 'deploy_failed', 'deploy_interrupted'],
  interrupted: ['queued', 'failed'],
  // A finalizer killed mid-flight leaves this recoverable state: the next run
  // re-verifies health and either continues or rolls back. It is not terminal.
  deploy_interrupted: withAborts(['verifying', 'rolling_back']),
  push_failed: [],
  deploy_failed: [],
  succeeded: [],
  branch_ready: [],
  blocked: [],
  superseded: [],
  cancelled: [],
  timed_out: [],
  failed: [],
  // Deliberate recovery path: a paused job (analysis failure / clarify timeout)
  // may be re-analyzed with `/dev 重试` and re-enter clarification or the queue.
  paused: ['clarifying', 'queued'],
  rolled_back: [],
  rollback_failed: [],
};

export function isDevJobTerminal(status: DevJobStatus): boolean {
  return DEV_TERMINAL_STATUSES.includes(status);
}

/** True only for transitions explicitly listed in the plan. */
export function canTransitionDevJob(from: DevJobStatus, to: DevJobStatus): boolean {
  if (from === to) return false;
  return DEV_JOB_TRANSITIONS[from].includes(to);
}

export interface DevBrief {
  /** 目标 */
  goal: string;
  /** 现状 */
  current: string;
  /** 期望行为 */
  expected: string;
  /** 验收标准 */
  acceptance: string;
  /** 范围外 */
  outOfScope: string;
  /** 风险 */
  risk: string;
}

/**
 * Strict shape returned by the brief-analysis LLM. `brief` may be partial when
 * `clear` is false; it must be complete to enqueue a job.
 */
export interface DevClarifyAnalysis {
  clear: boolean;
  missing: string[];
  questions: string[];
  brief: DevBrief;
  risk: string;
}

export interface DevJobQuestion {
  sortOrder: number;
  question: string;
  answer: string | null;
  answeredAt: string | null;
}

export interface DevJobEvent {
  id: number;
  jobId: number;
  kind: string;
  message: string;
  data: unknown;
  createdAt: string;
}

/** Wire shape (camelCase) returned by the read-only API. */
export interface DevJob {
  id: number;
  groupOpenId: string;
  requesterOpenId: string;
  requesterRole: string;
  sourceMessageId: string;
  commandId: number | null;
  title: string;
  requestText: string;
  brief: DevBrief | null;
  risk: string | null;
  status: DevJobStatus;
  clarifyRound: number;
  clarifyExpiresAt: string | null;
  branch: string | null;
  worktreePath: string | null;
  baseSha: string | null;
  headSha: string | null;
  prevMainSha: string | null;
  mergeSha: string | null;
  opencodeSessionId: string | null;
  opencodePid: number | null;
  attempt: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  deadlineAt: string | null;
  verifyLevel: string | null;
  logPath: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface DevJobRow {
  id: number;
  group_openid: string;
  requester_openid: string;
  requester_role: string;
  source_message_id: string;
  command_id: number | null;
  title: string;
  request_text: string;
  brief_json: string | null;
  risk: string | null;
  status: string;
  clarify_round: number;
  clarify_expires_at: string | null;
  branch: string | null;
  worktree_path: string | null;
  base_sha: string | null;
  head_sha: string | null;
  prev_main_sha: string | null;
  merge_sha: string | null;
  opencode_session_id: string | null;
  opencode_pid: number | null;
  attempt: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  deadline_at: string | null;
  verify_level: string | null;
  log_path: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

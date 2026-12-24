/**
 * 常驻值守（ops watchdog）规则层（Slice 2）。
 *
 * 职责边界（刻意保持纯净）：
 *  - `collectWatchSnapshot` 只做**只读查询**，把「现在的系统长什么样」压成一个
 *    `WatchSnapshot`；不写库、不发告警、不建 dev_jobs；
 *  - `evaluateRules` 是纯函数：同一份快照 + 同一组阈值永远产出同一批
 *    `WatchdogFinding`（顺序稳定、fingerprint 稳定），方便告警去重与单测；
 *  - 副作用（建任务、发告警、状态机）全部留给 Slice 3 的 autofix/tick。
 *
 * 脱敏约定：finding 的 title/detail/evidence 里只允许计数、状态枚举、错误码、
 * 样本 id、阈值和窗口——绝不出现绝对路径、带凭据的 URL、消息正文。唯一的自由
 * 文本是 reconcile 的 errorMessage，且先过 `sanitizeWatchdogText` 再截断到 200 字符。
 */

import { all, get } from '../../db/index.ts';
import { telegramRecoveryPaused } from '../telegram-recovery.ts';
import { TASK_ACTIVE_STATES, isTaskActive } from '../../../../shared/taxonomy.ts';
import type { AppSettings, StorageDiagnosis } from '../settings.ts';
import type { ProbeHealth } from './probe.ts';
import type { WatchdogFinding, WatchdogSeverity } from './types.ts';

/* ------------------------------------------------------------ 阈值与常量 */

export interface WatchThresholds {
  /** 活跃任务多久没更新算停滞。 */
  stallMs: number;
  /** 失败率统计窗口。 */
  failureWindowMs: number;
  /** 窗口内失败数下限。 */
  failureMin: number;
  /** 窗口内失败占比下限。 */
  failureRatio: number;
  /** 网络重试次数告警线。 */
  retryStormNetwork: number;
  /** 总尝试次数告警线。 */
  retryStormAttempts: number;
  /** 调度器重建次数告警线。 */
  retryStormRebuilds: number;
  /** `retry_scheduled` 逾期宽限。 */
  retryOverdueGraceMs: number;
  /** `waiting_network` 挂起时长。 */
  waitingNetworkMs: number;
  /** 「转人工」统计窗口。 */
  gaveUpWindowMs: number;
  /** 窗口内转人工任务数下限。 */
  gaveUpMin: number;
  /** 适配器失败事件统计窗口。 */
  adapterWindowMs: number;
  /** Telegram error 状态持续时长。 */
  telegramErrorMs: number;
  /**
   * Telegram `disconnected` 状态持续时长（R2）。
   *
   * 与 `telegramErrorMs` 分开是因为两者的语义与处置完全不同：`error` = 页面崩溃/
   * 启动失败（需要重连），`disconnected` = 上下文被外部关闭或授权被注销
   * （浏览器进程可能已经不在了）。阈值独立，默认 5 分钟，比 error 更早发声。
   */
  telegramDisconnectedMs: number;
  /** reconcile running 卡住时长。 */
  reconcileRunningMs: number;
  /** reconcile failed 的查看窗口。 */
  reconcileFailedWindowMs: number;
  /** P0 告警积压条数下限。 */
  alertBacklogMin: number;
  /** 告警逾期时长。 */
  alertOverdueMs: number;
  /** QQ 终态回复逾期时长。 */
  qqStuckMs: number;
  /** QQ 终态回复卡住条数下限。 */
  qqStuckMin: number;
  /** 存储剩余空间告警线（字节）。 */
  storageLowBytes: number;
  /** 探针连续失败次数告警线。 */
  probeFailureMin: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;

export const DEFAULT_WATCH_THRESHOLDS: WatchThresholds = {
  stallMs: 15 * MINUTE,
  failureWindowMs: 30 * MINUTE,
  failureMin: 5,
  failureRatio: 0.5,
  retryStormNetwork: 20,
  retryStormAttempts: 10,
  retryStormRebuilds: 3,
  retryOverdueGraceMs: 10 * MINUTE,
  waitingNetworkMs: 30 * MINUTE,
  gaveUpWindowMs: 30 * MINUTE,
  gaveUpMin: 3,
  adapterWindowMs: 15 * MINUTE,
  telegramErrorMs: 10 * MINUTE,
  telegramDisconnectedMs: 5 * MINUTE,
  reconcileRunningMs: 2 * HOUR,
  reconcileFailedWindowMs: 24 * HOUR,
  alertBacklogMin: 10,
  alertOverdueMs: 30 * MINUTE,
  qqStuckMs: 30 * MINUTE,
  qqStuckMin: 3,
  storageLowBytes: 2 * GIB,
  probeFailureMin: 2,
};

/**
 * 「代码/数据不变量类」错误码：根因在仓库代码或持久化数据的约束上（页面变化、
 * 暂存损坏、下载失败、候选/来源/剧集缺失、媒体文件非法或过小、归档冲突、
 * 发布不支持或产物缺失、归档目标/拷贝不一致、历史游标/请求非法），修复路径
 * 可落到代码或数据修复，值守可以自动交给 dev-agent。
 *
 * 基础设施/环境类（network/unauthorized/not_connected/flood_wait/storage/
 * storage_full/storage_unavailable/message_deleted/attachment_unavailable/
 * truncated/staging_missing/staging_unreadable/staging_unavailable/
 * archive_copy_failed/archive_temp_missing/browser_launch_failed/unsupported/
 * bot_chat_busy）只告警，不自动修复——它们的恢复依赖外部条件或人工介入。
 *
 * 新增码归类理由：候选/来源/剧集缺失与媒体非法/过小暴露的是目录或数据不变量
 * 破损，归档冲突/目标缺失/拷贝不一致与发布产物缺失暴露的是归档与发布状态机
 * 违反不变量，历史游标/请求非法与过期历史暴露的是调用方或持久状态被污染；
 * 这些都可在仓库内定位并修复。`unknown` 保留在末尾：失败没带分类信息时仍按
 * 可复跑验证的代码类候选处理（`download.failure_spike` 的无码兜底另由
 * hasRealCodes 拦截为不可自动修复）。
 */
export const CODE_FIX_CODES: readonly string[] = [
  'web_changed',
  'staging_corrupted',
  'download_failed',
  'candidate_missing',
  'source_missing',
  'media_invalid',
  'media_too_small',
  'episode_missing',
  'archive_conflict',
  'publish_unsupported',
  'published_file_missing',
  'archive_target_missing',
  'archive_copy_mismatch',
  'stale_history',
  'invalid_cursor',
  'invalid_request',
  'unknown',
];

export function isCodeFixableErrorCode(code: string | null | undefined): boolean {
  if (typeof code !== 'string') return false;
  // 空字符串代表「没有错误码」，不是 `unknown`；归一化只用于变体合并。
  if (code.trim() === '') return false;
  return CODE_FIX_CODES.includes(normalizeErrorCode(code));
}

/**
 * 错误码归一化：小写、只保留 `[a-z0-9_.-]`、其余字符替换为 `_`、截断 40 字符，
 * 空值/全非法字符统一为 `unknown`。
 *
 * 采集侧可能写进 `WEB_CHANGED`、`web changed` 这类变体；不归一化会让同一种故障
 * 拆成多个 fingerprint，告警去重与「同一异常累计出现」都会失效。
 */
export function normalizeErrorCode(code: string | null | undefined): string {
  const raw = typeof code === 'string' ? code.trim().toLowerCase() : '';
  const cleaned = raw
    .replace(/[^a-z0-9_.-]/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
    .slice(0, 40);
  return cleaned === '' ? 'unknown' : cleaned;
}

/** 每类异常的「期望行为」；Slice 3 拼 brief 的 expected 段直接用。 */
export const EXPECTED_BY_KIND: Record<string, string> = {
  'network.proxy_unreachable': '代理恢复可达，下载与扫描都能正常出网',
  'network.egress_unreachable': '值守探测地址恢复可达，出网链路正常',
  'network.adapter_failures': '网页适配器能正常读取消息，适配失败事件不再出现',
  'network.telegram_error': 'Telegram 会话恢复 ready，任务可以正常认领与下载',
  'network.telegram_disconnected':
    'Telegram 浏览器会话回到 ready（重连或被人工恢复），镜像不再停在下线状态',
  'download.stalled': '活跃任务持续推进，updated_at 与进度持续更新',
  'download.failure_spike': '同一错误码的失败占比回落到阈值以下',
  'download.retry_storm': '单任务重试次数停止增长，最终下载成功或明确转人工',
  'queue.retry_overdue': 'retry_scheduled 任务在宽限期内被重新认领执行',
  'task.automation_gave_up': '转人工任务数回落到阈值以下，自动化不再放弃任务',
  'business.reconcile_failed': '对账任务正常完成且 errors=0',
  'business.alert_backlog': '告警队列被消化，P0 无积压、P1 无逾期',
  'business.qq_final_reply_stuck': 'QQ 终态回复在 30 分钟内发出',
  'storage.unhealthy': '下载/媒体目录可读可写，剩余空间高于阈值',
};

/** 未登记 kind 的兜底期望。 */
export const FALLBACK_EXPECTED = '异常消失，且连续多个扫描周期不再出现';

/**
 * 活跃（可能卡住）的任务状态 = `TASK_ACTIVE_STATES`（`shared/taxonomy.ts` 的单一
 * 声明，S8b 前这里是第二份）。finding 的输出顺序不依赖它：`download.stalled:<state>`
 * 的桶按 `groups.keys()` 排序后再渲染。
 */
const ACTIVE_TASK_STATES: readonly string[] = TASK_ACTIVE_STATES;

/** P1 告警逾期条数下限（阈值表里没有单独字段，按计划固定 3）。 */
const P1_OVERDUE_MIN = 3;

/**
 * 对账的「基础设施 / 授权」类失败文本（adapter 离线、会话关闭、页面崩溃）。
 *
 * 这类失败不是代码缺陷：实时 Telegram 离线由 `network.telegram_error` 规则负责，
 * 对账自身会在 adapter 非 ready 时写 `deferred` 并 30 分钟后重试。因此
 * `business.reconcile_failed` 命中这段文本时**不产 finding**，也就不会自动建
 * dev job —— 否则一次登录失效就会把「重新授权」误升级成代码修复任务，且 adapter
 * 恢复后历史失败仍会继续触发建单。
 */
const RECONCILE_OFFLINE_ERROR =
  /尚未授权|adapter_offline|浏览器会话已关闭|页面已崩溃|ERR_CONNECTION|web\.telegram\.org/i;

/* ------------------------------------------------------- 快照数据形状 */

export interface TaskLite {
  id: number;
  state: string;
  updatedAt: string;
  attempts: number;
  networkRetries: number;
  recoveryRetries: number;
  hardFailures: number;
  schedulerRebuilds: number;
  errorCode: string | null;
  leaseExpired: boolean;
}

export interface AttemptStats {
  windowTotal: number;
  failedTotal: number;
  failedByCode: Record<string, number>;
}

export interface AdapterStats {
  /**
   * 只装「失败证据」候选：`events.category='adapter'` 里 severity 非 info 的行。
   * info 级 adapter 事件是审计轨迹（附件下载开始、机器人会话开启/聚焦/发送回执、
   * 目标消息不在页面缓存），不进健康快照；失败证据必须 severity=warning/error，
   * 其中能按错误码建单的还要 `data.code` 有值（无码行保留在快照里但不建单）。
   */
  events: Array<{ code: string | null }>;
  pausedUntil: number | null;
}

export interface ReconcileLite {
  status: string;
  startedAt: string;
  finishedAt: string | null;
  errors: number;
  errorMessage: string | null;
}

export interface AlertStats {
  p0Pending: number;
  p0OldestCreatedAt: string | null;
  p1Overdue: number;
}

export interface StorageLite {
  downloads: StorageDiagnosis | null;
  media: StorageDiagnosis | null;
}

export type TelegramLite = { state: string; lastError: string | null; lastStateAt: string } | null;

export interface WatchSnapshot {
  now: string;
  qqBotEnabled: boolean;
  proxyConfigured: boolean;
  egressConfigured: boolean;
  tasks: {
    stalled: TaskLite[];
    retryOverdue: number;
    waitingNetworkOld: number;
    retryStorm: TaskLite[];
    awaitingManual: TaskLite[];
  };
  attempts: AttemptStats;
  adapter: AdapterStats;
  reconcile: ReconcileLite | null;
  alerts: AlertStats;
  qqStuckFinalReplies: number;
  storage: StorageLite;
  telegram: TelegramLite;
  /**
   * 「人工介入中」标记（R2）：管理员主动断开或正在扫码/两步验证时，
   * `telegram_profile.state` 停在 `disconnected` 是**预期**状态，不建单。
   * 取值来自 `services/telegram-recovery.ts` 的内存暂停态；缺失/无法读取一律
   * 按 `false`（宁可报，不可漏）。
   */
  telegramPaused?: boolean;
  probes: { proxy: ProbeHealth; egress: ProbeHealth };
}

/* --------------------------------------------------------- 配置判定 */

/** 代理探测只在「开启 + 主机 + 合法端口」三者齐备时才有意义。 */
export function isProxyConfigured(settings: Pick<
  AppSettings,
  'networkProxyEnabled' | 'networkProxyHost' | 'networkProxyPort'
>): boolean {
  if (!settings.networkProxyEnabled) return false;
  const host = settings.networkProxyHost?.trim() ?? '';
  if (host === '') return false;
  const port = settings.networkProxyPort;
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 出网探测地址为空即视为关闭（计划 §3）。 */
export function isEgressConfigured(settings: Pick<AppSettings, 'opsWatchdogProbeUrl'>): boolean {
  return (settings.opsWatchdogProbeUrl ?? '').trim() !== '';
}

/* ------------------------------------------------------------ 采集 */

export interface CollectWatchSnapshotInput {
  now: Date;
  settings: AppSettings;
  proxy: ProbeHealth;
  egress: ProbeHealth;
  storage: { downloads: StorageDiagnosis | null; media: StorageDiagnosis | null };
  adapterPausedUntil: number | null;
  /** 覆盖默认阈值（Slice 3 扫描间隔/测试边界用）；SQL 窗口全部取自这里。 */
  thresholds?: Partial<WatchThresholds>;
}

/** 单条查询失败只丢这一块数据，其余规则继续评估。 */
function safeQuery<T>(errors: string[], rule: string, fn: () => T, fallback: () => T): T {
  try {
    return fn();
  } catch {
    errors.push(rule);
    return fallback();
  }
}

function eventCode(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { code?: unknown } | null;
    const code = parsed?.code;
    if (typeof code !== 'string') return null;
    const trimmed = code.trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

interface TaskRow {
  id: number;
  state: string;
  updated_at: string;
  attempts: number;
  network_retries: number;
  recovery_retries: number;
  hard_failures: number;
  scheduler_rebuilds: number;
  error_code: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
}

const TASK_COLUMNS = `id, state, updated_at, attempts, network_retries, recovery_retries,
  hard_failures, scheduler_rebuilds, error_code, lease_owner, lease_expires_at`;

function toTaskLite(row: TaskRow, nowIso: string): TaskLite {
  return {
    id: Number(row.id),
    state: String(row.state),
    updatedAt: String(row.updated_at),
    attempts: Number(row.attempts ?? 0),
    networkRetries: Number(row.network_retries ?? 0),
    recoveryRetries: Number(row.recovery_retries ?? 0),
    hardFailures: Number(row.hard_failures ?? 0),
    schedulerRebuilds: Number(row.scheduler_rebuilds ?? 0),
    errorCode: row.error_code ?? null,
    leaseExpired:
      row.lease_owner == null ||
      row.lease_expires_at == null ||
      String(row.lease_expires_at) < nowIso,
  };
}

/**
 * 采集一次值守快照。所有时间比较用 ISO 字符串/毫秒数，不依赖调用方时区。
 * 特意不调用 `getAdapter().status()`：那会触发适配器状态机（有副作用），
 * Telegram 状态只读 `telegram_profile` 这张镜像表。
 */
export async function collectWatchSnapshot(
  input: CollectWatchSnapshotInput,
): Promise<{ snapshot: WatchSnapshot; errors: string[] }> {
  const nowMs =
    input.now instanceof Date && Number.isFinite(input.now.getTime())
      ? input.now.getTime()
      : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ago = (deltaMs: number): string => new Date(nowMs - deltaMs).toISOString();
  const errors: string[] = [];
  const t: WatchThresholds = { ...DEFAULT_WATCH_THRESHOLDS, ...(input.thresholds ?? {}) };

  const activePlaceholders = ACTIVE_TASK_STATES.map(() => '?').join(', ');

  const stalledRows = safeQuery(
    errors,
    'stalled',
    () =>
      all<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM download_tasks
          WHERE state IN (${activePlaceholders})
            AND updated_at < ?
          ORDER BY updated_at ASC, id ASC
          LIMIT 20`,
        ...ACTIVE_TASK_STATES,
        ago(t.stallMs),
      ),
    () => [],
  );

  const retryStormRows = safeQuery(
    errors,
    'retryStorm',
    () =>
      all<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM download_tasks
          WHERE updated_at >= ?
            AND (network_retries >= ? OR attempts >= ? OR scheduler_rebuilds >= ?)
          ORDER BY updated_at DESC, id ASC
          LIMIT 50`,
        ago(t.failureWindowMs),
        t.retryStormNetwork,
        t.retryStormAttempts,
        t.retryStormRebuilds,
      ),
    () => [],
  );

  const retryOverdueRow = safeQuery(
    errors,
    'retryOverdue',
    () =>
      get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM download_tasks
          WHERE state = 'retry_scheduled'
            AND next_retry_at IS NOT NULL
            AND next_retry_at < ?`,
        ago(t.retryOverdueGraceMs),
      ),
    () => undefined,
  );

  const waitingNetworkRow = safeQuery(
    errors,
    'waitingNetworkOld',
    () =>
      get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM download_tasks
          WHERE state = 'waiting_network' AND updated_at < ?`,
        ago(t.waitingNetworkMs),
      ),
    () => undefined,
  );

  const awaitingManualRows = safeQuery(
    errors,
    'awaitingManual',
    () =>
      all<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM download_tasks
          WHERE state = 'awaiting_manual' AND updated_at >= ?
          ORDER BY id ASC
          LIMIT 20`,
        ago(t.gaveUpWindowMs),
      ),
    () => [],
  );

  const attemptTotals = safeQuery(
    errors,
    'attempts',
    () =>
      get<{ total: number | null; failed: number | null }>(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN state IN ('failed', 'needs_review') THEN 1 ELSE 0 END), 0) AS failed
           FROM task_attempts
          WHERE started_at >= ?`,
        ago(t.failureWindowMs),
      ),
    () => undefined,
  );

  const attemptCodeRows = safeQuery(
    errors,
    'attemptsByCode',
    () =>
      all<{ code: string | null; n: number }>(
        `SELECT COALESCE(error_code, 'unknown') AS code, COUNT(*) AS n
           FROM task_attempts
          WHERE started_at >= ?
            AND state IN ('failed', 'needs_review')
          GROUP BY COALESCE(error_code, 'unknown')`,
        ago(t.failureWindowMs),
      ),
    () => [],
  );

  /**
   * 只收「适配失败证据」，不收审计轨迹。
   *
   * `events.category='adapter'` 的 info 级是正常流程留痕（附件下载开始、机器人会话
   * 开启/聚焦/发送回执、目标消息不在页面缓存），不是失败证据；把它们算进健康快照
   * 会让「读取消息成功」反过来触发告警——2026-12-05T16:10Z 的 P1 误报就是 3 条机器人
   * 会话 info 事件被当成适配失败。失败证据必须 severity=warning/error，能按码建单
   * 的还要 `data.code` 有值；无码的 warning 进快照但不建单（规则 3）。
   */
  const adapterEventRows = safeQuery(
    errors,
    'adapterEvents',
    () =>
      all<{ data_json: string | null }>(
        `SELECT data_json FROM events
          WHERE category = 'adapter' AND severity <> 'info' AND created_at >= ?
          ORDER BY id DESC
          LIMIT 200`,
        ago(t.adapterWindowMs),
      ),
    () => [],
  );

  const reconcileRow = safeQuery(
    errors,
    'reconcile',
    () =>
      get<{
        status: string | null;
        started_at: string | null;
        finished_at: string | null;
        errors: number | null;
        error_message: string | null;
      }>(
        `SELECT status, started_at, finished_at, errors, error_message
           FROM reconcile_runs
          ORDER BY id DESC
          LIMIT 1`,
      ),
    () => undefined,
  );

  const p0Row = safeQuery(
    errors,
    'alertsP0',
    () =>
      get<{ n: number | null; oldest: string | null }>(
        `SELECT COUNT(*) AS n, MIN(created_at) AS oldest
           FROM alert_messages
          WHERE level = 'P0'
            AND state = 'pending'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
        nowIso,
      ),
    () => undefined,
  );

  const p1Row = safeQuery(
    errors,
    'alertsP1',
    () =>
      get<{ n: number | null }>(
        `SELECT COUNT(*) AS n
           FROM alert_messages
          WHERE level = 'P1'
            AND state = 'pending'
            AND next_attempt_at IS NOT NULL
            AND next_attempt_at <= ?`,
        ago(t.alertOverdueMs),
      ),
    () => undefined,
  );

  const qqRow = safeQuery(
    errors,
    'qqStuck',
    () =>
      get<{ n: number | null }>(
        `SELECT COUNT(*) AS n FROM qq_commands
          WHERE final_reply_state = 'pending'
            AND (final_reply_next_at IS NULL OR final_reply_next_at <= ?)
            AND updated_at < ?`,
        ago(t.qqStuckMs),
        ago(t.qqStuckMs),
      ),
    () => undefined,
  );

  const telegramRow = safeQuery(
    errors,
    'telegram',
    () =>
      get<{
        state: string | null;
        last_error: string | null;
        last_state_at: string | null;
      }>('SELECT state, last_error, last_state_at FROM telegram_profile WHERE id = 1'),
    () => undefined,
  );

  const failedByCode: Record<string, number> = {};
  for (const row of attemptCodeRows) {
    const code = row.code == null || String(row.code).trim() === '' ? 'unknown' : String(row.code);
    failedByCode[code] = (failedByCode[code] ?? 0) + Number(row.n ?? 0);
  }

  const snapshot: WatchSnapshot = {
    now: nowIso,
    qqBotEnabled: input.settings.qqBotEnabled === true,
    proxyConfigured: isProxyConfigured(input.settings),
    egressConfigured: isEgressConfigured(input.settings),
    tasks: {
      stalled: stalledRows.map((row) => toTaskLite(row, nowIso)),
      retryOverdue: Number(retryOverdueRow?.n ?? 0),
      waitingNetworkOld: Number(waitingNetworkRow?.n ?? 0),
      retryStorm: retryStormRows
        .map((row) => toTaskLite(row, nowIso))
        .filter((task) => isRetryStormTask(task, t, nowMs))
        .slice(0, 10),
      awaitingManual: awaitingManualRows.map((row) => toTaskLite(row, nowIso)),
    },
    attempts: {
      windowTotal: Number(attemptTotals?.total ?? 0),
      failedTotal: Number(attemptTotals?.failed ?? 0),
      failedByCode,
    },
    adapter: {
      events: adapterEventRows.map((row) => ({ code: eventCode(row.data_json) })),
      pausedUntil: input.adapterPausedUntil,
    },
    reconcile:
      reconcileRow && reconcileRow.status != null && reconcileRow.started_at != null
        ? {
            status: String(reconcileRow.status),
            startedAt: String(reconcileRow.started_at),
            finishedAt: reconcileRow.finished_at == null ? null : String(reconcileRow.finished_at),
            errors: Number(reconcileRow.errors ?? 0),
            errorMessage: reconcileRow.error_message ?? null,
          }
        : null,
    alerts: {
      p0Pending: Number(p0Row?.n ?? 0),
      p0OldestCreatedAt: p0Row?.oldest == null ? null : String(p0Row.oldest),
      p1Overdue: Number(p1Row?.n ?? 0),
    },
    qqStuckFinalReplies: Number(qqRow?.n ?? 0),
    storage: {
      downloads: input.storage.downloads,
      media: input.storage.media,
    },
    telegram:
      telegramRow && telegramRow.state != null
        ? {
            state: String(telegramRow.state),
            lastError: telegramRow.last_error ?? null,
            lastStateAt: String(telegramRow.last_state_at ?? ''),
          }
        : null,
    telegramPaused: telegramRecoveryPaused(),
    probes: { proxy: input.proxy, egress: input.egress },
  };

  return { snapshot, errors };
}

/* -------------------------------------------------------- 脱敏与格式化 */

const SECRET_ASSIGNMENT =
  /\b(token|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|access[_-]?token|refresh[_-]?token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;&"']+/gi;
/** 单独的 `Authorization: Bearer <token>`（头被拆开写时仍要吃掉）。 */
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/\-]+=*/gi;
/** Windows 绝对路径；只用 ASCII 路径字符，避免误伤中文正文。 */
const WINDOWS_PATH = /\b[A-Za-z]:\\(?:[A-Za-z0-9._@%+~-]+\\)*[A-Za-z0-9._@%+~-]+/g;
/** POSIX 绝对路径，单段 `/data`、`/srv` 也要吃掉。 */
const POSIX_PATH = /(?<![\w./-])\/(?:[A-Za-z0-9._@%+~-]+)(?:\/[A-Za-z0-9._@%+~-]*)*/g;

/**
 * 证据自由文本脱敏：抹掉凭据赋值与绝对路径，再按 `maxLength` 截断。
 * 结果只用于 detail，绝不回写数据库原文。
 */
export function sanitizeWatchdogText(
  value: string | null | undefined,
  maxLength = 200,
): string {
  if (value == null) return '';
  let text = String(value);
  text = text.replace(SECRET_ASSIGNMENT, '<redacted>');
  text = text.replace(BEARER_TOKEN, '<redacted>');
  text = text.replace(WINDOWS_PATH, '<path>');
  text = text.replace(POSIX_PATH, '<path>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function minutes(ms: number): number {
  return Math.max(0, Math.floor(ms / MINUTE));
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

function parseIso(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

/** States in which automatic retries are over, so counters are history, not a storm. */
const RETRY_STOPPED_STATES: ReadonlySet<string> = new Set([
  'completed',
  'cancelled',
  'awaiting_manual',
]);

/**
 * Rule 7 candidate predicate. Thresholds stay unchanged; a task only counts
 * while it is still part of the automatic retry loop:
 *  - finished/cancelled/manual-parked tasks are no longer retrying;
 *  - `needs_review` other than media_invalid is parked for a human too;
 *  - `scheduler_rebuilds` alone is a rebuild *cadence* counter. Reaching it
 *    while the task is not active (for example the 6h wait after the final
 *    rebuild, state `retry_scheduled`) means the retry count has already
 *    stopped growing, so it is not a retry storm. High network retries or
 *    cumulative attempts still trigger in any non-stopped state.
 */
function isRetryStormTask(
  task: TaskLite,
  thresholds: WatchThresholds,
  nowMs: number,
): boolean {
  const updatedMs = parseIso(task.updatedAt);
  if (!Number.isFinite(updatedMs) || updatedMs < nowMs - thresholds.failureWindowMs) return false;
  const networkHit = task.networkRetries >= thresholds.retryStormNetwork;
  const attemptsHit = task.attempts >= thresholds.retryStormAttempts;
  const rebuildHit = task.schedulerRebuilds >= thresholds.retryStormRebuilds;
  if (!networkHit && !attemptsHit && !rebuildHit) return false;
  if (RETRY_STOPPED_STATES.has(task.state)) return false;
  if (task.state === 'needs_review' && normalizeErrorCode(task.errorCode) !== 'media_invalid') {
    return false;
  }
  if (rebuildHit && !networkHit && !attemptsHit && !isTaskActive(task.state)) return false;
  return true;
}

/** 输出顺序稳定：状态按字母序、id 升序，证据里的样本 id 最多 10 个。 */
function sampleIds(tasks: readonly TaskLite[]): number[] {
  return tasks
    .map((task) => task.id)
    .sort((a, b) => a - b)
    .slice(0, 10);
}

/* ------------------------------------------------ 畸形快照归一化 */

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeProbe(value: unknown): ProbeHealth {
  if (!value || typeof value !== 'object') {
    return { ok: true, reason: null, consecutiveFailures: 0 };
  }
  const raw = value as Partial<ProbeHealth>;
  return {
    ok: raw.ok !== false,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    consecutiveFailures: toCount(raw.consecutiveFailures),
  };
}

function normalizeTask(value: unknown): TaskLite | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<TaskLite>;
  if (typeof raw.id !== 'number' || !Number.isFinite(raw.id)) return null;
  return {
    id: raw.id,
    state: typeof raw.state === 'string' ? raw.state : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    attempts: toCount(raw.attempts),
    networkRetries: toCount(raw.networkRetries),
    recoveryRetries: toCount(raw.recoveryRetries),
    hardFailures: toCount(raw.hardFailures),
    schedulerRebuilds: toCount(raw.schedulerRebuilds),
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : null,
    leaseExpired: raw.leaseExpired === true,
  };
}

function normalizeTasks(value: unknown): TaskLite[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizeTask(item))
    .filter((item): item is TaskLite => item !== null);
}

function normalizeFailedByCode(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') return {};
  const result: Record<string, number> = {};
  for (const [code, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      result[code] = count;
    }
  }
  return result;
}

function normalizeDiagnosis(value: unknown): StorageDiagnosis | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<StorageDiagnosis>;
  return {
    path: typeof raw.path === 'string' ? raw.path : '',
    kind: raw.kind === 'media' ? 'media' : 'downloads',
    ok: raw.ok === true,
    writable: raw.writable === true,
    readable: raw.readable === true,
    identityLabel: typeof raw.identityLabel === 'string' ? raw.identityLabel : null,
    identityMatches: raw.identityMatches === true,
    freeBytes:
      typeof raw.freeBytes === 'number' && Number.isFinite(raw.freeBytes) ? raw.freeBytes : null,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : '',
  };
}

function normalizeTelegram(value: unknown): TelegramLite {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<NonNullable<TelegramLite>>;
  return {
    state: typeof raw.state === 'string' ? raw.state : '',
    lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    lastStateAt: typeof raw.lastStateAt === 'string' ? raw.lastStateAt : '',
  };
}

function normalizeReconcile(value: unknown): ReconcileLite | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ReconcileLite>;
  return {
    status: typeof raw.status === 'string' ? raw.status : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
    errors: toCount(raw.errors),
    errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : null,
  };
}

/**
 * 入口防御：`evaluateRules` 会被 tick、测试和后续 API 直接调用，任何缺字段/
 * null 的快照都必须降级成空结构而不是抛 TypeError——一条坏快照不能让整轮扫描
 * 失败（计划 §8 要求单规则异常隔离）。
 */
function normalizeSnapshot(value: WatchSnapshot): WatchSnapshot {
  const source = (value ?? {}) as Partial<WatchSnapshot>;
  const tasks = (source.tasks ?? {}) as Partial<WatchSnapshot['tasks']>;
  const probes = (source.probes ?? {}) as Partial<WatchSnapshot['probes']>;
  const adapter = (source.adapter ?? {}) as Partial<AdapterStats>;
  const attempts = (source.attempts ?? {}) as Partial<AttemptStats>;
  const alerts = (source.alerts ?? {}) as Partial<AlertStats>;
  const storage = (source.storage ?? {}) as Partial<StorageLite>;

  return {
    now: typeof source.now === 'string' ? source.now : '',
    qqBotEnabled: source.qqBotEnabled === true,
    proxyConfigured: source.proxyConfigured === true,
    egressConfigured: source.egressConfigured === true,
    tasks: {
      stalled: normalizeTasks(tasks.stalled),
      retryOverdue: toCount(tasks.retryOverdue),
      waitingNetworkOld: toCount(tasks.waitingNetworkOld),
      retryStorm: normalizeTasks(tasks.retryStorm),
      awaitingManual: normalizeTasks(tasks.awaitingManual),
    },
    attempts: {
      windowTotal: toCount(attempts.windowTotal),
      failedTotal: toCount(attempts.failedTotal),
      failedByCode: normalizeFailedByCode(attempts.failedByCode),
    },
    adapter: {
      events: Array.isArray(adapter.events)
        ? adapter.events.map((event) => ({
            code:
              event && typeof event === 'object' && typeof event.code === 'string'
                ? event.code
                : null,
          }))
        : [],
      pausedUntil: typeof adapter.pausedUntil === 'number' ? adapter.pausedUntil : null,
    },
    reconcile: normalizeReconcile(source.reconcile),
    alerts: {
      p0Pending: toCount(alerts.p0Pending),
      p0OldestCreatedAt:
        typeof alerts.p0OldestCreatedAt === 'string' ? alerts.p0OldestCreatedAt : null,
      p1Overdue: toCount(alerts.p1Overdue),
    },
    qqStuckFinalReplies: toCount(source.qqStuckFinalReplies),
    storage: {
      downloads: normalizeDiagnosis(storage.downloads),
      media: normalizeDiagnosis(storage.media),
    },
    telegram: normalizeTelegram(source.telegram),
    telegramPaused: source.telegramPaused === true,
    probes: {
      proxy: normalizeProbe(probes.proxy),
      egress: normalizeProbe(probes.egress),
    },
  };
}

function buildFinding(input: {
  fingerprint: string;
  kind: string;
  severity: WatchdogSeverity;
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
  autoFixable: boolean;
}): WatchdogFinding {
  return {
    fingerprint: input.fingerprint,
    dedupeGroup: input.kind,
    kind: input.kind,
    severity: input.severity,
    title: input.title,
    detail: input.detail,
    evidence: input.evidence,
    autoFixable: input.autoFixable,
    expected: EXPECTED_BY_KIND[input.kind] ?? FALLBACK_EXPECTED,
  };
}

/* ------------------------------------------------------------ 规则 */

/**
 * 评估 14 条规则。纯函数：不读库、不写库、不发告警。
 * 输出顺序 = 规则表顺序；同一规则内按 state / 错误码 / 任务 id 排序。
 */
export function evaluateRules(
  rawSnapshot: WatchSnapshot,
  overrides?: Partial<WatchThresholds>,
): WatchdogFinding[] {
  const snapshot = normalizeSnapshot(rawSnapshot);
  const t: WatchThresholds = { ...DEFAULT_WATCH_THRESHOLDS, ...(overrides ?? {}) };
  const parsedNow = Date.parse(snapshot.now);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const findings: WatchdogFinding[] = [];

  /* 1. network.proxy_unreachable */
  if (
    snapshot.proxyConfigured &&
    snapshot.probes.proxy.consecutiveFailures >= t.probeFailureMin
  ) {
    findings.push(
      buildFinding({
        fingerprint: 'network.proxy_unreachable',
        kind: 'network.proxy_unreachable',
        severity: 'P0',
        title: '代理不可达',
        detail: `代理连续 ${snapshot.probes.proxy.consecutiveFailures} 次探测失败，下载与扫描可能全部阻塞`,
        evidence: {
          consecutiveFailures: snapshot.probes.proxy.consecutiveFailures,
          threshold: t.probeFailureMin,
          reason: snapshot.probes.proxy.reason,
        },
        autoFixable: false,
      }),
    );
  }

  /* 2. network.egress_unreachable */
  if (
    snapshot.egressConfigured &&
    snapshot.probes.egress.consecutiveFailures >= t.probeFailureMin
  ) {
    findings.push(
      buildFinding({
        fingerprint: 'network.egress_unreachable',
        kind: 'network.egress_unreachable',
        severity: 'P0',
        title: '出网不可达',
        detail: `出网探测连续 ${snapshot.probes.egress.consecutiveFailures} 次失败，外部链路可能中断`,
        evidence: {
          consecutiveFailures: snapshot.probes.egress.consecutiveFailures,
          threshold: t.probeFailureMin,
          reason: snapshot.probes.egress.reason,
        },
        autoFixable: false,
      }),
    );
  }

  /* 3. network.adapter_failures:<code|paused> */
  {
    const codes = new Map<string, number>();
    for (const event of snapshot.adapter.events) {
      if (typeof event.code !== 'string') continue;
      const rawCode = event.code.trim();
      if (rawCode === '') continue;
      const code = normalizeErrorCode(rawCode);
      codes.set(code, (codes.get(code) ?? 0) + 1);
    }
    // 只有「有限且在未来」的 pausedUntil 才算暂停；0 / 已过期 / NaN 一律忽略。
    const pausedUntil = snapshot.adapter.pausedUntil;
    const paused =
      typeof pausedUntil === 'number' && Number.isFinite(pausedUntil) && pausedUntil > nowMs;
    const pauseMinutesLeft =
      paused && typeof pausedUntil === 'number' ? minutes(pausedUntil - nowMs) : null;
    const eventCount = snapshot.adapter.events.length;

    if (codes.size === 0) {
      // 无码事件不是失败证据，不建单。2026-12-05T16:10Z 的 P1 误报就是拿
      // 「eventCount>0 但没有 code」兜底成 :unknown：那 3 条其实是机器人会话
      // info 审计事件（会话打开 / 输入框聚焦 / 发送成功），证明适配器工作正常。
      // 现在采集侧已过滤 info；剩下的无码 warning/error 只说明失败没带分类，
      // 不足以区分故障与正常留痕，交给带码事件或熔断暂停作为证据。
      // 熔断暂停本身就是最明确的证据，单独产出 :paused。
      if (paused) {
        findings.push(
          buildFinding({
            fingerprint: 'network.adapter_failures:paused',
            kind: 'network.adapter_failures',
            severity: 'P1',
            title: '网页适配器暂停认领',
            detail: `适配器熔断仍在生效，约 ${pauseMinutesLeft ?? 0} 分钟后解除`,
            evidence: {
              eventCount,
              paused,
              pauseMinutesLeft,
              codeCount: 0,
            },
            autoFixable: false,
          }),
        );
      }
    } else {
      const ordered = [...codes.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      );
      for (const [code, count] of ordered) {
        findings.push(
          buildFinding({
            fingerprint: `network.adapter_failures:${code}`,
            kind: 'network.adapter_failures',
            severity: 'P1',
            title: '网页适配器失败',
            detail: `${minutes(t.adapterWindowMs)} 分钟内出现 ${count} 条网页适配失败（${code}），窗口内共 ${eventCount} 条适配事件`,
            evidence: {
              eventCount,
              codeCount: count,
              paused,
              pauseMinutesLeft,
              code,
            },
            autoFixable: code === 'web_changed',
          }),
        );
      }
    }
  }

  /* 4. network.telegram_error */
  {
    const telegram = snapshot.telegram;
    if (telegram && telegram.state === 'error') {
      const lastStateMs = parseIso(telegram.lastStateAt);
      if (Number.isFinite(lastStateMs) && lastStateMs < nowMs - t.telegramErrorMs) {
        findings.push(
          buildFinding({
            fingerprint: 'network.telegram_error',
            kind: 'network.telegram_error',
            severity: 'P1',
            title: 'Telegram 会话异常',
            detail: `会话处于 error 状态约 ${minutes(nowMs - lastStateMs)} 分钟，任务无法认领下载`,
            evidence: {
              state: telegram.state,
              ageMinutes: minutes(nowMs - lastStateMs),
              thresholdMinutes: minutes(t.telegramErrorMs),
            },
            autoFixable: false,
          }),
        );
      }
    }
  }

  /*
   * 4b. network.telegram_disconnected（R2）
   *
   * 与 `network.telegram_error` 分开：`error` 是页面崩溃/启动失败（适配器还在，
   * 等重连），`disconnected` 是浏览器上下文被外部关掉或授权被注销（进程可能
   * 已经不在了）。两条规则的阈值独立、fingerprint 独立，处置建议也不同。
   *
   * `telegramPaused` = 人工介入中（管理员主动断开 / 正在扫码）：这时
   * `disconnected` 是**预期**状态，建单等于把人自己的操作当故障反复报。
   */
  {
    const telegram = snapshot.telegram;
    if (
      telegram &&
      telegram.state === 'disconnected' &&
      snapshot.telegramPaused !== true
    ) {
      const lastStateMs = parseIso(telegram.lastStateAt);
      if (
        Number.isFinite(lastStateMs) &&
        lastStateMs < nowMs - t.telegramDisconnectedMs
      ) {
        findings.push(
          buildFinding({
            fingerprint: 'network.telegram_disconnected',
            kind: 'network.telegram_disconnected',
            severity: 'P1',
            title: 'Telegram 会话已断开',
            detail: `会话处于 disconnected 状态约 ${minutes(nowMs - lastStateMs)} 分钟（浏览器上下文被外部关闭或授权被注销），任务无法认领下载`,
            evidence: {
              state: telegram.state,
              lastStateAt: telegram.lastStateAt,
              ageMinutes: minutes(nowMs - lastStateMs),
              thresholdMinutes: minutes(t.telegramDisconnectedMs),
              paused: false,
              lastError:
                telegram.lastError === null
                  ? null
                  : sanitizeWatchdogText(telegram.lastError).slice(0, 200),
            },
            autoFixable: false,
          }),
        );
      }
    }
  }

  /* 5. download.stalled:<state> */
  {
    const groups = new Map<string, TaskLite[]>();
    for (const task of snapshot.tasks.stalled) {
      if (!ACTIVE_TASK_STATES.includes(task.state)) continue;
      const updatedMs = parseIso(task.updatedAt);
      if (!Number.isFinite(updatedMs) || updatedMs >= nowMs - t.stallMs) continue;
      const bucket = groups.get(task.state);
      if (bucket) bucket.push(task);
      else groups.set(task.state, [task]);
    }
    for (const state of [...groups.keys()].sort()) {
      const bucket = (groups.get(state) ?? []).slice().sort((a, b) => a.id - b.id);
      const staleMs = Math.min(...bucket.map((task) => nowMs - parseIso(task.updatedAt)));
      findings.push(
        buildFinding({
          fingerprint: `download.stalled:${state}`,
          kind: 'download.stalled',
          severity: 'P1',
          title: '下载任务停滞',
          detail: `${state} 状态有 ${bucket.length} 个任务超过 ${minutes(t.stallMs)} 分钟没有更新（最久约 ${minutes(staleMs)} 分钟）`,
          evidence: {
            count: bucket.length,
            sampleTaskIds: sampleIds(bucket),
            state,
            thresholdMinutes: minutes(t.stallMs),
          },
          autoFixable: bucket.every((task) => task.leaseExpired),
        }),
      );
    }
  }

  /* 6. download.failure_spike:<error_code> */
  {
    const { windowTotal, failedTotal, failedByCode } = snapshot.attempts;
    const ratio = windowTotal > 0 ? failedTotal / windowTotal : 0;
    if (windowTotal > 0 && failedTotal >= t.failureMin && ratio >= t.failureRatio) {
      const normalizedCounts = new Map<string, number>();
      for (const [rawCode, count] of Object.entries(failedByCode)) {
        const code = normalizeErrorCode(rawCode);
        normalizedCounts.set(code, (normalizedCounts.get(code) ?? 0) + count);
      }
      const entries = [...normalizedCounts.entries()]
        .filter(([, count]) => count >= 3)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      // 兜底 :unknown 表示「没有任何真实错误码到 3 次」，根因未知时不允许自动修复。
      const hasRealCodes = entries.length > 0;
      const targets: Array<[string, number]> = hasRealCodes
        ? entries
        : [['unknown', failedTotal]];
      for (const [code, count] of targets) {
        findings.push(
          buildFinding({
            fingerprint: `download.failure_spike:${code}`,
            kind: 'download.failure_spike',
            severity: 'P1',
            title: '下载失败率偏高',
            detail: `${minutes(t.failureWindowMs)} 分钟内 ${windowTotal} 次尝试失败 ${failedTotal} 次（占比 ${Math.round(ratio * 100)}%），${code} 占 ${count} 次`,
            evidence: {
              code,
              count,
              failedTotal,
              windowTotal,
              ratio: Math.round(ratio * 1000) / 1000,
              thresholdMin: t.failureMin,
              thresholdRatio: t.failureRatio,
            },
            autoFixable: hasRealCodes && isCodeFixableErrorCode(code),
          }),
        );
      }
    }
  }

  /* 7. download.retry_storm:task:<id> */
  {
    const storms = snapshot.tasks.retryStorm
      .filter((task) => isRetryStormTask(task, t, nowMs))
      .sort((a, b) => a.id - b.id)
      .slice(0, 5);
    for (const task of storms) {
      const errorCode =
        typeof task.errorCode === 'string' && task.errorCode.trim() !== ''
          ? normalizeErrorCode(task.errorCode)
          : null;
      findings.push(
        buildFinding({
          fingerprint: `download.retry_storm:task:${task.id}`,
          kind: 'download.retry_storm',
          severity: 'P1',
          title: '任务重试风暴',
          // network_retries 是任务生命周期累计值，不能描述成「窗口内次数」。
          detail: `任务 #${task.id}（${task.state}）最近 ${minutes(t.failureWindowMs)} 分钟内有更新；累计网络重试 ${task.networkRetries} 次、总尝试 ${task.attempts} 次、调度重建 ${task.schedulerRebuilds} 次`,
          evidence: {
            taskId: task.id,
            state: task.state,
            attempts: task.attempts,
            networkRetries: task.networkRetries,
            recoveryRetries: task.recoveryRetries,
            hardFailures: task.hardFailures,
            schedulerRebuilds: task.schedulerRebuilds,
            errorCode,
          },
          autoFixable:
            (errorCode !== null && isCodeFixableErrorCode(errorCode)) ||
            task.schedulerRebuilds >= t.retryStormRebuilds,
        }),
      );
    }
  }

  /* 8. queue.retry_overdue */
  if (snapshot.tasks.retryOverdue >= 1 || snapshot.tasks.waitingNetworkOld >= 3) {
    const parts: string[] = [];
    if (snapshot.tasks.retryOverdue >= 1) {
      parts.push(
        `${snapshot.tasks.retryOverdue} 个任务重试逾期超过 ${minutes(t.retryOverdueGraceMs)} 分钟`,
      );
    }
    if (snapshot.tasks.waitingNetworkOld >= 3) {
      parts.push(
        `${snapshot.tasks.waitingNetworkOld} 个任务等待网络超过 ${minutes(t.waitingNetworkMs)} 分钟`,
      );
    }
    findings.push(
      buildFinding({
        fingerprint: 'queue.retry_overdue',
        kind: 'queue.retry_overdue',
        severity: 'P0',
        title: '重试队列逾期',
        detail: parts.join('；'),
        evidence: {
          retryOverdue: snapshot.tasks.retryOverdue,
          waitingNetworkOld: snapshot.tasks.waitingNetworkOld,
          retryGraceMinutes: minutes(t.retryOverdueGraceMs),
          waitingNetworkMinutes: minutes(t.waitingNetworkMs),
        },
        autoFixable: true,
      }),
    );
  }

  /* 9. task.automation_gave_up */
  if (snapshot.tasks.awaitingManual.length >= t.gaveUpMin) {
    const tasks = snapshot.tasks.awaitingManual.slice().sort((a, b) => a.id - b.id);
    findings.push(
      buildFinding({
        fingerprint: 'task.automation_gave_up',
        kind: 'task.automation_gave_up',
        severity: 'P1',
        title: '自动流程放弃任务',
        detail: `${minutes(t.gaveUpWindowMs)} 分钟内有 ${tasks.length} 个任务转人工，自动化已放弃重试`,
        evidence: {
          count: tasks.length,
          sampleTaskIds: sampleIds(tasks),
          windowMinutes: minutes(t.gaveUpWindowMs),
          threshold: t.gaveUpMin,
        },
        autoFixable: true,
      }),
    );
  }

  /* 10. business.reconcile_failed */
  {
    const reconcile = snapshot.reconcile;
    if (reconcile) {
      const startedMs = parseIso(reconcile.startedAt);
      const finishedMs = parseIso(reconcile.finishedAt);
      let trigger: 'failed' | 'running' | null = null;
      let referenceMs = Number.NaN;
      if (reconcile.status === 'failed') {
        referenceMs = Number.isFinite(finishedMs) ? finishedMs : startedMs;
        if (Number.isFinite(referenceMs) && referenceMs >= nowMs - t.reconcileFailedWindowMs) {
          trigger = 'failed';
        }
      } else if (reconcile.status === 'running') {
        referenceMs = startedMs;
        if (Number.isFinite(referenceMs) && referenceMs < nowMs - t.reconcileRunningMs) {
          trigger = 'running';
        }
      }
      // `failed` 只有「真代码/DB 错误」才算代码任务候选；离线/未授权类失败
      // 交给 `network.telegram_error`（实时）与 reconcile 自身 deferred 重试。
      const infraFailure =
        trigger === 'failed' && RECONCILE_OFFLINE_ERROR.test(reconcile.errorMessage ?? '');
      if (trigger && !infraFailure) {
        const errorHint = sanitizeWatchdogText(reconcile.errorMessage, 200);
        const detail =
          trigger === 'failed'
            ? `最近一次对账失败（errors=${reconcile.errors}）${errorHint ? `：${errorHint}` : ''}`
            : `对账任务已运行约 ${minutes(nowMs - referenceMs)} 分钟仍未结束（阈值 ${minutes(t.reconcileRunningMs)} 分钟）`;
        findings.push(
          buildFinding({
            fingerprint: 'business.reconcile_failed',
            kind: 'business.reconcile_failed',
            severity: 'P0',
            title: trigger === 'failed' ? '对账任务失败' : '对账任务卡住',
            detail,
            evidence: {
              status: reconcile.status,
              errors: reconcile.errors,
              ageMinutes: minutes(nowMs - referenceMs),
              thresholdMinutes: minutes(
                trigger === 'failed' ? t.reconcileFailedWindowMs : t.reconcileRunningMs,
              ),
            },
            autoFixable: true,
          }),
        );
      }
    }
  }

  /* 11. business.alert_backlog */
  {
    const { p0Pending, p0OldestCreatedAt, p1Overdue } = snapshot.alerts;
    const oldestMs = parseIso(p0OldestCreatedAt);
    const p0OldestMinutes = Number.isFinite(oldestMs) ? minutes(nowMs - oldestMs) : null;
    const p0Overdue = Number.isFinite(oldestMs) && oldestMs < nowMs - t.alertOverdueMs;
    if (p0Pending >= t.alertBacklogMin || p0Overdue || p1Overdue >= P1_OVERDUE_MIN) {
      const parts: string[] = [];
      if (p0Pending > 0) parts.push(`P0 待发 ${p0Pending} 条`);
      if (p0Overdue) parts.push(`最久已积压 ${p0OldestMinutes ?? 0} 分钟`);
      if (p1Overdue >= P1_OVERDUE_MIN) parts.push(`P1 逾期 ${p1Overdue} 条`);
      findings.push(
        buildFinding({
          fingerprint: 'business.alert_backlog',
          kind: 'business.alert_backlog',
          severity: 'P0',
          title: '告警积压',
          detail: parts.length > 0 ? parts.join('，') : '告警队列存在积压',
          evidence: {
            p0Pending,
            p0OldestMinutes,
            p1Overdue,
            p0Min: t.alertBacklogMin,
            overdueMinutes: minutes(t.alertOverdueMs),
            p1OverdueMin: P1_OVERDUE_MIN,
          },
          autoFixable: true,
        }),
      );
    }
  }

  /* 12. business.qq_final_reply_stuck */
  if (snapshot.qqBotEnabled && snapshot.qqStuckFinalReplies >= t.qqStuckMin) {
    findings.push(
      buildFinding({
        fingerprint: 'business.qq_final_reply_stuck',
        kind: 'business.qq_final_reply_stuck',
        severity: 'P1',
        title: 'QQ 终态回复卡住',
        detail: `${snapshot.qqStuckFinalReplies} 条终态回复超过 ${minutes(t.qqStuckMs)} 分钟仍未发出`,
        evidence: {
          count: snapshot.qqStuckFinalReplies,
          overdueMinutes: minutes(t.qqStuckMs),
          threshold: t.qqStuckMin,
        },
        autoFixable: true,
      }),
    );
  }

  /* 13. storage.unhealthy:<kind>:<unhealthy|low> */
  {
    const kinds: Array<{ kind: 'downloads' | 'media'; diagnosis: StorageDiagnosis | null }> = [
      { kind: 'downloads', diagnosis: snapshot.storage.downloads },
      { kind: 'media', diagnosis: snapshot.storage.media },
    ];
    const labels: Record<'downloads' | 'media', string> = {
      downloads: '下载目录',
      media: '媒体目录',
    };
    for (const { kind, diagnosis } of kinds) {
      if (!diagnosis) continue;
      const unhealthy = !diagnosis.ok;
      const freeBytes = diagnosis.freeBytes;
      const low = typeof freeBytes === 'number' && freeBytes < t.storageLowBytes;
      if (!unhealthy && !low) continue;
      const suffix = unhealthy ? 'unhealthy' : 'low';
      findings.push(
        buildFinding({
          fingerprint: `storage.unhealthy:${kind}:${suffix}`,
          kind: 'storage.unhealthy',
          severity: 'P0',
          title: unhealthy ? '存储不可用' : '存储空间不足',
          detail: unhealthy
            ? `${labels[kind]}不可用（可写 ${diagnosis.writable ? '是' : '否'}，可读 ${diagnosis.readable ? '是' : '否'}）`
            : `${labels[kind]}剩余 ${formatGiB(freeBytes ?? 0)}，低于 ${formatGiB(t.storageLowBytes)} 阈值`,
          evidence: {
            storageKind: kind,
            ok: diagnosis.ok,
            writable: diagnosis.writable,
            readable: diagnosis.readable,
            identityMatches: diagnosis.identityMatches,
            freeBytes: typeof freeBytes === 'number' ? freeBytes : null,
            thresholdBytes: t.storageLowBytes,
          },
          autoFixable: false,
        }),
      );
    }
  }

  return findings;
}

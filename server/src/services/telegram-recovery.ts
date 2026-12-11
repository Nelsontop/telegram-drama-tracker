/**
 * 运行期 Telegram 会话自愈。
 *
 * 背景（2026-12-11 值守 P1，incident id=3，occurrences=18）：
 *   04:55Z 进程重启 → 启动恢复 4 次尝试全部 `net::ERR_TIMED_OUT` → 05:01:06Z 记 final error；
 *   05:01Z–10:39Z（**5 小时 38 分钟**）没有任何 connect/restore 尝试：
 *   `telegram_profile.state='error'` 一直不动，scheduler 每 2 分钟以 `adapter_offline`
 *   跳过全部订阅；直到人工 `systemctl restart` 才在 10:40:31Z 回到 ready。
 *
 * `restoreTelegramSessionOnStartup()` 只覆盖「进程刚启动」这一刻：启动恢复用尽后，
 * 运行期没有任何自愈路径——网络/代理恢复、页面崩溃、浏览器被外部关掉都不会被拉起。
 * 本模块就是那条缺的路径：进程存活期间，只要会话停在 `error`/`disconnected`，
 * 就按退避自动重连，直到 ready，或落到必须人工处理的状态。
 *
 * 判定表（tick 的前置条件，**按这个顺序**判断，任一不满足就按对应结论结束这一拍）：
 *
 * | 条件 | 结论 |
 * | --- | --- |
 * | `adapter.mode !== 'playwright'` | 返回（mock 没有持久登录，绝不启动浏览器） |
 * | 未 `arm`（启动恢复还没结算） / 本轮 `inFlight` | 返回 |
 * | `snapshot().state === 'ready'` | 清零 streak/退避/pause/lastError，**不 connect**（人工扫码恢复也算） |
 * | `pausedReason !== null` | **不 connect**，但做一次低频状态复核后返回（见下） |
 * | `state` ∈ {`error`,`disconnected`} | 才尝试（其余等待退避） |
 * | `starting` / `qr_pending` / `password_pending` | 一律不碰（需要人） |
 * | `snapshot().connectedAt === null`（从未授权）或 `revoked()` | 返回 |
 * | `nextAttemptAt` 未到期 | 返回（15s tick 只意味着最多晚 15s 尝试） |
 *
 * **ready 必须排在 paused 之前**：pause 的来源之一是「connect 后落到二维码/两步
 * 验证」，而管理员随后在页面上扫码/输密码把会话拉回 ready 时**不经过
 * `POST /connect`**（镜像由 UI 轮询 `/api/telegram/status` 更新）。若 paused 先
 * 返回，镜像永远等不到 ready，这次 pause 会留到进程重启，之后任何运行期崩溃都
 * 不再自愈。因此 paused 的语义是「禁止 connect，但保留低频状态复核」——人工把
 * 状态推回 ready 后，镜像下一拍变 ready，再下一拍由 ready 分支清掉 pause。
 *
 * 退避表（`streak` = 同一轮连续失败次数）：
 *
 * | streak | 1 | 2 | 3 | 4 | ≥5 |
 * | --- | --- | --- | --- | --- | --- |
 * | 下次尝试 | +1min | +2min | +5min | +10min | +15min（封顶） |
 *
 * 码属于 `unsupported` / `browser_launch_failed` / `unauthorized` 时改走
 * `HARD_FAILURE_DELAY_MS`（30 分钟）：等网络不会让 Chromium 变得更可运行，
 * 也不该把「二进制缺失」按 1 分钟节奏刷进 events。
 */

import { recordEvent } from '../events.ts';
import { getAdapter } from '../runtime.ts';
import {
  isAdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
  type WebAdapter,
} from '../adapters/types.ts';
import {
  isTelegramSessionRevoked,
  profileSnapshot,
  refreshStatusFromAdapter,
  type TelegramProfileSnapshot,
} from './telegram.ts';
import { applyAdapterStateToSources } from './sources.ts';

/** 运行期重连退避：1 / 2 / 5 / 10 / 15 分钟（15 分钟封顶）。 */
export const RECOVERY_DELAYS_MS = [60_000, 120_000, 300_000, 600_000, 900_000];

/** 重试等不出来的失败（等 15 分钟再来只是把同一个错误写进日志）。 */
export const HARD_FAILURE_DELAY_MS = 30 * 60_000;

/**
 * `ready` 会话的低频状态复核间隔。
 *
 * `telegram_profile.state` 是适配器状态的**镜像**，只在有人调用
 * `refreshStatusFromAdapter()` 时更新（`/api/telegram/status`、`/api/diagnostics`、
 * 启动恢复）。页面崩溃（`page.on('crash')` → `error`）与浏览器被外部关掉
 * （上下文 `close` → `disconnected`）只改适配器内存态：没有人同步就不会落库，
 * 本 tick 也就看不见。所以 ready 时每 5 分钟做一次真实状态复核（12 次/小时，
 * 远低于调度扫描本身的 status 调用量），把「崩溃/被关掉」及时写回镜像，
 * 下一拍就进入重连路径。这是 tick 唯一会碰适配器的「healthy」分支，且**不会**
 * 因此发起 connect。
 */
const READY_RESYNC_INTERVAL_MS = 5 * 60_000;

/** 状态明确停在「需要重连」的两个值。 */
const RECOVERABLE_STATES: ReadonlySet<TelegramConnectionState> = new Set([
  'error',
  'disconnected',
]);

/** 二维码/两步验证：只能人来做，自动重连在这里只会打断人工流程。 */
const MANUAL_STATES: ReadonlySet<TelegramConnectionState> = new Set([
  'qr_pending',
  'password_pending',
]);

/** 只靠重试解决不了的失败码：直接退到 30 分钟。 */
const HARD_FAILURE_CODES: ReadonlySet<string> = new Set([
  'unsupported',
  'browser_launch_failed',
  'unauthorized',
]);

export interface TelegramRecoveryDeps {
  now?: () => number;
  adapter?: () => WebAdapter;
  connect?: () => Promise<unknown>;
  refreshStatus?: () => Promise<TelegramStatus>;
  snapshot?: () => TelegramProfileSnapshot;
  revoked?: () => boolean;
}

/** 健康检查暴露的内存态（不读库、不碰适配器）。 */
export interface TelegramRecoveryHealth {
  armed: boolean;
  pausedReason: string | null;
  inFlight: boolean;
  streak: number;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
}

interface RecoveryState {
  armed: boolean;
  pausedReason: string | null;
  inFlight: boolean;
  /** 本轮连续失败次数；ready / 成功恢复后清零。 */
  streak: number;
  /** 进程内累计的 connect 尝试次数（只在成功事件里读给用户看）。 */
  attempts: number;
  /** Epoch-ms；`null` = 没有待执行的退避，下一拍即到期。 */
  nextAttemptAt: number | null;
  /** Epoch-ms；最近一次真正发起 connect 的时间。 */
  lastAttemptAt: number | null;
  lastError: string | null;
  /** 本轮失败链是否已经记过 warning（同一轮只记第一条）。 */
  warned: boolean;
  /** 最近一次 ready 会话状态复核时间（Epoch-ms）。 */
  lastReadyCheckAt: number | null;
}

function initialState(): RecoveryState {
  return {
    armed: false,
    pausedReason: null,
    inFlight: false,
    streak: 0,
    attempts: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    lastError: null,
    warned: false,
    lastReadyCheckAt: null,
  };
}

let state: RecoveryState = initialState();

function isoOrNull(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

/** 失败描述：适配器失败带分类码（与 telegram-restore 同一口径）。 */
function describeError(error: unknown): string {
  if (isAdapterError(error)) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorCode(error: unknown): string | null {
  return isAdapterError(error) ? error.code : null;
}

/** 14 → "约 14 分钟后重试"（30 分钟量级也走这里，不四舍五入到小时）。 */
function delayLabel(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `约 ${minutes} 分钟后重试`;
}

/** 健康态只管内存：永远不会因为库/适配器不可用而让 `/api/health` 失败。 */
export function telegramRecoveryHealth(): TelegramRecoveryHealth {
  return {
    armed: state.armed === true,
    pausedReason: state.pausedReason,
    inFlight: state.inFlight === true,
    streak: Number.isFinite(state.streak) ? state.streak : 0,
    attempts: Number.isFinite(state.attempts) ? state.attempts : 0,
    nextAttemptAt: isoOrNull(state.nextAttemptAt),
    lastAttemptAt: isoOrNull(state.lastAttemptAt),
    lastError: state.lastError,
  };
}

/**
 * 启动恢复结算（成功或失败）后调用：从这里开始运行期自愈接管。
 *
 * 同时清掉管理员的「主动断开」暂停与失败链告警标记——一次新的接续不应该
 * 继承上一条链的告警抑制。`nextAttemptAt = null` 意味着**下一拍立即尝试一次**
 * （启动恢复已经退避过好几轮，不必再等 1 分钟才动）。
 */
export function armTelegramRecovery(): void {
  state.armed = true;
  state.pausedReason = null;
  state.nextAttemptAt = null;
  state.warned = false;
}

/**
 * 暂停自动重连，只留人工路径。
 *
 * 调用点：管理员主动断开（路由里必须早于 `disconnect()`，否则自动重连会把
 * 刚断开的会话立刻拉回来）、以及 connect 之后落到二维码/两步验证界面。
 */
export function pauseTelegramRecovery(reason: string): void {
  state.pausedReason = reason;
  state.nextAttemptAt = null;
}

/** 测试钩子：连同 armed/paused/streak/attempts 一起归零。 */
export function resetTelegramRecoveryForTests(): void {
  state = initialState();
}

/** 一条失败链只记一条 warning：后续失败只更新健康态，不刷事件。 */
function recordFailure(reason: string, code: string | null, now: () => number): void {
  state.streak += 1;
  state.lastError = reason;
  const hard = code !== null && HARD_FAILURE_CODES.has(code);
  const delay = hard
    ? HARD_FAILURE_DELAY_MS
    : RECOVERY_DELAYS_MS[Math.min(state.streak - 1, RECOVERY_DELAYS_MS.length - 1)];
  const base = now();
  state.nextAttemptAt = (Number.isFinite(base) ? base : Date.now()) + delay;
  if (state.warned) return;
  state.warned = true;
  recordEvent({
    severity: 'warning',
    category: 'telegram',
    message: `Telegram 会话自动重连失败：${reason}；${delayLabel(delay)}`,
    data: { streak: state.streak, code, delayMs: delay },
  });
}

function clearFailureChain(): void {
  state.streak = 0;
  state.nextAttemptAt = null;
  state.lastError = null;
  state.warned = false;
  state.pausedReason = null;
}

/**
 * 运行期自愈 tick（worker 槽位：15 秒一拍）。
 *
 * 不阻塞、幂等、单飞：`inFlight` 从一开始就置位、`finally` 清掉；整拍包在
 * try 里——worker 槽位收到异常会记 `incident.worker_tick_failed`，自愈失败
 * 本身不该变成新事故。
 */
export async function telegramRecoveryTick(deps: TelegramRecoveryDeps = {}): Promise<void> {
  if (state.inFlight) return;
  state.inFlight = true;
  try {
    await runRecoveryTick(deps);
  } catch (error) {
    // 库/适配器异常都在这里收口：保留可读原因给健康检查，不向外抛。
    state.lastError = describeError(error);
  } finally {
    state.inFlight = false;
  }
}

async function runRecoveryTick(deps: TelegramRecoveryDeps): Promise<void> {
  const adapter = (deps.adapter ?? getAdapter)();
  // mock 适配器没有持久登录可恢复：绝不在这里启动浏览器。
  if (adapter.mode !== 'playwright') return;

  // 启动恢复还没结算：不动作（这一刻连镜像都还不代表运行期状态）。
  if (!state.armed) return;

  const now = deps.now ?? Date.now;
  const snapshot = (deps.snapshot ?? profileSnapshot)();

  // **ready 判定必须排在 paused 之前**（否则 pause 会永久生效，见下方 paused 分支）。
  if (snapshot.state === 'ready') {
    // 人工扫码/两步验证恢复也算：健康态清零（含 paused），且绝不 connect。
    clearFailureChain();
    await resyncReadySession(deps, now);
    return;
  }

  if (state.pausedReason !== null) {
    // paused **不是「什么都不做」**：管理员主动断开、或 connect 后落到二维码/两步
    // 验证界面时置位。人工扫码/输密码把会话拉回 ready 走的是页面本身 + UI 轮询
    // `/api/telegram/status`，**不经过 `POST /connect`**——如果这里直接 return，
    // 镜像永远等不到 ready，pause 会一直留到进程重启，之后任何运行期崩溃都不再
    // 自愈（等于把本切片的全部价值抵消掉）。
    //
    // 所以 paused 只禁止 connect，仍然做低频状态复核：人工把状态推回 ready 后，
    // 镜像由下一拍复核写回，再下一拍走上面的 ready 分支清掉 pause。
    await resyncReadySession(deps, now);
    return;
  }

  if (!RECOVERABLE_STATES.has(snapshot.state)) return;
  // 从未授权（还没有 connectedAt）或已显式撤销：只能人来扫码。
  if (snapshot.connectedAt === null) return;
  if ((deps.revoked ?? isTelegramSessionRevoked)()) return;

  const at = now();
  if (state.nextAttemptAt !== null && at < state.nextAttemptAt) return;

  const connect = deps.connect ?? (() => adapter.connect());
  const refreshStatus = deps.refreshStatus ?? refreshStatusFromAdapter;

  state.attempts += 1;
  state.lastAttemptAt = Number.isFinite(at) ? at : Date.now();

  try {
    await connect();
  } catch (error) {
    recordFailure(describeError(error), errorCode(error), now);
    return;
  }

  // connect 返回不代表会话可用：以适配器/镜像回报的状态为准。
  let status: TelegramStatus;
  try {
    status = await refreshStatus();
  } catch (error) {
    recordFailure(describeError(error), errorCode(error), now);
    return;
  }

  if (status.state === 'ready') {
    applyAdapterStateToSources('ready');
    clearFailureChain();
    recordEvent({
      category: 'telegram',
      message: `Telegram 会话已在运行期自动恢复（第 ${state.attempts} 次尝试）`,
      data: { state: status.state, accountLabel: status.accountLabel },
    });
    return;
  }
  if (MANUAL_STATES.has(status.state)) {
    // 授权真的没了：停下来等人扫码/提交两步验证，别再自动打断。
    pauseTelegramRecovery('需要重新扫码/两步验证');
    recordEvent({
      severity: 'warning',
      category: 'telegram',
      message: `Telegram 会话需要人工处理：当前状态 ${status.state}（需要重新扫码/两步验证），自动重连已暂停`,
      data: { state: status.state },
    });
    return;
  }
  recordFailure(`当前状态：${status.state}`, null, now);
}

/**
 * 低频状态复核（ready 分支与 paused 分支共用）：把「页面崩溃 / 浏览器被关掉 /
 * 人工已扫码回到 ready」这类只存在于适配器内存里的状态写回 `telegram_profile`。
 *
 * - ready 分支：崩溃/被关掉 → 镜像变 error/disconnected → 下一拍进入重连路径；
 * - paused 分支：人工扫码把会话拉回 ready → 镜像变 ready → 下一拍清掉 pause。
 *
 * 复核失败只吞掉，不改变任何结论（下一次 tick 仍按持久化状态判断）。
 */
async function resyncReadySession(deps: TelegramRecoveryDeps, now: () => number): Promise<void> {
  const at = now();
  if (
    state.lastReadyCheckAt !== null &&
    Number.isFinite(at) &&
    at - state.lastReadyCheckAt < READY_RESYNC_INTERVAL_MS
  ) {
    return;
  }
  state.lastReadyCheckAt = Number.isFinite(at) ? at : Date.now();
  try {
    await (deps.refreshStatus ?? refreshStatusFromAdapter)();
  } catch {
    /* 复核只是提前发现故障：拿不到状态不影响本拍结论。 */
  }
}

/**
 * 适配器失败的**唯一出口**（c4 切片）。
 *
 * 改造前同一件事散在 `playwright.ts` 的四个入口里：
 *  - `classifyAdapterFailure(error, phase)`：Playwright / 页面 evaluate 抛出的原生错误；
 *  - `mapPageFailure(failure, {context})`：页面探针返回的 `PageFailure`（13 分支 switch）；
 *  - `mapBotPageFailure(failure, context)`：bot 会话页面失败（先复核登录态）；
 *  - `adapterErrorFromMessage(context, message)`：页面二手错误文本。
 * 于是 `FLOOD_WAIT` 有 3 份正则、`CHANNEL_PRIVATE` 有 2 份、鉴权 token 集合两份且
 * 不一致（driver 认 `SESSION_EXPIRED|AUTH_RESTART`，页面二手文本不认），同一个底层
 * 错误走不同入口会拿到不同码。
 *
 * 现在它们收成一个出口 `classifyFailure(error, context)`：
 *  - `page code → adapter code` 是一张表（`PAGE_FAILURE_CODE`），不再是 switch；
 *  - 文本判据是一张有序规则表（`TEXT_RULES`）+ 六张 token 表（鉴权/频道/会话关闭/
 *    profile/启动/网络），token 各自声明在哪些
 *    用途（driver / page / channel-resolve）生效；正则只剩 `FLOOD_WAIT`（要取秒数）、profile 占用里的
 *    `profile.*use` 和 driver 的超时措辞；
 *  - 「超时归 network 还是 web_changed」由 `timeoutCodeForPhase` 唯一表达，
 *    `withAdapterTimeout` 的调用点只传阶段，不再各自写码；
 *  - launch 是 `phase: 'launch'`，并且类型上要求调用方先跑完可执行文件自检
 *    （`probe`），把「启动失败要看自检证据」这条顺序约束写进签名。
 *
 * 不变量（由 `test/126-adapter-failure-table.test.ts` 对 ad4b591 的行为快照钉住）：
 *  - 同一路径同一输入，`code` 与 `retry` 与改造前完全一致；
 *  - `AdapterError` 原样透传（不重复分类）；
 *  - 鉴权 token 的 surface 分叉**保留**：页面二手文本仍不认 `SESSION_EXPIRED` /
 *    `AUTH_RESTART`（见 `AUTH_TOKENS` 的注释）。
 */

import path from 'node:path';
import type { BrowserProbeResult } from './browser.ts';
import { AdapterError, type AdapterErrorCode } from '../types.ts';
import type { PageFailure, PageFailureCode } from './web-state.ts';

/* ------------------------------------------------------------------ 阶段 */

/**
 * 失败发生在哪一步。阶段决定**超时**怎么归类，不决定页面码怎么映射。
 *
 * `launch` 单独成阶段：Chromium 进程根本没起来（二进制/参数/profile 占用）与运行期
 * 页面崩溃是两件事，不能共用一个码，而且它需要一次可执行文件自检作为证据。
 */
export type AdapterPhase =
  | 'connect'
  | 'launch'
  | 'navigation'
  | 'page'
  | 'scan'
  | 'search'
  | 'download'
  | 'status';

/** 会出现在 `withAdapterTimeout` 上的阶段；`launch` 由 `probe` 分支独占。 */
export type TimeoutPhase = Exclude<AdapterPhase, 'launch'>;

/**
 * 失败从哪条路径来：
 *  - `driver`：Playwright / 页面 evaluate 抛出的原生错误（不是 `PageFailure`）；
 *  - `page`：页面探针返回的 `PageFailure`；
 *  - `bot`：bot 会话的页面失败——其中三个码在分类前必须复核登录态。
 */
export type AdapterSurface = 'driver' | 'page' | 'bot';

/** 运行期失败上下文（launch 之外）。 */
export type RuntimeFailureContext =
  | { readonly phase: TimeoutPhase; readonly surface: 'driver' }
  | { readonly phase: TimeoutPhase; readonly surface: 'page'; readonly context: string }
  | {
      readonly phase: TimeoutPhase;
      readonly surface: 'bot';
      readonly context: string;
      /** 登录态复核结论；`false` = 页面已回到扫码/口令界面。未复核时按已登录处理。 */
      readonly authorized?: boolean;
    };

/**
 * 分类上下文。用判别联合而不是可选字段，是为了让两条顺序约束在类型上成立：
 *  - `launch` 必须带自检结论（`probe`），否则分类会退回「猜」；
 *  - `page` / `bot` 必须带人话前缀（`context`），错误文案要用它；
 *  - `bot` 的 `authorized` 由调用方先 `await` 复核再传（分类本身是同步纯函数）。
 */
export type FailureContext =
  | { readonly phase: 'launch'; readonly surface: 'driver'; readonly probe: BrowserProbeResult | null }
  | RuntimeFailureContext;

/* ------------------------------------------------------------------ 出口 */

/** 唯一的失败分类出口。`code`/`retry` 与改造前的四个入口逐行一致。 */
export function classifyFailure(error: unknown, context: FailureContext): AdapterError {
  // 已经是 AdapterError 就原样透传：重复分类会把带 retryAfterSeconds 的码冲掉。
  if (error instanceof AdapterError) return error;
  if (context.phase === 'launch') return launchFailure(error, context.probe);
  if (isPageFailure(error)) return pageFailureToError(error, context);
  return textFailure(messageOf(error), context);
}

/**
 * 阶段 → 超时码。这是「超时该不该走网络重试预算」的唯一出处。
 *
 * 扫描/下载/导航/连接期的超时是页面繁忙或网络抖动（重试即恢复）；`page`/`search`/
 * `status` 期的超时更可能是页面结构或能力不匹配，按 `web_changed` 交人工核对。
 *
 * 扫描期归网络有现场依据：2026-11-13 08:08–08:12Z source 3 连续三次「读取频道消息
 * 超时」，一分钟内重试即成功；按 `web_changed` 记录会被读成「页面改版」。
 */
export function timeoutCodeForPhase(phase: TimeoutPhase): AdapterErrorCode {
  switch (phase) {
    case 'navigation':
    case 'connect':
    case 'download':
    case 'scan':
      return 'network';
    case 'page':
    case 'search':
    case 'status':
      return 'web_changed';
  }
}

/**
 * bot 会话里哪些页面失败码需要在分类前复核登录态。
 *
 * 这三个码（打不开会话 / 没有输入框 / 管理器缺失）**不能**直接变成 `unauthorized`：
 * 那会被 HTTP 层翻成 409 `reauth_required`，把「会话打不开」误导成「需要重新登录」。
 * 谓词放在本 module，调用方只负责「怎么问页面」，不负责「什么时候问」。
 */
export const BOT_AUTH_PROBE_CODES: ReadonlySet<PageFailureCode> = new Set<PageFailureCode>([
  'not_found',
  'web_changed',
  'no_capability',
]);

export function needsAuthorizationProbe(failure: PageFailure): boolean {
  return BOT_AUTH_PROBE_CODES.has(failure.code);
}

/* -------------------------------------------------------------- 页面码表 */

/**
 * `PageFailureCode` → 适配器码；`'delegate'` = 交给页面二手文本链继续判定。
 *
 * 只在这张表里出现一次：改一个码等于改一条映射，不再有散落的 switch 分支。
 */
const PAGE_FAILURE_CODE: Record<PageFailureCode, AdapterErrorCode | 'delegate'> = {
  no_capability: 'web_changed',
  not_found: 'unauthorized',
  forbidden: 'unauthorized',
  flood_wait: 'flood_wait',
  network: 'network',
  message_deleted: 'message_deleted',
  // 目标消息不在页面已加载窗口：对下载而言就是「附件拿不到」，终态不能落 unknown。
  message_not_loaded: 'attachment_unavailable',
  attachment_unavailable: 'attachment_unavailable',
  unsupported: 'unsupported',
  // 取消是调用方主动放弃：按可重试的网络中断收口（与改造前一致）。
  cancelled: 'network',
  resolve_error: 'delegate',
  web_changed: 'web_changed',
  unknown: 'delegate',
};

function isPageFailure(value: unknown): value is PageFailure {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { ok?: unknown; code?: unknown; reason?: unknown };
  return (
    candidate.ok === false &&
    typeof candidate.code === 'string' &&
    typeof candidate.reason === 'string'
  );
}

function pageFailureToError(failure: PageFailure, context: RuntimeFailureContext): AdapterError {
  const label = context.surface === 'driver' ? '页面探针' : context.context;

  // bot 会话：这三个码先看登录态，再决定是「需要重新授权」还是「页面/会话问题」。
  if (context.surface === 'bot' && BOT_AUTH_PROBE_CODES.has(failure.code)) {
    if (context.authorized === false) {
      return new AdapterError(
        'unauthorized',
        `${label}失败：${failure.reason}（页面已回到登录/扫码状态，需要重新授权）`,
      );
    }
    return new AdapterError(
      'web_changed',
      `${label}失败：${failure.reason}。这是页面结构/会话打开问题，不是授权失效，无需重新扫码。`,
    );
  }

  const code = PAGE_FAILURE_CODE[failure.code];
  if (code === 'delegate') {
    return textFailure(failure.reason, { phase: context.phase, surface: 'page', context: label });
  }
  if (failure.code === 'cancelled') {
    // 取消不带上下文与原因：改造前就是这么写的，调用方按「已取消」展示。
    return new AdapterError('network', '下载已取消');
  }
  if (failure.code === 'flood_wait') {
    return new AdapterError(
      'flood_wait',
      `${label}失败：${failure.reason}`,
      failure.floodWaitSeconds ?? 60,
    );
  }
  if (failure.code === 'no_capability') {
    return new AdapterError(
      code,
      `${label}失败：${failure.reason}。官方 Web 页面对象与适配器不匹配，已停止本次操作。`,
    );
  }
  return new AdapterError(code, `${label}失败：${failure.reason}`);
}

/* ------------------------------------------------------------ 文本判据表 */

/**
 * 一个 token 在哪些用途上生效。
 *
 * `driver` / `page` 是失败分类的两条路径，`channel-resolve` 是频道解析的
 * 「这个频道不可访问」判据（它不复用页面失败的码表，但共用同一批 token）。
 *
 * 用途分开写而不是抹平，是因为两条路径今天认的 token 本来不同：抹平会让某些输入的
 * 码变化（对外可见），所以按用途显式声明。
 */
type FailureUse = 'driver' | 'page' | 'channel-resolve';

interface FailureToken {
  readonly token: string;
  readonly uses: readonly FailureUse[];
}

/** 鉴权失败 token 表（唯一出处）。 */
const AUTH_TOKENS: readonly FailureToken[] = [
  { token: 'AUTH_KEY_UNREGISTERED', uses: ['driver', 'page'] },
  { token: 'AUTH_KEY_INVALID', uses: ['driver', 'page'] },
  { token: 'SESSION_REVOKED', uses: ['driver', 'page'] },
  { token: 'USER_DEACTIVATED', uses: ['driver', 'page'] },
  // 分叉保留：页面二手文本今天不认这两个 token（driver 路径认）。放开会把页面路径
  // 的 `unknown` 变成 `unauthorized`（对外 409 reauth_required），属于行为变化；
  // 要收敛就把 `uses` 扩成 ['driver','page']，并同时更新 test/126 的码表快照。
  { token: 'SESSION_EXPIRED', uses: ['driver'] },
  { token: 'AUTH_RESTART', uses: ['driver'] },
];

/**
 * 频道不可访问的 token。
 *
 * 三个 token 同时服务「页面失败分类」与「频道解析」；`CHANNEL_PUBLIC_GROUP_NA` 只
 * 服务后者——页面失败分类今天不认它，放开会把 `unknown` 变 `unauthorized`。
 */
const CHANNEL_TOKENS: readonly FailureToken[] = [
  { token: 'CHANNEL_PRIVATE', uses: ['page', 'channel-resolve'] },
  { token: 'CHANNEL_INVALID', uses: ['page', 'channel-resolve'] },
  { token: 'USER_NOT_PARTICIPANT', uses: ['page', 'channel-resolve'] },
  { token: 'CHANNEL_PUBLIC_GROUP_NA', uses: ['channel-resolve'] },
];

const BROWSER_CLOSED_TOKENS: readonly FailureToken[] = [
  { token: 'TARGET PAGE, CONTEXT OR BROWSER HAS BEEN CLOSED', uses: ['driver'] },
  { token: 'TARGET CLOSED', uses: ['driver'] },
  { token: 'BROWSER HAS BEEN CLOSED', uses: ['driver'] },
  { token: 'BROWSER HAS DISCONNECTED', uses: ['driver'] },
  { token: 'PROTOCOL ERROR', uses: ['driver'] },
];

const PROFILE_IN_USE_TOKENS: readonly FailureToken[] = [
  { token: 'PROCESSSINGLETON', uses: ['driver'] },
  { token: 'SINGLETONLOCK', uses: ['driver'] },
  { token: 'CANNOT OPEN USER DATA DIRECTORY', uses: ['driver'] },
];

const LAUNCH_TOKENS: readonly FailureToken[] = [
  { token: 'ENOENT', uses: ['driver'] },
  { token: 'ENOEXEC', uses: ['driver'] },
  { token: "EXECUTABLE DOESN'T EXIST", uses: ['driver'] },
  { token: 'FAILED TO LAUNCH', uses: ['driver'] },
  { token: 'BROWSERTYPE.LAUNCH', uses: ['driver'] },
];

/**
 * 网络错误 token。两条路径的集合本来不同（`driver` 认 `NS_ERROR_`/`EAI_AGAIN`，
 * `page` 认粗粒度 `ECONN`），这里按 surface 标注，保持逐条等价。
 */
const NETWORK_TOKENS: readonly FailureToken[] = [
  { token: 'NET::ERR_', uses: ['driver', 'page'] },
  { token: 'NS_ERROR_', uses: ['driver'] },
  { token: 'ECONN', uses: ['page'] },
  { token: 'ECONNREFUSED', uses: ['driver'] },
  { token: 'ECONNRESET', uses: ['driver'] },
  { token: 'ENOTFOUND', uses: ['driver', 'page'] },
  { token: 'EAI_AGAIN', uses: ['driver'] },
  { token: 'ETIMEDOUT', uses: ['driver', 'page'] },
  { token: 'SOCKET HANG UP', uses: ['driver', 'page'] },
];

/**
 * `FLOOD_WAIT_<n>` 的秒数；不是限流文本返回 `null`。
 *
 * 分类之外只有频道解析要用它（那里限流不是错误码选择，而是先决定要不要抛）。
 */
export function matchFloodWaitSeconds(message: string): number | null {
  const match = FLOOD_WAIT_PATTERN.exec(message);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

/** 「当前账号无权访问该频道」的判据：分类与频道解析共用 `CHANNEL_TOKENS`。 */
export function isChannelAccessError(message: string): boolean {
  return matchesTokens(message.toUpperCase(), CHANNEL_TOKENS, 'channel-resolve');
}

/** 超时文案的判据（driver 路径专有：页面二手文本不带「超时」措辞分支）。 */
const TIMEOUT_PATTERN = /Timeout .* exceeded|timed out|Timeout of \d+ms|超时/i;

type TextRuleId =
  | 'auth'
  | 'channel'
  | 'browser_closed'
  | 'profile_in_use'
  | 'launch_failure'
  | 'network';

interface TextRule {
  readonly id: TextRuleId;
  readonly tokens: readonly FailureToken[];
  /** token 之外的额外形状（`profile.*(already|in) use` 这类必须用正则）。 */
  readonly patterns?: readonly RegExp[];
  /** 命中后的错误；`surface` 决定文案模板，`phase` 只影响超时文案。 */
  readonly error: (
    message: string,
    surface: 'driver' | 'page',
    label: string,
    phase: TimeoutPhase,
  ) => AdapterError;
}

/**
 * 有序规则表：命中即返回，顺序即优先级。
 *
 * driver 顺序与改造前的 `classifyAdapterFailure` 一致（鉴权 → 会话关闭 → profile
 * 占用 → 启动失败 → 网络 → 超时）；页面路径只跑 auth/channel/network，其余规则的
 * token 都标了 `driver`，对页面路径等价于跳过。
 */
const TEXT_RULES: readonly TextRule[] = [
  {
    id: 'auth',
    tokens: AUTH_TOKENS,
    error: (_message, surface, label) =>
      surface === 'driver'
        ? new AdapterError('unauthorized', 'Telegram 登录状态已失效，请重新扫码授权')
        : new AdapterError('unauthorized', `${label}：登录状态已失效，请重新扫码授权`),
  },
  {
    id: 'channel',
    tokens: CHANNEL_TOKENS,
    error: (_message, _surface, label) =>
      new AdapterError('unauthorized', `${label}：当前账号无权访问该频道`),
  },
  {
    id: 'browser_closed',
    tokens: BROWSER_CLOSED_TOKENS,
    error: () =>
      new AdapterError('network', '浏览器会话已关闭或页面已崩溃，请重新连接 Telegram Web'),
  },
  {
    id: 'profile_in_use',
    tokens: PROFILE_IN_USE_TOKENS,
    patterns: [/profile.*(?:already|in) use/i],
    error: (message) =>
      new AdapterError(
        'unsupported',
        `Chromium profile 目录正被其它进程占用或残留单实例锁：${truncate(message)}。` +
          '请确认没有其它 Chromium 使用同一 profile 后清理残留锁再重试。',
      ),
  },
  {
    id: 'launch_failure',
    tokens: LAUNCH_TOKENS,
    error: (message) =>
      new AdapterError(
        'unsupported',
        `无法启动 Chromium：${truncate(message)}。请检查 CHROMIUM_EXECUTABLE 与容器内浏览器依赖。`,
      ),
  },
  {
    id: 'network',
    tokens: NETWORK_TOKENS,
    error: (message, surface, label) =>
      surface === 'driver'
        ? new AdapterError('network', `访问 Telegram Web 的网络请求失败：${truncate(message)}`)
        : new AdapterError('network', `${label}：网络异常（${truncate(message, 160)}）`),
  },
];

function textFailure(message: string, context: RuntimeFailureContext): AdapterError {
  const surface: 'driver' | 'page' = context.surface === 'driver' ? 'driver' : 'page';
  const label = context.surface === 'driver' ? '' : context.context;
  const phase = context.phase;
  const upper = message.toUpperCase();

  const flood = FLOOD_WAIT_PATTERN.exec(message);
  if (flood) {
    const seconds = Number.parseInt(flood[1]!, 10);
    return surface === 'driver'
      ? new AdapterError('flood_wait', `Telegram 限流，需等待 ${seconds} 秒`, seconds)
      : new AdapterError('flood_wait', `${label}：Telegram 要求等待 ${seconds} 秒`, seconds);
  }

  for (const rule of TEXT_RULES) {
    const matched =
      matchesTokens(upper, rule.tokens, surface) ||
      (rule.patterns ?? []).some((pattern) => pattern.test(message));
    if (matched) return rule.error(message, surface, label, phase);
  }

  if (surface === 'driver') {
    if (TIMEOUT_PATTERN.test(message)) {
      if (phase === 'navigation' || phase === 'connect') {
        return new AdapterError('network', `访问 Telegram Web 超时：${truncate(message)}`);
      }
      if (phase === 'download') {
        return new AdapterError('network', `下载阶段等待页面响应超时：${truncate(message)}`);
      }
      if (phase === 'scan') {
        // 扫描期页面繁忙/网络抖动是可重试的：与下载期一致归 network，不按页面改版处理。
        return new AdapterError('network', `扫描频道消息等待页面响应超时：${truncate(message)}`);
      }
      return new AdapterError('web_changed', `等待页面结构超时（${phase}）：${truncate(message)}`);
    }
    return new AdapterError('unknown', `Telegram Web 适配器操作失败（${phase}）：${truncate(message)}`);
  }
  return new AdapterError('unknown', `${label}：${truncate(message, 200)}`);
}

function matchesTokens(upper: string, tokens: readonly FailureToken[], use: FailureUse): boolean {
  for (const { token, uses } of tokens) {
    if (!uses.includes(use)) continue;
    if (upper.includes(token)) return true;
  }
  return false;
}

const FLOOD_WAIT_PATTERN = /FLOOD_WAIT_(\d+)/i;

/* ------------------------------------------------------------- launch 分类 */

/**
 * launch 阶段（`launchPersistentContext`）失败：Chromium 进程根本没起来。
 *
 * 2026-12-05 线上故障：`CHROMIUM_EXECUTABLE` 指向的 full Chrome for Testing 149
 * 在本机启动即 SIGTRAP（exit 133、stderr 全空）。Playwright 只抛出
 * `Target page, context or browser has been closed`，被运行期分支归成 `network`，
 * 用户被文案引去查代理。因此 launch 阶段单独成阶段，并附带一次可执行文件自检结论。
 *
 * 路径先清洗再截断：否则 160 字窗口会切在 `/home/ji…` 中间，basename 证据
 * （到底是哪个 `chrome`）反而被截没了。
 *
 * `probe === null`（自检本身异常）仍归 `browser_launch_failed`：原始错误已经证明
 * 进程没起来，只是没有额外的自检证据可写。
 */
function launchFailure(error: unknown, probe: BrowserProbeResult | null): AdapterError {
  const raw = scrubAbsolutePaths(messageOf(error));
  if (probe === null || probe.ok) {
    return new AdapterError(
      'browser_launch_failed',
      'Chromium 启动失败，但自检可通过（更可能是浏览器 profile 被占用或启动参数问题）：' +
        describeRawError(raw, 160),
    );
  }
  return new AdapterError(
    'browser_launch_failed',
    'Chromium 启动自检失败，可执行文件在本机无法运行：' +
      `${oneLine(scrubAbsolutePaths(probe.reason ?? '自检未给出原因'))}` +
      `（原始错误：${describeRawError(raw, 120)}）`,
  );
}

/* ------------------------------------------------------------------ 文本 */

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 把失败文案里的绝对路径压成 basename：响应/事件里只允许出现 `chrome` 这样的文件名。 */
function scrubAbsolutePaths(text: string): string {
  const urls: string[] = [];
  let sanitized = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/gi, (match) => {
    urls.push(match);
    return `\u0000url${urls.length - 1}\u0000`;
  });
  sanitized = sanitized.replace(
    /[A-Za-z]:[\\/][^\s'"`,;:<>[\](){}|]+/g,
    (match) => path.win32.basename(match) || match,
  );
  sanitized = sanitized.replace(/(?:\/[^\s'"`,;:<>[\](){}|]+)+/g, (match) => {
    const base = path.posix.basename(match);
    return base || match;
  });
  return sanitized.replace(
    /\u0000url(\d+)\u0000/g,
    (_match, index: string) => urls[Number(index)] ?? '',
  );
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** `<process did exit: …>` 是「二进制崩了」的关键证据，不会被截断吃掉。 */
function describeRawError(text: string, limit: number): string {
  const compact = oneLine(text);
  const evidence = /<process did exit:[^>]*>/.exec(compact);
  if (!evidence) return truncate(compact, limit);
  const body = truncate(compact.replace(evidence[0], '').trim(), limit);
  return `${body} ${evidence[0]}`;
}

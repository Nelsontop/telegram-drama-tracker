import { createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { AppConfig } from '../config.ts';
import { recordEvent } from '../events.ts';
import { nowIso, sleep } from '../lib/util.ts';
import {
  AdapterError,
  STALE_HISTORY_RETRY_AFTER_SECONDS,
  type AdapterErrorCode,
  type AdapterMode,
  type AttachmentInfo,
  type BotMessage,
  type BotReadRequest,
  type BotSendRequest,
  type BotSendResult,
  type BotTokenRequest,
  type ChannelInfo,
  type DownloadRequest,
  type DownloadResult,
  type QrInfo,
  type ScanPage,
  type ScanRequest,
  type SearchRequest,
  type TelegramConnectionState,
  type TelegramStatus,
  type WebAdapter,
  type WebMessage,
} from './types.ts';
import {
  ADAPTER_ID,
  ADAPTER_VERSION,
  TELEGRAM_WEB_URL,
  acquireProfileLock,
  defaultLaunchArgs,
  findChromiumExecutable,
  probeBrowser,
  releaseProfileLock,
  resolveProxySettings,
  type BrowserProbeResult,
  type ProfileLock,
  type ProxySettings,
} from './playwright/browser.ts';
import { resolveEffectiveProxy } from '../services/network.ts';
import {
  awaitPeerNewMessageInPage,
  awaitPeerOwnMessageInPage,
  extractQrDataUrl,
  forceLoadMessageByLinkInPage,
  listChannelsInPage,
  messageHashForChannel,
  preparePeerChatInPage,
  readAuthErrorInPage,
  readBuildAssets,
  readDownloadBatchInPage,
  readPeerHeadInPage,
  readPeerMessagesInPage,
  readWebCapabilities,
  resolveChannelInPage,
  resolvePeerInPage,
  scanMessagesInPage,
  searchMessagesInPage,
  snapshotAuthState,
  startDownloadInPage,
  stopDownloadInPage,
  submitPasswordInPage,
  type AuthErrorProbe,
  type AuthStateSnapshot,
  type BuildAssets,
  type DownloadBatchResult,
  type ListChannelsResult,
  type PageFailure,
  type PasswordSubmitResult,
  type PeerMessageRow,
  type PeerReplyPageResult,
  type QrExtracted,
  type ResolveChannelArg,
  type ResolveChannelResult,
  type ResolvePeerResult,
  type ScanResult,
  type StartDownloadResult,
} from './playwright/web-state.ts';
import {
  HEAD_GUARD_EVENT_INTERVAL_MS,
  HEAD_RELOAD_COOLDOWN_MS,
  decideHeadAction,
  throttleHeadGuardEvent,
  type HeadGuardEventAction,
} from './playwright/head-guard.ts';

/**
 * Playwright driver for the official Telegram Web K inside a dedicated Linux
 * headless Chromium profile.
 *
 * Design rules:
 *  - The adapter never fakes success: if the page structure or an internal
 *    manager object is missing, it throws AdapterError('web_changed').
 *  - The adapter never falls back to another engine (mock/TDLib). Without a
 *    Chromium executable it fails closed with AdapterError('unsupported').
 *  - A single process may write a profile at a time; the lock file makes a
 *    second writer a typed, explained failure instead of a corrupt profile.
 *  - `disconnect()`/`shutdown()` close the browser context normally. They do
 *    not click "log out", so the persistent profile keeps its authorization.
 */

interface MessageMeta {
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
  /*
   * 实测媒体元数据，只做缓存透传（下载流程不读它们，语义不变）。留着是为了让
   * 这条缓存与 `AttachmentInfo` 的字段集合一致：将来下载后落库或者对账时不需要
   * 再回页面取一次尺寸。
   */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

/** A peer resolved through the bot path (factory user/bot, positive peerId). */
interface ResolvedBotPeer {
  peerId: string;
  kind: string;
  title: string;
  username: string | null;
}

/**
 * 单页会话互斥（design §1.3）：机器人查询与频道扫描/下载共用唯一一个页面。
 *
 * issue-12-05 收紧了这个互斥的范围：**只有 bot 动作之间**（以及扫描/新下载
 * 对 bot 动作）互斥。下载在飞不再拦住 bot 查询——群里「想看 X」在频道 0 命中后
 * 必须还能去机器人兜底，否则一个无关的 2.4GB 下载会把兜底挡成「稍后再试」。
 *
 * 为什么下载流不会被打断：bot 路径只做「解析 peer → 切会话 → 聚焦 → 读/发」，
 * 全程不碰 `window.__dramaAdapterStream`，也不 reload/goto 页面（下载流是
 * Service-Worker `d/<downloadId>` 上的 `fetch` reader，与当前打开哪个会话无关）。
 *
 * 「暂时不行」是**码**（`bot_chat_busy`）+ `retry: after(15s)`，不是文案：服务层
 * 读 `error.code`，message 只进 events/日志（S5/E2：以前靠 message 里是否出现
 * 「占用」两字来判断）。
 */
export const BOT_CHAT_BUSY_MESSAGE = '浏览器会话正被机器人查询占用，请稍后重试';

/**
 * 下载遇到 bot 会话动作时的有界等待（CAVEAT-C）：
 * bot 查询进行中（一次约 10–15s）新建的下载不再立刻抛错（那会让任务落 retry 并
 * 消耗 `hard_failures`，线上 max_attempts=3），而是最多等一次机器人查询结束再
 * 继续；超过上限才保持原来的失败语义——码 `bot_chat_busy`，`retry` 说等 15s。
 */
export const BOT_CHAT_IDLE_WAIT_MS = 15_000;
export const BOT_CHAT_IDLE_POLL_MS = 100;

/** bot 三件套（发送 / 读消息 / `/start`）——只用于事件与准入判定的标签。 */
export type BotChatAction = 'sendPeerText' | 'readPeerMessages' | 'openBotToken';

export type BotChatGate =
  | { ok: true; /** 下载在飞时仍然放行，只记录事件。 */ downloadInFlight: boolean }
  | { ok: false; message: string };

/**
 * bot 会话动作的准入判定（纯函数，便于无浏览器单测）。
 *
 * 拒绝理由只剩一种：**另一个 bot 动作**正持有页面。下载在飞只回一个标记，
 * 由调用方记事件，不再抛错（那会被服务层翻成 503 `adapter_busy`）。
 */
export function botChatGate(state: {
  activeBotChat: boolean;
  activeDownload: boolean;
}): BotChatGate {
  if (state.activeBotChat) return { ok: false, message: BOT_CHAT_BUSY_MESSAGE };
  return { ok: true, downloadInFlight: state.activeDownload };
}

/**
 * 资源 token 的形状规则（4–128 位字母/数字/下划线/连字符）。
 *
 * 与 `services/bot-query.isBotResourceToken` 是**同一套规则的两份实现**：适配器不
 * 反向依赖 services（那会把服务层拖进适配器），所以规则各留一份，**等价性由测试
 * 对拍**——`test/10-playwright-adapter.test.ts` 的『token 规则两份实现等价』把边界
 * （3/4/128/129 位、空白、斜杠、非字符串）逐条喂给两边。改任一份都必须让那条用例
 * 继续绿，否则两边就开始说不同的语言。
 */
export function isBotTokenShape(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^[A-Za-z0-9_-]{4,128}$/.test(value.trim());
}

/* ------------------------------------------- task-14 download reliability */

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
const MIN_STREAM_IDLE_TIMEOUT_MS = 15_000;
const MAX_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * A large Telegram Web download may legitimately stop producing bytes for tens
 * of seconds. The old 15s idle threshold aborted healthy 2.8GB downloads; the
 * default is now 60s (env `DOWNLOAD_STREAM_IDLE_TIMEOUT_MS`, clamped 15s–300s).
 * Other adapter timeouts (scan/start) are intentionally unchanged.
 */
export function downloadStreamIdleTimeoutMs(): number {
  const raw = process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  return Math.min(MAX_STREAM_IDLE_TIMEOUT_MS, Math.max(MIN_STREAM_IDLE_TIMEOUT_MS, Math.trunc(value)));
}

export interface CachedAttachmentMeta {
  fileName?: string | null;
  sizeBytes?: number | null;
}

/**
 * task-14: the page may return a *new* attachmentKey for the same bytes (Telegram
 * refreshes document ids when the message is re-served). Treat the resource as
 * the same attachment when the cached file name or declared size matches; only an
 * unmatchable reference is reported as `attachment_unavailable`.
 */
export function looksLikeSameAttachment(
  expected: CachedAttachmentMeta | null | undefined,
  actual: { fileName?: string | null; totalBytes?: number | null },
): boolean {
  if (!expected) return false;
  const expectedName = typeof expected.fileName === 'string' ? expected.fileName.trim() : '';
  const actualName = typeof actual.fileName === 'string' ? actual.fileName.trim() : '';
  const sameName = expectedName !== '' && actualName !== '' && expectedName === actualName;
  const expectedSize = typeof expected.sizeBytes === 'number' ? expected.sizeBytes : null;
  const actualSize = typeof actual.totalBytes === 'number' ? actual.totalBytes : null;
  const sameSize =
    expectedSize !== null && expectedSize > 0 && actualSize !== null && actualSize === expectedSize;
  return sameName || sameSize;
}

/** Never write raw attachment ids to events/logs. */
function maskAttachmentKey(key: string): string {
  const value = String(key ?? '');
  if (value.length <= 6) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

interface CachedChannel {
  peerId: string;
  info: ChannelInfo;
}

/** 成功页的结果形状（`readScanPage` 已把失败映射成 AdapterError）。 */
type ScanPageResult = Extract<ScanResult, { ok: true }>;

function truncate(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 事件与错误文案里的 mid 展示（未知时不要输出 null）。 */
function formatHead(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '未知' : String(value);
}

/** 页面 history mid 的命名空间：实测为 `2^32 + mid`，个别条目带浮点尾数。 */
const PAGE_MID_NAMESPACE = 2 ** 32;

/**
 * 把页面 mid 归一成 Telegram 原始 mid 再与服务端 `top_message` 比较。
 *
 * 页面 `getHistory` 返回的 mid 在高 32 位带命名空间（实测 `4294987487.0001` = 20191），
 * 直接比较会让「永远同步」掩盖头部冻结。低位即消息 id；本身已是原始 mid 的构建
 * 经过同一取模不变。
 */
function normalizePageMid(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const low = Math.trunc(Math.abs(value) % PAGE_MID_NAMESPACE);
  return low > 0 ? low : null;
}

function qrTtlMs(): number {
  const raw = Number(process.env.TELEGRAM_QR_TTL_MS);
  if (Number.isFinite(raw) && raw >= 5000) return Math.trunc(raw);
  return 30_000;
}

function clampLimit(value: number | undefined): number {
  const parsed = Math.trunc(value ?? 20);
  if (!Number.isFinite(parsed)) return 20;
  return Math.min(Math.max(parsed, 1), 100);
}

function normalizeChannelQuery(raw: string): ResolveChannelArg {
  const trimmed = raw.trim();
  if (!trimmed) return { username: null, numericId: null };
  let value = trimmed
    .replace(/^https?:\/\/(?:www\.)?t\.me\//i, '')
    .replace(/^t\.me\//i, '')
    .replace(/^s\//i, '');
  value = (value.split(/[/?#]/)[0] ?? value).trim();
  if (value.startsWith('@')) value = value.slice(1);
  if (/^id:\s*-?\d+$/.test(value)) {
    return { username: null, numericId: Number.parseInt(value.replace(/^id:\s*/, ''), 10) };
  }
  if (/^-?\d+$/.test(value)) {
    return { username: null, numericId: Number.parseInt(value, 10) };
  }
  return { username: value || null, numericId: null };
}

function kindLabel(kind: string): string {
  if (kind === 'user') return '用户';
  if (kind === 'chat') return '群组';
  if (kind === 'channel') return '频道';
  return `未知类型（${kind}）`;
}

/**
 * 聚焦机器人输入框并**复验** `document.activeElement`（可选重试）。
 *
 * 会话刚打开时 tiptap 会重挂编辑器，页面内 `el.focus()` 的结果随后失效
 * （verify 探针 `20261205T052500Z`：`sameNode:false`、`activeElement=BODY`）。
 * 所以聚焦必须在会话稳定后单独做，并且**每次都用协议级 `locator.focus()`**，
 * 再用真实 `activeElement` 判定，而不是相信页面函数里的一次性断言。
 *
 * 失败时抛 `web_changed`（页面/焦点问题），绝不回落到 `unauthorized`。
 */
export interface FocusPeerInputOptions {
  context: string;
  selector?: string;
  attempts?: number;
  retryDelayMs?: number;
}

export interface FocusPeerInputResult {
  attempts: number;
  activeElement: string;
}

export async function focusPeerInput(
  page: Page,
  options: FocusPeerInputOptions,
): Promise<FocusPeerInputResult> {
  const selector = options.selector ?? '.input-message-input';
  const attempts = Math.max(1, Math.trunc(options.attempts ?? 3));
  const retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 150));
  let activeElement = 'unknown';

  // 页面可能同时留着隐藏的输入框（切会话后的旧编辑器）：优先可见的那个。
  const candidates = [`${selector}:visible`, selector];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    for (const candidate of candidates) {
      try {
        const locator = page.locator(candidate).first();
        if ((await locator.count()) === 0) continue;
        // 协议级 focus（实测比页面内 el.focus() 稳）：不依赖 evaluate 的返回值。
        await locator.focus({ timeout: 2_000 });
        break;
      } catch {
        /* 这个候选不可聚焦：换下一个，最后按 activeElement 复验 */
      }
    }
    const state = await page.evaluate((sel) => {
      const input = document.querySelector(sel) as HTMLElement | null;
      const active = document.activeElement as HTMLElement | null;
      const describe = (element: HTMLElement | null): string => {
        if (!element) return 'none';
        const tag = element.tagName.toLowerCase();
        const cls =
          typeof element.className === 'string' && element.className.trim() !== ''
            ? `.${element.className.trim().split(/\s+/).join('.')}`
            : '';
        return `${tag}${cls}`;
      };
      return {
        // contenteditable 里真实光标可能落在子节点（tiptap 的 <p>）上。
        focused: Boolean(input && active && (input === active || input.contains(active))),
        activeElement: describe(active),
      };
    }, selector);
    activeElement = state.activeElement;
    if (state.focused) return { attempts: attempt, activeElement };
    await sleep(retryDelayMs);
  }

  throw new AdapterError(
    'web_changed',
    `${options.context}失败：会话已打开但消息输入框聚焦失败（ActiveElement=${activeElement}）；` +
      `已重试 ${attempts} 次。这是页面结构/焦点问题，不是授权失效。`,
  );
}

/** Page-side peer message → public adapter contract (they are structurally equal). */
function toBotMessage(row: PeerMessageRow): BotMessage {
  return {
    mid: row.mid,
    date: row.date,
    out: row.out,
    text: row.text,
    entities: row.entities,
    buttons: row.buttons,
    media: row.media,
  };
}

/**
 * 给页面 evaluate 套一层硬超时。
 *
 * 超时码默认 `web_changed`：页面结构/能力探测超时通常意味着构建变更，需要人工核对。
 * 下载链路显式传 `network`：大文件下载在合并/校验等重 IO 期间会短暂不产字节，
 * 按可重试的网络错误处理，避免把资源钉死在 `needs_review`。
 */
export async function withAdapterTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  code: AdapterErrorCode = 'web_changed',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AdapterError(code, message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 把页面/浏览器抛出的原生错误归一成 AdapterError。
 *
 * 超时按阶段区分：`navigation`/`connect`/`download`/`scan` 是网络/IO/页面繁忙抖动，
 * 归 `network` 走重试预算；其它阶段（`page`/`search`/`status`）超时更可能是
 * 页面结构或能力不匹配，仍归 `web_changed`。
 *
 * 扫描期归网络：2026-11-13 08:08–08:12Z source 3 连续三次「读取频道消息超时」，
 * 一分钟内重试即成功；按 `web_changed` 记录会被读成「页面改版」，与事实不符。
 */
export function classifyAdapterFailure(error: unknown, phase: string): AdapterError {
  if (error instanceof AdapterError) return error;
  const message = errorMessage(error);

  const flood = /FLOOD_WAIT_(\d+)/i.exec(message);
  if (flood) {
    const seconds = Number.parseInt(flood[1]!, 10);
    return new AdapterError('flood_wait', `Telegram 限流，需等待 ${seconds} 秒`, seconds);
  }
  if (
    /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_RESTART/i.test(
      message,
    )
  ) {
    return new AdapterError('unauthorized', 'Telegram 登录状态已失效，请重新扫码授权');
  }
  if (
    /Target page, context or browser has been closed|Target closed|Browser has been closed|browser has disconnected|Protocol error/i.test(
      message,
    )
  ) {
    return new AdapterError(
      'network',
      '浏览器会话已关闭或页面已崩溃，请重新连接 Telegram Web',
    );
  }
  if (
    /ProcessSingleton|SingletonLock|cannot open user data directory|profile.*(?:already|in) use/i.test(
      message,
    )
  ) {
    return new AdapterError(
      'unsupported',
      `Chromium profile 目录正被其它进程占用或残留单实例锁：${truncate(message)}。` +
        '请确认没有其它 Chromium 使用同一 profile 后清理残留锁再重试。',
    );
  }
  if (
    /ENOENT|ENOEXEC|Executable doesn't exist|Failed to launch|browserType\.launch|spawn .* ENOENT/i.test(
      message,
    )
  ) {
    return new AdapterError(
      'unsupported',
      `无法启动 Chromium：${truncate(message)}。请检查 CHROMIUM_EXECUTABLE 与容器内浏览器依赖。`,
    );
  }
  if (
    /net::ERR_|NS_ERROR_|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(
      message,
    )
  ) {
    return new AdapterError('network', `访问 Telegram Web 的网络请求失败：${truncate(message)}`);
  }
  if (/Timeout .* exceeded|timed out|Timeout of \d+ms|超时/i.test(message)) {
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

/**
 * 把失败文案里的绝对路径压成 basename。
 *
 * 错误原文（Playwright 的 call log）与 `probeBrowser` 的 reason 都可能带
 * `CHROMIUM_EXECUTABLE` 的完整路径；响应/事件里只允许出现 `chrome` 这样的文件名
 * （VS02：不泄露绝对路径）。URL 里的 `//host/path` 不是文件路径，先摘出来保护。
 */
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

/** 错误原文里的换行/多空格压成一行：这段文案会进 `lastError` 与 UI。 */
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

/**
 * launch 阶段（`launchPersistentContext`）失败专用分类：Chromium 进程根本没起来。
 *
 * 2026-12-05 线上故障：`CHROMIUM_EXECUTABLE` 指向的 full Chrome for Testing 149
 * 在本机启动即 SIGTRAP（exit 133、stderr 全空）。Playwright 只抛出
 * `Target page, context or browser has been closed`，被运行期分支归成 `network`，
 * 用户被文案引去查代理。因此 launch 阶段单独成码，并附带一次可执行文件自检结论。
 *
 * 路径先清洗再截断：否则 160 字窗口会切在 `/home/ji…` 中间，basename 证据
 * （到底是哪个 `chrome`）反而被截没了。
 *
 * `probe === null`（自检本身异常）仍归 `browser_launch_failed`：原始错误已经证明
 * 进程没起来，只是没有额外的自检证据可写。
 */
export function classifyLaunchFailure(
  error: unknown,
  probe: BrowserProbeResult | null,
): AdapterError {
  const raw = scrubAbsolutePaths(errorMessage(error));
  if (probe === null || probe.ok) {
    return new AdapterError(
      'browser_launch_failed',
      'Chromium 启动失败，但自检可通过（更可能是浏览器 profile 被占用或启动参数问题）：' +
        describeRawError(raw, 160),
    );
  }
  return new AdapterError(
    'browser_launch_failed',
    `Chromium 启动自检失败，可执行文件在本机无法运行：` +
      `${oneLine(scrubAbsolutePaths(probe.reason ?? '自检未给出原因'))}` +
      `（原始错误：${describeRawError(raw, 120)}）`,
  );
}

export class PlaywrightTelegramAdapter implements WebAdapter {
  readonly mode: AdapterMode = 'playwright';

  private readonly config: AppConfig;
  private readonly profileDir: string;

  private state: TelegramConnectionState = 'disconnected';
  private lastError: string | null = null;
  private lastStateAt: string = new Date(0).toISOString();
  private accountLabel: string | null = null;
  private accountId: string | null = null;
  private buildFingerprint: string | null = null;

  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private lock: ProfileLock | null = null;
  private connectPromise: Promise<TelegramStatus> | null = null;
  private teardownPromise: Promise<void> | null = null;
  private suppressCloseHandling = false;

  private qrLastDataUrl: string | null = null;
  private qrObservedAt = 0;

  private readonly messageMeta = new Map<string, MessageMeta>();
  private readonly channelCache = new Map<string, CachedChannel>();
  /** 每频道最近一次「头部落后重载页面」的时间戳（ms），共用 5 分钟冷却。 */
  private readonly headReloadAt = new Map<string, number>();
  /** 每「频道 + 动作」最近一次头部守卫事件的记录时间（ms），用于事件节流。 */
  private readonly headGuardEventAt = new Map<string, number>();
  /** 每「频道 + 动作」在节流窗口内被压掉的事件次数，下一次记录时带出。 */
  private readonly headGuardSuppressed = new Map<string, number>();
  private activeDownload = false;
  /** 机器人会话动作（发送/读取//start）进行中：扫描与下载必须让路。 */
  private activeBotChat = false;
  /**
   * 已解析的机器人/用户 peer（正数 peerId）。下载链路只知道 `channelKey`
   * （`sources.channel_key`），靠这张表把 bot 来源认成 user peer；`peerKind`
   * 显式给出时优先用请求字段。
   */
  private readonly botPeers = new Map<string, ResolvedBotPeer>();

  constructor(config: AppConfig) {
    this.config = config;
    // Docker/NAS deployments mount a dedicated profile volume; fall back to
    // <dataDir>/browser-profile for local development (plan §10).
    this.profileDir =
      process.env.APP_BROWSER_PROFILE_DIR?.trim() || path.join(config.dataDir, 'browser-profile');
  }

  // ---------------------------------------------------------------- lifecycle

  async connect(): Promise<TelegramStatus> {
    if (this.connectPromise) return this.connectPromise;
    const task = this.doConnect();
    this.connectPromise = task;
    try {
      return await task;
    } finally {
      this.connectPromise = null;
    }
  }

  /**
   * launch 阶段单独成段：Chromium 进程根本没起来（二进制/参数/profile 锁）与
   * 运行期的页面或网络崩溃是两件事，不能共用一个错误码。
   *
   * 只有这里失败才跑一次可执行文件自检——成功路径不得多启动一次浏览器。
   */
  private async launchContext(
    executable: string,
    proxy: ProxySettings | null,
  ): Promise<BrowserContext> {
    try {
      return await chromium.launchPersistentContext(this.profileDir, {
        headless: true,
        executablePath: executable,
        // 代理下域名由代理解析，埋点黑洞规则既无效又会作为最后一个同名开关覆盖
        // Playwright 自注入的 DNS 守卫（MAP * ~NOTFOUND, EXCLUDE 127.0.0.1），故让出。
        args: proxy
          ? defaultLaunchArgs({ ...process.env, CHROMIUM_ALLOW_TRACKERS: '1' })
          : defaultLaunchArgs(),
        acceptDownloads: true,
        locale: 'zh-CN',
        serviceWorkers: 'allow',
        timeout: 60_000,
        viewport: { width: 1280, height: 900 },
        ...(proxy ? { proxy } : {}),
      });
    } catch (error) {
      // 自检自身出错时 probe 记 null：自检错误不得覆盖真正导致失败的原因。
      const probe = await probeBrowser(executable).catch(() => null);
      throw classifyLaunchFailure(error, probe);
    }
  }

  private async doConnect(): Promise<TelegramStatus> {
    if (this.page && this.context && !this.page.isClosed()) {
      try {
        const snapshot = await this.refreshAuthSnapshot();
        if (snapshot) this.applySnapshot(snapshot);
        return this.toStatus();
      } catch (error) {
        throw this.classify(error, 'connect');
      }
    }

    const executable = findChromiumExecutable();
    if (!executable) {
      const failure = new AdapterError(
        'unsupported',
        '未找到 Chromium 可执行文件：请设置 CHROMIUM_EXECUTABLE 指向容器内的 Chromium，或在构建镜像时安装 Playwright Chromium。' +
          '浏览器适配器不会自动回退到 mock 或其它引擎，因此本次连接失败关闭。',
      );
      this.fail(failure);
      throw failure;
    }

    this.setState('starting', null);
    // Application settings (IP + port) win; TELEGRAM_PROXY_SERVER is the
    // deployment fallback. resolveEffectiveProxy() is safe without a database.
    const proxy = resolveEffectiveProxy();
    try {
      this.lock = await acquireProfileLock(this.profileDir);
      this.suppressCloseHandling = false;

      const context = await this.launchContext(executable, proxy);
      this.context = context;
      this.wireContextEvents(context);

      const page = await this.pickPage(context);
      this.page = page;
      this.attachPageEvents(page);

      try {
        await page.goto(TELEGRAM_WEB_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      } catch (error) {
        throw this.classify(error, 'navigation');
      }

      const snapshot = await this.waitForLoginSurface(60_000);
      this.buildFingerprint = await this.readBuildFingerprint(page);
      this.applySnapshot(snapshot);
      if (this.state === 'qr_pending') {
        // Telegram can take a while to obtain/rotate the login token: wait
        // patiently, and reload once before giving up. The UI must never sit on
        // an unusable "scan me" screen without an actionable reason.
        let qr = await this.waitForQr(45_000);
        if (!qr) {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
          await sleep(1500);
          qr = await this.waitForQr(20_000);
        }
        if (!qr) {
          throw new AdapterError(
            'web_changed',
            '页面已打开但未能提取登录二维码：官方 Web 构建可能已变更，或页面资源未完整加载。' +
              '请确认服务器可访问 web.telegram.org；若需要代理，设置 TELEGRAM_PROXY_SERVER' +
              '（例如 socks5://127.0.0.1:3067）后重启服务再试。',
          );
        }
        if (qr.dataUrl !== this.qrLastDataUrl) {
          this.qrLastDataUrl = qr.dataUrl;
          this.qrObservedAt = Date.now();
        }
      }
      return this.toStatus();
    } catch (error) {
      const adapterError = this.classify(error, 'connect');
      await this.teardownBrowser();
      const lock = this.lock;
      this.lock = null;
      if (lock) await releaseProfileLock(lock);
      this.fail(adapterError);
      throw adapterError;
    }
  }

  async disconnect(): Promise<TelegramStatus> {
    await this.teardownBrowser();
    const lock = this.lock;
    this.lock = null;
    if (lock) await releaseProfileLock(lock);
    this.accountId = null;
    this.accountLabel = null;
    this.qrLastDataUrl = null;
    this.qrObservedAt = 0;
    this.messageMeta.clear();
    this.channelCache.clear();
    this.headReloadAt.clear();
    this.headGuardEventAt.clear();
    this.headGuardSuppressed.clear();
    this.setState('disconnected', null);
    return this.toStatus();
  }

  async shutdown(): Promise<void> {
    try {
      await this.teardownBrowser();
    } catch {
      /* shutdown must not throw */
    }
    const lock = this.lock;
    this.lock = null;
    if (lock) {
      try {
        await releaseProfileLock(lock);
      } catch {
        /* ignore */
      }
    }
    this.accountId = null;
    this.accountLabel = null;
    this.messageMeta.clear();
    this.channelCache.clear();
    this.headReloadAt.clear();
    this.headGuardEventAt.clear();
    this.headGuardSuppressed.clear();
    this.setState('disconnected', null);
  }

  async status(): Promise<TelegramStatus> {
    if (this.page && !this.page.isClosed()) {
      try {
        const snapshot = await this.refreshAuthSnapshot();
        if (snapshot) {
          this.applySnapshot(snapshot);
          if (!this.buildFingerprint) {
            this.buildFingerprint = await this.readBuildFingerprint(this.page);
          }
        }
      } catch (error) {
        const adapterError = this.classify(error, 'status');
        this.lastError = adapterError.message;
        this.lastStateAt = nowIso();
        if (!this.page || this.page.isClosed()) {
          this.page = null;
          this.context = null;
        }
      }
    }
    return this.toStatus();
  }

  // ------------------------------------------------------------------ auth UI

  async getQr(): Promise<QrInfo | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    if (this.state === 'ready' || this.state === 'disconnected' || this.state === 'error') return null;

    let snapshot: AuthStateSnapshot | null = null;
    try {
      snapshot = await this.refreshAuthSnapshot();
    } catch (error) {
      throw this.classify(error, 'page');
    }
    if (!snapshot) return null;
    this.applySnapshot(snapshot);
    if (
      snapshot.kind === 'ready' ||
      snapshot.kind === 'password' ||
      snapshot.kind === 'loading' ||
      snapshot.kind === 'unknown'
    ) {
      return null;
    }

    const qr = await this.waitForQr(15_000);
    if (!qr) {
      // Telegram occasionally keeps the QR area on a spinner for a while; return
      // null (404 to the UI) so clients keep polling instead of surfacing a hard
      // "build changed" error for what is usually a slow network handshake.
      return null;
    }
    if (qr.dataUrl !== this.qrLastDataUrl) {
      this.qrLastDataUrl = qr.dataUrl;
      this.qrObservedAt = Date.now();
    }
    if (!this.qrObservedAt) this.qrObservedAt = Date.now();
    return {
      dataUrl: qr.dataUrl,
      expiresAt: new Date(this.qrObservedAt + qrTtlMs()).toISOString(),
    };
  }

  async submitPassword(password: string): Promise<TelegramStatus> {
    const page = this.requirePage();
    if (this.state !== 'password_pending') {
      try {
        const snapshot = await this.refreshAuthSnapshot();
        if (snapshot) this.applySnapshot(snapshot);
      } catch (error) {
        throw this.classify(error, 'page');
      }
      if (this.currentState() === 'ready') {
        throw new AdapterError('not_connected', '当前已登录，不需要提交两步验证密码');
      }
      if (this.currentState() !== 'password_pending') {
        throw new AdapterError('not_connected', '当前不在两步验证状态，无法提交密码');
      }
    }
    if (!password || password.length === 0) {
      throw new AdapterError('unauthorized', '两步验证密码不能为空');
    }

    let submitted: PasswordSubmitResult;
    try {
      submitted = await page.evaluate(submitPasswordInPage, password);
    } catch (error) {
      throw this.classify(error, 'page');
    }
    if (!submitted.ok) throw this.mapPageFailure(submitted, { context: '提交两步验证密码' });
    const method = submitted.method;

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await sleep(500);
      const currentPage = this.page;
      if (!currentPage || currentPage.isClosed()) {
        throw new AdapterError('network', '提交两步验证密码后浏览器页面被关闭，请重新连接');
      }
      let snapshot: AuthStateSnapshot;
      try {
        snapshot = await currentPage.evaluate(snapshotAuthState);
      } catch (error) {
        throw this.classify(error, 'page');
      }
      if (snapshot.kind === 'ready') {
        this.applySnapshot(snapshot);
        this.buildFingerprint = await this.readBuildFingerprint(currentPage);
        return this.toStatus();
      }
      let errorProbe: AuthErrorProbe = { text: null };
      try {
        errorProbe = await currentPage.evaluate(readAuthErrorInPage);
      } catch {
        /* keep polling; transient evaluate failure is not fatal */
      }
      if (errorProbe.text) {
        this.setState('password_pending', '两步验证密码错误');
        throw new AdapterError('unauthorized', '两步验证密码错误');
      }
      if (snapshot.kind === 'qr') {
        this.applySnapshot(snapshot);
        throw new AdapterError('unauthorized', '两步验证未通过，页面已返回扫码登录');
      }
    }
    this.setState('password_pending', '提交两步验证密码后等待超时');
    throw new AdapterError(
      'web_changed',
      `提交两步验证密码（${method}）后页面未进入已登录状态（等待 60 秒）：可能 Web 构建变更或网络异常。`,
    );
  }

  // ------------------------------------------------------------------ sources

  async listChannels(): Promise<ChannelInfo[]> {
    const page = this.requireReadyPage();
    let result: ListChannelsResult;
    try {
      result = await page.evaluate(listChannelsInPage);
    } catch (error) {
      throw this.classify(error, 'page');
    }
    if (!result.ok) throw this.mapPageFailure(result, { context: '列出频道' });
    return result.channels.map((channel) => ({
      channelKey: channel.channelKey,
      title: channel.title,
      username: channel.username,
      accessible: channel.accessible,
      reason: channel.reason,
    }));
  }

  async resolveChannel(query: string): Promise<ChannelInfo | null> {
    const page = this.requireReadyPage();
    const target = normalizeChannelQuery(query);
    if (target.username === null && target.numericId === null) {
      // 调用方给的频道标识不可用（空/形状不认识）：换一个输入才有意义，所以是
      // `invalid_request`（retry: never）而不是 `unsupported`——后者是「本环境/本页面
      // 不支持这件事」。
      throw new AdapterError('invalid_request', '频道标识为空或格式无法识别');
    }

    const lookupKey =
      target.username !== null
        ? `username:${target.username.toLowerCase()}`
        : `id:${target.numericId}`;
    const cached = this.channelCache.get(lookupKey);
    if (cached) return cached.info;

    let result: ResolveChannelResult;
    try {
      result = await page.evaluate(resolveChannelInPage, target);
    } catch (error) {
      throw this.classify(error, 'page');
    }

    if (!result.ok) {
      if (result.code === 'not_found') return null;
      if (result.code === 'no_capability') {
        throw new AdapterError('web_changed', `频道解析能力缺失：${result.reason}`);
      }
      if (result.code === 'resolve_error') {
        const message = result.reason;
        const flood = /FLOOD_WAIT_(\d+)/i.exec(message);
        if (flood) {
          const seconds = Number.parseInt(flood[1]!, 10);
          throw new AdapterError('flood_wait', `Telegram 限流，解析频道需等待 ${seconds} 秒`, seconds);
        }
        if (
          /USERNAME_NOT_OCCUPIED|USERNAME_NOT_FOUND|USERNAME_INVALID|USERNAME_PURCHASE_AVAILABLE/i.test(
            message,
          )
        ) {
          return null;
        }
        if (/CHANNEL_PRIVATE|CHANNEL_INVALID|USER_NOT_PARTICIPANT|CHANNEL_PUBLIC_GROUP_NA/i.test(message)) {
          const fallbackKey =
            target.username !== null ? `@${target.username}` : `id:${target.numericId}`;
          return {
            channelKey: fallbackKey,
            title: target.username ?? fallbackKey,
            username: target.username,
            accessible: false,
            reason: '当前账号无权访问该频道（私有频道、未加入或已失效）',
          };
        }
        throw this.adapterErrorFromMessage('解析频道失败', message);
      }
      throw this.mapPageFailure(result, { context: '解析频道' });
    }

    const channel = result.channel;
    const fallbackKey = target.username !== null ? `@${target.username}` : `id:${target.numericId}`;
    const channelKey =
      channel.username ??
      (channel.peerId && channel.peerId !== '0' ? `id:${channel.peerId}` : fallbackKey);

    if (channel.kind !== 'channel') {
      return {
        channelKey,
        title: channel.title,
        username: channel.username,
        accessible: false,
        reason: `该标识对应${kindLabel(channel.kind)}而不是频道，不能作为追剧来源`,
      };
    }

    const info: ChannelInfo = {
      channelKey,
      title: channel.title,
      username: channel.username,
      accessible: true,
      reason: null,
    };
    this.channelCache.set(lookupKey, { peerId: channel.peerId, info });
    this.channelCache.set(`key:${channelKey}`, { peerId: channel.peerId, info });
    if (channel.username) {
      this.channelCache.set(`username:${channel.username.toLowerCase()}`, {
        peerId: channel.peerId,
        info,
      });
    }
    return info;
  }

  // ------------------------------------------------------------------ bot peer

  /**
   * Resolve a bot/user peer and remember its **positive** peerId.
   *
   * `resolveChannel` deliberately rejects `kind === 'user'` so a normal user can
   * never become a drama source; bots are users too, so the bot path needs its
   * own resolver (design §1.2 / report §4).
   */
  private async resolvePeerRecord(peerKey: string): Promise<ResolvedBotPeer> {
    const page = this.requireReadyPage();
    const trimmed = String(peerKey ?? '').trim();
    const target = normalizeChannelQuery(trimmed);
    if (target.username === null && target.numericId === null) {
      // 与 `resolveChannel()` 同形态：会话/频道标识为空或形状不认识是**输入**问题，
      // 换一个标识才有意义（`invalid_request`），不是「本环境/本页面不支持」。
      throw new AdapterError('invalid_request', '会话标识为空或格式无法识别');
    }
    const lookupKey =
      target.username !== null
        ? `username:${target.username.toLowerCase()}`
        : `id:${target.numericId}`;
    const cached = this.botPeers.get(lookupKey);
    if (cached) return cached;

    let result: ResolvePeerResult;
    try {
      result = await page.evaluate(resolvePeerInPage, target);
    } catch (error) {
      throw this.classify(error, 'page');
    }
    if (!result.ok) {
      if (result.code === 'not_found') {
        throw new AdapterError('message_deleted', `机器人会话不存在或当前账号不可见：${trimmed}`);
      }
      if (result.code === 'no_capability') {
        throw new AdapterError('web_changed', `机器人会话解析能力缺失：${result.reason}`);
      }
      throw await this.mapBotPageFailure(result, '解析机器人会话');
    }
    const peer = result.peer;
    const numeric = Number(peer.peerId);
    if (peer.kind === 'channel' || !Number.isFinite(numeric) || numeric <= 0) {
      throw new AdapterError(
        'unsupported',
        `该标识对应${kindLabel(peer.kind)}而不是机器人，不能用于机器人查询`,
      );
    }
    const record = {
      peerId: peer.peerId,
      kind: peer.kind,
      title: peer.title,
      username: peer.username,
    };
    this.botPeers.set(lookupKey, record);
    return record;
  }

  /**
   * 会话尾部（最高 mid + 它的文本）。`null` = 读不到，永不致命：调用方用
   * `baselineMid` 区分「这次发送的」与「上次留下的」消息。
   */
  private async readPeerTail(
    page: Page,
    peerId: string,
  ): Promise<{ mid: number; text: string; out: boolean } | null> {
    try {
      const result = await this.withTimeout(
        page.evaluate(readPeerMessagesInPage, { peerId, limit: 1, offsetId: 0 }),
        15_000,
        '读取机器人会话最新消息超时',
      );
      if (!result.ok || result.messages.length === 0) return null;
      const newest = result.messages[0]!;
      return { mid: newest.mid, text: newest.text, out: newest.out };
    } catch {
      return null;
    }
  }

  /**
   * 打开机器人会话（**不聚焦、不发消息**），然后等它稳定。
   *
   * 三条打开路径与判据都在页面函数里（setPeer → 会话列表 DOM click → hash）；
   * 聚焦是单独一步（`focusPeerInput`），必须在会话稳定之后做——tiptap 会在会话
   * 打开瞬间重挂编辑器，立刻 focus 会被替换掉（verify 探针 `20261205T052500Z`）。
   *
   * issue-12-05：下载在飞时这里也会被调用，所以它**只允许切会话 + 聚焦**。
   * 绝不做 `page.reload()`/`goto()`，也绝不调 `stopDownloadInPage`——下载流挂在
   * `window.__dramaAdapterStream` 的 Service-Worker `d/<id>` reader 上，任何文档级
   * 导航都会把它作废（hash 切换是同文档路由，不影响该 reader）。
   */
  private async preparePeerChat(
    page: Page,
    peer: ResolvedBotPeer,
    context: string,
  ): Promise<void> {
    const result = await this.withTimeout(
      page.evaluate(preparePeerChatInPage, {
        peerId: peer.peerId,
        expectedTitle: peer.title,
      }),
      25_000,
      `${context}：打开会话超时`,
    );
    if (!result.ok) throw await this.mapBotPageFailure(result, `${context}（打开会话）`);
    try {
      recordEvent({
        category: 'adapter',
        refType: 'peer',
        refId: peer.peerId,
        message: `机器人会话已打开（${result.via}）：${result.title ?? peer.title}`,
        data: {
          via: result.via,
          title: result.title,
          lastOpenedPeerId: result.lastOpenedPeerId,
        },
      });
    } catch {
      /* event audit is best effort */
    }
    // 让 tiptap 把编辑器重挂完再聚焦（实测焦点抖动窗口 < 400ms）。
    await sleep(250);
  }

  /**
   * 把一条文本写进输入框并回车：先在会话稳定后聚焦并复验 `activeElement`，
   * 再清掉残留草稿，最后用可信键盘事件发送。焦点不在输入框时绝不硬发。
   */
  private async typePeerMessage(page: Page, text: string, context: string): Promise<void> {
    const selector = '.input-message-input';
    const focused = await focusPeerInput(page, { context, selector });
    try {
      recordEvent({
        category: 'adapter',
        refType: 'peer',
        message: `机器人会话输入框已聚焦（第 ${focused.attempts} 次尝试，ActiveElement=${focused.activeElement}）`,
        data: { attempts: focused.attempts, activeElement: focused.activeElement },
      });
    } catch {
      /* event audit is best effort */
    }
    // 可能有上一次尝试留下的草稿：先全选再 insertText 覆盖它。
    const draft = await page
      .locator(selector)
      .first()
      .textContent()
      .catch(() => null);
    if (draft !== null && draft.trim() !== '') {
      await page.keyboard.press('Control+A');
    }
    await page.keyboard.insertText(text);
    // tiptap 需要一拍把 insertText 折进编辑器状态，再收 Enter 才会发。
    await sleep(150);
    await page.keyboard.press('Enter');
  }

  /**
   * bot 会话的页面失败 → AdapterError。
   *
   * `not_found`（打不开会话 / 没有输入框）**绝不能**变成 `unauthorized`：那会被
   * HTTP 层翻成 409 `reauth_required`，把「会话打不开」误导成「需要重新登录」。
   * 只有页面真的回到扫码/口令界面（`snapshotAuthState` 判据）才算授权失效。
   */
  private async mapBotPageFailure(failure: PageFailure, context: string): Promise<AdapterError> {
    if (
      failure.code === 'not_found' ||
      failure.code === 'web_changed' ||
      failure.code === 'no_capability'
    ) {
      const authorized = await this.pageLooksAuthorized();
      if (!authorized) {
        return new AdapterError(
          'unauthorized',
          `${context}失败：${failure.reason}（页面已回到登录/扫码状态，需要重新授权）`,
        );
      }
      return new AdapterError(
        'web_changed',
        `${context}失败：${failure.reason}。这是页面结构/会话打开问题，不是授权失效，无需重新扫码。`,
      );
    }
    return this.mapPageFailure(failure, { context });
  }

  /** `true` = 页面不在登录/扫码/口令界面（或无法判定）。 */
  private async pageLooksAuthorized(): Promise<boolean> {
    const page = this.page;
    if (!page || page.isClosed()) return false;
    try {
      const snapshot = await this.refreshAuthSnapshot();
      if (!snapshot) return true;
      return snapshot.kind !== 'qr' && snapshot.kind !== 'password';
    } catch {
      return true;
    }
  }

  private assertBotChatIdle(): void {
    if (this.activeBotChat) throw new AdapterError('bot_chat_busy', BOT_CHAT_BUSY_MESSAGE);
  }

  /**
   * 有界等待机器人会话动作结束（CAVEAT-C）。
   *
   * 只用于 `download()`：bot 查询进行中新建的下载最多等一次查询（15s，100ms
   * 轮询），不再立即失败让任务落 retry / 消耗 `hard_failures`。
   * `scan()` / `search()` 仍然用 `assertBotChatIdle()` 立即让路——扫描本来就有
   * 调度器下次重试的机会，等 15s 只会拖住共享 tick。
   *
   * 超时抛 `bot_chat_busy` + `BOT_CHAT_BUSY_MESSAGE`：`retry` 是
   * `after(15s)`，服务层据此回 503 `adapter_busy`（读码，不读文案）。
   */
  private async waitForBotChatIdle(
    timeoutMs: number = BOT_CHAT_IDLE_WAIT_MS,
    pollMs: number = BOT_CHAT_IDLE_POLL_MS,
  ): Promise<void> {
    if (!this.activeBotChat) return;
    try {
      recordEvent({
        category: 'adapter',
        message: `下载等待机器人会话动作结束（最多 ${Math.max(1, Math.ceil(timeoutMs / 1000))}s）`,
        // waitedMs = 本次等待预算（上限）；实际等待时长在超时/结束时才能确定，
        // 这里先留下等待开始的可观测点。
        data: { waitedMs: timeoutMs, timeoutMs, pollMs },
      });
    } catch {
      /* event audit is best effort */
    }
    const startedAt = Date.now();
    const interval = Math.max(1, Math.trunc(pollMs));
    while (this.activeBotChat) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        throw new AdapterError('bot_chat_busy', BOT_CHAT_BUSY_MESSAGE);
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(interval, timeoutMs - elapsed));
      });
    }
  }

  /**
   * bot 动作准入（issue-12-05）：**下载在飞不拦 bot 查询**，只记一条事件。
   *
   * 拒绝只剩「另一个 bot 动作在跑」一种。这里不动 `activeDownload`、不碰下载流，
   * 也不做任何页面导航——bot 路径后面只会切会话/聚焦/读写消息。
   */
  private beginBotChat(action: BotChatAction): void {
    const gate = botChatGate({
      activeBotChat: this.activeBotChat,
      activeDownload: this.activeDownload,
    });
    if (!gate.ok) throw new AdapterError('bot_chat_busy', gate.message);
    if (!gate.downloadInFlight) return;
    try {
      recordEvent({
        category: 'adapter',
        message: `机器人会话动作在下载进行中开始（互不阻塞）：${action}`,
        data: { downloadInFlight: true, action },
      });
    } catch {
      /* event audit is best effort */
    }
  }

  /**
   * Send one text message through the DOM path (focus → insertText → Enter).
   * The internal `appMessagesManager.sendText` is a verified no-op in the probed
   * Web K build, so there is no API fallback on purpose (report §2 step 6).
   */
  async sendPeerText(request: BotSendRequest): Promise<BotSendResult> {
    const page = this.requireReadyPage();
    this.beginBotChat('sendPeerText');
    const text = typeof request.text === 'string' ? request.text.trim() : '';
    if (!text) throw new AdapterError('invalid_request', '发送内容不能为空');

    this.activeBotChat = true;
    try {
      const peer = await this.resolvePeerRecord(request.peerKey);
      const tail = await this.readPeerTail(page, peer.peerId);
      await this.preparePeerChat(page, peer, '向机器人发送消息');
      // 可信键盘事件（合成 KeyboardEvent 在 Web K 的 tiptap 上没有实证）。
      await this.typePeerMessage(page, text, '向机器人发送消息');
      let echo: Awaited<ReturnType<typeof awaitPeerOwnMessageInPage>>;
      try {
        echo = await this.withTimeout(
          page.evaluate(awaitPeerOwnMessageInPage, {
            peerId: peer.peerId,
            text,
            baselineMid: tail?.mid ?? null,
            timeoutMs: 6_000,
          }),
          20_000,
          '等待己方消息回显超时',
        );
      } catch (error) {
        throw this.classify(error, 'page');
      }
      if (!echo.ok) throw await this.mapBotPageFailure(echo, '向机器人发送消息（读取回显）');
      try {
        recordEvent({
          category: 'adapter',
          refType: 'peer',
          refId: peer.peerId,
          message:
            echo.mid === null
              ? `向机器人「${peer.title}」发送消息后未读到己方消息回显`
              : `已向机器人「${peer.title}」发送 ${text.length} 字消息（mid ${echo.mid}）`,
          data: { delivered: echo.mid !== null, mid: echo.mid },
        });
      } catch {
        /* event audit is best effort */
      }
      return { mid: echo.mid, delivered: echo.mid !== null };
    } catch (error) {
      throw this.classify(error, 'page');
    } finally {
      this.activeBotChat = false;
    }
  }

  /** Newest messages of a bot/user peer, mapped (entities/buttons/media/out). */
  async readPeerMessages(request: BotReadRequest): Promise<BotMessage[]> {
    const page = this.requireReadyPage();
    this.beginBotChat('readPeerMessages');
    const limit = clampLimit(request.limit ?? 20);
    const offsetId = Number.isFinite(Number(request.offsetId))
      ? Math.max(0, Math.trunc(Number(request.offsetId)))
      : 0;

    this.activeBotChat = true;
    try {
      const peer = await this.resolvePeerRecord(request.peerKey);
      const result = await this.withTimeout(
        page.evaluate(readPeerMessagesInPage, { peerId: peer.peerId, limit, offsetId }),
        30_000,
        '读取机器人会话消息超时',
      );
      if (!result.ok) throw this.mapPageFailure(result, { context: '读取机器人会话消息' });
      return result.messages.map(toBotMessage);
    } catch (error) {
      throw this.classify(error, 'page');
    } finally {
      this.activeBotChat = false;
    }
  }

  /**
   * Send `/start <token>` and return the reply carrying the document. `null`
   * means "no new message arrived before the timeout"; the service turns that
   * into 409 `bot_resource_unavailable`.
   */
  async openBotToken(request: BotTokenRequest): Promise<BotMessage | null> {
    const page = this.requireReadyPage();
    this.beginBotChat('openBotToken');
    if (!isBotTokenShape(request.token)) {
      throw new AdapterError('invalid_request', '资源 token 格式不合法');
    }
    const token = request.token.trim();
    const timeoutMs = Math.min(
      Math.max(Math.trunc(Number(request.timeoutMs) || 20_000), 2_000),
      120_000,
    );

    this.activeBotChat = true;
    try {
      const peer = await this.resolvePeerRecord(request.peerKey);
      const tail = await this.readPeerTail(page, peer.peerId);
      await this.preparePeerChat(page, peer, '打开机器人资源');
      await this.typePeerMessage(page, `/start ${token}`, '打开机器人资源');

      let result: PeerReplyPageResult;
      try {
        result = await this.withTimeout(
          page.evaluate(awaitPeerNewMessageInPage, {
            peerId: peer.peerId,
            baselineMid: tail?.mid ?? null,
            baselineText: tail && !tail.out ? tail.text : null,
            timeoutMs,
          }),
          timeoutMs + 15_000,
          '等待机器人回复超时',
        );
      } catch (error) {
        throw this.classify(error, 'page');
      }
      if (!result.ok) throw await this.mapBotPageFailure(result, '打开机器人资源（读取回复）');
      if (!result.message) return null;

      const message = toBotMessage(result.message);
      if (message.media) {
        const meta = {
          fileName: message.media.fileName,
          mimeType: message.media.mimeType,
          sizeBytes: message.media.sizeBytes,
        };
        // The download worker only knows `sources.channel_key`; seed the meta
        // cache under both the caller's key and the canonical `@username`.
        this.messageMeta.set(
          `${request.peerKey}:${message.mid}:${message.media.documentId}`,
          meta,
        );
        if (peer.username) {
          this.messageMeta.set(`@${peer.username}:${message.mid}:${message.media.documentId}`, meta);
        }
      }
      return message;
    } finally {
      this.activeBotChat = false;
    }
  }

  // ------------------------------------------------------------------ scanning

  async scan(request: ScanRequest): Promise<ScanPage> {
    // 单页会话互斥：机器人查询进行中时扫描必须让路（design §1.3）。
    this.assertBotChatIdle();
    const page = this.requireReadyPage();
    const limit = clampLimit(request.limit);
    const offsetId = this.parseCursor(request.cursor, '扫描');

    const peerId = await this.resolvePeerForScan(request.channelKey);
    const cachePrefix = request.channelKey;

    let result = await this.readScanPage({ page, peerId, limit, offsetId, cachePrefix });
    if (offsetId === 0) {
      // 只有最新页参与头部校验；回补页/搜索页按原样返回。
      result = await this.guardLatestPage({
        page,
        channelKey: request.channelKey,
        peerId,
        limit,
        cachePrefix,
        result,
      });
    }

    return this.toScanPage({
      page,
      channelKey: request.channelKey,
      cachePrefix,
      cursor: request.cursor,
      result,
    });
  }

  /** 读一页历史，并把页面失败映射成 AdapterError（扫描与重载后重读共用）。 */
  private async readScanPage(options: {
    page: Page;
    peerId: string;
    limit: number;
    offsetId: number;
    cachePrefix: string;
  }): Promise<ScanPageResult> {
    const { page, peerId, limit, offsetId, cachePrefix } = options;
    let result: ScanResult;
    try {
      result = await this.withTimeout(
        page.evaluate(scanMessagesInPage, { peerId, limit, offsetId, cachePrefix }),
        45_000,
        '读取频道消息超时',
        // 扫描期超时多为页面繁忙/网络抖动（重试即恢复），归可重试的网络错误。
        'network',
      );
    } catch (error) {
      throw this.classify(error, 'scan');
    }
    if (!result.ok) throw this.mapPageFailure(result, { context: '扫描频道消息' });
    return result;
  }

  /**
   * 最新页头部校验：页面本地头部落后于服务端 dialog 头部时，重载页面后重读一次；
   * 重载后仍落后（或在冷却内/有下载在飞）则明确失败，不允许把旧页当成成功。
   *
   * 探针不可用（能力缺失/超时/形状不认识）不重载、不失败，保持既有行为。
   */
  private async guardLatestPage(options: {
    page: Page;
    channelKey: string;
    peerId: string;
    limit: number;
    cachePrefix: string;
    result: ScanPageResult;
  }): Promise<ScanPageResult> {
    const { page, channelKey, peerId, limit, cachePrefix } = options;
    const head = await this.readPeerHead(page, peerId);
    if (!head) return options.result;

    const serverHead = head.topMessage;
    const cooldownKey = this.headCooldownKey(channelKey);
    const localHead = normalizePageMid(options.result.firstMid);
    const decision = decideHeadAction({
      localHead,
      serverHead,
      lastReloadAt: this.headReloadAt.get(cooldownKey) ?? null,
      now: Date.now(),
      cooldownMs: HEAD_RELOAD_COOLDOWN_MS,
    });
    if (decision.action === 'ok') return options.result;

    const detail = `本地 ${formatHead(localHead)} / 服务端 ${formatHead(serverHead)}`;
    if (decision.action === 'fail' || this.activeDownload) {
      const reason = this.activeDownload
        ? `来源「${channelKey}」最新页落后（${detail}），当前有下载任务在飞，本轮不重载页面`
        : `来源「${channelKey}」最新页落后（${detail}），距上次重载不足 ${Math.round(
            HEAD_RELOAD_COOLDOWN_MS / 60_000,
          )} 分钟（冷却中）`;
      const message = `${reason}，本轮扫描拒绝把旧页当成成功`;
      this.recordHeadGuardEvent('warning', channelKey, 'fail', message, {
        channelKey,
        localHead,
        serverHead,
        action: 'fail',
        reason: decision.reason,
        downloadInFlight: this.activeDownload,
      });
      throw new AdapterError('stale_history', message, STALE_HISTORY_RETRY_AFTER_SECONDS);
    }

    this.headReloadAt.set(cooldownKey, Date.now());
    this.recordHeadGuardEvent(
      'warning',
      channelKey,
      'reload',
      `来源「${channelKey}」最新页落后（${detail}），已重载页面后重读`,
      { channelKey, localHead, serverHead, action: 'reload', reason: decision.reason },
    );

    await this.reloadForHeadGuard(page);
    // 重载后页面内的 peer 缓存与频道缓存都可能失效，重新解析后再读。
    this.channelCache.clear();
    const freshPeerId = await this.resolvePeerForScan(channelKey);
    const rescanned = await this.readScanPage({
      page,
      peerId: freshPeerId,
      limit,
      offsetId: 0,
      cachePrefix,
    });

    const localAfter = normalizePageMid(rescanned.firstMid);
    const recheck = decideHeadAction({
      localHead: localAfter,
      serverHead,
      lastReloadAt: this.headReloadAt.get(cooldownKey) ?? null,
      now: Date.now(),
      cooldownMs: HEAD_RELOAD_COOLDOWN_MS,
    });
    if (recheck.action === 'ok') return rescanned;

    const afterDetail = `本地 ${formatHead(localAfter)} / 服务端 ${formatHead(serverHead)}`;
    const message =
      `来源「${channelKey}」最新页落后（${detail}），重载后仍落后（${afterDetail}），` +
      '本轮扫描拒绝把旧页当成成功';
    this.recordHeadGuardEvent('warning', channelKey, 'reload_still_behind', message, {
      channelKey,
      localHead,
      serverHead,
      localHeadAfterReload: localAfter,
      action: 'reload_still_behind',
      reason: recheck.reason,
    });
    throw new AdapterError('stale_history', message, STALE_HISTORY_RETRY_AFTER_SECONDS);
  }

  /** 读服务端对话头部；探针任何失败都折叠成 null（保持旧行为，不制造线上回归）。 */
  private async readPeerHead(page: Page, peerId: string): Promise<{ topMessage: number | null } | null> {
    try {
      const head = await this.withTimeout(
        page.evaluate(readPeerHeadInPage, { peerId: Number(peerId) }),
        20_000,
        '读取频道服务端头部超时',
      );
      return head.ok ? head : null;
    } catch {
      return null;
    }
  }

  /** 重载页面并等待回到可用登录界面（同级于 connect 的就绪等待）。 */
  private async reloadForHeadGuard(page: Page): Promise<void> {
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (error) {
      throw this.classify(error, 'scan');
    }
    const snapshot = await this.waitForLoginSurface(60_000);
    this.applySnapshot(snapshot);
    if (snapshot.kind !== 'ready') {
      throw new AdapterError(
        'not_connected',
        `重载 Telegram Web 页面后未回到已登录主界面（识别为 ${snapshot.kind}），本轮扫描未继续`,
      );
    }
  }

  /** 冷却键按频道归一：同一频道的不同写法共用一次冷却。 */
  private headCooldownKey(channelKey: string): string {
    const trimmed = channelKey.trim();
    const target = normalizeChannelQuery(trimmed);
    const lookupKey =
      target.username !== null
        ? `username:${target.username.toLowerCase()}`
        : `id:${target.numericId}`;
    const cached = this.channelCache.get(`key:${trimmed}`) ?? this.channelCache.get(lookupKey);
    return cached?.info.channelKey ?? trimmed;
  }

  /**
   * 头部守卫事件审计：按「频道归一 key + 动作」按窗口节流，只影响记录，不影响判定。
   * 审计失败不影响扫描判定，且文案/数据不含路径与密钥。
   */
  private recordHeadGuardEvent(
    severity: 'warning',
    channelKey: string,
    action: HeadGuardEventAction,
    message: string,
    data: Record<string, unknown>,
  ): void {
    try {
      const eventKey = `${this.headCooldownKey(channelKey)}:${action}`;
      const now = Date.now();
      const suppressed = this.headGuardSuppressed.get(eventKey) ?? 0;
      const decision = throttleHeadGuardEvent({
        lastEmittedAt: this.headGuardEventAt.get(eventKey) ?? null,
        suppressed,
        now,
        intervalMs: HEAD_GUARD_EVENT_INTERVAL_MS,
      });
      if (!decision.emit) {
        this.headGuardSuppressed.set(eventKey, suppressed + 1);
        return;
      }

      const fullMessage =
        decision.suppressedToReport > 0
          ? `${message}（另有 ${decision.suppressedToReport} 次同类事件因节流未记录）`
          : message;
      recordEvent({
        severity,
        category: 'adapter',
        refType: 'channel',
        refId: channelKey,
        message: fullMessage,
        data:
          decision.suppressedToReport > 0
            ? { ...data, suppressed: decision.suppressedToReport }
            : data,
      });
      this.headGuardEventAt.set(eventKey, now);
      this.headGuardSuppressed.delete(eventKey);
    } catch {
      /* 事件审计是尽力而为 */
    }
  }


  /**
   * Keyword search inside one channel.
   *
   * Uses the Web K search form of `getHistory` (query + inputFilter +
   * searchType:'uncached') and maps hits exactly like `scan` so downloads can
   * reuse the same `__dramaAdapterMessages` cache and the same mid cursor.
   * Unlike `scan` it fails closed when the page reports matches but returns no
   * message objects; an empty result is only accepted when the page reports 0.
   */
  async search(request: SearchRequest): Promise<ScanPage> {
    this.assertBotChatIdle();
    const page = this.requireReadyPage();
    const query = typeof request.query === 'string' ? request.query.trim() : '';
    if (!query) {
      // 空关键词是请求内容的问题（换一个关键词就能搜），不是「适配器不支持搜索」。
      throw new AdapterError('invalid_request', '搜索关键词不能为空');
    }
    const limit = clampLimit(request.limit);
    const offsetId = this.parseCursor(request.cursor, '搜索');

    const peerId = await this.resolvePeerForScan(request.channelKey);
    const cachePrefix = request.channelKey;

    let result: ScanResult;
    try {
      result = await this.withTimeout(
        page.evaluate(searchMessagesInPage, { peerId, query, limit, offsetId, cachePrefix }),
        45_000,
        '搜索频道消息超时',
      );
    } catch (error) {
      throw this.classify(error, 'search');
    }
    if (!result.ok) throw this.mapPageFailure(result, { context: '搜索频道消息' });

    return this.toScanPage({
      page,
      channelKey: request.channelKey,
      cachePrefix,
      cursor: request.cursor,
      result,
    });
  }

  /** Numeric mid cursor shared by history scan and keyword search. */
  private parseCursor(cursor: string | null | undefined, label: string): number {
    if (cursor === null || cursor === undefined || cursor === '') return 0;
    const parsed = Number.parseInt(cursor, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new AdapterError('invalid_cursor', `无效的${label}游标：${cursor}`);
    }
    return parsed;
  }

  /** Map one page probe result into the adapter contract (shared by scan/search). */
  private async toScanPage(options: {
    page: Page;
    channelKey: string;
    cachePrefix: string;
    cursor: string | null;
    result: ScanResult;
  }): Promise<ScanPage> {
    const { page, channelKey, cachePrefix, cursor, result } = options;
    if (!result.ok) throw this.mapPageFailure(result, { context: '读取频道消息' });

    for (const row of result.rows) {
      for (const attachment of row.attachments) {
        this.messageMeta.set(`${cachePrefix}:${row.mid}:${attachment.attachmentKey}`, {
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          width: attachment.width ?? null,
          height: attachment.height ?? null,
          durationSeconds: attachment.durationSeconds ?? null,
          videoCodec: attachment.videoCodec ?? null,
        });
      }
    }

    const ordered = result.rows
      .slice()
      .sort((left, right) => (left.date ?? 0) - (right.date ?? 0));
    const messages: WebMessage[] = ordered.map((row) => ({
      messageKey: String(row.mid),
      link: this.messageLink(channelKey, row.id),
      text: row.text,
      postedAt: row.date !== null ? new Date(row.date * 1000).toISOString() : nowIso(),
      attachments: row.attachments.map(
        (attachment): AttachmentInfo => ({
          attachmentKey: attachment.attachmentKey,
          fileName: attachment.fileName,
          sizeBytes: attachment.sizeBytes,
          mimeType: attachment.mimeType,
          // 实测分辨率/时长/编码直接透传：`scan-run` 用 `mediaMetaOf` 落库
          // （`candidates.width/height/duration_seconds/video_codec`）。
          width: attachment.width ?? null,
          height: attachment.height ?? null,
          durationSeconds: attachment.durationSeconds ?? null,
          videoCodec: attachment.videoCodec ?? null,
        }),
      ),
    }));

    const advanced = cursor === null || cursor === undefined || String(result.lastMid) !== cursor;
    const nextCursor =
      result.isEndTop || result.count === 0 || result.lastMid === null || !advanced
        ? null
        : String(result.lastMid);

    if (!this.buildFingerprint) {
      try {
        this.buildFingerprint = await this.readBuildFingerprint(page);
      } catch {
        /* fingerprint stays null; page result still valid */
      }
    }

    return {
      messages,
      nextCursor,
      end: nextCursor === null,
      buildFingerprint: this.buildFingerprint,
    };
  }

  private messageLink(channelKey: string, messageId: number | null): string | null {
    if (messageId === null) return null;
    const cached = this.channelCache.get(`key:${channelKey}`);
    // Accept username, @username, t.me URL or id:... forms like the rest of the adapter.
    const normalized = normalizeChannelQuery(channelKey);
    const username = cached?.info.username ?? normalized.username;
    return username ? `https://t.me/${username}/${messageId}` : null;
  }

  private async resolvePeerForScan(channelKey: string): Promise<string> {
    const trimmed = channelKey.trim();
    // 扫描请求没带频道标识：请求内容不可用（调用方 bug），不是环境不支持。
    if (!trimmed) throw new AdapterError('invalid_request', '扫描请求缺少频道标识');
    const target = normalizeChannelQuery(trimmed);
    const lookupKey =
      target.username !== null
        ? `username:${target.username.toLowerCase()}`
        : `id:${target.numericId}`;
    const cached = this.channelCache.get(`key:${trimmed}`) ?? this.channelCache.get(lookupKey);
    if (cached) return cached.peerId;

    const info = await this.resolveChannel(trimmed);
    if (!info) {
      throw new AdapterError('message_deleted', `频道不存在或当前账号已不可见：${trimmed}`);
    }
    if (!info.accessible) {
      throw new AdapterError('unauthorized', info.reason ?? `当前账号无权访问频道：${info.title}`);
    }
    const resolved =
      this.channelCache.get(`key:${info.channelKey}`) ?? this.channelCache.get(lookupKey);
    if (resolved) return resolved.peerId;
    if (target.numericId !== null) {
      return String(target.numericId < 0 ? target.numericId : -target.numericId);
    }
    throw new AdapterError(
      'web_changed',
      `频道已解析但页面没有返回可用的 peerId：${info.title}（Web 内部状态可能不完整）`,
    );
  }

  /**
   * Download peer resolution. A bot resource lives in a *user* peer with a
   * positive peerId, which the channel path rejects; `peerKind: 'bot'` (or a
   * peer already resolved by a bot query in this process) switches paths.
   */
  private async resolvePeerForDownload(
    channelKey: string,
    peerKind: 'channel' | 'bot' | undefined,
  ): Promise<string> {
    if (peerKind === 'bot') {
      const known = this.botPeerByKey(channelKey);
      if (known) return known.peerId;
      return (await this.resolvePeerRecord(channelKey)).peerId;
    }
    const known = this.botPeerByKey(channelKey);
    if (known) return known.peerId;
    return this.resolvePeerForScan(channelKey);
  }

  /** A peer this process already resolved through the bot path (if any). */
  private botPeerByKey(channelKey: string): ResolvedBotPeer | null {
    const target = normalizeChannelQuery(channelKey);
    if (target.username !== null) {
      const hit = this.botPeers.get(`username:${target.username.toLowerCase()}`);
      if (hit) return hit;
    }
    if (target.numericId !== null) {
      const hit = this.botPeers.get(`id:${target.numericId}`);
      if (hit) return hit;
    }
    return null;
  }

  // ------------------------------------------------------------------ download

  async download(request: DownloadRequest): Promise<DownloadResult> {
    // CAVEAT-C：bot 查询在飞时先有界等待（最多一次查询），超时才抛 bot_chat_busy。
    await this.waitForBotChatIdle();
    const page = this.requireReadyPage();
    if (this.activeDownload) {
      throw new AdapterError(
        'unsupported',
        '当前浏览器会话已有下载任务进行中，请等待该任务结束后再试',
      );
    }
    const mid = Number.parseInt(request.messageKey, 10);
    if (!Number.isFinite(mid)) {
      throw new AdapterError('message_deleted', `来源消息标识不是有效数字：${request.messageKey}`);
    }

    this.activeDownload = true;
    try {
      recordEvent({
        category: 'adapter',
        refType: 'attachment',
        refId: String(request.messageKey),
        message: `附件下载开始（下载流无响应阈值 ${Math.round(downloadStreamIdleTimeoutMs() / 1000)}s）`,
        data: {
          channelKey: request.channelKey,
          messageKey: request.messageKey,
          attachmentKey: maskAttachmentKey(request.attachmentKey),
          idleTimeoutMs: downloadStreamIdleTimeoutMs(),
        },
      });
    } catch {
      /* event audit is best effort */
    }
    let handle: FileHandle | null = null;
    let createdTarget = false;
    let stopRequested = false;
    const onAbort = (): void => {
      stopRequested = true;
      void page.evaluate(stopDownloadInPage).catch(() => undefined);
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (request.signal?.aborted) throw new AdapterError('network', '下载已取消');

      const meta = this.messageMeta.get(
        `${request.channelKey}:${request.messageKey}:${request.attachmentKey}`,
      );
      const peerId = await this.resolvePeerForDownload(request.channelKey, request.peerKind);

      let start: StartDownloadResult;
      const startArg = {
        peerId,
        mid,
        cachePrefix: request.channelKey,
        preferredFileName: meta?.fileName ?? null,
      };
      try {
        start = await this.withTimeout(
          page.evaluate(startDownloadInPage, startArg),
          30_000,
          '启动浏览器下载超时',
          // 下载期超时是可重试的网络/IO 抖动，不按页面结构变更处理。
          'network',
        );
      } catch (error) {
        throw this.classify(error, 'download');
      }
      // 页面重载补救最多发生一次；flag 只用于把终态 reason 标清楚。
      let recycledForLookup = false;
      if (!start.ok && start.code === 'message_not_loaded' && request.peerKind !== 'bot') {
        // 目标 mid 不在已加载历史窗口：按消息链接强制加载一次再重试（等价于
        // 用户手动点开 `#@channel/mid`）。数字 peer / bot token 拼不出链接，
        // `messageHashForChannel` 返回 null 时保持原有失败语义。
        const hash = messageHashForChannel(request.channelKey, mid);
        if (hash) {
          let loaded: Awaited<ReturnType<typeof forceLoadMessageByLinkInPage>>;
          try {
            loaded = await this.withTimeout(
              page.evaluate(forceLoadMessageByLinkInPage, {
                peerId: Number(peerId),
                mid,
                hash,
                cachePrefix: request.channelKey,
                timeoutMs: 15_000,
              }),
              // 页面函数自带 15s 轮询预算，外层再留一跳给 evaluate 往返。
              20_000,
              '按消息链接加载目标消息超时',
              'network',
            );
          } catch (error) {
            const message = String((error as Error)?.message ?? error);
            throw new AdapterError('network', `按消息链接加载目标消息失败：${message}`);
          }
          try {
            recordEvent({
              category: 'adapter',
              refType: 'attachment',
              refId: String(mid),
              message: loaded.ok
                ? `目标消息不在页面缓存，已按链接加载（${loaded.via}）`
                : `目标消息不在页面缓存，按链接加载失败：${loaded.reason}`,
            });
          } catch {
            /* event audit is best effort */
          }
          if (loaded.ok) {
            try {
              start = await this.withTimeout(
                page.evaluate(startDownloadInPage, startArg),
                30_000,
                '启动浏览器下载超时',
                'network',
              );
            } catch (error) {
              throw this.classify(error, 'download');
            }
          }
          // 二级补救：大文件下载完成后 Web K 的消息解析器会失效（见
          // recyclePageForMessageLookup 注释）。强制加载也拿不到消息体时把页面
          // reload 一次，再重跑**一次**启动下载；绝不循环。数字 peer / bot
          // token 拼不出链接，hash 为空时保持原有失败语义（不重载）。
          if (!start.ok && start.code === 'message_not_loaded') {
            await this.recyclePageForMessageLookup(page, '来源消息不可读');
            recycledForLookup = true;
            try {
              recordEvent({
                category: 'adapter',
                refType: 'attachment',
                refId: String(mid),
                message: '目标消息在页面重载后重试解析',
                data: { channelKey: request.channelKey, messageKey: request.messageKey },
              });
            } catch {
              /* event audit is best effort */
            }
            try {
              start = await this.withTimeout(
                page.evaluate(startDownloadInPage, startArg),
                30_000,
                '启动浏览器下载超时',
                'network',
              );
            } catch (error) {
              throw this.classify(error, 'download');
            }
          }
        }
      }
      if (!start.ok) {
        if (stopRequested || request.signal?.aborted) {
          throw new AdapterError('network', '下载已取消');
        }
        if (start.code === 'message_not_loaded') {
          throw this.mapPageFailure(
            {
              ...start,
              reason:
                (recycledForLookup ? '页面重载后仍不可读：' : '') +
                `按消息链接强制加载后仍不可读：${start.reason}`,
            },
            { context: '启动附件下载' },
          );
        }
        throw this.mapPageFailure(start, { context: '启动附件下载' });
      }
      if (start.attachmentKey !== request.attachmentKey) {
        // task-14: same bytes may come back under a refreshed document id.
        if (
          !looksLikeSameAttachment(meta, {
            fileName: start.fileName ?? meta?.fileName ?? null,
            totalBytes: start.totalBytes ?? meta?.sizeBytes ?? null,
          })
        ) {
          throw new AdapterError(
            'attachment_unavailable',
            '页面上的附件标识与请求不一致：来源消息可能已被编辑或替换',
          );
        }
        this.messageMeta.set(
          `${request.channelKey}:${request.messageKey}:${start.attachmentKey}`,
          {
            fileName: start.fileName ?? meta?.fileName ?? '',
            mimeType: start.mimeType ?? meta?.mimeType ?? null,
            sizeBytes: start.totalBytes ?? meta?.sizeBytes ?? null,
          },
        );
        try {
          recordEvent({
            category: 'adapter',
            refType: 'attachment',
            refId: String(request.messageKey),
            message: `附件引用已刷新，继续下载：${maskAttachmentKey(request.attachmentKey)} → ${maskAttachmentKey(start.attachmentKey)}`,
            data: {
              channelKey: request.channelKey,
              messageKey: request.messageKey,
              oldKey: maskAttachmentKey(request.attachmentKey),
              newKey: maskAttachmentKey(start.attachmentKey),
              fileName: start.fileName ?? meta?.fileName ?? null,
              sizeBytes: start.totalBytes ?? meta?.sizeBytes ?? null,
            },
          });
        } catch {
          /* event audit is best effort; the download must continue */
        }
      }

      const totalBytes = start.totalBytes ?? meta?.sizeBytes ?? null;
      const mimeType = start.mimeType ?? meta?.mimeType ?? null;

      await mkdir(path.dirname(request.destPath), { recursive: true });
      let writer: FileHandle;
      try {
        writer = await open(request.destPath, 'wx');
      } catch {
        throw new AdapterError(
          'storage',
          `无法创建下载目标文件（目标已存在或目录不可写，拒绝覆盖）：${path.basename(request.destPath)}`,
        );
      }
      handle = writer;
      createdTarget = true;

      const hash = createHash('sha256');
      let received = 0;
      request.onProgress?.(0, totalBytes);

      for (;;) {
        if (stopRequested || request.signal?.aborted) {
          throw new AdapterError('network', '下载已取消');
        }
        let batch: DownloadBatchResult;
        try {
          const idleMs = downloadStreamIdleTimeoutMs();
          batch = await this.withTimeout(
            page.evaluate(readDownloadBatchInPage, { idleTimeoutMs: idleMs }),
            idleMs + 5_000,
            '读取浏览器下载流超时',
            // 大文件读取在重 IO 期间会短暂不产字节：归网络重试，不进人工核对。
            'network',
          );
        } catch (error) {
          throw this.classify(error, 'download');
        }
        if (!batch.ok) {
          if (batch.code === 'cancelled') throw new AdapterError('network', '下载已取消');
          throw this.mapPageFailure(batch, { context: '读取附件下载流' });
        }
        if (batch.size > 0) {
          const buffer = Buffer.from(batch.base64, 'base64');
          if (buffer.length !== batch.size) {
            throw new AdapterError(
              'web_changed',
              '浏览器下载流分片长度与声明不一致（页面状态异常或传输被截断）',
            );
          }
          hash.update(buffer);
          await writer.write(buffer);
          received += buffer.length;
          if (totalBytes !== null && received > totalBytes) {
            throw new AdapterError(
              'network',
              `下载长度超过附件声明大小（收到 ${received} 字节，声明 ${totalBytes} 字节）`,
            );
          }
          request.onProgress?.(received, totalBytes);
        }
        if (batch.done) break;
      }

      if (stopRequested || request.signal?.aborted) {
        throw new AdapterError('network', '下载已取消');
      }
      if (totalBytes !== null && received !== totalBytes) {
        throw new AdapterError(
          'network',
          `下载流提前结束：收到 ${received} 字节，附件声明 ${totalBytes} 字节`,
        );
      }
      if (received === 0) {
        throw new AdapterError('attachment_unavailable', '附件下载结果为空（0 字节）');
      }

      await writer.sync();
      await writer.close();
      handle = null;
      createdTarget = false;
      return { bytes: received, sha256: hash.digest('hex'), mimeType };
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          /* ignore */
        }
        handle = null;
      }
      if (createdTarget) {
        try {
          await unlink(request.destPath);
        } catch {
          /* partial file cleanup is best effort */
        }
      }
      throw this.classify(error, 'download');
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
      this.activeDownload = false;
      if (!page.isClosed()) {
        try {
          await page.evaluate(stopDownloadInPage);
        } catch {
          /* stream already gone */
        }
      }
    }
  }

  // ------------------------------------------------------- page recycle (lookup)

  /**
   * 大文件下载后 Web K 的消息解析会失效（getMessageByPeer 恒返回 undefined，
   * getHistory 只回 mid；按 #@channel/mid 也拉不回），进程重启或页面重载后恢复。
   * 这里把页面 reload 一次并等到 manager 就绪，让下一次解析重新从服务器拉数据。
   */
  private async recyclePageForMessageLookup(page: Page, context: string): Promise<void> {
    if (page.isClosed()) {
      throw new AdapterError('network', `${context}：页面已关闭，无法重载`);
    }
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      throw new AdapterError('network', `${context}：页面重载失败（${truncate(message, 160)}）`);
    }
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (page.isClosed()) {
        throw new AdapterError('network', `${context}：页面重载后已关闭`);
      }
      try {
        const capabilities = await page.evaluate(readWebCapabilities);
        if (capabilities.hasManagers) {
          try {
            recordEvent({
              category: 'adapter',
              severity: 'warning',
              message: `${context}：页面已重载并恢复消息解析`,
            });
          } catch {
            /* event audit is best effort */
          }
          return;
        }
      } catch {
        /* 重载后导航期间的 evaluate 失败属正常，继续轮询 */
      }
      await sleep(500);
    }
    throw new AdapterError('network', `${context}：页面重载后管理器未就绪`);
  }

  // --------------------------------------------------------------------- probe

  async probe(): Promise<{ ok: boolean; reason: string | null }> {
    const executable = findChromiumExecutable();
    if (!executable) {
      return {
        ok: false,
        reason:
          '未找到 Chromium 可执行文件：请设置 CHROMIUM_EXECUTABLE 或在镜像中安装 Playwright Chromium（不会回退到 mock 引擎）',
      };
    }

    if (this.page && this.context && !this.page.isClosed()) {
      try {
        const capabilities = await this.withTimeout(
          this.page.evaluate(readWebCapabilities),
          10_000,
          '探测页面能力超时',
        );
        if (!capabilities.hasManagers) {
          return {
            ok: false,
            reason: `页面已加载但未获取到 appImManager.managers（当前页面 ${capabilities.url}）：可能仍在登录页或 Web 构建已变更`,
          };
        }
        if (!capabilities.hasGetHistory) {
          return {
            ok: false,
            reason: '页面管理器缺少 appMessagesManager.getHistory，无法扫描频道（Web 构建可能变更）',
          };
        }
        if (!capabilities.hasResolveUsername) {
          return {
            ok: false,
            reason: '页面管理器缺少 appUsersManager.resolveUsername，无法解析频道（Web 构建可能变更）',
          };
        }
        if (this.state !== 'ready') {
          return { ok: true, reason: '浏览器与页面管理器可用，但尚未完成扫码授权' };
        }
        if (!capabilities.hasDownloadManager) {
          return {
            ok: false,
            reason:
              '页面缺少 appDownloadManager.downloadToDisc 或 Service Worker 未激活，无法下载附件（Web 构建或运行环境变更）',
          };
        }
        if (!capabilities.hasServiceWorkerActive) {
          return {
            ok: false,
            reason: '浏览器 Service Worker 尚未接管下载通道，附件下载不可用',
          };
        }
        return { ok: true, reason: null };
      } catch (error) {
        return {
          ok: false,
          reason: `探测运行中的 Telegram Web 页面失败：${truncate(errorMessage(error))}`,
        };
      }
    }

    const launched = await probeBrowser(executable);
    if (!launched.ok) return launched;
    return {
      ok: true,
      reason: 'Chromium 可启动并完成 about:blank 探测；Telegram Web 尚未连接（等待 connect）',
    };
  }

  // ------------------------------------------------------------------ helpers

  private currentState(): TelegramConnectionState {
    return this.state;
  }

  private toStatus(): TelegramStatus {
    return {
      state: this.state,
      mode: this.mode,
      accountLabel: this.accountLabel,
      accountId: this.accountId,
      lastError: this.lastError,
      lastStateAt: this.lastStateAt,
      buildFingerprint: this.buildFingerprint,
    };
  }

  private setState(state: TelegramConnectionState, error: string | null): void {
    if (this.state === state && this.lastError === error) return;
    this.state = state;
    this.lastError = error;
    this.lastStateAt = nowIso();
  }

  private fail(error: AdapterError): void {
    this.state = 'error';
    this.lastError = error.message;
    this.lastStateAt = nowIso();
  }

  private requirePage(): Page {
    const page = this.page;
    if (!page || page.isClosed()) {
      throw new AdapterError('not_connected', '浏览器尚未连接，请先调用 connect() 启动 Telegram Web');
    }
    return page;
  }

  private requireReadyPage(): Page {
    const page = this.requirePage();
    if (this.state !== 'ready') {
      throw new AdapterError('not_connected', 'Telegram 尚未完成授权，请先扫码登录后再操作');
    }
    return page;
  }

  private async pickPage(context: BrowserContext): Promise<Page> {
    for (const candidate of context.pages()) {
      if (candidate.url().startsWith('https://web.telegram.org/')) return candidate;
    }
    const existing = context.pages()[0];
    if (existing) return existing;
    return context.newPage();
  }

  private attachPageEvents(page: Page): void {
    page.on('crash', () => {
      this.setState('error', 'Telegram Web 页面崩溃，浏览器会话已失效，请重新连接');
      void this.handlePageCrash();
    });
  }

  private wireContextEvents(context: BrowserContext): void {
    context.on('close', () => {
      if (this.suppressCloseHandling) return;
      this.context = null;
      this.page = null;
      const lock = this.lock;
      this.lock = null;
      void (async () => {
        if (lock) {
          try {
            await releaseProfileLock(lock);
          } catch {
            /* ignore */
          }
        }
      })();
      this.setState('disconnected', '浏览器上下文被外部关闭，请重新连接 Telegram Web');
    });
  }

  private async handlePageCrash(): Promise<void> {
    try {
      await this.teardownBrowser();
    } catch {
      /* ignore */
    }
    const lock = this.lock;
    this.lock = null;
    if (lock) {
      try {
        await releaseProfileLock(lock);
      } catch {
        /* ignore */
      }
    }
    this.accountId = null;
    this.accountLabel = null;
  }

  private async teardownBrowser(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    const run = async (): Promise<void> => {
      const context = this.context;
      this.context = null;
      this.page = null;
      this.suppressCloseHandling = true;
      if (context) {
        try {
          await context.close();
        } catch {
          /* context may already be gone */
        }
      }
      this.suppressCloseHandling = false;
    };
    this.teardownPromise = run();
    try {
      await this.teardownPromise;
    } finally {
      this.teardownPromise = null;
    }
  }

  private async refreshAuthSnapshot(): Promise<AuthStateSnapshot | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    return this.withTimeout(
      page.evaluate(snapshotAuthState),
      10_000,
      '读取 Telegram Web 页面状态超时',
    );
  }

  private async waitForLoginSurface(timeoutMs: number): Promise<AuthStateSnapshot> {
    const deadline = Date.now() + timeoutMs;
    let last: AuthStateSnapshot | null = null;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      const page = this.page;
      if (!page || page.isClosed()) {
        throw new AdapterError('network', '浏览器页面在等待登录界面时被关闭，请重新连接');
      }
      try {
        last = await page.evaluate(snapshotAuthState);
        lastError = null;
      } catch (error) {
        lastError = this.classify(error, 'page').message;
      }
      if (last && (last.kind === 'ready' || last.kind === 'qr' || last.kind === 'password')) {
        return last;
      }
      await sleep(500);
    }
    throw new AdapterError(
      'web_changed',
      `等待 Telegram Web 登录/主界面就绪超时（${Math.round(timeoutMs / 1000)} 秒）：` +
        `最后识别状态 ${last?.kind ?? 'unknown'}${lastError ? `，页面错误：${lastError}` : ''}。` +
        '可能原因：网络无法访问 web.telegram.org、代理阻断、页面结构变更或 Web 构建与适配器不匹配。' +
        '如需代理，请设置 TELEGRAM_PROXY_SERVER（例如 socks5://127.0.0.1:3067）。',
    );
  }

  private async waitForQr(timeoutMs: number): Promise<QrExtracted | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const page = this.page;
      if (!page || page.isClosed()) return null;
      try {
        const qr = await page.evaluate(extractQrDataUrl);
        if (qr) return qr;
      } catch {
        /* keep polling within the deadline */
      }
      await sleep(250);
    }
    return null;
  }

  private applySnapshot(snapshot: AuthStateSnapshot): void {
    const previous = this.state;

    if (snapshot.kind === 'ready') {
      this.accountId = snapshot.accountId;
      this.accountLabel = snapshot.accountLabel;
      this.setState('ready', null);
      return;
    }
    if (snapshot.kind === 'qr') {
      const authLost = previous === 'ready';
      if (authLost) {
        this.accountId = null;
        this.accountLabel = null;
        this.qrLastDataUrl = null;
        this.qrObservedAt = 0;
      }
      this.setState('qr_pending', authLost ? '授权已失效，请重新扫码登录' : null);
      return;
    }
    if (snapshot.kind === 'password') {
      this.accountId = snapshot.accountId;
      this.accountLabel = snapshot.accountLabel;
      this.setState('password_pending', null);
      return;
    }
    if (snapshot.kind === 'unknown') {
      // A reload while already authorized is transient, not an authorization loss.
      if (previous === 'ready') {
        this.lastError = null;
        return;
      }
      this.setState('starting', snapshot.detail);
      return;
    }
    if (previous === 'ready') {
      // Page is between reloads; keep the session usable until the page settles.
      this.lastError = null;
      return;
    }
    this.setState('starting', 'Telegram Web 正在加载');
  }

  private async readBuildFingerprint(page: Page): Promise<string | null> {
    let assets: BuildAssets;
    try {
      assets = await this.withTimeout(
        page.evaluate(readBuildAssets),
        8000,
        '读取页面构建资源超时',
      );
    } catch {
      return this.buildFingerprint;
    }
    if (assets.scripts.length === 0 && !assets.title) return null;
    const seed = [
      ADAPTER_ID,
      ADAPTER_VERSION,
      assets.title,
      assets.manifest ?? '',
      assets.scripts.join('|'),
    ].join('|');
    return `webk-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
    code: AdapterErrorCode = 'web_changed',
  ): Promise<T> {
    return withAdapterTimeout(promise, timeoutMs, message, code);
  }

  private classify(error: unknown, phase: string): AdapterError {
    return classifyAdapterFailure(error, phase);
  }

  private mapPageFailure(failure: PageFailure, options: { context: string }): AdapterError {
    const context = options.context;
    switch (failure.code) {
      case 'no_capability':
        return new AdapterError(
          'web_changed',
          `${context}失败：${failure.reason}。官方 Web 页面对象与适配器不匹配，已停止本次操作。`,
        );
      case 'web_changed':
        return new AdapterError('web_changed', `${context}失败：${failure.reason}`);
      case 'not_found':
        return new AdapterError('unauthorized', `${context}失败：${failure.reason}`);
      case 'forbidden':
        return new AdapterError('unauthorized', `${context}失败：${failure.reason}`);
      case 'flood_wait':
        return new AdapterError(
          'flood_wait',
          `${context}失败：${failure.reason}`,
          failure.floodWaitSeconds ?? 60,
        );
      case 'network':
        return new AdapterError('network', `${context}失败：${failure.reason}`);
      case 'message_deleted':
        return new AdapterError('message_deleted', `${context}失败：${failure.reason}`);
      case 'attachment_unavailable':
        return new AdapterError('attachment_unavailable', `${context}失败：${failure.reason}`);
      case 'message_not_loaded':
        // 防御映射：正常路径由 download() 先按消息链接强制加载再重试，走到这里
        // 说明强制加载没成功或调用方漏了处理——仍按「附件拿不到」终态收口，
        // 不能落到 default 变成 unknown（那会让任务失去既有失败语义）。
        return new AdapterError('attachment_unavailable', `${context}失败：${failure.reason}`);
      case 'unsupported':
        return new AdapterError('unsupported', `${context}失败：${failure.reason}`);
      case 'cancelled':
        return new AdapterError('network', '下载已取消');
      case 'resolve_error':
      case 'unknown':
        return this.adapterErrorFromMessage(context, failure.reason);
      default:
        return new AdapterError('unknown', `${context}失败：${failure.reason}`);
    }
  }

  private adapterErrorFromMessage(context: string, message: string): AdapterError {
    const flood = /FLOOD_WAIT_(\d+)/i.exec(message);
    if (flood) {
      const seconds = Number.parseInt(flood[1]!, 10);
      return new AdapterError('flood_wait', `${context}：Telegram 要求等待 ${seconds} 秒`, seconds);
    }
    if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_INVALID|USER_DEACTIVATED/i.test(message)) {
      return new AdapterError('unauthorized', `${context}：登录状态已失效，请重新扫码授权`);
    }
    if (/CHANNEL_PRIVATE|USER_NOT_PARTICIPANT|CHANNEL_INVALID/i.test(message)) {
      return new AdapterError('unauthorized', `${context}：当前账号无权访问该频道`);
    }
    if (/net::ERR_|ECONN|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(message)) {
      return new AdapterError('network', `${context}：网络异常（${truncate(message, 160)}）`);
    }
    return new AdapterError('unknown', `${context}：${truncate(message, 200)}`);
  }
}

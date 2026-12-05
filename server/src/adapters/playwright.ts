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
  type AdapterErrorCode,
  type AdapterMode,
  type AttachmentInfo,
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
  extractQrDataUrl,
  listChannelsInPage,
  readAuthErrorInPage,
  readBuildAssets,
  readDownloadBatchInPage,
  readPeerHeadInPage,
  readWebCapabilities,
  resolveChannelInPage,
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
  type QrExtracted,
  type ResolveChannelArg,
  type ResolveChannelResult,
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
      throw new AdapterError('unsupported', '频道标识为空或格式无法识别');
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

  // ------------------------------------------------------------------ scanning

  async scan(request: ScanRequest): Promise<ScanPage> {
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
      throw new AdapterError('stale_history', message, 60);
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
    throw new AdapterError('stale_history', message, 60);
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
    const page = this.requireReadyPage();
    const query = typeof request.query === 'string' ? request.query.trim() : '';
    if (!query) {
      throw new AdapterError('unsupported', '搜索关键词不能为空');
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
      throw new AdapterError('unsupported', `无效的${label}游标：${cursor}`);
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
    if (!trimmed) throw new AdapterError('unsupported', '扫描请求缺少频道标识');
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

  // ------------------------------------------------------------------ download

  async download(request: DownloadRequest): Promise<DownloadResult> {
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
      const peerId = await this.resolvePeerForScan(request.channelKey);

      let start: StartDownloadResult;
      try {
        start = await this.withTimeout(
          page.evaluate(startDownloadInPage, {
            peerId,
            mid,
            cachePrefix: request.channelKey,
            preferredFileName: meta?.fileName ?? null,
          }),
          30_000,
          '启动浏览器下载超时',
          // 下载期超时是可重试的网络/IO 抖动，不按页面结构变更处理。
          'network',
        );
      } catch (error) {
        throw this.classify(error, 'download');
      }
      if (!start.ok) {
        if (stopRequested || request.signal?.aborted) {
          throw new AdapterError('network', '下载已取消');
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
      capabilities: { qrLogin: true, scan: true, download: true, linkProbe: true },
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

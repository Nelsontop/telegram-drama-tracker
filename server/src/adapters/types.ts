/** Adapter contract shared by the mock adapter and the Playwright/web implementation. */

export type AdapterMode = 'mock' | 'playwright';

export type TelegramConnectionState =
  | 'disconnected'
  | 'starting'
  | 'qr_pending'
  | 'password_pending'
  | 'ready'
  | 'error';

/**
 * 失败的第一维是**码**：这个码只回答「发生了什么」，不复述「该怎么办」。
 * 「怎么办」是第二维，见 `AdapterRetry`。
 *
 * 三种以前被塞进 `unsupported` 的不同处境现在各有各的码（S5/E3）：
 *  - `bot_chat_busy`：单页会话被另一个 bot 动作占着 —— **暂时**不行，等一下再来；
 *  - `invalid_request`：调用方给的输入本身不可用 —— 同样的输入再试不会变；
 *  - `invalid_cursor`：游标不是当前适配器的形状 —— 分页位置不能跨适配器复用。
 */
export type AdapterErrorCode =
  | 'not_connected'
  | 'unauthorized'
  | 'flood_wait'
  | 'network'
  | 'message_deleted'
  | 'attachment_unavailable'
  | 'web_changed'
  /** 本环境/本页面不支持这件事（二进制缺失、profile 被占、形状不认识）。 */
  | 'unsupported'
  /**
   * launch 阶段失败：Chromium 进程根本没起来（二进制不可运行 / 启动参数 /
   * profile 被占用），与网络无关。不要归 `network`，否则用户会被引去查代理。
   */
  | 'browser_launch_failed'
  | 'storage'
  /** 页面最新页与服务端头部不一致且本轮无法自愈：拒绝把旧页当成扫描成功。 */
  | 'stale_history'
  /** 另一个 bot 会话动作正持有唯一页面：暂时不行，`retry` 说明该等多久。 */
  | 'bot_chat_busy'
  /** 请求内容不可用（空内容 / 空标识 / 非法 token）：重试同样的输入无用。 */
  | 'invalid_request'
  /** 游标形状与本适配器不符（mock 下标 ↔ Telegram mid）：不许静默换分页步进。 */
  | 'invalid_cursor'
  | 'unknown';

/**
 * 失败的第二维：**可重试性**。
 *
 *  - `now`：状态可能已经变了，没有「等一等」的要求，退避策略归调用方；
 *  - `after`：至少等 `afterMs` 再来（同一个失败立刻重试只会再失败一次）；
 *  - `never`：同样的输入重试不会变（要么人处理，要么输入本身不合法）。
 *
 * 这张表取代了「靠中文文案判断是不是暂时占用」的写法：服务层读 `code`/`retry`，
 * 不读 message。
 */
export type AdapterRetry =
  | { readonly kind: 'now' }
  | { readonly kind: 'after'; readonly afterMs: number }
  | { readonly kind: 'never' };

/** 没给具体秒数时的等待：一次 bot 会话动作约 10–15s（见 `BOT_CHAT_IDLE_WAIT_MS`）。 */
export const BOT_CHAT_BUSY_RETRY_AFTER_SECONDS = 15;
/** Telegram 惯例的默认等待（与 `toTelegramAppError` / `catalog` 的 60s 兜底一致）。 */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;
/**
 * `stale_history` 的等待时长是**契约的一部分**（S5/E1）：页面头部落后时立刻重试
 * 只会再撞一次冷却，扫描侧据此决定「下次扫描时间」。改这个值等于改契约。
 *
 * 取值**以头部守卫的冷却为准**：`playwright/head-guard.ts` 的
 * `HEAD_RELOAD_COOLDOWN_MS`（5 分钟）之内不会再次重载页面，所以等待必须 ≥ 它——
 * 60s 会让窗口到期那一拍必然撞上「距上次重载不足 N 分钟（冷却中）」再失败一次。
 * 这里刻意不 import 那个常量（本文件是 mock/真实适配器共享的契约，不能依赖
 * playwright 的实现细节）；两者相等这件事由
 * `test/124-adapter-retry-contract.test.ts` 对拍钉住。
 */
export const STALE_HISTORY_RETRY_AFTER_SECONDS = 5 * 60;

function retryAfter(seconds: number): AdapterRetry {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_SECONDS;
  return { kind: 'after', afterMs: Math.max(1, Math.round(safe * 1000)) };
}

/**
 * 码 → 可重试性。这是「暂时不行」的**唯一**出处。
 *
 * 新增码必须显式归类：漏掉的分支在 `default` 里变成编译错误，而不是默默落进
 * 「大概可以重试」。
 */
export function adapterRetryPolicy(
  code: AdapterErrorCode,
  retryAfterSeconds?: number,
): AdapterRetry {
  switch (code) {
    case 'flood_wait':
      return retryAfter(retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS);
    case 'bot_chat_busy':
      return retryAfter(retryAfterSeconds ?? BOT_CHAT_BUSY_RETRY_AFTER_SECONDS);
    case 'stale_history':
      return retryAfter(retryAfterSeconds ?? STALE_HISTORY_RETRY_AFTER_SECONDS);
    // 状态可能已经变了：不额外要求等待，退避归调用方。
    case 'network':
    case 'unknown':
      return { kind: 'now' };
    // 重新连上/重新授权后立刻可以再来，等待本身不解决问题。
    case 'not_connected':
    case 'unauthorized':
      return { kind: 'now' };
    // 同样的输入再试一次不会变。
    case 'unsupported':
    case 'web_changed':
    case 'message_deleted':
    case 'attachment_unavailable':
    case 'browser_launch_failed':
    case 'storage':
    case 'invalid_request':
    case 'invalid_cursor':
      return { kind: 'never' };
    default: {
      const unclassified: never = code;
      throw new Error(`未归类的适配器错误码：${String(unclassified)}`);
    }
  }
}

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly retryAfterSeconds?: number;
  /** 可重试性（从 `code` + `retryAfterSeconds` 派生）：读它，不要读 message。 */
  readonly retry: AdapterRetry;

  constructor(code: AdapterErrorCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.retry = adapterRetryPolicy(code, retryAfterSeconds);
  }
}

/**
 * 「等一下」窗口（毫秒）；`null` = 这个错误没有等待要求。
 *
 * 服务层只需要这一个函数就能把「暂时不行」变成时间（扫描侧据此跳过本拍到期的
 * 订阅），不需要认识中文文案，也不需要 switch 所有码。
 */
export function adapterRetryDelayMs(error: unknown): number | null {
  if (!(error instanceof AdapterError)) return null;
  return error.retry.kind === 'after' ? error.retry.afterMs : null;
}

export interface AdapterCapabilities {
  qrLogin: boolean;
  scan: boolean;
  download: boolean;
  linkProbe: boolean;
}

export interface TelegramStatus {
  state: TelegramConnectionState;
  mode: AdapterMode;
  accountLabel: string | null;
  accountId: string | null;
  lastError: string | null;
  lastStateAt: string;
  buildFingerprint: string | null;
  capabilities: AdapterCapabilities;
}

export interface QrInfo {
  dataUrl: string;
  expiresAt: string;
}

export interface ChannelInfo {
  channelKey: string;
  title: string;
  username: string | null;
  accessible: boolean;
  reason: string | null;
}

export interface AttachmentInfo {
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
  mimeType: string | null;
  /*
   * 实测媒体元数据：页面对象的 `documentAttributeVideo` / `documentAttributeImageSize`
   * 带出来的真实像素尺寸、时长与编码。选源时用它算分辨率档位（`services/resolution.ts`），
   * 不再只信发布者手写的 `1080p` 标签。
   *
   * 全部可选（`undefined` = 本适配器不知道，与 `null` 同义，收敛在 `mediaMetaOf`）：
   * mock、机器人来源、圆视频/动图、以及纯文件名文档都没有可信的实测值。
   */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

export interface WebMessage {
  messageKey: string;
  link: string | null;
  text: string;
  postedAt: string;
  attachments: AttachmentInfo[];
}

export interface ScanRequest {
  channelKey: string;
  cursor: string | null;
  limit?: number;
}

export interface ScanPage {
  messages: WebMessage[];
  nextCursor: string | null;
  end: boolean;
  buildFingerprint: string | null;
}

/**
 * Keyword search over a channel's messages (Telegram `getHistory` with a query).
 * Pagination uses the same numeric-mid cursor convention as `ScanRequest`, but
 * the result order is whatever the page returns (search is newest-first), so the
 * caller must treat the page order as authoritative.
 */
export interface SearchRequest {
  channelKey: string;
  query: string;
  cursor: string | null;
  limit?: number;
}

export interface DownloadRequest {
  channelKey: string;
  messageKey: string;
  attachmentKey: string;
  destPath: string;
  /**
   * Peer family of `channelKey`. `'channel'` (default) keeps the historic
   * channel-only resolution; `'bot'` lets a bot/user peer (positive peerId) be
   * downloaded — the resource path of the bot-query feature.
   */
  peerKind?: 'channel' | 'bot';
  signal?: AbortSignal;
  onProgress?: (bytes: number, totalBytes: number | null) => void;
}

/* ------------------------------------------------------------ bot peers */

/** One `messageEntityTextUrl` of a bot reply (offset/length are UTF-16 units). */
export interface BotEntity {
  kind: string;
  offset: number;
  length: number;
  url: string | null;
}

/** One inline keyboard button (`replyInlineMarkup` row, flattened). */
export interface BotButton {
  text: string;
  type: string;
  url: string | null;
  data: string | null;
}

/** The downloadable document of a bot reply (`messageMediaDocument`). */
export interface BotMedia {
  /** `String(document.id)`; the download attachment key. */
  documentId: string;
  /** `documentAttributeFilename`, or `telegram-<id>` when absent. */
  fileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
}

/** One message read from a bot/user peer, mapped from the page object. */
export interface BotMessage {
  mid: number;
  /** unix seconds */
  date: number;
  /** `pFlags.out` — true for messages this account sent. */
  out: boolean;
  text: string;
  entities: BotEntity[];
  buttons: BotButton[];
  media: BotMedia | null;
}

export interface BotSendRequest {
  /** `@name` / `name` / `id:123`; bot peers use positive peer ids. */
  peerKey: string;
  text: string;
}

export interface BotSendResult {
  mid: number | null;
  delivered: boolean;
}

export interface BotReadRequest {
  peerKey: string;
  limit?: number;
  offsetId?: number;
}

export interface BotTokenRequest {
  peerKey: string;
  /** Deep-link token of one result entry (`https://t.me/<bot>?start=<token>`). */
  token: string;
  timeoutMs?: number;
}

export interface DownloadResult {
  bytes: number;
  sha256: string;
  mimeType: string | null;
}

export interface WebAdapter {
  readonly mode: AdapterMode;
  connect(): Promise<TelegramStatus>;
  disconnect(): Promise<TelegramStatus>;
  status(): Promise<TelegramStatus>;
  getQr(): Promise<QrInfo | null>;
  submitPassword(password: string): Promise<TelegramStatus>;
  listChannels(): Promise<ChannelInfo[]>;
  resolveChannel(query: string): Promise<ChannelInfo | null>;
  scan(request: ScanRequest): Promise<ScanPage>;
  search(request: SearchRequest): Promise<ScanPage>;
  download(request: DownloadRequest): Promise<DownloadResult>;
  /**
   * Bot-peer messaging (feat-12-05-bot-query §1.1). Optional so a fixtured
   * adapter in an older test keeps satisfying the contract; callers must
   * feature-detect and answer 503 instead of assuming the capability.
   *
   * Sending is DOM-only: `appMessagesManager.sendText` is a no-op in the
   * probed Web K build (report §2 step 6).
   */
  sendPeerText?(request: BotSendRequest): Promise<BotSendResult>;
  readPeerMessages?(request: BotReadRequest): Promise<BotMessage[]>;
  openBotToken?(request: BotTokenRequest): Promise<BotMessage | null>;
  probe(): Promise<{ ok: boolean; reason: string | null }>;
  shutdown(): Promise<void>;
}

export function isAdapterError(error: unknown): error is AdapterError {
  return error instanceof AdapterError;
}

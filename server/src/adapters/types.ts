/** Adapter contract shared by the mock adapter and the Playwright/web implementation. */

export type AdapterMode = 'mock' | 'playwright';

export type TelegramConnectionState =
  | 'disconnected'
  | 'starting'
  | 'qr_pending'
  | 'password_pending'
  | 'ready'
  | 'error';

export type AdapterErrorCode =
  | 'not_connected'
  | 'unauthorized'
  | 'flood_wait'
  | 'network'
  | 'message_deleted'
  | 'attachment_unavailable'
  | 'web_changed'
  | 'unsupported'
  /**
   * launch 阶段失败：Chromium 进程根本没起来（二进制不可运行 / 启动参数 /
   * profile 被占用），与网络无关。不要归 `network`，否则用户会被引去查代理。
   */
  | 'browser_launch_failed'
  | 'storage'
  /** 页面最新页与服务端头部不一致且本轮无法自愈：拒绝把旧页当成扫描成功。 */
  | 'stale_history'
  | 'unknown';

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(code: AdapterErrorCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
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

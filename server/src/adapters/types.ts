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
  signal?: AbortSignal;
  onProgress?: (bytes: number, totalBytes: number | null) => void;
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
  probe(): Promise<{ ok: boolean; reason: string | null }>;
  shutdown(): Promise<void>;
}

export function isAdapterError(error: unknown): error is AdapterError {
  return error instanceof AdapterError;
}

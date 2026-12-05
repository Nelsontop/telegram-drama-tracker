import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  AdapterError,
  STALE_HISTORY_RETRY_AFTER_SECONDS,
  type AdapterMode,
  type AttachmentInfo,
  type BotMedia,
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
  type TelegramStatus,
  type WebAdapter,
  type WebMessage,
} from './types.ts';
import { nowIso, readJsonIfExists } from '../lib/util.ts';

/**
 * Fixture-backed Telegram adapter used for controlled end-to-end runs.
 * Fixtures live below `<dataDir>/mock/telegram` so a "container restart" can be
 * simulated by rebuilding the app against the same data directory.
 */

interface MockChannelFixture {
  channelKey: string;
  title: string;
  username?: string | null;
  accessible?: boolean;
  reason?: string | null;
}

interface MockAttachmentFixture {
  attachmentKey: string;
  fileName: string;
  sizeBytes?: number | null;
  mimeType?: string | null;
  /**
   * 实测媒体元数据（migration 032）。真实适配器从
   * `documentAttributeVideo` / `documentAttributeImageSize` 读到它们；mock 用
   * fixture 直接造出来，让扫描落库路径（`width/height/duration_seconds/
   * video_codec`）可以被测试覆盖。
   */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
  mediaFile?: string;
  unavailable?: boolean;
}

interface MockMessageFixture {
  messageKey: string;
  link?: string | null;
  text: string;
  postedAt?: string;
  attachments?: MockAttachmentFixture[];
}

/* --------------------------------------------------------------- bot fixture */

/**
 * `<dataDir>/mock/telegram/bot.json` — the scripted @Youxiu_bot.
 *
 * `queries` maps the literal text of an outgoing query to the reply the bot
 * would send; `resources` maps a deep-link token to the `/start <token>` reply
 * (a message with `media.document`). `mediaFile` is relative to the fixture
 * directory, exactly like `messages.json` attachments.
 */
interface MockBotMessageFixture {
  mid: number;
  date?: number;
  out?: boolean;
  text: string;
  entities?: Array<{ kind: string; offset: number; length: number; url?: string | null }>;
  buttons?: Array<{ text: string; type?: string; url?: string | null; data?: string | null }>;
  media?: {
    documentId: string;
    fileName: string;
    mimeType?: string | null;
    sizeBytes?: number | null;
  };
  mediaFile?: string;
}

interface MockBotFixture {
  peerKey?: string;
  peerId?: number;
  username?: string | null;
  title?: string;
  messages?: MockBotMessageFixture[];
  queries?: Record<string, MockBotMessageFixture>;
  resources?: Record<string, MockBotMessageFixture>;
}

/**
 * What the mock adapter was asked to download. `services/download.ts` is the only
 * caller that knows a source's `kind`, so tests assert the propagated
 * `peerKind` here instead of inferring it from the fixture.
 */
/**
 * 实测媒体字段的 spread 载体。
 *
 * `AttachmentInfo` 目前还没有 `width/height/durationSeconds/videoCodec`（由上游
 * 切片加），所以这里用一个宽类型拼进去：字段声明之后行为不变，声明之前也不会
 * 因为"多余属性"而编译失败。
 */
function mediaFixtureFields(attachment: MockAttachmentFixture): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (attachment.width !== undefined) fields.width = attachment.width;
  if (attachment.height !== undefined) fields.height = attachment.height;
  if (attachment.durationSeconds !== undefined) {
    fields.durationSeconds = attachment.durationSeconds;
  }
  if (attachment.videoCodec !== undefined) fields.videoCodec = attachment.videoCodec;
  return fields;
}

export interface RecordedDownloadRequest {
  channelKey: string;
  messageKey: string;
  attachmentKey: string;
  peerKind: 'channel' | 'bot' | null;
}

export interface MockFaults {
  /** Simulated Telegram flood-wait on scan/download. */
  floodWaitSeconds?: number;
  /** Force every adapter call to fail with a network error. */
  networkDown?: boolean;
  /** Force authorization loss. */
  unauthorized?: boolean;
  /** Force "web build changed / adapter outdated". */
  webChanged?: boolean;
  /** Write this many bytes then abort the transfer (truncated download). */
  dropAfterBytes?: number;
  /** Delay per download chunk, for cancellation tests. */
  downloadChunkDelayMs?: number;
  /** Report these attachment keys as unavailable. */
  unavailableAttachments?: string[];
  /**
   * 另一个 bot 会话动作正持有页面（S5/E6）：`sendPeerText` /
   * `readPeerMessages` / `openBotToken` 抛 `bot_chat_busy`，与真实适配器的
   * 准入判定等价（码 + `retry: after(15s)`）。
   */
  botChatBusy?: boolean;
  /**
   * 页面最新页落后于服务端头部且无法自愈（S5/E6）：`scan()` 抛
   * `stale_history` + `STALE_HISTORY_RETRY_AFTER_SECONDS`，与真实适配器的头部
   * 守卫等价。
   */
  staleHistory?: boolean;
}

interface MockSessionState {
  state: TelegramStatus['state'];
  accountLabel: string | null;
  accountId: string | null;
  lastError: string | null;
  lastStateAt: string;
  qrIssuedAt: string | null;
  qrExpiresAt: string | null;
  scanned: boolean;
}

const DEFAULT_STATE: MockSessionState = {
  state: 'disconnected',
  accountLabel: null,
  accountId: null,
  lastError: null,
  lastStateAt: new Date(0).toISOString(),
  qrIssuedAt: null,
  qrExpiresAt: null,
  scanned: false,
};

export class MockTelegramAdapter implements WebAdapter {
  readonly mode: AdapterMode = 'mock';
  private state: MockSessionState = { ...DEFAULT_STATE };
  private loaded = false;
  /** Scripted bot conversation (lazily loaded from bot.json). */
  private botMessages: BotMessage[] | null = null;
  private botNextMid = 0;
  /** Every accepted `download()` call, in order (test assertion surface). */
  readonly downloadRequests: RecordedDownloadRequest[] = [];
  /**
   * 下载在飞的并发计数。issue-12-05 的断言面：真实适配器里 bot 查询与下载
   * 互不阻塞，mock 必须能观察到「下载在飞时 bot 动作照常执行」。
   */
  private downloadInFlightCount = 0;
  /** 下载在飞期间开始执行的 bot 动作（按调用顺序）。 */
  readonly botActionsDuringDownload: string[] = [];
  private readonly dataDir: string;
  private readonly accountLabel: string;
  private readonly password: string;
  private readonly requirePassword: boolean;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.accountLabel = process.env.MOCK_TELEGRAM_ACCOUNT ?? '@mock_channel_owner';
    this.password = process.env.MOCK_TELEGRAM_PASSWORD ?? 'mock-passcode';
    this.requirePassword = process.env.MOCK_TELEGRAM_REQUIRE_PASSWORD === '1';
  }

  get fixtureDir(): string {
    return path.join(this.dataDir, 'mock', 'telegram');
  }

  private async loadState(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const saved = await readJsonIfExists<MockSessionState>(path.join(this.fixtureDir, 'state.json'));
    if (saved) this.state = { ...DEFAULT_STATE, ...saved };
  }

  private async persistState(): Promise<void> {
    await mkdir(this.fixtureDir, { recursive: true });
    const temp = path.join(this.fixtureDir, 'state.json.tmp');
    await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    await rename(temp, path.join(this.fixtureDir, 'state.json'));
  }

  async connect(): Promise<TelegramStatus> {
    await this.loadState();
    const faults = await this.faults();
    if (faults.webChanged) {
      this.state = {
        ...this.state,
        state: 'error',
        lastError: '网页适配待更新',
        lastStateAt: nowIso(),
      };
      await this.persistState();
      throw new AdapterError('web_changed', '官方 Web 构建与适配器不匹配');
    }
    this.state = {
      ...this.state,
      state: 'qr_pending',
      lastError: null,
      lastStateAt: nowIso(),
      qrIssuedAt: nowIso(),
      qrExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      scanned: false,
    };
    await this.persistState();
    return this.status();
  }

  async disconnect(): Promise<TelegramStatus> {
    await this.loadState();
    this.state = {
      ...this.state,
      state: 'disconnected',
      accountLabel: null,
      accountId: null,
      lastError: null,
      lastStateAt: nowIso(),
      qrIssuedAt: null,
      qrExpiresAt: null,
      scanned: false,
    };
    await this.persistState();
    return this.status();
  }

  async status(): Promise<TelegramStatus> {
    await this.loadState();
    return {
      state: this.state.state,
      mode: this.mode,
      accountLabel: this.state.accountLabel,
      accountId: this.state.accountId,
      lastError: this.state.lastError,
      lastStateAt: this.state.lastStateAt,
      buildFingerprint: await this.buildFingerprint(),
      capabilities: { qrLogin: true, scan: true, download: true, linkProbe: true },
    };
  }

  async getQr(): Promise<QrInfo | null> {
    await this.loadState();
    if (this.state.state !== 'qr_pending' && this.state.state !== 'password_pending') return null;
    if (this.state.qrExpiresAt && Date.parse(this.state.qrExpiresAt) < Date.now()) {
      this.state = {
        ...this.state,
        state: 'qr_pending',
        lastError: '二维码已过期，请重新生成',
        lastStateAt: nowIso(),
        qrIssuedAt: nowIso(),
        qrExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        scanned: false,
      };
      await this.persistState();
    }
    return { dataUrl: buildQrDataUrl(this.state.qrIssuedAt ?? nowIso()), expiresAt: this.state.qrExpiresAt! };
  }

  async submitPassword(password: string): Promise<TelegramStatus> {
    await this.loadState();
    if (this.state.state !== 'password_pending') {
      throw new AdapterError('not_connected', '当前不在两步验证状态');
    }
    if (password !== this.password) {
      this.state = { ...this.state, lastError: '两步验证密码错误', lastStateAt: nowIso() };
      await this.persistState();
      throw new AdapterError('unauthorized', '两步验证密码错误');
    }
    return this.completeLogin();
  }

  /** Test hook: pretends the phone scanned the QR code. */
  async simulateQrScanned(): Promise<TelegramStatus> {
    await this.loadState();
    if (this.state.state !== 'qr_pending') {
      throw new AdapterError('not_connected', '当前没有待扫码的二维码');
    }
    this.state = { ...this.state, scanned: true, lastStateAt: nowIso() };
    if (this.requirePassword) {
      this.state = { ...this.state, state: 'password_pending' };
      await this.persistState();
      return this.status();
    }
    return this.completeLogin();
  }

  /** Test hook: simulates the account session being revoked on the Telegram side. */
  async simulateRevoked(): Promise<void> {
    await this.loadState();
    this.state = {
      ...this.state,
      state: 'disconnected',
      accountLabel: null,
      accountId: null,
      lastError: '授权已失效，请重新授权',
      lastStateAt: nowIso(),
      scanned: false,
      qrIssuedAt: null,
      qrExpiresAt: null,
    };
    await this.persistState();
  }

  private async completeLogin(): Promise<TelegramStatus> {
    this.state = {
      ...this.state,
      state: 'ready',
      accountLabel: this.accountLabel,
      accountId: 'mock-account-1',
      lastError: null,
      lastStateAt: nowIso(),
    };
    await this.persistState();
    return this.status();
  }

  async listChannels(): Promise<ChannelInfo[]> {
    await this.ensureReady();
    const fixtures = (await readJsonIfExists<MockChannelFixture[]>(path.join(this.fixtureDir, 'channels.json'))) ?? [];
    return fixtures.map((channel) => ({
      channelKey: channel.channelKey,
      title: channel.title,
      username: channel.username ?? null,
      accessible: channel.accessible !== false,
      reason: channel.reason ?? null,
    }));
  }

  async resolveChannel(query: string): Promise<ChannelInfo | null> {
    const channels = await this.listChannels();
    const normalized = query.trim().toLowerCase().replace(/^https?:\/\/t\.me\//, '').replace(/^@/, '');
    return (
      channels.find((channel) =>
        [channel.channelKey, channel.username ?? '', channel.title]
          .map((value) => value.toLowerCase().replace(/^@/, ''))
          .includes(normalized),
      ) ?? null
    );
  }

  /**
   * Mock 的分页游标是「本页在 fixture 列表里的起点**下标**」。这里只拒绝
   * **一定不是游标**的串（`parseInt` 会得 NaN 然后静默从头开始）：非十进制串、
   * 超出安全整数范围。
   *
   * 为什么不在这一层判「mid 当下标」：mock 的**播种**游标本身就是消息 key
   * （`seedBackfill` 收的是 mid，见 `scan-plan`），与下标同为十进制数字，adapter
   * 无法按值区分。跨适配器的形状校验落在 `scan-plan.planScan` 的方言检查上
   * （`cursorDialectOf(adapter.mode)`）——那里知道用的是哪套适配器（S5/E5）。
   */
  private offsetOf(cursor: string | null | undefined, label: string): number {
    const raw = typeof cursor === 'string' ? cursor.trim() : '';
    if (raw === '') return 0;
    if (!/^\d+$/.test(raw)) {
      throw new AdapterError('invalid_cursor', `无效的${label}游标（不是十进制下标）：${raw}`);
    }
    const offset = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(offset)) {
      throw new AdapterError('invalid_cursor', `无效的${label}游标（超出安全整数范围）：${raw}`);
    }
    return offset;
  }

  async scan(request: ScanRequest): Promise<ScanPage> {
    await this.ensureReady();
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.staleHistory) {
      // 与真实适配器的头部守卫等价：页面最新页落后，本轮拒绝把旧页当成成功。
      throw new AdapterError(
        'stale_history',
        '模拟：来源最新页落后于服务端头部，本轮扫描拒绝把旧页当成成功',
        STALE_HISTORY_RETRY_AFTER_SECONDS,
      );
    }
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    const messagesByChannel =
      (await readJsonIfExists<Record<string, MockMessageFixture[]>>(
        path.join(this.fixtureDir, 'messages.json'),
      )) ?? {};
    const all = messagesByChannel[request.channelKey] ?? [];
    const limit = Math.min(request.limit ?? 20, 100);
    const start = this.offsetOf(request.cursor, '扫描');
    const slice = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : null;
    return {
      messages: slice.map((message) => this.toMessage(request.channelKey, message, faults)),
      nextCursor: next,
      end: next === null,
      buildFingerprint: await this.buildFingerprint(),
    };
  }

  /**
   * Fixture keyword search: case-insensitive substring over message text, so a
   * query `#tag` finds `#tag` and a plain `tag` also matches `#tag`. Paging uses
   * the same numeric offset cursor as `scan` (and the same shape guard).
   */
  async search(request: SearchRequest): Promise<ScanPage> {
    await this.ensureReady();
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    const needle = typeof request.query === 'string' ? request.query.trim().toLowerCase() : '';
    if (!needle) throw new AdapterError('unsupported', '搜索关键词不能为空');
    const messagesByChannel =
      (await readJsonIfExists<Record<string, MockMessageFixture[]>>(
        path.join(this.fixtureDir, 'messages.json'),
      )) ?? {};
    const all = (messagesByChannel[request.channelKey] ?? []).filter((message) =>
      (message.text ?? '').toLowerCase().includes(needle),
    );
    const limit = Math.min(request.limit ?? 20, 100);
    const start = this.offsetOf(request.cursor, '搜索');
    const slice = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : null;
    return {
      messages: slice.map((message) => this.toMessage(request.channelKey, message, faults)),
      nextCursor: next,
      end: next === null,
      buildFingerprint: await this.buildFingerprint(),
    };
  }

  /* -------------------------------------------------------------- bot peer */

  /**
   * `services/download.ts` only knows `sources.channel_key` and does not pass
   * `peerKind`; mirror the Playwright adapter by treating a key that matches the
   * configured bot fixture as a bot peer.
   */
  private async isBotDownload(request: DownloadRequest): Promise<boolean> {
    if (request.peerKind === 'bot') return true;
    if (request.peerKind === 'channel') return false;
    const fixture = await readJsonIfExists<MockBotFixture>(
      path.join(this.fixtureDir, 'bot.json'),
    );
    if (!fixture) return false;
    const normalize = (value: string): string =>
      value
        .trim()
        .toLowerCase()
        .replace(/^@/, '')
        .replace(/^https?:\/\/t\.me\//, '');
    const wanted = normalize(request.channelKey);
    if (!wanted) return false;
    return [fixture.peerKey ?? '', fixture.username ?? '', String(fixture.peerId ?? '')].some(
      (value) => value !== '' && normalize(value) === wanted,
    );
  }

  private async loadBotFixture(): Promise<MockBotFixture> {
    const fixture = await readJsonIfExists<MockBotFixture>(
      path.join(this.fixtureDir, 'bot.json'),
    );
    if (!fixture) {
      throw new AdapterError(
        'message_deleted',
        '机器人模拟数据不存在（mock/telegram/bot.json）',
      );
    }
    return fixture;
  }

  /** In-memory conversation: replies are appended in the order they are sent. */
  private async botConversation(): Promise<{ fixture: MockBotFixture; messages: BotMessage[] }> {
    const fixture = await this.loadBotFixture();
    if (this.botMessages === null) {
      this.botMessages = (fixture.messages ?? []).map((item) => this.toBotMessage(item));
      this.botNextMid = this.botMessages.reduce((max, item) => Math.max(max, item.mid), 0);
    }
    return { fixture, messages: this.botMessages };
  }

  private toBotMessage(item: MockBotMessageFixture): BotMessage {
    const media = item.media
      ? {
          documentId: String(item.media.documentId),
          fileName: item.media.fileName,
          mimeType: item.media.mimeType ?? null,
          sizeBytes: item.media.sizeBytes ?? null,
        }
      : null;
    return {
      mid: Number(item.mid),
      date: item.date ?? Math.floor(Date.now() / 1000),
      out: item.out === true,
      text: item.text ?? '',
      entities: (item.entities ?? []).map((entity) => ({
        kind: entity.kind,
        offset: entity.offset,
        length: entity.length,
        url: entity.url ?? null,
      })),
      buttons: (item.buttons ?? []).map((button) => ({
        text: button.text,
        type: button.type ?? 'keyboardInlineButton',
        url: button.url ?? null,
        data: button.data ?? null,
      })),
      media,
    };
  }

  private async botFaults(): Promise<MockFaults> {
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.botChatBusy) {
      // 与真实适配器的单页互斥等价：另一个 bot 动作正持有页面。
      throw new AdapterError('bot_chat_busy', '模拟：浏览器会话正被机器人查询占用，请稍后重试');
    }
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    return faults;
  }

  /**
   * Send one message to the scripted bot. A configured reply (keyed by the exact
   * outgoing text) is appended to the conversation immediately, which is what
   * `searchBot` then reads back — the same "send, then poll history" shape as the
   * real DOM path.
   */
  async sendPeerText(request: BotSendRequest): Promise<BotSendResult> {
    await this.ensureReady();
    this.noteBotAction('sendPeerText');
    await this.botFaults();
    const text = typeof request.text === 'string' ? request.text.trim() : '';
    if (!text) throw new AdapterError('invalid_request', '发送内容不能为空');
    const { fixture, messages } = await this.botConversation();
    const now = Math.floor(Date.now() / 1000);
    this.botNextMid = Math.max(
      this.botNextMid,
      messages.reduce((max, item) => Math.max(max, item.mid), 0),
    ) + 1;
    const ownMid = this.botNextMid;
    messages.push({ mid: ownMid, date: now, out: true, text, entities: [], buttons: [], media: null });
    const reply = fixture.queries?.[text];
    if (reply) {
      const mapped = this.toBotMessage({ ...reply, date: reply.date ?? now, out: false });
      // A real bot reply is always newer than the message that triggered it; the
      // fixture mid is "the first reply's mid", later replies must move forward.
      const replyMid = Math.max(mapped.mid, ownMid + 1);
      this.botNextMid = Math.max(this.botNextMid, replyMid);
      messages.push({ ...mapped, mid: replyMid });
    }
    return { mid: ownMid, delivered: true };
  }

  async readPeerMessages(request: BotReadRequest): Promise<BotMessage[]> {
    await this.ensureReady();
    this.noteBotAction('readPeerMessages');
    await this.botFaults();
    const limit = Math.min(Math.max(Math.trunc(Number(request.limit) || 20), 1), 100);
    const offsetId = Number.isFinite(Number(request.offsetId))
      ? Math.trunc(Number(request.offsetId))
      : 0;
    const { messages } = await this.botConversation();
    return messages
      .filter((message) => (offsetId > 0 ? message.mid < offsetId : true))
      .sort((left, right) => right.mid - left.mid)
      .slice(0, limit)
      .map((message) => ({ ...message }));
  }

  /** `/start <token>`: append the configured resource reply (null = unknown token). */
  async openBotToken(request: BotTokenRequest): Promise<BotMessage | null> {
    await this.ensureReady();
    this.noteBotAction('openBotToken');
    await this.botFaults();
    const token = typeof request.token === 'string' ? request.token.trim() : '';
    if (!token) throw new AdapterError('invalid_request', '资源 token 为空');
    const { fixture, messages } = await this.botConversation();
    const entry = fixture.resources?.[token];
    if (!entry) return null;
    const mapped = this.toBotMessage({
      ...entry,
      date: entry.date ?? Math.floor(Date.now() / 1000),
      out: false,
    });
    const replyMid = Math.max(mapped.mid, this.botNextMid + 1);
    this.botNextMid = Math.max(this.botNextMid, replyMid);
    const stored = { ...mapped, mid: replyMid };
    messages.push(stored);
    return { ...stored };
  }

  private toMessage(
    channelKey: string,
    message: MockMessageFixture,
    _faults: MockFaults,
  ): WebMessage {
    const attachments: AttachmentInfo[] = (message.attachments ?? []).map((attachment) => ({
      attachmentKey: attachment.attachmentKey,
      fileName: attachment.fileName,
      sizeBytes: attachment.sizeBytes ?? null,
      mimeType: attachment.mimeType ?? null,
      ...mediaFixtureFields(attachment),
    }));
    return {
      messageKey: message.messageKey,
      link: message.link ?? `https://t.me/${channelKey}/${message.messageKey}`,
      text: message.text,
      postedAt: message.postedAt ?? nowIso(),
      attachments,
    };
  }

  /** 当前是否有一个 mock 下载正在输出字节（用于并发断言）。 */
  get downloadsInFlight(): number {
    return this.downloadInFlightCount;
  }

  /**
   * 下载在飞时开始的 bot 动作：真实适配器允许（issue-12-05），这里只记录，
   * 供测试断言「bot 查询确实在下载进行中跑过」。
   */
  private noteBotAction(action: 'sendPeerText' | 'readPeerMessages' | 'openBotToken'): void {
    if (this.downloadInFlightCount > 0) this.botActionsDuringDownload.push(action);
  }

  async download(request: DownloadRequest): Promise<DownloadResult> {
    this.downloadInFlightCount += 1;
    try {
      return await this.downloadInner(request);
    } finally {
      this.downloadInFlightCount -= 1;
    }
  }

  private async downloadInner(request: DownloadRequest): Promise<DownloadResult> {
    await this.ensureReady();
    this.downloadRequests.push({
      channelKey: request.channelKey,
      messageKey: request.messageKey,
      attachmentKey: request.attachmentKey,
      peerKind: request.peerKind ?? null,
    });
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    if ((faults.unavailableAttachments ?? []).includes(request.attachmentKey)) {
      throw new AdapterError('attachment_unavailable', '附件不可用或已被删除');
    }
    let content: Buffer;
    let declaredBytes: number | null = null;
    let declaredMime: string | null = null;
    if (await this.isBotDownload(request)) {
      // Bot resources are `/start <token>` replies whose attachment key is the
      // document id (design §3 candidate columns), not a `messages.json` entry.
      const fixture = await this.loadBotFixture();
      const entry = Object.values(fixture.resources ?? {}).find(
        (item) =>
          String(item.mid) === request.messageKey &&
          String(item.media?.documentId ?? '') === request.attachmentKey,
      );
      if (!entry) throw new AdapterError('attachment_unavailable', '机器人资源不存在或 token 已失效');
      declaredBytes = entry.media?.sizeBytes ?? null;
      declaredMime = entry.media?.mimeType ?? 'video/mp4';
      const relative =
        entry.mediaFile ??
        path.join('media', entry.media?.fileName ?? `bot-${request.messageKey}.mp4`);
      try {
        content = await readFile(path.resolve(this.fixtureDir, relative));
      } catch {
        throw new AdapterError('attachment_unavailable', '机器人资源文件缺失');
      }
    } else {
      const messagesByChannel =
        (await readJsonIfExists<Record<string, MockMessageFixture[]>>(
          path.join(this.fixtureDir, 'messages.json'),
        )) ?? {};
      const message = (messagesByChannel[request.channelKey] ?? []).find(
        (item) => item.messageKey === request.messageKey,
      );
      if (!message) throw new AdapterError('message_deleted', '来源消息不存在');
      const attachment = (message.attachments ?? []).find(
        (item) => item.attachmentKey === request.attachmentKey,
      );
      if (!attachment) throw new AdapterError('attachment_unavailable', '附件不存在');
      const mediaPath = path.resolve(
        this.fixtureDir,
        attachment.mediaFile ?? path.join('media', attachment.fileName),
      );
      content = await readFile(mediaPath);
      declaredBytes = attachment.sizeBytes ?? null;
      declaredMime = attachment.mimeType ?? null;
    }
    const declared = content.length;
    const total = declaredBytes ?? declared;
    request.onProgress?.(0, total);
    const dropAfter = faults.dropAfterBytes;
    const limit = dropAfter === undefined ? declared : Math.min(dropAfter, declared);
    const chunks: Buffer[] = [];
    const chunkSize = Math.max(1, Math.min(64 * 1024, Math.ceil(limit / 4) || 1));
    for (let offset = 0; offset < limit; offset += chunkSize) {
      if (request.signal?.aborted) throw new AdapterError('network', '下载已取消');
      const end = Math.min(offset + chunkSize, limit);
      chunks.push(content.subarray(offset, end));
      request.onProgress?.(end, total);
      if (faults.downloadChunkDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, faults.downloadChunkDelayMs));
      }
    }
    const payload = Buffer.concat(chunks);
    await mkdir(path.dirname(request.destPath), { recursive: true });
    const handle = await createWriteStream(request.destPath, { flags: 'wx' });
    try {
      await pipeline(
        (async function* () {
          yield payload;
        })(),
        handle,
      );
    } catch (error) {
      await unlink(request.destPath).catch(() => undefined);
      throw new AdapterError('storage', `模拟暂存写入失败: ${(error as Error).message}`);
    }
    if (dropAfter !== undefined && dropAfter < declared) {
      throw new AdapterError('network', '下载流中断，仅收到部分字节');
    }
    return {
      bytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      mimeType: declaredMime ?? 'video/mp4',
    };
  }

  async probe(): Promise<{ ok: boolean; reason: string | null }> {
    await this.loadState();
    if (this.state.state !== 'ready') return { ok: false, reason: '尚未完成授权' };
    return { ok: true, reason: null };
  }

  async shutdown(): Promise<void> {
    // No browser process to close for fixtures.
  }

  async faults(): Promise<MockFaults> {
    return (await readJsonIfExists<MockFaults>(path.join(this.fixtureDir, 'faults.json'))) ?? {};
  }

  async setFaults(patch: MockFaults): Promise<MockFaults> {
    const current = await this.faults();
    const next = { ...current, ...patch };
    await mkdir(this.fixtureDir, { recursive: true });
    await writeFile(path.join(this.fixtureDir, 'faults.json'), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
  }

  async resetFixtures(): Promise<void> {
    this.state = { ...DEFAULT_STATE, lastStateAt: nowIso() };
    this.loaded = true;
    this.botMessages = null;
    this.botNextMid = 0;
    this.downloadRequests.length = 0;
    await this.persistState();
    await mkdir(this.fixtureDir, { recursive: true });
    await unlink(path.join(this.fixtureDir, 'faults.json')).catch(() => undefined);
  }

  private async buildFingerprint(): Promise<string | null> {
    const messages = await readJsonIfExists<Record<string, unknown>>(
      path.join(this.fixtureDir, 'messages.json'),
    );
    if (!messages) return null;
    return createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 16);
  }

  private async ensureReady(): Promise<void> {
    await this.loadState();
    if (this.state.state !== 'ready') {
      throw new AdapterError('not_connected', 'Telegram 尚未授权');
    }
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
  }
}

function buildQrDataUrl(seed: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#fff"/><g fill="#111">${Array.from(
    { length: 12 },
    (_, row) =>
      Array.from({ length: 12 }, (_, col) => {
        const on = (createHash('sha256').update(`${seed}:${row}:${col}`).digest()[0] ?? 0) > 120;
        return on ? `<rect x="${16 + col * 17}" y="${16 + row * 17}" width="15" height="15"/>` : '';
      }).join(''),
  ).join('')}</g></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

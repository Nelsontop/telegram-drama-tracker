import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  AdapterError,
  type AdapterMode,
  type AttachmentInfo,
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

  async scan(request: ScanRequest): Promise<ScanPage> {
    await this.ensureReady();
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    const messagesByChannel =
      (await readJsonIfExists<Record<string, MockMessageFixture[]>>(
        path.join(this.fixtureDir, 'messages.json'),
      )) ?? {};
    const all = messagesByChannel[request.channelKey] ?? [];
    const limit = Math.min(request.limit ?? 20, 100);
    const offset = request.cursor ? Number.parseInt(request.cursor, 10) : 0;
    const start = Number.isFinite(offset) && offset > 0 ? offset : 0;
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
   * the same numeric offset cursor as `scan`.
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
    const offset = request.cursor ? Number.parseInt(request.cursor, 10) : 0;
    const start = Number.isFinite(offset) && offset > 0 ? offset : 0;
    const slice = all.slice(start, start + limit);
    const next = start + limit < all.length ? String(start + limit) : null;
    return {
      messages: slice.map((message) => this.toMessage(request.channelKey, message, faults)),
      nextCursor: next,
      end: next === null,
      buildFingerprint: await this.buildFingerprint(),
    };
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
    }));
    return {
      messageKey: message.messageKey,
      link: message.link ?? `https://t.me/${channelKey}/${message.messageKey}`,
      text: message.text,
      postedAt: message.postedAt ?? nowIso(),
      attachments,
    };
  }

  async download(request: DownloadRequest): Promise<DownloadResult> {
    await this.ensureReady();
    const faults = await this.faults();
    if (faults.unauthorized) throw new AdapterError('unauthorized', '授权已失效');
    if (faults.networkDown) throw new AdapterError('network', '模拟网络中断');
    if (faults.floodWaitSeconds) {
      throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', faults.floodWaitSeconds);
    }
    if ((faults.unavailableAttachments ?? []).includes(request.attachmentKey)) {
      throw new AdapterError('attachment_unavailable', '附件不可用或已被删除');
    }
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
    const mediaPath = path.resolve(this.fixtureDir, attachment.mediaFile ?? path.join('media', attachment.fileName));
    const content = await readFile(mediaPath);
    const declared = content.length;
    const total = attachment.sizeBytes ?? declared;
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
      mimeType: attachment.mimeType ?? 'video/mp4',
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

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { loadConfig, type AppConfig } from '../config.ts';
import { run } from '../db/index.ts';
import { autoloadWorkers } from '../workers/registry.ts';
import { resetSettingsCache } from '../services/settings.ts';
import { resetCursorDialectsForTests } from '../services/scan-plan.ts';
import { resetScanRetryWindowsForTests } from '../services/scan-run.ts';
import {
  callHttp,
  nextSessionCookie,
  type HttpAdapter,
  type HttpErrorEnvelope,
  type HttpMethod,
} from '../../../shared/http-contract.ts';

export interface InjectResult {
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | number | undefined>;
  /** Envelope facts of a failed response, identical to the ones the web client throws. */
  error: HttpErrorEnvelope | null;
  /** `true` when a 401 on this path must end the session (contract whitelist applied). */
  unauthorized: boolean;
}

export class TestClient {
  private cookie: string | null = null;
  private readonly app: FastifyInstance;

  constructor(app: FastifyInstance) {
    this.app = app;
  }

  get authenticated(): boolean {
    return this.cookie !== null;
  }

  /**
   * Transport adapter: `app.inject` (no socket, no network). Every client fact —
   * cookie header, `x-dsh-client`, no-store, 204, JSON/text parsing, the error
   * envelope and the 401 whitelist — comes from `shared/http-contract.ts`, the
   * same pipeline the browser and the e2e runner use.
   */
  async request(
    method: HttpMethod,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<InjectResult> {
    const responseHeaders: { current: InjectResult['headers'] } = { current: {} };
    const adapter: HttpAdapter = async (input) => {
      const response = await this.app.inject({
        method: input.method,
        url: input.path,
        headers: input.headers,
        payload: input.bodyText,
      });
      responseHeaders.current = response.headers;
      const setCookie = response.headers['set-cookie'];
      return {
        status: response.statusCode,
        text: response.body,
        setCookie:
          setCookie === undefined
            ? []
            : Array.isArray(setCookie)
              ? setCookie.map(String)
              : [String(setCookie)],
      };
    };
    const result = await callHttp(adapter, {
      method,
      path: url,
      body,
      headers,
      cookie: this.cookie,
    });
    this.cookie = nextSessionCookie(this.cookie, result.setCookie);
    return {
      status: result.status,
      body: result.body,
      headers: responseHeaders.current,
      error: result.error,
      unauthorized: result.unauthorized,
    };
  }

  get(url: string, headers?: Record<string, string>): Promise<InjectResult> {
    return this.request('GET', url, undefined, headers);
  }

  post(url: string, body?: unknown, headers?: Record<string, string>): Promise<InjectResult> {
    return this.request('POST', url, body, headers);
  }

  put(url: string, body?: unknown): Promise<InjectResult> {
    return this.request('PUT', url, body);
  }

  patch(url: string, body?: unknown): Promise<InjectResult> {
    return this.request('PATCH', url, body);
  }

  del(url: string): Promise<InjectResult> {
    return this.request('DELETE', url);
  }

  async login(username: string, password: string): Promise<InjectResult> {
    return this.post('/api/auth/login', { username, password });
  }

  async setupAdmin(
    username = 'admin',
    password = 'test-password-123',
    extra: Record<string, unknown> = {},
  ): Promise<InjectResult> {
    return this.post('/api/setup', {
      username,
      password,
      timezone: 'Asia/Shanghai',
      ...extra,
    });
  }
}

export interface TestApp {
  app: FastifyInstance;
  config: AppConfig;
  dataDir: string;
  mediaDir: string;
  downloadsDir: string;
  client: TestClient;
  close(): Promise<void>;
}

export interface CreateTestAppOptions {
  /** Create administrator via /api/setup (default false). */
  initialized?: boolean;
  /** Pre-authorize the mock Telegram account (default false). */
  telegramReady?: boolean;
  setupExtra?: Record<string, unknown>;
  workerIntervalMs?: number;
  /** Directory with built SPA files; defaults to a missing dir so static is disabled. */
  staticDir?: string;
}

export async function createTestApp(options: CreateTestAppOptions = {}): Promise<TestApp> {
  // 进程级缓存里的「游标方言」与「重试窗口」按订阅 id 记账：同一个测试文件里
  // 建两个 app 时订阅 id 会重号，不重置就会互相染色（S5 补丁 2）。
  resetCursorDialectsForTests();
  resetScanRetryWindowsForTests();
  const dataDir = await mkdtemp(path.join(tmpdir(), 'drama-test-'));
  const config = loadConfig({
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    staticDir: options.staticDir ?? path.join(dataDir, 'no-public'),
    adapterMode: 'mock',
    allowTestRoutes: true,
    workerEnabled: false,
    workerIntervalMs: 20,
    logLevel: 'silent',
    sessionSecret: `test-secret-${dataDir}`,
  });
  await mkdir(config.mediaDir, { recursive: true });
  await mkdir(path.join(dataDir, 'mock', 'telegram', 'media'), { recursive: true });
  const { app } = await buildApp({ config });
  await autoloadWorkers();
  const client = new TestClient(app);
  if (options.telegramReady) await seedTelegramReadyState(dataDir);
  if (options.initialized) {
    const result = await client.setupAdmin('admin', 'test-password-123', options.setupExtra);
    if (result.status !== 201 && result.status !== 200) {
      throw new Error(`test setup failed: ${result.status} ${JSON.stringify(result.body)}`);
    }
  }
  return {
    app,
    config,
    dataDir,
    mediaDir: config.mediaDir,
    downloadsDir: config.downloadsDir,
    client,
    async close() {
      await app.close();
      resetSettingsCache();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export interface SeedSubscriptionSpec {
  dramaId: number;
  sourceId: number;
  /** `kind` of the row (default `'primary'`). */
  kind?: 'primary' | 'fallback' | 'bot';
  /** Default `true` (`enabled = 1`). */
  enabled?: boolean;
  qualityPref?: string | null;
  startEpisode?: number | null;
  intervalSeconds?: number;
  timezone?: string;
  /** Temporary size-floor bypass (`allow_small_files = 1`); default `false`. */
  allowSmallFiles?: boolean;
  lastScanAt?: string | null;
  nextRunAt?: string | null;
  include?: string[];
  exclude?: string[];
  fallbackEpisodes?: { season: number; episode: number }[];
  /** `created_at` / `updated_at` of the row; defaults to now. */
  at?: string;
}

/**
 * One `subscriptions` row, for tests only.
 *
 * Fixtures need states the production intents refuse to build (a *disabled*
 * fallback with a `next_run_at`, a bot row with a custom interval, a row of
 * another drama's source), so this builder writes the table directly instead of
 * calling `services/subscriptions.ts`. Production code must not: the table has
 * exactly one writer there (W1), and this helper exists so test files stop
 * copying a column list that keeps drifting.
 */
export function seedSubscription(spec: SeedSubscriptionSpec): number {
  const at = spec.at ?? new Date().toISOString();
  const subscriptionId = run(
    `INSERT INTO subscriptions
       (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
        timezone, enabled, rule_version, last_scan_at, next_run_at, kind,
        allow_small_files, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    spec.dramaId,
    spec.sourceId,
    spec.qualityPref ?? null,
    spec.startEpisode ?? null,
    spec.intervalSeconds ?? 3600,
    spec.timezone ?? 'Asia/Shanghai',
    spec.enabled === false ? 0 : 1,
    spec.lastScanAt ?? null,
    spec.nextRunAt ?? null,
    spec.kind ?? 'primary',
    spec.allowSmallFiles ? 1 : 0,
    at,
    at,
  ).lastInsertRowid;
  const keywordRows = (table: 'subscription_include' | 'subscription_exclude', values: string[]) => {
    for (const [index, keyword] of [...new Set(values)].entries()) {
      run(
        `INSERT INTO ${table} (subscription_id, keyword, sort_order) VALUES (?, ?, ?)`,
        subscriptionId,
        keyword,
        index,
      );
    }
  };
  keywordRows('subscription_include', spec.include ?? []);
  keywordRows('subscription_exclude', spec.exclude ?? []);
  const seenTargets = new Set<string>();
  for (const episode of spec.fallbackEpisodes ?? []) {
    const key = `${episode.season}:${episode.episode}`;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    run(
      `INSERT INTO subscription_fallback_episodes (subscription_id, season, episode)
       VALUES (?, ?, ?)`,
      subscriptionId,
      episode.season,
      episode.episode,
    );
  }
  return subscriptionId;
}

export interface MockChannelSpec {
  channelKey: string;
  title: string;
  username?: string | null;
  accessible?: boolean;
  reason?: string | null;
}

export interface MockAttachmentSpec {
  attachmentKey: string;
  fileName: string;
  mimeType?: string | null;
  sizeBytes?: number;
  content?: Buffer | string;
  /** 实测媒体元数据（migration 032）：写到 fixture 的附件上，扫描时会落库。 */
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

export interface MockMessageSpec {
  messageKey: string;
  text: string;
  link?: string | null;
  postedAt?: string;
  attachments?: MockAttachmentSpec[];
}

export interface TelemetryFixtureSpec {
  channels: MockChannelSpec[];
  messages: Record<string, MockMessageSpec[]>;
}

/** Writes channels/messages fixtures plus the referenced media blobs. */
export async function seedTelegramFixtures(
  dataDir: string,
  spec: TelemetryFixtureSpec,
): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(path.join(root, 'media'), { recursive: true });
  const channels = spec.channels.map((channel) => ({
    channelKey: channel.channelKey,
    title: channel.title,
    username: channel.username ?? null,
    accessible: channel.accessible !== false,
    reason: channel.reason ?? null,
  }));
  const messages: Record<string, unknown[]> = {};
  for (const [channelKey, items] of Object.entries(spec.messages)) {
    messages[channelKey] = [];
    for (const message of items) {
      const attachments = [];
      for (const attachment of message.attachments ?? []) {
        const content =
          attachment.content ??
          makeMp4({ episode: 1, paddingBytes: attachment.sizeBytes ?? 2048 });
        const fileName = attachment.fileName;
        await writeFile(path.join(root, 'media', fileName), content);
        attachments.push({
          attachmentKey: attachment.attachmentKey,
          fileName,
          mimeType: attachment.mimeType ?? 'video/mp4',
          sizeBytes: content.length,
          mediaFile: path.join('media', fileName),
          ...(attachment.width === undefined ? {} : { width: attachment.width }),
          ...(attachment.height === undefined ? {} : { height: attachment.height }),
          ...(attachment.durationSeconds === undefined
            ? {}
            : { durationSeconds: attachment.durationSeconds }),
          ...(attachment.videoCodec === undefined
            ? {}
            : { videoCodec: attachment.videoCodec }),
        });
      }
      (messages[channelKey] as unknown[]).push({
        messageKey: message.messageKey,
        link: message.link ?? `https://t.me/${channelKey}/${message.messageKey}`,
        text: message.text,
        postedAt: message.postedAt ?? '2026-10-20T12:00:00.000Z',
        attachments,
      });
    }
  }
  await writeFile(path.join(root, 'channels.json'), `${JSON.stringify(channels, null, 2)}\n`);
  await writeFile(path.join(root, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`);
}

export async function seedTelegramReadyState(dataDir: string): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(root, { recursive: true });
  const state = {
    state: 'ready',
    accountLabel: '@mock_channel_owner',
    accountId: 'mock-account-1',
    lastError: null,
    lastStateAt: new Date().toISOString(),
    qrIssuedAt: null,
    qrExpiresAt: null,
    scanned: true,
  };
  await writeFile(path.join(root, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

/** Minimal ftyp-based MP4 container so media probing sees a real video header. */
export function makeMp4(options: { episode?: number; paddingBytes?: number } = {}): Buffer {
  const padding = options.paddingBytes ?? 2048;
  const header = Buffer.alloc(32);
  header.writeUInt32BE(24, 0);
  header.write('ftyp', 4, 'ascii');
  header.write('isom', 8, 'ascii');
  header.writeUInt32BE(0x200, 12);
  header.write('isomiso2avc1mp41', 16, 'ascii');
  const payload = Buffer.alloc(padding);
  payload.write(`episode-${options.episode ?? 1}`, 0, 'ascii');
  return Buffer.concat([header, payload]);
}

export async function writeMediaFile(
  mediaDir: string,
  relativePath: string,
  content: Buffer | string,
): Promise<string> {
  const target = path.join(mediaDir, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

export interface FileFact {
  relativePath: string;
  size: number;
  sha256: string;
}

export async function listFileFacts(root: string): Promise<FileFact[]> {
  const results: FileFact[] = [];
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      const info = await stat(absolute);
      const content = await readFile(absolute);
      results.push({
        relativePath: path.relative(root, absolute).split(path.sep).join('/'),
        size: info.size,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
    }
  }
  await walk(root);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export async function waitFor<T>(
  probe: () => Promise<T | null | false | undefined>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out: ${options.label ?? 'condition not met'}`);
}

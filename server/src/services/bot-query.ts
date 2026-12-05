/**
 * 机器人查询（feat-12-05-bot-query，design §3）。
 *
 * @Youxiu_bot 是一个可检索的影视索引：发片名 → 一条「广告首行 + 20 条片单 +
 * 页脚」的回复；对某条结果发 `/start <token>` → 一条 `messageMediaDocument`
 * 视频（片名/又名/地区/首映/主演/导演/类型/简介）。
 *
 * 这一层只做「结构化 + 落库 + 错误映射」，浏览器交互全部在适配器里：
 *   - 发送只能走 DOM（`appMessagesManager.sendText` 是 no-op）；
 *   - 读回复要 `getHistory` 的 `history:[mid]` + 逐条 `getMessageByPeer`；
 *   - 结果消息被翻页时是**原地编辑**（mid 不变），所以缓存按 (bot, query, page) 存。
 *
 * 证据：`artifacts/feasibility/youxiu-bot/20261205T031401Z/report.md`。
 */

import { get, run } from '../db/index.ts';
import { AppError, errors } from '../lib/errors.ts';
import { nowIso, sleep } from '../lib/util.ts';
import { recordEvent } from '../events.ts';
import { getAdapter } from '../runtime.ts';
import { isAdapterError, type BotMessage, type WebAdapter } from '../adapters/types.ts';
import {
  ensureReady,
  loadTelegramStatus,
  toTelegramAppError,
} from './telegram.ts';
import {
  getSettings,
  normalizeBotUsername,
  type AppSettings,
} from './settings.ts';
import { createDrama, dramaAliases, ensureEpisode, replaceDramaAliases } from './catalog.ts';
import { inferMediaTypeFromResource } from './media-type-inference.ts';
import { ensureBotSubscription } from './subscriptions.ts';

/* ------------------------------------------------------------------ 契约类型 */

export interface BotResultEntry {
  index: number;
  title: string;
  episode: number | null;
  year: number | null;
  region: string | null;
  token: string;
}

export interface BotSearchPage {
  query: string;
  page: number;
  totalPages: number;
  totalCount: number;
  results: BotResultEntry[];
  cached: boolean;
  fetchedAt: string;
}

export interface BotResourceMetadata {
  title: string | null;
  aliases: string[];
  region: string | null;
  premiere: string | null;
  cast: string | null;
  director: string | null;
  genre: string | null;
  synopsis: string | null;
}

export interface BotResource {
  token: string;
  messageKey: string;
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
  mimeType: string | null;
  caption: string;
  metadata: BotResourceMetadata;
}

export interface BotStatus {
  enabled: boolean;
  sessionReady: boolean;
  botUsername: string;
  cachedQueries: number;
}

/* ------------------------------------------------------------------ 常量 */

const DEFAULT_BOT_USERNAME = 'Youxiu_bot';
/** 结果条目的实体类型：只有 `messageEntityTextUrl` 带 `t.me/<bot>?start=<token>`。 */
const RESULT_ENTITY_KIND = 'messageEntityTextUrl';
/** 页脚：`第 1/21 页·影片 404 部`（`1000+` 也算）。 */
const FOOTER_PATTERN = /第\s*(\d+)\s*\/\s*(\d+)\s*页\s*[·・.]?\s*影片\s*([\d+]+)\s*部/;
/** 结果正文首行是轮换广告，实体指向外部域名——白名单 host/path 已挡掉。 */
const BOT_START_HOSTS = new Set(['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me']);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;

/**
 * 资源 token 的唯一校验规则（4–128 位字母/数字/下划线/连字符）。
 *
 * `botStartToken`（解析 `/start` 链接）、`normalizeToken`（resolve/import 入参）
 * 与 `routes/bot.ts`（请求体校验）都问这一处，避免三份正则各自漂移。
 */
export function isBotResourceToken(value: unknown): boolean {
  return typeof value === 'string' && TOKEN_PATTERN.test(value.trim());
}

/** 退订后的门槛文案（report R1 / §3）。 */
const SUBSCRIPTION_GATE_PATTERN = /请先订阅|订阅以下|请先关注|成功订阅以上/;
/** 第三方内容池混入成人条目（report §3 第 3 页 41 号）。 */
export const DEFAULT_BOT_TITLE_BLACKLIST: readonly string[] = ['JAV', '无码', '無碼', '成人'];
const CAPTION_LABELS = ['片名', '又名', '地区', '首映', '主演', '导演', '类型', '简介'] as const;
const CAPTION_LINE_PATTERN = new RegExp(
  `^(${CAPTION_LABELS.join('|')})\\s*[：:]\\s*(.*)$`,
  'u',
);
const DEFAULT_QUERY_TIMEOUT_MS = 20_000;
const QUERY_POLL_INTERVAL_MS = 500;
/** 同一 token 的 resolve 结果短期复用：`/start` 是一次真实发消息。 */
const RESOURCE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ALIASES = 10;

/* ------------------------------------------------------------------ 错误 */

function botDisabled(): AppError {
  return new AppError(409, 'bot_disabled', '机器人查询未启用，请先在设置中开启');
}

function botNoResult(message: string, details?: unknown): AppError {
  return new AppError(422, 'bot_no_result', message, details);
}

function resourceUnavailable(message: string, details?: unknown): AppError {
  return new AppError(409, 'bot_resource_unavailable', message, details);
}

function subscriptionRequired(details?: unknown): AppError {
  return new AppError(
    409,
    'bot_subscription_required',
    '机器人要求先订阅它指定的频道才能取回资源（请先在 Telegram 里完成订阅，再重试）',
    details,
  );
}

/**
 * 适配器错误 → HTTP。
 *
 * 「暂时不行」现在是适配器的**码**（`bot_chat_busy` → 503 `adapter_busy`），
 * 不再靠中文文案：message 只进 events/日志（S5/E2：以前是看 message 里有没有
 * 「占用」两字）。输入/游标类的码沿用既有的 503 `unsupported` 对外形状，路由
 * 输出逐字不变（E7/E8）。
 */
export function toBotQueryError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isAdapterError(error)) {
    if (error.code === 'bot_chat_busy') {
      return new AppError(503, 'adapter_busy', error.message);
    }
    // 请求内容/游标本身不可用：改码之前这条路径也是 503 `unsupported` +
    // 同一句固定文案（`toTelegramAppError` 的 unsupported 分支），这里逐字保持
    // 用户可见文案不变（E7）。适配器里的具体原因仍进 events/日志。
    if (error.code === 'invalid_request' || error.code === 'invalid_cursor') {
      return new AppError(503, 'unsupported', '当前适配器不支持该操作');
    }
    // 页面结构/会话打开失败：保留适配器的具体原因（哪条打开路径失败），
    // 不要退化成「官方 Web 页面已变化」这种没有诊断价值的固定文案。
    if (error.code === 'web_changed') {
      return new AppError(503, 'web_changed', error.message);
    }
  }
  return toTelegramAppError(error);
}

/** 适配器缺少机器人能力（fixtured adapter）：明确 503，而不是静默失败。 */
function requireBotAdapter(): WebAdapter {
  const adapter = getAdapter();
  if (!adapter.sendPeerText || !adapter.readPeerMessages || !adapter.openBotToken) {
    throw new AppError(
      503,
      'bot_unsupported',
      '当前 Telegram 适配器不支持机器人查询（需要 sendPeerText / readPeerMessages / openBotToken）',
    );
  }
  return adapter;
}

/* ------------------------------------------------------------------ 解析 */

function botUsernameOf(settings: AppSettings): string {
  return normalizeBotUsername(settings.botQueryUsername);
}

function botPeerKey(username: string): string {
  return `@${username}`;
}

function uniqueLimited(values: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
    if (result.length >= max) break;
  }
  return result;
}

/** `https://t.me/Youxiu_bot?start=<token>` → token（其它 URL 一律 null）。 */
export function botStartToken(url: string | null, botUsername = DEFAULT_BOT_USERNAME): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!BOT_START_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const path = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
  if (path !== botUsername.toLowerCase()) return null;
  const token = (parsed.searchParams.get('start') ?? '').trim();
  return isBotResourceToken(token) ? token : null;
}

/** The whole line containing the entity (the anchor text is only part of it). */
function lineAround(text: string, offset: number, length: number): string {
  const safeLength = Number.isFinite(length) && length > 0 ? length : 1;
  const start = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
  const nextBreak = text.indexOf('\n', offset + safeLength);
  const end = nextBreak === -1 ? text.length : nextBreak;
  return text.slice(start, end).trim();
}

/**
 * 行格式：`序号 片名 [版本/语种] 集数 年份 地区`（report §3）。
 *
 * 末三段解析：地区=最后一段、年份=倒数第二段（必须 4 位数字）、集数=倒数第三段
 * （数字时才算集数，否则并回片名——例如 `42 崖上的波妞 日语 2020 日本`）。
 */
export function parseBotResultLine(
  line: string,
  token: string,
): BotResultEntry | null {
  const parts = line.split(/\s+/).filter(Boolean);
  if (parts.length < 4) return null;
  if (!/^\d{1,3}$/.test(parts[0]!)) return null;
  const index = Number(parts[0]);
  const rest = parts.slice(1);
  if (rest.length < 3) return null;
  const region = rest[rest.length - 1]!;
  const yearToken = rest[rest.length - 2]!;
  if (!/^\d{4}$/.test(yearToken)) return null;
  const year = Number(yearToken);
  const episodeToken = rest[rest.length - 3]!;
  const episode = /^\d{1,4}$/.test(episodeToken) ? Number(episodeToken) : null;
  const titleParts = episode === null ? rest.slice(0, rest.length - 2) : rest.slice(0, rest.length - 3);
  const title = titleParts.join(' ').trim();
  if (!title) return null;
  return { index, title, episode, year, region, token };
}

export interface ParsedBotPage {
  page: number;
  totalPages: number;
  totalCount: number;
  results: BotResultEntry[];
}

/**
 * 解析一条 bot 回复：只认真实条目（广告实体被白名单挡掉，成人条目被黑名单
 * 挡掉），页脚缺失时退化为「1 页/结果为总数」而不是抛错——调用方用
 * `results.length === 0` 判定 `bot_no_result`。
 */
export function parseBotResults(
  message: BotMessage,
  options: { botUsername?: string | null; blacklist?: readonly string[] } = {},
): ParsedBotPage {
  const botUsername = (options.botUsername ?? DEFAULT_BOT_USERNAME).replace(/^@/, '');
  const blacklist = (options.blacklist ?? DEFAULT_BOT_TITLE_BLACKLIST).map((word) =>
    word.toLowerCase(),
  );
  const text = typeof message.text === 'string' ? message.text : '';
  const footer = FOOTER_PATTERN.exec(text);
  const results: BotResultEntry[] = [];
  const seenTokens = new Set<string>();

  for (const entity of message.entities) {
    if (entity.kind !== RESULT_ENTITY_KIND) continue;
    const token = botStartToken(entity.url, botUsername);
    if (!token || seenTokens.has(token)) continue;
    const entry = parseBotResultLine(lineAround(text, entity.offset, entity.length), token);
    if (!entry) continue;
    const titleKey = entry.title.toLowerCase();
    if (blacklist.some((word) => word !== '' && titleKey.includes(word))) continue;
    seenTokens.add(token);
    results.push(entry);
  }

  results.sort((left, right) => left.index - right.index);
  return {
    page: footer ? Number(footer[1]) : 1,
    totalPages: footer ? Number(footer[2]) : 1,
    totalCount: footer ? Number(footer[3]!.replace(/\D/g, '')) : results.length,
    results,
  };
}

export interface BotCaptionMetadata extends BotResourceMetadata {
  /** 片名原文（含尾部集数），用于别名与匹配兜底。 */
  rawTitle: string;
  /** 片名尾部集数（`Doctor X：白色黑手党时代 01` → 1）。 */
  episode: number | null;
  year: number | null;
}

function splitValues(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/[\/／、,，]/)
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

/** `2026-10-09(韩国)` → `2026-10-09`（`dramas.first_air_date` 的格式）。 */
function normalizeAirDate(raw: string | null): string | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(raw.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  return `${year}-${month!.padStart(2, '0')}-${day!.padStart(2, '0')}`;
}

/**
 * 资源消息正文 → 元数据（report R1 的真实文案）。
 *
 * 逐行 `标签：值`；`简介` 常跨行（这里把无法识别的续行并回上一个标签），
 * `#话题`/`🔍站内搜索` 之类的尾巴直接丢弃。导演既可能是独立行，也可能写在
 * 主演行末尾的 `【导演: 李正林】` 里，两种都要认。
 */
export function parseBotCaption(caption: string): BotCaptionMetadata {
  const text = typeof caption === 'string' ? caption : '';
  const fields = new Map<string, string>();
  let current: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      current = null;
      continue;
    }
    const match = CAPTION_LINE_PATTERN.exec(line);
    if (match) {
      current = match[1]!;
      fields.set(current, (match[2] ?? '').trim());
      continue;
    }
    if (/^[#🔍]|^https?:\/\//u.test(line)) continue;
    if (!current) continue;
    const previous = fields.get(current) ?? '';
    fields.set(current, previous ? `${previous}\n${line}` : line);
  }

  const rawTitle = (fields.get('片名') ?? '').trim();
  const episodeMatch = /(?:^|[\s._-])(\d{1,4})$/.exec(rawTitle);
  const episode = episodeMatch ? Number(episodeMatch[1]) : null;
  const title = episodeMatch ? rawTitle.slice(0, episodeMatch.index).trim() : rawTitle;

  const aliases = uniqueLimited(
    splitValues(fields.get('又名') ?? null).filter(
      (alias) => alias !== rawTitle && alias !== title,
    ),
    MAX_ALIASES,
  );

  const premiere = (fields.get('首映') ?? '').trim() || null;
  const premiereYear = premiere ? /^(\d{4})/.exec(premiere) : null;

  let cast = (fields.get('主演') ?? '').trim() || null;
  let director = (fields.get('导演') ?? '').trim() || null;
  if (cast) {
    const inlineDirector = /【\s*导演\s*[:：]\s*([^】]+)】/u.exec(cast);
    if (inlineDirector) {
      if (!director) director = inlineDirector[1]!.trim();
      cast = cast.replace(inlineDirector[0], '').trim() || null;
    }
  }

  return {
    title: title || rawTitle || null,
    rawTitle: rawTitle || '',
    aliases,
    region: (fields.get('地区') ?? '').trim() || null,
    premiere,
    cast,
    director,
    genre: (fields.get('类型') ?? '').trim() || null,
    synopsis: (fields.get('简介') ?? '').trim() || null,
    episode,
    year: premiereYear ? Number(premiereYear[1]) : null,
  };
}

/* ------------------------------------------------------------------ 缓存 */

interface BotQueryRow {
  bot_username: string;
  query: string;
  page: number;
  total_pages: number | null;
  total_count: number | null;
  results_json: string;
  created_at: string;
  expires_at: string;
}

function readCachedPage(
  botUsername: string,
  query: string,
  page: number,
): BotSearchPage | null {
  const row = get<BotQueryRow>(
    `SELECT * FROM bot_queries
      WHERE bot_username = ? AND query = ? AND page = ? AND expires_at > ?`,
    botUsername,
    query,
    page,
    nowIso(),
  );
  if (!row) return null;
  let results: BotResultEntry[];
  try {
    results = JSON.parse(row.results_json) as BotResultEntry[];
  } catch {
    return null;
  }
  if (!Array.isArray(results)) return null;
  return {
    query: row.query,
    page: Number(row.page),
    totalPages: row.total_pages === null ? 1 : Number(row.total_pages),
    totalCount: row.total_count === null ? results.length : Number(row.total_count),
    results,
    cached: true,
    fetchedAt: row.created_at,
  };
}

function storePage(
  botUsername: string,
  page: BotSearchPage,
  ttlSeconds: number,
): void {
  // 过期行没有阅读价值：每次写入顺手清一次（`idx_bot_queries_expiry` 覆盖）。
  run('DELETE FROM bot_queries WHERE expires_at <= ?', nowIso());
  const createdAt = page.fetchedAt;
  const expiresAt = new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();
  run(
    `INSERT INTO bot_queries
       (bot_username, query, page, total_pages, total_count, results_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bot_username, query, page) DO UPDATE SET
       total_pages = excluded.total_pages,
       total_count = excluded.total_count,
       results_json = excluded.results_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`,
    botUsername,
    page.query,
    page.page,
    page.totalPages,
    page.totalCount,
    JSON.stringify(page.results),
    createdAt,
    expiresAt,
  );
}

/** 同 key 并发只发一次（进程内单飞）：bot 背后的账号不应该被打两遍。 */
const inflightSearches = new Map<string, Promise<BotSearchPage>>();
/** token → 已解析资源（`/start` 是真实发消息，短时间内复用）。 */
const resourceCache = new Map<string, { resource: BotResource; expiresAt: number }>();

/** 测试钩子：清空单飞锁与资源缓存（不碰数据库缓存）。 */
export function resetBotQueryStateForTests(): void {
  inflightSearches.clear();
  resourceCache.clear();
}

/* ------------------------------------------------------------------ 会话 */

function assertBotEnabled(settings: AppSettings): void {
  if (!settings.botQueryEnabled) throw botDisabled();
}

async function assertSessionReady(): Promise<void> {
  try {
    await ensureReady();
  } catch (error) {
    throw toBotQueryError(error);
  }
}

/* ------------------------------------------------------------------ 搜索 */

/**
 * 找到这次查询的回复：优先「比发件前更新的 mid」。
 *
 * 翻页在原消息上原地编辑（mid 不变），所以还有第二条判据：发件前最新的那条
 * incoming 若文本变了，也算这次查询的回复（`edited`）。
 */
function pickReply(
  messages: readonly BotMessage[],
  floorMid: number | null,
  baseline: { mid: number | null; text: string | null },
): BotMessage | null {
  let newest: BotMessage | null = null;
  for (const message of messages) {
    if (message.out) continue;
    if (floorMid !== null && message.mid <= floorMid) continue;
    if (!newest || message.mid > newest.mid) newest = message;
  }
  if (newest) return newest;
  if (baseline.mid === null) return null;
  const edited = messages.find(
    (message) =>
      !message.out &&
      message.mid === baseline.mid &&
      message.text.trim() !== '' &&
      message.text !== baseline.text,
  );
  return edited ?? null;
}

async function fetchSearchPage(
  query: string,
  page: number,
  settings: AppSettings,
): Promise<BotSearchPage> {
  const botUsername = botUsernameOf(settings);
  const peerKey = botPeerKey(botUsername);
  const timeoutMs = Math.max(
    1_000,
    Number(settings.botQueryTimeoutMs) || DEFAULT_QUERY_TIMEOUT_MS,
  );
  await assertSessionReady();
  const adapter = requireBotAdapter();

  // Baseline before sending: a reply is "new" when its mid is above it. The
  // history of a chat is shared across queries, so without a baseline an older
  // page could be mistaken for this query's answer.
  let baselineMid: number | null = null;
  let baselineText: string | null = null;
  try {
    const before = await adapter.readPeerMessages!({ peerKey, limit: 1 });
    baselineMid = before.length > 0 ? before[0]!.mid : null;
    const newest = before[0];
    baselineText = newest && !newest.out ? newest.text : null;
  } catch {
    baselineMid = null;
    baselineText = null;
  }

  let sentMid: number | null = null;
  try {
    const sent = await adapter.sendPeerText!({ peerKey, text: query });
    sentMid = sent.mid;
    if (!sent.delivered) {
      throw new AppError(
        503,
        'bot_send_failed',
        '消息没有出现在机器人会话里（页面未确认发送）。请稍后重试，或检查 Telegram Web 会话状态',
      );
    }
  } catch (error) {
    throw toBotQueryError(error);
  }

  const floorMid = sentMid ?? baselineMid;
  const deadline = Date.now() + timeoutMs;
  let latest: BotMessage | null = null;
  let parsed: ParsedBotPage | null = null;
  while (Date.now() < deadline) {
    let messages: BotMessage[];
    try {
      messages = await adapter.readPeerMessages!({ peerKey, limit: 20 });
    } catch (error) {
      throw toBotQueryError(error);
    }
    const candidate = pickReply(messages, floorMid, { mid: baselineMid, text: baselineText });
    if (candidate) {
      const page = parseBotResults(candidate, { botUsername });
      if (page.results.length > 0) {
        latest = candidate;
        parsed = page;
        break;
      }
      latest = candidate;
      parsed = page;
    }
    await sleep(QUERY_POLL_INTERVAL_MS);
  }

  if (!latest || !parsed || parsed.results.length === 0) {
    const excerpt = latest ? latest.text.replace(/\s+/g, ' ').slice(0, 120) : null;
    throw botNoResult(
      latest
        ? '机器人回复里没有可解析的片单（文案可能已变化）'
        : `机器人在 ${Math.round(timeoutMs / 1000)} 秒内没有回复`,
      { query, page, replyExcerpt: excerpt },
    );
  }

  const fetchedAt = nowIso();
  const result: BotSearchPage = {
    query,
    page,
    totalPages: parsed.totalPages,
    totalCount: parsed.totalCount,
    results: parsed.results,
    cached: false,
    fetchedAt,
  };
  storePage(botUsername, result, Math.max(0, Math.trunc(settings.botQueryCacheTtlSeconds)));
  recordEvent({
    category: 'bot',
    message: `机器人查询「${query}」第 ${page} 页：${parsed.results.length} 条结果（共 ${parsed.totalPages} 页）`,
    data: {
      query,
      page,
      results: parsed.results.length,
      totalPages: parsed.totalPages,
      mid: latest.mid,
    },
  });
  return result;
}

/**
 * 查询一页片单。
 *
 * - 缓存命中直接返回（`cached: true`），TTL 见 `botQueryCacheTtlSeconds`；
 * - 同一 key 并发只发一次；
 * - 翻页是「原地编辑同一条消息」，S1/S2 的适配器契约里没有按钮点击方法，
 *   所以只有**已缓存**的页能返回；未缓存的第 2+ 页明确报错而不是返回第 1 页。
 */
export async function searchBot(
  query: string,
  options: { page?: number } = {},
): Promise<BotSearchPage> {
  const settings = getSettings();
  assertBotEnabled(settings);
  const cleaned = typeof query === 'string' ? query.trim() : '';
  if (!cleaned) throw errors.badRequest('查询片名不能为空');
  if (cleaned.length > 64) throw errors.badRequest('查询片名不能超过 64 个字');

  const page = Math.trunc(Number(options.page ?? 1));
  if (!Number.isInteger(page) || page < 1) throw errors.badRequest('页码必须是正整数');
  const maxPages = Math.max(1, Math.trunc(settings.botQueryMaxPages));
  if (page > maxPages) {
    throw errors.badRequest(`最多只查询前 ${maxPages} 页结果`);
  }

  const botUsername = botUsernameOf(settings);
  const cached = readCachedPage(botUsername, cleaned, page);
  if (cached) return cached;

  if (page > 1) {
    throw botNoResult(
      `第 ${page} 页需要先在机器人里翻页（当前版本只支持查询第 1 页；已缓存的页可直接读取）`,
      { query: cleaned, page },
    );
  }

  const key = `${botUsername.toLowerCase()}|${cleaned}|${page}`;
  const inflight = inflightSearches.get(key);
  if (inflight) return inflight;
  const task = fetchSearchPage(cleaned, page, settings).finally(() => {
    inflightSearches.delete(key);
  });
  inflightSearches.set(key, task);
  return task;
}

/* ------------------------------------------------------------------ 资源 */

/** Event/log-facing token form (`M5TyC3…7TGH`), mirroring the probe report. */
function maskToken(token: string): string {
  if (token.length <= 10) return `${token.slice(0, 2)}***`;
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

function normalizeToken(token: string): string {
  const value = typeof token === 'string' ? token.trim() : '';
  if (!isBotResourceToken(value)) {
    throw errors.badRequest('资源 token 格式不正确（4–128 位字母/数字/下划线/连字符）');
  }
  return value;
}

/**
 * 用结果 token 打开资源。
 *
 * 顺序要紧：先判「请先订阅」门槛，再判有没有媒体——门槛消息同样没有媒体，
 * 如果先报 `bot_resource_unavailable`，UI 就丢掉了唯一可执行的提示。
 */
export async function resolveBotResource(token: string): Promise<BotResource> {
  const settings = getSettings();
  assertBotEnabled(settings);
  const cleanToken = normalizeToken(token);

  const cached = resourceCache.get(cleanToken);
  if (cached && cached.expiresAt > Date.now()) return cached.resource;

  await assertSessionReady();
  const adapter = requireBotAdapter();
  const botUsername = botUsernameOf(settings);
  const timeoutMs = Math.max(2_000, Number(settings.botQueryTimeoutMs) || DEFAULT_QUERY_TIMEOUT_MS);

  let message: BotMessage | null;
  try {
    message = await adapter.openBotToken!({
      peerKey: botPeerKey(botUsername),
      token: cleanToken,
      timeoutMs,
    });
  } catch (error) {
    throw toBotQueryError(error);
  }
  if (!message) {
    throw resourceUnavailable(
      `机器人在 ${Math.round(timeoutMs / 1000)} 秒内没有返回资源（token 可能已失效或该条目没有附件）`,
      { token: cleanToken },
    );
  }

  const caption = message.text ?? '';
  if (SUBSCRIPTION_GATE_PATTERN.test(caption)) {
    throw subscriptionRequired({
      messageKey: String(message.mid),
      hint: '请先在 Telegram 客户端订阅机器人要求的频道，再回到这里重试',
    });
  }
  if (!message.media) {
    throw resourceUnavailable(
      '机器人回复里没有可下载的媒体附件（该条目可能是外链或只有文案）',
      { messageKey: String(message.mid), excerpt: caption.replace(/\s+/g, ' ').slice(0, 120) },
    );
  }

  const parsed = parseBotCaption(caption);
  const resource: BotResource = {
    token: cleanToken,
    messageKey: String(message.mid),
    attachmentKey: message.media.documentId,
    fileName: message.media.fileName,
    sizeBytes: message.media.sizeBytes,
    mimeType: message.media.mimeType,
    caption,
    metadata: {
      title: parsed.title,
      aliases: parsed.aliases,
      region: parsed.region,
      premiere: parsed.premiere,
      cast: parsed.cast,
      director: parsed.director,
      genre: parsed.genre,
      synopsis: parsed.synopsis,
    },
  };
  resourceCache.set(cleanToken, {
    resource,
    expiresAt: Date.now() + RESOURCE_CACHE_TTL_MS,
  });
  recordEvent({
    category: 'bot',
    refType: 'bot_resource',
    refId: resource.messageKey,
    message: `机器人资源已解析：${resource.fileName}（${parsed.title ?? '未命名'}）`,
    data: {
      token: maskToken(cleanToken),
      messageKey: resource.messageKey,
      sizeBytes: resource.sizeBytes,
      mimeType: resource.mimeType,
    },
  });
  return resource;
}

/* ------------------------------------------------------------------ 导入 */

interface BotSourceRow {
  id: number;
  channel_key: string;
  kind: string;
  title: string;
  username: string | null;
  health: string;
}

/**
 * `sources` 里那条机器人来源（`kind='bot'`）。它只作为 candidate/subscription
 * 的归属，`listSources()` 不返回它、扫描它会 409。
 */
export function ensureBotSource(settings: AppSettings = getSettings()): BotSourceRow {
  const username = botUsernameOf(settings);
  const channelKey = botPeerKey(username);
  const existing = get<BotSourceRow>('SELECT * FROM sources WHERE channel_key = ?', channelKey);
  const now = nowIso();
  if (existing) {
    if (existing.kind !== 'bot' || existing.health !== 'healthy') {
      run(
        `UPDATE sources
            SET kind = 'bot', username = ?, health = 'healthy', last_error = NULL, updated_at = ?
          WHERE id = ?`,
        username,
        now,
        existing.id,
      );
    }
    return { ...existing, kind: 'bot', username, health: 'healthy' };
  }
  const title =
    username.toLowerCase() === DEFAULT_BOT_USERNAME.toLowerCase()
      ? '优影臻享（机器人）'
      : `${username}（机器人）`;
  const inserted = run(
    `INSERT INTO sources
       (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at, kind)
     VALUES (?, ?, ?, 'healthy', NULL, NULL, ?, ?, 'bot')`,
    channelKey,
    title,
    username,
    now,
    now,
  );
  recordEvent({
    category: 'sources',
    refType: 'source',
    refId: inserted.lastInsertRowid,
    message: `新增机器人来源「${title}」`,
    data: { channelKey, kind: 'bot' },
  });
  return {
    id: inserted.lastInsertRowid,
    channel_key: channelKey,
    kind: 'bot',
    title,
    username,
    health: 'healthy',
  };
}

function findDramaId(parsed: BotCaptionMetadata): number | null {
  const keys = uniqueLimited([parsed.title ?? '', parsed.rawTitle, ...parsed.aliases], 20);
  for (const key of keys) {
    if (!key) continue;
    const row = get<{ id: number }>(
      `SELECT d.id AS id FROM dramas d WHERE lower(trim(d.title)) = lower(trim(?))
       UNION
       SELECT a.drama_id AS id FROM drama_aliases a WHERE lower(trim(a.alias)) = lower(trim(?))
       LIMIT 1`,
      key,
      key,
    );
    if (row) return Number(row.id);
  }
  return null;
}

/**
 * 阵容/导演/类型在 `drama_cast` / `drama_directors` / `drama_genres` 子表里
 * （migration 016/017 把 JSON 列换成了表）：只在子表还是空的时候写入，
 * 机器人文案不得覆盖用户或元数据服务已经写入的值。
 */
function fillDramaChildList(
  table: 'drama_cast' | 'drama_directors' | 'drama_genres',
  column: 'name' | 'genre',
  dramaId: number,
  values: readonly string[],
): void {
  const merged = uniqueLimited(values, 20);
  if (merged.length === 0) return;
  const existing = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE drama_id = ?`,
    dramaId,
  );
  if (Number(existing?.n ?? 0) > 0) return;
  merged.forEach((value, index) => {
    run(
      `INSERT OR IGNORE INTO ${table} (drama_id, ${column}, sort_order) VALUES (?, ?, ?)`,
      dramaId,
      value,
      index,
    );
  });
}

/** 只填空列：机器人元数据不得覆盖用户/元数据服务已写入的值。 */
function mergeDramaMetadata(dramaId: number, parsed: BotCaptionMetadata): void {
  run(
    `UPDATE dramas SET
       year = COALESCE(year, ?),
       region = COALESCE(region, ?),
       synopsis = COALESCE(synopsis, ?),
       first_air_date = COALESCE(first_air_date, ?),
       updated_at = ?
     WHERE id = ?`,
    parsed.year,
    parsed.region,
    parsed.synopsis,
    normalizeAirDate(parsed.premiere),
    nowIso(),
    dramaId,
  );
  fillDramaChildList('drama_cast', 'name', dramaId, splitValues(parsed.cast));
  fillDramaChildList('drama_directors', 'name', dramaId, splitValues(parsed.director));
  fillDramaChildList('drama_genres', 'genre', dramaId, splitValues(parsed.genre));
}

function mergeAliases(dramaId: number, aliases: readonly string[]): void {
  if (aliases.length === 0) return;
  const existing = dramaAliases(dramaId);
  const merged = uniqueLimited([...existing, ...aliases], MAX_ALIASES);
  if (merged.length === existing.length && merged.every((value, index) => value === existing[index])) {
    return;
  }
  replaceDramaAliases(dramaId, merged);
}

export interface BotImportResult {
  dramaId: number;
  episodeId: number;
  candidateId: number;
  duplicate: boolean;
}

interface CandidateKey {
  id: number;
}

/**
 * 导入一条机器人资源：建/复用剧 → 建集 → 建机器人订阅 → upsert 候选。
 *
 * 不在这里建下载任务：`POST /api/candidates/:id/download` 才是唯一入口（与手动
 * 下载同一条闸门：可用性、verdict、体积下限、幂等键）。重复导入返回
 * `duplicate: true`（冲突键 `(subscription_id, message_key, attachment_key)`）。
 */
export async function importBotResource(input: {
  token: string;
  dramaId?: number | null;
  episode?: number | null;
}): Promise<BotImportResult> {
  const settings = getSettings();
  assertBotEnabled(settings);
  const resource = await resolveBotResource(input.token);
  const parsed = parseBotCaption(resource.caption);
  const episodeNumber = Math.trunc(Number(input.episode ?? parsed.episode ?? 1));
  if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > 9_999) {
    throw errors.badRequest('集号必须是 1–9999 的整数');
  }

  let dramaId: number | null = input.dramaId ?? null;
  if (dramaId !== null) {
    const row = get<{ id: number }>('SELECT id FROM dramas WHERE id = ?', dramaId);
    if (!row) throw errors.notFound('指定的剧集不存在');
  } else {
    dramaId = findDramaId(parsed);
  }

  let createdDrama = false;
  if (dramaId === null) {
    const drama = createDrama({
      title: parsed.title ?? parsed.rawTitle ?? '未命名机器人资源',
      aliases: parsed.aliases,
      year: parsed.year,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    dramaId = drama.id;
    createdDrama = true;
  }

  mergeDramaMetadata(dramaId, parsed);
  mergeAliases(dramaId, parsed.aliases);

  const source = ensureBotSource(settings);
  const episodeId = ensureEpisode(dramaId, 1, episodeNumber, null);
  // 每部剧一条机器人订阅（`kind='bot'`、`enabled=0`）：候选的 `subscription_id`
  // 归属（下载队列按订阅取 size floor / 幂等键）。调度不会扫描它（`enabled=0`
  // + `kind <> 'bot'`），扫描来源也会 409。`UNIQUE(drama_id, source_id)` 保证幂等。
  const subscriptionId = ensureBotSubscription({
    dramaId,
    sourceId: source.id,
    timezone: settings.timezone,
  });

  const messageKey = resource.messageKey;
  const attachmentKey = resource.attachmentKey;
  const now = nowIso();
  const messageLink = `https://t.me/${source.username ?? botUsernameOf(settings)}?start=${resource.token}`;
  const existing = get<CandidateKey>(
    `SELECT id FROM candidates
      WHERE subscription_id = ? AND message_key = ? AND attachment_key = ?`,
    subscriptionId,
    messageKey,
    attachmentKey,
  );

  // 机器人资源自带的 caption/文件名就是这一条资源的现场证据：复用 bind 的
  // tv → variety → movie 阶梯判类型（判不出保持 unknown，绝无「没有集号就当
  // 电影」的本地兜底）。CAS 只在仍是 'unknown' 时落库，用户/元数据已定的类型
  // 不会被一次导入覆盖；`now` 复用本函数的时间戳，同一事务内时间一致。
  const inferredMediaType = inferMediaTypeFromResource({
    caption: resource.caption,
    fileName: resource.fileName,
    title: parsed.title,
    aliases: parsed.aliases,
    year: parsed.year,
  });
  if (inferredMediaType !== null) {
    const changed = run(
      `UPDATE dramas SET media_type = ?, updated_at = ? WHERE id = ? AND media_type = 'unknown'`,
      inferredMediaType,
      now,
      dramaId,
    );
    if (changed.changes > 0) {
      recordEvent({
        category: 'metadata',
        refType: 'drama',
        refId: dramaId,
        message: `机器人资源类型已判定为${
          inferredMediaType === 'movie'
            ? '电影'
            : inferredMediaType === 'variety'
              ? '综艺'
              : '电视剧'
        }`,
        data: {
          dramaId,
          inferredMediaType,
          duplicate: Boolean(existing),
          createdDrama,
        },
      });
    }
  }

  let candidateId: number;
  if (existing) {
    run(
      `UPDATE candidates SET
         drama_id = ?, message_link = ?, raw_text = ?, size_bytes = ?, attachment_name = ?,
         verdict = 'matched', reason = ?, review_state = 'confirmed',
         season_number = 1, episode_number = ?, parsed_season = 1, parsed_episode = ?,
         updated_at = ?
       WHERE id = ?`,
      dramaId,
      messageLink,
      resource.caption,
      resource.sizeBytes,
      resource.fileName,
      '机器人查询导入',
      episodeNumber,
      episodeNumber,
      now,
      existing.id,
    );
    candidateId = Number(existing.id);
  } else {
    const inserted = run(
      // 分辨率/时长/编码（migration 032）在这一路上没有实测来源：机器人搜索结果只
      // 有文件大小，没有 document 属性 → 四列显式写 NULL，让"没有实测"这件事在库里
      // 可见（而不是留下一堆不知道是不是真值的空）。已有的 UPDATE 分支不动它，
      // 这样同一条候选之后被真实扫描补写的分辨率不会被一次重导入擦掉。
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          quality, size_bytes, width, height, duration_seconds, video_codec,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, parsed_season, parsed_episode, parsed_quality,
          parsed_collection, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?, ?, 'matched', ?, 'confirmed', 1, ?, 1, ?, NULL, 0, ?, ?)`,
      subscriptionId,
      source.id,
      dramaId,
      messageKey,
      messageLink,
      resource.caption,
      resource.sizeBytes,
      attachmentKey,
      resource.fileName,
      '机器人查询导入',
      episodeNumber,
      episodeNumber,
      now,
      now,
    );
    candidateId = inserted.lastInsertRowid;
  }

  recordEvent({
    category: 'bot',
    refType: 'candidate',
    refId: candidateId,
    message: createdDrama
      ? `机器人资源已建剧「${parsed.title ?? messageKey}」并导入第 ${episodeNumber} 集`
      : `机器人资源已导入「${parsed.title ?? messageKey}」第 ${episodeNumber} 集`,
    data: {
      dramaId,
      episodeId,
      candidateId,
      token: maskToken(resource.token),
      duplicate: Boolean(existing),
      createdDrama,
      fileName: resource.fileName,
      sizeBytes: resource.sizeBytes,
    },
  });

  return { dramaId, episodeId, candidateId, duplicate: Boolean(existing) };
}

/* ------------------------------------------------------------------ 状态 */

function safeBotUsername(raw: string): string {
  try {
    return normalizeBotUsername(raw);
  } catch {
    return String(raw ?? '').trim().replace(/^@+/, '');
  }
}

/** 只读状态：不因为 bot 关闭或会话未就绪而抛错（UI 需要它来决定入口）。 */
export async function botStatus(): Promise<BotStatus> {
  const settings = getSettings();
  let sessionReady = false;
  try {
    const status = await loadTelegramStatus();
    sessionReady = status.state === 'ready';
  } catch {
    sessionReady = false;
  }
  const cached = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM bot_queries WHERE expires_at > ?',
    nowIso(),
  );
  return {
    enabled: settings.botQueryEnabled,
    sessionReady,
    botUsername: safeBotUsername(settings.botQueryUsername),
    cachedQueries: Number(cached?.n ?? 0),
  };
}

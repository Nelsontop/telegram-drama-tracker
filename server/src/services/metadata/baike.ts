/**
 * 百度百科 provider (task-24): real Chromium only (plain HTTP is always 403),
 * strict rate limit, per-lemma max 2 attempts, 24h circuit breaker on captcha.
 *
 * Parsing follows the 2026 React DOM observed by the feasibility probe
 * (docs/implementation/metadata-feasibility.md §2.2):
 *   <dl class="basicInfoBlock_*"><dt class="basicInfoItem_*">集&nbsp;&nbsp;数</dt><dd>40 集</dd>…
 * with an embedded-JSON fallback for pages whose infoBox is not rendered.
 */

import { getMetadataDeps, metadataUsesProxy } from './deps.ts';
import {
  BAIKE_BREAKER_MS,
  BAIKE_MAX_ATTEMPTS,
  BAIKE_MIN_INTERVAL_MS,
  NAVIGATION_TIMEOUT_MS,
  type RawMetadataHit,
} from './types.ts';

export interface BaikeParseResult {
  captcha: boolean;
  matchedTitle: string | null;
  totalEpisodes: number | null;
  season: number | null;
  firstAirDate: string | null;
  /** task-35: tv/movie/variety classification from 类型/标题/描述 (null = undetermined). */
  mediaType: 'tv' | 'variety' | 'movie' | null;
  /** task-32 extra metadata (null/empty when the page does not expose it). */
  synopsis: string | null;
  cast: string[];
  directors: string[];
  genres: string[];
  region: string | null;
  language: string | null;
  episodeRuntime: string | null;
  posterUrl: string | null;
  sourceUrl: string | null;
  ambiguous: boolean;
  note: string | null;
}

/**
 * Diagnostics: whether the real Chromium path goes through
 * `TELEGRAM_PROXY_SERVER` (proxy) or connects directly. Exposed for refresh
 * logs and real-network verification evidence.
 */
export function baikeUsesProxy(): boolean {
  return metadataUsesProxy();
}

export interface BaikeFetchResult {
  hit: RawMetadataHit | null;
  captcha: boolean;
  breakerOpen: boolean;
  attempts: number;
  status: number | null;
  durationMs: number;
  note: string | null;
}

const CAPTCHA_PATTERN = /百度安全验证/;
const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function cnNumber(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  let value = 0;
  let current = 0;
  for (const char of raw) {
    const digit = CN_DIGITS[char];
    if (digit !== undefined) {
      current = digit;
      continue;
    }
    if (char === '十') {
      value += (current === 0 ? 1 : current) * 10;
      current = 0;
      continue;
    }
    return null;
  }
  return value + current;
}

/** Strip tags/entities and collapse whitespace (incl. NBSP/full-width spaces). */
export function stripBaikeText(fragment: string): string {
  return fragment
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .trim();
}

function normalizeKey(raw: string): string {
  return stripBaikeText(raw).replace(/[\s\u00a0\u3000]+/g, '');
}

function parseEpisodeCount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const normalized = stripBaikeText(raw);
  const match = /(\d{1,4})\s*集/.exec(normalized) ?? /^\s*(\d{1,4})\s*$/.exec(normalized);
  if (!match) return null;
  const value = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(value) && value > 0 && value <= 9999 ? value : null;
}

function parseFirstAirDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = stripBaikeText(raw);
  const cn = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(normalized);
  if (cn) {
    return `${cn[1]}-${String(Number(cn[2])).padStart(2, '0')}-${String(Number(cn[3])).padStart(2, '0')}`;
  }
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(normalized);
  if (iso) {
    return `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}-${String(Number(iso[3])).padStart(2, '0')}`;
  }
  return null;
}

function parseSeason(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = /第\s*([0-9一二三四五六七八九十两]{1,3})\s*季/.exec(raw);
  if (!match) return null;
  return cnNumber(match[1] ?? '');
}

const TV_MEDIA_PATTERN = /电视剧|网络剧|连续剧|剧集|电视连续剧|季播|分集/;
const MOVIE_MEDIA_PATTERN = /电影|影片|院线|大电影|上映/;
const SEASON_PATTERN = /第\s*[0-9一二三四五六七八九十两]{1,2}\s*季/;
/** variety plan §4: 综艺类关键词（优先于同页 季播/分集 等 tv 弱信号）。 */
const VARIETY_MEDIA_PATTERN = /综艺|真人秀|脱口秀|选秀|访谈|晚会/;

/**
 * task-35: classify tv/movie/variety from infoBox「类型」/标题/描述/首播时间 hints.
 * A variety signal wins over the weaker tv/movie signals on the same page (a
 * variety page may also mention 季播/分集), and never counts as a conflict.
 * Conflicting tv+movie signals otherwise return null + `conflict` (caller marks
 * the suggestion ambiguous); a page with no signal also returns null but is NOT
 * ambiguous, so unrelated high-confidence fields (episodes/poster) still apply.
 */
function classifyMediaType(sources: (string | null | undefined)[]): {
  mediaType: 'tv' | 'variety' | 'movie' | null;
  conflict: boolean;
} {
  const text = sources.filter((value): value is string => Boolean(value)).join(' ');
  if (VARIETY_MEDIA_PATTERN.test(text)) return { mediaType: 'variety', conflict: false };
  const tv = TV_MEDIA_PATTERN.test(text) || SEASON_PATTERN.test(text);
  const movie = MOVIE_MEDIA_PATTERN.test(text);
  if (tv && movie) return { mediaType: null, conflict: true };
  if (tv) return { mediaType: 'tv', conflict: false };
  if (movie) return { mediaType: 'movie', conflict: false };
  return { mediaType: null, conflict: false };
}

function extractDescription(html: string): string | null {
  const meta =
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,500})["']/i.exec(html) ??
    /<meta[^>]+content=["']([^"']{1,500})["'][^>]+name=["']description["']/i.exec(html);
  if (!meta?.[1]) return null;
  const text = cleanReferenceMarkers(stripBaikeText(meta[1]));
  return text === '' ? null : text.slice(0, 500);
}

/** Remove 「[1]」「[来源请求]」reference markers and extra whitespace. */
function cleanReferenceMarkers(value: string): string {
  return value
    .replace(/\[\s*(?:\d+|[^\]]{0,16}?)\s*\]/g, ' ')
    .replace(/（[^）]{0,16}(?:来源|编辑|引用)[^）]{0,16}）/g, ' ')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .trim();
}

/** 「张三、李四，王五」→ deduped string array (max 20). */
function parseNameList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const cleaned = cleanReferenceMarkers(stripBaikeText(raw));
  if (cleaned === '') return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of cleaned.split(/[、，,;；/／|]+/)) {
    const value = part.trim();
    const key = value.toLowerCase();
    if (value === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
    if (result.length >= 20) break;
  }
  return result;
}

function parseOptionalText(raw: string | null | undefined, maxLength = 64): string | null {
  if (!raw) return null;
  const cleaned = cleanReferenceMarkers(stripBaikeText(raw));
  if (cleaned === '') return null;
  return cleaned.slice(0, maxLength);
}

/** Generic site logo/favicon must never become the drama poster. */
function isGenericBaikeLogo(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    /baike\.(?:png|jpe?g|webp|svg)/.test(lower) ||
    /favicon/.test(lower) ||
    /\/logo[_./-]/.test(lower) ||
    /logo\.(?:png|jpe?g|webp|svg)/.test(lower) ||
    /baikebcs\.bdimg\.com\/(?:baike-front-resources|static\/common)/.test(lower)
  );
}

function truncateSynopsis(text: string, maxLength = 500): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

/**
 * 「剧情简介」section: prefer the following <p> paragraphs, fall back to the
 * embedded JSON payload. Always tag-stripped, reference-cleaned and ≤500 chars.
 */
function extractSynopsis(html: string): string | null {
  let headingEnd = -1;
  const headingPattern = /<h[1-4]\b[^>]*>([\s\S]{0,300}?)<\/h[1-4]>/gi;
  let heading = headingPattern.exec(html);
  while (heading) {
    if (stripBaikeText(heading[1] ?? '').includes('剧情简介')) {
      headingEnd = (heading.index ?? 0) + heading[0].length;
      break;
    }
    heading = headingPattern.exec(html);
  }
  if (headingEnd >= 0) {
    const rest = html.slice(headingEnd);
    const next = /<h[1-4]\b[^>]*>/i.exec(rest);
    const segment = next ? rest.slice(0, next.index) : rest.slice(0, 20_000);
    const paragraphs = [...segment.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((match) => stripBaikeText(match[1] ?? ''))
      .map((value) => cleanReferenceMarkers(value))
      .filter((value) => value.length >= 8);
    const text = paragraphs.length > 0 ? paragraphs.join(' ') : cleanReferenceMarkers(stripBaikeText(segment));
    if (text.length >= 8) return truncateSynopsis(text);
  }
  const embedded = /"title"\s*:\s*"(?:剧情简介|内容简介)"\s*,\s*"value"\s*:\s*"([\s\S]{1,4000}?)"\s*[,}]/.exec(
    html,
  );
  if (embedded?.[1]) {
    const text = cleanReferenceMarkers(
      embedded[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
    );
    if (text.length >= 8) return truncateSynopsis(text);
  }
  return null;
}

interface InfoPair {
  key: string;
  value: string;
}

function extractInfoPairs(html: string): InfoPair[] {
  const pairs: InfoPair[] = [];
  // task-45: real 2026 DOM puts long <dd> bodies (e.g. 主演 credits with many
  // <a>/<sup> nodes ≈2656 chars) in the infoBox. The old {0,500} cap made the whole
  // dt/dd match fail → cast silently empty. The cap is raised to 4096 so long
  // values parse; the lazy match still stops at the first </dd>, so it never
  // swallows a following dt/dd pair.
  const dtDd = /<dt\b[^>]*>([\s\S]{0,200}?)<\/dt>\s*<dd\b[^>]*>([\s\S]{0,4096}?)<\/dd>/gi;
  let match = dtDd.exec(html);
  while (match) {
    const key = normalizeKey(match[1] ?? '');
    if (key !== '') pairs.push({ key, value: stripBaikeText(match[2] ?? '') });
    match = dtDd.exec(html);
  }
  const embedded = /"title"\s*:\s*"([^"]{1,30})"\s*,\s*"value"\s*:\s*"([^"]{1,160})"/g;
  let jsonMatch = embedded.exec(html);
  while (jsonMatch) {
    pairs.push({ key: normalizeKey(jsonMatch[1] ?? ''), value: stripBaikeText(jsonMatch[2] ?? '') });
    jsonMatch = embedded.exec(html);
  }
  return pairs;
}

function extractTitle(html: string): string | null {
  const og = /<meta[^>]+property="og:title"[^>]+content="([^"]{1,120})"/i.exec(html);
  if (og?.[1]) return stripBaikeText(og[1]);
  const title = /<title[^>]*>([\s\S]{0,160}?)<\/title>/i.exec(html);
  if (title?.[1]) {
    return stripBaikeText(title[1])
      .replace(/[_\-|]\s*百度百科.*$/, '')
      .replace(/百度百科.*$/, '')
      .trim();
  }
  return null;
}

function extractPosterUrl(html: string): string | null {
  const og = /<meta[^>]+property="og:image"[^>]+content="([^"]{1,500})"/i.exec(html);
  if (og?.[1] && /^https?:/.test(og[1]) && !isGenericBaikeLogo(og[1])) return og[1];
  const img = /<img[^>]+src="(https?:[^"]*(?:bkimg|baidu)[^"]*)"/i.exec(html);
  if (img?.[1] && !isGenericBaikeLogo(img[1])) return img[1];
  return null;
}

/** Pure parser: HTML → fields (exported for fixtures/unit tests). */
export function parseBaikeHtml(html: string, sourceUrl: string | null = null): BaikeParseResult {
  const captcha = CAPTCHA_PATTERN.test(html) || /安全验证/.test(html) && html.length < 5_000;
  if (captcha || html.trim() === '') {
    return {
      captcha: true,
      matchedTitle: null,
      totalEpisodes: null,
      season: null,
      firstAirDate: null,
      mediaType: null,
      synopsis: null,
      cast: [],
      directors: [],
      genres: [],
      region: null,
      language: null,
      episodeRuntime: null,
      posterUrl: null,
      sourceUrl,
      ambiguous: false,
      note: '百度百科返回验证码/空页面（已熔断，不重试）',
    };
  }
  const pairs = extractInfoPairs(html);
  const findPair = (keys: string[]): string | null => {
    for (const pair of pairs) {
      if (keys.includes(pair.key)) return pair.value;
    }
    return null;
  };
  const title = extractTitle(html);
  const episodesValue = findPair(['集数', '集數']);
  const totalEpisodes = parseEpisodeCount(episodesValue);
  const rawAirDate = findPair(['首播时间', '首播日期', '播出时间', '上映时间', '首播']);
  const firstAirDate = parseFirstAirDate(rawAirDate);
  const season = parseSeason(title);
  const synopsis = extractSynopsis(html);
  // task-45: 2026 百科 uses「作品类型」for genre chips (e.g. 古装、传奇); keep the
  // old aliases as fallbacks. It also feeds the tv/movie classification signal.
  const typeText = findPair(['类型', '作品类型', '题材', '剧集类型', '影片类型']);
  const description = extractDescription(html);
  const classification = classifyMediaType([typeText, title, description, synopsis, rawAirDate]);
  const titleAmbiguous = /个同名词条|同名页|消歧义/.test(html) && totalEpisodes === null;
  const ambiguous = titleAmbiguous || classification.conflict;
  const notes: string[] = [];
  if (totalEpisodes === null) notes.push('infoBox/嵌入 JSON 中未找到集数');
  if (episodesValue && !totalEpisodes) notes.push(`集数字段无法解析：${episodesValue.slice(0, 40)}`);
  if (rawAirDate && !firstAirDate) {
    notes.push(`首播时间字段无法归一为 YYYY-MM-DD：${rawAirDate.slice(0, 40)}`);
  }
  if (classification.conflict) notes.push('媒体类型信号冲突（同时出现电视剧/电影），需人工确认');
  return {
    captcha: false,
    matchedTitle: title,
    totalEpisodes,
    season,
    firstAirDate,
    mediaType: classification.mediaType,
    synopsis,
    cast: parseNameList(findPair(['主演', '主要演员', '演员表'])),
    directors: parseNameList(findPair(['导演', '导演组', '执导'])),
    genres: parseNameList(findPair(['类型', '作品类型', '题材', '剧集类型'])),
    region: parseOptionalText(
      findPair(['制片国家/地区', '制片地区', '国家地区', '国家/地区', '地区']),
    ),
    language: parseOptionalText(findPair(['语言', '对白语言', '语言版本'])),
    episodeRuntime: parseOptionalText(findPair(['单集片长', '单集时长', '每集时长', '片长', '每集长度'])),
    posterUrl: extractPosterUrl(html),
    sourceUrl,
    ambiguous,
    note: notes.length > 0 ? notes.join('；') : null,
  };
}

/* ---------------------------------------------------------------- runtime */

let lastRequestAtMs = 0;
let breakerUntilMs: number | null = null;

export function baikeBreakerUntil(): number | null {
  return breakerUntilMs;
}

export function baikeBreakerOpen(nowMs = getMetadataDeps().now().getTime()): boolean {
  return breakerUntilMs !== null && breakerUntilMs > nowMs;
}

export function resetBaikeRuntimeForTests(): void {
  lastRequestAtMs = 0;
  breakerUntilMs = null;
}

async function waitBaikeGap(): Promise<void> {
  const deps = getMetadataDeps();
  const now = deps.now().getTime();
  const waitMs = BAIKE_MIN_INTERVAL_MS - (now - lastRequestAtMs);
  if (lastRequestAtMs > 0 && waitMs > 0) await deps.sleep(waitMs);
}

function buildHit(parsed: BaikeParseResult, query: string): RawMetadataHit | null {
  const hasAnyValue =
    parsed.totalEpisodes !== null ||
    parsed.posterUrl !== null ||
    parsed.synopsis !== null ||
    parsed.cast.length > 0 ||
    parsed.directors.length > 0 ||
    parsed.genres.length > 0 ||
    parsed.region !== null ||
    parsed.language !== null ||
    parsed.episodeRuntime !== null;
  if (!hasAnyValue) return null;
  const sourceUrl = parsed.sourceUrl ?? baikeItemUrl(query);
  return {
    provider: 'baike',
    providerItemId: /item\/([^/?#]+)/.exec(sourceUrl)?.[1] ?? null,
    matchedTitle: parsed.matchedTitle ?? query,
    totalEpisodes: parsed.totalEpisodes,
    season: parsed.season,
    firstAirDate: parsed.firstAirDate,
    mediaType: parsed.mediaType,
    synopsis: parsed.synopsis,
    cast: parsed.cast,
    directors: parsed.directors,
    genres: parsed.genres,
    region: parsed.region,
    language: parsed.language,
    episodeRuntime: parsed.episodeRuntime,
    posterUrl: parsed.posterUrl,
    sourceUrl,
    ambiguous: parsed.ambiguous,
    note: parsed.note,
  };
}

export function baikeItemUrl(query: string): string {
  return `https://baike.baidu.com/item/${encodeURIComponent(query)}`;
}

export interface BaikeFetchOptions {
  /** Absolute epoch ms deadline for the whole provider attempt sequence. */
  deadlineMs?: number;
}

/**
 * Fetches 百度百科 through the real-Chromium loader. Enforces the per-lemma
 * attempt limit, ≥5s spacing, 10s navigation timeout and the captcha breaker.
 */
export async function fetchBaikeMetadata(
  query: string,
  options: BaikeFetchOptions = {},
): Promise<BaikeFetchResult> {
  const deps = getMetadataDeps();
  const startedAt = deps.now().getTime();
  const deadlineMs = options.deadlineMs ?? startedAt + NAVIGATION_TIMEOUT_MS;
  // Diagnostic only (never logs addresses/credentials): if production reports a
  // 403/infoBox-less page, confirm the deployed process injects
  // TELEGRAM_PROXY_SERVER so the launch goes through the proxy instead of direct.
  deps.logger({
    provider: 'baike',
    event: 'proxy',
    message: baikeUsesProxy() ? 'proxy' : 'direct',
  });

  if (baikeBreakerOpen(startedAt)) {
    return {
      hit: null,
      captcha: false,
      breakerOpen: true,
      attempts: 0,
      status: null,
      durationMs: 0,
      note: '百科 provider 处于 24h 熔断期（上次触发验证码/403）',
    };
  }

  let attempts = 0;
  let lastStatus: number | null = null;
  let best: RawMetadataHit | null = null;
  let lastNote: string | null = null;
  let captcha = false;

  while (attempts < BAIKE_MAX_ATTEMPTS) {
    const now = deps.now().getTime();
    const remaining = deadlineMs - now;
    if (remaining < 1_500) break;
    attempts += 1;
    await waitBaikeGap();
    lastRequestAtMs = deps.now().getTime();
    const timeoutMs = Math.min(NAVIGATION_TIMEOUT_MS, Math.max(1_000, deadlineMs - lastRequestAtMs));
    try {
      const result = await deps.baikeLoader(baikeItemUrl(query), { timeoutMs });
      lastStatus = result.status;
      if (result.status === 403 || CAPTCHA_PATTERN.test(result.html)) {
        captcha = true;
        breakerUntilMs = deps.now().getTime() + BAIKE_BREAKER_MS;
        deps.logger({ provider: 'baike', event: 'captcha', captcha: true, message: '熔断 24h' });
        lastNote = '百科触发验证码/403，已熔断 24 小时';
        break;
      }
      const parsed = parseBaikeHtml(result.html, result.finalUrl || baikeItemUrl(query));
      if (parsed.captcha) {
        captcha = true;
        breakerUntilMs = deps.now().getTime() + BAIKE_BREAKER_MS;
        lastNote = '百科返回安全验证页，已熔断 24 小时';
        break;
      }
      const hit = buildHit(parsed, query);
      if (hit) best = hit;
      lastNote = parsed.note;
      if (hit && hit.totalEpisodes !== null) break;
    } catch (error) {
      lastNote = `百科读取失败：${(error as Error).message}`;
    }
    if (attempts >= BAIKE_MAX_ATTEMPTS) break;
  }

  const durationMs = deps.now().getTime() - startedAt;
  deps.logger({
    provider: 'baike',
    event: best ? 'hit' : captcha ? 'captcha' : 'miss',
    durationMs,
    captcha,
  });
  return {
    hit: best,
    captcha,
    breakerOpen: breakerUntilMs !== null,
    attempts,
    status: lastStatus,
    durationMs,
    note: lastNote,
  };
}

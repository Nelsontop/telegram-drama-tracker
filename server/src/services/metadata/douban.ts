/**
 * 豆瓣 provider (task-24): `subject_suggest` JSON is the reliable fallback
 * (4/4 hits, 100–350ms per the feasibility report §2.5). Subject-page parsing is
 * used only when suggest omits the episode count.
 *
 * Rate limit: ≥1s between douban requests; empty array may be transient throttle
 * → one retry after 1s. Posters need `Referer: https://movie.douban.com/`.
 */

import { getMetadataDeps } from './deps.ts';
import { DOUBAN_MIN_INTERVAL_MS, DOUBAN_REFERER, DESKTOP_USER_AGENT, type RawMetadataHit } from './types.ts';

export interface DoubanSuggestItem {
  id?: string;
  title?: string;
  subTitle?: string;
  year?: string;
  episode?: string | number;
  img?: string;
  type?: string;
  /** task-35: finer-grained hint used for tv/movie classification when present. */
  sub_type?: string;
}

export interface DoubanParseResult {
  matchedTitle: string | null;
  providerItemId: string | null;
  totalEpisodes: number | null;
  season: number | null;
  firstAirDate: string | null;
  /** task-35: tv/movie/variety classification (null when the item has no safe hint). */
  mediaType: 'tv' | 'variety' | 'movie' | null;
  posterUrl: string | null;
  ambiguous: boolean;
  note: string | null;
}

const CN_DIGITS: Record<string, number> = {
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
  十: 10,
};

function parseSeasonFromTitle(title: string): number | null {
  const match = /第\s*([0-9一二三四五六七八九十两]{1,3})\s*季/.exec(title);
  if (!match) return null;
  const raw = match[1] ?? '';
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return CN_DIGITS[raw] ?? null;
}

function normalizeTitle(raw: string): string {
  return raw.normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase();
}

function parseEpisodeNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 && raw <= 9999 ? Math.trunc(raw) : null;
  }
  if (typeof raw !== 'string') return null;
  const match = /(\d{1,4})/.exec(raw);
  if (!match) return null;
  const value = Number.parseInt(match[1] ?? '', 10);
  return value > 0 && value <= 9999 ? value : null;
}

function itemTitle(item: DoubanSuggestItem): string {
  const sub = (item.subTitle ?? '').trim();
  const main = (item.title ?? '').trim();
  if (sub !== '' && sub !== main && !main.includes(sub)) return `${main} ${sub}`.trim();
  return main || sub;
}

/** variety plan §4: 综艺类关键词（优先于 tv/movie 信号）。 */
const VARIETY_MEDIA_PATTERN = /综艺|真人秀|脱口秀|选秀|访谈|晚会/;

/**
 * task-35: conservative tv/movie/variety hint. `sub_type` is authoritative when
 * present; otherwise only unambiguous title markers count (the generic
 * `type:'movie'` field is ignored because douban also uses it for TV entries).
 */
function classifyDoubanMediaType(
  item: DoubanSuggestItem,
  title: string,
): 'tv' | 'variety' | 'movie' | null {
  const subTypeRaw = item.sub_type ?? '';
  const subType = subTypeRaw.toLowerCase();
  if (subType !== '') {
    if (VARIETY_MEDIA_PATTERN.test(subTypeRaw)) return 'variety';
    if (/movie|film|电影/.test(subType)) return 'movie';
    if (/tv|series|剧/.test(subType)) return 'tv';
  }
  const text = `${title} ${item.subTitle ?? ''}`;
  if (VARIETY_MEDIA_PATTERN.test(text)) return 'variety';
  if (/电影|影片|剧场版/.test(text)) return 'movie';
  if (/电视剧|网络剧|连续剧|第\s*[0-9一二三四五六七八九十]{1,2}\s*季/.test(text)) return 'tv';
  return null;
}

/** Pure parser for `j/subject_suggest` JSON (exported for fixtures/unit tests). */
export function parseDoubanSuggest(
  jsonText: string,
  query: string,
): { hit: RawMetadataHit | null; empty: boolean; candidates: number; note: string | null } {
  let items: DoubanSuggestItem[];
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!Array.isArray(parsed)) return { hit: null, empty: true, candidates: 0, note: '豆瓣返回非数组' };
    items = parsed as DoubanSuggestItem[];
  } catch {
    return { hit: null, empty: true, candidates: 0, note: '豆瓣返回非法 JSON' };
  }
  if (items.length === 0) return { hit: null, empty: true, candidates: 0, note: '豆瓣返回空数组（可能瞬时限流）' };

  const queryNorm = normalizeTitle(query);
  const scored = items.map((item) => {
    const title = itemTitle(item);
    const titleNorm = normalizeTitle(title);
    const exact = titleNorm === queryNorm;
    const contains = titleNorm.includes(queryNorm) || queryNorm.includes(titleNorm);
    return { item, title, exact, contains };
  });
  const exactMatches = scored.filter((entry) => entry.exact);
  const containsMatches = scored.filter((entry) => entry.contains);
  const pool = exactMatches.length > 0 ? exactMatches : containsMatches;
  if (pool.length === 0) {
    return { hit: null, empty: false, candidates: items.length, note: '豆瓣无标题匹配结果' };
  }
  // Prefer entries that actually carry an episode count.
  const withEpisodes = pool.filter((entry) => parseEpisodeNumber(entry.item.episode) !== null);
  const chosen = (withEpisodes.length > 0 ? withEpisodes : pool)[0];
  if (!chosen) return { hit: null, empty: false, candidates: items.length, note: null };
  const ambiguous = pool.length > 1 || (chosen.contains && !chosen.exact);
  const result: DoubanParseResult = {
    matchedTitle: chosen.title,
    providerItemId: chosen.item.id ?? null,
    totalEpisodes: parseEpisodeNumber(chosen.item.episode),
    season: parseSeasonFromTitle(chosen.title),
    firstAirDate: chosen.item.year ? `${chosen.item.year}-01-01` : null,
    mediaType: classifyDoubanMediaType(chosen.item, chosen.title),
    posterUrl: chosen.item.img ?? null,
    ambiguous,
    note:
      pool.length > 1
        ? `豆瓣命中 ${pool.length} 个同名/同剧条目（可能多季），需人工确认`
        : chosen.contains && !chosen.exact
          ? '豆瓣为包含匹配，建议人工确认'
          : null,
  };
  return { hit: toRawHit(result), empty: false, candidates: items.length, note: result.note };
}

function toRawHit(parsed: DoubanParseResult): RawMetadataHit | null {
  if (parsed.totalEpisodes === null && parsed.posterUrl === null) return null;
  return {
    provider: 'douban',
    providerItemId: parsed.providerItemId,
    matchedTitle: parsed.matchedTitle ?? '',
    totalEpisodes: parsed.totalEpisodes,
    season: parsed.season,
    firstAirDate: parsed.firstAirDate,
    mediaType: parsed.mediaType,
    posterUrl: parsed.posterUrl,
    sourceUrl: parsed.providerItemId
      ? `https://movie.douban.com/subject/${parsed.providerItemId}/`
      : 'https://movie.douban.com/',
    ambiguous: parsed.ambiguous,
    note: parsed.note,
  };
}

/** Extract 集数 from a douban subject page when suggest omitted it. */
export function parseDoubanSubjectEpisodes(html: string): number | null {
  const match =
    /集\s*数[\s\S]{0,120}?(\d{1,4})\s*集?/.exec(html) ??
    /"episode_count"\s*:\s*"?(\d{1,4})"?/.exec(html);
  if (!match) return null;
  const value = Number.parseInt(match[1] ?? '', 10);
  return value > 0 && value <= 9999 ? value : null;
}

/* ---------------------------------------------------------------- runtime */

let lastRequestAtMs = 0;

export function resetDoubanRuntimeForTests(): void {
  lastRequestAtMs = 0;
}

async function waitDoubanGap(): Promise<void> {
  const deps = getMetadataDeps();
  const now = deps.now().getTime();
  const waitMs = DOUBAN_MIN_INTERVAL_MS - (now - lastRequestAtMs);
  if (lastRequestAtMs > 0 && waitMs > 0) await deps.sleep(waitMs);
}

export function doubanSuggestUrl(query: string): string {
  return `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`;
}

export interface DoubanFetchOptions {
  deadlineMs?: number;
}

export interface DoubanFetchResult {
  hit: RawMetadataHit | null;
  status: number | null;
  durationMs: number;
  requests: number;
  note: string | null;
}

/** Serial, ≥1s-spaced douban lookup with one retry for transient empty arrays. */
export async function fetchDoubanMetadata(
  query: string,
  options: DoubanFetchOptions = {},
): Promise<DoubanFetchResult> {
  const deps = getMetadataDeps();
  const startedAt = deps.now().getTime();
  const deadlineMs = options.deadlineMs ?? startedAt + 8_000;
  let requests = 0;
  let status: number | null = null;
  let note: string | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (deps.now().getTime() + 500 > deadlineMs) {
      note = '豆瓣查询超出时间预算';
      break;
    }
    await waitDoubanGap();
    lastRequestAtMs = deps.now().getTime();
    requests += 1;
    try {
      const response = await deps.fetcher({
        url: doubanSuggestUrl(query),
        headers: {
          'user-agent': DESKTOP_USER_AGENT,
          referer: DOUBAN_REFERER,
          accept: 'application/json, text/javascript, */*; q=0.01',
        },
        timeoutMs: Math.max(500, Math.min(6_000, deadlineMs - deps.now().getTime())),
      });
      status = response.status;
      if (response.status !== 200) {
        note = `豆瓣 suggest HTTP ${response.status}`;
        break;
      }
      const parsed = parseDoubanSuggest(response.body.toString('utf8'), query);
      if (parsed.hit) {
        // Suggest sometimes lacks 集数 for older entries; try the subject page once.
        if (parsed.hit.totalEpisodes === null && parsed.hit.providerItemId) {
          const subject = await fetchDoubanSubjectEpisodes(parsed.hit.providerItemId, deadlineMs);
          if (subject !== null) parsed.hit.totalEpisodes = subject;
        }
        deps.logger({ provider: 'douban', event: 'hit', durationMs: deps.now().getTime() - startedAt });
        return {
          hit: parsed.hit,
          status,
          durationMs: deps.now().getTime() - startedAt,
          requests,
          note: parsed.note,
        };
      }
      note = parsed.note;
      if (!parsed.empty) break; // real "no match" is not retried
      if (attempt === 0 && deps.now().getTime() + 1_200 < deadlineMs) {
        await deps.sleep(DOUBAN_MIN_INTERVAL_MS);
      }
    } catch (error) {
      note = `豆瓣读取失败：${(error as Error).message}`;
      break;
    }
  }
  deps.logger({ provider: 'douban', event: 'miss', durationMs: deps.now().getTime() - startedAt });
  return { hit: null, status, durationMs: deps.now().getTime() - startedAt, requests, note };
}

async function fetchDoubanSubjectEpisodes(subjectId: string, deadlineMs: number): Promise<number | null> {
  const deps = getMetadataDeps();
  if (deps.now().getTime() + 500 > deadlineMs) return null;
  try {
    const response = await deps.fetcher({
      url: `https://movie.douban.com/subject/${encodeURIComponent(subjectId)}/`,
      headers: {
        'user-agent': DESKTOP_USER_AGENT,
        referer: DOUBAN_REFERER,
        accept: 'text/html',
      },
      timeoutMs: Math.max(500, Math.min(6_000, deadlineMs - deps.now().getTime())),
    });
    if (response.status !== 200) return null;
    return parseDoubanSubjectEpisodes(response.body.toString('utf8'));
  } catch {
    return null;
  }
}

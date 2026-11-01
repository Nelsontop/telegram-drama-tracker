/**
 * Pure text matching for VS03: turns a Telegram message + attachment into a
 * candidate decision (`matched` / `needs_review` / `excluded`) with a
 * human-readable Chinese reason.
 *
 * Design constraints (docs/implementation/api-contract.md §4):
 * - No database, filesystem or adapter access: fully unit-testable and reusable
 *   from the scheduler (VS05).
 * - Rule order: exclude → include → title → episode → collection/season/quality
 *   ambiguity. Excluded wins over everything else.
 * - `needs_review` means "a human must decide"; it never auto-downloads.
 */

export type Quality = '2160p' | '1080p' | '720p' | '480p';

/**
 * Canonical stored/compared quality values. `4K` is an *input alias* only: APIs
 * accept it and normalize to `2160p`, so matcher/QQ/scheduler never see a second
 * spelling in the database.
 */
export const QUALITIES: readonly Quality[] = ['2160p', '1080p', '720p', '480p'];

/** Accepted API input aliases → canonical value (`4K`/`4k`/`2160p` → `2160p`). */
export const QUALITY_INPUT_ALIASES: Readonly<Record<string, Quality>> = {
  '2160p': '2160p',
  '4k': '2160p',
  '1080p': '1080p',
  '720p': '720p',
  '480p': '480p',
};

/** Human-readable accepted values for validation errors (canonical values + aliases). */
export const QUALITY_INPUT_HINT = '2160p（4K）/ 1080p / 720p / 480p';

/** Absolute quality ordering: higher is better (2160p = 4K wins over 1080p). */
export const QUALITY_RANK: Readonly<Record<Quality, number>> = {
  '2160p': 4,
  '1080p': 3,
  '720p': 2,
  '480p': 1,
};

export function qualityRank(quality: string | null): number {
  if (quality === null) return 0;
  return QUALITY_RANK[quality as Quality] ?? 0;
}

/**
 * Preference-aware rank used to choose between several candidates of the same
 * episode. With a preference the order is: the preferred quality first, then
 * strict downgrades (2160p → 1080p → 720p → 480p), then upgrades as a last
 * resort, then unlabelled files. Without a preference the absolute order wins.
 */
export function qualityPreferenceRank(quality: string | null, pref: Quality | null): number {
  const absolute = qualityRank(quality);
  if (absolute === 0) return 0;
  if (pref === null) return absolute;
  const prefAbsolute = QUALITY_RANK[pref];
  // Preferred quality or a downgrade: always above any upgrade.
  if (absolute <= prefAbsolute) return 100 + absolute;
  return absolute;
}

/** Candidate fields the preference ordering needs (kept structural for callers). */
export interface RankableCandidate {
  quality: string | null;
  sizeBytes?: number | null;
  updatedAt?: string | null;
}

/**
 * Candidate ordering: quality preference first, then the largest file (more
 * bitrate/less recompression for the same label), then the newest post.
 */
export function compareCandidatesByPreference(
  left: RankableCandidate,
  right: RankableCandidate,
  pref: Quality | null,
): number {
  const rankDiff =
    qualityPreferenceRank(right.quality, pref) - qualityPreferenceRank(left.quality, pref);
  if (rankDiff !== 0) return rankDiff;
  const leftSize = typeof left.sizeBytes === 'number' && left.sizeBytes > 0 ? left.sizeBytes : -1;
  const rightSize = typeof right.sizeBytes === 'number' && right.sizeBytes > 0 ? right.sizeBytes : -1;
  if (leftSize !== rightSize) return rightSize - leftSize;
  return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
}

/**
 * Normalizes a user/API supplied quality (`4K`, `4k`, `2160p`, full-width forms) to
 * the canonical value; returns `null` for anything else. Routes must reject
 * `null` with 400 instead of storing the raw string.
 */
export function normalizeQuality(raw: unknown): Quality | null {
  if (typeof raw !== 'string') return null;
  const value = normalizeText(raw).trim();
  return QUALITY_INPUT_ALIASES[value] ?? null;
}

export type Verdict = 'matched' | 'needs_review' | 'excluded';

/** Attachments at or above this size are almost certainly multi-episode packs. */
export const COLLECTION_SIZE_BYTES = 4 * 1024 * 1024 * 1024;

export interface EpisodeRange {
  from: number;
  to: number;
}

export interface ParsedInfo {
  /** Season detected in the text; `null` when the message does not say. */
  season: number | null;
  episode: number | null;
  episodeRange: EpisodeRange | null;
  quality: Quality | null;
  collection: boolean;
}

export interface MatchRules {
  include: string[];
  exclude: string[];
  qualityPref: Quality | null;
  startEpisode: number | null;
  totalEpisodes: number | null;
}

export interface MatchContext {
  dramaTitle: string;
  aliases: string[];
  rules: MatchRules;
  /** Seasons already known for the drama (0 or 1 entry ⇒ single-season model). */
  knownSeasons: number[];
  /** Titles + aliases of the *other* dramas in the library (同名不同剧 detection). */
  otherDramaTitles: string[];
  /**
   * task-36: tv (default/unknown) requires an episode number; movie requires only
   * a title/alias hit + quality, and ignores episode/season/aired-boundary rules.
   */
  mediaType?: 'tv' | 'movie' | 'unknown';
  /** Override for the multi-episode size heuristic (bytes). */
  collectionSizeBytes?: number;
  /**
   * Uniform download floor (bytes): attachments smaller than this are skipped.
   * `0`/undefined disables the check; unknown sizes always pass.
   */
  minFileSizeBytes?: number;
}

export interface MatchAttachmentInput {
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
}

export interface MatchMessageInput {
  messageKey: string;
  link: string | null;
  text: string;
  attachments: MatchAttachmentInput[];
}

export interface MatchDecision {
  verdict: Verdict;
  /** Chinese, user-facing explanation; always non-empty. */
  reason: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  quality: Quality | null;
  parsed: ParsedInfo;
  /**
   * Why an otherwise-recognized attachment was excluded. `'size'` means the
   * global minimum size floor rejected it; the QQ watch flow may offer a
   * per-subscription temporary bypass for these (title/include already passed).
   */
  blockedBy?: 'size';
}

const CN_DIGITS: Record<string, number> = {
  零: 0,
  '〇': 0,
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

const CN_NUMBER_CLASS = '0-9零〇一二三四五六七八九十百两';

/** Converts `12`, `十二`, `二十三`, `一百零二` → number; `null` when invalid. */
export function chineseToInt(raw: string): number | null {
  const value = raw.trim();
  if (value === '') return null;
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10);
  let section = 0;
  let number = 0;
  for (const char of value) {
    const digit = CN_DIGITS[char];
    if (digit !== undefined) {
      number = digit;
      continue;
    }
    if (char === '十') {
      section += (number === 0 ? 1 : number) * 10;
      number = 0;
      continue;
    }
    if (char === '百') {
      section += (number === 0 ? 1 : number) * 100;
      number = 0;
      continue;
    }
    return null;
  }
  return section + number;
}

const PUNCTUATION = /[\s·・.。,，:：;；!！?？'"“”‘’()（）[\]【】《》〈〉<>「」『』{}|/\\\-_+=~—–]+/g;

/** NFKC (full-width → half-width), lower-case, collapse width so `４Ｋ` == `4k`. */
export function normalizeText(input: string): string {
  return input.normalize('NFKC').toLowerCase().replace(/\u3000/g, ' ');
}

/**
 * Normalized text with whitespace + punctuation removed. Used for title and
 * keyword containment so `《庆余年》 第二季` matches the keyword `庆余年第二季`.
 */
export function compactText(input: string): string {
  return normalizeText(input).replace(PUNCTUATION, '');
}

function validEpisode(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const episode = Math.trunc(value);
  return episode >= 1 && episode <= 999 ? episode : null;
}

function validSeason(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const season = Math.trunc(value);
  return season >= 1 && season <= 99 ? season : null;
}

const RANGE_PAIR = /第?\s*(\d{1,3})\s*[-~—–至到]\s*(\d{1,3})\s*集/;
const RANGE_EP_PAIR = /\bep?\s*(\d{1,4})\s*[-~—–至到]\s*(?:ep?)?\s*(\d{1,4})\b/;
const RANGE_TOTAL = /(?:全|共)\s*(\d{1,3})\s*集/;

/** `第06-12集` / `EP01-EP12` / `全12集` → range; `null` when not a range. */
export function parseEpisodeRange(text: string): EpisodeRange | null {
  const value = normalizeText(text);
  const pair = RANGE_PAIR.exec(value) ?? RANGE_EP_PAIR.exec(value);
  if (pair) {
    const first = Number.parseInt(pair[1] ?? '', 10);
    const second = Number.parseInt(pair[2] ?? '', 10);
    if (Number.isFinite(first) && Number.isFinite(second)) {
      return first <= second ? { from: first, to: second } : { from: second, to: first };
    }
  }
  const whole = RANGE_TOTAL.exec(value);
  if (whole) {
    const count = Number.parseInt(whole[1] ?? '', 10);
    if (Number.isFinite(count) && count >= 2) return { from: 1, to: count };
  }
  return null;
}

const SXXEYY = /\bs(\d{1,2})\s*[._-]?\s*e(?:p)?\s*(\d{1,4})\b/;
const NXNN = /(?:^|[^\d])(\d{1,2})\s*x\s*(\d{1,4})(?!\d)/;
const EPISODE_MARKER = /(?:^|[^a-z0-9])e(?:p)?\s*[.:_-]?\s*(\d{1,4})(?!\d)/;
const EPISODE_WORD = /episode\s*(\d{1,4})/;
const CJK_COUNT_MARKER = new RegExp(`第\\s*(\\d{1,3}|[${CN_NUMBER_CLASS}]{1,4})\\s*[集话話]`);
const BARE_COUNT_MARKER = /(?:^|[^\d])(\d{1,3})\s*集/;

/**
 * Last-resort conventions used by some channels:
 * - the attachment name is just `46.mp4` / `07.mkv`;
 * - the post is `《#破冰行动 46》` (quoted title, space, episode number).
 *
 * Both are deliberately matched *after* every explicit pattern (`S01E46`,
 * `2x03`, `第46集`, `EP46`, `46集`): a bare number carries no unit, and the same
 * digits also show up in years, resolutions and season labels. Running them
 * last guarantees an explicit marker always wins and these only fill in a gap
 * the explicit rules left unparsed (e.g. `S01E12` → 12, never `《… 46》`-style
 * guessing).
 *
 * The `\d{1,3}` cap is what keeps them safe: `2019.mp4` (a year), `1080p.mp4`
 * and `1234.mkv` must not become episodes 201/108/123, and a real episode
 * number never exceeds three digits (`validEpisode` allows 1–999).
 */
const BARE_FILE_EPISODE = /^(\d{1,3})\.(?:mp4|mkv|webm|avi|mov)$/i;
const BARE_QUOTED_EPISODE = /《\s*#?[^》\n]{1,40}?\s+(\d{1,3})\s*》/;

/**
 * Extracts an episode number from text.
 * Order: SxxEyy → 02x03 → 第N集 → EPn → N集 → bare conventions.
 */
export function parseEpisode(text: string): number | null {
  const value = normalizeText(text);
  const sxxeyy = SXXEYY.exec(value);
  if (sxxeyy) return validEpisode(Number.parseInt(sxxeyy[2] ?? '', 10));
  const nxnn = NXNN.exec(value);
  if (nxnn) return validEpisode(Number.parseInt(nxnn[2] ?? '', 10));
  const cjk = CJK_COUNT_MARKER.exec(value);
  if (cjk) return validEpisode(chineseToInt(cjk[1] ?? ''));
  const word = EPISODE_WORD.exec(value);
  if (word) return validEpisode(Number.parseInt(word[1] ?? '', 10));
  const marker = EPISODE_MARKER.exec(value);
  if (marker) return validEpisode(Number.parseInt(marker[1] ?? '', 10));
  const bare = BARE_COUNT_MARKER.exec(value);
  if (bare) return validEpisode(Number.parseInt(bare[1] ?? '', 10));
  // Bare-number fallbacks; only reached when no explicit marker matched.
  const quoted = BARE_QUOTED_EPISODE.exec(value);
  if (quoted) return validEpisode(Number.parseInt(quoted[1] ?? '', 10));
  const file = BARE_FILE_EPISODE.exec(value);
  if (file) return validEpisode(Number.parseInt(file[1] ?? '', 10));
  return null;
}

const SEASON_CJK = new RegExp(`第\\s*(\\d{1,2}|[${CN_NUMBER_CLASS}]{1,3})\\s*季`);
const SEASON_WORD = /\bseason\s*(\d{1,2})\b/;
const SEASON_S_E = /\bs(\d{1,2})\s*[._-]?\s*e(?:p)?\s*\d{1,4}\b/;
const SEASON_BARE = /(?:^|[^a-z0-9])s(\d{1,2})(?![0-9a-z])/;

/** `第2季` / `第二季` / `S02` / `Season 2`; `null` when the message omits it. */
export function parseSeason(text: string): number | null {
  const value = normalizeText(text);
  const cjk = SEASON_CJK.exec(value);
  if (cjk) return validSeason(chineseToInt(cjk[1] ?? ''));
  const word = SEASON_WORD.exec(value);
  if (word) return validSeason(Number.parseInt(word[1] ?? '', 10));
  const combined = SEASON_S_E.exec(value);
  if (combined) return validSeason(Number.parseInt(combined[1] ?? '', 10));
  const bare = SEASON_BARE.exec(value);
  if (bare) return validSeason(Number.parseInt(bare[1] ?? '', 10));
  return null;
}

const QUALITY_PATTERNS: { quality: Quality; pattern: RegExp }[] = [
  // Hashtag forms (`#1080`) are common on Telegram/QQ posts; `(?!\d)` keeps
  // `#10801` from being read as a quality. Bare numbers without `#` (e.g.
  // `第1080集`) stay non-qualities.
  { quality: '2160p', pattern: /2160p|4k|uhd|#2160(?!\d)/g },
  { quality: '1080p', pattern: /1080p|fhd|#1080(?!\d)/g },
  { quality: '720p', pattern: /720p|#720(?!\d)/g },
  { quality: '480p', pattern: /480p|#480(?!\d)/g },
];

/** All distinct qualities in the text, ordered by their first occurrence. */
export function parseQualities(text: string): Quality[] {
  const value = normalizeText(text);
  const hits: { quality: Quality; index: number }[] = [];
  for (const entry of QUALITY_PATTERNS) {
    const pattern = new RegExp(entry.pattern.source, 'g');
    let match = pattern.exec(value);
    while (match) {
      hits.push({ quality: entry.quality, index: match.index });
      match = pattern.exec(value);
    }
  }
  hits.sort((left, right) => left.index - right.index);
  const result: Quality[] = [];
  for (const hit of hits) {
    if (!result.includes(hit.quality)) result.push(hit.quality);
  }
  return result;
}

export function parseQuality(text: string): Quality | null {
  return parseQualities(text)[0] ?? null;
}

const COLLECTION_WORDS =
  /(合集|全集|季全|打包|完整版|全\d{1,3}集|\d{1,3}集全|complete\s*season|full\s*season|season\s*pack|完结)/;

/** Human-readable size for audit/UI messages (`500 MiB`, `1.2 GiB`). */
export function formatBytes(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(0)} MiB`;
}

function containsAnyKeyword(compact: string, keywords: string[]): string | null {
  for (const keyword of keywords) {
    const normalized = compactText(keyword);
    if (normalized !== '' && compact.includes(normalized)) return keyword;
  }
  return null;
}

/**
 * Decides what to do with one message/attachment pair for one subscription.
 * Never throws; all ambiguity is reported through `verdict` + `reason`.
 */
export function matchMessage(
  context: MatchContext,
  message: MatchMessageInput,
  attachment: MatchAttachmentInput,
): MatchDecision {
  const text = message.text ?? '';
  const fileName = attachment.fileName ?? '';
  const combined = `${text}\n${fileName}`;
  const compact = compactText(combined);
  const range = parseEpisodeRange(combined);
  const collectionWord = COLLECTION_WORDS.test(normalizeText(combined));
  const sizeLimit =
    context.collectionSizeBytes !== undefined && context.collectionSizeBytes > 0
      ? context.collectionSizeBytes
      : COLLECTION_SIZE_BYTES;
  const sizeCollection = attachment.sizeBytes != null && attachment.sizeBytes >= sizeLimit;

  const textEpisode = parseEpisode(text);
  const fileEpisode = parseEpisode(fileName);
  const episode = textEpisode ?? fileEpisode;
  const textQualities = parseQualities(text);
  const fileQualities = parseQualities(fileName);
  const textQuality = textQualities[0] ?? null;
  const fileQuality = fileQualities[0] ?? null;
  const quality = textQuality ?? fileQuality;
  const explicitSeason = parseSeason(text) ?? parseSeason(fileName);
  const collection = range !== null || collectionWord || sizeCollection;

  const parsed: ParsedInfo = {
    season: explicitSeason,
    episode,
    episodeRange: range,
    quality,
    collection,
  };

  const decide = (
    verdict: Verdict,
    reason: string,
    seasonNumber: number | null = explicitSeason,
    episodeNumber: number | null = episode,
    decidedQuality: Quality | null = quality,
  ): MatchDecision => ({
    verdict,
    reason,
    seasonNumber,
    episodeNumber,
    quality: decidedQuality,
    parsed,
  });

  /** Shared quality rules (step 9) used by both tv and movie matches. */
  const qualityPrefValue = context.rules.qualityPref;
  /** Shown in the audit reason when we accept a quality below the preference. */
  const downgradeNote =
    qualityPrefValue !== null &&
    quality !== null &&
    qualityRank(quality) < qualityRank(qualityPrefValue)
      ? `（低于偏好 ${qualityPrefValue}，按降级顺序选用）`
      : '';

  const qualityIssue = (): MatchDecision | null => {
    if (textQualities.length > 1) {
      return decide(
        'needs_review',
        `正文同时标注多种画质（${textQualities.join('/')}），需人工确认`,
      );
    }
    if (fileQualities.length > 1) {
      return decide(
        'needs_review',
        `文件名同时标注多种画质（${fileQualities.join('/')}），需人工确认`,
      );
    }
    if (textQuality !== null && fileQuality !== null && textQuality !== fileQuality) {
      return decide(
        'needs_review',
        `正文画质 ${textQuality} 与文件名画质 ${fileQuality} 冲突，需人工确认`,
      );
    }
    const qualityPref = context.rules.qualityPref;
    if (qualityPref !== null) {
      if (quality === null) {
        return decide(
          'needs_review',
          `未标注画质，无法确认是否符合画质偏好 ${qualityPref}，需人工确认`,
        );
      }
      // The preference is now an upper bound + downgrade order: a lower quality
      // is still downloadable (picked only when no higher quality exists), but a
      // quality above the configured ceiling is never auto-used.
      if (qualityRank(quality) > qualityRank(qualityPref)) {
        return decide(
          'excluded',
          `画质 ${quality} 高于画质偏好上限 ${qualityPref}，已按规则排除`,
        );
      }
    }
    return null;
  };

  // 1) 排除词优先：命中即排除，不再看其它规则。
  const excluded = containsAnyKeyword(compact, context.rules.exclude);
  if (excluded !== null) {
    return decide('excluded', `命中排除词「${excluded}」，已按规则排除`);
  }

  // 2) 包含词：空数组视为通过。
  const include = context.rules.include.filter((keyword) => compactText(keyword) !== '');
  if (include.length > 0) {
    const included = containsAnyKeyword(compact, include);
    if (included === null) {
      return decide('excluded', `未命中包含词（${include.join('、')}），已按规则排除`);
    }
  }

  // 3) 剧名/别名：决定这条消息是否属于本剧。
  const ownTitles = [context.dramaTitle, ...context.aliases]
    .map((title) => compactText(title))
    .filter((title) => title !== '');
  if (!ownTitles.some((title) => compact.includes(title))) {
    return decide('excluded', `未匹配到剧名「${context.dramaTitle}」或其别名，已按规则排除`);
  }
  const otherHit = (context.otherDramaTitles ?? []).find((title) => {
    const normalized = compactText(title);
    return normalized !== '' && compact.includes(normalized);
  });
  if (otherHit !== undefined) {
    return decide(
      'needs_review',
      `消息同时命中库中其它剧集「${otherHit}」，可能存在同名不同剧，需人工确认归属`,
    );
  }

  // 3.6) 最小体积：小于全局下限的附件（预览/样片/残缺上传）统一跳过。
  // Applies to tv and movie alike; an unknown size is never guessed at.
  const minFileSize = context.minFileSizeBytes ?? 0;
  if (minFileSize > 0 && attachment.sizeBytes != null && attachment.sizeBytes < minFileSize) {
    return {
      ...decide(
        'excluded',
        `文件体积 ${formatBytes(attachment.sizeBytes)} 小于最小下载限制 ${formatBytes(minFileSize)}，已跳过`,
      ),
      blockedBy: 'size',
    };
  }

  // 3.5) movie mode (task-36): a single movie file has no episode/season. A title
  // hit + quality rules decide it; explicit multi-movie packs ("合集"/集数区间)
  // still need review, but the single-large-file size heuristic is disabled
  // (a 4K movie routinely exceeds 4GB).
  if (context.mediaType === 'movie') {
    if (range !== null || collectionWord) {
      const detail = range
        ? `集数区间 ${range.from}-${range.to}`
        : '包含合集/全集等关键词';
      return decide(
        'needs_review',
        `疑似电影合集包（${detail}），需人工确认`,
        null,
        null,
        quality,
      );
    }
    const movieQualityIssue = qualityIssue();
    if (movieQualityIssue !== null) return movieQualityIssue;
    return decide(
      'matched',
      `电影资源：命中「${context.dramaTitle}」${
        quality === null ? '，画质未标注' : `，画质 ${quality}`
      }${downgradeNote}`,
      null,
      null,
      quality,
    );
  }

  // 4) 集数必须可解析。
  if (episode === null) {
    return decide('excluded', '无法解析集数（正文与文件名都没有明确的集号）');
  }
  if (
    range === null &&
    textEpisode !== null &&
    fileEpisode !== null &&
    textEpisode !== fileEpisode
  ) {
    return decide(
      'needs_review',
      `正文第 ${textEpisode} 集与文件名第 ${fileEpisode} 集不一致，需人工确认集号`,
    );
  }

  // 5) 集合附件（多集打包）不能当成单集自动下载。
  if (collection) {
    const detail = range
      ? `集数区间 ${range.from}-${range.to}`
      : collectionWord
        ? '包含合集/全集等关键词'
        : `附件体积 ${formatBytes(attachment.sizeBytes ?? 0)} 明显偏大`;
    return decide('needs_review', `疑似多集集合附件（${detail}），需人工拆分确认季集`);
  }

  // 6) 季号：缺省 1；多季或未收录时要求人工确认。
  let season: number;
  if (explicitSeason === null) {
    if (context.knownSeasons.length > 1) {
      return decide(
        'needs_review',
        `未标注季号，剧集已有第 ${context.knownSeasons.join('、')} 季，无法确定归属季`,
      );
    }
    season = 1;
  } else {
    season = explicitSeason;
    if (context.knownSeasons.length > 0 && !context.knownSeasons.includes(season)) {
      return decide(
        'needs_review',
        `消息标注第 ${season} 季，但剧集当前仅有第 ${context.knownSeasons.join('、')} 季，需人工确认`,
      );
    }
  }

  // 7) 起始集：早于 startEpisode 的旧集不再跟进。
  if (context.rules.startEpisode != null && episode < context.rules.startEpisode) {
    return decide(
      'excluded',
      `第 ${episode} 集早于订阅起始集 ${context.rules.startEpisode}，已按规则排除`,
    );
  }

  // 8) 总集数：超出已知总集数的编号通常是错配或新一季。
  if (context.rules.totalEpisodes != null && episode > context.rules.totalEpisodes) {
    return decide(
      'excluded',
      `第 ${episode} 集超出剧集总集数 ${context.rules.totalEpisodes}，已按规则排除`,
    );
  }

  // 9) 画质：标注冲突要人工判断；配置偏好后必须匹配。
  const issue = qualityIssue();
  if (issue !== null) return issue;

  return decide(
    'matched',
    `命中「${context.dramaTitle}」第 ${season} 季第 ${episode} 集${
      quality === null ? '，画质未标注' : `，画质 ${quality}`
    }${downgradeNote}`,
    season,
    episode,
    quality,
  );
}

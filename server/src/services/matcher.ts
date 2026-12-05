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

import type { CandidateVerdict } from '../../../shared/taxonomy.ts';
import {
  bitrateBps,
  isBelowBitrateFloor,
  resolutionTier,
  type ResolutionTier,
} from './resolution.ts';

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
  /**
   * 实测分辨率（migration 032）。存在时优先用 `resolutionTier(width, height)`
   * 作为档位键，缺失时退回 `quality` 标签 —— 老候选的排序语义因此保持不变。
   */
  width?: number | null;
  height?: number | null;
  /** 实测时长（秒），只用于算码率，判断"小文件是不是压得太狠"。 */
  durationSeconds?: number | null;
}

/** Ordering switches. 缺省全程沿用历史语义（同档位取最大）。 */
export interface CandidateOrderOptions {
  /**
   * 同档位优先取小：档位键相同（实测档位或标签之一）时按体积**升序**挑。
   * 默认 `false`，由调用方（`queueing` / `scheduler`）按设置显式打开。
   */
  preferSmallerSameResolution?: boolean;
}

/** 档位键：实测算得出就用实测，算不出（无尺寸/非法值）就用发布标签。 */
function effectiveTierKey(candidate: RankableCandidate): string | null {
  return resolutionTier(candidate.width, candidate.height) ?? candidate.quality;
}

/** 只接受枚举内的档位（`quality` 列可能是 `4k` 之类历史脏值）。 */
function asTier(value: string | null): ResolutionTier | null {
  return value === '2160p' || value === '1080p' || value === '720p' || value === '480p'
    ? value
    : null;
}

/** 已知体积（正数）；未知/非正返回 `null`，两种模式都排最后。 */
function knownSize(sizeBytes: number | null | undefined): number | null {
  return typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0
    ? sizeBytes
    : null;
}

/**
 * 同档位的"小优先"排序（`preferSmallerSameResolution: true`）。
 *
 * 1. 档位键仍走 `qualityPreferenceRank`：偏好/降级链和旧实现完全一致，变的只是
 *    "同一档位内部谁先"；
 * 2. 码率低于档位下限的先排后面（`isBelowBitrateFloor` 判不出来时不拦），
 *    避免"最小的那个其实是压糊的抢版"；
 * 3. 其余按体积升序；体积未知的排在已知的后面（未知不是 0 字节）；
 * 4. 同体积再按 `updatedAt` 降序，和历史 tie-break 一致。
 */
function compareSmallerFirst(
  left: RankableCandidate,
  right: RankableCandidate,
  pref: Quality | null,
): number {
  const leftKey = effectiveTierKey(left);
  const rightKey = effectiveTierKey(right);
  const rankDiff =
    qualityPreferenceRank(rightKey, pref) - qualityPreferenceRank(leftKey, pref);
  if (rankDiff !== 0) return rankDiff;

  const leftTier = asTier(leftKey);
  const rightTier = asTier(rightKey);
  const leftBelow = isBelowBitrateFloor(
    leftTier,
    bitrateBps(left.sizeBytes, left.durationSeconds),
  );
  const rightBelow = isBelowBitrateFloor(
    rightTier,
    bitrateBps(right.sizeBytes, right.durationSeconds),
  );
  if (leftBelow !== rightBelow) return leftBelow ? 1 : -1;

  const leftSize = knownSize(left.sizeBytes);
  const rightSize = knownSize(right.sizeBytes);
  if (leftSize !== null && rightSize !== null) {
    if (leftSize !== rightSize) return leftSize - rightSize;
  } else if (leftSize !== null) {
    return -1;
  } else if (rightSize !== null) {
    return 1;
  }
  return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
}

/**
 * Candidate ordering: quality preference first, then the largest file (more
 * bitrate/less recompression for the same label), then the newest post.
 *
 * `opts.preferSmallerSameResolution` flips **only** the same-tier size direction
 * (see `compareSmallerFirst`); without it this function keeps its historical
 * behaviour verbatim.
 */
export function compareCandidatesByPreference(
  left: RankableCandidate,
  right: RankableCandidate,
  pref: Quality | null,
  opts: CandidateOrderOptions = {},
): number {
  if (opts.preferSmallerSameResolution === true) return compareSmallerFirst(left, right, pref);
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

/**
 * The matcher's outcome for one candidate. The value list is `CANDIDATE_VERDICTS`
 * in `shared/taxonomy.ts` (one owner for the wire, the web copy and the
 * `?verdict=` filter); this alias keeps the historical name for call sites.
 */
export type Verdict = CandidateVerdict;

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
  /**
   * `YYYY-MM-DD` when the text carries an air date (date-named variety).
   * Optional so existing ParsedInfo producers (candidate DTO rebuild) stay
   * source-compatible; the matcher always fills it.
   */
  airDate?: string | null;
  /** 1 = 上, 2 = 下, `null` = whole 期 (date-named variety parts). */
  part?: 1 | 2 | null;
  /**
   * `segN` marker parsed from the attachment file name (migration 027).
   * Optional like `airDate`/`part` so non-matcher builders stay compatible;
   * the matcher always fills it.
   */
  segment?: number | null;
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
   * task-variety: `variety` is episodic like tv but additionally accepts the
   * 「第N期」 wording (tv deliberately does not, so tv rules stay the first,
   * stricter auto-detection pass).
   */
  mediaType?: 'tv' | 'variety' | 'movie' | 'unknown';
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
  /** `YYYY-MM-DD` for date-named variety posts; `null` when absent. */
  airDate: string | null;
  /** 上/下 part of a date-named 期 (`1`/`2`); `null` for a whole 期. */
  part: 1 | 2 | null;
  /**
   * `segN` segment of a split 期 (1..99), parsed from the attachment file name
   * only; `null` when the file is not a segment. Never changes the verdict by
   * itself — continuation association happens in the scheduler ingest.
   */
  segment: number | null;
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

const VARIETY_CJK_MARKER = new RegExp(
  `第\\s*(\\d{1,3}|[${CN_NUMBER_CLASS}]{1,4})\\s*期`,
);
/**
 * Bare `N期` (`12期`). The left boundary must not be a digit, so a date stamp
 * like `20261105期` is never read as episode 105.
 */
const VARIETY_BARE_MARKER = /(?:^|[^\d])(\d{1,3})\s*期/;
/**
 * Date stamps are not episode numbers. They are stripped before the bare `N期`
 * rule so `2026.11.05期` cannot become episode 5. The `第N期` form is matched
 * first and is never affected: a date only ever precedes it
 * (`2026.11.05_第4期` → 4).
 */
const DATE_STAMP = /\d{4}\s*[.\-_/年]\s*\d{1,2}\s*[.\-_/月]\s*\d{1,2}\s*日?/g;
const VARIETY_RANGE_PAIR = /第?\s*(\d{1,3})\s*[-~—–至到]\s*(\d{1,3})\s*期/;
const VARIETY_RANGE_TOTAL = /(?:全|共)\s*(\d{1,3})\s*期/;

/**
 * Extracts a variety episode number (「期号」). The episode field is reused for
 * variety resources, exactly like a tv episode number. Accepts `第12期`,
 * `第十二期`, `第3期（上）`, `第4期下` and bare `12期`.
 *
 * Deliberately *not* used by tv mode: a variety post must not satisfy a tv
 * subscription rule, otherwise the tv → variety → movie auto-detection order
 * could never be decided.
 */
export function parseVarietyEpisode(text: string): number | null {
  const value = normalizeText(text);
  const cjk = VARIETY_CJK_MARKER.exec(value);
  if (cjk) return validEpisode(chineseToInt(cjk[1] ?? ''));
  // Strip date stamps first: `2026.11.05期` must not become episode 5.
  const withoutDates = value.replace(DATE_STAMP, ' ');
  const bare = VARIETY_BARE_MARKER.exec(withoutDates);
  if (bare) return validEpisode(Number.parseInt(bare[1] ?? '', 10));
  return null;
}

/** `第6-12期` / `全12期` → range (a pack, never auto-downloaded as one episode). */
export function parseVarietyEpisodeRange(text: string): EpisodeRange | null {
  const value = normalizeText(text);
  const pair = VARIETY_RANGE_PAIR.exec(value);
  if (pair) {
    const first = Number.parseInt(pair[1] ?? '', 10);
    const second = Number.parseInt(pair[2] ?? '', 10);
    if (Number.isFinite(first) && Number.isFinite(second)) {
      return first <= second ? { from: first, to: second } : { from: second, to: first };
    }
  }
  const whole = VARIETY_RANGE_TOTAL.exec(value);
  if (whole) {
    const count = Number.parseInt(whole[1] ?? '', 10);
    if (Number.isFinite(count) && count >= 2) return { from: 1, to: count };
  }
  return null;
}

/**
 * 上/下 part of a variety 期. Only markers tied to an episode word or a
 * parenthesised form count, so a title containing 上/下 is never guessed:
 * `第4期（上）`, `第3期下`, `2026.11.05-期上`, `(下)`.
 */
const PART_PAREN = /[（(]\s*([上下])\s*[）)]/;
const PART_AFTER_MARKER =
  /(?:期|集|话|話)\s*[（(]?\s*([上下])\s*[）)]?(?![一-鿿])/;

/** `1` = 上, `2` = 下, `null` = whole 期 / no marker. */
export function parsePart(text: string): 1 | 2 | null {
  const value = normalizeText(text);
  const match = PART_PAREN.exec(value) ?? PART_AFTER_MARKER.exec(value);
  if (!match) return null;
  if (match[1] === '上') return 1;
  if (match[1] === '下') return 2;
  return null;
}

/**
 * Segment marker for a 期 uploaded as several files (`..._seg2.mp4`).
 * Only an independent `seg` token counts: `segment` (no digits) and a bare
 * `seg` are ignored, and a 3+ digit suffix (`seg123`) is not a segment either.
 */
const SEGMENT_MARKER = /(?:^|[^a-z0-9])seg[._-]?(\d{1,2})(?![0-9])/i;
/** Trailing `_00_24_52_808_00_53_27_321_seg2` timecode + segment tail. */
const SEGMENT_TIMECODE_TAIL = /[._-](?:\d{2,4}[._-]){3,}\d{0,4}seg\d{1,2}$/i;
/** `_seg2` when the file name carries no start/end timecode. */
const SEGMENT_TAIL = /[._-]?seg\d{1,2}$/i;
/** Video extensions stripped before computing the group key. */
const SEGMENT_VIDEO_EXT = /\.(?:mp4|mkv|webm|avi|mov|m4v|ts|flv|wmv)$/i;

/**
 * `segN` marker of a split 期 file name; `1..99`, otherwise `null`.
 *
 * Examples: `..._seg1.mp4` → 1, `..._seg2.mp4` → 2, `第1期：…_seg2.mp4` → 2.
 */
export function parseSegment(text: string): number | null {
  const value = normalizeText(text);
  const match = SEGMENT_MARKER.exec(value);
  if (!match) return null;
  const segment = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isFinite(segment) || segment < 1 || segment > 99) return null;
  return segment;
}

/**
 * Full-width alphanumerics (`４Ｋ`, ASCII-adjacent) fold to ASCII, mirroring
 * NFKC where filenames actually vary, while CJK/full-width punctuation such as
 * `（下）` and `：` is preserved so the stored group key stays readable and
 * matches the documented examples.
 */
function foldFullWidthAlnum(value: string): string {
  return value.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]+/g, (run) =>
    run.normalize('NFKC'),
  );
}

/**
 * Group key shared by every segment of the same split 期: the file name stem
 * with the trailing timecode and `segN` removed, lower-cased and trimmed.
 *
 * - `后2026_11_05_第4期（下）_4K_00_00_00_000_00_24_52_808_seg1.mp4`
 *   → `后2026_11_05_第4期（下）_4k`
 * - `第1期：再见朋友！出发前采_00_57_13_131_01_53_55_699_seg2.mp4`
 *   → `第1期：再见朋友！出发前采`
 *
 * Returns `null` when the file name has no `segN` marker (a single-file 期).
 */
export function segmentGroupKey(fileName: string): string | null {
  if (typeof fileName !== 'string') return null;
  const basename = fileName.split(/[\\/]/).pop() ?? '';
  const stem = SEGMENT_VIDEO_EXT.test(basename)
    ? basename.replace(SEGMENT_VIDEO_EXT, '')
    : basename;
  if (parseSegment(stem) === null) return null;
  const withoutTimecode = stem.replace(SEGMENT_TIMECODE_TAIL, '');
  const withoutSegment =
    withoutTimecode === stem ? stem.replace(SEGMENT_TAIL, '') : withoutTimecode;
  const key = foldFullWidthAlnum(withoutSegment).toLowerCase().trim();
  return key === '' ? null : key;
}

/**
 * Air-date vocabulary for date-named variety shows (`你好2026.10.24-期.mp4`).
 * Two shapes are accepted:
 * - separated `2026-10-24` / `2026.10.24` / `2026_10_24` / `2026/10/24` /
 *   `2026年10月24日`;
 * - compact `20261024` (8 digits, both sides must be non-digits so a longer
 *   number is never truncated into a date).
 * No date library: year 2000–2099, month 1–12, day 1–31.
 */
const AIR_DATE_SEPARATED_SOURCE =
  '(?<!\\d)(\\d{4})\\s*[.\\-_/年]\\s*(\\d{1,2})\\s*[.\\-_/月]\\s*(\\d{1,2})(?!\\d)\\s*日?';
const AIR_DATE_COMPACT_SOURCE = '(?<!\\d)(\\d{8})(?!\\d)';
/** Words a date usually sits next to in a date-named variety post. */
const AIR_DATE_CONTEXT = /期|正片|完整版|高清/g;

function formatAirDate(year: number, month: number, day: number): string | null {
  if (!Number.isFinite(year) || year < 2000 || year > 2099) return null;
  if (!Number.isFinite(month) || month < 1 || month > 12) return null;
  if (!Number.isFinite(day) || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

interface AirDateHit {
  date: string;
  /** Character span of the date token, used for the nearest-keyword rule. */
  start: number;
  end: number;
}

/** Distance from a keyword position to the date token's span (0 when inside). */
function airDateDistance(hit: AirDateHit, position: number): number {
  if (position < hit.start) return hit.start - position;
  if (position > hit.end) return position - hit.end;
  return 0;
}

/**
 * Extracts the air date from a message/file name as `YYYY-MM-DD`.
 *
 * When several dates appear, the one closest to `期|正片|完整版|高清` wins (the
 * post usually stamps the actual episode's date next to those words); without
 * such a word the first date wins. Returns `null` when there is no valid date.
 */
export function parseAirDate(text: string): string | null {
  const value = normalizeText(text);
  const hits: AirDateHit[] = [];
  const separated = new RegExp(AIR_DATE_SEPARATED_SOURCE, 'g');
  for (const match of value.matchAll(separated)) {
    const date = formatAirDate(
      Number(match[1] ?? ''),
      Number(match[2] ?? ''),
      Number(match[3] ?? ''),
    );
    if (date !== null) {
      const start = match.index ?? 0;
      hits.push({ date, start, end: start + (match[0]?.length ?? 0) });
    }
  }
  const compact = new RegExp(AIR_DATE_COMPACT_SOURCE, 'g');
  for (const match of value.matchAll(compact)) {
    const digits = match[1] ?? '';
    const date = formatAirDate(
      Number(digits.slice(0, 4)),
      Number(digits.slice(4, 6)),
      Number(digits.slice(6, 8)),
    );
    if (date !== null) {
      const start = match.index ?? 0;
      hits.push({ date, start, end: start + (match[0]?.length ?? 0) });
    }
  }
  if (hits.length === 0) return null;
  hits.sort((left, right) => left.start - right.start);

  const contextPositions = [...value.matchAll(AIR_DATE_CONTEXT)].map(
    (match) => match.index ?? 0,
  );
  if (contextPositions.length === 0) return hits[0]?.date ?? null;
  let best = hits[0] as AirDateHit;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const hit of hits) {
    for (const position of contextPositions) {
      const distance = airDateDistance(hit, position);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = hit;
      }
    }
  }
  return best.date;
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
/**
 * Date-only variety rows drop 「完整版」: for a variety show it normally means
 * "full-length cut of this 期", not a multi-episode pack. Everything that is
 * unambiguously a pack (合集/全集/打包/全N集/N集全/…) still applies.
 */
const PURE_DATE_COLLECTION_WORDS =
  /(合集|全集|季全|打包|全\d{1,3}集|\d{1,3}集全|complete\s*season|full\s*season|season\s*pack|完结)/;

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
  // tv keeps the historical 集-only range vocabulary; variety additionally
  // understands 期 ranges (a pack ⇒ collection ⇒ needs_review).
  const range =
    parseEpisodeRange(combined) ??
    (context.mediaType === 'variety' ? parseVarietyEpisodeRange(combined) : null);
  const sizeLimit =
    context.collectionSizeBytes !== undefined && context.collectionSizeBytes > 0
      ? context.collectionSizeBytes
      : COLLECTION_SIZE_BYTES;

  // Explicit 集/explicit markers win; variety falls back to 期 only when nothing
  // else parsed, so `S01E12` stays episode 12 in both modes.
  const episodeOf = (value: string): number | null =>
    parseEpisode(value) ??
    (context.mediaType === 'variety' ? parseVarietyEpisode(value) : null);
  const textEpisode = episodeOf(text);
  const fileEpisode = episodeOf(fileName);
  const episode = textEpisode ?? fileEpisode;
  const textQualities = parseQualities(text);
  const fileQualities = parseQualities(fileName);
  const textQuality = textQualities[0] ?? null;
  const fileQuality = fileQualities[0] ?? null;
  const quality = textQuality ?? fileQuality;
  const explicitSeason = parseSeason(text) ?? parseSeason(fileName);
  // Date stamps are not episode numbers in tv mode, but they are the episode
  // identity for date-named variety; bind also uses this to keep a date-only
  // resource from being swallowed by the movie fallback.
  const airDate = parseAirDate(text) ?? parseAirDate(fileName);
  const textPart = parsePart(text);
  const filePart = parsePart(fileName);
  const part = textPart ?? filePart;
  // Segment marker is a file-name-only signal (migration 027): the message text
  // of a continuation is empty, and the scheduler decides whether it belongs to
  // the anchor message. It never changes the verdict by itself.
  const segment = parseSegment(fileName);
  // A date identity row is a single 期 (上/下 are separate units): the generic
  // ≥4GiB multi-episode heuristic would misread a 4K episode as a pack, and
  // 「完整版」 usually means the full-length cut of that 期. Explicit
  // 合集/全集/打包/全N集/期号区间 still mark it as a collection.
  const dateIdentity = context.mediaType === 'variety' && airDate !== null;
  const collectionWord = (dateIdentity ? PURE_DATE_COLLECTION_WORDS : COLLECTION_WORDS).test(
    normalizeText(combined),
  );
  const sizeCollection =
    !dateIdentity && attachment.sizeBytes != null && attachment.sizeBytes >= sizeLimit;
  const collection = range !== null || collectionWord || sizeCollection;

  const parsed: ParsedInfo = {
    season: explicitSeason,
    episode,
    episodeRange: range,
    quality,
    collection,
    airDate,
    part,
    segment,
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
    airDate,
    part,
    segment,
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

  // 3.9) 正文与附件对同一期的上/下标注冲突时不能自动下载。
  if (
    context.mediaType === 'variety' &&
    textPart !== null &&
    filePart !== null &&
    textPart !== filePart
  ) {
    const label = (value: 1 | 2): string => (value === 1 ? '上' : '下');
    const reviewDate = dateIdentity && airDate !== null;
    return decide(
      'needs_review',
      `正文标注${label(textPart)}、文件名标注${label(filePart)}，上/下归属不一致，需人工确认`,
      reviewDate ? 1 : explicitSeason,
      reviewDate ? null : episode,
      quality,
    );
  }

  // 4) Date identity wins for variety: when the post carries an air date, that
  // date (plus 上/下 part) is the episode identity even if a 期号 is also
  // present. The 期号 stays in `parsed.episode` for audit only. This is what
  // makes `20261105 上` and `20261105 下` two independent units.
  if (dateIdentity && airDate !== null) {
    if (collection) {
      const detail = range
        ? `集数区间 ${range.from}-${range.to}`
        : collectionWord
          ? '包含合集/全集等关键词'
          : `附件体积 ${formatBytes(attachment.sizeBytes ?? 0)} 明显偏大`;
      return decide(
        'needs_review',
        `疑似多集集合附件（${detail}），需人工拆分确认季集`,
        1,
        null,
        quality,
      );
    }
    const dateIssue = qualityIssue();
    if (dateIssue !== null) return dateIssue;
    const partLabel = part === 1 ? '（上）' : part === 2 ? '（下）' : '';
    return decide(
      'matched',
      `命中「${context.dramaTitle}」${airDate}${partLabel} 期${
        quality === null ? '，画质未标注' : `，画质 ${quality}`
      }${downgradeNote}`,
      1,
      null,
      quality,
    );
  }

  // 5) 期号身份：无日期时可解析期号即 matched（上/下不拆分，已知边界）。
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

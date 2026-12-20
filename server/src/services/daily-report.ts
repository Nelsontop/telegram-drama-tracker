/**
 * Daily report: timezone math + the P1 summary card (task-26).
 *
 * Pure builders and SQL aggregation only — queueing and delivery stay in
 * `alerts.ts`, so this module can be exercised without any alert table. The
 * scheduler uses `localDateKey` / `localHour` / `DAILY_SUMMARY_HOUR` to decide
 * when the report is due; nothing here depends on delivery state.
 */

import { all, get } from '../db/index.ts';
import { formatEpisodeRanges } from '../lib/episodes.ts';
import { formatAirDateLabel } from './coverage.ts';
import { getSettings } from './settings.ts';
import { usableMediaSql } from './units.ts';
import { visibleMediaSql } from './media-files.ts';

export const DAILY_SUMMARY_HOUR = 19;

export interface DailySummary {
  dateKey: string;
  addedEpisodes: number;
  retries: number;
  failures: number;
  awaitingManual: number;
  needsReview: number;
  /** task-26: what was archived today, grouped per drama (for the daily card). */
  additions: DailyAddition[];
}

/** One drama's additions today: episodes are 1-based numbers, sorted+unique. */
export interface DailyAddition {
  dramaId: number;
  title: string;
  mediaType: 'tv' | 'variety' | 'movie' | 'unknown';
  /** Empty for movies (they have no episode number) and date-named variety. */
  episodes: number[];
  /** Date-named variety units (`2026-11-05`, `2026-11-05 上`); empty otherwise. */
  dates: string[];
}

/* ------------------------------------------------------------------ */
/* Timezone helpers (no external dependencies)                        */
/* ------------------------------------------------------------------ */

interface TzParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsInTz(date: Date, timeZone: string): TzParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = partsInTz(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = tzOffsetMs(new Date(guess), timeZone);
  return new Date(guess - offset);
}

export function localDateKey(date: Date, timeZone: string): string {
  const parts = partsInTz(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function startOfLocalDayUtc(date: Date, timeZone: string): Date {
  const parts = partsInTz(date, timeZone);
  return zonedDateTimeToUtc(parts.year, parts.month, parts.day, 0, 0, timeZone);
}

function startOfNextLocalDayUtc(date: Date, timeZone: string): Date {
  const start = startOfLocalDayUtc(date, timeZone);
  const noon = new Date(start.getTime() + 12 * 60 * 60 * 1000);
  const nextNoon = new Date(noon.getTime() + 24 * 60 * 60 * 1000);
  const next = partsInTz(nextNoon, timeZone);
  return zonedDateTimeToUtc(next.year, next.month, next.day, 0, 0, timeZone);
}

/** Next occurrence of the daily window (default 19:00 local time). */
export function nextDailyRunAt(
  date: Date,
  timeZone: string,
  hour = DAILY_SUMMARY_HOUR,
): Date {
  const parts = partsInTz(date, timeZone);
  const today = zonedDateTimeToUtc(parts.year, parts.month, parts.day, hour, 0, timeZone);
  if (today.getTime() > date.getTime()) return today;
  const next = partsInTz(startOfNextLocalDayUtc(date, timeZone), timeZone);
  return zonedDateTimeToUtc(next.year, next.month, next.day, hour, 0, timeZone);
}

export function localHour(date: Date, timeZone: string): number {
  return partsInTz(date, timeZone).hour;
}

/* ------------------------------------------------------------------ */
/* Daily P1 summary card                                              */
/* ------------------------------------------------------------------ */

/**
 * task-26: per-drama additions archived inside one local day. Movies carry no
 * episode number (showing "第 1 集" for a film would be wrong); TV episodes are
 * de-duplicated and sorted so the card can compress runs into `8-10`.
 */
export function buildDailyAdditions(
  startIso: string,
  endIso: string,
): DailyAddition[] {
  const rows = all<{
    drama_id: number;
    title: string;
    media_type: string | null;
    variety_format: string | null;
    episode_number: number | null;
    air_date: string | null;
    part: number | null;
  }>(
    `SELECT mf.drama_id AS drama_id, d.title AS title, d.media_type AS media_type,
            d.variety_format AS variety_format,
            e.episode_number AS episode_number, e.air_date AS air_date, e.part AS part
       FROM media_files mf
       JOIN dramas d ON d.id = mf.drama_id
       LEFT JOIN episodes e ON e.id = mf.episode_id
      WHERE mf.archived_at >= ? AND mf.archived_at < ?
        AND ${usableMediaSql('mf')}
        AND ${visibleMediaSql('mf')}
      ORDER BY d.title ASC, d.id ASC, e.episode_number ASC`,
    startIso,
    endIso,
  );
  const byDrama = new Map<
    number,
    {
      title: string;
      mediaType: DailyAddition['mediaType'];
      varietyFormat: string | null;
      episodes: Set<number>;
      dates: Set<string>;
    }
  >();
  for (const row of rows) {
    const dramaId = Number(row.drama_id);
    if (!Number.isFinite(dramaId)) continue;
    let entry = byDrama.get(dramaId);
    if (!entry) {
      // variety is episodic; a date unit lists air dates instead of 期号 (see the
      // synthetic-key gate below).
      const mediaType =
        row.media_type === 'movie' || row.media_type === 'tv' || row.media_type === 'variety'
          ? row.media_type
          : 'unknown';
      entry = {
        title: String(row.title ?? ''),
        mediaType,
        varietyFormat: row.variety_format ?? null,
        episodes: new Set<number>(),
        dates: new Set<string>(),
      };
      byDrama.set(dramaId, entry);
    }
    const episode = row.episode_number === null ? null : Number(row.episode_number);
    // Movies carry no episode number in the card even if a placeholder episode row
    // exists (media_files.episode_id is NOT NULL in the schema).
    if (entry.mediaType === 'movie') continue;
    // Synthetic date key (`202612032`, min `202601010`) is never a 集号: the gate is
    // the *value*, not `dramas.variety_format`, because a web-confirmed date
    // candidate stores the key while `variety_format` can still be NULL
    // (`confirmCandidate` only checks `media_type`) and `scan-run` CAS-writes that
    // column on the first matched candidate only. A real 集号 stops at 9999
    // (`catalog.confirmCandidate` rejects `episode > 9999`).
    const syntheticDateKey = episode !== null && Number.isFinite(episode) && episode > 9999;
    const dateUnit =
      syntheticDateKey ||
      (entry.mediaType === 'variety' &&
        (entry.varietyFormat === 'date' || row.air_date !== null));
    if (dateUnit) {
      // Date row when the unit has an air date; a key without one is dropped
      // instead of being printed as `第 202612032 集`.
      if (row.air_date) entry.dates.add(formatAirDateLabel(row.air_date, row.part));
      continue;
    }
    if (episode !== null && Number.isFinite(episode) && episode > 0) entry.episodes.add(episode);
  }
  // Deterministic ordering (code-unit compare + drama id tie-break): locale-aware
  // collation depends on ICU data and could reorder the card between environments.
  return [...byDrama.entries()]
    .sort((left, right) => {
      const leftTitle = left[1].title;
      const rightTitle = right[1].title;
      if (leftTitle < rightTitle) return -1;
      if (leftTitle > rightTitle) return 1;
      return left[0] - right[0];
    })
    .map(([dramaId, entry]) => ({
      dramaId,
      title: entry.title,
      mediaType: entry.mediaType,
      episodes: [...entry.episodes].sort((a, b) => a - b),
      dates: [...entry.dates].sort(),
    }));
}

/**
 * One card line for a drama: movie → `《X》电影`, tv → `《X》第 3、5-7 集`,
 * date-named variety → `《X》2026-11-05 上、2026-11-05 下`.
 */
export function formatDailyAdditionLine(addition: DailyAddition): string {
  const title = addition.title.trim() === '' ? '未知剧名' : addition.title;
  if (addition.mediaType === 'movie') return `《${title}》电影`;
  if (addition.dates.length > 0) return `《${title}》${addition.dates.join('、')}`;
  const ranges = formatEpisodeRanges(addition.episodes);
  return ranges === '' ? `《${title}》` : `《${title}》第 ${ranges} 集`;
}

const DAILY_ADDITION_LINE_LIMIT = 5;

export function buildDailySummary(now: Date = new Date()): DailySummary {
  const settings = getSettings();
  const timeZone = settings.timezone || 'Asia/Shanghai';
  const start = startOfLocalDayUtc(now, timeZone);
  const end = startOfNextLocalDayUtc(now, timeZone);
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const additions = buildDailyAdditions(startIso, endIso);
  const added = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_files
      WHERE archived_at >= ? AND archived_at < ? AND ${visibleMediaSql('media_files')}`,
    startIso,
    endIso,
  );
  const retries = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM task_attempts
      WHERE started_at >= ? AND started_at < ? AND attempt_no > 1`,
    startIso,
    endIso,
  );
  const failures = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM download_tasks
      WHERE state = 'failed' AND updated_at >= ? AND updated_at < ?`,
    startIso,
    endIso,
  );
  // `awaiting_manual` and `needs_review` are different states: retries are
  // exhausted vs. an archive/media conflict needs a human. Never merge them.
  const awaiting = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'awaiting_manual'",
  );
  const review = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'needs_review'",
  );
  return {
    dateKey: localDateKey(now, timeZone),
    addedEpisodes: Number(added?.n ?? 0),
    retries: Number(retries?.n ?? 0),
    failures: Number(failures?.n ?? 0),
    awaitingManual: Number(awaiting?.n ?? 0),
    needsReview: Number(review?.n ?? 0),
    additions,
  };
}

/**
 * QQ 客户端会把 ISO 日期（`2026-12-02`）识别成可点击的日期/链接，
 * 日报标题改用中文日期，避免出现 `-`、`/`、`.`。
 *
 * 不要换成别的分隔符：`/` 会被当成路径、`.` 会被当成域名分隔符，同样会被
 * 客户端链接化。只有把日期写成 `2026年12月2日`（月/日去前导零）才彻底安全。
 */
export function formatDailyTitleDate(dateKey: string): string {
  const key = dateKey.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return dateKey;
  const [, year, month, day] = match;
  return `${year}年${Number(month)}月${Number(day)}日`;
}

/**
 * Plain-text card layout for the daily summary (delivery channels are plain text,
 * so markdown emphasis shows up as literal asterisks). Kept as a pure function so
 * the wording can be asserted exactly and future layout changes stay testable.
 *
 * Shape:
 * ```
 * 📺 今日补集
 * · 《繁花》第 8-10 集
 * · 《空枪》电影
 *
 * ✅ 无异常
 * 📋 待处理 0 项
 * ```
 */
export function buildDailySummaryContent(summary: DailySummary): string {
  const retries = Math.max(0, Math.trunc(summary.retries));
  const failures = Math.max(0, Math.trunc(summary.failures));
  const awaiting = Math.max(0, Math.trunc(summary.awaitingManual));
  const review = Math.max(0, Math.trunc(summary.needsReview));
  const health =
    retries === 0 && failures === 0 ? '✅ 无异常' : `⚠️ 重试 ${retries} · 失败 ${failures}`;
  const pending =
    awaiting === 0 && review === 0 ? '📋 待处理 0 项' : `📋 待人工 ${awaiting} · 待核对 ${review}`;

  // Sort a copy so the card is deterministic even if a caller passes unsorted
  // facts (same rule as `buildDailyAdditions`).
  const additions = [...(summary.additions ?? [])].sort((left, right) => {
    if (left.title < right.title) return -1;
    if (left.title > right.title) return 1;
    return left.dramaId - right.dramaId;
  });
  let headline: string;
  if (additions.length === 0) {
    headline = '📺 今日无补集';
  } else {
    const lines = additions
      .slice(0, DAILY_ADDITION_LINE_LIMIT)
      .map((addition) => `· ${formatDailyAdditionLine(addition)}`);
    const hidden = additions.length - DAILY_ADDITION_LINE_LIMIT;
    if (hidden > 0) lines.push(`· 等 ${additions.length} 部`);
    headline = ['📺 今日补集', ...lines].join('\n');
  }
  return `${headline}\n\n${health}\n${pending}`;
}

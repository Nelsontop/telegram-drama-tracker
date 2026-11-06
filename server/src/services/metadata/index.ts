/**
 * Metadata enrichment orchestration (task-24/task-30).
 *
 * Provider order: 百度百科 (Chromium, best effort) → 豆瓣 suggest (reliable).
 * A global 20s budget caps the whole enrichment; per provider we only retry while
 * budget remains. Auto-apply rule (task-43 user decision): any provider suggestion
 * is applied by default — low confidence/ambiguous included; only non-empty fields
 * are written (null/[] never clear existing values), existing/manual values are
 * overwritten with a `before → after` audit note/event, and `aired_episodes` is
 * never touched. `metadata_note` keeps provider/confidence/ambiguity for
 * traceability but no longer asks the user to review.
 */

import { all, get, getDb, run, transaction } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { nowIso } from '../../lib/util.ts';
import { getConfig } from '../../runtime.ts';
import { recordEvent } from '../../events.ts';
import { getMetadataDeps } from './deps.ts';
import { readMetadataCache, withMetadataInFlight, writeMetadataCache } from './cache.ts';
import { fetchBaikeMetadata } from './baike.ts';
import { fetchDoubanMetadata } from './douban.ts';
import {
  clearPosterForDrama,
  getPosterForDrama,
  linkPosterToDrama,
  storePoster,
} from './poster.ts';
import {
  METADATA_FAILURE_TTL_SECONDS,
  METADATA_PROVIDER_ORDER,
  METADATA_SUCCESS_TTL_SECONDS,
  TOTAL_BUDGET_MS,
  type DramaMetadataSuggestion,
  type MetadataProvider,
  type PosterAsset,
  type RawMetadataHit,
} from './types.ts';
import { purgeExpiredMetadataCache } from './cache.ts';
import { closeBaikeBrowser, releaseIdleBaikeBrowser } from './deps.ts';
import { dramaAliases } from '../catalog.ts';

interface DramaMetadataRow {
  id: number;
  title: string;
  year: number | null;
  total_episodes: number | null;
  poster_url: string | null;
  metadata_provider: string | null;
  metadata_confidence: number | null;
  metadata_fetched_at: string | null;
  metadata_note: string | null;
  // task-35
  media_type: string;
  // task-32 extras (006)
  synopsis: string | null;
  first_air_date: string | null;
  region: string | null;
  language: string | null;
  episode_runtime: string | null;
}

export interface MetadataDramaContext {
  id: number;
  title: string;
  aliases: string[];
  year: number | null;
  totalEpisodes: number | null;
  posterUrl: string | null;
}

export interface MetadataAuditRecord {
  metadataProvider: string | null;
  metadataConfidence: number | null;
  metadataFetchedAt: string | null;
  metadataNote: string | null;
  /** task-35: tv/variety/movie/unknown (first-class drama attribute). */
  mediaType: 'tv' | 'variety' | 'movie' | 'unknown';
  /** task-32 extra metadata exposed on `GET /api/dramas/:id`. */
  synopsis: string | null;
  cast: string[];
  directors: string[];
  firstAirDate: string | null;
  genres: string[];
  region: string | null;
  language: string | null;
  episodeRuntime: string | null;
}

export interface MetadataAppliedTotalEpisodes {
  before: number | null;
  after: number;
}

export interface MetadataAppliedPoster {
  replaced: boolean;
  before: string | null;
  after: string;
}

/** task-32: one extra field's before/after detail (only when it changed). */
export interface MetadataAppliedStringField {
  before: string | null;
  after: string;
}

export interface MetadataAppliedArrayField {
  before: string[];
  after: string[];
}

/** task-32: `applied` only lists extra fields whose value actually changed. */
export interface MetadataAppliedExtraFields {
  synopsis?: MetadataAppliedStringField;
  cast?: MetadataAppliedArrayField;
  directors?: MetadataAppliedArrayField;
  firstAirDate?: MetadataAppliedStringField;
  genres?: MetadataAppliedArrayField;
  region?: MetadataAppliedStringField;
  language?: MetadataAppliedStringField;
  episodeRuntime?: MetadataAppliedStringField;
}

/** task-30: detailed `applied` payload for the refresh endpoint. */
export interface MetadataApplied extends MetadataAppliedExtraFields {
  totalEpisodes?: MetadataAppliedTotalEpisodes;
  poster?: MetadataAppliedPoster;
  /** task-35: media type overwrite (unknown → tv/variety/movie, or correcting a wrong kind). */
  mediaType?: { before: 'tv' | 'variety' | 'movie' | 'unknown'; after: 'tv' | 'variety' | 'movie' };
  /** Legacy scalar mirrors kept for older clients. */
  totalEpisodesValue?: number;
  posterUrl?: string;
}

export interface MetadataRefreshResult {
  dramaId: number;
  /**
   * task-43 status contract:
   * - `applied`: a provider suggestion was found (its non-empty fields are applied
   *   by default; `applied` may be `{}` when nothing actually changed);
   * - `no_match`: no provider suggestion at all.
   * `suggested` is retained for wire compatibility with older clients but is never
   * emitted — metadata no longer requires manual confirmation.
   */
  status: 'applied' | 'suggested' | 'no_match';
  applied: MetadataApplied;
  /** First suggestion, kept for backward compatibility (`suggestions[0]`). */
  suggestion: DramaMetadataSuggestion | null;
  suggestions: DramaMetadataSuggestion[];
  providerNotes: string[];
  /** Human-readable Chinese summary (same text as `metadata_note`). */
  message: string;
  durationMs: number;
}

function normalizeTitle(raw: string): string {
  return raw.normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase();
}

function getDramaRow(dramaId: number): DramaMetadataRow | undefined {
  return get<DramaMetadataRow>(
    `SELECT id, title, year, total_episodes, poster_url,
            metadata_provider, metadata_confidence, metadata_fetched_at, metadata_note,
            media_type, synopsis, first_air_date,
            region, language, episode_runtime
       FROM dramas WHERE id = ?`,
    dramaId,
  );
}

/** Ordered child-table values (`drama_cast` / `drama_directors` / `drama_genres`). */
function dramaNameList(
  table: 'drama_cast' | 'drama_directors' | 'drama_genres',
  column: 'name' | 'genre',
  dramaId: number,
): string[] {
  return all<{ value: string }>(
    `SELECT ${column} AS value FROM ${table} WHERE drama_id = ? ORDER BY sort_order ASC, ${column} ASC`,
    dramaId,
  ).map((row) => row.value);
}

function dramaCast(dramaId: number): string[] {
  return dramaNameList('drama_cast', 'name', dramaId);
}

function dramaDirectors(dramaId: number): string[] {
  return dramaNameList('drama_directors', 'name', dramaId);
}

function dramaGenres(dramaId: number): string[] {
  return dramaNameList('drama_genres', 'genre', dramaId);
}

/** Ordered, trimmed, de-duplicated, non-empty strings. */
function uniqueList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Replaces one drama child list (transaction when called standalone). */
function replaceDramaNameList(
  table: 'drama_cast' | 'drama_directors' | 'drama_genres',
  column: 'name' | 'genre',
  dramaId: number,
  values: readonly string[],
): void {
  const apply = (): void => {
    run(`DELETE FROM ${table} WHERE drama_id = ?`, dramaId);
    uniqueList(values).forEach((value, index) => {
      run(
        `INSERT INTO ${table} (drama_id, ${column}, sort_order) VALUES (?, ?, ?)`,
        dramaId,
        value,
        index,
      );
    });
  };
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

function toContext(row: DramaMetadataRow): MetadataDramaContext {
  return {
    id: row.id,
    title: row.title,
    aliases: dramaAliases(row.id),
    year: row.year,
    totalEpisodes: row.total_episodes,
    posterUrl: row.poster_url,
  };
}

/** Unique queries: drama title first, then aliases (deduplicated, max 3). */
export function metadataQueries(ctx: MetadataDramaContext): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [ctx.title, ...ctx.aliases]) {
    const value = raw.trim();
    const key = normalizeTitle(value);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
    if (result.length >= 3) break;
  }
  return result;
}

function seasonOfTitle(raw: string): number | null {
  const match = /第\s*([0-9]{1,2}|[一二三四五六七八九十两]{1,3})\s*季/.exec(raw);
  if (!match) return null;
  const text = match[1] ?? '';
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  const map: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  return map[text] ?? null;
}

/**
 * Confidence + ambiguity rules from the feasibility report §5:
 * title exact + year match + episodes → 0.9; exact without year → 0.75; season
 * prefix without disambiguation → ≤0.6 + ambiguous; contains-only → 0.4.
 */
export function computeSuggestion(
  ctx: MetadataDramaContext,
  hit: RawMetadataHit,
  fetchedAt: string,
): DramaMetadataSuggestion {
  const titleNorm = normalizeTitle(ctx.title);
  const aliasNorms = ctx.aliases.map(normalizeTitle).filter((item) => item !== '');
  const matchedNorm = normalizeTitle(hit.matchedTitle);
  const sameTitle = matchedNorm === titleNorm || aliasNorms.includes(matchedNorm);
  const contains =
    matchedNorm !== '' && (matchedNorm.includes(titleNorm) || titleNorm.includes(matchedNorm));
  const hitYear =
    hit.firstAirDate !== null && /^\d{4}/.test(hit.firstAirDate)
      ? Number.parseInt(hit.firstAirDate.slice(0, 4), 10)
      : null;
  const yearMatches = ctx.year !== null && hitYear === ctx.year;
  const yearConflicts = ctx.year !== null && hitYear !== null && hitYear !== ctx.year;
  const notes: string[] = [];
  if (hit.note) notes.push(hit.note);
  let confidence: number;
  let ambiguous = hit.ambiguous;

  if (sameTitle) {
    if (ctx.year === null) confidence = hit.totalEpisodes !== null ? 0.75 : 0.6;
    else if (yearMatches) confidence = hit.totalEpisodes !== null ? 0.9 : 0.75;
    else if (hitYear === null) confidence = hit.totalEpisodes !== null ? 0.75 : 0.6;
    else confidence = 0.6;
  } else if (contains) {
    confidence = 0.4;
    ambiguous = true;
    notes.push('标题仅包含匹配，需人工确认');
  } else {
    confidence = 0.2;
    ambiguous = true;
    notes.push('标题不匹配，仅作参考');
  }

  if (hit.season !== null) {
    const queriedSeason = seasonOfTitle(`${ctx.title} ${ctx.aliases.join(' ')}`);
    if (queriedSeason !== hit.season) {
      ambiguous = true;
      confidence = Math.min(confidence, 0.6);
      notes.push(`条目为第 ${hit.season} 季，与剧名标注不一致，需人工确认`);
    }
  }
  if (yearConflicts) {
    notes.push(`年份不一致（条目 ${hitYear}，剧集 ${ctx.year}）`);
  }
  // task-32/D3: a page without 集数 (e.g. the infoBox-less variant or a generic
  // baike.png logo hit) must never be treated as a high-confidence match that
  // overwrites existing data; keep it as a low-confidence suggestion only.
  if (hit.totalEpisodes === null) {
    confidence = Math.min(confidence, 0.4);
    notes.push('未解析到总集数，按低置信处理（不自动覆盖）');
  }

  const ttlSeconds = METADATA_SUCCESS_TTL_SECONDS;
  return {
    provider: hit.provider,
    providerItemId: hit.providerItemId,
    matchedTitle: hit.matchedTitle,
    totalEpisodes: hit.totalEpisodes,
    season: hit.season,
    firstAirDate: hit.firstAirDate,
    mediaType: hit.mediaType ?? null,
    synopsis: hit.synopsis ?? null,
    cast: hit.cast ?? [],
    directors: hit.directors ?? [],
    genres: hit.genres ?? [],
    region: hit.region ?? null,
    language: hit.language ?? null,
    episodeRuntime: hit.episodeRuntime ?? null,
    poster: null,
    posterUrl: hit.posterUrl,
    confidence,
    ambiguous,
    note: notes.length > 0 ? notes.join('；') : null,
    sourceUrl: hit.sourceUrl,
    fetchedAt,
    ttlSeconds,
  };
}

interface ProviderQueryOutcome {
  hit: RawMetadataHit | null;
  captcha: boolean;
  note: string | null;
}

async function queryProvider(
  provider: MetadataProvider,
  query: string,
  options: { force: boolean; deadlineMs: number },
): Promise<ProviderQueryOutcome> {
  const deps = getMetadataDeps();
  if (!options.force) {
    const cached = readMetadataCache(provider, query);
    if (cached) {
      return {
        hit: cached.hit,
        captcha: cached.captcha,
        note: cached.hit ? '缓存命中' : cached.reason,
      };
    }
  }
  return withMetadataInFlight(`${provider}:${normalizeTitle(query)}`, async () => {
    const fetched =
      provider === 'baike'
        ? await fetchBaikeMetadata(query, { deadlineMs: options.deadlineMs })
        : await fetchDoubanMetadata(query, { deadlineMs: options.deadlineMs });
    const payload = {
      hit: fetched.hit,
      captcha: 'captcha' in fetched ? fetched.captcha : false,
      reason: fetched.note,
      failed: fetched.hit === null,
    };
    writeMetadataCache(provider, query, payload);
    return {
      hit: fetched.hit,
      captcha: payload.captcha,
      note: fetched.note,
    };
  });
}

const EXTRA_FIELD_LABELS: Record<keyof MetadataAppliedExtraFields, string> = {
  synopsis: '剧情简介',
  cast: '主演',
  directors: '导演',
  firstAirDate: '首播日期',
  genres: '类型',
  region: '地区',
  language: '语言',
  episodeRuntime: '单集时长',
};

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * task-48: douban only knows the year for many entries and encodes it as
 * `YYYY-01-01` — a placeholder, not a real first-air date.
 */
function isPlaceholderFirstAirDate(value: string | null): boolean {
  return value !== null && /^\d{4}-01-01$/.test(value);
}

/** task-48: existing field values were filled by 百度百科 (provider or note marker). */
function storedMetadataFromBaike(row: DramaMetadataRow): boolean {
  return row.metadata_provider === 'baike' || /百度百科|保留百科/.test(row.metadata_note ?? '');
}

const PROVIDER_LABELS: Record<string, string> = {
  baike: '百度百科',
  douban: '豆瓣',
  manual: '手动',
};

function buildAuditNote(input: {
  chosen: DramaMetadataSuggestion | null;
  applicable: DramaMetadataSuggestion | null;
  beforeTotal: number | null;
  totalUpdate: MetadataAppliedTotalEpisodes | null;
  posterUpdate: MetadataAppliedPoster | null;
  extraUpdates: MetadataAppliedExtraFields;
  mediaUpdate: { before: 'tv' | 'variety' | 'movie' | 'unknown'; after: 'tv' | 'variety' | 'movie' } | null;
  overwroteManual: boolean;
  overwroteManualMediaType: boolean;
  providerNotes: string[];
  /** task-48: reasons for fields preserved/skipped during provider merge. */
  preserveNotes: string[];
}): string {
  const source = input.applicable ?? input.chosen;
  if (source === null) {
    return input.providerNotes.length > 0
      ? `未自动应用：${input.providerNotes.join('；')}`
      : '未找到可用的元数据建议';
  }
  const changeParts: string[] = [];
  if (input.totalUpdate !== null) {
    changeParts.push(`总集数 ${input.totalUpdate.before ?? '空'} → ${input.totalUpdate.after}`);
  }
  if (input.posterUpdate !== null) {
    changeParts.push(input.posterUpdate.before === null ? '封面已补齐' : '海报已更新');
  }
  if (input.mediaUpdate !== null) {
    const mediaLabel =
      input.mediaUpdate.after === 'movie'
        ? '电影'
        : input.mediaUpdate.after === 'variety'
          ? '综艺节目'
          : '电视剧';
    changeParts.push(`媒体类型：${mediaLabel}`);
  }
  const extraKeys = Object.keys(input.extraUpdates) as (keyof MetadataAppliedExtraFields)[];
  if (extraKeys.length > 0) {
    changeParts.push(extraKeys.map((key) => EXTRA_FIELD_LABELS[key]).join('、'));
  }

  // task-43: metadata is applied by default, including low-confidence/ambiguous
  // suggestions; the audit note keeps provider/confidence/ambiguity for traceability
  // but no longer reads as "needs manual review".
  const label = PROVIDER_LABELS[source.provider] ?? source.provider;
  const meta = `置信度 ${source.confidence.toFixed(2)}${source.ambiguous ? '，歧义' : ''}`;
  const prefix =
    changeParts.length > 0
      ? `自动应用：${label}（${meta}）更新 ${changeParts.join('、')}`
      : `自动检查：${label}（${meta}），无字段变化`;

  const tail: string[] = [];
  if (input.overwroteManual) tail.push('覆盖了手动值');
  if (input.overwroteManualMediaType) tail.push('覆盖了手动媒体类型');
  tail.push(...input.preserveNotes);
  tail.push(...input.providerNotes);
  return [prefix, ...tail].join('；');
}

/**
 * Runs the provider chain and applies safe results. Must be called through the
 * global queue (`runMetadataSerial`) so only one enrichment runs at a time.
 */
export async function refreshDramaMetadata(
  dramaId: number,
  options: { force?: boolean } = {},
): Promise<MetadataRefreshResult> {
  const deps = getMetadataDeps();
  const startedAt = deps.now().getTime();
  const deadlineMs = startedAt + TOTAL_BUDGET_MS;
  const row = getDramaRow(dramaId);
  if (!row) throw errors.notFound('剧集不存在');
  const ctx = toContext(row);
  const queries = metadataQueries(ctx);
  const suggestions: DramaMetadataSuggestion[] = [];
  const providerNotes: string[] = [];
  let chosen: DramaMetadataSuggestion | null = null;

  for (const provider of METADATA_PROVIDER_ORDER) {
    if (deps.now().getTime() + 1_500 > deadlineMs) {
      providerNotes.push('总预算不足，跳过后续 provider');
      break;
    }
    const providerDeadline =
      provider === 'baike' ? Math.min(deadlineMs, startedAt + 12_000) : deadlineMs;
    let providerHit: RawMetadataHit | null = null;
    for (const query of queries) {
      if (deps.now().getTime() + 1_200 > providerDeadline) break;
      const outcome = await queryProvider(provider, query, {
        force: options.force === true,
        deadlineMs: providerDeadline,
      });
      if (outcome.captcha) {
        providerNotes.push(`${provider}：触发验证码/403，已熔断（本次跳过）`);
      }
      if (outcome.hit) {
        providerHit = outcome.hit;
        const suggestion = computeSuggestion(ctx, outcome.hit, deps.now().toISOString());
        suggestions.push(suggestion);
        if (chosen === null || suggestion.confidence > chosen.confidence) chosen = suggestion;
        break;
      }
    }
    if (chosen !== null && chosen.confidence >= 0.75 && !chosen.ambiguous) break;
  }

  // task-43 (user decision): metadata is applied by DEFAULT, including
  // low-confidence and ambiguous suggestions. Provider/confidence/ambiguity are
  // still audited in the note/event, but no longer gate writes. Filling empty
  // fields and overwriting existing ones (including manual) both happen here.
  const applicable: DramaMetadataSuggestion | null = chosen;
  const beforeTotal = ctx.totalEpisodes;
  const beforePoster = ctx.posterUrl;
  let totalUpdate: MetadataAppliedTotalEpisodes | null = null;
  let posterUpdate: MetadataAppliedPoster | null = null;
  let mediaUpdate: { before: 'tv' | 'variety' | 'movie' | 'unknown'; after: 'tv' | 'variety' | 'movie' } | null = null;

  if (
    applicable !== null &&
    applicable.totalEpisodes !== null &&
    applicable.totalEpisodes !== beforeTotal
  ) {
    totalUpdate = { before: beforeTotal, after: applicable.totalEpisodes };
  }

  // task-32: extra fields only write non-empty provider values (never clear an
  // existing value with null/[]); task-43 applies them regardless of confidence.
  const beforeSynopsis = row.synopsis;
  const beforeCast = dramaCast(row.id);
  const beforeDirectors = dramaDirectors(row.id);
  const beforeGenres = dramaGenres(row.id);
  const extraUpdates: MetadataAppliedExtraFields = {};
  const preserveNotes: string[] = [];
  if (applicable !== null) {
    // task-48 provider merge policy:
    // - existing 百科-owned fields are never overwritten by a later 豆瓣 suggestion;
    // - a 豆瓣 `YYYY-01-01` placeholder never overwrites an existing real date
    //   (it may fill an empty field, and that is flagged in the note);
    // - reverse direction (百科 overwriting 豆瓣/manual) stays allowed.
    const fromDouban = applicable.provider === 'douban';
    const protectBaikeFields = fromDouban && storedMetadataFromBaike(row);
    const preservedFields: string[] = [];
    const protect = (label: string, currentNonEmpty: boolean): boolean => {
      if (protectBaikeFields && currentNonEmpty) {
        preservedFields.push(label);
        return true;
      }
      return false;
    };

    // task-35: tv/movie classification is applied by default too.
    if (applicable.mediaType !== null && applicable.mediaType !== row.media_type) {
      mediaUpdate = {
        before: (row.media_type as 'tv' | 'variety' | 'movie' | 'unknown') ?? 'unknown',
        after: applicable.mediaType,
      };
    }
    if (
      applicable.synopsis !== null &&
      applicable.synopsis !== beforeSynopsis &&
      !protect('简介', beforeSynopsis !== null)
    ) {
      extraUpdates.synopsis = { before: beforeSynopsis, after: applicable.synopsis };
    }
    if (
      applicable.cast.length > 0 &&
      !sameStringArray(applicable.cast, beforeCast) &&
      !protect('主演', beforeCast.length > 0)
    ) {
      extraUpdates.cast = { before: beforeCast, after: applicable.cast };
    }
    if (
      applicable.directors.length > 0 &&
      !sameStringArray(applicable.directors, beforeDirectors) &&
      !protect('导演', beforeDirectors.length > 0)
    ) {
      extraUpdates.directors = { before: beforeDirectors, after: applicable.directors };
    }
    if (
      applicable.genres.length > 0 &&
      !sameStringArray(applicable.genres, beforeGenres) &&
      !protect('类型', beforeGenres.length > 0)
    ) {
      extraUpdates.genres = { before: beforeGenres, after: applicable.genres };
    }
    if (applicable.firstAirDate !== null && applicable.firstAirDate !== row.first_air_date) {
      const placeholder = fromDouban && isPlaceholderFirstAirDate(applicable.firstAirDate);
      const hasExistingDate = row.first_air_date !== null;
      if (protectBaikeFields && hasExistingDate) {
        preservedFields.push('首播日期');
        preserveNotes.push('保留百科日期（跳过豆瓣建议）');
      } else if (placeholder && hasExistingDate) {
        preserveNotes.push(
          `跳过豆瓣占位日期 ${applicable.firstAirDate}（不覆盖已有 ${row.first_air_date}）`,
        );
      } else {
        extraUpdates.firstAirDate = {
          before: row.first_air_date,
          after: applicable.firstAirDate,
        };
        if (placeholder) preserveNotes.push('首播日期来自豆瓣占位（仅年份）');
      }
    }
    if (applicable.region !== null && applicable.region !== row.region && !protect('地区', row.region !== null)) {
      extraUpdates.region = { before: row.region, after: applicable.region };
    }
    if (
      applicable.language !== null &&
      applicable.language !== row.language &&
      !protect('语言', row.language !== null)
    ) {
      extraUpdates.language = { before: row.language, after: applicable.language };
    }
    if (
      applicable.episodeRuntime !== null &&
      applicable.episodeRuntime !== row.episode_runtime &&
      !protect('单集时长', row.episode_runtime !== null)
    ) {
      extraUpdates.episodeRuntime = {
        before: row.episode_runtime,
        after: applicable.episodeRuntime,
      };
    }
    if (preservedFields.length > 0) {
      preserveNotes.unshift(`保留百科${preservedFields.join('、')}（跳过豆瓣覆盖）`);
    }
  }

  // Poster localisation + overwrite (any suggestion with a poster URL; a failed
  // download never blocks the episode-count write).
  if (applicable !== null && applicable.posterUrl !== null) {
    const dataDir = getConfig().dataDir;
    const referer = applicable.provider === 'douban' ? 'https://movie.douban.com/' : undefined;
    const asset = await storePoster({
      sourceUrl: applicable.posterUrl,
      referer,
      dataDir,
      deadlineMs,
    });
    if (asset) {
      const nextPosterUrl = `/api/dramas/${dramaId}/poster`;
      const oldLocal = await getPosterForDrama(dataDir, dramaId);
      const sameFile = oldLocal !== null && oldLocal.sha256 === asset.sha256;
      const sameUrl = beforePoster === nextPosterUrl;
      if (!(sameFile && sameUrl)) {
        await linkPosterToDrama(dataDir, dramaId, asset);
        posterUpdate = {
          replaced: beforePoster !== null,
          before: beforePoster,
          after: nextPosterUrl,
        };
      }
      applicable.poster = asset;
    } else {
      applicable.note = [applicable.note, '封面下载/校验失败（已跳过，不影响集数）']
        .filter(Boolean)
        .join('；');
    }
  }

  const changed =
    totalUpdate !== null ||
    posterUpdate !== null ||
    mediaUpdate !== null ||
    Object.keys(extraUpdates).length > 0;
  const overwroteManual = row.metadata_provider === 'manual' && changed;
  const overwroteManualMediaType = row.metadata_provider === 'manual' && mediaUpdate !== null;
  const auditProvider = (applicable ?? chosen)?.provider ?? null;
  const auditConfidence = (applicable ?? chosen)?.confidence ?? null;
  const note = buildAuditNote({
    chosen,
    applicable,
    beforeTotal,
    totalUpdate,
    posterUpdate,
    extraUpdates,
    mediaUpdate,
    overwroteManual,
    overwroteManualMediaType,
    providerNotes,
    preserveNotes,
  });

  const assignments: string[] = [
    'metadata_provider = COALESCE(?, metadata_provider)',
    'metadata_confidence = COALESCE(?, metadata_confidence)',
    'metadata_fetched_at = ?',
    'metadata_note = ?',
  ];
  const values: (string | number | null)[] = [
    auditProvider,
    auditConfidence,
    deps.now().toISOString(),
    note,
  ];
  if (totalUpdate !== null) {
    assignments.push('total_episodes = ?');
    values.push(totalUpdate.after);
  }
  if (posterUpdate !== null) {
    assignments.push('poster_url = ?');
    values.push(posterUpdate.after);
  }
  if (mediaUpdate !== null) {
    assignments.push('media_type = ?');
    values.push(mediaUpdate.after);
  }
  if (extraUpdates.synopsis) {
    assignments.push('synopsis = ?');
    values.push(extraUpdates.synopsis.after);
  }
  if (extraUpdates.firstAirDate) {
    assignments.push('first_air_date = ?');
    values.push(extraUpdates.firstAirDate.after);
  }
  if (extraUpdates.region) {
    assignments.push('region = ?');
    values.push(extraUpdates.region.after);
  }
  if (extraUpdates.language) {
    assignments.push('language = ?');
    values.push(extraUpdates.language.after);
  }
  if (extraUpdates.episodeRuntime) {
    assignments.push('episode_runtime = ?');
    values.push(extraUpdates.episodeRuntime.after);
  }
  values.push(dramaId);
  transaction(() => {
    run(`UPDATE dramas SET ${assignments.join(', ')} WHERE id = ?`, ...values);
    // Task-32 arrays live in the child tables only.
    if (extraUpdates.cast) replaceDramaNameList('drama_cast', 'name', dramaId, extraUpdates.cast.after);
    if (extraUpdates.directors) {
      replaceDramaNameList('drama_directors', 'name', dramaId, extraUpdates.directors.after);
    }
    if (extraUpdates.genres) {
      replaceDramaNameList('drama_genres', 'genre', dramaId, extraUpdates.genres.after);
    }
  });

  // One audit event per refresh, only when something actually changed.
  if (changed) {
    recordEvent({
      category: 'metadata',
      refType: 'drama',
      refId: dramaId,
      message: note,
      data: {
        before: { totalEpisodes: beforeTotal, posterUrl: beforePoster },
        after: {
          totalEpisodes: totalUpdate?.after ?? beforeTotal,
          posterUrl: posterUpdate?.after ?? beforePoster,
        },
        provider: auditProvider,
        confidence: auditConfidence,
        overwroteManual,
        posterReplaced: posterUpdate?.replaced ?? false,
        fields: Object.keys(extraUpdates),
        mediaType: mediaUpdate
          ? { before: mediaUpdate.before, after: mediaUpdate.after }
          : undefined,
        preserved: preserveNotes.length > 0 ? preserveNotes : undefined,
      },
    });
  }

  const applied: MetadataApplied = {
    ...(totalUpdate
      ? { totalEpisodes: totalUpdate, totalEpisodesValue: totalUpdate.after }
      : {}),
    ...(posterUpdate ? { poster: posterUpdate, posterUrl: posterUpdate.after } : {}),
    ...(mediaUpdate ? { mediaType: mediaUpdate } : {}),
    ...extraUpdates,
  };
  const suggestion = suggestions[0] ?? null;
  // task-43: note/event already carry provider/confidence/ambiguity; no
  // "needs manual review" wording is emitted anymore.
  const message = note;
  const durationMs = deps.now().getTime() - startedAt;
  deps.logger({
    event: 'refresh',
    durationMs,
    confidence: auditConfidence ?? undefined,
  });
  return {
    dramaId,
    // task-43 status contract: applied when a suggestion was applied (even if the
    // values happened to be unchanged → applied with `applied={}`), no_match when
    // no provider suggestion exists. `suggested` is kept only for type compatibility.
    status: suggestions.length > 0 ? 'applied' : 'no_match',
    applied,
    suggestion,
    suggestions,
    providerNotes,
    message,
    durationMs,
  };
}

export function metadataAuditRecord(dramaId: number): MetadataAuditRecord {
  const row = getDramaRow(dramaId);
  if (!row) throw errors.notFound('剧集不存在');
  return {
    metadataProvider: row.metadata_provider,
    metadataConfidence: row.metadata_confidence,
    metadataFetchedAt: row.metadata_fetched_at,
    metadataNote: row.metadata_note,
    mediaType: (row.media_type as 'tv' | 'variety' | 'movie' | 'unknown') ?? 'unknown',
    synopsis: row.synopsis,
    cast: dramaCast(row.id),
    directors: dramaDirectors(row.id),
    firstAirDate: row.first_air_date,
    genres: dramaGenres(row.id),
    region: row.region,
    language: row.language,
    episodeRuntime: row.episode_runtime,
  };
}

export interface ManualMetadataInput {
  totalEpisodes?: number | null;
  poster?: string | null;
  /** task-35: manual tv/variety/movie/unknown (provider=manual, confidence=1). */
  mediaType?: 'tv' | 'variety' | 'movie' | 'unknown';
  synopsis?: string | null;
  cast?: string[] | null;
  directors?: string[] | null;
  firstAirDate?: string | null;
  genres?: string[] | null;
  region?: string | null;
  language?: string | null;
  episodeRuntime?: string | null;
}

/**
 * Manual override: provider=manual, confidence=1. A later high-confidence
 * automatic refresh may overwrite it (user chose option 2); that is recorded as
 * “覆盖了手动值” in the audit note/event.
 */
export async function applyManualMetadata(
  dramaId: number,
  input: ManualMetadataInput,
): Promise<MetadataAuditRecord> {
  const row = getDramaRow(dramaId);
  if (!row) throw errors.notFound('剧集不存在');
  const assignments: string[] = [];
  const params: (string | number | null)[] = [];
  const pushString = (column: string, value: string | null): void => {
    assignments.push(`${column} = ?`);
    params.push(value);
  };
  if (input.totalEpisodes !== undefined) {
    assignments.push('total_episodes = ?');
    params.push(input.totalEpisodes);
  }
  if (input.poster !== undefined) {
    assignments.push('poster_url = ?');
    params.push(input.poster);
    if (input.poster === null) {
      await clearPosterForDrama(getConfig().dataDir, dramaId);
    }
  }
  if (input.synopsis !== undefined) pushString('synopsis', input.synopsis);
  if (input.mediaType !== undefined) {
    assignments.push('media_type = ?');
    params.push(input.mediaType);
  }
  if (input.firstAirDate !== undefined) pushString('first_air_date', input.firstAirDate);
  if (input.region !== undefined) pushString('region', input.region);
  if (input.language !== undefined) pushString('language', input.language);
  if (input.episodeRuntime !== undefined) pushString('episode_runtime', input.episodeRuntime);
  const note = '用户手动覆盖元数据';
  transaction(() => {
    run(
      `UPDATE dramas SET ${assignments.length > 0 ? `${assignments.join(', ')}, ` : ''}
         metadata_provider = 'manual', metadata_confidence = 1, metadata_fetched_at = ?, metadata_note = ?
       WHERE id = ?`,
      ...params,
      nowIso(),
      note,
      dramaId,
    );
    // Manual cast/directors/genres replace the child tables (`[]` clears them).
    if (input.cast !== undefined) replaceDramaNameList('drama_cast', 'name', dramaId, input.cast ?? []);
    if (input.directors !== undefined) {
      replaceDramaNameList('drama_directors', 'name', dramaId, input.directors ?? []);
    }
    if (input.genres !== undefined) {
      replaceDramaNameList('drama_genres', 'genre', dramaId, input.genres ?? []);
    }
  });
  return metadataAuditRecord(dramaId);
}

export function dramaPosterFile(
  dramaId: number,
): Promise<{ absolutePath: string; mimeType: string; bytes: number } | null> {
  return getPosterForDrama(getConfig().dataDir, dramaId);
}

/** Worker maintenance: purge expired cache rows and close an idle Chromium. */
export async function runMetadataMaintenance(maxIdleMs = 30 * 60 * 1000): Promise<void> {
  purgeExpiredMetadataCache();
  await releaseIdleBaikeBrowser(maxIdleMs);
}

/** Test hook: reset provider runtime (breaker/rate-limit) and close Chromium. */
export async function resetMetadataRuntimeForTests(): Promise<void> {
  const { resetBaikeRuntimeForTests } = await import('./baike.ts');
  const { resetDoubanRuntimeForTests } = await import('./douban.ts');
  resetBaikeRuntimeForTests();
  resetDoubanRuntimeForTests();
  await closeBaikeBrowser();
}

export { purgeExpiredMetadataCache };

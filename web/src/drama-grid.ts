/**
 * The one owner of "what does one cell of the episode grid mean".
 *
 * Input: the drama DTO (episodes + coverage) and two page-level facts (the aired
 * boundary used by the upcoming tooltip, and whether first-creation catch-up is
 * still running). Output: every field the grid button renders — visible text,
 * tooltip, aria name, tone class, disabled flag and click target — plus the
 * per-state tally.
 *
 * Nothing here touches the DOM or React: `server/test/133-drama-grid.test.ts`
 * imports this module directly, which is the test surface the page never had.
 *
 * Two naming modes live behind the same interface:
 *  - episode mode (`coverage.mode !== 'date'`): cells are `第 N 集`, six states
 *    (已入库 / 未播出 / 待回补 / 未定位 / 缺集 / 未入库).
 *  - date mode (`coverage.mode === 'date'`): cells are `YYYY-MM-DD` (+ `上`/`下`
 *    for a split 期), and coverage carries "has a candidate" (`可补`) and
 *    "observed but not archived" (`已观测未入库`) separately, so the state union
 *    gains `downloadable` and `observed`.
 *
 * Precedence is fixed and covered by tests:
 *   archived > upcoming > downloadable(date only) > catchup_pending > unlocated > missing/observed/absent
 * i.e. a media row wins over every coverage list, and a missing unit that has a
 * candidate (`downloadableMissing`) is `missing`, not `unlocated`.
 */
import type {
  CoverageDTO,
  CoverageMissing,
  DramaDTO,
  EpisodeDTO,
  MediaFileDTO,
} from './types.ts';

/* ------------------------------------------------------------------ */
/* ownership — the ADR-0007 seam                                      */
/* ------------------------------------------------------------------ */

/** Only the two fields either side of the wire needs; keeps this DOM-free. */
export interface MediaFileLike {
  verifyState?: string | null;
}

/** Shape shared by `EpisodeDTO` and the library's episode rows. */
export interface OwnedEpisodeLike {
  hasMedia?: boolean;
  mediaFileId?: number | null;
  mediaFiles?: readonly (MediaFileLike | MediaFileDTO)[] | null;
}

/**
 * "Does this episode own a media file?" for the wire the web actually receives.
 *
 * `/api/dramas/:id` only sends `hasMedia` / `mediaFileId` (no per-file
 * `verifyState`), so this is the only answer the grid can give today. Library
 * rows send `mediaFiles` only, which lands on the same `length > 0` rule the
 * inventory used to spell out itself.
 */
export function episodeHasMedia(episode: OwnedEpisodeLike | null | undefined): boolean {
  if (!episode) return false;
  if (typeof episode.hasMedia === 'boolean') return episode.hasMedia;
  if (episode.mediaFileId != null) return true;
  return hasMediaFiles(episode.mediaFiles);
}

/** The same rule on a file list — the shape the library rows and the tests hand in. */
export function hasMediaFiles(files?: readonly unknown[] | null): boolean {
  return (files?.length ?? 0) > 0;
}

/**
 * ADR-0007 reading of the same question: `verify_state: 'missing'` rows are
 * audit evidence, not availability. Exported as the seam to switch to — the
 * grid and the inventory deliberately do not call it yet, because switching
 * changes what the pages render for an episode whose only file is missing
 * (see `133-drama-grid.test.ts` and the slice report).
 */
export function hasUsableMedia(files?: readonly MediaFileLike[] | null): boolean {
  return (files ?? []).some((file) => (file.verifyState ?? '') !== 'missing');
}

/* ------------------------------------------------------------------ */
/* naming — dates and episode numbers                                 */
/* ------------------------------------------------------------------ */

export function seasonOfEpisode(episode: EpisodeDTO): number {
  return episode.season ?? 1;
}

export function numberOfEpisode(episode: EpisodeDTO): number {
  return episode.episode ?? 0;
}

/** Flattens `episodes[]` (or `seasons[].episodes[]`) into one list. */
export function flattenEpisodes(drama: DramaDTO | null): EpisodeDTO[] {
  if (!drama) return [];
  if (Array.isArray(drama.episodes) && drama.episodes.length > 0) return drama.episodes;
  const result: EpisodeDTO[] = [];
  for (const season of drama.seasons ?? []) {
    const seasonNumber = season.number ?? season.season ?? 1;
    for (const episode of season.episodes ?? []) {
      result.push({ ...episode, season: episode.season ?? seasonNumber });
    }
  }
  return result;
}

/** Date-mode cell label: `YYYY-MM-DD`, plus ` 上` / ` 下` for a split part. */
export function formatDateCellLabel(airDate: string, part?: number | null): string {
  const base = airDate.trim();
  if (part === 1) return `${base} 上`;
  if (part === 2) return `${base} 下`;
  return base;
}

export function splitDateCellLabel(label: string): { date: string; part: number | null } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:\s*(上|下))?$/.exec(label.trim());
  if (!match) return null;
  return {
    date: match[1]!,
    part: match[2] === '上' ? 1 : match[2] === '下' ? 2 : null,
  };
}

/** Compact grid text; the full label stays in the title/aria name. */
export function dateCellDisplay(label: string): string {
  const parsed = splitDateCellLabel(label);
  if (!parsed) return label;
  const suffix = parsed.part === 1 ? '上' : parsed.part === 2 ? '下' : '';
  return `${parsed.date.slice(5)}${suffix}`;
}

/** Synthetic date-mode episode key: `YYYYMMDD * 10 + (part ?? 0)`. */
export function episodeKeyFromDateLabel(label: string): number | null {
  const parsed = splitDateCellLabel(label);
  if (!parsed) return null;
  return Number(parsed.date.replace(/-/g, '')) * 10 + (parsed.part ?? 0);
}

/** Inverse of {@link episodeKeyFromDateLabel}; tolerates legacy 8-digit date keys. */
export function dateLabelFromEpisodeKey(episode?: number | null): string | null {
  if (typeof episode !== 'number' || !Number.isInteger(episode) || episode <= 0) return null;
  if (episode >= 100000000) {
    const part = episode % 10;
    const base = Math.floor(episode / 10);
    if (base < 20000101 || base > 20991231 || part > 2) return null;
    const text = String(base);
    return formatDateCellLabel(
      `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`,
      part === 0 ? null : part,
    );
  }
  if (episode >= 20000101 && episode <= 20991231) {
    const text = String(episode);
    return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* media library naming                                               */
/* ------------------------------------------------------------------ */

/** What one media-library chip says, in either naming mode. */
export interface EpisodeCellLabel {
  /** Chip text: `10-29上` in date mode, the plain number otherwise. */
  display: string;
  /** Full name for `title` / `aria-label`: `2026-10-29 上` or `第 12 集`. */
  label: string;
  /** True when the number is a synthetic `YYYYMMDD * 10 + part` date key. */
  dateMode: boolean;
}

const UNKNOWN_EPISODE_LABEL: EpisodeCellLabel = { display: '—', label: '未知集', dateMode: false };

/**
 * `/api/library` hands the media library synthetic keys (`YYYYMMDD * 10 + part`
 * for date-driven shows), so those rows must be named the same way the drama
 * grid names them. This is the single owner of that mapping: the page renders
 * `display` and never re-derives a date itself.
 */
export function mediaEpisodeLabel(episodeNumber?: number | null): EpisodeCellLabel {
  if (typeof episodeNumber !== 'number' || !Number.isInteger(episodeNumber) || episodeNumber <= 0) {
    return { ...UNKNOWN_EPISODE_LABEL };
  }
  const dateLabel = dateLabelFromEpisodeKey(episodeNumber);
  if (dateLabel) {
    return { display: dateCellDisplay(dateLabel), label: dateLabel, dateMode: true };
  }
  // Nine digits that are not a valid date key are machine data, not an episode
  // number: printing `第 202610223 集` is exactly the bug this replaces.
  if (episodeNumber >= 100000000) return { ...UNKNOWN_EPISODE_LABEL };
  return { display: String(episodeNumber), label: `第 ${episodeNumber} 集`, dateMode: false };
}

/* ------------------------------------------------------------------ */
/* coverage keys                                                      */
/* ------------------------------------------------------------------ */

/** `season:episode` keys; bare numbers keep the legacy season-1 reading. */
export function coverageEpisodeKeys(items?: Array<number | CoverageMissing>): Set<string> {
  const result = new Set<string>();
  for (const item of items ?? []) {
    let season = 1;
    let episode = 0;
    if (typeof item === 'number') {
      episode = item;
    } else {
      season = item.season ?? 1;
      episode = item.episode ?? item.episodeNumber ?? 0;
    }
    if (episode > 0) result.add(`${season}:${episode}`);
  }
  return result;
}

export function missingEpisodeKeys(coverage?: CoverageDTO | null): Set<string> {
  return coverageEpisodeKeys(coverage?.missing);
}

/** Episodes past the aired boundary; they must not be queued as downloads. */
export function upcomingEpisodeKeys(coverage?: CoverageDTO | null): Set<string> {
  return coverageEpisodeKeys(coverage?.upcoming);
}

/* ------------------------------------------------------------------ */
/* the grid                                                           */
/* ------------------------------------------------------------------ */

/**
 * Episode mode uses the six states the grid has always rendered; date mode adds
 * `downloadable` (可补) and `observed` (已观测未入库) because the date coverage
 * lists carry those two facts separately.
 */
export type CellState =
  | 'archived'
  | 'upcoming'
  | 'catchup_pending'
  | 'unlocated'
  | 'missing'
  | 'absent'
  | 'downloadable'
  | 'observed';

export interface GridCounts {
  have: number;
  /** Every gap the grid shows: missing / unlocated / catchup_pending / downloadable. */
  missing: number;
  upcoming: number;
  total: number;
}

export interface GridQueueTarget {
  season: number;
  episode: number;
  /** Label handed to the download flash (a number in episode mode, the date in date mode). */
  label?: string;
}

export interface GridCell {
  /** Stable React key; also the `queueingEpisode` token. */
  key: string;
  kind: 'episode' | 'date';
  season: number;
  /** Episode number; `null` when the date label has no synthetic key. */
  episode: number | null;
  /** Full label used by the tooltip and aria name. */
  label: string;
  /** What the button shows when no spinner is running. */
  display: string;
  state: CellState;
  stateText: string;
  /** Extra class names after `episode-cell` (`have` / `upcoming` / `missing`). */
  tone: string;
  title: string;
  ariaLabel: string;
  disabled: boolean;
  hasMedia: boolean;
  /** Coverage says "not aired yet"; drives the lock glyph and the `upcoming` class. */
  upcoming: boolean;
  /** Click target; `null` when the cell only explains itself (upcoming / no key). */
  queue: GridQueueTarget | null;
  /** Text for the "not observed yet" notice; only upcoming cells carry one. */
  upcomingInfo: string | null;
}

export interface GridSeasonGroup {
  season: number;
  cells: GridCell[];
}

export interface Grid {
  mode: 'episode' | 'date';
  /** Episode mode: one entry per season, empty in date mode. */
  seasonGroups: GridSeasonGroup[];
  /** Date mode: one flat list; empty in episode mode. */
  dateCells: GridCell[];
  counts: GridCounts;
}

export interface DramaGridInput {
  drama: DramaDTO | null;
  /** Aired boundary for the upcoming tooltip (`airedBoundary(drama)`). */
  boundary?: { episode: number } | null;
  /** `subscription.initialCatchupRemaining > 0`: missing units render 待回补. */
  catchupActive?: boolean;
}

const STATE_TEXT: Record<CellState, string> = {
  archived: '已入库',
  upcoming: '未播出',
  catchup_pending: '待回补',
  unlocated: '未定位',
  missing: '缺集',
  absent: '未入库',
  downloadable: '可补',
  observed: '已观测未入库',
};

function emptyCounts(): GridCounts {
  return { have: 0, missing: 0, upcoming: 0, total: 0 };
}

function countCells(cells: readonly GridCell[]): GridCounts {
  const counts = emptyCounts();
  for (const cell of cells) {
    counts.total += 1;
    if (cell.hasMedia) counts.have += 1;
    if (cell.state === 'upcoming') counts.upcoming += 1;
    if (
      cell.state === 'missing' ||
      cell.state === 'unlocated' ||
      cell.state === 'catchup_pending' ||
      cell.state === 'downloadable'
    ) {
      counts.missing += 1;
    }
  }
  return counts;
}

function episodeTooltip(input: {
  label: string;
  state: CellState;
  stateText: string;
  boundary: { episode: number } | null;
}): string {
  const { label, state, stateText, boundary } = input;
  if (state === 'archived') return `${label} · 已入库，不可重复下载`;
  if (state === 'upcoming') {
    return `${label} · 暂未观察到更新${
      boundary ? `（已播到第 ${boundary.episode} 集）` : ''
    }，点击查看说明`;
  }
  if (state === 'catchup_pending') return `${label} · 正在回补历史，稍后自动检查；点击立即尝试`;
  if (state === 'unlocated') return `${label} · 来源暂未找到可下载资源，点击尝试刷新来源`;
  return `${label} · ${stateText}，点击立即创建下载任务`;
}

function upcomingNotice(input: {
  airDate: string | null;
  boundary: { episode: number } | null;
}): string {
  if (input.airDate) return `暂未观察到更新（${input.airDate}），暂不创建任务。`;
  if (input.boundary) return `暂未观察到更新（已播到第 ${input.boundary.episode} 集），暂不创建任务。`;
  return '暂未观察到更新，暂不创建任务。';
}

/** Episode-mode grid: episodes plus coverage-only units, one cell per unit. */
function buildSeasonGroups(input: DramaGridInput): GridSeasonGroup[] {
  const drama = input.drama;
  const coverage = drama?.coverage ?? null;
  const episodes = flattenEpisodes(drama);
  const upcomingKeys = upcomingEpisodeKeys(coverage);
  const missingKeys = missingEpisodeKeys(coverage);
  const boundary = input.boundary ?? null;
  const catchupActive = input.catchupActive === true;
  // New backends split missing into 可补 (has a candidate) vs 未定位; old backends
  // omit the counts, so every missing cell keeps the orange "缺集" look.
  const hasDownloadableInfo = typeof coverage?.downloadableMissingCount === 'number';
  const downloadableMissingKeys = new Set<string>();
  for (const item of coverage?.downloadableMissing ?? []) {
    const season = item.season ?? 1;
    const episode = item.episode ?? item.episodeNumber ?? 0;
    if (episode > 0) downloadableMissingKeys.add(`${season}:${episode}`);
  }

  const map = new Map<number, Map<number, EpisodeDTO>>();
  const ensure = (season: number, episode: number): Map<number, EpisodeDTO> => {
    let list = map.get(season);
    if (!list) {
      list = new Map<number, EpisodeDTO>();
      map.set(season, list);
    }
    if (!list.has(episode)) list.set(episode, { season, episode });
    return list;
  };
  for (const episode of episodes) {
    const season = seasonOfEpisode(episode);
    ensure(season, numberOfEpisode(episode)).set(numberOfEpisode(episode), episode);
  }
  // Coverage lists units that do not exist yet; render them so the grid shows
  // the real gap instead of hiding it.
  for (const item of coverage?.missing ?? []) {
    if (typeof item === 'number') {
      ensure(1, item);
      continue;
    }
    const season = item.season ?? 1;
    const episode = item.episode ?? item.episodeNumber ?? 0;
    if (episode > 0) ensure(season, episode);
  }
  for (const item of coverage?.upcoming ?? []) {
    if (typeof item === 'number') {
      ensure(1, item);
      continue;
    }
    const season = item.season ?? 1;
    const episode = item.episode ?? item.episodeNumber ?? 0;
    if (episode > 0) ensure(season, episode);
  }

  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([season, list]) => ({
      season,
      cells: Array.from(list.values())
        .sort((a, b) => numberOfEpisode(a) - numberOfEpisode(b))
        .map((episode) => {
          const number = numberOfEpisode(episode);
          const hasMedia = episodeHasMedia(episode);
          const airDate = episode.airDate?.trim()
            ? formatDateCellLabel(episode.airDate, episode.part)
            : null;
          const label = airDate ?? `第 ${number} 集`;
          const key = `${season}:${number}`;
          const isUpcoming = upcomingKeys.has(key);
          const isMissing = !isUpcoming && missingKeys.has(key);
          const isUnlocated =
            isMissing && hasDownloadableInfo && !downloadableMissingKeys.has(key);
          const isCatchupPending = isUnlocated && catchupActive;
          const state: CellState = hasMedia
            ? 'archived'
            : isUpcoming
              ? 'upcoming'
              : isCatchupPending
                ? 'catchup_pending'
                : isUnlocated
                  ? 'unlocated'
                  : isMissing
                    ? 'missing'
                    : 'absent';
          const stateText = STATE_TEXT[state];
          // The old JSX composed the class from the three flags, not from the
          // state text: an archived unit that coverage still calls upcoming kept
          // both `have` and `upcoming` (and its lock glyph).
          const tone = [
            hasMedia ? 'have' : '',
            isUpcoming ? 'upcoming' : '',
            isMissing && !isUnlocated ? 'missing' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return {
            key,
            kind: 'episode' as const,
            season,
            episode: number,
            label,
            display: airDate ? dateCellDisplay(airDate) : String(number),
            state,
            stateText,
            tone,
            title: episodeTooltip({ label, state, stateText, boundary }),
            ariaLabel: `${label} · ${stateText}`,
            disabled: hasMedia,
            hasMedia,
            upcoming: isUpcoming,
            // The old onClick passed the date label through, so the flash said the
            // date; keep that by handing the same label to the click target.
            queue:
              !hasMedia && !isUpcoming
                ? { season, episode: number, ...(airDate ? { label: airDate } : {}) }
                : null,
            upcomingInfo: isUpcoming ? upcomingNotice({ airDate, boundary }) : null,
          };
        }),
    }))
    .filter((group) => group.cells.length > 0);
}

/** Date-mode grid: one cell per `YYYY-MM-DD` unit (arched/observed/missing lists merge). */
function buildDateCells(input: DramaGridInput): GridCell[] {
  const drama = input.drama;
  const coverage = drama?.coverage ?? null;
  const catchupActive = input.catchupActive === true;
  const downloadableDateSet = new Set(coverage?.downloadableMissingDates ?? []);
  const missingDateSet = new Set(coverage?.missingDates ?? []);
  const observedDateSet = new Set(coverage?.observedDates ?? []);
  const hasDateDownloadableInfo = Array.isArray(coverage?.downloadableMissingDates);

  const cells = new Map<string, { label: string; hasMedia: boolean; episodeNumber: number | null }>();
  const ensure = (value?: string | null) => {
    const label = value?.trim();
    if (!label) return null;
    let cell = cells.get(label);
    if (!cell) {
      cell = { label, hasMedia: false, episodeNumber: null };
      cells.set(label, cell);
    }
    return cell;
  };
  for (const episode of flattenEpisodes(drama)) {
    const airDate = episode.airDate?.trim();
    if (!airDate) continue;
    const cell = ensure(formatDateCellLabel(airDate, episode.part));
    if (!cell) continue;
    if (episodeHasMedia(episode)) cell.hasMedia = true;
    const number = numberOfEpisode(episode);
    if (number > 0) cell.episodeNumber = number;
  }
  for (const label of coverage?.archivedDates ?? []) {
    const cell = ensure(label);
    if (cell) cell.hasMedia = true;
  }
  for (const label of coverage?.observedDates ?? []) ensure(label);
  for (const label of coverage?.missingDates ?? []) ensure(label);
  for (const label of coverage?.downloadableMissingDates ?? []) ensure(label);

  return Array.from(cells.values())
    .sort((left, right) => left.label.localeCompare(right.label))
    .map((cell) => {
      const episodeNumber = cell.episodeNumber ?? episodeKeyFromDateLabel(cell.label);
      const key = `1:${episodeNumber ?? cell.label}`;
      const isDownloadable = !cell.hasMedia && downloadableDateSet.has(cell.label);
      const isMissing = !cell.hasMedia && missingDateSet.has(cell.label);
      const isObserved = !cell.hasMedia && observedDateSet.has(cell.label);
      const isUnlocated = isMissing && hasDateDownloadableInfo && !isDownloadable;
      const isCatchupPending = isUnlocated && catchupActive;
      const state: CellState = cell.hasMedia
        ? 'archived'
        : isDownloadable
          ? 'downloadable'
          : isCatchupPending
            ? 'catchup_pending'
            : isUnlocated
              ? 'unlocated'
              : isMissing
                ? 'missing'
                : isObserved
                  ? 'observed'
                  : 'absent';
      const stateText = STATE_TEXT[state];
      const tone = cell.hasMedia ? 'have' : isMissing && !isUnlocated ? 'missing' : '';
      return {
        key,
        kind: 'date' as const,
        season: 1,
        episode: episodeNumber,
        label: cell.label,
        display: dateCellDisplay(cell.label),
        state,
        stateText,
        tone,
        title: episodeTooltip({
          label: cell.label,
          state,
          stateText,
          boundary: input.boundary ?? null,
        }),
        ariaLabel: `${cell.label} · ${stateText}`,
        disabled: cell.hasMedia || episodeNumber === null,
        hasMedia: cell.hasMedia,
        upcoming: false,
        queue:
          !cell.hasMedia && episodeNumber !== null
            ? { season: 1, episode: episodeNumber, label: cell.label }
            : null,
        upcomingInfo: null,
      };
    });
}

export function dramaGrid(input: DramaGridInput): Grid {
  const mode: Grid['mode'] = input.drama?.coverage?.mode === 'date' ? 'date' : 'episode';
  if (mode === 'date') {
    const dateCells = buildDateCells(input);
    return { mode, seasonGroups: [], dateCells, counts: countCells(dateCells) };
  }
  const seasonGroups = buildSeasonGroups(input);
  return {
    mode,
    seasonGroups,
    dateCells: [],
    counts: countCells(seasonGroups.flatMap((group) => group.cells)),
  };
}

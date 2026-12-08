import { useMemo } from 'react';
import { api } from '../api.ts';
import { formatBytes, formatDate, qualityLabel } from '../format.ts';
import { verifyStateMeta } from '../labels.ts';
import { useAsyncData } from '../hooks.ts';
import { libraryFileCount, libraryTotalBytes } from '../dto.ts';
import { episodeHasMedia } from '../drama-grid.ts';
import { groupLibraryPeriods, type LibraryPeriod } from '../library-periods.ts';
import { Link, useEnumSearchParam, useRouter, useSearchParam } from '../router.tsx';
import type { LibraryGroupDTO, LibrarySeasonDTO, MediaFileDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  CopyButton,
  EmptyState,
  PageHeader,
  Pill,
  SegmentedControl,
  Select,
  StatTile,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
import '../styles/inventory.css';

const VERIFY_FILTERS = ['all', 'verified', 'unverified', 'pending', 'missing', 'conflict'] as const;
type VerifyFilter = (typeof VERIFY_FILTERS)[number];

const SORT_OPTIONS = ['recent', 'size', 'title'] as const;
type SortOption = (typeof SORT_OPTIONS)[number];

const VERIFY_FILTER_LABELS: Record<VerifyFilter, string> = {
  all: '全部状态',
  verified: '已校验',
  unverified: '未校验',
  pending: '待校验',
  missing: '文件缺失',
  conflict: '冲突',
};

const SORT_LABELS: Record<SortOption, string> = {
  recent: '最近归档',
  size: '占用空间',
  title: '剧名',
};

interface LibraryView {
  dramaId: number;
  title: string;
  seasons: LibrarySeasonDTO[];
  /** Visible 期 (date mode) or 集 (numbered) — the unit the counter prints. */
  periodCount: number;
  /** True when the visible rows are date-named, i.e. the counter says 期. */
  dateMode: boolean;
  fileCount: number;
  bytes: number;
  latestArchivedAt: string | null;
  badCount: number;
  pendingCount: number;
}

function verifyKey(state?: string | null): string {
  const value = state?.trim();
  return value ? value : 'unverified';
}

function isBadState(state: string): boolean {
  return state === 'missing' || state === 'conflict';
}

function isPendingState(state: string): boolean {
  return state === 'unverified' || state === 'pending';
}

function timeOf(value?: string | null): number {
  if (!value) return 0;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

/** Filters one drama at file level and rebuilds its season/episode tree. */
function filterGroup(
  group: LibraryGroupDTO,
  keyword: string,
  verify: VerifyFilter,
  quality: string,
): LibraryView | null {
  const titleMatches = keyword.length > 0 && group.title.toLowerCase().includes(keyword);
  const seasons: LibrarySeasonDTO[] = [];
  let periodCount = 0;
  let dateMode = false;
  let fileCount = 0;
  let bytes = 0;
  let latestArchivedAt: string | null = null;
  let badCount = 0;
  let pendingCount = 0;

  for (const season of group.seasons ?? []) {
    const episodes: NonNullable<LibrarySeasonDTO['episodes']> = [];
    for (const episode of season.episodes ?? []) {
      const mediaFiles = (episode.mediaFiles ?? []).filter((file: MediaFileDTO) => {
        const state = verifyKey(file.verifyState);
        if (verify !== 'all' && state !== verify) return false;
        if (quality !== 'all' && (file.quality ?? '') !== quality) return false;
        if (keyword && !titleMatches && !file.path.toLowerCase().includes(keyword)) return false;
        return true;
      });
      // "Owned" is one rule for the whole web app: the same predicate the drama
      // grid and `dto.episodeHasMedia` use, applied to the *filtered* file list.
      if (!episodeHasMedia({ mediaFiles })) continue;

      // Spread keeps `airDate` / `part`: the period grouping needs both.
      episodes.push({ ...episode, mediaFiles });
      for (const file of mediaFiles) {
        fileCount += 1;
        bytes += file.sizeBytes ?? 0;
        if (timeOf(file.archivedAt) > timeOf(latestArchivedAt)) {
          latestArchivedAt = file.archivedAt ?? null;
        }
        const state = verifyKey(file.verifyState);
        if (isBadState(state)) badCount += 1;
        else if (isPendingState(state)) pendingCount += 1;
      }
    }
    if (episodes.length > 0) {
      const periods = groupLibraryPeriods(episodes);
      periodCount += periods.length;
      if (periods.some((period) => period.dateMode)) dateMode = true;
      seasons.push({ season: season.season, episodes });
    }
  }

  if (seasons.length === 0) return null;
  return {
    dramaId: group.dramaId,
    title: group.title,
    seasons,
    periodCount,
    dateMode,
    fileCount,
    bytes,
    latestArchivedAt,
    badCount,
    pendingCount,
  };
}

function sortViews(views: LibraryView[], sort: SortOption): LibraryView[] {
  const sorted = [...views];
  if (sort === 'size') {
    sorted.sort((a, b) => b.bytes - a.bytes);
  } else if (sort === 'title') {
    sorted.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  } else {
    sorted.sort((a, b) => timeOf(b.latestArchivedAt) - timeOf(a.latestArchivedAt));
  }
  return sorted;
}

function badgeOf(view: LibraryView): { label: string; tone: 'red' | 'orange' } | null {
  if (view.badCount > 0) return { label: `异常 ${view.badCount}`, tone: 'red' };
  if (view.pendingCount > 0) return { label: `待校验 ${view.pendingCount}`, tone: 'orange' };
  return null;
}

function findSeason(view: LibraryView | null, value: string): LibrarySeasonDTO | null {
  if (!view) return null;
  const requested = Number.parseInt(value, 10);
  if (Number.isFinite(requested)) {
    const hit = view.seasons.find((season) => season.season === requested);
    if (hit) return hit;
  }
  return view.seasons[0] ?? null;
}

/**
 * The period the `episode` URL parameter points at. The parameter stays a raw
 * episode number (旧书签仍有效): a split 期 is matched when the number falls
 * inside it, and an unknown value falls back to the first period.
 */
function findPeriod(periods: LibraryPeriod[], value: string): LibraryPeriod | null {
  const requested = Number.parseInt(value, 10);
  if (Number.isFinite(requested)) {
    const hit = periods.find((period) =>
      period.episodes.some((episode) => episode.episodeNumber === requested),
    );
    if (hit) return hit;
  }
  return periods[0] ?? null;
}

export function InventoryPage() {
  const library = useAsyncData(() => api.getLibrary(), []);
  const { navigate, search } = useRouter();

  const [query, setQuery] = useSearchParam('q');
  const [verify, setVerify] = useEnumSearchParam<VerifyFilter>('verify', VERIFY_FILTERS, 'all');
  const [sort, setSort] = useEnumSearchParam<SortOption>('sort', SORT_OPTIONS, 'recent');
  const [qualityParam, setQualityParam] = useSearchParam('quality');
  const [dramaParam, setDramaParam] = useSearchParam('drama');
  const [seasonParam, setSeasonParam] = useSearchParam('season');
  const [episodeParam, setEpisodeParam] = useSearchParam('episode');

  const groups = library.data ?? [];
  const keyword = query.trim().toLowerCase();

  const qualities = useMemo(() => {
    const found = new Set<string>();
    for (const group of groups) {
      for (const season of group.seasons ?? []) {
        for (const episode of season.episodes ?? []) {
          for (const file of episode.mediaFiles ?? []) {
            if (file.quality) found.add(file.quality);
          }
        }
      }
    }
    return [...found].sort((a, b) => {
      const left = Number.parseInt(a, 10);
      const right = Number.parseInt(b, 10);
      if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return right - left;
      return a.localeCompare(b);
    });
  }, [groups]);

  const quality = qualityParam && qualities.includes(qualityParam) ? qualityParam : 'all';

  const views = useMemo(() => {
    const result: LibraryView[] = [];
    for (const group of groups) {
      const view = filterGroup(group, keyword, verify, quality);
      if (view) result.push(view);
    }
    return sortViews(result, sort);
  }, [groups, keyword, verify, quality, sort]);

  const totals = useMemo(
    () => ({
      dramas: groups.length,
      files: groups.reduce((sum, group) => sum + libraryFileCount(group), 0),
      bytes: libraryTotalBytes(groups),
    }),
    [groups],
  );

  const selectedView = views.find((view) => String(view.dramaId) === dramaParam) ?? null;
  const selectedSeason = findSeason(selectedView, seasonParam);
  const selectedPeriods = groupLibraryPeriods(selectedSeason?.episodes ?? []);
  const selectedPeriod = findPeriod(selectedPeriods, episodeParam);
  // A split 期 merges its 上/下 rows: `part` ascending, then file id.
  const selectedFiles = selectedPeriod
    ? selectedPeriod.episodes
        .slice()
        .sort((a, b) => (a.part ?? 0) - (b.part ?? 0) || a.episodeNumber - b.episodeNumber)
        .flatMap((episode) =>
          [...(episode.mediaFiles ?? [])]
            .sort((left, right) => left.id - right.id)
            .map((file) => ({ file, part: episode.part ?? null })),
        )
    : [];

  const openSelection = (dramaId?: number) => {
    const params = new URLSearchParams(search);
    if (dramaId === undefined) params.delete('drama');
    else params.set('drama', String(dramaId));
    params.delete('season');
    params.delete('episode');
    const nextSearch = params.toString();
    navigate(nextSearch ? `/inventory?${nextSearch}` : '/inventory');
  };

  const selectSeason = (season: number) => {
    setSeasonParam(String(season));
    setEpisodeParam('');
  };

  const clearFilters = () => {
    setQuery('');
    setVerify('all');
    setQualityParam('');
    setDramaParam('');
    setSeasonParam('');
    setEpisodeParam('');
  };

  const showDetail = selectedView !== null;

  return (
    <>
      <PageHeader
        title="媒体库"
        actions={
          <Button variant="plain" icon="refresh" onClick={library.reload}>
            刷新
          </Button>
        }
      />

      <div className="stat-grid stat-grid-three">
        <StatTile icon="library" tone="blue" value={totals.dramas} label="剧集" />
        <StatTile icon="film" tone="green" value={totals.files} label="文件" />
        <StatTile icon="database" tone="purple" value={formatBytes(totals.bytes)} label="占用空间" />
      </div>

      <Toolbar className="media-toolbar">
        <div className="search-field">
          <Icon name="search" size={17} />
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索剧名或文件路径"
            aria-label="搜索剧名或文件路径"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="search-clear"
              aria-label="清除搜索"
              onClick={() => setQuery('')}
            >
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
        <Select
          className="media-filter"
          aria-label="校验状态"
          value={verify}
          onChange={(event) => setVerify(event.target.value as VerifyFilter)}
        >
          {VERIFY_FILTERS.map((option) => (
            <option key={option} value={option}>
              {VERIFY_FILTER_LABELS[option]}
            </option>
          ))}
        </Select>
        <Select
          className="media-filter"
          aria-label="画质"
          value={quality}
          onChange={(event) => setQualityParam(event.target.value === 'all' ? '' : event.target.value)}
        >
          <option value="all">全部画质</option>
          {qualities.map((option) => (
            <option key={option} value={option}>
              {qualityLabel(option)}
            </option>
          ))}
        </Select>
        <Select
          className="media-filter"
          aria-label="排序"
          value={sort}
          onChange={(event) => setSort(event.target.value as SortOption)}
        >
          {SORT_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {SORT_LABELS[option]}
            </option>
          ))}
        </Select>
      </Toolbar>

      <AsyncSection loading={library.loading} error={library.error} onRetry={library.reload}>
        {groups.length === 0 ? (
          <Card>
            <EmptyState icon="inventory" title="媒体库为空" />
          </Card>
        ) : views.length === 0 ? (
          <Card>
            <EmptyState
              icon="search"
              title="没有匹配的媒体"
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  清除筛选
                </Button>
              }
            />
          </Card>
        ) : (
          <div className="media-browser" data-mobile-view={showDetail ? 'detail' : 'list'}>
            {!showDetail ? (
              <Card className="media-list-card" padded={false}>
                <div className="media-list" role="group" aria-label="剧集">
                  {views.map((view) => {
                    const badge = badgeOf(view);
                    return (
                      <button
                        key={view.dramaId}
                        type="button"
                        className="media-item"
                        onClick={() => openSelection(view.dramaId)}
                      >
                        <span className="media-item-head">
                          <span className="media-item-title">{view.title}</span>
                          {badge ? <Pill meta={badge} dot={false} /> : null}
                          <span className="media-item-chevron" aria-hidden="true">
                            <Icon name="chevronRight" size={16} />
                          </span>
                        </span>
                        <span className="media-item-meta">
                          {view.periodCount} {view.dateMode ? '期' : '集'} · {view.fileCount} 文件 ·{' '}
                          {formatBytes(view.bytes)}
                        </span>
                        <span className="media-item-meta">
                          最近归档 {formatDate(view.latestArchivedAt)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </Card>
            ) : null}

            {showDetail && selectedView ? (
              <Card className="media-detail">
                <Button
                  variant="plain"
                  icon="chevronLeft"
                  className="media-back"
                  onClick={() => openSelection()}
                >
                  返回列表
                </Button>

                <div className="media-detail-head">
                  <div className="media-detail-title-row">
                    <h2 className="media-detail-title">{selectedView.title}</h2>
                    <Link
                      className="btn btn-secondary btn-sm"
                      to={`/dramas/${selectedView.dramaId}`}
                    >
                      剧集详情
                    </Link>
                  </div>
                  <p className="media-detail-meta">
                    {selectedView.periodCount} {selectedView.dateMode ? '期' : '集'} ·{' '}
                    {selectedView.fileCount} 文件 · {formatBytes(selectedView.bytes)} · 最近归档{' '}
                    {formatDate(selectedView.latestArchivedAt)}
                  </p>
                </div>

                {selectedView.seasons.length > 1 ? (
                  <SegmentedControl
                    className="media-seasons"
                    options={selectedView.seasons.map((season) => ({
                      value: String(season.season),
                      label: `第 ${season.season} 季`,
                    }))}
                    value={String(selectedSeason?.season ?? '')}
                    onChange={(value) => selectSeason(Number.parseInt(value, 10))}
                  />
                ) : null}

                {selectedSeason ? (
                  <div
                    className="episode-grid"
                    role="group"
                    aria-label={`第 ${selectedSeason.season} 季 ${
                      selectedPeriods.some((period) => period.dateMode) ? '期数' : '集数'
                    }`}
                  >
                    {selectedPeriods.map((period) => {
                      const active = period.key === selectedPeriod?.key;
                      return (
                        <button
                          key={period.key}
                          type="button"
                          className="episode-cell have"
                          data-selected={active || undefined}
                          aria-pressed={active}
                          aria-label={period.label}
                          title={period.label}
                          onClick={() => setEpisodeParam(String(period.episodes[0].episodeNumber))}
                        >
                          {period.display}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {selectedSeason && selectedPeriod ? (
                  <div className="media-files">
                    <p className="media-files-title">
                      {selectedPeriod.label} · {selectedFiles.length} 个文件
                    </p>
                    {selectedFiles.map(({ file, part }, index) => {
                      const sha = file.sha256 ?? '';
                      return (
                        <div className="media-file" key={`${file.path}-${index}`}>
                          <div className="media-file-main">
                            <span className="media-file-top">
                              {file.quality ? qualityLabel(file.quality) : '未知'}
                              <span className="media-file-size">{formatBytes(file.sizeBytes)}</span>
                              <Pill meta={verifyStateMeta(file.verifyState)} dot={false} />
                              {part === 1 || part === 2 ? (
                                <span className="media-file-part">{part === 2 ? '下' : '上'}</span>
                              ) : null}
                            </span>
                            <span className="media-file-path mono wrap-anywhere">{file.path}</span>
                            <span className="media-file-meta">
                              归档 {formatDate(file.archivedAt)}
                              {sha ? (
                                <>
                                  {' · sha256 '}
                                  <span className="mono" title={sha}>
                                    {sha.slice(0, 12)}
                                  </span>
                                </>
                              ) : null}
                            </span>
                          </div>
                          <CopyButton text={file.path} label="复制路径" />
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </Card>
            ) : null}
          </div>
        )}
      </AsyncSection>
    </>
  );
}

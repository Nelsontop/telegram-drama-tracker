import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { formatBytes, formatDate, qualityLabel } from '../format.ts';
import { verifyStateMeta } from '../labels.ts';
import { useAsyncData } from '../hooks.ts';
import { libraryFileCount, libraryTotalBytes } from '../dto.ts';
import { Link, useEnumSearchParam, useSearchParam } from '../router.tsx';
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
  episodeCount: number;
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
  let episodeCount = 0;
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
      if (mediaFiles.length === 0) continue;

      episodes.push({ episodeNumber: episode.episodeNumber, mediaFiles });
      episodeCount += 1;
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
    if (episodes.length > 0) seasons.push({ season: season.season, episodes });
  }

  if (seasons.length === 0) return null;
  return {
    dramaId: group.dramaId,
    title: group.title,
    seasons,
    episodeCount,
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

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 900px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 900px)');
    const sync = () => setIsDesktop(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return isDesktop;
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

function findEpisode(season: LibrarySeasonDTO | null, value: string): number | null {
  if (!season) return null;
  const episodes = season.episodes ?? [];
  const requested = Number.parseInt(value, 10);
  if (Number.isFinite(requested) && episodes.some((episode) => episode.episodeNumber === requested)) {
    return requested;
  }
  return episodes[0]?.episodeNumber ?? null;
}

export function InventoryPage() {
  const library = useAsyncData(() => api.getLibrary(), []);
  const isDesktop = useIsDesktop();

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

  const requestedView = views.find((view) => String(view.dramaId) === dramaParam) ?? null;
  const selectedView = requestedView ?? (isDesktop ? (views[0] ?? null) : null);
  const selectedSeason = findSeason(selectedView, seasonParam);
  const selectedEpisode = findEpisode(selectedSeason, episodeParam);
  const selectedEpisodeFiles =
    selectedSeason?.episodes?.find((episode) => episode.episodeNumber === selectedEpisode)?.mediaFiles ?? [];

  const selectDrama = (dramaId: number) => {
    setDramaParam(String(dramaId));
    setSeasonParam('');
    setEpisodeParam('');
  };

  const selectSeason = (season: number) => {
    setSeasonParam(String(season));
    setEpisodeParam('');
  };

  const backToList = () => {
    setDramaParam('');
    setSeasonParam('');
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
            <EmptyState
              icon="inventory"
              title="媒体库为空"
              action={
                <Link className="btn btn-secondary" to="/import">
                  导入旧项目
                </Link>
              }
            />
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
          <div className="media-browser" data-mobile-view={isDesktop ? 'split' : showDetail ? 'detail' : 'list'}>
            {isDesktop || !showDetail ? (
              <Card className="media-list-card" padded={false}>
                <div className="media-list" role="group" aria-label="剧集">
                  {views.map((view) => {
                    const selected = selectedView?.dramaId === view.dramaId;
                    const badge = badgeOf(view);
                    return (
                      <button
                        key={view.dramaId}
                        type="button"
                        className="media-item"
                        data-selected={selected || undefined}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => selectDrama(view.dramaId)}
                      >
                        <span className="media-item-head">
                          <span className="media-item-title">{view.title}</span>
                          {badge ? <Pill meta={badge} dot={false} /> : null}
                          <span className="media-item-chevron" aria-hidden="true">
                            <Icon name="chevronRight" size={16} />
                          </span>
                        </span>
                        <span className="media-item-meta">
                          {view.episodeCount} 集 · {view.fileCount} 文件 · {formatBytes(view.bytes)}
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
                {!isDesktop ? (
                  <Button
                    variant="plain"
                    icon="chevronLeft"
                    className="media-back"
                    onClick={backToList}
                  >
                    返回列表
                  </Button>
                ) : null}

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
                    {selectedView.episodeCount} 集 · {selectedView.fileCount} 文件 ·{' '}
                    {formatBytes(selectedView.bytes)} · 最近归档{' '}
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
                    aria-label={`第 ${selectedSeason.season} 季 集数`}
                  >
                    {(selectedSeason.episodes ?? []).map((episode) => {
                      const active = episode.episodeNumber === selectedEpisode;
                      return (
                        <button
                          key={episode.episodeNumber}
                          type="button"
                          className="episode-cell have"
                          data-selected={active || undefined}
                          aria-pressed={active}
                          aria-label={`第 ${episode.episodeNumber} 集`}
                          onClick={() => setEpisodeParam(String(episode.episodeNumber))}
                        >
                          {episode.episodeNumber}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {selectedSeason && selectedEpisode !== null ? (
                  <div className="media-files">
                    <p className="media-files-title">
                      第 {selectedEpisode} 集 · {selectedEpisodeFiles.length} 个文件
                    </p>
                    {selectedEpisodeFiles.map((file, index) => {
                      const sha = file.sha256 ?? '';
                      return (
                        <div className="media-file" key={`${file.path}-${index}`}>
                          <div className="media-file-main">
                            <span className="media-file-top">
                              {file.quality ? qualityLabel(file.quality) : '未知'}
                              <span className="media-file-size">{formatBytes(file.sizeBytes)}</span>
                              <Pill meta={verifyStateMeta(file.verifyState)} dot={false} />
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

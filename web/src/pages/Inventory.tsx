import { useMemo, useState } from 'react';
import { api } from '../api.ts';
import { episodeLabel, formatBytes, formatDate } from '../format.ts';
import { verifyStateMeta } from '../labels.ts';
import { useAsyncData, useDebouncedValue } from '../hooks.ts';
import { libraryFileRefs, libraryFileCount, libraryTotalBytes } from '../dto.ts';
import { Link, useSearchParam } from '../router.tsx';
import type { LibraryEpisodeDTO, LibraryGroupDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  EmptyState,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  StatTile,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';

/** One page of the expanded drama, counted in episodes (all files of an episode stay together). */
const PAGE_SIZE = 20;

interface FlatEpisode {
  season: number;
  episode: LibraryEpisodeDTO;
}

interface PageSeason {
  season: number;
  episodes: FlatEpisode[];
}

function fileCount(group: LibraryGroupDTO): number {
  return libraryFileCount(group);
}

function totalBytes(group: LibraryGroupDTO): number {
  return libraryFileRefs(group).reduce((sum, ref) => sum + (ref.file.sizeBytes ?? 0), 0);
}

function flattenEpisodes(group: LibraryGroupDTO): FlatEpisode[] {
  return (group.seasons ?? []).flatMap((season) =>
    (season.episodes ?? []).map((episode) => ({ season: season.season, episode })),
  );
}

/** Keeps the season heading in place while its episodes continue across a page. */
function groupBySeason(episodes: FlatEpisode[]): PageSeason[] {
  const result: PageSeason[] = [];
  for (const item of episodes) {
    const last = result[result.length - 1];
    if (last && last.season === item.season) last.episodes.push(item);
    else result.push({ season: item.season, episodes: [item] });
  }
  return result;
}

export function InventoryPage() {
  const library = useAsyncData(() => api.getLibrary(), []);
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 250);
  const [openParam, setOpenParam] = useSearchParam('open');
  const [pageParam, setPageParam] = useSearchParam('page');
  // Remembers an auto-expanded single search hit the user has collapsed again.
  const [autoCollapsed, setAutoCollapsed] = useState<string | null>(null);
  const groups = library.data ?? [];
  const keyword = debouncedQuery.trim().toLowerCase();

  const filtered = useMemo(() => {
    if (!keyword) return groups;
    return groups
      .map((group) => {
        const titleMatches = group.title.toLowerCase().includes(keyword);
        const seasons = (group.seasons ?? [])
          .map((season) => ({
            ...season,
            episodes: (season.episodes ?? []).filter(
              (episode) =>
                titleMatches ||
                (episode.mediaFiles ?? []).some((file) => file.path.toLowerCase().includes(keyword)),
            ),
          }))
          .filter((season) => (season.episodes?.length ?? 0) > 0);
        return { ...group, seasons };
      })
      .filter((group) => (group.seasons?.length ?? 0) > 0);
  }, [groups, keyword]);

  const explicitOpen = useMemo(
    () => filtered.find((group) => String(group.dramaId) === openParam) ?? null,
    [filtered, openParam],
  );
  const autoOpen =
    keyword && filtered.length === 1 && autoCollapsed !== String(filtered[0].dramaId)
      ? filtered[0]
      : null;
  const activeGroup = explicitOpen ?? autoOpen;

  const activeEpisodes = activeGroup ? flattenEpisodes(activeGroup) : [];
  const totalEpisodes = activeEpisodes.length;
  const totalPages = Math.max(1, Math.ceil(totalEpisodes / PAGE_SIZE));
  const requestedPage = Number.parseInt(pageParam, 10);
  const currentPage =
    Number.isFinite(requestedPage) && requestedPage > 0
      ? Math.min(requestedPage, totalPages)
      : 1;
  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const pageEpisodes = activeEpisodes.slice(pageStart, pageStart + PAGE_SIZE);
  const pageSeasons = groupBySeason(pageEpisodes);

  const totals = useMemo(
    () => ({
      dramas: groups.length,
      files: groups.reduce((sum, group) => sum + fileCount(group), 0),
      bytes: libraryTotalBytes(groups),
    }),
    [groups],
  );

  const updateQuery = (next: string) => {
    setQuery(next);
    setAutoCollapsed(null);
    // A page number belongs to the previous result set; start new searches at 1.
    setPageParam('');
  };

  const toggleGroup = (dramaId: number) => {
    const id = String(dramaId);
    if (activeGroup && String(activeGroup.dramaId) === id) {
      if (openParam === id) {
        setOpenParam('');
      } else {
        setAutoCollapsed(id);
      }
      setPageParam('');
      return;
    }
    setOpenParam(id);
    setPageParam('');
    setAutoCollapsed(null);
  };

  const goToPage = (next: number) => {
    const clamped = Math.min(Math.max(next, 1), totalPages);
    setPageParam(clamped <= 1 ? '' : String(clamped));
  };

  return (
    <>
      <PageHeader
        title="媒体库存"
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

      <Toolbar>
        <div className="search-field">
          <Icon name="search" size={17} />
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索剧名或文件路径"
            aria-label="搜索媒体文件"
            onChange={(event) => updateQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => updateQuery('')}>
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
      </Toolbar>

      <AsyncSection loading={library.loading} error={library.error} onRetry={library.reload}>
        {filtered.length > 0 ? (
          filtered.map((group) => {
            const isOpen = activeGroup?.dramaId === group.dramaId;
            const episodeCount = flattenEpisodes(group).length;
            const panelId = `inventory-panel-${group.dramaId}`;
            const pageCount = Math.max(1, Math.ceil(episodeCount / PAGE_SIZE));
            return (
              <section className="group" key={group.dramaId}>
                <h2 className="group-header inventory-group-header">
                  <button
                    type="button"
                    className="inventory-toggle"
                    aria-expanded={isOpen}
                    aria-controls={panelId}
                    onClick={() => toggleGroup(group.dramaId)}
                  >
                    <span className="inventory-toggle-text">
                      <span className="inventory-title">{group.title}</span>
                      <span className="inventory-stats">
                        {' · '}
                        {episodeCount} 集 · {fileCount(group)} 个文件 · {formatBytes(totalBytes(group))}
                      </span>
                    </span>
                    <span className="inventory-chevron" data-open={isOpen || undefined} aria-hidden="true">
                      <Icon name="chevronDown" size={17} />
                    </span>
                  </button>
                  <Link
                    to={`/dramas/${group.dramaId}`}
                    className="inventory-detail-link"
                    aria-label={`查看《${group.title}》剧集详情`}
                  >
                    <Icon name="external" size={17} />
                  </Link>
                </h2>
                <div className="group-body" id={panelId} hidden={!isOpen}>
                  {isOpen
                    ? pageSeasons.map((season) => (
                        <div className="inventory-season" key={`${group.dramaId}-${season.season}`}>
                          <p className="inventory-season-title">第 {season.season} 季</p>
                          {season.episodes.map(({ episode }) =>
                            (episode.mediaFiles ?? []).map((file, index) => (
                              <Row
                                key={`${episode.episodeNumber}-${file.path}-${index}`}
                                leading={<RowIcon name="film" tone="green" />}
                                title={`${episodeLabel(season.season, episode.episodeNumber)}${
                                  file.quality ? ` · ${file.quality}` : ''
                                }`}
                                subtitle={
                                  <>
                                    <span className="mono wrap-anywhere">{file.path}</span>
                                    <span className="row-sub-extra">
                                      归档于 {formatDate(file.archivedAt)}
                                      {file.sha256 ? (
                                        <span className="mono"> · sha256 {file.sha256.slice(0, 10)}…</span>
                                      ) : null}
                                    </span>
                                  </>
                                }
                                trailing={
                                  <span className="trailing-stack">
                                    <span>{formatBytes(file.sizeBytes)}</span>
                                    <Pill meta={verifyStateMeta(file.verifyState)} dot={false} />
                                  </span>
                                }
                              />
                            )),
                          )}
                        </div>
                      ))
                    : null}
                  {isOpen && pageCount > 1 ? (
                    <div className="inventory-pager">
                      <Button
                        size="sm"
                        variant="plain"
                        disabled={currentPage <= 1}
                        onClick={() => goToPage(currentPage - 1)}
                      >
                        上一页
                      </Button>
                      <span className="inventory-page-count">
                        <span>
                          第 {currentPage} / {pageCount} 页
                        </span>
                        <span>
                          {pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, episodeCount)} / {episodeCount} 集
                        </span>
                      </span>
                      <Button
                        size="sm"
                        variant="plain"
                        disabled={currentPage >= pageCount}
                        onClick={() => goToPage(currentPage + 1)}
                      >
                        下一页
                      </Button>
                    </div>
                  ) : null}
                </div>
              </section>
            );
          })
        ) : groups.length === 0 ? (
          <Card>
            <EmptyState
              icon="inventory"
              title="媒体库存为空"
              description="归档完成后文件会显示在这里。"
              action={
                <Link className="btn btn-secondary" to="/import">
                  导入旧项目
                </Link>
              }
            />
          </Card>
        ) : (
          <Card>
            <EmptyState
              icon="search"
              title="没有匹配的文件"
              action={
                <Button variant="secondary" onClick={() => updateQuery('')}>
                  清除搜索
                </Button>
              }
            />
          </Card>
        )}
      </AsyncSection>
    </>
  );
}

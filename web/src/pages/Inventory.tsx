import { useMemo, useState } from 'react';
import { api } from '../api.ts';
import { episodeLabel, formatBytes, formatDate } from '../format.ts';
import { verifyStateMeta } from '../labels.ts';
import { useAsyncData, useDebouncedValue } from '../hooks.ts';
import { libraryFileRefs, libraryFileCount, libraryTotalBytes } from '../dto.ts';
import { Link } from '../router.tsx';
import type { LibraryGroupDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  EmptyState,
  Group,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  StatTile,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';

function fileCount(group: LibraryGroupDTO): number {
  return libraryFileCount(group);
}

function totalBytes(group: LibraryGroupDTO): number {
  return libraryFileRefs(group).reduce((sum, ref) => sum + (ref.file.sizeBytes ?? 0), 0);
}

export function InventoryPage() {
  const library = useAsyncData(() => api.getLibrary(), []);
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedValue(query, 250);
  const groups = library.data ?? [];

  const filtered = useMemo(() => {
    const keyword = debouncedQuery.trim().toLowerCase();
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
  }, [groups, debouncedQuery]);

  const totals = useMemo(
    () => ({
      dramas: groups.length,
      files: groups.reduce((sum, group) => sum + fileCount(group), 0),
      bytes: libraryTotalBytes(groups),
    }),
    [groups],
  );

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
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
      </Toolbar>

      <AsyncSection loading={library.loading} error={library.error} onRetry={library.reload}>
        {filtered.length > 0 ? (
          filtered.map((group) => (
            <Group
              key={group.dramaId}
              header={
                <span className="group-header-inline">
                  <Link to={`/dramas/${group.dramaId}`} className="group-header-link">
                    {group.title}
                  </Link>
                  <span className="muted">
                    {fileCount(group)} 个文件 · {formatBytes(totalBytes(group))}
                  </span>
                </span>
              }
            >
              {(group.seasons ?? []).map((season) => (
                <div className="inventory-season" key={`${group.dramaId}-${season.season}`}>
                  <p className="inventory-season-title">第 {season.season} 季</p>
                  {(season.episodes ?? []).map((episode) =>
                    (episode.mediaFiles ?? []).map((file, index) => (
                      <Row
                        key={`${file.path}-${index}`}
                        leading={<RowIcon name="film" tone="green" />}
                        title={`${episodeLabel(season.season, episode.episodeNumber)}${
                          file.quality ? ` · ${file.quality}` : ''
                        }`}
                        subtitle={
                          <>
                            <span className="mono wrap-anywhere">{file.path}</span>
                            <span className="row-sub-extra">
                              归档于 {formatDate(file.archivedAt)}
                              {file.sha256 ? <span className="mono"> · sha256 {file.sha256.slice(0, 10)}…</span> : null}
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
              ))}
            </Group>
          ))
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
                <Button variant="secondary" onClick={() => setQuery('')}>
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

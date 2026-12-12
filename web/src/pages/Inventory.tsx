import { useEffect, useMemo, useState } from 'react';
import { api, request, toApiError } from '../api.ts';
import { episodeLabel, formatBytes, formatDate, qualityLabel } from '../format.ts';
import { verifyStateMeta } from '../labels.ts';
import { useAsyncData } from '../hooks.ts';
import { libraryFileCount, libraryTotalBytes } from '../dto.ts';
import { episodeHasMedia, formatDateCellLabel } from '../drama-grid.ts';
import { groupLibraryPeriods, type LibraryPeriod } from '../library-periods.ts';
import { Link, useEnumSearchParam, useRouter, useSearchParam } from '../router.tsx';
import type {
  InventoryScanResultDTO,
  LibraryGroupDTO,
  LibrarySeasonDTO,
  MediaFileDTO,
  MediaProblemDTO,
  MediaProblemPageDTO,
  MediaProblemType,
} from '../types.ts';
import { WIRE_MEDIA_PROBLEM_TYPES } from '../../../shared/wire.ts';
import {
  AsyncSection,
  Button,
  Card,
  CopyButton,
  EmptyState,
  InfoTip,
  ListSkeleton,
  Notice,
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

/* ------------------------------------------------------------------ */
/* 媒体库体检（inventory）                                            */
/* ------------------------------------------------------------------ */

const PROBLEM_TYPES = WIRE_MEDIA_PROBLEM_TYPES;
type ProblemType = MediaProblemType;

const PROBLEM_TYPE_LABELS: Record<ProblemType, string> = {
  missing: '文件缺失',
  size_mismatch: '大小不符',
  hash_mismatch: '哈希不符',
};

/** 一页问题行；与服务端默认一致的分页口径。 */
const PROBLEM_PAGE_SIZE = 20;
/** 扫描窗口：服务端默认 200，循环到扫完为止。 */
const SCAN_PAGE_SIZE = 200;
/** 扫描循环的保护上限（50 × 200 = 1 万行），防止异常情况下无限翻页。 */
const SCAN_MAX_PAGES = 50;

interface ScanSummary {
  checked: number;
  ok: number;
  missing: number;
  sizeMismatch: number;
  hashMismatch: number;
  restored: number;
  scannedAt: string;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** `GET /api/library/problems` envelope (no decode shape in `decode.ts` yet). */
function asProblemPage(raw: unknown): MediaProblemPageDTO {
  const record = asRecord(raw);
  const problems = Array.isArray(record.problems) ? (record.problems as MediaProblemDTO[]) : [];
  const countsRaw = asRecord(record.counts);
  const counts = {
    missing: asNumber(countsRaw.missing, 0),
    size_mismatch: asNumber(countsRaw.size_mismatch, 0),
    hash_mismatch: asNumber(countsRaw.hash_mismatch, 0),
  };
  return {
    problems,
    total: asNumber(record.total, problems.length),
    limit: asNumber(record.limit, PROBLEM_PAGE_SIZE),
    offset: asNumber(record.offset, 0),
    truncated: record.truncated === true,
    counts,
  };
}

/** `POST /api/library/verify` answer, tolerant of an older backend. */
function asScanResult(raw: unknown): InventoryScanResultDTO {
  const record = asRecord(raw);
  const samples = Array.isArray(record.samples) ? (record.samples as MediaProblemDTO[]) : [];
  return {
    checked: asNumber(record.checked, 0),
    ok: asNumber(record.ok, 0),
    missing: asNumber(record.missing, 0),
    sizeMismatch: asNumber(record.sizeMismatch, 0),
    hashMismatch: asNumber(record.hashMismatch, 0),
    restored: asNumber(record.restored, 0),
    scannedAt: typeof record.scannedAt === 'string' ? record.scannedAt : new Date().toISOString(),
    limit: asNumber(record.limit, SCAN_PAGE_SIZE),
    offset: asNumber(record.offset, 0),
    hash: record.hash === true,
    samples,
  };
}

/** 集号 / 期次：日期型综艺用日期，电影与普通剧集用 SxxExx。 */
function problemUnitLabel(problem: MediaProblemDTO): string {
  if (problem.airDate) return formatDateCellLabel(problem.airDate, problem.part);
  return episodeLabel(problem.season, problem.episode);
}

export function InventoryPage() {
  const library = useAsyncData(() => api.getLibrary(), []);
  const { navigate, search } = useRouter();

  // 体检：问题列表（分页）+ 同步扫描（分页循环，带进度）。
  const [problemType, setProblemType] = useState<ProblemType>('missing');
  const [problemOffset, setProblemOffset] = useState(0);
  const [problemPage, setProblemPage] = useState<MediaProblemPageDTO | null>(null);
  const [problemLoading, setProblemLoading] = useState(true);
  const [problemError, setProblemError] = useState<string | null>(null);
  const [problemNonce, setProblemNonce] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<number | null>(null);
  const [scanSummary, setScanSummary] = useState<ScanSummary | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProblemLoading(true);
    setProblemError(null);
    const query = new URLSearchParams({
      type: problemType,
      limit: String(PROBLEM_PAGE_SIZE),
      offset: String(problemOffset),
    });
    void request<unknown>('GET', `/api/library/problems?${query.toString()}`)
      .then((raw) => {
        if (cancelled) return;
        setProblemPage(asProblemPage(raw));
        setProblemLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setProblemError(toApiError(reason).message);
        setProblemLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [problemType, problemOffset, problemNonce]);

  const reloadProblems = () => setProblemNonce((value) => value + 1);

  const changeProblemType = (type: ProblemType) => {
    if (type === problemType) return;
    setProblemType(type);
    setProblemOffset(0);
    setProblemPage(null);
  };

  /**
   * 扫描媒体库：服务端一次只读一个窗口，这里循环到扫完（`checked` 为实际检查行数，
   * 用它推进 offset），并在扫描期间显示已检查数量。
   */
  const runScan = async () => {
    if (scanning) return;
    setScanning(true);
    setScanError(null);
    setScanSummary(null);
    setScanProgress(0);
    const totals = { checked: 0, ok: 0, missing: 0, sizeMismatch: 0, hashMismatch: 0, restored: 0 };
    let offset = 0;
    let scannedAt = new Date().toISOString();
    try {
      for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
        const raw = await request<unknown>('POST', '/api/library/verify', {
          limit: SCAN_PAGE_SIZE,
          offset,
        });
        const result = asScanResult(raw);
        totals.checked += result.checked;
        totals.ok += result.ok;
        totals.missing += result.missing;
        totals.sizeMismatch += result.sizeMismatch;
        totals.hashMismatch += result.hashMismatch;
        totals.restored += result.restored;
        scannedAt = result.scannedAt;
        setScanProgress(totals.checked);
        offset += result.checked;
        if (result.checked === 0 || result.checked < result.limit) break;
      }
      setScanSummary({ ...totals, scannedAt });
      // 扫描会改 verify_state：问题列表与左侧库列表都要重读，页码回到第一页
      // （问题可能被修好，停在原来的深页会看到空列表）。
      setProblemOffset(0);
      reloadProblems();
      library.reload();
    } catch (reason) {
      setScanError(toApiError(reason).message);
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  };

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

  const problemRows = problemPage?.problems ?? [];
  const problemTotalCount = problemPage
    ? problemPage.counts.missing + problemPage.counts.size_mismatch + problemPage.counts.hash_mismatch
    : 0;
  const problemPagerLabel = !problemPage
    ? ''
    : problemPage.problems.length === 0
      ? `共 ${problemPage.total} 条`
      : problemPage.offset > 0
        ? `第 ${problemPage.offset + 1}–${problemPage.offset + problemPage.problems.length} 条 / 共 ${problemPage.total} 条`
        : `${problemPage.problems.length} 条 / 共 ${problemPage.total} 条`;

  const showDetail = selectedView !== null;

  return (
    <>
      <PageHeader
        title="媒体库"
        actions={
          <>
            <Button variant="primary" icon="search" loading={scanning} onClick={() => void runScan()}>
              扫描媒体库
            </Button>
            <Button variant="plain" icon="refresh" onClick={library.reload}>
              刷新
            </Button>
          </>
        }
      />

      <div className="stat-grid stat-grid-three">
        <StatTile icon="library" tone="blue" value={totals.dramas} label="剧集" />
        <StatTile icon="film" tone="green" value={totals.files} label="文件" />
        <StatTile icon="database" tone="purple" value={formatBytes(totals.bytes)} label="占用空间" />
      </div>

      {scanning ? <Notice tone="info">正在核对媒体文件… 已检查 {scanProgress ?? 0} 个</Notice> : null}

      {scanError ? (
        <Notice tone="error" title="扫描失败" onDismiss={() => setScanError(null)}>
          {scanError}
        </Notice>
      ) : null}

      {scanSummary ? (
        <Notice
          tone={
            scanSummary.missing + scanSummary.sizeMismatch + scanSummary.hashMismatch > 0
              ? 'warning'
              : 'success'
          }
          title="体检完成"
          onDismiss={() => setScanSummary(null)}
        >
          检查 {scanSummary.checked} 个文件：缺失 {scanSummary.missing}、大小不符 {scanSummary.sizeMismatch}
          、哈希不符 {scanSummary.hashMismatch}
          {scanSummary.restored > 0 ? `；恢复 ${scanSummary.restored}` : ''}。
        </Notice>
      ) : null}

      <Card className="inventory-problems">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              库体检
              <InfoTip
                label="库体检说明"
                tip="核对每条媒体记录与磁盘上的文件。缺失=文件不在原路径；大小不符=文件被替换或截断；哈希不符=体积相同但内容不同（只有显式哈希校验才会标记）。扫描只读，不删除记录也不删除文件。"
              />
            </h2>
          </div>
          <div className="card-head-actions">
            <Button variant="plain" icon="refresh" loading={problemLoading} onClick={reloadProblems}>
              刷新问题
            </Button>
          </div>
        </div>

        <SegmentedControl
          ariaLabel="问题类型"
          options={PROBLEM_TYPES.map((type) => ({
            value: type,
            label: PROBLEM_TYPE_LABELS[type],
            count: problemPage?.counts[type],
          }))}
          value={problemType}
          onChange={changeProblemType}
        />

        {problemType === 'missing' && (problemPage?.counts.missing ?? 0) > 0 ? (
          <Notice tone="warning">
            记录还在、磁盘上找不到文件：可在所属剧详情页重新下载该集；若是外部改名或移动，需要手动放回原路径。
          </Notice>
        ) : null}

        {problemError ? (
          <Notice tone="error" title="问题列表加载失败">
            <p>{problemError}</p>
            <div style={{ marginTop: 8 }}>
              <Button size="sm" variant="secondary" onClick={reloadProblems}>
                重试
              </Button>
            </div>
          </Notice>
        ) : null}

        {problemLoading && !problemPage ? <ListSkeleton rows={3} /> : null}

        {!problemError && !problemLoading && problemRows.length === 0 ? (
          problemTotalCount === 0 ? (
            <EmptyState
              icon="checkCircle"
              title="媒体库与数据库一致"
              description="点「扫描媒体库」可再核对一次。"
            />
          ) : (
            <EmptyState icon="checkCircle" title={`没有${PROBLEM_TYPE_LABELS[problemType]}问题`} />
          )
        ) : null}

        {problemRows.length > 0 ? (
          <>
            <div className="inventory-problem-list">
              {problemRows.map((problem) => (
                <div className="inventory-problem" key={problem.mediaFileId}>
                  <div className="inventory-problem-main">
                    <span className="inventory-problem-title">
                      {problem.dramaTitle} · {problemUnitLabel(problem)}
                      <Pill meta={verifyStateMeta(problem.verifyState)} dot={false} />
                    </span>
                    <span className="inventory-problem-meta">
                      {problem.quality ? qualityLabel(problem.quality) : '未知画质'} ·{' '}
                      {formatBytes(problem.sizeBytes)}
                    </span>
                    <span className="inventory-problem-path mono wrap-anywhere">{problem.relativePath}</span>
                  </div>
                  <div className="inventory-problem-actions">
                    <Link className="btn btn-secondary btn-sm" to={`/dramas/${problem.dramaId}`}>
                      打开所属剧
                    </Link>
                    <CopyButton text={problem.relativePath} label="复制路径" />
                  </div>
                </div>
              ))}
            </div>
            <div className="inventory-problem-pager">
              <span className="muted">{problemPagerLabel}</span>
              <div className="inventory-problem-pager-actions">
                <Button
                  size="sm"
                  variant="plain"
                  icon="chevronLeft"
                  disabled={problemOffset === 0 || problemLoading}
                  onClick={() => setProblemOffset(Math.max(0, problemOffset - PROBLEM_PAGE_SIZE))}
                >
                  上一页
                </Button>
                <Button
                  size="sm"
                  variant="plain"
                  disabled={problemPage?.truncated !== true || problemLoading}
                  onClick={() => setProblemOffset(problemOffset + PROBLEM_PAGE_SIZE)}
                >
                  下一页
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </Card>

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
                    <Link className="btn btn-secondary btn-sm" to={`/dramas/${selectedView.dramaId}`}>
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

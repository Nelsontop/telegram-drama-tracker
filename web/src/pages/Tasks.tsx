import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, dramaPosterSrc, toApiError } from '../api.ts';
import {
  basename,
  episodeLabel,
  formatBytes,
  formatDateTime,
  formatRelative,
  initialOf,
  percent,
  qualityLabel,
  shortHash,
  truncate,
} from '../format.ts';
import { taskStateMeta } from '../labels.ts';
import {
  TASK_STATUS_BUCKET,
  isTaskActive,
  isTaskCancellable,
  isTaskDeletable,
  isTaskRetryable,
  isTaskTerminal,
  type TaskState,
} from '../taskStatus.ts';
import { useAsyncData, useFlash, useLiveData } from '../hooks.ts';
import { useEnumSearchParam, useSearchParam } from '../router.tsx';
import type { TaskAttemptDTO, TaskDTO, TaskSourceDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FlashBar,
  InfoTip,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  ProgressBar,
  SegmentedControl,
  StatTile,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
import '../styles/tasks.css';

type TaskFilter = 'all' | 'active' | 'waiting' | 'error' | 'manual' | 'completed';

/** 一页任务的全部读结果：实时重读与「加载更多」都改这一份。 */
interface TaskPageState {
  tasks: TaskDTO[];
  total: number;
  counts: Record<string, number>;
}

const EMPTY_TASKS: TaskDTO[] = [];
const EMPTY_COUNTS: Record<string, number> = {};

/**
 * 优先级（gap-review G2）：服务端的认领与列表都用 `priority DESC` 排序，
 * 写入点是 `PATCH /api/tasks/:id`，边界 -10..10 由服务端裁定（这里只是两个按钮
 * 的取值）。0 = 历史默认，正数先认领，负数排到队尾。
 *
 * 三态交互（+10 / 0 / −10）：置顶与降级互斥，在同一侧再点一次回到 0，行内
 * pill 显示当前态。刻意不做 ±1 步进 —— 队列里只有「这一集先下」「这一集最后下」
 * 两种真实意图，步进只会多出一个没人校准的刻度，还让「恢复普通」失去唯一路径。
 */
const PRIORITY_TOP = 10;
const PRIORITY_LOW = -10;

/** One page holds 100 tasks; refreshing after SSE keeps every loaded page. */
const PAGE_SIZE = 100;
const MAX_TASKS = 1000;

const POSTER_GRADIENTS = [
  'linear-gradient(150deg, #0a84ff, #5e5ce6)',
  'linear-gradient(150deg, #30b0c7, #0a84ff)',
  'linear-gradient(150deg, #af52de, #5e5ce6)',
  'linear-gradient(150deg, #ff9f0a, #ff375f)',
  'linear-gradient(150deg, #34c759, #30b0c7)',
];

interface GroupCounts {
  active: number;
  waiting: number;
  failed: number;
  completed: number;
}

interface DramaGroup {
  key: string;
  dramaId: number | null;
  title: string;
  tasks: TaskDTO[];
  counts: GroupCounts;
  latestUpdatedAt: string | null;
  aggregateProgress: number | null;
  aggregateTotal: number | null;
}

/** Tab filters are exactly the status buckets owned by `taskStatus.ts`. */
function matchesFilter(task: TaskDTO, filter: TaskFilter): boolean {
  if (filter === 'all') return true;
  return TASK_STATUS_BUCKET[task.state] === filter;
}

function taskTimestamp(task: TaskDTO): number {
  const raw = task.updatedAt ?? task.createdAt;
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

function groupKeyOf(task: TaskDTO): string {
  const id = task.dramaId ?? task.drama?.id;
  if (typeof id === 'number') return `drama:${id}`;
  const title = task.dramaTitle ?? task.drama?.title;
  if (title) return `title:${title.toLowerCase()}`;
  return 'unknown';
}

function groupTitleOf(task: TaskDTO): string {
  const id = task.dramaId ?? task.drama?.id;
  const title = task.dramaTitle ?? task.drama?.title;
  if (title) return title;
  if (typeof id === 'number') return `剧集 #${id}`;
  return '未关联剧集';
}

function buildGroups(tasks: TaskDTO[]): DramaGroup[] {
  const map = new Map<string, DramaGroup>();
  for (const task of tasks) {
    const key = groupKeyOf(task);
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        dramaId: task.dramaId ?? task.drama?.id ?? null,
        title: groupTitleOf(task),
        tasks: [],
        counts: { active: 0, waiting: 0, failed: 0, completed: 0 },
        latestUpdatedAt: null,
        aggregateProgress: null,
        aggregateTotal: null,
      };
      map.set(key, group);
    }
    group.tasks.push(task);
  }
  for (const group of map.values()) {
    // 服务端已按 `priority DESC` 排好，但这里按剧分组合并后必须把优先级放在
    // 时间前面，否则刚"置顶"的行会被"最近更新"挤回原位，看起来像没生效。
    group.tasks.sort((a, b) => {
      const byPriority = (b.priority ?? 0) - (a.priority ?? 0);
      return byPriority !== 0 ? byPriority : taskTimestamp(b) - taskTimestamp(a);
    });
    group.counts = { active: 0, waiting: 0, failed: 0, completed: 0 };
    let activeProgress = 0;
    let activeTotal = 0;
    for (const task of group.tasks) {
      const bucket = TASK_STATUS_BUCKET[task.state];
      if (bucket === 'active') {
        group.counts.active += 1;
        // Archiving tasks report their own byte counters; download counters are already full.
        const archiving = task.state === 'archiving';
        const progress = archiving ? task.archiveProgressBytes : task.progressBytes;
        const total = archiving ? task.archiveTotalBytes : task.totalBytes;
        if (typeof progress === 'number') activeProgress += progress;
        if (typeof total === 'number') activeTotal += total;
      } else if (bucket === 'waiting') group.counts.waiting += 1;
      else if (bucket === 'error') group.counts.failed += 1;
      else if (bucket === 'completed') group.counts.completed += 1;
      if (task.updatedAt) {
        if (!group.latestUpdatedAt || Date.parse(task.updatedAt) > Date.parse(group.latestUpdatedAt)) {
          group.latestUpdatedAt = task.updatedAt;
        }
      }
    }
    group.aggregateProgress = activeTotal > 0 ? activeProgress : null;
    group.aggregateTotal = activeTotal > 0 ? activeTotal : null;
  }
  return [...map.values()].sort((a, b) => {
    const rank = (group: DramaGroup): number => {
      if (group.counts.active > 0) return 0;
      if (group.counts.failed > 0 || group.counts.waiting > 0) return 1;
      return 2;
    };
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    return Date.parse(b.latestUpdatedAt ?? '') - Date.parse(a.latestUpdatedAt ?? '');
  });
}

function taskEpisodeLabel(task: TaskDTO): string | null {
  if (!task.episode) return null;
  const season = task.episode.season ?? 1;
  const number = task.episode.episode;
  return typeof number === 'number' ? episodeLabel(season, number) : null;
}

/** Download speed suffix (" · 5.6 MB/s"); empty string when the server reports none. */
function formatTaskSpeed(speed?: number | null): string {
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = speed;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return ` · ${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}/s`;
}

function taskProgressText(task: TaskDTO): string | null {
  if (typeof task.totalBytes !== 'number' || task.totalBytes <= 0) return null;
  if (typeof task.progressBytes !== 'number') return null;
  return `${formatBytes(task.progressBytes)} / ${formatBytes(task.totalBytes)}${formatTaskSpeed(task.speedBytesPerSec)}`;
}

/** 0–100 from the archive counters; null when the server did not report a total. */
function taskArchivePercent(task: TaskDTO): number | null {
  if (typeof task.archiveTotalBytes !== 'number' || task.archiveTotalBytes <= 0) return null;
  return percent(task.archiveProgressBytes, task.archiveTotalBytes);
}

/** Short label for the archiving stage (copying / verifying / publishing). */
function taskArchiveText(task: TaskDTO): string | null {
  if (task.state !== 'archiving') return null;
  const pct = taskArchivePercent(task);
  const suffix = pct !== null ? ` ${pct}%` : '';
  if (task.archivePhase === 'verifying') return `正在校验${suffix}`;
  if (task.archivePhase === 'publishing') return `正在发布${suffix}`;
  return `正在写入媒体库${suffix}`;
}

function taskSourceLabel(source: TaskSourceDTO | null | undefined): string {
  const title = source?.title?.trim();
  const username = source?.username?.trim().replace(/^@/, '');
  const label = title && !/^telegram(?: bot)?$/i.test(title) ? title : username ? `@${username}` : null;
  if (!label) return '来源未记录';
  return source?.kind === 'bot' && !/(?:（机器人）|\(机器人\))$/.test(label) ? `${label}（机器人）` : label;
}

function taskSizeLabel(...sizes: Array<number | null | undefined>): string {
  const bytes = sizes.find((size) => typeof size === 'number' && Number.isFinite(size) && size > 0);
  return typeof bytes === 'number' ? formatBytes(bytes) : '—';
}

export function TasksPage() {
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilter] = useEnumSearchParam<TaskFilter>(
    'state',
    ['all', 'active', 'waiting', 'error', 'manual', 'completed'],
    'all',
  );
  const [query, setQuery] = useSearchParam('q');
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [expandedAttempts, setExpandedAttempts] = useState<Set<number>>(new Set());
  const [actionId, setActionId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TaskDTO | null>(null);
  const { flash, showFlash } = useFlash();
  const loadedRef = useRef(0);

  /**
   * 列表的实时生命周期：SSE 优先、断流回退 3s 轮询、事件合并 500ms、
   * 重读保留旧值（后台刷新不再闪骨架）。
   */
  const list = useLiveData<TaskPageState>({
    load: async () => {
      const limit = Math.min(Math.max(PAGE_SIZE, loadedRef.current), MAX_TASKS);
      const page = await api.listTasksPage({ limit, offset: 0 });
      loadedRef.current = page.tasks.length;
      return { tasks: page.tasks, total: page.total, counts: page.counts };
    },
    plan: { debounceMs: 500, pollMs: 3000, reconnectMs: 30_000 },
  });
  const tasks = list.data?.tasks ?? EMPTY_TASKS;
  const total = list.data?.total ?? 0;
  const serverCounts = list.data?.counts ?? EMPTY_COUNTS;
  const loading = list.loading;
  const error = list.error;
  const live = list.mode;
  const { setData: setPageState, setError: setListError } = list;

  /** Manual refresh starts over from one page. */
  const refresh = useCallback(() => {
    loadedRef.current = PAGE_SIZE;
    list.reload();
  }, [list.reload]);

  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    try {
      const page = await api.listTasksPage({ limit: PAGE_SIZE, offset: loadedRef.current });
      setPageState((previous) => {
        const seen = new Set((previous?.tasks ?? EMPTY_TASKS).map((task) => task.id));
        const merged = [
          ...(previous?.tasks ?? EMPTY_TASKS),
          ...page.tasks.filter((task) => !seen.has(task.id)),
        ];
        loadedRef.current = merged.length;
        return { tasks: merged, total: page.total, counts: page.counts };
      });
      setListError(null);
    } catch (reason) {
      setListError(toApiError(reason));
    } finally {
      setLoadingMore(false);
    }
  }, [setPageState, setListError]);

  // Posters are optional; failures simply fall back to the gradient tile.
  const dramas = useAsyncData(() => api.listDramas(), []);
  const posterByDramaId = useMemo(() => {
    const map = new Map<number, string>();
    for (const drama of dramas.data ?? []) {
      const src = dramaPosterSrc(drama);
      if (src) map.set(drama.id, src);
    }
    return map;
  }, [dramas.data]);

  // Tab counters come from the server (whole filtered set), not from the rows
  // currently loaded — otherwise a tab would undercount before "load more".
  const counts = useMemo(() => {
    let active = 0;
    let waiting = 0;
    let failed = 0;
    let manual = 0;
    let completed = 0;
    for (const [state, count] of Object.entries(serverCounts)) {
      if (!Object.hasOwn(TASK_STATUS_BUCKET, state)) continue;
      const bucket = TASK_STATUS_BUCKET[state as TaskState];
      if (bucket === 'active') active += count;
      else if (bucket === 'waiting') waiting += count;
      else if (bucket === 'error') failed += count;
      else if (bucket === 'manual') manual += count;
      else if (bucket === 'completed') completed += count;
    }
    return { all: total, active, waiting, error: failed, manual, completed };
  }, [serverCounts, total]);

  const visibleGroups = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const filtered = tasks.filter((task) => {
      if (!matchesFilter(task, filter)) return false;
      if (!keyword) return true;
      return groupTitleOf(task).toLowerCase().includes(keyword);
    });
    return buildGroups(filtered);
  }, [tasks, filter, query]);

  const allExpanded =
    visibleGroups.length > 0 && visibleGroups.every((group) => expandedGroups.has(group.key));

  const toggleGroup = (key: string) => {
    setExpandedGroups((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllGroups = () => {
    setExpandedGroups((previous) => {
      if (allExpanded) {
        const next = new Set(previous);
        for (const group of visibleGroups) next.delete(group.key);
        return next;
      }
      const next = new Set(previous);
      for (const group of visibleGroups) next.add(group.key);
      return next;
    });
  };

  const toggleAttempts = (taskId: number) => {
    setExpandedAttempts((previous) => {
      const next = new Set(previous);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const runTaskAction = async (task: TaskDTO, action: 'cancel' | 'retry' | 'delete') => {
    if (actionId !== null) return;
    setActionId(task.id);
    try {
      if (action === 'cancel') await api.cancelTask(task.id);
      else if (action === 'retry') await api.retryTask(task.id);
      else await api.deleteTask(task.id);
      showFlash(
        'success',
        action === 'cancel'
          ? `已请求取消任务 #${task.id}`
          : action === 'retry'
            ? `任务 #${task.id} 已重新排队`
            : `任务 #${task.id} 已删除`,
      );
      list.reload();
    } catch (reason) {
      const apiError = toApiError(reason);
      // 409 = the task is still queued/running and has to be cancelled first.
      showFlash(
        'error',
        action === 'delete' && apiError.status === 409
          ? '任务正在执行或等待中，请先取消后再删除'
          : apiError.message,
      );
    } finally {
      setActionId(null);
      if (action === 'delete') setDeleteTarget(null);
    }
  };

  /**
   * 改队列优先级（置顶 +10 / 降级 -10 / 再点一次回到 0）。终态任务没有入口，
   * 服务端也会回 409；这里只把两种失败翻译成人话。
   */
  const runPriority = async (task: TaskDTO, priority: number) => {
    if (actionId !== null) return;
    setActionId(task.id);
    try {
      await api.setTaskPriority(task.id, priority);
      showFlash(
        'success',
        priority === 0
          ? `任务 #${task.id} 已恢复普通优先级`
          : priority > 0
            ? `任务 #${task.id} 已置顶`
            : `任务 #${task.id} 已降级`,
      );
      list.reload();
    } catch (reason) {
      const apiError = toApiError(reason);
      showFlash('error', apiError.status === 409 ? '任务已结束，无法调整优先级' : apiError.message);
    } finally {
      setActionId(null);
    }
  };

  const filterOptions = [
    { value: 'all' as const, label: '全部', count: counts.all },
    { value: 'active' as const, label: '进行中', count: counts.active },
    { value: 'waiting' as const, label: '等待', count: counts.waiting },
    { value: 'error' as const, label: '失败', count: counts.error },
    { value: 'manual' as const, label: '待人工', count: counts.manual },
    { value: 'completed' as const, label: '已完成', count: counts.completed },
  ];

  const canLoadMore = tasks.length < Math.min(total, MAX_TASKS);
  const shownTotal = filter === 'all' ? total : (counts[filter] ?? total);
  const fullyLoaded = tasks.length >= total;

  return (
    <>
      <PageHeader
        title={
          <>
            任务
            <InfoTip
              label="任务执行说明"
              tip="任务由服务端执行，关闭页面不会中断下载；失败重试会从头重下当前集。"
            />
          </>
        }
        actions={
          <>
            <span className={`live-badge live-${live}`}>
              <span className="live-dot" aria-hidden="true" />
              {live === 'sse' ? '实时更新' : live === 'polling' ? '轮询兜底' : '连接中'}
            </span>
            <Button variant="plain" icon="refresh" onClick={() => void refresh()}>
              刷新
            </Button>
          </>
        }
      />

      <FlashBar flash={flash} />

      {live === 'polling' ? (
        <Notice tone="info">实时事件流已断开，已改用 3 秒轮询。</Notice>
      ) : null}

      <div className="stat-grid">
        <StatTile to="/tasks?state=active" icon="download" tone="teal" value={counts.active} label="进行中" />
        <StatTile to="/tasks?state=waiting" icon="clock" tone="orange" value={counts.waiting} label="等待" />
        <StatTile to="/tasks?state=error" icon="alert" tone="red" value={counts.error} label="失败" />
        <StatTile to="/tasks?state=completed" icon="checkCircle" tone="green" value={counts.completed} label="已完成" />
      </div>

      <Toolbar className="task-filters">
        <SegmentedControl options={filterOptions} value={filter} onChange={setFilter} />
        <div className="search-field">
          <Icon name="search" size={17} />
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索剧名"
            aria-label="按剧名搜索任务"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
      </Toolbar>

      <div className="task-toolbar">
        <span className="muted">
          {fullyLoaded
            ? `共 ${visibleGroups.length} 部剧 · ${shownTotal} 个任务`
            : `已加载 ${tasks.length} / ${total} 个任务`}
        </span>
        <Button
          size="sm"
          variant="secondary"
          icon={allExpanded ? 'chevronUp' : 'chevronDown'}
          disabled={visibleGroups.length === 0}
          onClick={toggleAllGroups}
        >
          {allExpanded ? '全部收起' : '全部展开'}
        </Button>
      </div>

      {loading ? (
        <Card>
          <ListSkeleton rows={4} />
        </Card>
      ) : error ? (
        <Card>
          <ErrorState error={error} onRetry={() => void refresh()} />
        </Card>
      ) : visibleGroups.length > 0 ? (
        <div className="task-groups">
          {visibleGroups.map((group) => (
            <TaskGroupCard
              key={group.key}
              group={group}
              posterUrl={group.dramaId != null ? (posterByDramaId.get(group.dramaId) ?? null) : null}
              expanded={expandedGroups.has(group.key)}
              onToggle={() => toggleGroup(group.key)}
              actionId={actionId}
              expandedAttempts={expandedAttempts}
              onToggleAttempts={toggleAttempts}
              onCancel={(task) => void runTaskAction(task, 'cancel')}
              onRetry={(task) => void runTaskAction(task, 'retry')}
              onDelete={setDeleteTarget}
              onPriority={(task, priority) => void runPriority(task, priority)}
            />
          ))}
        </div>
      ) : (
        <Card>
          <EmptyState
            icon="tasks"
            title={tasks.length === 0 ? '暂无任务' : '当前筛选下没有任务'}
            description={tasks.length === 0 ? '在剧集详情页点击缺集格或扫描补集后，任务会显示在这里。' : undefined}
            action={
              tasks.length === 0 ? undefined : (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFilter('all');
                    setQuery('');
                  }}
                >
                  清除筛选
                </Button>
              )
            }
          />
        </Card>
      )}

      {!loading && !error && canLoadMore ? (
        <div className="task-load-more">
          <Button variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
            加载更多
          </Button>
        </div>
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除任务"
        description="只删除任务记录，不会删除已下载文件。任务正在执行时需先取消。"
        confirmLabel="删除"
        loading={actionId !== null}
        onConfirm={() => {
          if (deleteTarget) void runTaskAction(deleteTarget, 'delete');
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
}

function TaskGroupCard({
  group,
  posterUrl,
  expanded,
  onToggle,
  actionId,
  expandedAttempts,
  onToggleAttempts,
  onCancel,
  onRetry,
  onDelete,
  onPriority,
}: {
  group: DramaGroup;
  posterUrl: string | null;
  expanded: boolean;
  onToggle: () => void;
  actionId: number | null;
  expandedAttempts: Set<number>;
  onToggleAttempts: (taskId: number) => void;
  onCancel: (task: TaskDTO) => void;
  onRetry: (task: TaskDTO) => void;
  onDelete: (task: TaskDTO) => void;
  onPriority: (task: TaskDTO, priority: number) => void;
}) {
  const [posterFailed, setPosterFailed] = useState(false);
  const headingId = useId();
  const tableId = useId();
  useEffect(() => setPosterFailed(false), [posterUrl]);
  const progress =
    group.aggregateTotal !== null && group.aggregateTotal > 0
      ? percent(group.aggregateProgress, group.aggregateTotal)
      : null;

  return (
    <section className="task-group" aria-label={`${group.title} 的任务`}>
      <h2 className="task-group-heading" id={headingId}>
        <button
        type="button"
        className="task-group-row"
        aria-expanded={expanded}
        aria-controls={expanded ? tableId : undefined}
        onClick={onToggle}
      >
        <span className="task-group-poster" aria-hidden="true">
          {posterUrl && !posterFailed ? (
            <img src={posterUrl} alt="" loading="lazy" onError={() => setPosterFailed(true)} />
          ) : (
            <span
              className="poster-fallback"
              style={{ background: POSTER_GRADIENTS[(group.dramaId ?? 0) % POSTER_GRADIENTS.length] }}
            >
              {initialOf(group.title)}
            </span>
          )}
        </span>
        <span className="task-group-main">
          <span className="task-group-title-row">
            <span className="task-group-title">{group.title}</span>
            <span className="task-group-count">共 {group.tasks.length} 个任务</span>
          </span>
          <span className="task-group-summary">
            进行中 {group.counts.active} · 等待 {group.counts.waiting} · 失败 {group.counts.failed} · 已完成{' '}
            {group.counts.completed}
          </span>
          {group.counts.active > 0 ? (
            <span className="task-group-progress">
              <ProgressBar
                value={group.aggregateProgress}
                max={group.aggregateTotal}
                tone="teal"
                label={`${group.title} 聚合进度`}
              />
              <span className="task-group-progress-text">
                {progress !== null ? `${progress}%` : '处理中…'}
              </span>
            </span>
          ) : null}
          <span className="task-group-meta">
            {group.latestUpdatedAt ? `最近更新 ${formatRelative(group.latestUpdatedAt)}` : '暂无更新时间'}
          </span>
        </span>
        <span className="task-group-chevron" aria-hidden="true">
          <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={18} />
        </span>
        </button>
      </h2>

      {expanded ? (
        <div className="task-group-body" id={tableId} role="table" aria-labelledby={headingId}>
          <div className="task-table-header" role="row">
            <span role="columnheader">任务</span>
            <span className="task-cell-source" role="columnheader">来源</span>
            <span role="columnheader">进度</span>
            <span role="columnheader">状态</span>
            <span className="task-cell-time" role="columnheader">更新时间</span>
            <span className="task-cell-size" role="columnheader">体积</span>
            <span role="columnheader">操作</span>
          </div>
          {group.tasks.map((task) => (
            <TaskItem
              key={task.id}
              task={task}
              busy={actionId === task.id}
              attemptsOpen={expandedAttempts.has(task.id)}
              onToggleAttempts={() => onToggleAttempts(task.id)}
              onCancel={() => onCancel(task)}
              onRetry={() => onRetry(task)}
              onDelete={() => onDelete(task)}
              onPriority={(priority) => onPriority(task, priority)}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function TaskItem({
  task,
  busy,
  attemptsOpen,
  onToggleAttempts,
  onCancel,
  onRetry,
  onDelete,
  onPriority,
}: {
  task: TaskDTO;
  busy: boolean;
  attemptsOpen: boolean;
  onToggleAttempts: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onPriority: (priority: number) => void;
}) {
  const detailId = useId();
  const state = taskStateMeta(task.state);
  const cancellable = isTaskCancellable(task.state);
  const retryable = isTaskRetryable(task.state);
  const deletable = isTaskDeletable(task.state);
  // 终态任务不会再被认领，服务端拒绝改优先级（409），所以只对活任务给入口。
  const terminal = isTaskTerminal(task.state);
  const priority = task.priority ?? 0;
  const episode = taskEpisodeLabel(task);
  const fileName = basename(task.targetPath);
  const name = episode ?? (fileName || `任务 #${task.id}`);
  const quality = task.targetQuality ? qualityLabel(task.targetQuality) : null;
  const progressText = taskProgressText(task);
  const archiving = task.state === 'archiving';
  const total = archiving ? task.archiveTotalBytes : task.totalBytes;
  const transferred = archiving ? task.archiveProgressBytes : task.progressBytes;
  const progressPercent = typeof total === 'number' && total > 0 ? percent(transferred, total) : null;
  const archiveText = taskArchiveText(task);
  const time = task.updatedAt || task.createdAt;
  const source = taskSourceLabel(task.source);
  const relativeTime = formatRelative(time);
  const updated = <time dateTime={time} title={formatDateTime(time)}>{relativeTime}</time>;

  return (
    <div className="task-item" role="rowgroup">
      <div className="task-table-row" role="row">
        <div className="task-cell-task" role="cell">
          <h3 className="task-item-episode" title={name}>{name}</h3>
          {episode && fileName ? <div className="task-item-title" title={fileName}>{fileName}</div> : null}
          <div className="task-item-meta">
            {episode || fileName ? <span>#{task.id}</span> : null}
            {quality ? <span>{quality}</span> : null}
            {task.automated ? <span>订阅自动</span> : null}
            <span className="mobile-only">{source}</span>
            {typeof task.attempts === 'number' ? (
              <span>尝试 {task.attempts}{typeof task.maxAttempts === 'number' ? `/${task.maxAttempts}` : ''}</span>
            ) : null}
            <span className="task-item-mobile-time">{updated}</span>
          </div>
        </div>

        <div className="task-cell-source" role="cell">
          {source}
        </div>

        <div className="task-cell-progress" role="cell">
          {isTaskActive(task.state) || progressText ? (
            <div className="task-item-progress">
              <div className="task-item-progress-text">
                {archiveText ?? (progressPercent !== null ? `${progressPercent}%` : '处理中…')}
                {!archiveText && progressText ? <span> · {progressText}</span> : null}
              </div>
              <ProgressBar value={transferred} max={total} tone={state.tone} label={`${name} 进度`} />
            </div>
          ) : <span className="task-unavailable" aria-label="无进度数据">—</span>}
        </div>

        <div className="task-cell-state" role="cell">
          <Pill meta={state} />
          {priority !== 0 ? (
            <Pill meta={{ label: priority > 0 ? '置顶' : '降级', tone: priority > 0 ? 'teal' : 'gray' }} dot={false} />
          ) : null}
          {task.resultUnknown ? <span className="pill pill-orange">结果未知</span> : null}
        </div>
        <div className="task-cell-time" role="cell">{updated}</div>
        <div className="task-cell-size" role="cell">{taskSizeLabel(task.totalBytes, task.candidate?.sizeBytes)}</div>

        <div className="task-item-actions" role="cell">
          {cancellable ? (
            <Button size="sm" variant="plain" loading={busy} onClick={onCancel}>取消</Button>
          ) : null}
          {retryable ? (
            <Button size="sm" variant="secondary" icon="refresh" loading={busy} onClick={onRetry}>重试</Button>
          ) : null}
          {terminal ? null : (
            <>
              <Button
                size="sm"
                variant="plain"
                loading={busy}
                title={priority > 0 ? '取消置顶，恢复到 0' : '置顶：优先认领（+10）'}
                onClick={() => onPriority(priority > 0 ? 0 : PRIORITY_TOP)}
              >
                {priority > 0 ? '取消置顶' : '置顶'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                loading={busy}
                title={priority < 0 ? '取消降级，恢复到 0' : '降级：排到队尾（-10）'}
                onClick={() => onPriority(priority < 0 ? 0 : PRIORITY_LOW)}
              >
                {priority < 0 ? '取消降级' : '降级'}
              </Button>
            </>
          )}
          {deletable ? (
            <Button size="sm" variant="plain" icon="trash" loading={busy} onClick={onDelete}>删除</Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            icon={attemptsOpen ? 'chevronUp' : 'chevronDown'}
            onClick={onToggleAttempts}
            aria-expanded={attemptsOpen}
            aria-controls={attemptsOpen ? detailId : undefined}
          >
            尝试记录
          </Button>
        </div>
      </div>

      {task.errorMessage ? (
        <div className="task-item-extra" role="row">
          <p className="task-item-error" role="cell" aria-colspan={7}>
            <Icon name="alert" size={14} />
            <span>{task.errorMessage}</span>
            {task.errorCode ? <span className="mono">({task.errorCode})</span> : null}
          </p>
        </div>
      ) : null}

      {attemptsOpen ? (
        <div className="task-item-extra" id={detailId} role="row">
          <div role="cell" aria-colspan={7}>
            <TaskDetailPanel taskId={task.id} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function TaskDetailPanel({ taskId }: { taskId: number }) {
  const detail = useAsyncData(() => api.getTask(taskId), [taskId]);
  return (
    <div className="task-detail">
      <AsyncSection loading={detail.loading} error={detail.error} onRetry={detail.reload}>
        {detail.data ? (
          <>
            <div className="kv-grid">
              <div className="kv">
                <span className="kv-label">任务 ID</span>
                <span className="kv-value mono">#{detail.data.task.id}</span>
              </div>
              <div className="kv">
                <span className="kv-label">创建时间</span>
                <span className="kv-value">{formatDateTime(detail.data.task.createdAt)}</span>
              </div>
              <div className="kv">
                <span className="kv-label">更新时间</span>
                <span className="kv-value">{formatDateTime(detail.data.task.updatedAt)}</span>
              </div>
              {detail.data.episode ? (
                <div className="kv">
                  <span className="kv-label">集数</span>
                  <span className="kv-value">{taskEpisodeLabel({ ...detail.data.task, episode: detail.data.episode }) ?? '—'}</span>
                </div>
              ) : null}
              <div className="kv">
                <span className="kv-label">来源</span>
                <span className="kv-value">{taskSourceLabel(detail.data.task.source)}</span>
              </div>
              <div className="kv">
                <span className="kv-label">体积</span>
                <span className="kv-value">
                  {taskSizeLabel(detail.data.mediaFile?.sizeBytes, detail.data.task.totalBytes, detail.data.candidate?.sizeBytes)}
                </span>
              </div>
              {detail.data.task.priority ? (
                <div className="kv">
                  <span className="kv-label">优先级</span>
                  <span className="kv-value">
                    {detail.data.task.priority > 0
                      ? `置顶（+${detail.data.task.priority}）`
                      : `降级（${detail.data.task.priority}）`}
                  </span>
                </div>
              ) : null}
              {detail.data.task.nextRetryAt ? (
                <div className="kv">
                  <span className="kv-label">下次重试</span>
                  <span className="kv-value">{formatDateTime(detail.data.task.nextRetryAt)}</span>
                </div>
              ) : null}
              {detail.data.task.state === 'archiving' ? (
                <div className="kv">
                  <span className="kv-label">归档进度</span>
                  <span className="kv-value">
                    {taskArchiveText(detail.data.task) ?? '正在写入媒体库'}
                  </span>
                </div>
              ) : null}
              {detail.data.task.targetPath ? (
                <div className="kv kv-wide">
                  <span className="kv-label">目标路径</span>
                  <span className="kv-value mono wrap-anywhere">{detail.data.task.targetPath}</span>
                </div>
              ) : null}
              {detail.data.mediaFile?.path ? (
                <div className="kv kv-wide">
                  <span className="kv-label">入库文件</span>
                  <span className="kv-value mono wrap-anywhere">{detail.data.mediaFile.path}</span>
                </div>
              ) : null}
            </div>

            {detail.data.candidate?.rawText ? (
              <div className="task-candidate">
                <p className="kv-label">候选消息</p>
                <p className="clamp-3">{truncate(detail.data.candidate.rawText, 320)}</p>
              </div>
            ) : null}

            <div>
              <p className="kv-label">尝试记录</p>
              {detail.data.attempts && detail.data.attempts.length > 0 ? (
                <div className="attempt-list">
                  {detail.data.attempts.map((attempt, index) => (
                    <AttemptRow key={attempt.id ?? index} attempt={attempt} />
                  ))}
                </div>
              ) : (
                <p className="muted">还没有尝试记录。</p>
              )}
            </div>
          </>
        ) : null}
      </AsyncSection>
    </div>
  );
}

function AttemptRow({ attempt }: { attempt: TaskAttemptDTO }) {
  const meta = attempt.state ? taskStateMeta(attempt.state) : null;
  return (
    <div className="attempt">
      <div className="attempt-head">
        <span className="attempt-no">尝试 #{attempt.attemptNo ?? '—'}</span>
        {meta ? <Pill meta={meta} dot={false} /> : null}
        <span className="muted">{formatBytes(attempt.bytes)}</span>
      </div>
      <p className="attempt-sub">
        {formatDateTime(attempt.startedAt)}
        {attempt.endedAt ? ` → ${formatDateTime(attempt.endedAt)}` : ''}
      </p>
      {attempt.stagedPath ? <p className="mono wrap-anywhere attempt-path">{attempt.stagedPath}</p> : null}
      {attempt.sha256 ? <p className="mono">sha256: {shortHash(attempt.sha256)}</p> : null}
      {attempt.errorMessage ? <p className="task-item-error">{attempt.errorMessage}</p> : null}
    </div>
  );
}

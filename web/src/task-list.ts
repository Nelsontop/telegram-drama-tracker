/**
 * 任务列表的加载窗口与视图投影 —— 「哪些任务已加载、加载更多与实时重读怎样合并、
 * 筛选/分组/排序/计数怎样派生」的唯一 owner。
 *
 * DOM-free：不碰 React / DOM / fetch。分页读取由调用方注入的 adapter 提供
 * （`Tasks.tsx` 注入 `api.listTasksPage`）；`Tasks.tsx` 继续用 `useLiveData` 承接
 * `live.ts` 的转移表决定「何时重读」，每次重读调用 `store.reload()`，再用
 * `useSyncExternalStore` 渲染 `store.view(filter, query)`。
 *
 * 窗口规则（与旧页面保持一致）：
 *  - 首载 / 实时重读：从 offset 0 重读已加载窗口，`limit = min(max(100, 已加载数), 1000)`，
 *    整窗替换（服务端返回变少时窗口随之收缩）；实时重读保留已加载的页。
 *  - 手动刷新：窗口先回到一页（`limit = 100, offset = 0`），整窗替换。
 *  - 加载更多：`limit = 100, offset = 当前窗口行数`，按 id 去重追加，并采用该页的
 *    `total` / `counts`。
 *
 * 代次（generation）守卫：
 *  - `reload()` 与 `refresh()` 在发起时推进代次；`loadMore()` 只在发起时捕获代次。
 *  - 任何响应（成功或失败）只在代次仍相等时写回。
 * 因此刷新/重读发起之后才返回的旧 `loadMore`、被更新一次重读超越的旧重读都会被丢弃，
 * 不会把深页拼到刚重置的一页上。这是相对旧页面唯一的语义变化（修竞态）。
 */
import { TASK_STATUS_BUCKET, taskStateSortRank, type TaskState } from './taskStatus.ts';
import type { TaskDTO } from './types.ts';

/** The six task-center tabs (same values the URL `state` param accepts). */
export type TaskFilter = 'all' | 'active' | 'waiting' | 'error' | 'manual' | 'completed';

/** Tab filters in the order the segmented control renders them. */
export const TASK_FILTERS = [
  'all',
  'active',
  'waiting',
  'error',
  'manual',
  'completed',
] as const satisfies readonly TaskFilter[];

/**
 * 优先级（gap-review G2）：服务端的认领与列表都用 `priority DESC` 排序，
 * 写入点是 `PATCH /api/tasks/:id`，边界 -10..10 由服务端裁定（这里只是两个按钮
 * 的取值）。0 = 历史默认，正数先认领，负数排到队尾。
 *
 * 三态交互（+10 / 0 / −10）：置顶与降级互斥，在同一侧再点一次回到 0，行内
 * pill 显示当前态。刻意不做 ±1 步进 —— 队列里只有「这一集先下」「这一集最后下」
 * 两种真实意图，步进只会多出一个没人校准的刻度，还让「恢复普通」失去唯一路径。
 */
export const TASK_PRIORITY_TOP = 10;
export const TASK_PRIORITY_LOW = -10;

/** One page holds 100 tasks; a live re-read keeps every already loaded page. */
const PAGE_SIZE = 100;
const MAX_TASKS = 1000;

/** `GET /api/tasks?limit=&offset=` 的一页（`api.listTasksPage` 的返回值满足它）。 */
export interface TaskPageData {
  tasks: readonly TaskDTO[];
  total: number;
  counts: Record<string, number>;
}

/** 分页 adapter 的入参：服务端只认 `limit` / `offset`。 */
export interface TaskPageQuery {
  limit: number;
  offset: number;
}

/** 注入的拉页函数（测试用内存分页，页面注入 HTTP 端点）。 */
export type TaskPageLoader = (query: TaskPageQuery) => Promise<TaskPageData>;

export interface GroupCounts {
  active: number;
  waiting: number;
  failed: number;
  completed: number;
}

/** 一部剧的任务分组（页面 `TaskGroupCard` 的渲染输入）。 */
export interface DramaGroup {
  key: string;
  dramaId: number | null;
  title: string;
  tasks: TaskDTO[];
  counts: GroupCounts;
  latestUpdatedAt: string | null;
  aggregateProgress: number | null;
  aggregateTotal: number | null;
}

/** Tab 计数：`all` 来自 `total`，其余按服务端 per-state `counts` 归档求和。 */
export interface TaskTabCounts {
  all: number;
  active: number;
  waiting: number;
  error: number;
  manual: number;
  completed: number;
}

/** 页面渲染所需的全部派生视图；同一份窗口 + 筛选/关键词下引用稳定。 */
export interface TaskListView {
  groups: DramaGroup[];
  counts: TaskTabCounts;
  total: number;
  /** 已加载窗口的任务数（`tasks.length`）。 */
  loaded: number;
  /** 当前 tab 的总数：`all` 用 total，其余用 tab 计数。 */
  shownTotal: number;
  canLoadMore: boolean;
  /** 已加载数 >= 服务端 total（所有匹配任务都已进入窗口）。 */
  fullyLoaded: boolean;
  loadingMore: boolean;
  /** 最近一次读失败的原因；下一次成功读或成功的加载更多会清掉。 */
  error: unknown;
  /** 整个已加载窗口为空（区分「暂无任务」与「当前筛选下没有任务」）。 */
  empty: boolean;
}

export interface TaskListOptions {
  pageSize?: number;
  maxTasks?: number;
}

/**
 * 任务列表会话：持有窗口状态与代次，订阅者只拿到派生视图。
 * 动作方法总是 resolve（失败进 `view.error`），页面不需要 try/catch。
 */
export interface TaskListStore {
  /** 订阅窗口/加载状态变化；返回取消订阅函数（可直接给 `useSyncExternalStore`）。 */
  readonly subscribe: (listener: () => void) => () => void;
  /** 按 tab + 剧名关键词投影当前窗口；相同状态下返回同一对象引用。 */
  view(filter: TaskFilter, query: string): TaskListView;
  /** 实时/静默重读：重读当前已加载窗口（保留已加载页），丢弃更早的在途读。 */
  reload(): Promise<void>;
  /** 手动刷新：窗口回到一页再重读，丢弃更早的在途读（含旧的加载更多）。 */
  refresh(): Promise<void>;
  /** 加载下一页；发起后若窗口被刷新/重读重置，返回的旧页被丢弃。 */
  loadMore(): Promise<void>;
}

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

function buildGroups(tasks: readonly TaskDTO[]): DramaGroup[] {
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
    // 组内状态优先（共享 `TASK_STATE_SORT_ORDER`）：进行中 → 排队/等待 →
    // 失败/核对 → 待人工 → 已取消 → 已完成，已完成永远排最后，不会被优先级或
    // 更新时间顶到上面。同一状态内才按 priority DESC，再按更新时间 DESC。
    group.tasks.sort((a, b) => {
      const byState = taskStateSortRank(a.state) - taskStateSortRank(b.state);
      if (byState !== 0) return byState;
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

/** Server per-state counts → the six tab counters (unknown states are ignored). */
function tabCounts(total: number, serverCounts: Record<string, number>): TaskTabCounts {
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
}

interface WindowState {
  tasks: TaskDTO[];
  total: number;
  counts: Record<string, number>;
  /** 已成功读入窗口的行数；决定下一次重读的 limit 与加载更多的 offset。 */
  windowSize: number;
  /** 发起新重读/刷新时推进；响应的代次不等于它即被丢弃。 */
  generation: number;
  /** 在途的加载更多请求数（按钮 loading 状态）。 */
  pendingLoadMores: number;
  error: unknown;
}

/**
 * 建一个任务列表会话。`loadPage` 是唯一的外部依赖（HTTP 分页读），
 * 所以单测只需注入一个可控 Promise 的内存分页函数。
 */
export function createTaskList(loadPage: TaskPageLoader, options: TaskListOptions = {}): TaskListStore {
  const pageSize =
    typeof options.pageSize === 'number' && Number.isFinite(options.pageSize) && options.pageSize > 0
      ? Math.trunc(options.pageSize)
      : PAGE_SIZE;
  const maxTasks =
    typeof options.maxTasks === 'number' && Number.isFinite(options.maxTasks) && options.maxTasks > 0
      ? Math.trunc(options.maxTasks)
      : MAX_TASKS;

  const state: WindowState = {
    tasks: [],
    total: 0,
    counts: {},
    windowSize: 0,
    generation: 0,
    pendingLoadMores: 0,
    error: null,
  };
  const listeners = new Set<() => void>();
  let version = 0;
  let cachedView: TaskListView | null = null;
  let cachedVersion = -1;
  let cachedFilter: TaskFilter | null = null;
  let cachedQuery: string | null = null;

  function commit(patch: Partial<WindowState>): void {
    Object.assign(state, patch);
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function buildView(filter: TaskFilter, query: string): TaskListView {
    const keyword = query.trim().toLowerCase();
    const filtered = state.tasks.filter((task) => {
      if (!matchesFilter(task, filter)) return false;
      if (!keyword) return true;
      return groupTitleOf(task).toLowerCase().includes(keyword);
    });
    const groups = buildGroups(filtered);
    const counts = tabCounts(state.total, state.counts);
    const loaded = state.tasks.length;
    return {
      groups,
      counts,
      total: state.total,
      loaded,
      shownTotal: filter === 'all' ? state.total : (counts[filter] ?? state.total),
      canLoadMore: loaded < Math.min(state.total, maxTasks),
      fullyLoaded: loaded >= state.total,
      loadingMore: state.pendingLoadMores > 0,
      error: state.error,
      empty: loaded === 0,
    };
  }

  function view(filter: TaskFilter, query: string): TaskListView {
    if (
      cachedView !== null &&
      cachedVersion === version &&
      cachedFilter === filter &&
      cachedQuery === query
    ) {
      return cachedView;
    }
    cachedView = buildView(filter, query);
    cachedVersion = version;
    cachedFilter = filter;
    cachedQuery = query;
    return cachedView;
  }

  function beginGeneration(): number {
    state.generation += 1;
    return state.generation;
  }

  async function reload(): Promise<void> {
    const generation = beginGeneration();
    const limit = Math.min(Math.max(pageSize, state.windowSize), maxTasks);
    try {
      const page = await loadPage({ limit, offset: 0 });
      if (generation !== state.generation) return;
      commit({
        tasks: page.tasks.slice(),
        total: page.total,
        counts: page.counts,
        windowSize: page.tasks.length,
        error: null,
      });
    } catch (reason) {
      if (generation !== state.generation) return;
      commit({ error: reason });
    }
  }

  async function refresh(): Promise<void> {
    const generation = beginGeneration();
    // Old page reset `loadedRef = PAGE_SIZE` before the reload; a reload that starts
    // while this is in flight therefore also reads just one page.
    state.windowSize = pageSize;
    try {
      const page = await loadPage({ limit: pageSize, offset: 0 });
      if (generation !== state.generation) return;
      commit({
        tasks: page.tasks.slice(),
        total: page.total,
        counts: page.counts,
        windowSize: page.tasks.length,
        error: null,
      });
    } catch (reason) {
      if (generation !== state.generation) return;
      commit({ error: reason });
    }
  }

  async function loadMore(): Promise<void> {
    const generation = state.generation;
    const offset = state.windowSize;
    commit({ pendingLoadMores: state.pendingLoadMores + 1 });
    try {
      const page = await loadPage({ limit: pageSize, offset });
      if (generation !== state.generation) return;
      const seen = new Set(state.tasks.map((task) => task.id));
      const merged = [...state.tasks, ...page.tasks.filter((task) => !seen.has(task.id))];
      commit({
        tasks: merged,
        total: page.total,
        counts: page.counts,
        windowSize: merged.length,
        error: null,
      });
    } catch (reason) {
      if (generation !== state.generation) return;
      commit({ error: reason });
    } finally {
      commit({ pendingLoadMores: Math.max(0, state.pendingLoadMores - 1) });
    }
  }

  return { subscribe, view, reload, refresh, loadMore };
}

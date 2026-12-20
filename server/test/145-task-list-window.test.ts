/**
 * D9 — 任务列表加载窗口 + 视图投影（`web/src/task-list.ts`）。
 *
 * 模块 DOM-free：分页读由注入的 adapter 提供，所以这里不需要服务端、HTTP 或浏览器。
 * 覆盖：
 *  - 首载：offset 0、limit 100；分组 / 排序 / 聚合进度 / tab 计数 / 可继续加载；
 *  - 加载更多：以已加载行数为 offset、按 id 去重追加、采用该页 total/counts；
 *  - 竞态：手动刷新 / 实时重读后，旧 loadMore 的返回不污染新窗口；
 *  - 竞态：交错重读只有最新一次生效，陈旧成功/失败都被丢弃；
 *  - 失败：保留旧值并暴露 error，成功读清除；陈旧失败不落 error；
 *  - 投影：tab 筛选、剧名搜索（含回退标题）、状态优先排序（同状态再优先级/更新时间）、
 *    归档字节聚合；
 *  - 窗口上限与订阅/视图引用稳定性。
 *
 * Run: node --test --test-concurrency=1 server/test/145-task-list-window.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTaskList,
  TASK_FILTERS,
  TASK_PRIORITY_LOW,
  TASK_PRIORITY_TOP,
  type TaskPageData,
  type TaskPageLoader,
  type TaskPageQuery,
} from '../../web/src/task-list.ts';
import type { TaskDTO } from '../../web/src/types.ts';

function task(id: number, patch: Partial<TaskDTO> = {}): TaskDTO {
  return {
    id,
    idempotencyKey: `key-${id}`,
    kind: 'download',
    candidateId: null,
    episodeId: null,
    dramaId: null,
    targetPath: `media/S01E${id}.mp4`,
    targetQuality: null,
    segmentIndex: null,
    state: 'queued',
    priority: 0,
    attempts: 0,
    maxAttempts: 3,
    networkRetries: 0,
    recoveryRetries: 0,
    hardFailures: 0,
    schedulerRebuilds: 0,
    archivePhase: null,
    archiveProgressBytes: 0,
    archiveTotalBytes: null,
    progressBytes: 0,
    totalBytes: null,
    speedBytesPerSec: null,
    errorCode: null,
    errorMessage: null,
    resultUnknown: false,
    automated: false,
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    generation: 0,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    dramaTitle: null,
    source: null,
    ...patch,
  };
}

function rows(from: number, to: number, patch: Partial<TaskDTO> = {}): TaskDTO[] {
  const list: TaskDTO[] = [];
  for (let id = from; id <= to; id += 1) list.push(task(id, patch));
  return list;
}

function page(tasks: TaskDTO[], total: number, counts: Record<string, number>): TaskPageData {
  return { tasks, total, counts };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 可控分页 adapter：每次调用挂起，测试决定谁先返回、成功还是失败。 */
class ManualPager {
  calls: TaskPageQuery[] = [];
  private pending: Deferred<TaskPageData>[] = [];

  load: TaskPageLoader = (query) => {
    this.calls.push(query);
    const entry = deferred<TaskPageData>();
    this.pending.push(entry);
    return entry.promise;
  };

  resolve(index: number, data: TaskPageData): void {
    this.pending[index]!.resolve(data);
  }

  reject(index: number, reason: unknown): void {
    this.pending[index]!.reject(reason);
  }
}

test('145: 首载从 offset 0 读一页，视图给出分组、tab 计数与继续加载状态', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const initial = store.reload();
  assert.deepEqual(pager.calls, [{ limit: 100, offset: 0 }]);

  pager.resolve(
    0,
    page(
      [
        task(1, {
          dramaId: 7,
          dramaTitle: 'Alpha',
          state: 'downloading',
          updatedAt: '2026-12-19T10:00:00.000Z',
        }),
        task(2, { dramaId: 7, dramaTitle: 'Alpha', state: 'queued', updatedAt: '2026-12-19T11:00:00.000Z' }),
        task(3, { dramaId: 8, dramaTitle: 'Beta', state: 'failed', updatedAt: '2026-12-19T09:00:00.000Z' }),
      ],
      230,
      {
        queued: 50,
        downloading: 29,
        archiving: 1,
        failed: 20,
        waiting_network: 5,
        awaiting_manual: 25,
        cancelled: 50,
        completed: 50,
        bogus_state: 99,
      },
    ),
  );
  await initial;

  const view = store.view('all', '');
  assert.equal(view.loaded, 3);
  assert.equal(view.total, 230);
  assert.equal(view.shownTotal, 230);
  assert.equal(view.canLoadMore, true);
  assert.equal(view.fullyLoaded, false);
  assert.equal(view.empty, false);
  assert.equal(view.loadingMore, false);
  assert.equal(view.error, null);
  assert.deepEqual(view.counts, {
    all: 230,
    active: 30,
    waiting: 55,
    error: 70,
    manual: 25,
    completed: 50,
  });
  assert.deepEqual(
    view.groups.map((group) => group.key),
    ['drama:7', 'drama:8'],
    '活跃分组排在失败分组前',
  );
  const alpha = view.groups[0]!;
  assert.equal(alpha.title, 'Alpha');
  assert.deepEqual(
    alpha.tasks.map((entry) => entry.id),
    [1, 2],
    '状态优先：进行中(downloading)排在排队中(queued)之前，即便 queued 更新更晚',
  );
  assert.equal(alpha.counts.active, 1);
  assert.equal(alpha.counts.waiting, 1);
  assert.equal(alpha.latestUpdatedAt, '2026-12-19T11:00:00.000Z');
  // Same inputs → same object reference (useSyncExternalStore needs it).
  assert.equal(store.view('all', ''), view);
  assert.notEqual(store.view('active', ''), view);
  assert.deepEqual(TASK_FILTERS, ['all', 'active', 'waiting', 'error', 'manual', 'completed']);
});

test('145: 加载更多以已加载行数为 offset 去重追加，并更新 total/counts', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(0, page(rows(1, 100, { dramaId: 1 }), 230, { queued: 230 }));
  await first;

  const more = store.loadMore();
  assert.deepEqual(pager.calls[1], { limit: 100, offset: 100 });
  assert.equal(store.view('all', '').loadingMore, true);
  // 第二页与第一页重叠一个 id（100），新增 101..199。
  pager.resolve(1, page(rows(100, 199, { dramaId: 1 }), 230, { queued: 229, completed: 1 }));
  await more;

  let view = store.view('all', '');
  assert.equal(view.loaded, 199);
  assert.equal(view.groups.length, 1);
  assert.equal(new Set(view.groups[0]!.tasks.map((entry) => entry.id)).size, 199);
  assert.equal(view.counts.waiting, 229);
  assert.equal(view.counts.completed, 1);
  assert.equal(view.loadingMore, false);
  assert.equal(view.canLoadMore, true);

  const third = store.loadMore();
  assert.deepEqual(pager.calls[2], { limit: 100, offset: 199 });
  pager.resolve(2, page([], 230, { queued: 229, completed: 1 }));
  await third;
  view = store.view('all', '');
  assert.equal(view.loaded, 199);
  assert.equal(view.loadingMore, false);
});

test('145: 竞态——手动刷新后旧的加载更多返回被丢弃', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(0, page(rows(1, 100, { dramaId: 1 }), 230, { queued: 230 }));
  await first;

  const oldMore = store.loadMore();
  assert.deepEqual(pager.calls[1], { limit: 100, offset: 100 });

  const refreshing = store.refresh();
  assert.deepEqual(pager.calls[2], { limit: 100, offset: 0 });
  pager.resolve(2, page(rows(1001, 1010, { dramaId: 1 }), 230, { queued: 230 }));
  await refreshing;
  assert.equal(store.view('all', '').loaded, 10);

  // 刷新之后旧 loadMore 才带着深页返回：不得拼到刚重置的一页上。
  pager.resolve(1, page(rows(101, 200, { dramaId: 1 }), 230, { queued: 230 }));
  await oldMore;
  const view = store.view('all', '');
  assert.equal(view.loaded, 10);
  assert.ok(view.groups[0]!.tasks.every((entry) => entry.id >= 1001 && entry.id <= 1010));
  assert.equal(view.loadingMore, false);

  const nextMore = store.loadMore();
  assert.deepEqual(pager.calls[3], { limit: 100, offset: 10 }, '下一次加载更多从新窗口继续');
  pager.resolve(3, page([], 230, { queued: 230 }));
  await nextMore;
});

test('145: 竞态——实时重读保留已加载窗口，并丢弃更早的加载更多', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(0, page(rows(1, 100, { dramaId: 1 }), 230, { queued: 230 }));
  await first;

  const second = store.loadMore();
  pager.resolve(1, page(rows(101, 200, { dramaId: 1 }), 230, { queued: 230 }));
  await second;
  assert.equal(store.view('all', '').loaded, 200);

  const oldMore = store.loadMore();
  assert.deepEqual(pager.calls[2], { limit: 100, offset: 200 });

  const liveReload = store.reload();
  assert.deepEqual(pager.calls[3], { limit: 200, offset: 0 }, '实时重读保留 200 行窗口');

  pager.resolve(3, page(rows(501, 700, { dramaId: 1 }), 230, { queued: 230 }));
  await liveReload;
  pager.resolve(2, page(rows(201, 300, { dramaId: 1 }), 230, { queued: 230 }));
  await oldMore;

  const view = store.view('all', '');
  assert.equal(view.loaded, 200);
  assert.ok(view.groups[0]!.tasks.every((entry) => entry.id >= 501 && entry.id <= 700));
  assert.equal(view.loadingMore, false);
});

test('145: 两次重读交错时只有最新一次生效，旧的成功与失败都被丢弃', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const older = store.reload();
  const newer = store.refresh();
  pager.resolve(1, page(rows(1, 5, { dramaId: 1 }), 5, { queued: 5 }));
  await newer;
  pager.resolve(0, page(rows(100, 105, { dramaId: 1 }), 6, { queued: 6 }));
  await older;

  let view = store.view('all', '');
  assert.equal(view.loaded, 5);
  assert.equal(view.total, 5);
  assert.ok(view.groups[0]!.tasks.every((entry) => entry.id <= 5));

  const stale = store.reload();
  const winner = store.reload();
  pager.reject(2, new Error('stale failure'));
  pager.resolve(3, page(rows(1, 2, { dramaId: 1 }), 2, { queued: 2 }));
  await Promise.all([stale, winner]);
  view = store.view('all', '');
  assert.equal(view.error, null);
  assert.equal(view.loaded, 2);
  assert.equal(view.total, 2);
});

test('145: 读失败进 error 且保留旧值；成功读清除 error；陈旧失败不落 error', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(0, page([task(1, { dramaId: 1 })], 250, { queued: 250 }));
  await first;

  const boom = new Error('network down');
  const failed = store.reload();
  pager.reject(1, boom);
  await failed;
  let view = store.view('all', '');
  assert.equal(view.error, boom);
  assert.equal(view.loaded, 1, '失败时保留上一次成功的窗口');
  assert.equal(view.groups.length, 1);

  const recovered = store.reload();
  pager.resolve(2, page([task(2, { dramaId: 1 })], 250, { queued: 250 }));
  await recovered;
  view = store.view('all', '');
  assert.equal(view.error, null);
  assert.equal(view.loaded, 1);

  const more = store.loadMore();
  pager.reject(3, new Error('page failed'));
  await more;
  view = store.view('all', '');
  assert.ok(view.error instanceof Error);
  assert.equal(view.loadingMore, false);

  const moreAgain = store.loadMore();
  pager.resolve(4, page([task(2, { dramaId: 1 }), task(3, { dramaId: 1 })], 250, { queued: 250 }));
  await moreAgain;
  view = store.view('all', '');
  assert.equal(view.error, null);
  assert.equal(view.loaded, 2, '重复 id 被去重');

  // 陈旧失败：刷新已成功之后，旧 loadMore 才抛错。
  const staleMore = store.loadMore();
  const refreshing = store.refresh();
  pager.resolve(6, page(rows(1, 100, { dramaId: 1 }), 300, { queued: 300 }));
  await refreshing;
  pager.reject(5, new Error('old page failed'));
  await staleMore;
  view = store.view('all', '');
  assert.equal(view.error, null);
  assert.equal(view.loaded, 100);
  assert.equal(view.loadingMore, false);
});

test('145: 视图投影——筛选、搜索、优先级排序、分组顺序、聚合进度与 tab 计数', async () => {
  assert.equal(TASK_PRIORITY_TOP, 10);
  assert.equal(TASK_PRIORITY_LOW, -10);

  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(
    0,
    page(
      [
        task(1, {
          dramaId: 1,
          dramaTitle: '剧A',
          state: 'downloading',
          updatedAt: '2026-12-19T10:00:00.000Z',
          progressBytes: 50,
          totalBytes: 100,
        }),
        task(2, {
          dramaId: 1,
          dramaTitle: '剧A',
          state: 'queued',
          updatedAt: '2026-12-19T11:00:00.000Z',
        }),
        task(3, {
          dramaId: 1,
          dramaTitle: '剧A',
          state: 'archiving',
          priority: 5,
          updatedAt: '2026-12-19T09:00:00.000Z',
          archiveProgressBytes: 25,
          archiveTotalBytes: 100,
          progressBytes: 999,
          totalBytes: 999,
        }),
        task(4, {
          dramaId: 1,
          dramaTitle: '剧A',
          state: 'failed',
          priority: -5,
          updatedAt: '2026-12-19T12:00:00.000Z',
        }),
        task(5, {
          dramaId: 2,
          dramaTitle: 'Beta Show',
          state: 'completed',
          updatedAt: '2026-12-19T13:00:00.000Z',
        }),
        task(6, {
          dramaId: 2,
          dramaTitle: 'Beta Show',
          state: 'downloading',
          priority: 10,
          updatedAt: '2026-12-19T08:00:00.000Z',
          progressBytes: 10,
          totalBytes: 200,
        }),
        task(7, { state: 'queued', updatedAt: '2026-12-19T09:30:00.000Z' }),
        task(8, { dramaId: 9, state: 'failed', updatedAt: '2026-12-19T07:00:00.000Z' }),
      ],
      8,
      { queued: 2, downloading: 2, archiving: 1, failed: 2, completed: 1 },
    ),
  );
  await first;

  const all = store.view('all', '');
  assert.deepEqual(all.counts, { all: 8, active: 3, waiting: 2, error: 2, manual: 0, completed: 1 });
  assert.equal(all.loaded, 8);
  assert.equal(all.total, 8);
  assert.equal(all.shownTotal, 8);
  assert.equal(all.canLoadMore, false);
  assert.equal(all.fullyLoaded, true);

  assert.deepEqual(
    all.groups.map((group) => group.key),
    ['drama:2', 'drama:1', 'unknown', 'drama:9'],
    '先按是否有进行中/待处理排序，再按最近更新时间倒序',
  );
  assert.equal(all.groups[2]!.title, '未关联剧集');
  assert.equal(all.groups[3]!.title, '剧集 #9');

  const drama1 = all.groups[1]!;
  assert.deepEqual(
    drama1.tasks.map((entry) => entry.id),
    [1, 3, 2, 4],
    '组内状态优先：downloading(1) → archiving(3) → queued(2) → failed(4)',
  );
  assert.deepEqual(drama1.counts, { active: 2, waiting: 1, failed: 1, completed: 0 });
  assert.equal(drama1.aggregateProgress, 75, '归档任务用 archiveProgressBytes/archiveTotalBytes');
  assert.equal(drama1.aggregateTotal, 200);
  assert.equal(drama1.latestUpdatedAt, '2026-12-19T12:00:00.000Z');

  const drama2 = all.groups[0]!;
  assert.deepEqual(
    drama2.tasks.map((entry) => entry.id),
    [6, 5],
    '进行中(downloading)排在已完成(completed)之前，即使 completed 更新时间更晚',
  );
  assert.deepEqual(drama2.counts, { active: 1, waiting: 0, failed: 0, completed: 1 });
  assert.equal(drama2.aggregateProgress, 10);
  assert.equal(drama2.aggregateTotal, 200);

  const unlinked = all.groups[2]!;
  assert.equal(unlinked.aggregateProgress, null);
  assert.equal(unlinked.aggregateTotal, null);
  assert.equal(unlinked.dramaId, null);

  const active = store.view('active', '');
  assert.equal(active.shownTotal, 3);
  assert.deepEqual(
    active.groups.map((group) => group.key),
    ['drama:1', 'drama:2'],
  );
  assert.deepEqual(
    active.groups[0]!.tasks.map((entry) => entry.id),
    [1, 3],
    '进行中 tab 内仍是状态优先：downloading 在 archiving 之前（archiving 优先级更高也不越过）',
  );

  const failed = store.view('error', '');
  assert.equal(failed.shownTotal, 2);
  assert.deepEqual(
    failed.groups.map((group) => group.key),
    ['drama:1', 'drama:9'],
  );

  // Search matches the same group title projection the page renders (case-insensitive).
  const searched = store.view('all', '  beta show ');
  assert.deepEqual(
    searched.groups.map((group) => group.key),
    ['drama:2'],
  );
  assert.deepEqual(
    searched.groups[0]!.tasks.map((entry) => entry.id),
    [6, 5],
  );
  assert.equal(store.view('active', 'beta').groups.length, 1);
  assert.deepEqual(
    store.view('all', '剧集 #9').groups.map((group) => group.key),
    ['drama:9'],
  );
  assert.deepEqual(
    store.view('all', '未关联').groups.map((group) => group.key),
    ['unknown'],
  );
  const none = store.view('all', '不存在的剧');
  assert.equal(none.groups.length, 0);
  assert.equal(none.empty, false, '筛选后为空与整个窗口为空不同');
});

test('145: 组内状态优先——completed 永远最后，同状态才看 priority DESC 与更新时间 DESC', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(
    0,
    page(
      [
        task(1, {
          dramaId: 1,
          state: 'downloading',
          priority: -10,
          updatedAt: '2026-12-19T03:00:00.000Z',
        }),
        task(2, {
          dramaId: 1,
          state: 'queued',
          priority: -10,
          updatedAt: '2026-12-19T02:00:00.000Z',
        }),
        task(3, {
          dramaId: 1,
          state: 'failed',
          priority: -10,
          updatedAt: '2026-12-19T01:00:00.000Z',
        }),
        task(4, {
          dramaId: 1,
          state: 'failed',
          priority: 5,
          updatedAt: '2026-12-19T04:00:00.000Z',
        }),
        task(5, {
          dramaId: 1,
          state: 'failed',
          priority: 5,
          updatedAt: '2026-12-19T05:00:00.000Z',
        }),
        task(6, {
          dramaId: 1,
          state: 'failed',
          priority: 0,
          updatedAt: '2026-12-19T06:00:00.000Z',
        }),
        // completed 优先级最高、更新时间最新、id 最大，也必须排最后。
        task(20, {
          dramaId: 1,
          state: 'completed',
          priority: 10,
          updatedAt: '2026-12-19T23:00:00.000Z',
        }),
      ],
      7,
      { downloading: 1, queued: 1, failed: 4, completed: 1 },
    ),
  );
  await first;

  const group = store.view('all', '').groups[0]!;
  assert.deepEqual(
    group.tasks.map((entry) => entry.id),
    [1, 2, 5, 4, 6, 3, 20],
    'downloading → queued → failed(priority DESC, updated DESC) → completed',
  );
  assert.equal(group.tasks.at(-1)?.state, 'completed');
  assert.deepEqual(
    group.tasks.filter((entry) => entry.state === 'failed').map((entry) => entry.id),
    [5, 4, 6, 3],
    '同状态内先 priority DESC（5 先于 0/-10），同优先级再更新时间 DESC（5 先于 4）',
  );
});

test('145: 无 dramaId 时按标题分组（大小写不敏感），聚合进度缺总量时为 null', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  const first = store.reload();
  pager.resolve(
    0,
    page(
      [
        task(1, { dramaTitle: 'Hello Show', state: 'downloading', progressBytes: 40, totalBytes: null }),
        task(2, { dramaTitle: 'hello show', state: 'downloading', progressBytes: 10, totalBytes: 200 }),
        task(3, {
          dramaTitle: 'hello show',
          state: 'archiving',
          archiveProgressBytes: 15,
          archiveTotalBytes: 200,
        }),
      ],
      3,
      { downloading: 2, archiving: 1 },
    ),
  );
  await first;

  const view = store.view('all', '');
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0]!.key, 'title:hello show');
  assert.equal(view.groups[0]!.title, 'Hello Show');
  assert.equal(view.groups[0]!.counts.active, 3);
  assert.equal(view.groups[0]!.aggregateProgress, 65);
  assert.equal(view.groups[0]!.aggregateTotal, 400);

  // Second page: all active totals missing → aggregate stays null even with progress.
  const more = store.loadMore();
  pager.resolve(
    1,
    page(
      [
        task(4, { dramaTitle: 'Other', state: 'downloading', progressBytes: 7, totalBytes: null }),
        task(5, {
          dramaTitle: 'Other',
          state: 'archiving',
          archiveProgressBytes: 3,
          archiveTotalBytes: null,
        }),
      ],
      5,
      { downloading: 3, archiving: 2 },
    ),
  );
  await more;
  const other = store.view('all', '').groups.find((group) => group.key === 'title:other');
  assert.ok(other);
  assert.equal(other.aggregateProgress, null);
  assert.equal(other.aggregateTotal, null);
});

test('145: 窗口上限决定「可继续加载」，默认上限 1000', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load, { pageSize: 2, maxTasks: 4 });
  const first = store.reload();
  assert.deepEqual(pager.calls[0], { limit: 2, offset: 0 });
  pager.resolve(0, page(rows(1, 2, { dramaId: 1 }), 10, { queued: 10 }));
  await first;

  let view = store.view('all', '');
  assert.equal(view.canLoadMore, true);
  assert.equal(view.fullyLoaded, false);
  assert.equal(view.shownTotal, 10);

  const more = store.loadMore();
  assert.deepEqual(pager.calls[1], { limit: 2, offset: 2 });
  pager.resolve(1, page(rows(3, 4, { dramaId: 1 }), 10, { queued: 10 }));
  await more;
  view = store.view('all', '');
  assert.equal(view.loaded, 4);
  assert.equal(view.canLoadMore, false);
  assert.equal(view.fullyLoaded, false);

  const liveReload = store.reload();
  assert.deepEqual(pager.calls[2], { limit: 4, offset: 0 });
  pager.resolve(2, page(rows(1, 4, { dramaId: 1 }), 10, { queued: 10 }));
  await liveReload;
  assert.equal(store.view('all', '').canLoadMore, false);

  const defaults = new ManualPager();
  const defaultStore = createTaskList(defaults.load);
  const initial = defaultStore.reload();
  assert.deepEqual(defaults.calls[0], { limit: 100, offset: 0 });
  defaults.resolve(0, page(rows(1, 1000, { dramaId: 1 }), 5000, { completed: 5000 }));
  await initial;
  const capped = defaultStore.view('all', '');
  assert.equal(capped.loaded, 1000);
  assert.equal(capped.canLoadMore, false, '默认窗口上限 1000');
  assert.equal(capped.fullyLoaded, false);
});

test('145: 订阅在窗口/加载状态变化时通知，取消订阅后不再通知', async () => {
  const pager = new ManualPager();
  const store = createTaskList(pager.load);
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  const first = store.reload();
  assert.equal(notifications, 0);
  pager.resolve(0, page([task(1, { dramaId: 1 })], 2, { queued: 2 }));
  await first;
  assert.equal(notifications, 1);

  const snapshot = store.view('all', '');
  assert.equal(store.view('all', ''), snapshot);

  const more = store.loadMore();
  assert.equal(notifications, 2);
  assert.equal(store.view('all', '').loadingMore, true);
  pager.resolve(1, page([task(2, { dramaId: 1 })], 2, { queued: 2 }));
  await more;
  assert.equal(notifications, 4);
  assert.equal(store.view('all', '').loadingMore, false);

  unsubscribe();
  const refreshed = store.refresh();
  pager.resolve(2, page([task(3, { dramaId: 1 })], 3, { queued: 3 }));
  await refreshed;
  assert.equal(notifications, 4);
});

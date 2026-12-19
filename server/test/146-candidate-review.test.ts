/**
 * D7 — 候选审核会话（`web/src/candidate-review.ts`）的 test surface。
 *
 * 该模块 DOM-free：这里直接 import 页面真正使用的会话实现，注入内存读写
 * adapter，不需要 React / 浏览器 / HTTP。钉住旧页面里散落的会话规则：
 *  - 当前页 + 三态计数全部成功才作为同一快照提交；
 *  - 窗口栈 / offset 按实际行数推进 / 越过 5000 切 keyset；
 *  - 切 tab 重置窗口栈与当前页；
 *  - 过期响应（切 tab、重复重读）不覆盖新快照；
 *  - 确认/排除/抓取成功重读当前窗口并失效详情，失败不重读不失效；
 *  - 确认表单默认值/校验/画质三态与候选单位文案不变；
 *  - 分页候选响应走 `decode.ts` 的 `candidatePage` 形状。
 *
 * Run: node --test server/test/146-candidate-review.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANDIDATE_PAGE_SIZE,
  CANDIDATE_TABS,
  CANDIDATE_TAB_LABELS,
  buildConfirmPayload,
  candidateUnitLabel,
  confirmFormFrom,
  createCandidateReviewSession,
  type CandidatePageQuery,
  type CandidateReviewAdapters,
  type CandidateReviewSession,
  type CandidateReviewSnapshot,
} from '../../web/src/candidate-review.ts';
import { readObject, type CandidatePageDTO } from '../../web/src/decode.ts';
import type { CandidateDTO, CandidatePreviewResponse, ConfirmCandidatePayload } from '../../web/src/types.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function row(id: number, overrides: Partial<CandidateDTO> = {}): CandidateDTO {
  return {
    id,
    dramaId: 1,
    subscriptionId: 1,
    sourceId: 1,
    messageKey: `m${id}`,
    messageLink: null,
    rawText: '',
    attachmentKey: `a${id}`,
    attachmentName: null,
    quality: '1080p',
    sizeBytes: 1024,
    verdict: 'matched',
    reason: '',
    reviewState: 'auto',
    season: 1,
    episode: id,
    seasonNumber: 1,
    episodeNumber: id,
    airDate: null,
    part: null,
    parsed: null,
    firstSeenAt: '2026-12-19T00:00:00Z',
    updatedAt: '2026-12-19T00:00:00Z',
    ...overrides,
  };
}

/** The same filter/window arithmetic the server applies to `?verdict&limit&offset&afterId`. */
function pageOf(rows: CandidateDTO[], query: CandidatePageQuery): CandidatePageDTO {
  const filtered = rows
    .filter((candidate) => candidate.verdict === query.verdict)
    .sort((left, right) => left.id - right.id);
  let start: number;
  if (query.afterId !== null) {
    const index = filtered.findIndex((candidate) => candidate.id > query.afterId!);
    start = index === -1 ? filtered.length : index;
  } else {
    start = query.offset ?? 0;
  }
  const candidates = filtered.slice(start, start + query.limit);
  return {
    candidates,
    total: filtered.length,
    limit: query.limit,
    offset: query.offset ?? 0,
    truncated: start + candidates.length < filtered.length,
  };
}

interface World {
  rows: CandidateDTO[];
  calls: CandidatePageQuery[];
  detailInvalidations: number;
  confirms: { id: number; payload: ConfirmCandidatePayload }[];
  rejects: { id: number; reason: string | undefined }[];
  previews: number;
  failRead: Error | null;
  failConfirm: Error | null;
  failReject: Error | null;
  failPreview: Error | null;
  adapters: CandidateReviewAdapters;
  session: CandidateReviewSession;
}

/** 内存世界：读/写 adapter 都记账，可随时替换行集或注入失败。 */
function makeWorld(rows: CandidateDTO[]): World {
  const world = {
    rows,
    calls: [],
    detailInvalidations: 0,
    confirms: [],
    rejects: [],
    previews: 0,
    failRead: null,
    failConfirm: null,
    failReject: null,
    failPreview: null,
  } as unknown as World;
  world.adapters = {
    readPage: async (query) => {
      world.calls.push(query);
      if (world.failRead) throw world.failRead;
      return pageOf(world.rows, query);
    },
    confirm: async (id, payload) => {
      world.confirms.push({ id, payload });
      if (world.failConfirm) throw world.failConfirm;
      return row(id);
    },
    reject: async (id, reason) => {
      world.rejects.push({ id, reason });
      if (world.failReject) throw world.failReject;
      return row(id);
    },
    preview: async (): Promise<CandidatePreviewResponse> => {
      world.previews += 1;
      if (world.failPreview) throw world.failPreview;
      return { candidates: [], scanned: { pages: 1, messages: 2, cursor: null }, buildFingerprint: null };
    },
    invalidateDetail: () => {
      world.detailInvalidations += 1;
    },
  };
  world.session = createCandidateReviewSession(world.adapters);
  return world;
}

const unusedWrites: Pick<CandidateReviewAdapters, 'confirm' | 'reject' | 'preview' | 'invalidateDetail'> = {
  confirm: async () => {
    throw new Error('unused confirm');
  },
  reject: async () => {
    throw new Error('unused reject');
  },
  preview: async () => {
    throw new Error('unused preview');
  },
  invalidateDetail: () => {
    throw new Error('unused invalidateDetail');
  },
};

interface PendingRead {
  query: CandidatePageQuery;
  resolve: (page: CandidatePageDTO) => void;
  reject: (reason: unknown) => void;
}

function deferredReader(): {
  pending: PendingRead[];
  readPage: CandidateReviewAdapters['readPage'];
} {
  const pending: PendingRead[] = [];
  return {
    pending,
    readPage: (query) =>
      new Promise<CandidatePageDTO>((resolve, reject) => {
        pending.push({ query, resolve, reject });
      }),
  };
}

/** 一次读取的四条请求：当前页 + matched/needs_review/excluded 计数。 */
function answerLoad(
  batch: PendingRead[],
  page: CandidatePageDTO,
  totals: readonly [number, number, number],
): void {
  batch[0]!.resolve(page);
  batch[1]!.resolve({ candidates: [], total: totals[0], limit: 1, offset: 0, truncated: false });
  batch[2]!.resolve({ candidates: [], total: totals[1], limit: 1, offset: 0, truncated: false });
  batch[3]!.resolve({ candidates: [], total: totals[2], limit: 1, offset: 0, truncated: false });
}

function waitFor(
  session: CandidateReviewSession,
  predicate: (snapshot: CandidateReviewSnapshot) => boolean,
): Promise<void> {
  if (predicate(session.getSnapshot())) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = session.subscribe(() => {
      if (!predicate(session.getSnapshot())) return;
      unsubscribe();
      resolve();
    });
  });
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/* ------------------------------------------------------------------ */
/* read snapshot                                                       */
/* ------------------------------------------------------------------ */

test('146: 首载同时读当前页与三态计数，全部成功才作为同一份快照提交', async () => {
  const reader = deferredReader();
  const session = createCandidateReviewSession({ readPage: reader.readPage, ...unusedWrites });
  const seen: CandidateReviewSnapshot[] = [];
  session.subscribe(() => seen.push(session.getSnapshot()));

  assert.equal(session.getSnapshot().loading, true);
  assert.equal(session.getSnapshot().tab, 'matched');
  const load = session.reload();

  // 四个请求一起发出：一张当前页（20 行）+ 三张 limit=1 的计数页。
  assert.equal(reader.pending.length, 4);
  assert.deepEqual(reader.pending[0]!.query, {
    verdict: 'matched',
    limit: CANDIDATE_PAGE_SIZE,
    offset: 0,
    afterId: null,
  });
  assert.deepEqual(
    reader.pending.slice(1).map((item) => item.query),
    CANDIDATE_TABS.map((verdict) => ({
      verdict,
      limit: 1,
      offset: 0,
      afterId: null,
    })),
  );

  // 当前页先到、计数未到：不得提交半份快照（页面看不到“有新行但计数是旧的”）。
  reader.pending[0]!.resolve({
    candidates: [row(1), row(2)],
    total: 2,
    limit: CANDIDATE_PAGE_SIZE,
    offset: 0,
    truncated: false,
  });
  await tick();
  const mid = session.getSnapshot();
  assert.equal(mid.loading, true);
  assert.equal(mid.page, null);
  assert.equal(mid.counts, null);
  assert.deepEqual(mid.rows, []);

  reader.pending[1]!.resolve({
    candidates: [row(1)],
    total: 2,
    limit: 1,
    offset: 0,
    truncated: true,
  });
  reader.pending[2]!.resolve({
    candidates: [row(3, { verdict: 'needs_review' })],
    total: 1,
    limit: 1,
    offset: 0,
    truncated: false,
  });
  reader.pending[3]!.resolve({
    candidates: [row(4, { verdict: 'excluded' })],
    total: 3,
    limit: 1,
    offset: 0,
    truncated: true,
  });
  await load;

  const done = session.getSnapshot();
  assert.equal(done.loading, false);
  assert.equal(done.error, null);
  assert.deepEqual(
    done.rows.map((candidate) => candidate.id),
    [1, 2],
  );
  assert.deepEqual(done.counts, { matched: 2, needs_review: 1, excluded: 3 });
  assert.equal(done.totalCount, 6);
  assert.deepEqual(
    done.tabOptions.map((option) => [option.value, option.label, option.count]),
    [
      ['matched', '匹配', 2],
      ['needs_review', '待审', 1],
      ['excluded', '被拦', 3],
    ],
  );
  assert.equal(done.pagerLabel, '2 条 / 共 2 条');
  assert.equal(done.canPrev, false);
  assert.equal(done.canNext, false);
  // 每次订阅快照要么还没有页，要么页与计数同时存在。
  assert.ok(seen.every((snapshot) => snapshot.page === null || snapshot.counts !== null));
});

test('146: 读取失败保留旧页/旧计数并给出错误文案，重试成功后清除', async () => {
  const world = makeWorld(Array.from({ length: 5 }, (_, index) => row(index + 1)));
  await world.session.reload();
  assert.deepEqual(
    world.session.getSnapshot().rows.map((candidate) => candidate.id),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(world.session.getSnapshot().counts, {
    matched: 5,
    needs_review: 0,
    excluded: 0,
  });

  world.failRead = new Error('列表读取失败');
  await world.session.reload();
  const failed = world.session.getSnapshot();
  assert.equal(failed.loading, false);
  assert.equal(failed.error, '列表读取失败');
  // 旧页与旧计数保留（与原页面一致：错误提示显示在旧列表上方）。
  assert.deepEqual(
    failed.rows.map((candidate) => candidate.id),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(failed.counts, { matched: 5, needs_review: 0, excluded: 0 });

  world.failRead = null;
  await world.session.reload();
  const healed = world.session.getSnapshot();
  assert.equal(healed.error, null);
  assert.equal(healed.loading, false);
});

/* ------------------------------------------------------------------ */
/* paging                                                              */
/* ------------------------------------------------------------------ */

test('146: offset 按本页实际行数推进，prev/next 复用窗口栈', async () => {
  const world = makeWorld(Array.from({ length: 45 }, (_, index) => row(index + 1)));
  await world.session.reload();
  const first = world.session.getSnapshot();
  assert.deepEqual(
    first.rows.map((candidate) => candidate.id),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  assert.equal(first.pagerLabel, '20 条 / 共 45 条');
  assert.equal(first.canPrev, false);
  assert.equal(first.canNext, true);

  await world.session.nextPage();
  const second = world.session.getSnapshot();
  assert.deepEqual(
    second.rows.map((candidate) => candidate.id),
    Array.from({ length: 20 }, (_, i) => i + 21),
  );
  assert.equal(second.pagerLabel, '第 21–40 条 / 共 45 条');
  assert.equal(second.canPrev, true);
  assert.equal(second.canNext, true);

  await world.session.nextPage();
  const third = world.session.getSnapshot();
  assert.deepEqual(
    third.rows.map((candidate) => candidate.id),
    [41, 42, 43, 44, 45],
  );
  assert.equal(third.pagerLabel, '第 41–45 条 / 共 45 条');
  assert.equal(third.canNext, false);

  await world.session.prevPage();
  assert.deepEqual(
    world.session.getSnapshot().rows.map((candidate) => candidate.id),
    Array.from({ length: 20 }, (_, i) => i + 21),
  );
  await world.session.nextPage();
  assert.deepEqual(
    world.session.getSnapshot().rows.map((candidate) => candidate.id),
    [41, 42, 43, 44, 45],
  );

  const pageCalls = world.calls.filter((query) => query.limit === CANDIDATE_PAGE_SIZE);
  assert.deepEqual(
    pageCalls.map((query) => query.offset),
    [0, 20, 40, 20, 40],
  );
  assert.ok(pageCalls.every((query) => query.afterId === null));
});

test('146: 短页推进用的是实际行数（5 行 → offset 25），不是请求的 limit', async () => {
  const pageQueries: CandidatePageQuery[] = [];
  let pageReads = 0;
  const session = createCandidateReviewSession({
    readPage: async (query) => {
      if (query.limit === 1) {
        return { candidates: [], total: 27, limit: 1, offset: 0, truncated: true };
      }
      pageQueries.push(query);
      pageReads += 1;
      if (pageReads === 1) {
        return {
          candidates: Array.from({ length: 20 }, (_, index) => row(index + 1)),
          total: 27,
          limit: 20,
          offset: 0,
          truncated: true,
        };
      }
      if (pageReads === 2) {
        return {
          candidates: Array.from({ length: 5 }, (_, index) => row(index + 21)),
          total: 27,
          limit: 20,
          offset: 20,
          truncated: true,
        };
      }
      return {
        candidates: [row(26), row(27)],
        total: 27,
        limit: 20,
        offset: 25,
        truncated: false,
      };
    },
    ...unusedWrites,
  });
  await session.reload();
  await session.nextPage();
  await session.nextPage();
  assert.deepEqual(
    pageQueries.map((query) => query.offset),
    [0, 20, 25],
  );
  assert.deepEqual(
    session.getSnapshot().rows.map((candidate) => candidate.id),
    [26, 27],
  );
  assert.equal(session.getSnapshot().canNext, false);
});

test('146: 越过 CANDIDATE_OFFSET_MAX 后切 afterId 游标并沿游标继续', async () => {
  const pageQueries: CandidatePageQuery[] = [];
  const session = createCandidateReviewSession({
    readPage: async (query) => {
      if (query.limit === 1) {
        return { candidates: [], total: 100_000, limit: 1, offset: 0, truncated: true };
      }
      pageQueries.push(query);
      const startId = query.afterId !== null ? query.afterId : (query.offset ?? 0);
      return {
        candidates: Array.from({ length: query.limit }, (_, index) => row(startId + index + 1)),
        total: 100_000,
        limit: query.limit,
        offset: query.offset ?? 0,
        truncated: true,
      };
    },
    ...unusedWrites,
  });
  await session.reload();
  // 250 步走到 offset 5000（仍合法），第 251 步越过上限切 keyset。
  for (let step = 0; step < 252; step += 1) {
    assert.equal(session.getSnapshot().canNext, true);
    await session.nextPage();
  }
  assert.equal(pageQueries.length, 253);
  assert.deepEqual(pageQueries[250], {
    verdict: 'matched',
    limit: 20,
    offset: 5000,
    afterId: null,
  });
  assert.deepEqual(pageQueries[251], {
    verdict: 'matched',
    limit: 20,
    offset: null,
    afterId: 5020,
  });
  assert.deepEqual(pageQueries[252], {
    verdict: 'matched',
    limit: 20,
    offset: null,
    afterId: 5040,
  });
  assert.equal(session.getSnapshot().rows[0]!.id, 5041);
  assert.equal(session.getSnapshot().canPrev, true);
});

/* ------------------------------------------------------------------ */
/* tab reset + stale responses                                         */
/* ------------------------------------------------------------------ */

test('146: 切 tab 重置窗口栈与当前页，同 tab / 原地 prev / 无页 next 不发多余读', async () => {
  const rows = [
    ...Array.from({ length: 45 }, (_, index) => row(index + 1)),
    row(100, { verdict: 'excluded', episode: 100 }),
    row(101, { verdict: 'excluded', episode: 101 }),
    row(102, { verdict: 'excluded', episode: 102 }),
  ];
  const world = makeWorld(rows);
  await world.session.reload();
  await world.session.nextPage();
  assert.equal(world.session.getSnapshot().canPrev, true);

  const before = world.calls.length;
  await world.session.setTab('excluded');
  const requests = world.calls.slice(before);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0], {
    verdict: 'excluded',
    limit: CANDIDATE_PAGE_SIZE,
    offset: 0,
    afterId: null,
  });
  const sw = world.session.getSnapshot();
  assert.equal(sw.tab, 'excluded');
  assert.equal(sw.canPrev, false);
  assert.equal(sw.canNext, false);
  assert.deepEqual(
    sw.rows.map((candidate) => candidate.id),
    [100, 101, 102],
  );
  assert.deepEqual(sw.counts, { matched: 45, needs_review: 0, excluded: 3 });
  assert.equal(sw.tabOptions.find((option) => option.value === 'excluded')!.count, 3);
  assert.equal(CANDIDATE_TAB_LABELS.excluded, '被拦');

  // 无变化动作：同 tab、index=0 的 prev、空页 next 都不额外读。
  const callCount = world.calls.length;
  await world.session.setTab('excluded');
  await world.session.prevPage();
  const empty = makeWorld([]);
  await empty.session.prevPage();
  await empty.session.nextPage();
  await empty.session.setTab('matched');
  assert.equal(world.calls.length, callCount);
  assert.equal(empty.calls.length, 0);
  await empty.session.reload();
  assert.equal(empty.calls.length, 4);
  assert.equal(empty.session.getSnapshot().canNext, false);
});

test('146: 过期响应保护——切 tab 后旧 tab 的页与计数到达不覆盖新快照', async () => {
  const reader = deferredReader();
  const session = createCandidateReviewSession({ readPage: reader.readPage, ...unusedWrites });

  const first = session.reload(); // matched
  assert.equal(reader.pending.length, 4);
  const second = session.setTab('excluded'); // 新 tab
  assert.equal(reader.pending.length, 8);

  // 切 tab 同步清空当前页与窗口，计数保持旧值直到新读取提交。
  const switching = session.getSnapshot();
  assert.equal(switching.tab, 'excluded');
  assert.equal(switching.page, null);
  assert.equal(switching.rows.length, 0);
  assert.equal(switching.loading, true);
  assert.equal(reader.pending[4]!.query.verdict, 'excluded');

  answerLoad(
    reader.pending.slice(4, 8),
    {
      candidates: [row(9, { verdict: 'excluded' })],
      total: 1,
      limit: CANDIDATE_PAGE_SIZE,
      offset: 0,
      truncated: false,
    },
    [2, 1, 1],
  );
  await second;
  const fresh = session.getSnapshot();
  assert.equal(fresh.tab, 'excluded');
  assert.deepEqual(
    fresh.rows.map((candidate) => candidate.id),
    [9],
  );
  assert.deepEqual(fresh.counts, { matched: 2, needs_review: 1, excluded: 1 });
  assert.equal(fresh.loading, false);

  // 旧的 matched 读取现在才回来（计数故意更大）：必须整份丢弃。
  answerLoad(
    reader.pending.slice(0, 4),
    {
      candidates: [row(1), row(2)],
      total: 2,
      limit: CANDIDATE_PAGE_SIZE,
      offset: 0,
      truncated: false,
    },
    [2, 1, 99],
  );
  await first;
  const final = session.getSnapshot();
  assert.equal(final.tab, 'excluded');
  assert.deepEqual(
    final.rows.map((candidate) => candidate.id),
    [9],
  );
  assert.deepEqual(final.counts, { matched: 2, needs_review: 1, excluded: 1 });
  assert.equal(final.loading, false);
});

test('146: 过期响应保护——同一 tab 的较慢重读不覆盖较新的重读', async () => {
  const reader = deferredReader();
  const session = createCandidateReviewSession({ readPage: reader.readPage, ...unusedWrites });

  const slow = session.reload(); // batch A
  const fast = session.reload(); // batch B
  assert.equal(reader.pending.length, 8);

  answerLoad(
    reader.pending.slice(4, 8),
    {
      candidates: [row(30), row(31)],
      total: 2,
      limit: CANDIDATE_PAGE_SIZE,
      offset: 0,
      truncated: false,
    },
    [2, 0, 0],
  );
  await fast;
  assert.deepEqual(
    session.getSnapshot().rows.map((candidate) => candidate.id),
    [30, 31],
  );

  answerLoad(
    reader.pending.slice(0, 4),
    {
      candidates: [row(1)],
      total: 1,
      limit: CANDIDATE_PAGE_SIZE,
      offset: 0,
      truncated: false,
    },
    [1, 0, 0],
  );
  await slow;
  assert.deepEqual(
    session.getSnapshot().rows.map((candidate) => candidate.id),
    [30, 31],
  );
  assert.deepEqual(session.getSnapshot().counts, { matched: 2, needs_review: 0, excluded: 0 });
});

/* ------------------------------------------------------------------ */
/* write → invalidate / re-read                                        */
/* ------------------------------------------------------------------ */

test('146: 确认/排除/抓取成功后重读当前窗口并失效详情，失败不重读不失效', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => row(index + 1));
  const world = makeWorld(rows);
  await world.session.reload();
  await world.session.nextPage(); // 当前窗口 offset 20
  assert.equal(world.session.getSnapshot().rows[0]!.id, 21);

  // 确认：写 adapter 收到原 payload；随后详情失效 + 同一窗口重读。
  const callsBeforeConfirm = world.calls.length;
  const confirmed = await world.session.confirm(7, { season: 1, episode: 7, quality: null });
  assert.equal(confirmed.id, 7);
  assert.deepEqual(world.confirms[0], {
    id: 7,
    payload: { season: 1, episode: 7, quality: null },
  });
  assert.equal(world.detailInvalidations, 1);
  await waitFor(world.session, (snapshot) => !snapshot.loading);
  const confirmReads = world.calls.slice(callsBeforeConfirm);
  assert.equal(confirmReads.length, 4);
  assert.deepEqual(confirmReads[0], {
    verdict: 'matched',
    limit: CANDIDATE_PAGE_SIZE,
    offset: 20,
    afterId: null,
  });
  assert.deepEqual(
    world.session.getSnapshot().rows.map((candidate) => candidate.id),
    Array.from({ length: 20 }, (_, i) => i + 21),
  );

  // 确认失败：抛给页面（表单展示错误），不重读、不失效。
  const callsBeforeFailure = world.calls.length;
  const invalidationsBeforeFailure = world.detailInvalidations;
  world.failConfirm = new Error('确认失败');
  await assert.rejects(() => world.session.confirm(7, {}), /确认失败/);
  assert.equal(world.calls.length, callsBeforeFailure);
  assert.equal(world.detailInvalidations, invalidationsBeforeFailure);
  world.failConfirm = null;

  // 排除：原因 trim，纯空白 → undefined；成功后同样失效 + 重读。
  await world.session.reject(8, '   ');
  assert.deepEqual(world.rejects.at(-1), { id: 8, reason: undefined });
  await waitFor(world.session, (snapshot) => !snapshot.loading);
  await world.session.reject(9, '  重复  ');
  assert.deepEqual(world.rejects.at(-1), { id: 9, reason: '重复' });
  await waitFor(world.session, (snapshot) => !snapshot.loading);
  assert.equal(world.detailInvalidations, invalidationsBeforeFailure + 2);

  world.failReject = new Error('排除失败');
  await assert.rejects(() => world.session.reject(9, 'x'), /排除失败/);
  assert.equal(world.detailInvalidations, invalidationsBeforeFailure + 2);
  assert.equal(world.calls.length, callsBeforeFailure + 8);
  world.failReject = null;

  // 抓取：成功返回结果并失效 + 重读当前窗口（不回到 offset 0）。
  const callsBeforePreview = world.calls.length;
  const preview = await world.session.preview();
  assert.equal(world.previews, 1);
  assert.deepEqual(preview.candidates, []);
  await waitFor(world.session, (snapshot) => !snapshot.loading);
  assert.equal(world.detailInvalidations, invalidationsBeforeFailure + 3);
  assert.equal(world.calls.length, callsBeforePreview + 4);
  assert.equal(world.calls[callsBeforePreview]!.offset, 20);

  world.failPreview = new Error('抓取失败');
  const callsBeforePreviewFailure = world.calls.length;
  await assert.rejects(() => world.session.preview(), /抓取失败/);
  assert.equal(world.calls.length, callsBeforePreviewFailure);
  assert.equal(world.detailInvalidations, invalidationsBeforeFailure + 3);
  world.failPreview = null;
});

/* ------------------------------------------------------------------ */
/* form / label / decode                                               */
/* ------------------------------------------------------------------ */

test('146: 确认表单默认值/校验/画质三态与候选单位文案保持原行为', () => {
  const dateCandidate = row(10, { airDate: '2026-10-29', part: 2, season: null, episode: null });
  assert.equal(candidateUnitLabel(dateCandidate, false), '2026-10-29 下');
  assert.equal(candidateUnitLabel(dateCandidate, true), '电影资源');
  assert.equal(candidateUnitLabel(row(11), false), 'S01E11');
  assert.equal(
    candidateUnitLabel(
      row(12, {
        season: null,
        episode: null,
        parsed: {
          season: 2,
          episode: null,
          episodeRange: { from: 5, to: 8 },
          quality: null,
          collection: false,
        },
      }),
      false,
    ),
    'S02E08',
  );
  assert.equal(
    candidateUnitLabel(row(13, { season: null, episode: null, parsed: null }), false),
    '未识别集号',
  );

  const ready = row(20, {
    season: null,
    episode: null,
    quality: null,
    parsed: { season: 3, episode: null, episodeRange: { from: 1, to: 4 }, quality: null, collection: false },
  });
  assert.deepEqual(confirmFormFrom(ready), { season: '3', episode: '4', quality: '' });

  // 日期综艺：只送 season=1（期次由服务端按候选自身 air_date/part 算）；留空画质 → null。
  assert.deepEqual(buildConfirmPayload(dateCandidate, { season: '9', episode: '9', quality: '' }, false), {
    payload: { season: 1, quality: null },
    error: null,
  });
  // 电影：单资源恒为 season=1 / episode=1。
  assert.deepEqual(buildConfirmPayload(row(21), { season: '', episode: '', quality: '2160p' }, true), {
    payload: { season: 1, episode: 1, quality: '2160p' },
    error: null,
  });
  // 普通剧集：季/集校验文案不变；数字两侧空白照常 trim。
  assert.deepEqual(buildConfirmPayload(row(22), { season: '0', episode: '1', quality: '1080p' }, false), {
    payload: null,
    error: '季号需为 1–99 的整数',
  });
  assert.deepEqual(buildConfirmPayload(row(22), { season: '1', episode: '10000', quality: '1080p' }, false), {
    payload: null,
    error: '集号需为 1–9999 的整数',
  });
  assert.deepEqual(buildConfirmPayload(row(22), { season: ' 2 ', episode: ' 7 ', quality: '720p' }, false), {
    payload: { season: 2, episode: 7, quality: '720p' },
    error: null,
  });
});

test('146: decode 形状表 candidatePage 补全窗口回显与默认值', () => {
  const rawRows = [row(1), row(2)];
  assert.deepEqual(
    readObject({ candidates: rawRows, total: 5, limit: 20, offset: 40, truncated: true }, 'candidatePage', {
      limit: 20,
      offset: 40,
    }),
    { candidates: rawRows, total: 5, limit: 20, offset: 40, truncated: true },
  );
  // 非数字字段回退到请求事实 / 行数；truncated 只有严格的 true 才为真。
  assert.deepEqual(readObject({}, 'candidatePage', { limit: 20, offset: 40 }), {
    candidates: [],
    total: 0,
    limit: 20,
    offset: 40,
    truncated: false,
  });
  assert.deepEqual(
    readObject({ candidates: rawRows, truncated: 'yes', limit: '20' }, 'candidatePage', {
      limit: 7,
      offset: 3,
    }),
    { candidates: rawRows, total: 2, limit: 7, offset: 3, truncated: false },
  );
  // 旧 `readList(data, 'candidates')` 的容错：裸数组可解码，null 行被丢弃。
  assert.deepEqual(readObject([rawRows[0], null], 'candidatePage', { limit: 5, offset: 0 }), {
    candidates: [rawRows[0]],
    total: 1,
    limit: 5,
    offset: 0,
    truncated: false,
  });
});

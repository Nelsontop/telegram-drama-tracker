/**
 * Candidate `?verdict=` filter (size-blocked candidates surfacing).
 *
 * Covers `listCandidates(dramaId, reviewState?, verdict?)` and
 * `GET /api/dramas/:id/candidates?verdict=...`:
 * - verdict alone narrows to one matcher outcome;
 * - verdict + reviewState combine with AND;
 * - absent verdict keeps the previous "all candidates" behaviour;
 * - unknown verdict is a 400 client error.
 *
 * Run: node --test server/test/57-candidate-verdict-filter.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestApp,
  seedSubscription,
  type TestApp,
} from '../src/testing/harness.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  CANDIDATE_OFFSET_MAX,
  listCandidates,
  type CandidateDTO,
} from '../src/services/catalog.ts';
// 前端翻页窗口是 `.ts`（`web/src/candidate-paging.ts`），与 `133-drama-grid` /
// `134-library-periods` 一样直接被 node --test 加载：测的就是页面真正用的那份实现。
import {
  CANDIDATE_OFFSET_MAX as WEB_CANDIDATE_OFFSET_MAX,
  FIRST_CANDIDATE_WINDOW,
  nextCandidateWindow,
} from '../../web/src/candidate-paging.ts';
// 详情页候选区块现在的状态 owner（标签页/窗口栈/同快照读取/写后重读）：
// 下面的集成用例用真实 TestClient 喂它的 adapter，驱动页面真正用的那份实现。
import {
  createCandidateReviewSession,
  type CandidateReviewAdapters,
  type CandidateReviewSession,
  type CandidateReviewSnapshot,
} from '../../web/src/candidate-review.ts';
import { readObject } from '../../web/src/decode.ts';
import { buildQuery } from '../../web/src/urls.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const CHANNEL_KEY = 'verdictchannel';
const DRAMA_TITLE = '体积门槛测试剧';

interface ErrorBody {
  error: { code: string; message: string };
}

interface CandidateSpec {
  messageKey: string;
  verdict: string;
  reviewState: string;
  episode: number;
  sizeBytes: number | null;
  reason: string;
}

/**
 * One candidate per matcher outcome, plus a second excluded row to prove AND and a
 * matched-then-human-rejected row (`verdict` is what the matcher decided;
 * `catalog.rejectCandidate` only moves `review_state`, so a rejected row keeps the
 * matcher's verdict — a `?verdict=` filter therefore still lists it).
 */
const CANDIDATE_SPECS: CandidateSpec[] = [
  {
    messageKey: 'vm001',
    verdict: 'matched',
    reviewState: 'auto',
    episode: 1,
    sizeBytes: 2_500_000_000,
    reason: '命中剧名与集号',
  },
  {
    messageKey: 'vm002',
    verdict: 'needs_review',
    reviewState: 'auto',
    episode: 2,
    sizeBytes: 2_600_000_000,
    reason: '命中剧名但未识别集号',
  },
  {
    messageKey: 'vm003',
    verdict: 'excluded',
    reviewState: 'auto',
    episode: 3,
    sizeBytes: 590_000_000,
    reason: '文件体积 563 MiB 小于最小下载限制 800 MiB，已跳过',
  },
  {
    messageKey: 'vm004',
    verdict: 'matched',
    reviewState: 'rejected',
    episode: 4,
    sizeBytes: 2_700_000_000,
    reason: '人工排除：与已有资源重复',
  },
  {
    messageKey: 'vm005',
    verdict: 'excluded',
    reviewState: 'confirmed',
    episode: 5,
    sizeBytes: 600_000_000,
    reason: '文件体积 572 MiB 小于最小下载限制 800 MiB，已跳过',
  },
];

function insertSource(channelKey: string): number {
  const now = nowIso();
  return Number(
    run(
      'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      channelKey,
      '测试追剧频道',
      'healthy',
      now,
      now,
    ).lastInsertRowid,
  );
}

function insertSubscription(dramaId: number, sourceId: number): number {
  return seedSubscription({ dramaId, sourceId, enabled: false, at: nowIso() });
}

function insertCandidate(
  spec: CandidateSpec,
  ids: { dramaId: number; sourceId: number; subscriptionId: number },
): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ids.subscriptionId,
        ids.sourceId,
        ids.dramaId,
        spec.messageKey,
        `https://t.me/${CHANNEL_KEY}/${spec.messageKey}`,
        `${DRAMA_TITLE} 第${spec.episode}集 2160p`,
        '2160p',
        spec.sizeBytes,
        `${spec.messageKey}-attachment`,
        `${spec.messageKey}.mp4`,
        spec.verdict,
        spec.reason,
        spec.reviewState,
        1,
        spec.episode,
        now,
        now,
      ).lastInsertRowid,
  );
}

interface VerdictHarness {
  t: TestApp;
  dramaId: number;
}

async function setupVerdictHarness(): Promise<VerdictHarness> {
  const t = await createTestApp({ initialized: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  try {
    const created = await t.client.post('/api/dramas', {
      title: DRAMA_TITLE,
      totalEpisodes: 12,
      status: 'watching',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: { id: number } }).drama.id;
    const sourceId = insertSource(CHANNEL_KEY);
    const subscriptionId = insertSubscription(dramaId, sourceId);
    for (const spec of CANDIDATE_SPECS) {
      insertCandidate(spec, { dramaId, sourceId, subscriptionId });
    }
    return { t, dramaId };
  } catch (error) {
    await t.close();
    throw error;
  }
}

async function fetchCandidates(
  harness: VerdictHarness,
  query = '',
): Promise<{ status: number; body: unknown }> {
  const response = await harness.t.client.get(
    `/api/dramas/${harness.dramaId}/candidates${query}`,
  );
  return { status: response.status, body: response.body };
}

function candidateKeys(candidates: CandidateDTO[]): string[] {
  return candidates.map((candidate) => candidate.messageKey).sort();
}

function keysOf(specs: CandidateSpec[]): string[] {
  return specs.map((spec) => spec.messageKey).sort();
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('?verdict=excluded returns only excluded candidates', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=excluded');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.equal(candidates.length, 2);
    assert.ok(candidates.every((candidate) => candidate.verdict === 'excluded'));
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'excluded')),
    );
    // Reason is carried through so the UI can show why the row was skipped.
    assert.ok(candidates.every((candidate) => candidate.reason.includes('最小下载限制')));
  } finally {
    await harness.t.close();
  }
});

test('?verdict=matched returns only matched candidates', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=matched');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'matched')),
    );
  } finally {
    await harness.t.close();
  }
});

test('?verdict & ?reviewState combine with AND', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=excluded&reviewState=auto');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(
        CANDIDATE_SPECS.filter(
          (spec) => spec.verdict === 'excluded' && spec.reviewState === 'auto',
        ),
      ),
    );

    // reviewState alone still works exactly as before.
    const reviewOnly = await fetchCandidates(harness, '?reviewState=confirmed');
    assert.equal(reviewOnly.status, 200, JSON.stringify(reviewOnly.body));
    assert.deepEqual(
      candidateKeys((reviewOnly.body as { candidates: CandidateDTO[] }).candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.reviewState === 'confirmed')),
    );
  } finally {
    await harness.t.close();
  }
});

test('absent verdict keeps the previous all-candidates behaviour', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(candidateKeys(candidates), keysOf(CANDIDATE_SPECS));
  } finally {
    await harness.t.close();
  }
});

test('unknown verdict is a 400 client error', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=bogus');
    assert.equal(response.status, 400, JSON.stringify(response.body));
    const body = response.body as ErrorBody;
    assert.equal(body.error.code, 'bad_request');
    assert.match(body.error.message, /判定结果/);
    assert.match(body.error.message, /excluded/);

    // `rejected` used to be accepted here although no writer stores it (the reject
    // action moves `review_state`; `task-queue` writes `excluded`). The filter now
    // accepts exactly `CANDIDATE_VERDICTS`, so the stale token is a client error
    // rather than a filter that can only ever return an empty list.
    const stale = await fetchCandidates(harness, '?verdict=rejected');
    assert.equal(stale.status, 400, JSON.stringify(stale.body));
    assert.equal((stale.body as ErrorBody).error.code, 'bad_request');
    assert.match((stale.body as ErrorBody).error.message, /判定结果/);
  } finally {
    await harness.t.close();
  }
});

test('listCandidates() applies verdict and reviewState, and stays full without them', async () => {
  const harness = await setupVerdictHarness();
  try {
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, null, 'excluded')),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'excluded')),
    );
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, 'confirmed', 'excluded')),
      keysOf(
        CANDIDATE_SPECS.filter(
          (spec) => spec.verdict === 'excluded' && spec.reviewState === 'confirmed',
        ),
      ),
    );
    assert.deepEqual(candidateKeys(listCandidates(harness.dramaId)), keysOf(CANDIDATE_SPECS));
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, 'auto')),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.reviewState === 'auto')),
    );
  } finally {
    await harness.t.close();
  }
});

/**
 * 详情页候选区块（会话 owner：`web/src/candidate-review.ts`）只发三种读：
 *
 *  1. `?verdict=X&limit=1`               —— 分段上的三态计数（只读 `total`）；
 *  2. `?verdict=X&limit=N&offset=k`      —— 当前页，offset 按「本页实际行数」推进；
 *  3. `?verdict=X&limit=N&afterId=<last>` —— 越过 `CANDIDATE_OFFSET_MAX` 后继续翻页。
 *
 * 前端的翻页窗口是纯函数 `nextCandidateWindow()`（会话只调用它一次并缓存结果）；
 * 本用例按同样的规则走一遍服务端，钉住它依赖的三条事实：计数=列表长度、offset
 * 走满不重不漏、keyset 与 offset 等价。紧跟的用例则直接驱动候选审核会话，验证
 * 真实路由 + decode 形状 + 写后重读。
 */
test('详情页候选读法：三态计数=列表长度，offset 不重不漏，afterId 接续', async () => {
  const harness = await setupVerdictHarness();
  try {
    const verdicts = ['matched', 'needs_review', 'excluded'] as const;
    for (const verdict of verdicts) {
      const expected = CANDIDATE_SPECS.filter((spec) => spec.verdict === verdict).length;

      // 1) 分段计数：`limit=1` 只买一次 COUNT，UI 读的是 `total`。
      const countPage = (await fetchCandidates(harness, `?verdict=${verdict}&limit=1`)).body as {
        candidates: CandidateDTO[];
        total: number;
        limit: number;
        truncated: boolean;
      };
      assert.equal(countPage.limit, 1);
      assert.equal(countPage.total, expected, `${verdict}：分段计数必须等于该判定的行数`);
      assert.equal(
        countPage.truncated,
        expected > countPage.candidates.length,
        `${verdict}：truncated 必须按本页是否还有后续回答`,
      );

      // 2) offset 推进：规则与 `nextCandidateWindow()` 一致（按实际行数推进）。
      const walked: number[] = [];
      let offset = 0;
      for (;;) {
        const page = (await fetchCandidates(harness, `?verdict=${verdict}&limit=2&offset=${offset}`))
          .body as { candidates: CandidateDTO[]; total: number; offset: number; truncated: boolean };
        assert.equal(page.offset, offset, `${verdict}：响应必须回显请求的 offset`);
        assert.equal(page.total, expected, `${verdict}：每页的 total 都是过滤后的真实总数`);
        walked.push(...page.candidates.map((candidate) => candidate.id));
        if (!page.truncated) break;
        offset += page.candidates.length;
        assert.ok(offset <= 5000, '本用例的数据量不该触发 offset 上限');
      }
      const whole = (await fetchCandidates(harness, `?verdict=${verdict}`)).body as {
        candidates: CandidateDTO[];
      };
      assert.deepEqual(
        walked,
        whole.candidates.map((candidate) => candidate.id),
        `${verdict}：逐页走完的结果必须与整表一致（不重不漏，顺序相同）`,
      );
    }

    // 3) keyset 接续：首页最后一行的 id 作为游标时，答案与「下一页 offset」相同。
    const firstPage = (await fetchCandidates(harness, '?limit=2')).body as {
      candidates: CandidateDTO[];
      truncated: boolean;
    };
    assert.equal(firstPage.truncated, true);
    const afterPage = (await fetchCandidates(harness, `?limit=2&offset=2`)).body as {
      candidates: CandidateDTO[];
    };
    const cursorPage = (
      await fetchCandidates(harness, `?limit=2&afterId=${firstPage.candidates[1]!.id}`)
    ).body as { candidates: CandidateDTO[] };
    assert.deepEqual(
      cursorPage.candidates.map((candidate) => candidate.id),
      afterPage.candidates.map((candidate) => candidate.id),
      'afterId 与 offset 窗口必须返回同一批行',
    );

    // 4) 越过上限是 400 且指路 afterId；两个窗口参数只能二选一（UI 永不两个都发）。
    const tooFar = await fetchCandidates(harness, '?offset=5001');
    assert.equal(tooFar.status, 400);
    assert.match((tooFar.body as ErrorBody).error.message, /afterId/);
    const bothWindows = await fetchCandidates(harness, '?offset=1&afterId=1');
    assert.equal(bothWindows.status, 400);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 候选审核会话 × 真实路由                                              */
/* ------------------------------------------------------------------ */

/** 会话 adapter 直接绑到 TestClient（与页面一样经 `api.ts` 语义 + decode 形状）。 */
function reviewSessionFor(harness: VerdictHarness): {
  session: CandidateReviewSession;
  reads: string[];
  state: { detailInvalidations: number };
} {
  const reads: string[] = [];
  const state = { detailInvalidations: 0 };
  const adapters: CandidateReviewAdapters = {
    readPage: async (query) => {
      const url = `/api/dramas/${harness.dramaId}/candidates${buildQuery({
        verdict: query.verdict,
        limit: query.limit,
        offset: query.offset,
        afterId: query.afterId,
      })}`;
      reads.push(url);
      const response = await harness.t.client.get(url);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return readObject(response.body, 'candidatePage', {
        limit: query.limit,
        offset: query.offset ?? 0,
      });
    },
    confirm: async (candidateId, payload) => {
      const response = await harness.t.client.post(
        `/api/candidates/${candidateId}/confirm`,
        payload,
      );
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return readObject(response.body, 'candidate');
    },
    reject: async (candidateId, reason) => {
      const response = await harness.t.client.post(
        `/api/candidates/${candidateId}/reject`,
        reason === undefined ? {} : { reason },
      );
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return readObject(response.body, 'candidate');
    },
    preview: async () => {
      throw new Error('本用例不驱动抓取');
    },
    invalidateDetail: () => {
      state.detailInvalidations += 1;
    },
  };
  return { session: createCandidateReviewSession(adapters), reads, state };
}

function waitForSnapshot(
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

test('候选审核会话：真实路由下首载同快照、切 tab 重置、确认/排除后重读当前 tab', async () => {
  const harness = await setupVerdictHarness();
  try {
    const { session, reads, state } = reviewSessionFor(harness);

    await session.reload();
    let snapshot = session.getSnapshot();
    assert.equal(snapshot.tab, 'matched');
    assert.deepEqual(
      snapshot.rows.map((candidate) => candidate.messageKey).sort(),
      ['vm001', 'vm004'],
    );
    assert.deepEqual(snapshot.counts, { matched: 2, needs_review: 1, excluded: 2 });
    assert.equal(snapshot.totalCount, 5);
    assert.equal(snapshot.loading, false);
    // 一次读取 = 当前页（limit=20）+ 三张 limit=1 计数页；decode 回显 offset/limit。
    assert.equal(reads.length, 4);
    assert.match(reads[0]!, /\/candidates\?verdict=matched&limit=20&offset=0$/);
    assert.deepEqual(reads.slice(1), [
      `/api/dramas/${harness.dramaId}/candidates?verdict=matched&limit=1&offset=0`,
      `/api/dramas/${harness.dramaId}/candidates?verdict=needs_review&limit=1&offset=0`,
      `/api/dramas/${harness.dramaId}/candidates?verdict=excluded&limit=1&offset=0`,
    ]);

    await session.setTab('excluded');
    snapshot = session.getSnapshot();
    assert.equal(snapshot.tab, 'excluded');
    assert.equal(snapshot.canPrev, false);
    assert.deepEqual(
      snapshot.rows.map((candidate) => candidate.messageKey).sort(),
      ['vm003', 'vm005'],
    );
    assert.deepEqual(snapshot.counts, { matched: 2, needs_review: 1, excluded: 2 });
    assert.equal(snapshot.totalCount, 5);

    // 确认（走真实 POST /api/candidates/:id/confirm）：同一 tab/窗口重读 + 详情失效。
    await session.setTab('matched');
    snapshot = session.getSnapshot();
    const matchedTarget = snapshot.rows.find((candidate) => candidate.messageKey === 'vm001');
    assert.ok(matchedTarget, 'vm001 必须在 matched 页');
    const readsBeforeConfirm = reads.length;
    await session.confirm(matchedTarget.id, { season: 1, episode: 1, quality: null });
    assert.equal(state.detailInvalidations, 1);
    assert.equal(reads.length, readsBeforeConfirm + 4);
    assert.match(reads[readsBeforeConfirm]!, /verdict=matched&limit=20&offset=0$/);
    await waitForSnapshot(
      session,
      (current) =>
        !current.loading &&
        current.rows.some(
          (candidate) => candidate.messageKey === 'vm001' && candidate.reviewState === 'confirmed',
        ),
    );

    // 排除（走真实 POST /api/candidates/:id/reject）：原因 trim，成功后同窗口重读。
    await session.setTab('needs_review');
    snapshot = session.getSnapshot();
    const reviewTarget = snapshot.rows.find((candidate) => candidate.messageKey === 'vm002');
    assert.ok(reviewTarget, 'vm002 必须在 needs_review 页');
    const readsBeforeReject = reads.length;
    await session.reject(reviewTarget.id, '  重复资源  ');
    assert.equal(state.detailInvalidations, 2);
    assert.equal(reads.length, readsBeforeReject + 4);
    assert.match(reads[readsBeforeReject]!, /verdict=needs_review&limit=20&offset=0$/);
    await waitForSnapshot(
      session,
      (current) =>
        !current.loading &&
        current.rows.some(
          (candidate) => candidate.messageKey === 'vm002' && candidate.reviewState === 'rejected',
        ),
    );
    const final = session.getSnapshot();
    assert.equal(final.tab, 'needs_review');
    assert.deepEqual(final.counts, { matched: 2, needs_review: 1, excluded: 2 });
  } finally {
    await harness.t.close();
  }
});
/* ------------------------------------------------------------------ */
/* 前端翻页窗口（纯函数）                                              */
/* ------------------------------------------------------------------ */

test('翻页窗口：按实际行数推进、末页停止、越上限切 afterId（常量与服务端一致）', () => {
  // 0) 页面镜像的 offset 上限必须就是服务端那个常量，否则「何时换游标」会漂。
  assert.equal(
    WEB_CANDIDATE_OFFSET_MAX,
    CANDIDATE_OFFSET_MAX,
    'web/src/candidate-paging.ts 的 CANDIDATE_OFFSET_MAX 必须等于 services/catalog.ts',
  );
  assert.deepEqual(FIRST_CANDIDATE_WINDOW, { mode: 'offset', offset: 0, afterId: null });

  // 1) 常规推进：offset 加的是本页实际行数，不是请求的 limit。
  assert.deepEqual(
    nextCandidateWindow(FIRST_CANDIDATE_WINDOW, { count: 20, truncated: true, lastId: 20 }),
    { next: { mode: 'offset', offset: 20, afterId: null }, blocked: null },
  );
  // 短页（服务端 truncated=false）就是末页，即使 total 看起来还有剩余。
  assert.deepEqual(
    nextCandidateWindow({ mode: 'offset', offset: 20, afterId: null }, { count: 20, truncated: false, lastId: 40 }),
    { next: null, blocked: null },
  );

  // 2) 恰好落在上限：offset=5000 服务端允许（>5000 才 400），所以仍然走 offset。
  assert.deepEqual(
    nextCandidateWindow(
      { mode: 'offset', offset: CANDIDATE_OFFSET_MAX - 20, afterId: null },
      { count: 20, truncated: true, lastId: 5000 },
    ),
    { next: { mode: 'offset', offset: CANDIDATE_OFFSET_MAX, afterId: null }, blocked: null },
  );

  // 3) 越过上限：换成 keyset，游标是当前页最后一行 id（服务端 400 文案指的就是这条路）。
  assert.deepEqual(
    nextCandidateWindow(
      { mode: 'offset', offset: CANDIDATE_OFFSET_MAX - 10, afterId: null },
      { count: 20, truncated: true, lastId: 5020 },
    ),
    { next: { mode: 'keyset', offset: 0, afterId: 5020 }, blocked: null },
  );

  // 4) keyset 模式继续走，直到服务端说没有后续。
  assert.deepEqual(
    nextCandidateWindow({ mode: 'keyset', offset: 0, afterId: 5020 }, { count: 20, truncated: true, lastId: 5040 }),
    { next: { mode: 'keyset', offset: 0, afterId: 5040 }, blocked: null },
  );
  assert.deepEqual(
    nextCandidateWindow({ mode: 'keyset', offset: 0, afterId: 5040 }, { count: 3, truncated: false, lastId: 5043 }),
    { next: null, blocked: null },
  );

  // 5) 空页永不推进（防死循环）。
  assert.deepEqual(
    nextCandidateWindow({ mode: 'offset', offset: 0, afterId: null }, { count: 0, truncated: true, lastId: null }),
    { next: null, blocked: null },
  );

  // 6) 越界且没有游标锚点：停下来并说清楚，不假装到底。
  const stuck = nextCandidateWindow(
    { mode: 'offset', offset: CANDIDATE_OFFSET_MAX - 10, afterId: null },
    { count: 20, truncated: true, lastId: null },
  );
  assert.equal(stuck.next, null);
  assert.match(stuck.blocked ?? '', /5000/);
});

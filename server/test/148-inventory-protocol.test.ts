/**
 * D10 — 媒体库体检读协议（`web/src/inventory-protocol.ts`）。
 *
 * 模块 DOM-free：问题页读取与扫描窗口都由注入的 adapter 提供，所以这里不需要
 * 服务端、HTTP 或浏览器。覆盖：
 *  - 问题页首载：missing / limit 20 / offset 0；到达前 loading；分页文案与总数；
 *  - 翻页：offset ±20，只在服务端 `truncated` 时放行下一页，加载中动作 no-op；
 *  - 切类型：回到第一页、清旧页；旧类型在途响应（成功/失败）被丢弃；
 *  - 失败：保留旧页并暴露 error；刷新/重试清 error；陈旧失败不污染；
 *  - 扫描循环：`offset += checked`、空窗/短窗/50 页上限终止、进度与总量聚合、
 *    `hash` 只在显式传入时带；
 *  - 扫描成功失效：问题页归零重读 + 库重读通知；失败不失效；
 *  - 订阅通知与快照引用稳定。
 *
 * Run: node --test --test-concurrency=1 server/test/148-inventory-protocol.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createInventoryProtocol,
  PROBLEM_TYPES,
  type InventoryProtocolAdapters,
  type ProblemListQuery,
  type ScanInventoryQuery,
} from '../../web/src/inventory-protocol.ts';
import type { InventoryScanResultDTO, MediaProblemDTO, MediaProblemPageDTO } from '../../web/src/types.ts';

function problem(id: number, patch: Partial<MediaProblemDTO> = {}): MediaProblemDTO {
  return {
    mediaFileId: id,
    dramaId: 1,
    dramaTitle: '测试剧',
    season: 1,
    episode: id,
    airDate: null,
    part: null,
    quality: '1080p',
    sizeBytes: 1024,
    relativePath: `测试剧/S01E${id}.mp4`,
    verifyState: 'missing',
    outcome: 'missing',
    archivedAt: '2026-12-19T00:00:00.000Z',
    ...patch,
  };
}

function problemPage(overrides: Partial<MediaProblemPageDTO> = {}): MediaProblemPageDTO {
  return {
    problems: [],
    total: 0,
    limit: 20,
    offset: 0,
    truncated: false,
    counts: { missing: 0, size_mismatch: 0, hash_mismatch: 0 },
    ...overrides,
  };
}

function scanResult(overrides: Partial<InventoryScanResultDTO> = {}): InventoryScanResultDTO {
  return {
    checked: 0,
    ok: 0,
    missing: 0,
    sizeMismatch: 0,
    hashMismatch: 0,
    restored: 0,
    scannedAt: '2026-12-19T00:00:00.000Z',
    limit: 200,
    offset: 0,
    hash: false,
    samples: [],
    ...overrides,
  };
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

/** 可控内存 adapter：每次读挂起，测试决定谁先返回、成功还是失败。 */
class ManualAdapters implements InventoryProtocolAdapters {
  problemCalls: ProblemListQuery[] = [];
  scanCalls: ScanInventoryQuery[] = [];
  libraryReloads = 0;
  private problemPending: Deferred<MediaProblemPageDTO>[] = [];
  private scanPending: Deferred<InventoryScanResultDTO>[] = [];

  listProblems = (query: ProblemListQuery): Promise<MediaProblemPageDTO> => {
    this.problemCalls.push(query);
    const entry = deferred<MediaProblemPageDTO>();
    this.problemPending.push(entry);
    return entry.promise;
  };

  scanInventory = (query: ScanInventoryQuery): Promise<InventoryScanResultDTO> => {
    this.scanCalls.push({ ...query });
    const entry = deferred<InventoryScanResultDTO>();
    this.scanPending.push(entry);
    return entry.promise;
  };

  reloadLibrary = (): void => {
    this.libraryReloads += 1;
  };

  resolveProblem(index: number, data: MediaProblemPageDTO): void {
    this.problemPending[index]!.resolve(data);
  }

  rejectProblem(index: number, reason: unknown): void {
    this.problemPending[index]!.reject(reason);
  }

  resolveScan(index: number, data: InventoryScanResultDTO): void {
    this.scanPending[index]!.resolve(data);
  }

  rejectScan(index: number, reason: unknown): void {
    this.scanPending[index]!.reject(reason);
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('148: 首载读 missing 第一页（limit 20 offset 0），到达前保持 loading', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  let notifications = 0;
  session.subscribe(() => {
    notifications += 1;
  });

  let snap = session.getSnapshot();
  assert.equal(snap.problem.type, 'missing');
  assert.equal(snap.problem.offset, 0);
  assert.equal(snap.problem.loading, true);
  assert.equal(snap.problem.page, null);
  assert.equal(snap.problem.error, null);
  assert.equal(snap.problem.pagerLabel, '');
  assert.equal(snap.problem.totalCount, 0);
  assert.equal(snap.scan.scanning, false);
  assert.equal(snap.scan.progress, null);
  assert.equal(snap.scan.summary, null);
  assert.equal(snap.scan.error, null);
  assert.deepEqual(PROBLEM_TYPES, ['missing', 'size_mismatch', 'hash_mismatch']);

  const pending = session.reloadProblems();
  assert.deepEqual(adapters.problemCalls, [{ type: 'missing', limit: 20, offset: 0 }]);
  assert.equal(notifications, 1);
  assert.equal(session.getSnapshot().problem.loading, true);

  adapters.resolveProblem(
    0,
    problemPage({
      problems: [problem(1), problem(2)],
      total: 45,
      offset: 0,
      truncated: true,
      counts: { missing: 30, size_mismatch: 10, hash_mismatch: 5 },
    }),
  );
  await pending;

  snap = session.getSnapshot();
  assert.equal(notifications, 2);
  assert.equal(snap.problem.loading, false);
  assert.equal(snap.problem.error, null);
  assert.equal(snap.problem.rows.length, 2);
  assert.equal(snap.problem.rows[0]!.mediaFileId, 1);
  assert.equal(snap.problem.totalCount, 45);
  assert.equal(snap.problem.pagerLabel, '2 条 / 共 45 条');
  assert.equal(snap.problem.page?.truncated, true);
  assert.equal(snap.problem.canNext, true);
  assert.equal(snap.problem.canPrev, false);
  // Same state → same snapshot object (useSyncExternalStore requires it).
  assert.equal(session.getSnapshot(), snap);
});

test('148: 翻页 offset ±20，只按服务端 truncated 放行下一页；加载中动作 no-op', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  let pending = session.reloadProblems();
  adapters.resolveProblem(
    0,
    problemPage({
      problems: [problem(1)],
      total: 45,
      offset: 0,
      truncated: true,
      counts: { missing: 45, size_mismatch: 0, hash_mismatch: 0 },
    }),
  );
  await pending;

  pending = session.nextPage();
  assert.deepEqual(adapters.problemCalls[1], { type: 'missing', limit: 20, offset: 20 });
  assert.equal(session.getSnapshot().problem.canNext, false, '在途读时按钮禁用');
  assert.equal(session.getSnapshot().problem.canPrev, false);
  await session.nextPage();
  assert.equal(adapters.problemCalls.length, 2, '加载中重复翻页 no-op');

  adapters.resolveProblem(
    1,
    problemPage({
      problems: [problem(21)],
      total: 45,
      offset: 20,
      truncated: true,
      counts: { missing: 45, size_mismatch: 0, hash_mismatch: 0 },
    }),
  );
  await pending;
  let snap = session.getSnapshot();
  assert.equal(snap.problem.offset, 20);
  assert.equal(snap.problem.canPrev, true);
  assert.equal(snap.problem.canNext, true);
  assert.equal(snap.problem.pagerLabel, '第 21–21 条 / 共 45 条');

  pending = session.prevPage();
  assert.deepEqual(adapters.problemCalls[2], { type: 'missing', limit: 20, offset: 0 });
  adapters.resolveProblem(
    2,
    problemPage({
      problems: [problem(1)],
      total: 45,
      offset: 0,
      truncated: false,
      counts: { missing: 45, size_mismatch: 0, hash_mismatch: 0 },
    }),
  );
  await pending;
  snap = session.getSnapshot();
  assert.equal(snap.problem.offset, 0);
  assert.equal(snap.problem.canNext, false, 'truncated=false 时下一页不可用');
  await session.prevPage();
  assert.equal(adapters.problemCalls.length, 3, '首页重复上一页 no-op');
  await session.nextPage();
  assert.equal(adapters.problemCalls.length, 3, '不可下一页时 no-op');
  assert.equal(snap.problem.pagerLabel, '1 条 / 共 45 条');

  pending = session.reloadProblems();
  adapters.resolveProblem(3, problemPage({ problems: [], total: 0, offset: 0, truncated: false }));
  await pending;
  snap = session.getSnapshot();
  assert.equal(snap.problem.pagerLabel, '共 0 条');
  assert.equal(snap.problem.totalCount, 0);
  assert.equal(snap.problem.rows.length, 0);
});

test('148: 切类型回到第一页并清旧页；旧类型在途成功/失败都被丢弃', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  const counts = { missing: 5, size_mismatch: 4, hash_mismatch: 1 };

  let pending = session.reloadProblems();
  adapters.resolveProblem(0, problemPage({ problems: [problem(1)], total: 5, truncated: true, counts }));
  await pending;

  pending = session.nextPage();
  adapters.resolveProblem(
    1,
    problemPage({ problems: [problem(21)], total: 5, offset: 20, truncated: true, counts }),
  );
  await pending;
  assert.equal(session.getSnapshot().problem.offset, 20);

  const stale = session.reloadProblems(); // 旧类型 missing @ offset 20
  const switching = session.setProblemType('size_mismatch');
  assert.deepEqual(adapters.problemCalls[3], { type: 'size_mismatch', limit: 20, offset: 0 });
  let snap = session.getSnapshot();
  assert.equal(snap.problem.type, 'size_mismatch');
  assert.equal(snap.problem.offset, 0, '切类型归零');
  assert.equal(snap.problem.page, null);
  assert.equal(snap.problem.loading, true);

  adapters.resolveProblem(
    3,
    problemPage({
      problems: [problem(3, { verifyState: 'conflict', outcome: 'size_mismatch' })],
      total: 9,
      offset: 0,
      truncated: false,
      counts: { missing: 5, size_mismatch: 4, hash_mismatch: 0 },
    }),
  );
  await switching;
  adapters.resolveProblem(2, problemPage({ problems: [problem(1)], total: 5, counts }));
  await stale;

  snap = session.getSnapshot();
  assert.equal(snap.problem.type, 'size_mismatch');
  assert.equal(snap.problem.rows.length, 1);
  assert.equal(snap.problem.rows[0]!.mediaFileId, 3);
  assert.equal(snap.problem.totalCount, 9);

  // Same type is a no-op.
  await session.setProblemType('size_mismatch');
  assert.equal(adapters.problemCalls.length, 4);

  // Old type's late failure must not surface after the switch resolved.
  const staleReload = session.reloadProblems(); // index 4, size_mismatch @ 0 → in flight
  const hashSwitch = session.setProblemType('hash_mismatch'); // index 5
  adapters.rejectProblem(4, new Error('stale boom'));
  adapters.resolveProblem(
    5,
    problemPage({
      problems: [problem(4, { outcome: 'hash_mismatch' })],
      total: 1,
      offset: 0,
      counts: { missing: 0, size_mismatch: 0, hash_mismatch: 1 },
    }),
  );
  await Promise.all([staleReload, hashSwitch]);
  snap = session.getSnapshot();
  assert.equal(snap.problem.type, 'hash_mismatch');
  assert.equal(snap.problem.error, null);
  assert.equal(snap.problem.rows[0]!.mediaFileId, 4);
  assert.equal(snap.problem.totalCount, 1);
});

test('148: 读失败保留旧页并暴露 error；重试清 error；陈旧失败不污染', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  const counts = { missing: 3, size_mismatch: 0, hash_mismatch: 0 };

  const first = session.reloadProblems();
  adapters.resolveProblem(0, problemPage({ problems: [problem(1)], total: 3, truncated: true, counts }));
  await first;

  const failed = session.reloadProblems();
  assert.equal(session.getSnapshot().problem.loading, true);
  assert.equal(session.getSnapshot().problem.error, null);
  adapters.rejectProblem(1, new Error('network down'));
  await failed;
  let snap = session.getSnapshot();
  assert.equal(snap.problem.error, 'network down');
  assert.equal(snap.problem.loading, false);
  assert.equal(snap.problem.rows.length, 1, '失败保留旧页');

  const retry = session.reloadProblems();
  assert.equal(session.getSnapshot().problem.error, null, '重试一开始清掉旧 error');
  adapters.resolveProblem(2, problemPage({ problems: [problem(2)], total: 3, counts }));
  await retry;
  snap = session.getSnapshot();
  assert.equal(snap.problem.error, null);
  assert.equal(snap.problem.rows[0]!.mediaFileId, 2);

  // First-load failure: no page yet, error + loading=false.
  const failing = new ManualAdapters();
  const broken = createInventoryProtocol(failing);
  const brokenFirst = broken.reloadProblems();
  failing.rejectProblem(0, new Error('first failure'));
  await brokenFirst;
  snap = broken.getSnapshot();
  assert.equal(snap.problem.page, null);
  assert.equal(snap.problem.error, 'first failure');
  assert.equal(snap.problem.loading, false);

  // Non-Error rejection is stringified like `toApiError(...).message` did.
  const brokenAgain = broken.reloadProblems();
  failing.rejectProblem(1, 'plain-string');
  await brokenAgain;
  assert.equal(broken.getSnapshot().problem.error, 'plain-string');
});

test('148: 扫描按 checked 推进 offset，短窗终止并聚合总量与进度', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);

  const applied = session.scan();
  assert.deepEqual(adapters.scanCalls[0], { limit: 200, offset: 0 });
  assert.equal('hash' in adapters.scanCalls[0]!, false, '默认不带 hash');
  let snap = session.getSnapshot();
  assert.equal(snap.scan.scanning, true);
  assert.equal(snap.scan.progress, 0);
  assert.equal(snap.scan.summary, null);
  assert.equal(snap.scan.error, null);

  adapters.resolveScan(
    0,
    scanResult({
      checked: 200,
      ok: 180,
      missing: 10,
      sizeMismatch: 5,
      hashMismatch: 2,
      restored: 3,
      limit: 200,
      offset: 0,
      scannedAt: '2026-12-19T01:00:00.000Z',
    }),
  );
  await tick();
  assert.deepEqual(adapters.scanCalls[1], { limit: 200, offset: 200 });
  snap = session.getSnapshot();
  assert.equal(snap.scan.scanning, true);
  assert.equal(snap.scan.progress, 200);
  assert.equal(snap.scan.summary, null);

  adapters.resolveScan(
    1,
    scanResult({
      checked: 50,
      ok: 40,
      missing: 4,
      sizeMismatch: 3,
      hashMismatch: 2,
      restored: 1,
      limit: 200,
      offset: 200,
      scannedAt: '2026-12-19T01:01:00.000Z',
    }),
  );
  await applied;

  assert.equal(adapters.scanCalls.length, 2, '短窗（checked < limit）后停止');
  assert.deepEqual(adapters.problemCalls, [{ type: 'missing', limit: 20, offset: 0 }]);
  assert.equal(adapters.libraryReloads, 1);
  snap = session.getSnapshot();
  assert.equal(snap.scan.scanning, false);
  assert.equal(snap.scan.progress, null);
  assert.equal(snap.scan.error, null);
  assert.deepEqual(snap.scan.summary, {
    checked: 250,
    ok: 220,
    missing: 14,
    sizeMismatch: 8,
    hashMismatch: 4,
    restored: 4,
    scannedAt: '2026-12-19T01:01:00.000Z',
  });
  assert.equal(snap.problem.loading, true, '扫描后问题页正在重读');
  assert.equal(snap.problem.offset, 0);

  adapters.resolveProblem(
    0,
    problemPage({ problems: [], total: 0, counts: { missing: 0, size_mismatch: 0, hash_mismatch: 0 } }),
  );
  await tick();
  assert.equal(session.getSnapshot().problem.loading, false);
});

test('148: 扫描——空窗立即终止；50 页上限终止；hash 仅在显式传入时带', async () => {
  // Empty window: one call, stop immediately.
  const empty = new ManualAdapters();
  const emptySession = createInventoryProtocol(empty);
  const emptyScan = emptySession.scan();
  empty.resolveScan(0, scanResult({ checked: 0, limit: 200, offset: 0 }));
  await emptyScan;
  assert.equal(empty.scanCalls.length, 1);
  assert.equal(emptySession.getSnapshot().scan.summary?.checked, 0);
  assert.equal(emptySession.getSnapshot().scan.scanning, false);
  assert.equal(empty.problemCalls.length, 1);
  assert.equal(empty.libraryReloads, 1);

  // Full windows forever: stops at SCAN_MAX_PAGES = 50.
  const maxed = new ManualAdapters();
  const maxSession = createInventoryProtocol(maxed);
  const maxScan = maxSession.scan({ hash: true });
  assert.deepEqual(maxed.scanCalls[0], { limit: 200, offset: 0, hash: true });
  for (let index = 0; index < 50; index += 1) {
    await tick();
    assert.equal(maxed.scanCalls.length, index + 1);
    maxed.resolveScan(
      index,
      scanResult({
        checked: 200,
        ok: 200,
        limit: 200,
        offset: index * 200,
        scannedAt: '2026-12-19T02:00:00.000Z',
      }),
    );
  }
  await maxScan;
  assert.equal(maxed.scanCalls.length, 50, 'SCAN_MAX_PAGES=50 上限');
  assert.deepEqual(maxed.scanCalls[49], { limit: 200, offset: 9800, hash: true });
  const snap = maxSession.getSnapshot();
  assert.equal(snap.scan.summary?.checked, 10000);
  assert.equal(snap.scan.summary?.ok, 10000);
  assert.equal(snap.scan.summary?.scannedAt, '2026-12-19T02:00:00.000Z');
  assert.equal(snap.scan.scanning, false);
  assert.equal(snap.scan.progress, null);
  assert.equal(maxed.problemCalls.length, 1);
  assert.equal(maxed.libraryReloads, 1);
});

test('148: 扫描失败不失效、进度清空；扫描中再次触发被忽略；可关闭提示', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);

  const scan = session.scan();
  assert.equal(session.getSnapshot().scan.scanning, true);
  await session.scan(); // guard: ignored while scanning
  assert.equal(adapters.scanCalls.length, 1);
  adapters.rejectScan(0, new Error('disk exploded'));
  await scan;
  let snap = session.getSnapshot();
  assert.equal(snap.scan.error, 'disk exploded');
  assert.equal(snap.scan.summary, null);
  assert.equal(snap.scan.scanning, false);
  assert.equal(snap.scan.progress, null);
  assert.equal(adapters.libraryReloads, 0);
  assert.equal(adapters.problemCalls.length, 0);

  session.dismissScanError();
  snap = session.getSnapshot();
  assert.equal(snap.scan.error, null);

  const ok = session.scan({ hash: false });
  assert.equal(adapters.scanCalls[1]!.hash, false, '显式 false 会带下去');
  adapters.resolveScan(1, scanResult({ checked: 0, limit: 200, hash: false }));
  await ok;
  assert.ok(session.getSnapshot().scan.summary);
  session.dismissScanSummary();
  assert.equal(session.getSnapshot().scan.summary, null);
  assert.equal(adapters.libraryReloads, 1);
  assert.equal(adapters.problemCalls.length, 1);

  // Failure on a later page: progress cleared, no summary, no invalidation.
  const mid = new ManualAdapters();
  const midSession = createInventoryProtocol(mid);
  const midScan = midSession.scan();
  mid.resolveScan(0, scanResult({ checked: 200, ok: 200, limit: 200, offset: 0 }));
  await tick();
  assert.equal(midSession.getSnapshot().scan.progress, 200);
  mid.rejectScan(1, new Error('page two failed'));
  await midScan;
  snap = midSession.getSnapshot();
  assert.equal(snap.scan.error, 'page two failed');
  assert.equal(snap.scan.summary, null);
  assert.equal(snap.scan.progress, null);
  assert.equal(snap.scan.scanning, false);
  assert.equal(mid.libraryReloads, 0);
  assert.equal(mid.problemCalls.length, 0);
});

test('148: 扫描成功后问题页归零重读并通知库重读（保留类型与汇总）', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  const counts = { missing: 60, size_mismatch: 0, hash_mismatch: 0 };

  let pending = session.reloadProblems();
  adapters.resolveProblem(0, problemPage({ problems: [problem(1)], total: 60, truncated: true, counts }));
  await pending;
  pending = session.nextPage();
  adapters.resolveProblem(
    1,
    problemPage({ problems: [problem(21)], total: 60, offset: 20, truncated: true, counts }),
  );
  await pending;
  assert.equal(session.getSnapshot().problem.offset, 20);

  const scan = session.scan();
  adapters.resolveScan(
    0,
    scanResult({ checked: 5, ok: 5, limit: 200, offset: 0, scannedAt: '2026-12-19T03:00:00.000Z' }),
  );
  await scan;

  assert.deepEqual(adapters.problemCalls[2], { type: 'missing', limit: 20, offset: 0 }, '扫描后从第一页重读');
  assert.equal(adapters.libraryReloads, 1);
  let snap = session.getSnapshot();
  assert.equal(snap.problem.offset, 0);
  assert.equal(snap.problem.loading, true);
  assert.equal(snap.problem.type, 'missing');
  assert.equal(snap.scan.summary?.checked, 5);

  adapters.resolveProblem(
    2,
    problemPage({
      problems: [problem(5)],
      total: 0,
      offset: 0,
      counts: { missing: 0, size_mismatch: 0, hash_mismatch: 0 },
    }),
  );
  await tick();
  snap = session.getSnapshot();
  assert.equal(snap.problem.loading, false);
  assert.equal(snap.problem.rows[0]!.mediaFileId, 5);
  assert.equal(snap.problem.offset, 0);
  assert.equal(snap.scan.summary?.checked, 5);
});

test('148: 订阅在状态变化时通知、快照引用稳定；取消订阅后不再通知', async () => {
  const adapters = new ManualAdapters();
  const session = createInventoryProtocol(adapters);
  let calls = 0;
  const unsubscribe = session.subscribe(() => {
    calls += 1;
  });
  const initial = session.getSnapshot();
  assert.equal(session.getSnapshot(), initial);

  const pending = session.reloadProblems();
  assert.equal(calls, 1);
  assert.notEqual(session.getSnapshot(), initial);
  adapters.resolveProblem(0, problemPage({ counts: { missing: 1, size_mismatch: 0, hash_mismatch: 0 } }));
  await pending;
  assert.equal(calls, 2);
  const settled = session.getSnapshot();
  assert.equal(session.getSnapshot(), settled);

  unsubscribe();
  const again = session.reloadProblems();
  adapters.resolveProblem(1, problemPage({ counts: { missing: 0, size_mismatch: 0, hash_mismatch: 0 } }));
  await again;
  assert.equal(calls, 2);
});

/**
 * 媒体库体检读协议 — 「问题页（类型 / offset / loading / error / reload）与扫描循环」
 * 的唯一 state owner。
 *
 * DOM-free、React-free on purpose：`server/test/148` 直接 import 本模块，
 * 注入内存 adapter 驱动多页读取与扫描；`Inventory.tsx` 用
 * `useSyncExternalStore` 渲染 `getSnapshot()` 并转发动作。
 *
 * 会话拥有：
 *  - 问题页：当前类型（missing / size_mismatch / hash_mismatch）、offset、页数据、
 *    loading / error；切类型重置到第一页并清空旧页；翻页只看服务端 `truncated`；
 *    每次读取带 generation，旧类型/旧 offset 的在途响应（成功或失败）丢弃；
 *  - 扫描循环：服务端一次只读一个窗口，`offset += checked` 推进，遇到空窗、
 *    短窗（`checked < limit`）或 `SCAN_MAX_PAGES` 上限即停；每页累积
 *    checked/ok/missing/sizeMismatch/hashMismatch/restored 并更新进度；
 *  - 扫描成功后的失效：问题页归零重读 + 通知库重读；
 *  - 渲染所需的投影：行、三类问题总数、分页文案、可否上一页/下一页。
 *
 * 分页与扫描窗口常量（20 / 200 / 50）原样从旧页面搬入，行为不变。
 */
import { WIRE_MEDIA_PROBLEM_TYPES } from '../../shared/wire.ts';
import type {
  InventoryScanResultDTO,
  MediaProblemDTO,
  MediaProblemPageDTO,
  MediaProblemType,
} from './types.ts';

export type ProblemType = MediaProblemType;

/** The three problem tabs, in display order (single source: `shared/wire.ts`). */
export const PROBLEM_TYPES = WIRE_MEDIA_PROBLEM_TYPES;

/** 一页问题行；与服务端默认一致的分页口径。 */
const PROBLEM_PAGE_SIZE = 20;
/** 扫描窗口：服务端默认 200，循环到扫完为止。 */
const SCAN_PAGE_SIZE = 200;
/** 扫描循环的保护上限（50 × 200 = 1 万行），防止异常情况下无限翻页。 */
const SCAN_MAX_PAGES = 50;

/** `GET /api/library/problems` 的一次读取（`api.listMediaProblems`）。 */
export interface ProblemListQuery {
  type: ProblemType;
  limit: number;
  offset: number;
}

/** `POST /api/library/verify` 的一个窗口（`api.scanMediaInventory`）。 */
export interface ScanInventoryQuery {
  limit: number;
  offset: number;
  /** 只有显式要求时才带；页面默认不带（服务端默认 stat-only）。 */
  hash?: boolean;
}

/** 会话的 seam：两条 HTTP 读 + 扫描成功后的库读失效。 */
export interface InventoryProtocolAdapters {
  listProblems(query: ProblemListQuery): Promise<MediaProblemPageDTO>;
  scanInventory(query: ScanInventoryQuery): Promise<InventoryScanResultDTO>;
  /** 扫描成功后的库读失效（页面的 `useAsyncData.reload`）。 */
  reloadLibrary?: () => void;
}

/** 问题页渲染所需的全部事实。 */
export interface ProblemView {
  type: ProblemType;
  offset: number;
  page: MediaProblemPageDTO | null;
  rows: MediaProblemDTO[];
  /** 三类问题计数之和；还没有页时为 0。 */
  totalCount: number;
  /** 分页文案（空串直到第一页到达）。 */
  pagerLabel: string;
  loading: boolean;
  error: string | null;
  canPrev: boolean;
  canNext: boolean;
}

/** 一次扫描的汇总（与旧页面的 ScanSummary 同形）。 */
export interface ScanSummary {
  checked: number;
  ok: number;
  missing: number;
  sizeMismatch: number;
  hashMismatch: number;
  restored: number;
  scannedAt: string;
}

export interface ScanView {
  scanning: boolean;
  /** 扫描期间已检查的行数；不在扫描时为 null。 */
  progress: number | null;
  summary: ScanSummary | null;
  error: string | null;
}

/** 页面渲染所需的全部状态；每次变化换一个新对象（`useSyncExternalStore` 快照）。 */
export interface InventoryProtocolSnapshot {
  problem: ProblemView;
  scan: ScanView;
}

export interface InventoryProtocolSession {
  getSnapshot(): InventoryProtocolSnapshot;
  subscribe(listener: () => void): () => void;
  /** 重读当前类型/offset 的一页（挂载、刷新问题、重试、扫描后失效共用）。 */
  reloadProblems(): Promise<void>;
  /** 切问题类型：回到第一页并清掉旧页（旧类型在途响应丢弃）。 */
  setProblemType(type: ProblemType): Promise<void>;
  prevPage(): Promise<void>;
  nextPage(): Promise<void>;
  /** 扫描媒体库：循环窗口到扫完；成功只触发失效，失败进 `scan.error`。 */
  scan(options?: { hash?: boolean }): Promise<void>;
  dismissScanError(): void;
  dismissScanSummary(): void;
}

interface ProblemState {
  type: ProblemType;
  offset: number;
  page: MediaProblemPageDTO | null;
  loading: boolean;
  error: string | null;
}

interface ScanState {
  scanning: boolean;
  progress: number | null;
  summary: ScanSummary | null;
  error: string | null;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function pagerLabelOf(page: MediaProblemPageDTO | null): string {
  if (!page) return '';
  if (page.problems.length === 0) return `共 ${page.total} 条`;
  if (page.offset > 0) {
    return `第 ${page.offset + 1}–${page.offset + page.problems.length} 条 / 共 ${page.total} 条`;
  }
  return `${page.problems.length} 条 / 共 ${page.total} 条`;
}

export function createInventoryProtocol(adapters: InventoryProtocolAdapters): InventoryProtocolSession {
  // The old page started with `problemLoading = true`; mount effect called
  // `reloadProblems()` immediately, so the first paint was already a skeleton.
  let problem: ProblemState = {
    type: 'missing',
    offset: 0,
    page: null,
    loading: true,
    error: null,
  };
  let scanState: ScanState = { scanning: false, progress: null, summary: null, error: null };
  let problemGeneration = 0;

  const listeners = new Set<() => void>();
  let version = 0;
  let cached: InventoryProtocolSnapshot | null = null;
  let cachedVersion = -1;

  function commit(): void {
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): InventoryProtocolSnapshot {
    if (cached !== null && cachedVersion === version) return cached;
    const page = problem.page;
    cached = {
      problem: {
        type: problem.type,
        offset: problem.offset,
        page,
        rows: page?.problems ?? [],
        totalCount: page ? page.counts.missing + page.counts.size_mismatch + page.counts.hash_mismatch : 0,
        pagerLabel: pagerLabelOf(page),
        loading: problem.loading,
        error: problem.error,
        canPrev: problem.offset > 0 && !problem.loading,
        canNext: page?.truncated === true && !problem.loading,
      },
      scan: {
        scanning: scanState.scanning,
        progress: scanState.progress,
        summary: scanState.summary,
        error: scanState.error,
      },
    };
    cachedVersion = version;
    return cached;
  }

  /**
   * 读当前一页。代次在发起时推进，所以旧类型/旧 offset 的在途响应（成功或失败）
   * 都不会覆盖新状态。失败保留旧页、只记 error —— 与旧页面的 effect 相同。
   */
  async function readProblems(): Promise<void> {
    const generation = (problemGeneration += 1);
    const type = problem.type;
    const offset = problem.offset;
    problem.loading = true;
    problem.error = null;
    commit();
    try {
      const page = await adapters.listProblems({ type, limit: PROBLEM_PAGE_SIZE, offset });
      if (generation !== problemGeneration) return;
      problem.page = page;
      problem.loading = false;
      commit();
    } catch (reason) {
      if (generation !== problemGeneration) return;
      problem.error = messageOf(reason);
      problem.loading = false;
      commit();
    }
  }

  async function reloadProblems(): Promise<void> {
    await readProblems();
  }

  async function setProblemType(type: ProblemType): Promise<void> {
    if (type === problem.type) return;
    problem.type = type;
    problem.offset = 0;
    problem.page = null;
    problem.error = null;
    await readProblems();
  }

  async function prevPage(): Promise<void> {
    if (problem.offset === 0 || problem.loading) return;
    problem.offset = Math.max(0, problem.offset - PROBLEM_PAGE_SIZE);
    await readProblems();
  }

  async function nextPage(): Promise<void> {
    if (problem.page?.truncated !== true || problem.loading) return;
    problem.offset += PROBLEM_PAGE_SIZE;
    await readProblems();
  }

  async function scan(options: { hash?: boolean } = {}): Promise<void> {
    if (scanState.scanning) return;
    scanState = { scanning: true, progress: 0, summary: null, error: null };
    commit();
    const totals = { checked: 0, ok: 0, missing: 0, sizeMismatch: 0, hashMismatch: 0, restored: 0 };
    let offset = 0;
    let scannedAt = new Date().toISOString();
    try {
      for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
        const query: ScanInventoryQuery = { limit: SCAN_PAGE_SIZE, offset };
        if (options.hash !== undefined) query.hash = options.hash;
        const result = await adapters.scanInventory(query);
        totals.checked += result.checked;
        totals.ok += result.ok;
        totals.missing += result.missing;
        totals.sizeMismatch += result.sizeMismatch;
        totals.hashMismatch += result.hashMismatch;
        totals.restored += result.restored;
        scannedAt = result.scannedAt;
        scanState.progress = totals.checked;
        commit();
        offset += result.checked;
        if (result.checked === 0 || result.checked < result.limit) break;
      }
      scanState.summary = { ...totals, scannedAt };
      commit();
      // 扫描会改 verify_state：问题列表与库读都要失效，页码回到第一页
      // （问题可能被修好，停在原来的深页会看到空列表）。
      problem.offset = 0;
      void readProblems();
      try {
        adapters.reloadLibrary?.();
      } catch {
        /* 失效通知是副作用，不应把已经成功的扫描改判为失败。 */
      }
    } catch (reason) {
      scanState.error = messageOf(reason);
      commit();
    } finally {
      scanState.scanning = false;
      scanState.progress = null;
      commit();
    }
  }

  function dismissScanError(): void {
    if (scanState.error === null) return;
    scanState = { ...scanState, error: null };
    commit();
  }

  function dismissScanSummary(): void {
    if (scanState.summary === null) return;
    scanState = { ...scanState, summary: null };
    commit();
  }

  return {
    getSnapshot,
    subscribe,
    reloadProblems,
    setProblemType,
    prevPage,
    nextPage,
    scan,
    dismissScanError,
    dismissScanSummary,
  };
}

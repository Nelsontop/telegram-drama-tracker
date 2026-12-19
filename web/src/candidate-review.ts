/**
 * 候选审核会话 — 详情页候选区块唯一的 state owner。
 *
 * DOM-free、React-free on purpose：`server/test/57` 与候选审核单测直接 import
 * （与 `drama-grid.ts` / `library-periods.ts` 的既有做法一致）。
 *
 * 会话拥有：
 *  - 当前 tab、每页窗口栈与 keyset 游标替换；「下一页取哪儿」只调用
 *    `candidate-paging.ts` 的 `nextCandidateWindow` 一次，并把结果缓存在会话里
 *    （页面不再在渲染期算第二遍）；
 *  - 当前页与三态计数的一次快照读取：四个请求都成功才提交同一份
 *    snapshot，tab 计数不会领先行列表；
 *  - 过期响应保护：每次读取带 generation，旧响应（含切 tab 前发出的）直接丢弃；
 *  - 确认 / 排除 / 抓取成功后的失效与重读（当前窗口重读 + 详情失效）；
 *  - 渲染所需的投影：行、计数、tab 选项、翻页文案与可否前后翻页。
 *
 * 依赖全部从 adapter 注入：页面传 `api.ts` 的端点函数，单测传内存 fake。
 */
import { CANDIDATE_VERDICTS, type CandidateVerdict } from '../../shared/taxonomy.ts';
import { FIRST_CANDIDATE_WINDOW, nextCandidateWindow, type CandidateWindow } from './candidate-paging.ts';
import { formatDateCellLabel } from './drama-grid.ts';
import { episodeLabel } from './format.ts';
import type { CandidatePageDTO } from './decode.ts';
import type { CandidateDTO, CandidatePreviewResponse, ConfirmCandidatePayload } from './types.ts';

/** Rows per candidate page (the server clamps `limit`, so this is a request, not a rule). */
export const CANDIDATE_PAGE_SIZE = 20;

/** The three verdict tabs, in display order (single source: `shared/taxonomy.ts`). */
export const CANDIDATE_TABS = CANDIDATE_VERDICTS;
export type CandidateTab = CandidateVerdict;

export const CANDIDATE_TAB_LABELS: Record<CandidateTab, string> = {
  matched: '匹配',
  needs_review: '待审',
  excluded: '被拦',
};

/** 一页候选的请求窗口；`offset` 与 `afterId` 二选一，另一个为 null。 */
export interface CandidatePageQuery {
  verdict: CandidateTab;
  limit: number;
  offset: number | null;
  afterId: number | null;
}

/** 会话的 seam：分页读、确认/排除/抓取写、以及详情另一条读的失效。 */
export interface CandidateReviewAdapters {
  readPage(query: CandidatePageQuery): Promise<CandidatePageDTO>;
  confirm(candidateId: number, payload: ConfirmCandidatePayload): Promise<CandidateDTO>;
  reject(candidateId: number, reason?: string): Promise<CandidateDTO>;
  preview(): Promise<CandidatePreviewResponse>;
  /** 详情读（`useAsyncData.reload`）的失效；与候选重读一起在写成功后发生。 */
  invalidateDetail(): void;
}

export interface CandidateTabOption {
  value: CandidateTab;
  label: string;
  count: number | undefined;
}

/** 页面渲染所需的全部事实；每次变化换一个新对象（`useSyncExternalStore` 快照）。 */
export interface CandidateReviewSnapshot {
  tab: CandidateTab;
  page: CandidatePageDTO | null;
  counts: Record<CandidateTab, number> | null;
  rows: CandidateDTO[];
  totalCount: number;
  tabOptions: CandidateTabOption[];
  pagerLabel: string;
  loading: boolean;
  error: string | null;
  notice: string | null;
  canPrev: boolean;
  canNext: boolean;
}

export interface CandidateReviewSession {
  getSnapshot(): CandidateReviewSnapshot;
  subscribe(listener: () => void): () => void;
  /** 重读当前窗口 + 三态计数（挂载、刷新、重试、dramaId 变化共用）。 */
  reload(): Promise<void>;
  /** 切 tab：重置窗口栈与当前页（计数随下一次读取提交）。 */
  setTab(tab: CandidateTab): Promise<void>;
  prevPage(): Promise<void>;
  nextPage(): Promise<void>;
  dismissNotice(): void;
  /** 写成功后失效详情并重读当前候选窗口；失败原样抛出，不触发重读。 */
  confirm(candidateId: number, payload: ConfirmCandidatePayload): Promise<CandidateDTO>;
  reject(candidateId: number, reason?: string): Promise<CandidateDTO>;
  preview(): Promise<CandidatePreviewResponse>;
}

type CandidateStep = { next: CandidateWindow | null; blocked: string | null };

interface CandidateReviewState {
  tab: CandidateTab;
  windows: CandidateWindow[];
  index: number;
  page: CandidatePageDTO | null;
  counts: Record<CandidateTab, number> | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  step: CandidateStep;
}

const NO_STEP: CandidateStep = { next: null, blocked: null };

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** 当前页 → 下一窗口，规则只有 `candidate-paging.ts` 那一份。 */
function stepFrom(window: CandidateWindow, page: CandidatePageDTO): CandidateStep {
  return nextCandidateWindow(window, {
    count: page.candidates.length,
    truncated: page.truncated,
    lastId: page.candidates[page.candidates.length - 1]?.id ?? null,
  });
}

function pagerLabelFor(page: CandidatePageDTO | null): string {
  if (!page) return '';
  const count = page.candidates.length;
  if (count === 0) return `共 ${page.total} 条`;
  if (page.offset > 0) {
    return `第 ${page.offset + 1}–${page.offset + count} 条 / 共 ${page.total} 条`;
  }
  return `${count} 条 / 共 ${page.total} 条`;
}

function buildSnapshot(state: CandidateReviewState): CandidateReviewSnapshot {
  const rows = state.page?.candidates ?? [];
  const counts = state.counts;
  return {
    tab: state.tab,
    page: state.page,
    counts,
    rows,
    totalCount: counts ? counts.matched + counts.needs_review + counts.excluded : 0,
    tabOptions: CANDIDATE_TABS.map((tab) => ({
      value: tab,
      label: CANDIDATE_TAB_LABELS[tab],
      count: counts?.[tab],
    })),
    pagerLabel: pagerLabelFor(state.page),
    loading: state.loading,
    error: state.error,
    notice: state.notice,
    canPrev: state.index > 0,
    canNext: state.step.next !== null,
  };
}

/**
 * 创建候选审核会话。
 *
 * `reload()` / `setTab()` / `prevPage()` / `nextPage()` 返回的 promise 在本次读取
 * 落地（或失败、或被更新的 generation 丢弃）后 resolve —— 页面不 await，单测可以。
 * 写动作返回 adapter 的结果；成功后的重读在动作返回前已发起，但不等它完成
 * （保持「写入成功即关 sheet，列表随后刷新」的既有语义）。
 */
export function createCandidateReviewSession(adapters: CandidateReviewAdapters): CandidateReviewSession {
  let state: CandidateReviewState = {
    tab: 'matched',
    windows: [FIRST_CANDIDATE_WINDOW],
    index: 0,
    page: null,
    counts: null,
    loading: true,
    error: null,
    notice: null,
    step: NO_STEP,
  };
  let generation = 0;
  let snapshot = buildSnapshot(state);
  const listeners = new Set<() => void>();

  const emit = (): void => {
    snapshot = buildSnapshot(state);
    for (const listener of Array.from(listeners)) listener();
  };

  const load = async (): Promise<void> => {
    const ticket = ++generation;
    state = { ...state, loading: true, error: null };
    emit();
    const window = state.windows[state.index] ?? FIRST_CANDIDATE_WINDOW;
    const tab = state.tab;
    try {
      const [page, totals] = await Promise.all([
        adapters.readPage({
          verdict: tab,
          limit: CANDIDATE_PAGE_SIZE,
          offset: window.mode === 'offset' ? window.offset : null,
          afterId: window.mode === 'keyset' ? window.afterId : null,
        }),
        Promise.all(
          CANDIDATE_TABS.map(
            async (verdict) =>
              (
                await adapters.readPage({
                  verdict,
                  limit: 1,
                  offset: 0,
                  afterId: null,
                })
              ).total,
          ),
        ),
      ]);
      if (ticket !== generation) return;
      state = {
        ...state,
        page,
        counts: {
          matched: totals[0] ?? 0,
          needs_review: totals[1] ?? 0,
          excluded: totals[2] ?? 0,
        },
        loading: false,
        error: null,
        step: stepFrom(window, page),
      };
      emit();
    } catch (reason) {
      if (ticket !== generation) return;
      state = { ...state, loading: false, error: errorMessage(reason) };
      emit();
    }
  };

  const afterWrite = (): void => {
    void load();
    adapters.invalidateDetail();
  };

  const reload = (): Promise<void> => load();

  const setTab = (tab: CandidateTab): Promise<void> => {
    if (tab === state.tab) return Promise.resolve();
    state = {
      ...state,
      tab,
      windows: [FIRST_CANDIDATE_WINDOW],
      index: 0,
      page: null,
      notice: null,
      step: NO_STEP,
    };
    return load();
  };

  const prevPage = (): Promise<void> => {
    const nextIndex = Math.max(0, state.index - 1);
    if (nextIndex === state.index) {
      if (state.notice !== null) {
        state = { ...state, notice: null };
        emit();
      }
      return Promise.resolve();
    }
    state = { ...state, index: nextIndex, notice: null };
    return load();
  };

  const nextPage = (): Promise<void> => {
    if (state.page === null) return Promise.resolve();
    const step = state.step;
    if (step.next === null) {
      if (state.notice !== step.blocked) {
        state = { ...state, notice: step.blocked };
        emit();
      }
      return Promise.resolve();
    }
    state = {
      ...state,
      notice: step.blocked,
      windows: [...state.windows.slice(0, state.index + 1), step.next],
      index: state.index + 1,
    };
    return load();
  };

  const dismissNotice = (): void => {
    if (state.notice === null) return;
    state = { ...state, notice: null };
    emit();
  };

  const confirm = async (candidateId: number, payload: ConfirmCandidatePayload): Promise<CandidateDTO> => {
    const candidate = await adapters.confirm(candidateId, payload);
    afterWrite();
    return candidate;
  };

  const reject = async (candidateId: number, reason?: string): Promise<CandidateDTO> => {
    const trimmed = reason?.trim();
    const candidate = await adapters.reject(candidateId, trimmed ? trimmed : undefined);
    afterWrite();
    return candidate;
  };

  const preview = async (): Promise<CandidatePreviewResponse> => {
    const result = await adapters.preview();
    afterWrite();
    return result;
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe,
    reload,
    setTab,
    prevPage,
    nextPage,
    dismissNotice,
    confirm,
    reject,
    preview,
  };
}

/* ------------------------------------------------------------------ */
/* 展示与表单的纯规则（原页面内实现搬入，行为不变）                      */
/* ------------------------------------------------------------------ */

/** The one identity a row shows: 集号, 期 (date-named variety) or the movie resource. */
export function candidateUnitLabel(candidate: CandidateDTO, isMovie: boolean): string {
  if (isMovie) return '电影资源';
  if (candidate.airDate) return formatDateCellLabel(candidate.airDate, candidate.part);
  const season = candidate.season ?? candidate.parsed?.season ?? 1;
  const episode =
    candidate.episode ?? candidate.parsed?.episode ?? candidate.parsed?.episodeRange?.to ?? null;
  return episode === null ? '未识别集号' : episodeLabel(season, episode);
}

export interface ConfirmFormState {
  season: string;
  episode: string;
  quality: string;
}

/** Confirm sheet defaults: the matcher's parsing, editable before it is committed. */
export function confirmFormFrom(candidate: CandidateDTO): ConfirmFormState {
  return {
    season: String(candidate.season ?? candidate.parsed?.season ?? 1),
    episode: String(
      candidate.episode ?? candidate.parsed?.episode ?? candidate.parsed?.episodeRange?.to ?? '',
    ),
    quality: candidate.quality ?? '',
  };
}

export type ConfirmPayloadResult =
  { payload: ConfirmCandidatePayload; error: null } | { payload: null; error: string };

/**
 * 确认表单 → `POST /api/candidates/:id/confirm` payload。
 *
 * 日期型综艺只看候选自身的 air_date（season=1，不送 episode）；电影是单资源
 * （season=1, episode=1）；普通剧集校验季 1–99 / 集 1–9999。画质三态：
 * 表单留空 = `null`（清除解析值），否则原样提交。
 */
export function buildConfirmPayload(
  candidate: CandidateDTO,
  form: ConfirmFormState,
  isMovie: boolean,
): ConfirmPayloadResult {
  const isDate = candidate.airDate !== null && candidate.airDate !== undefined;
  const payload: ConfirmCandidatePayload = {};
  if (isDate) {
    // 日期型综艺的期次由候选自身的 air_date/part 决定，服务端读它自己的值。
    payload.season = 1;
  } else if (isMovie) {
    // 电影是单资源，集数恒为 1（服务端不接受空集号）。
    payload.season = 1;
    payload.episode = 1;
  } else {
    const season = intOrNull(form.season);
    const episode = intOrNull(form.episode);
    if (season === null || season < 1 || season > 99) {
      return { payload: null, error: '季号需为 1–99 的整数' };
    }
    if (episode === null || episode < 1 || episode > 9999) {
      return { payload: null, error: '集号需为 1–9999 的整数' };
    }
    payload.season = season;
    payload.episode = episode;
  }
  // 画质留空 = 清除解析值；未改动时表单里就是原值，等于保持不变。
  payload.quality = form.quality === '' ? null : form.quality;
  return { payload, error: null };
}

function intOrNull(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) ? value : null;
}

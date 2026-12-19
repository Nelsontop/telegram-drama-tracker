/**
 * 小体积阻断流程 — 详情页「发现小体积资源」的唯一 owner。
 *
 * DOM-free、React-free on purpose：`server/test/147-size-blocked-flow.test.ts`
 * 直接 import 页面真正使用的会话实现（与 `candidate-review.ts` /
 * `drama-grid.ts` 的既有做法一致）。
 *
 * 会话拥有：
 *  - 两个入口归一化：扫描结果里的 `sizeBlocked` 行，与 409 `size_floor`
 *    `error.details`（缺 mediaType/fileName/airDate/part 等字段）→ 同一个
 *    `SizeBlockedResource` interface；
 *  - 顺序强制下载：逐项调写 adapter，单项失败只记错误、不阻断其余项；
 *  - 提示生命周期：sheet 的 prompt/notice/error/busy 四组状态，关闭保留
 *    notice、重开恢复、成功后清理、部分失败保留剩余行；
 *  - 单元身份（日期期 / 集 / 电影）与展示文案辅助。
 *
 * 依赖全部从 adapter 注入：页面传 `api.ts` 的下载函数与 `detail/library` 重读，
 * 单测传内存 fake。
 */
import type { SizeBlockedResource } from './types.ts';
import { dateLabelFromEpisodeKey, episodeKeyFromDateLabel, formatDateCellLabel } from './drama-grid.ts';
import { formatBytes, qualityLabel } from './format.ts';

export type SizeBlockedMediaType = 'tv' | 'variety' | 'movie';

/** 命令失败后页面保留的错误文案（与旧页面完全一致）。 */
const MISSING_EPISODE_MESSAGE = '缺少期次标识，无法创建下载任务';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * 一条阻断资源 → 统一 interface。完整行与 409 details 都走这里：
 * 缺字段收敛为 null/0，`air_date`（snake_case）仍认，candidateId 缺失则丢弃。
 */
function resourceFromRecord(
  record: Record<string, unknown>,
  mediaType: SizeBlockedMediaType,
): SizeBlockedResource | null {
  const candidateId = numberOf(record.candidateId);
  if (candidateId === null) return null;
  return {
    candidateId,
    mediaType,
    season: numberOf(record.season),
    episode: numberOf(record.episode),
    airDate: stringOf(record.airDate) ?? stringOf(record.air_date),
    part: numberOf(record.part),
    sizeBytes: numberOf(record.sizeBytes) ?? 0,
    minSizeBytes: numberOf(record.minSizeBytes) ?? 0,
    quality: stringOf(record.quality),
    fileName: stringOf(record.fileName),
    messageLink: stringOf(record.messageLink),
  };
}

/** 扫描结果里的行已经带 mediaType；缺失时与 decode 层同样收敛为 tv。 */
function scanMediaType(record: Record<string, unknown>): SizeBlockedMediaType {
  return record.mediaType === 'movie' ? 'movie' : record.mediaType === 'variety' ? 'variety' : 'tv';
}

function normalizeRows(rows: readonly SizeBlockedResource[]): SizeBlockedResource[] {
  const normalized: SizeBlockedResource[] = [];
  for (const row of rows) {
    const record = asRecord(row);
    if (!record) continue;
    const resource = resourceFromRecord(record, scanMediaType(record));
    if (resource) normalized.push(resource);
  }
  return normalized;
}

/** Rebuild the blocked-resource row from a 409 `size_floor` error payload. */
export function sizeBlockedFromError(
  details: unknown,
  mediaType: SizeBlockedMediaType,
): SizeBlockedResource | null {
  const record = asRecord(details);
  if (!record) return null;
  if (record.reason !== 'size_floor') return null;
  return resourceFromRecord(record, mediaType);
}

/* ------------------------------------------------------------------ */
/* unit identity / display text                                        */
/* ------------------------------------------------------------------ */

function resourceDateLabel(item: SizeBlockedResource): string | null {
  const value = item.airDate?.trim();
  if (value) return formatDateCellLabel(value, item.part);
  return dateLabelFromEpisodeKey(item.episode);
}

/** Air date wins over the episode number whenever the backend provides one. */
export function sizeBlockedTitle(item: SizeBlockedResource): string {
  if (item.mediaType === 'movie') return '电影资源';
  return resourceDateLabel(item) ?? `第 ${item.episode ?? 0} 集`;
}

/** Prefer the backend's synthetic key; otherwise derive it from the date label. */
export function sizeBlockedEpisodeKey(item: SizeBlockedResource): number | null {
  if (typeof item.episode === 'number' && item.episode > 0) return item.episode;
  const label = resourceDateLabel(item);
  return label ? episodeKeyFromDateLabel(label) : null;
}

/** 行副标题的体积 / 下限 / 画质片段；原消息链接由页面单独渲染。 */
export function sizeBlockedMetaLabel(item: SizeBlockedResource): string {
  const base = `${formatBytes(item.sizeBytes)} / 下限 ${formatBytes(item.minSizeBytes)}`;
  return item.quality ? `${base} · ${qualityLabel(item.quality)}` : base;
}

/* ------------------------------------------------------------------ */
/* session                                                             */
/* ------------------------------------------------------------------ */

/** 会话的 seam：两个强制下载端点，以及每项成功后的失效/提示副作用。 */
export interface SizeBlockedAdapters {
  downloadMovie(candidateId: number): Promise<unknown>;
  downloadEpisode(
    season: number,
    episode: number,
    options: { candidateId: number; ignoreSizeFloor: boolean; scan: boolean },
  ): Promise<unknown>;
  reloadDetail(): void;
  reloadLibrary(): void;
  notifySuccess(message: string): void;
}

/** 页面渲染所需的全部事实；每次变化换一个新对象（`useSyncExternalStore` 快照）。 */
export interface SizeBlockedSnapshot {
  /** 当前 sheet 的行；null = sheet 关闭。 */
  prompt: SizeBlockedResource[] | null;
  /** 关闭 sheet 后保留的可重开 notice 行；null = 无 notice。 */
  notice: SizeBlockedResource[] | null;
  error: string | null;
  /** `'all'` = 批量中，`String(candidateId)` = 单项中，null = 空闲。 */
  busy: string | null;
}

export interface SizeBlockedSession {
  getSnapshot(): SizeBlockedSnapshot;
  subscribe(listener: () => void): () => void;
  /** 扫描结果入口：非空打开 sheet；空则清空 sheet / notice / error。 */
  showScan(rows: readonly SizeBlockedResource[]): void;
  /** 409 `size_floor` 入口：命中打开单项 sheet 并返回 true；否则不动状态返回 false。 */
  showBlockedError(details: unknown, mediaType: SizeBlockedMediaType): boolean;
  /** 跳过 / 关闭 sheet：当前行保留为可重开 notice（busy 中忽略）。 */
  close(): void;
  reopen(): void;
  dismissNotice(): void;
  /** 单项强制下载（busy 标记为 candidateId）。 */
  forceDownload(item: SizeBlockedResource): Promise<void>;
  /** 批量强制下载当前 sheet 行（busy 标记为 `all`），一项失败不阻断其余。 */
  forceDownloadAll(): Promise<void>;
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function createSizeBlockedSession(adapters: SizeBlockedAdapters): SizeBlockedSession {
  let state: SizeBlockedSnapshot = { prompt: null, notice: null, error: null, busy: null };
  let snapshot = state;
  const listeners = new Set<() => void>();

  const emit = (): void => {
    snapshot = state;
    for (const listener of Array.from(listeners)) listener();
  };

  const set = (patch: Partial<SizeBlockedSnapshot>): void => {
    state = { ...state, ...patch };
    emit();
  };

  const showScan = (rows: readonly SizeBlockedResource[]): void => {
    const normalized = normalizeRows(rows);
    if (normalized.length > 0) {
      set({ error: null, prompt: normalized });
    } else {
      set({ prompt: null, notice: null, error: null });
    }
  };

  const showBlockedError = (details: unknown, mediaType: SizeBlockedMediaType): boolean => {
    const blocked = sizeBlockedFromError(details, mediaType);
    if (!blocked) return false;
    set({ error: null, prompt: [blocked] });
    return true;
  };

  const close = (): void => {
    if (state.busy !== null) return;
    const items = state.prompt;
    set({
      prompt: null,
      error: null,
      notice: items && items.length > 0 ? items : state.notice,
    });
  };

  const reopen = (): void => {
    if (!state.notice || state.notice.length === 0) return;
    set({ error: null, prompt: state.notice });
  };

  const dismissNotice = (): void => {
    if (state.notice === null) return;
    set({ notice: null });
  };

  const run = async (items: SizeBlockedResource[], bulk: boolean): Promise<void> => {
    if (state.busy !== null || items.length === 0) return;
    set({ error: null });
    let remaining = state.prompt ?? items;
    let lastError: string | null = null;
    for (const item of items) {
      set({ busy: bulk ? 'all' : String(item.candidateId) });
      try {
        if (item.mediaType === 'movie') {
          await adapters.downloadMovie(item.candidateId);
          set({ prompt: null, notice: null });
        } else {
          const episodeKey = sizeBlockedEpisodeKey(item);
          if (episodeKey === null) {
            lastError = MISSING_EPISODE_MESSAGE;
            continue;
          }
          await adapters.downloadEpisode(item.season ?? 1, episodeKey, {
            candidateId: item.candidateId,
            ignoreSizeFloor: true,
            scan: false,
          });
          remaining = remaining.filter((entry) => entry.candidateId !== item.candidateId);
          set({
            prompt: remaining.length > 0 ? remaining : null,
            notice: state.notice
              ? state.notice.filter((entry) => entry.candidateId !== item.candidateId)
              : state.notice,
          });
        }
        adapters.reloadDetail();
        adapters.reloadLibrary();
      } catch (reason) {
        lastError = errorMessage(reason);
      }
    }
    if (lastError !== null) {
      set({ busy: null, error: lastError });
    } else {
      set({ busy: null, prompt: null, notice: null });
      adapters.notifySuccess(items.length > 1 ? `已创建 ${items.length} 个下载任务` : '已创建下载任务');
    }
  };

  const forceDownload = (item: SizeBlockedResource): Promise<void> => run([item], false);
  const forceDownloadAll = (): Promise<void> => run(state.prompt ?? [], true);

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe,
    showScan,
    showBlockedError,
    close,
    reopen,
    dismissNotice,
    forceDownload,
    forceDownloadAll,
  };
}

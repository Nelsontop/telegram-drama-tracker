/**
 * 页面内探针的 **runtime 预置**（c9 切片）。
 *
 * Playwright 只序列化 `page.evaluate(fn)` 里的那一个函数：模块作用域的符号在页面里
 * 一律是 `undefined`。这条约束过去被当成「每个页面入口自带一份 prelude」的理由——
 * `isObj` 抄了 14 份、`fail` 13 份、`mediaMetaOfDocument` 4 份（每份 58 行、字节
 * 相同）、flood 归一 4 份；消息缓存与下载流这两个页面内状态，形状在 4 个函数里各
 * 声明一次、读写点散在十几处。
 *
 * 现在的做法：把这份 prelude 收成一个 **runtime 对象**，一次性装到页面全局
 * （`installPageRuntime` 由适配器在 context 创建时用 `addInitScript` 注入，页面每次
 * 导航/重载都会重装）。页面入口只声明「我要哪些能力」：
 *
 * ```ts
 * const rt = (globalThis as unknown as { __dramaPageRuntime?: PageRuntime }).__dramaPageRuntime;
 * if (!rt) throw new Error('…');
 * const { isObj, fail } = rt;   // 此后的逻辑行与改造前一致
 * ```
 *
 * 「一致」的口径：页面里跑的选择器、等待条件、返回载荷都逐字段不变；各入口里那份
 * 58 行的 `mediaMetaOfDocument` 副本被删掉、改调 `rt.mediaMetaOf`（4 份字节相同，
 * 见 `test/120` 的 runtime 契约用例），所以是「除被删的 helper 副本外，逻辑行与改造前
 * 一致」，不是逐行相同。
 *
 * Node 侧（测试直接调用页面函数）也在模块加载时装一份到 `globalThis`：
 * 探针是同一份源码，直调时同样需要 runtime。适配器进程不执行探针，这份实例只是
 * 「同一份 prelude 的唯一实现」，不持有任何会话状态。
 *
 * 页面内状态（消息缓存 / 下载流）仍然存在 `window` 上——测试会读它们——但**形状与
 * 生命周期**只在本文件声明：`messages()` / `cached()` / `remember()` / `stream()` /
 * `setStream()`。
 */

import type { PageFailure, PageFailureCode } from './web-state.ts';

/** 页面全局上的 runtime 键。探针函数必须内联这个字面量（不能引用模块常量）。 */
export const PAGE_RUNTIME_KEY = '__dramaPageRuntime';

/** 消息缓存上限：超过就从最早写入的开始丢（与改造前每个写入点一致）。 */
export const PAGE_MESSAGE_CACHE_LIMIT = 4000;

/** 实测媒体元数据（`documentAttributeVideo` / `documentAttributeImageSize` 的一手事实）。 */
export interface PageMediaMeta {
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  videoCodec: string | null;
}

/** 下载流的页面内状态（`window.__dramaAdapterStream`）。 */
export interface PageStreamState {
  reader?: {
    read: () => Promise<{ done: boolean; value?: Uint8Array }>;
    cancel?: () => Promise<void>;
  } | null;
  download?: { cancel?: () => void } | null;
  error?: string | null;
  cancelled?: boolean;
  [extra: string]: unknown;
}

export interface PageAttachmentNameOptions {
  /**
   * 没有文件名属性时是否按 mime 补扩展名。
   *
   * 两种场景今天就是不同的，这里把它写成参数而不是两份代码：
   *  - 频道扫描行（candidate 的 `fileName`）要一个**可用的完整文件名**，补扩展名；
   *  - 下载/机器人消息只把名字当展示与首选名，页面自己会带扩展名信息，**不补**，
   *    以免改变已归档文件的命名。
   */
  withMimeExtension: boolean;
  /** 调用方已有的首选名（`startDownloadInPage` 的 `preferredFileName`）；空串视为没有。 */
  preferred?: string | null;
}

/** 页面入口可以用到的全部能力。方法都是闭包，不依赖 `this`，可以安全解构。 */
export interface PageRuntime {
  isObj(value: unknown): value is Record<string, unknown>;
  asText(value: unknown): string;
  fail(code: PageFailureCode, reason: string): PageFailure;
  sleep(ms: number): Promise<void>;
  /** 页面返回的 `result.flood` → 秒数（0 表示有 flood 但没给数字）；不是 flood 返回 null。 */
  floodSeconds(result: unknown): number | null;
  mediaMetaOf(doc: Record<string, unknown>): PageMediaMeta;
  /** 附件文件名：首选名 → `documentAttributeFilename` → `telegram-<id>[.ext]`。 */
  attachmentName(
    document: Record<string, unknown>,
    fallbackId: unknown,
    options: PageAttachmentNameOptions,
  ): string;
  /** 页面消息缓存（`window.__dramaAdapterMessages`），没有就创建。 */
  messages(): Map<string, unknown>;
  /** 只读缓存：不存在时不创建（`startDownloadInPage` 的探测路径要保持这个语义）。 */
  cached(key: string): unknown;
  /** 写缓存并维持上限（超过 4000 从最早写入的丢）。 */
  remember(key: string, raw: unknown): void;
  stream(): PageStreamState | undefined;
  /** `null` = 删除（`delete window.__dramaAdapterStream`）。 */
  setStream(state: PageStreamState | null): void;
}

/**
 * 装一份 runtime 到页面全局（没有 `window` 时装到 `globalThis`，即 Node 侧直调）。
 *
 * **必须自包含**：本函数会被 `addInitScript` / `page.evaluate` 序列化后单独执行，
 * 里面不能引用模块作用域的任何符号（包括 `PAGE_RUNTIME_KEY`，所以键名字面量在函数内
 * 重写了一遍）。
 */
export function installPageRuntime(): PageRuntime {
  const KEY = '__dramaPageRuntime';
  const LIMIT = 4000;
  const globalBag = globalThis as unknown as Record<string, unknown>;

  const pageWindow = (): Record<string, unknown> =>
    (typeof window !== 'undefined' ? window : globalThis) as unknown as Record<string, unknown>;

  const isObj = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

  const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

  const fail = (code: PageFailureCode, reason: string): PageFailure => ({
    ok: false,
    code,
    reason,
  });

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  const floodSeconds = (result: unknown): number | null => {
    if (!isObj(result) || !isObj(result.flood)) return null;
    const flood = result.flood;
    return (
      Number(flood.seconds) ||
      Number(flood.wait) ||
      Number(flood.remaining) ||
      Number(flood.next_rate) ||
      0
    );
  };

  const mediaMetaOf = (doc: Record<string, unknown>): PageMediaMeta => {
    const positiveInt = (value: unknown): number | null => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
      const truncated = Math.trunc(value);
      return truncated > 0 ? truncated : null;
    };
    const empty: PageMediaMeta = {
      width: null,
      height: null,
      durationSeconds: null,
      videoCodec: null,
    };
    const attributes = Array.isArray(doc.attributes) ? doc.attributes : [];
    let video: Record<string, unknown> | null = null;
    let imageSize: Record<string, unknown> | null = null;
    let animated = false;
    let round = false;
    for (const attribute of attributes) {
      if (!isObj(attribute)) continue;
      if (attribute._ === 'documentAttributeVideo') {
        if (video === null) video = attribute;
        if (attribute.round_message === true) round = true;
      } else if (attribute._ === 'documentAttributeImageSize') {
        if (imageSize === null) imageSize = attribute;
      } else if (attribute._ === 'documentAttributeAnimated') {
        animated = true;
      }
    }
    // `appDocsManager.saveDoc()` 把这些属性提升成了 `document.type`。
    if (doc.type === 'round') round = true;
    if (doc.type === 'gif') animated = true;
    if (round || animated) return empty;
    if (video !== null) {
      const codec = video.video_codec;
      return {
        width: positiveInt(video.w),
        height: positiveInt(video.h),
        durationSeconds: positiveInt(video.duration),
        videoCodec: typeof codec === 'string' && codec.trim() !== '' ? codec.trim() : null,
      };
    }
    if (imageSize !== null) {
      return {
        width: positiveInt(imageSize.w),
        height: positiveInt(imageSize.h),
        durationSeconds: null,
        videoCodec: null,
      };
    }
    return empty;
  };

  const attachmentName = (
    document: Record<string, unknown>,
    fallbackId: unknown,
    options: PageAttachmentNameOptions,
  ): string => {
    const preferred = typeof options.preferred === 'string' ? options.preferred : '';
    if (preferred !== '') return preferred;
    const attributes = Array.isArray(document.attributes) ? document.attributes : [];
    let fileName = '';
    for (const attribute of attributes) {
      if (
        isObj(attribute) &&
        attribute._ === 'documentAttributeFilename' &&
        typeof attribute.file_name === 'string'
      ) {
        fileName = attribute.file_name;
      }
    }
    if (fileName !== '') return fileName;
    const id = String(document.id ?? fallbackId);
    if (!options.withMimeExtension) return `telegram-${id}`;
    const mimeType = typeof document.mime_type === 'string' ? document.mime_type : null;
    const extension =
      mimeType === 'video/mp4'
        ? '.mp4'
        : mimeType === 'video/x-matroska'
          ? '.mkv'
          : mimeType === 'video/webm'
            ? '.webm'
            : '';
    return `telegram-${id}${extension}`;
  };

  const messages = (): Map<string, unknown> => {
    const host = pageWindow();
    if (!(host.__dramaAdapterMessages instanceof Map)) {
      host.__dramaAdapterMessages = new Map<string, unknown>();
    }
    return host.__dramaAdapterMessages as Map<string, unknown>;
  };

  const cached = (key: string): unknown => {
    const map = pageWindow().__dramaAdapterMessages;
    return map instanceof Map ? map.get(key) : undefined;
  };

  const remember = (key: string, raw: unknown): void => {
    const map = messages();
    map.set(key, raw);
    for (const existing of map.keys()) {
      if (map.size <= LIMIT) break;
      map.delete(existing);
    }
  };

  const stream = (): PageStreamState | undefined => {
    const state = pageWindow().__dramaAdapterStream;
    return isObj(state) ? (state as PageStreamState) : undefined;
  };

  const setStream = (state: PageStreamState | null): void => {
    const host = pageWindow();
    if (state === null) delete host.__dramaAdapterStream;
    else host.__dramaAdapterStream = state;
  };

  const runtime: PageRuntime = {
    isObj,
    asText,
    fail,
    sleep,
    floodSeconds,
    mediaMetaOf,
    attachmentName,
    messages,
    cached,
    remember,
    stream,
    setStream,
  };

  // 页面里 window === globalThis；Node 侧（探针直调）只有 globalThis。
  globalBag[KEY] = runtime;
  const host = pageWindow();
  if (host !== globalBag) host[KEY] = runtime;
  return runtime;
}

/**
 * Node 侧直调的回退实例：测试与排障脚本会在没有页面上下文的情况下调用页面函数。
 *
 * 模块加载时装一次即可；页面侧由 `installPageRuntime` 经 `addInitScript` 覆盖。
 */
const existing = (globalThis as unknown as Record<string, unknown>)[PAGE_RUNTIME_KEY];
if (existing === undefined) installPageRuntime();

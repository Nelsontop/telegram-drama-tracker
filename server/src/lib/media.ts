import { open, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Media container probing for the download/archive pipeline (contract §5 step 4).
 *
 * The first bytes of a real video file identify its container:
 *  - MP4 / MOV families carry an ISO-BMFF box header: 4-byte size then `ftyp`.
 *  - Matroska / WebM start with the EBML magic number 1A 45 DF A3.
 *
 * This is deliberately shallow: it is a guard against HTML error pages,
 * truncated downloads and re-labelled files, not a full media parser.
 */

export type MediaContainer = 'mp4' | 'matroska' | 'unknown';
export type MediaExtensionFamily = 'mp4' | 'matroska' | null;

/** Contract: a published file below this threshold is never trusted as media. */
export const MIN_MEDIA_BYTES = 1024;

/**
 * 合并前暂存（merge staging）的唯一 owner。
 *
 * 需要合并的多段综艺，分段不再先进资源目录（mediaDir），而是留在下载中转目录
 * （downloadsDir）下的 `.merge-staging`，`media_files.path` 记为
 * `@staging/<media-relative target path>`；合并 worker 读这些分段，在下载中转卷
 * 内完成 ffmpeg concat 与校验，只有校验通过后才把最终文件发布到 mediaDir。
 * 暂存行仍计入 `usable`（防重下、合并完整性、coverage），但在用户可见的库/进度
 * 读取里必须被过滤掉（`media-files.visibleMediaSql`）。
 */
export const STAGED_MEDIA_PREFIX = '@staging/';
/** downloadsDir 下存放暂存分段与合并工作文件的隐藏目录名。 */
export const MERGE_STAGING_DIR_NAME = '.merge-staging';
/** 暂存根下的 ffmpeg 工作目录名（临时输出 / concat list）。 */
export const MERGE_WORK_DIR_NAME = '.work';

/** 暂存根实际路径：`<downloadsDir>/.merge-staging`。 */
export function stagedMediaRoot(downloadsDir: string): string {
  return path.join(path.resolve(downloadsDir), MERGE_STAGING_DIR_NAME);
}

/** 合并 worker 的 ffmpeg 工作目录：`<downloadsDir>/.merge-staging/.work`。 */
export function mergeWorkDir(downloadsDir: string): string {
  return path.join(stagedMediaRoot(downloadsDir), MERGE_WORK_DIR_NAME);
}

/** `media_files.path` 的暂存形式：`@staging/<rest>`。 */
export function stagedMediaPath(relativeTargetPath: string): string {
  return `${STAGED_MEDIA_PREFIX}${relativeTargetPath}`;
}

/** True when a `media_files.path` (or archive-relative path) names a staged row. */
export function isStagedMediaPath(mediaPath: string): boolean {
  return mediaPath.startsWith(STAGED_MEDIA_PREFIX);
}

/** Strip the staged prefix to obtain the path relative to the staging root. */
export function stagedMediaRest(mediaPath: string): string {
  return mediaPath.startsWith(STAGED_MEDIA_PREFIX)
    ? mediaPath.slice(STAGED_MEDIA_PREFIX.length)
    : mediaPath;
}

const HEADER_BYTES = 32;

const MP4_EXTENSIONS = ['.mp4', '.m4v', '.mov'];
const MATROSKA_EXTENSIONS = ['.mkv', '.webm'];

export interface MediaProbe {
  ok: boolean;
  container: MediaContainer;
  extensionFamily: MediaExtensionFamily;
  /** Header container contradicts the file extension. */
  mismatch: boolean;
  /**
   * The path itself could not be stat'ed (ENOENT/EACCES/...). This is an
   * infrastructure problem, never evidence that the media is invalid: callers
   * must retry instead of parking the task for manual review.
   */
  unreadable: boolean;
  reason: string | null;
}

/**
 * Resolve a caller-supplied media path and prove it stays inside `root`.
 * Relative paths are resolved against `root`; absolute paths are accepted only
 * when they already live under it. Throws on escape so callers can treat an
 * unresolvable path as unsafe instead of guessing.
 */
export function resolvePathUnder(root: string, relativeOrAbsolute: string): string {
  const base = path.resolve(root);
  const candidate = path.isAbsolute(relativeOrAbsolute)
    ? path.resolve(relativeOrAbsolute)
    : path.resolve(base, relativeOrAbsolute);
  const relative = path.relative(base, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`目标路径逃出媒体目录: ${relativeOrAbsolute}`);
  }
  return candidate;
}

export function extensionOf(fileName: string): string {
  return path.extname(fileName).toLowerCase();
}

export function familyForExtension(extension: string): MediaExtensionFamily {
  const ext = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
  if (MP4_EXTENSIONS.includes(ext)) return 'mp4';
  if (MATROSKA_EXTENSIONS.includes(ext)) return 'matroska';
  return null;
}

/** Best-effort extension for new archive targets; defaults to `.mp4`. */
export function archiveExtensionFor(fileName: string | null | undefined): string {
  const ext = fileName ? extensionOf(fileName) : '';
  return familyForExtension(ext) ? ext : '.mp4';
}

export function detectContainer(header: Buffer): MediaContainer {
  if (header.length >= 12) {
    const brand = header.toString('latin1', 4, 8);
    if (brand === 'ftyp') return 'mp4';
  }
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return 'matroska';
  }
  return 'unknown';
}

export async function readHeader(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Probe an existing file: size threshold + container header + extension sanity. */
export async function probeMediaFile(
  filePath: string,
  originalName?: string | null,
): Promise<MediaProbe> {
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      container: 'unknown',
      extensionFamily: null,
      mismatch: false,
      unreadable: true,
      reason: `文件不存在或不可读（${code ?? (error as Error).message}）`,
    };
  }
  const header = await readHeader(filePath);
  return probeMediaBytes(header, size, originalName ?? filePath);
}

export function probeMediaBytes(
  header: Buffer,
  size: number,
  fileName: string,
): MediaProbe {
  const container = detectContainer(header);
  const extensionFamily = familyForExtension(extensionOf(fileName));
  const mismatch = container !== 'unknown' && extensionFamily !== null && container !== extensionFamily;
  if (size < MIN_MEDIA_BYTES) {
    return {
      ok: false,
      container,
      extensionFamily,
      mismatch,
      unreadable: false,
      reason: `文件过小（${size} 字节），低于媒体阈值 ${MIN_MEDIA_BYTES}`,
    };
  }
  if (container === 'unknown') {
    return {
      ok: false,
      container,
      extensionFamily,
      mismatch: false,
      unreadable: false,
      reason: '无法识别媒体头（非 MP4 ftyp / MKV EBML）',
    };
  }
  if (mismatch) {
    return {
      ok: false,
      container,
      extensionFamily,
      mismatch: true,
      unreadable: false,
      reason: `媒体容器 ${container} 与扩展名 ${extensionOf(fileName)} 不一致`,
    };
  }
  return { ok: true, container, extensionFamily, mismatch: false, unreadable: false, reason: null };
}

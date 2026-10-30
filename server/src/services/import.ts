import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { getDb, transaction } from '../db/index.ts';
import { getConfig } from '../runtime.ts';
import { getSettings } from './settings.ts';
import { dramaAliases, replaceDramaAliases, replaceSubscriptionKeywords } from './catalog.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import { nowIso, sha256File } from '../lib/util.ts';

/**
 * VS08: legacy project import (plan §11, contract §6).
 *
 * The legacy scripts stored their state in flat JSON files at the repository
 * root. Import is read-only for those files and for the old video files: the
 * only writes go to the new business database, and a media file is claimed as
 * "already archived" only when a trustworthy SHA-256 record matches the bytes
 * on disk. Everything else becomes an explainable "needs review" item instead
 * of a fake completed episode.
 */

const LEGACY_FILE_NAMES = [
  'config.json',
  'episodes.json',
  'state.json',
  'archive-state.json',
] as const;

const MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mkv',
  '.webm',
  '.m4v',
  '.mov',
  '.avi',
  '.ts',
  '.flv',
  '.wmv',
]);

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
/** 扫描硬上限：任何输入（包括误配的媒体根）都不能把预览拖成无界递归。 */
const DEFAULT_MAX_SCAN_FILES = 5000;
const DEFAULT_MAX_SCAN_DEPTH = 8;
const MAX_DERIVED_MEDIA_ROOTS = 50;

/** 无论扫描哪个根都要跳过的依赖/缓存/IDE 目录。 */
const ALWAYS_SKIP_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '.git',
  '__pycache__',
  '.cache',
  '.next',
  '.nuxt',
  '.pnpm-store',
  '.idea',
  '.vscode',
  'dist',
  'build',
  '.turbo',
  'System Volume Information',
  '$RECYCLE.BIN',
]);

/** 代码/文档/构建产物目录：在媒体根的任何深度都跳过，不是旧媒体库。 */
const REPO_SKIP_DIRS = new Set([
  'research',
  'artifacts',
  'public',
  'data',
  'docs',
  'web',
  'server',
  'tools',
  'scripts',
  'test',
  'tests',
]);

export interface LegacyMediaScanInfo {
  mediaRoots: string[];
  derivedRoots: string[];
  skippedRoots: string[];
  filesSeen: number;
  maxFiles: number;
  truncated: boolean;
  skippedDirNames: string[];
  durationMs: number;
}

export type LegacyDecision = 'claim' | 'review';

export interface LegacyFileFingerprint {
  name: string;
  present: boolean;
  bytes: number | null;
  sha256: string | null;
}

export interface LegacySourcePlan {
  legacyKey: string;
  channelKey: string;
  title: string;
  username: string | null;
  note: string;
}

export interface LegacyDramaPlan {
  title: string;
  aliases: string[];
  year: number | null;
  totalEpisodes: number | null;
  qualityPref: string | null;
  includeKeywords: string[];
  legacyQuery: string | null;
  note: string;
}

export interface LegacyMediaPlan {
  legacyPath: string;
  resolvedPath: string | null;
  relativePath: string | null;
  size: number | null;
  sha256: string | null;
  declaredSha256: string | null;
  declaredSize: number | null;
  verified: boolean;
  decision: LegacyDecision;
  reason: string;
  season: number;
  episode: number;
  quality: string | null;
  archivedAt: string | null;
}

export interface LegacyConflict {
  legacyKey: string;
  kind: string;
  message: string;
}

export interface LegacyEpisodePlan {
  season: number;
  episode: number;
  title: string | null;
  messageLink: string | null;
  documentId: string | null;
  media: LegacyMediaPlan | null;
}

export interface ImportSummary {
  sources: number;
  dramas: number;
  episodes: number;
  subscriptions: number;
  mediaClaimed: number;
  mediaExisting: number;
  mediaNeedsReview: number;
  conflicts: number;
  warnings: number;
}

export interface LegacyPlan {
  dir: string;
  mediaDir: string;
  idempotencyKey: string;
  legacyFiles: LegacyFileFingerprint[];
  sources: LegacySourcePlan[];
  dramas: LegacyDramaPlan[];
  episodes: LegacyEpisodePlan[];
  media: LegacyMediaPlan[];
  conflicts: LegacyConflict[];
  warnings: string[];
  summary: ImportSummary;
  scan: LegacyMediaScanInfo;
}

export interface ImportMappingDTO {
  kind: string;
  legacyKey: string;
  newId: string | null;
  decision: string;
  note: string | null;
}

export interface LegacyPreview {
  dryRun: true;
  dir: string;
  mediaDir: string;
  idempotencyKey: string;
  legacyFiles: LegacyFileFingerprint[];
  sources: LegacySourcePlan[];
  dramas: LegacyDramaPlan[];
  media: {
    path: string;
    legacyPath: string;
    size: number | null;
    sha256: string | null;
    verified: boolean;
    decision: LegacyDecision;
    reason: string;
    season: number;
    episode: number;
    quality: string | null;
  }[];
  conflicts: LegacyConflict[];
  warnings: string[];
  summary: ImportSummary;
  scan: LegacyMediaScanInfo;
}

export interface LegacyImportResult {
  dryRun: false;
  batchId: number;
  duplicate: boolean;
  summary: ImportSummary;
  mappings: ImportMappingDTO[];
  conflicts: LegacyConflict[];
  warnings: string[];
  legacyFiles: LegacyFileFingerprint[];
}

export interface LegacyScanLimits {
  maxFiles?: number;
  maxDepth?: number;
}

export interface RunLegacyImportOptions {
  dir?: string;
  mediaDir?: string;
  dryRun?: boolean;
  confirm?: boolean;
  scanLimits?: LegacyScanLimits;
}

export interface ImportBatchDTO {
  id: number;
  state: string;
  sourceDir: string;
  dryRun: boolean;
  summary: ImportSummary | null;
  conflicts: LegacyConflict[];
  warnings: string[];
  createdAt: string;
  finishedAt: string | null;
}

export function defaultLegacyDir(): string {
  return process.env.APP_LEGACY_DIR ?? path.resolve(import.meta.dirname, '..', '..', '..');
}

export function currentMediaDir(): string {
  try {
    return getSettings().mediaDir;
  } catch {
    return getConfig().mediaDir;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
  return null;
}

function asSha256(value: unknown): {sha256: string | null; invalid: boolean} {
  const raw = asString(value);
  if (!raw) return { sha256: null, invalid: false };
  const normalized = raw.toLowerCase();
  if (/^[0-9a-f]{64}$/.test(normalized)) return { sha256: normalized, invalid: false };
  return { sha256: null, invalid: true };
}

/** Windows drive or UNC path → forward-slash form, without touching the file. */
export function toPosixPath(raw: string): string {
  return raw.replace(/\\/g, '/');
}

export function basenameOfLegacyPath(raw: string): string {
  const posix = toPosixPath(raw).replace(/\/+$/, '');
  const index = posix.lastIndexOf('/');
  return index === -1 ? posix : posix.slice(index + 1);
}

export function parseEpisodeNumberFromText(text: string | null | undefined): number | null {
  if (!text) return null;
  const fullWidthNormalized = text.replace(/[０-９]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0),
  );
  const patterns = [
    /第\s*(\d{1,3})\s*集/,
    /S\d{1,2}\s*E\s*(\d{1,3})/i,
    /(?:^|[^a-z0-9])E\s*P?\s*(\d{1,3})(?:[^0-9]|$)/i,
    /(?:^|[^a-z0-9])(\d{1,3})\s*[xX]\s*\d{1,3}/,
  ];
  for (const pattern of patterns) {
    const match = fullWidthNormalized.match(pattern);
    if (match && match[1]) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isInteger(value) && value > 0) return value;
    }
  }
  return null;
}

function normalizeQuality(raw: string | null): string | null {
  if (!raw) return null;
  const value = raw.toLowerCase();
  if (value.includes('4k') || value.includes('2160')) return '2160p';
  if (value.includes('1080')) return '1080p';
  if (value.includes('720')) return '720p';
  if (value.includes('480')) return '480p';
  return null;
}

function qualityFromDimensions(width: unknown, height: unknown): string | null {
  const h = asInt(height);
  if (h === null) return null;
  if (h >= 2000) return '2160p';
  if (h >= 1000) return '1080p';
  if (h >= 700) return '720p';
  if (h >= 400) return '480p';
  return null;
}

interface LegacyEpisodeSource {
  episode: number;
  mid: string | null;
  messageId: string | null;
  text: string | null;
  documentId: string | null;
  size: number | null;
  quality: string | null;
  messageLink: string | null;
}

interface LegacyCompletedEntry {
  episode: number;
  origin: 'state' | 'archive-state';
  filename: string | null;
  size: number | null;
  sha256: string | null;
  invalidSha: boolean;
  documentId: string | null;
  messageUrl: string | null;
  completedAt: string | null;
  archivedAt: string | null;
}

interface EpisodeAggregate {
  episode: number;
  source: LegacyEpisodeSource | null;
  state: LegacyCompletedEntry | null;
  archive: LegacyCompletedEntry | null;
  issues: string[];
}

interface LegacyConfigShape {
  title: string | null;
  query: string | null;
  channel: string | null;
  quality: string | null;
  dailyTime: string | null;
  downloadDir: string | null;
  nasDir: string | null;
}

function parseLegacyConfig(
  configDoc: Record<string, unknown> | null,
  episodesDoc: Record<string, unknown> | null,
): LegacyConfigShape {
  const config = configDoc ?? {};
  const episodes = episodesDoc ?? {};
  const title = asString(config.title) ?? asString(episodes.title);
  const query = asString(config.query) ?? asString(episodes.query);
  return {
    title: title ?? (query ? query.replace(/^#+/, '').trim() || null : null),
    query,
    channel:
      asString(config.channel) ??
      asString(episodes.channel) ??
      asString(config.channelKey) ??
      asString(config.source),
    quality: asString(config.quality),
    dailyTime: asString(config.dailyTime) ?? asString(config.daily_time),
    downloadDir: asString(config.downloadDir) ?? asString(config.download_dir),
    nasDir: asString(config.nasDir) ?? asString(config.nas_dir),
  };
}

function arrayFromDoc(doc: Record<string, unknown> | null, keys: string[]): unknown[] | null {
  if (!doc) return null;
  for (const key of keys) {
    const value = doc[key];
    if (Array.isArray(value)) return value;
  }
  if (Array.isArray(doc)) return doc;
  return null;
}

function parseEpisodeSources(
  doc: Record<string, unknown> | null,
  config: LegacyConfigShape,
  conflicts: LegacyConflict[],
  warnings: string[],
): Map<number, LegacyEpisodeSource> {
  const result = new Map<number, LegacyEpisodeSource>();
  const entries = arrayFromDoc(doc, ['entries', 'episodes', 'items']);
  if (!entries) {
    if (doc) warnings.push('episodes.json 中未找到 entries 数组，按无来源条目处理');
    return result;
  }
  for (const raw of entries) {
    const entry = asRecord(raw);
    if (!entry) {
      conflicts.push({ legacyKey: 'episodes.json', kind: 'episode', message: '来源条目不是对象，已跳过' });
      continue;
    }
    const text = asString(entry.text);
    const episode = asInt(entry.episode) ?? parseEpisodeNumberFromText(text);
    if (episode === null) {
      conflicts.push({
        legacyKey: text ? text.slice(0, 60) : 'episodes.json',
        kind: 'episode',
        message: '无法从来源条目解析集数，未创建集记录',
      });
      continue;
    }
    const mid = asString(entry.mid);
    const messageId = asString(entry.id);
    const channel = config.channel ? config.channel.replace(/^@/, '') : null;
    const source: LegacyEpisodeSource = {
      episode,
      mid,
      messageId,
      text,
      documentId: asString(entry.documentId) ?? asString(entry.document_id),
      size: asInt(entry.size),
      quality: qualityFromDimensions(entry.width, entry.height) ?? normalizeQuality(config.quality),
      messageLink:
        asString(entry.messageUrl) ??
        asString(entry.link) ??
        (channel && messageId ? `https://t.me/${channel}/${messageId}` : null),
    };
    const previous = result.get(episode);
    if (previous) {
      conflicts.push({
        legacyKey: `episode:${episode}`,
        kind: 'episode',
        message: `episodes.json 中第 ${episode} 集出现多次，保留文档标识 ${previous.documentId ?? '未知'} 的条目`,
      });
      continue;
    }
    result.set(episode, source);
  }
  return result;
}

function parseCompletedEntries(
  doc: Record<string, unknown> | null,
  origin: 'state' | 'archive-state',
  conflicts: LegacyConflict[],
  warnings: string[],
): Map<number, LegacyCompletedEntry> {
  const result = new Map<number, LegacyCompletedEntry>();
  if (!doc) return result;
  const completed = doc.completed;
  let pairs: { key: unknown; value: unknown }[] = [];
  if (Array.isArray(completed)) {
    pairs = completed.map((value) => ({ key: null, value }));
  } else {
    const record = asRecord(completed);
    if (!record) {
      if (Object.keys(doc).length > 0) {
        warnings.push(`${origin}.json 中未找到 completed 记录，按无归档记录处理`);
      }
      return result;
    }
    pairs = Object.entries(record).map(([key, value]) => ({ key, value }));
  }
  for (const pair of pairs) {
    const entry = asRecord(pair.value);
    if (!entry) {
      conflicts.push({
        legacyKey: `${origin}:${asString(pair.key) ?? 'unknown'}`,
        kind: 'completed',
        message: `${origin}.json 的完成记录不是对象，已跳过`,
      });
      continue;
    }
    const episode =
      asInt(entry.episode) ??
      asInt(pair.key) ??
      parseEpisodeNumberFromText(asString(entry.text)) ??
      parseEpisodeNumberFromText(basenameOfLegacyPath(asString(entry.filename) ?? ''));
    if (episode === null) {
      conflicts.push({
        legacyKey: `${origin}:${asString(pair.key) ?? 'unknown'}`,
        kind: 'completed',
        message: `无法从 ${origin}.json 记录解析集数，进入待核对`,
      });
      continue;
    }
    const sha = asSha256(entry.sha256);
    if (sha.invalid) {
      warnings.push(`${origin}.json 第 ${episode} 集的 sha256 不是 64 位十六进制，视为缺少可信哈希`);
    }
    if (result.has(episode)) {
      warnings.push(`${origin}.json 第 ${episode} 集重复出现，保留第一条记录`);
      continue;
    }
    result.set(episode, {
      episode,
      origin,
      filename: asString(entry.filename) ?? asString(entry.path),
      size: asInt(entry.size),
      sha256: sha.sha256,
      invalidSha: sha.invalid,
      documentId: asString(entry.documentId) ?? asString(entry.document_id),
      messageUrl: asString(entry.messageUrl) ?? asString(entry.message_url),
      completedAt: asString(entry.completedAt) ?? asString(entry.completed_at),
      archivedAt: asString(entry.archivedAt) ?? asString(entry.archived_at),
    });
  }
  return result;
}

interface ScanMediaOptions {
  mediaDir: string;
  derivedRoots?: string[];
  warnings: string[];
  maxFiles?: number;
  maxDepth?: number;
}

function isInsideRepo(target: string): boolean {
  const relative = path.relative(REPO_ROOT, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function displayRoot(target: string): string {
  return isInsideRepo(target) ? path.relative(REPO_ROOT, target).split(path.sep).join('/') : target;
}

/**
 * Legacy media-root derivation: the current media volume plus any old media
 * directory that can still be resolved locally (from config.json's nasDir /
 * downloadDir and the parent directories of recorded file paths). Nothing else
 * is walked — in particular never the whole repository. Network paths (UNC /
 * `//host/share`) are intentionally NOT probed: a sleeping NAS mount would turn
 * a preview into a multi-minute hang, and basename mapping still resolves the
 * files through the current media volume.
 */
function deriveLegacyMediaRoots(
  config: LegacyConfigShape,
  aggregates: Iterable<EpisodeAggregate>,
  mediaDir: string,
  warnings: string[],
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>([path.resolve(mediaDir)]);
  const skippedNetwork = new Set<string>();
  const push = (raw: string | null): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed === '') return;
    if (/^[\\/]{2}/.test(trimmed)) {
      skippedNetwork.add(trimmed);
      return;
    }
    const normalized = path.resolve(trimmed);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push(normalized);
  };
  push(config.nasDir);
  push(config.downloadDir);
  const fileNameRoots = new Set<string>();
  for (const aggregate of aggregates) {
    for (const entry of [aggregate.state, aggregate.archive]) {
      if (!entry?.filename) continue;
      const posix = toPosixPath(entry.filename).replace(/\/+$/, '');
      const index = posix.lastIndexOf('/');
      if (index <= 0) continue;
      const parent = posix.slice(0, index);
      if (parent === '' || parent === '.') continue;
      fileNameRoots.add(parent);
    }
    if (fileNameRoots.size >= MAX_DERIVED_MEDIA_ROOTS) break;
  }
  for (const root of [...fileNameRoots].slice(0, MAX_DERIVED_MEDIA_ROOTS)) push(root);
  if (skippedNetwork.size > 0) {
    warnings.push(
      `旧 NAS/UNC 路径未主动探测（避免网络挂载拖慢预览，共 ${skippedNetwork.size} 个）；旧文件按文件名映射到当前媒体目录`,
    );
  }
  return candidates.slice(0, MAX_DERIVED_MEDIA_ROOTS);
}

/**
 * Index media files by lower-case basename so a Windows/UNC legacy path can be
 * mapped onto the new media volume without renaming or moving the old files.
 *
 * The walk is deliberately bounded:
 *  - only explicit media roots are visited (never "the whole repository");
 *  - dependency/cache/IDE/code/doc/build directories are skipped explicitly;
 *  - at most `maxFiles` media candidates are indexed; exceeding it truncates the
 *    scan and reports a warning instead of hanging the preview.
 */
async function scanMediaRoots(
  options: ScanMediaOptions,
): Promise<{ index: Map<string, string[]>; scan: LegacyMediaScanInfo }> {
  const started = Date.now();
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_SCAN_FILES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH;
  const index = new Map<string, string[]>();
  const skippedDirNames = new Set<string>();
  const mediaRoots: string[] = [];
  const skippedRoots: string[] = [];

  for (const candidate of [options.mediaDir, ...(options.derivedRoots ?? [])]) {
    const resolved = path.resolve(candidate);
    if (mediaRoots.includes(resolved) || skippedRoots.includes(resolved)) continue;
    let info;
    try {
      info = await stat(resolved);
    } catch {
      skippedRoots.push(resolved);
      continue;
    }
    if (!info.isDirectory()) {
      skippedRoots.push(resolved);
      continue;
    }
    mediaRoots.push(resolved);
  }
  if (skippedRoots.includes(path.resolve(options.mediaDir)) && !mediaRoots.includes(path.resolve(options.mediaDir))) {
    options.warnings.push(
      `媒体目录不存在或不可读，旧视频无法核对: ${options.mediaDir}（可先用 dir 指定旧项目目录）`,
    );
  }

  let filesSeen = 0;
  let truncated = false;

  async function walk(dir: string, depth: number): Promise<void> {
    if (truncated || depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const name = entry.name;
      const absolute = path.join(dir, name);
      if (ALWAYS_SKIP_DIRS.has(name)) {
        skippedDirNames.add(name);
        continue;
      }
      if (name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (REPO_SKIP_DIRS.has(name)) {
          skippedDirNames.add(name);
          continue;
        }
        await walk(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
      if (filesSeen >= maxFiles) {
        truncated = true;
        return;
      }
      filesSeen += 1;
      const key = name.toLowerCase();
      const list = index.get(key) ?? [];
      list.push(absolute);
      index.set(key, list);
    }
  }

  for (const root of mediaRoots) {
    if (truncated) break;
    await walk(root, 0);
  }

  if (truncated) {
    options.warnings.push(
      `媒体目录扫描达到上限 ${maxFiles} 个媒体文件，结果可能不完整；请用 dir 指定明确的旧项目/媒体目录，或整理媒体卷后重试`,
    );
  }
  if (mediaRoots.length === 0) {
    options.warnings.push(
      `没有可扫描的媒体根目录（已尝试: ${[options.mediaDir, ...(options.derivedRoots ?? [])].join(', ')}）`,
    );
  }

  const scan: LegacyMediaScanInfo = {
    mediaRoots: mediaRoots.map(displayRoot),
    derivedRoots: (options.derivedRoots ?? []).map((root) => displayRoot(path.resolve(root))),
    skippedRoots: skippedRoots.map(displayRoot),
    filesSeen,
    maxFiles,
    truncated,
    skippedDirNames: [...skippedDirNames].sort(),
    durationMs: Date.now() - started,
  };
  return { index, scan };
}

/**
 * UNC / `//host/share` paths are never probed. On Windows a stat() against an
 * unreachable NAS host blocks for the SMB timeout (minutes), which is exactly
 * the "preview keeps loading" failure mode. Old files are resolved through the
 * current media volume by basename instead.
 */
function isNetworkPath(raw: string): boolean {
  return /^[\\/]{2}/.test(raw.trim());
}

async function resolveLegacyFile(
  legacyPath: string,
  title: string | null,
  mediaDir: string,
  index: Map<string, string[]>,
): Promise<string | null> {
  const basename = basenameOfLegacyPath(legacyPath);
  if (!basename) return null;
  const candidates: string[] = [];
  const literal = legacyPath.trim();
  if (literal && !isNetworkPath(literal)) {
    candidates.push(literal);
    candidates.push(toPosixPath(literal));
  }
  candidates.push(path.join(mediaDir, basename));
  if (title) candidates.push(path.join(mediaDir, title, basename));
  const indexed = index.get(basename.toLowerCase());
  if (indexed) candidates.push(...indexed);
  const checked = new Set<string>();
  for (const candidate of candidates) {
    if (isNetworkPath(candidate)) continue;
    const normalized = path.resolve(candidate);
    if (checked.has(normalized)) continue;
    checked.add(normalized);
    try {
      const info = await stat(normalized);
      if (info.isFile()) return normalized;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

async function sha256FileOf(target: string): Promise<string> {
  // Streaming hash: a 1 GB legacy episode must not be read into memory.
  return sha256File(target);
}

function buildIdempotencyKey(dir: string, files: LegacyFileFingerprint[]): string {
  const normalized = path.resolve(dir);
  const payload = files
    .map((file) => `${file.name}:${file.sha256 ?? 'missing'}`)
    .sort()
    .join('|');
  return createHash('sha256').update(`legacy-import:${normalized}:${payload}`).digest('hex');
}

function emptySummary(): ImportSummary {
  return {
    sources: 0,
    dramas: 0,
    episodes: 0,
    subscriptions: 0,
    mediaClaimed: 0,
    mediaExisting: 0,
    mediaNeedsReview: 0,
    conflicts: 0,
    warnings: 0,
  };
}

async function readLegacyFile(
  dir: string,
  name: string,
  warnings: string[],
  conflicts: LegacyConflict[],
): Promise<{ fingerprint: LegacyFileFingerprint; doc: Record<string, unknown> | null }> {
  const target = path.join(dir, name);
  try {
    const info = await stat(target);
    if (!info.isFile()) {
      warnings.push(`${name} 不是普通文件，已跳过`);
      return { fingerprint: { name, present: false, bytes: null, sha256: null }, doc: null };
    }
    const raw = await readFile(target);
    const fingerprint: LegacyFileFingerprint = {
      name,
      present: true,
      bytes: raw.length,
      sha256: createHash('sha256').update(raw).digest('hex'),
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      conflicts.push({
        legacyKey: name,
        kind: 'json',
        message: `${name} 解析失败，已按无记录继续: ${(error as Error).message}`,
      });
      warnings.push(`${name} 不是合法 JSON，未导入该文件的记录`);
      return { fingerprint, doc: null };
    }
    const record = asRecord(parsed);
    if (!record && !Array.isArray(parsed)) {
      conflicts.push({ legacyKey: name, kind: 'json', message: `${name} 顶层结构不是对象或数组` });
      return { fingerprint, doc: null };
    }
    return { fingerprint, doc: record ?? { entries: parsed } };
  } catch {
    warnings.push(`未找到 ${name}，按无记录继续`);
    return { fingerprint: { name, present: false, bytes: null, sha256: null }, doc: null };
  }
}

export async function buildLegacyPlan(options: {
  dir: string;
  mediaDir: string;
  scanLimits?: LegacyScanLimits;
}): Promise<LegacyPlan> {
  const dir = path.resolve(options.dir);
  let dirInfo;
  try {
    dirInfo = await stat(dir);
  } catch {
    throw errors.badRequest(`旧项目目录不存在: ${dir}`);
  }
  if (!dirInfo.isDirectory()) throw errors.badRequest(`旧项目目录不是目录: ${dir}`);

  const warnings: string[] = [];
  const conflicts: LegacyConflict[] = [];
  const legacyFiles: LegacyFileFingerprint[] = [];
  const docs: Record<string, Record<string, unknown> | null> = {};

  for (const name of LEGACY_FILE_NAMES) {
    const read = await readLegacyFile(dir, name, warnings, conflicts);
    legacyFiles.push(read.fingerprint);
    docs[name] = read.doc;
  }
  if (!legacyFiles.some((file) => file.present)) {
    throw errors.unprocessable(`目录中没有可识别的旧项目数据文件: ${dir}`, {
      expected: [...LEGACY_FILE_NAMES],
    });
  }

  const config = parseLegacyConfig(docs['config.json'] ?? null, docs['episodes.json'] ?? null);
  if (!config.title) {
    warnings.push('旧配置缺少剧名 title，导入时将使用占位标题');
  }
  if (!config.channel) {
    warnings.push('旧配置缺少频道 channel，来源记录无法建立，订阅将跳过');
  }
  const sourceTitle = config.channel ?? '未知来源';
  const sourceKey = config.channel ? config.channel.replace(/^@/, '') : 'legacy-unknown';
  const dramaTitle = config.title ?? config.query?.replace(/^#+/, '') ?? '未命名旧剧集';

  const sources: LegacySourcePlan[] = [];
  if (config.channel) {
    sources.push({
      legacyKey: config.channel,
      channelKey: sourceKey,
      title: sourceTitle,
      username: sourceKey,
      note: '旧项目频道键直接映射为来源稳定标识',
    });
  }

  const includeKeywords: string[] = [];
  if (config.query) includeKeywords.push(config.query);
  if (includeKeywords.length === 0) includeKeywords.push(dramaTitle);
  const aliases = new Set<string>();
  for (const candidate of [dramaTitle, config.query?.replace(/^#+/, '')]) {
    if (candidate && candidate !== dramaTitle) aliases.add(candidate);
  }
  const dramas: LegacyDramaPlan[] = [
    {
      title: dramaTitle,
      aliases: [...aliases],
      year: null,
      totalEpisodes: null,
      qualityPref: normalizeQuality(config.quality),
      includeKeywords,
      legacyQuery: config.query,
      note:
        '旧项目未记录年份与总集数，导入不编造这些字段；订阅默认未启用，需人工确认后再开启',
    },
  ];

  const episodeSources = parseEpisodeSources(docs['episodes.json'] ?? null, config, conflicts, warnings);
  const stateEntries = parseCompletedEntries(docs['state.json'] ?? null, 'state', conflicts, warnings);
  const archiveEntries = parseCompletedEntries(
    docs['archive-state.json'] ?? null,
    'archive-state',
    conflicts,
    warnings,
  );

  const aggregates = new Map<number, EpisodeAggregate>();
  const ensureAggregate = (episode: number): EpisodeAggregate => {
    const existing = aggregates.get(episode);
    if (existing) return existing;
    const created: EpisodeAggregate = { episode, source: null, state: null, archive: null, issues: [] };
    aggregates.set(episode, created);
    return created;
  };
  for (const [episode, source] of episodeSources) ensureAggregate(episode).source = source;
  for (const [episode, entry] of stateEntries) ensureAggregate(episode).state = entry;
  for (const [episode, entry] of archiveEntries) ensureAggregate(episode).archive = entry;

  const derivedRoots = deriveLegacyMediaRoots(
    config,
    aggregates.values(),
    options.mediaDir,
    warnings,
  );
  const scanned = await scanMediaRoots({
    mediaDir: options.mediaDir,
    derivedRoots,
    warnings,
    maxFiles: options.scanLimits?.maxFiles,
    maxDepth: options.scanLimits?.maxDepth,
  });
  const mediaIndex = scanned.index;
  const scan = scanned.scan;
  const media: LegacyMediaPlan[] = [];
  const episodes: LegacyEpisodePlan[] = [];

  for (const episode of [...aggregates.values()].sort((a, b) => a.episode - b.episode)) {
    const declaredFilename = episode.state?.filename ?? episode.archive?.filename ?? null;
    const completed = episode.state ?? episode.archive ?? null;
    const issues = episode.issues;

    // Cross-file consistency checks: a mismatch must not be claimed as done.
    if (episode.state && episode.archive) {
      const stateBase = episode.state.filename ? basenameOfLegacyPath(episode.state.filename) : null;
      const archiveBase = episode.archive.filename
        ? basenameOfLegacyPath(episode.archive.filename)
        : null;
      if (stateBase && archiveBase && stateBase !== archiveBase) {
        issues.push('state.json 与 archive-state.json 的文件名不一致');
      }
      if (
        episode.state.size !== null &&
        episode.archive.size !== null &&
        episode.state.size !== episode.archive.size
      ) {
        issues.push('state.json 与 archive-state.json 的大小记录不一致');
      }
      if (
        episode.state.sha256 !== null &&
        episode.archive.sha256 !== null &&
        episode.state.sha256 !== episode.archive.sha256
      ) {
        issues.push('state.json 与 archive-state.json 的 SHA-256 记录不一致');
      }
    }
    const declaredSize = episode.archive?.size ?? episode.state?.size ?? episode.source?.size ?? null;
    if (
      episode.source?.size !== null &&
      episode.source?.size !== undefined &&
      declaredSize !== null &&
      episode.source.size !== declaredSize
    ) {
      issues.push('episodes.json 的声明大小与完成记录不一致');
    }
    const declaredSha = episode.archive?.sha256 ?? episode.state?.sha256 ?? null;

    let mediaPlan: LegacyMediaPlan | null = null;
    if (completed || declaredFilename) {
      const legacyPath = declaredFilename ?? '';
      const quality = episode.source?.quality ?? normalizeQuality(config.quality);
      const archivedAt = episode.archive?.archivedAt ?? episode.state?.archivedAt ?? null;
      let decision: LegacyDecision = 'review';
      let reason = '';
      let resolvedPath: string | null = null;
      let actualSize: number | null = null;
      let actualSha: string | null = null;
      let verified = false;

      if (!legacyPath) {
        reason = '完成记录缺少文件路径，无法核对实际文件';
      } else {
        resolvedPath = await resolveLegacyFile(legacyPath, dramaTitle, options.mediaDir, mediaIndex);
        if (!resolvedPath) {
          reason = '旧记录指向的文件不存在（未移动旧文件，需人工核对 NAS 路径映射）';
        } else {
          const info = await stat(resolvedPath);
          actualSize = info.size;
          if (declaredSize !== null && actualSize !== declaredSize) {
            issues.push(`实际文件大小(${actualSize})与旧记录(${declaredSize})不一致`);
            reason = '实际文件大小与旧记录不一致';
          } else if (!declaredSha) {
            reason = '文件大小一致但缺少可信 SHA-256 记录，未认领为已入库（待核对）';
          } else {
            actualSha = await sha256FileOf(resolvedPath);
            if (actualSha !== declaredSha) {
              issues.push('实际文件 SHA-256 与旧记录不一致');
              reason = '实际文件哈希与旧记录不一致';
            } else if (issues.length > 0) {
              reason = `存在待核对的冲突: ${issues.join('；')}`;
            } else {
              decision = 'claim';
              verified = true;
              reason = '文件存在、大小与可信 SHA-256 全部一致，认领为已入库';
            }
          }
        }
      }
      if (issues.length > 0 && decision !== 'claim') {
        reason = reason || `存在待核对的冲突: ${issues.join('；')}`;
      }
      if (resolvedPath && decision === 'claim' && issues.length > 0) {
        decision = 'review';
        verified = false;
        reason = `存在待核对的冲突: ${issues.join('；')}`;
      }
      const relativePath = resolvedPath
        ? path.relative(options.mediaDir, resolvedPath).split(path.sep).join('/')
        : null;
      const insideMediaDir =
        resolvedPath !== null && relativePath !== null && !relativePath.startsWith('..');

      mediaPlan = {
        legacyPath,
        resolvedPath,
        relativePath: insideMediaDir ? relativePath : null,
        size: actualSize ?? declaredSize,
        sha256: actualSha ?? declaredSha,
        declaredSha256: declaredSha,
        declaredSize,
        verified,
        decision,
        reason,
        season: 1,
        episode: episode.episode,
        quality,
        archivedAt,
      };
      media.push(mediaPlan);
      if (resolvedPath && !insideMediaDir) {
        warnings.push(
          `第 ${episode.episode} 集文件不在当前媒体目录下，将按绝对路径记录: ${resolvedPath}`,
        );
      }
      for (const issue of issues) {
        conflicts.push({
          legacyKey: legacyPath || `episode:${episode.episode}`,
          kind: 'media',
          message: `第 ${episode.episode} 集: ${issue}`,
        });
      }
      if (!resolvedPath && issues.length === 0 && !legacyPath) {
        conflicts.push({
          legacyKey: `episode:${episode.episode}`,
          kind: 'media',
          message: `第 ${episode.episode} 集完成记录缺少文件路径`,
        });
      }
      if (!resolvedPath && legacyPath) {
        conflicts.push({
          legacyKey: legacyPath,
          kind: 'media',
          message: `第 ${episode.episode} 集: 旧记录指向的文件不存在 (${basenameOfLegacyPath(legacyPath)})，保留为待核对`,
        });
      }
    }

    episodes.push({
      season: 1,
      episode: episode.episode,
      title: null,
      messageLink: episode.source?.messageLink ?? episode.state?.messageUrl ?? null,
      documentId: episode.source?.documentId ?? completed?.documentId ?? null,
      media: mediaPlan,
    });
  }

  if (sources.length === 0) {
    warnings.push('未建立来源记录（旧配置缺少频道），后续订阅需人工补建');
  }
  warnings.push(
    '旧 JSON 与旧视频均按只读方式核对，导入不会移动、改名或删除旧文件；Windows/UNC 路径需由新的媒体卷挂载覆盖',
  );

  const summary = summarizePlan(media, conflicts, warnings);
  return {
    dir,
    mediaDir: path.resolve(options.mediaDir),
    idempotencyKey: buildIdempotencyKey(dir, legacyFiles),
    legacyFiles,
    sources,
    dramas,
    episodes,
    media,
    conflicts,
    warnings,
    summary,
    scan,
  };
}

function summarizePlan(
  media: LegacyMediaPlan[],
  conflicts: LegacyConflict[],
  warnings: string[],
): ImportSummary {
  const summary = emptySummary();
  summary.mediaClaimed = media.filter((item) => item.decision === 'claim').length;
  summary.mediaNeedsReview = media.filter((item) => item.decision === 'review').length;
  summary.conflicts = conflicts.length;
  summary.warnings = warnings.length;
  return summary;
}

export function toLegacyPreview(plan: LegacyPlan): LegacyPreview {
  return {
    dryRun: true,
    dir: plan.dir,
    mediaDir: plan.mediaDir,
    idempotencyKey: plan.idempotencyKey,
    legacyFiles: plan.legacyFiles,
    sources: plan.sources,
    dramas: plan.dramas,
    media: plan.media.map((item) => ({
      path: item.resolvedPath ?? item.legacyPath,
      legacyPath: item.legacyPath,
      size: item.size,
      sha256: item.sha256,
      verified: item.verified,
      decision: item.decision,
      reason: item.reason,
      season: item.season,
      episode: item.episode,
      quality: item.quality,
    })),
    conflicts: plan.conflicts,
    warnings: plan.warnings,
    summary: {
      ...plan.summary,
      sources: plan.sources.length,
      dramas: plan.dramas.length,
      episodes: plan.episodes.length,
      subscriptions: plan.sources.length > 0 ? 1 : 0,
    },
    scan: plan.scan,
  };
}

interface BatchRow {
  id: number;
  idempotency_key: string;
  state: string;
  source_dir: string;
  dry_run: number;
  summary_json: string;
  created_at: string;
  finished_at: string | null;
}

function batchSummaryPayload(plan: LegacyPlan, summary: ImportSummary): string {
  return JSON.stringify({
    summary,
    conflicts: plan.conflicts,
    warnings: plan.warnings,
    legacyFiles: plan.legacyFiles,
  });
}

function applyPlan(plan: LegacyPlan, batchId: number): ImportMappingDTO[] {
  const db = getDb();
  const now = nowIso();
  const mappings: ImportMappingDTO[] = [];
  const settings = getSettings();

  const upsertMapping = (mapping: ImportMappingDTO): void => {
    db.prepare(
      `INSERT INTO import_mappings (batch_id, kind, legacy_key, new_id, decision, note)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(batch_id, kind, legacy_key)
       DO UPDATE SET new_id = excluded.new_id, decision = excluded.decision, note = excluded.note`,
    ).run(
      batchId,
      mapping.kind,
      mapping.legacyKey,
      mapping.newId,
      mapping.decision,
      mapping.note,
    );
    mappings.push(mapping);
  };

  let sourceId: number | null = null;
  for (const source of plan.sources) {
    const existing = db
      .prepare('SELECT id FROM sources WHERE channel_key = ?')
      .get(source.channelKey) as { id: number } | undefined;
    if (existing) {
      sourceId = Number(existing.id);
      upsertMapping({
        kind: 'source',
        legacyKey: source.legacyKey,
        newId: String(sourceId),
        decision: 'existing',
        note: source.note,
      });
    } else {
      const result = db
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, 'unknown', NULL, NULL, ?, ?)`,
        )
        .run(source.channelKey, source.title, source.username, now, now);
      sourceId = Number(result.lastInsertRowid);
      upsertMapping({
        kind: 'source',
        legacyKey: source.legacyKey,
        newId: String(sourceId),
        decision: 'created',
        note: `${source.note}；健康状态保持 unknown，需完成 Telegram 授权后重新验证`,
      });
    }
  }

  let dramaId: number | null = null;
  for (const drama of plan.dramas) {
    const existing = db
      .prepare('SELECT id FROM dramas WHERE title = ? ORDER BY id LIMIT 1')
      .get(drama.title) as { id: number } | undefined;
    if (existing) {
      dramaId = Number(existing.id);
      if (drama.aliases.length > 0) {
        const current = dramaAliases(dramaId);
        const merged = [...new Set([...current, ...drama.aliases])];
        if (merged.length !== current.length) {
          replaceDramaAliases(dramaId, merged);
          db.prepare('UPDATE dramas SET updated_at = ? WHERE id = ?').run(now, dramaId);
        }
      }
      upsertMapping({
        kind: 'drama',
        legacyKey: drama.title,
        newId: String(dramaId),
        decision: 'existing',
        note: drama.note,
      });
    } else {
      const result = db
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, poster_url, notes, created_at, updated_at)
           VALUES (?, ?, ?, 'watching', NULL, ?, ?, ?)`,
        )
        .run(
          drama.title,
          drama.year,
          drama.totalEpisodes,
          `由旧项目导入（${plan.dir}）`,
          now,
          now,
        );
      dramaId = Number(result.lastInsertRowid);
      replaceDramaAliases(dramaId, drama.aliases);
      upsertMapping({
        kind: 'drama',
        legacyKey: drama.title,
        newId: String(dramaId),
        decision: 'created',
        note: drama.note,
      });
    }
    db.prepare(
      `INSERT INTO seasons (drama_id, number) VALUES (?, 1)
       ON CONFLICT(drama_id, number) DO NOTHING`,
    ).run(dramaId);
  }

  const episodeIds = new Map<number, number>();
  if (dramaId !== null) {
    for (const episode of plan.episodes) {
      db.prepare(
        `INSERT INTO episodes (drama_id, season_number, episode_number, title)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(drama_id, season_number, episode_number) DO NOTHING`,
      ).run(dramaId, episode.season, episode.episode, episode.title);
      const row = db
        .prepare(
          'SELECT id FROM episodes WHERE drama_id = ? AND season_number = ? AND episode_number = ?',
        )
        .get(dramaId, episode.season, episode.episode) as { id: number } | undefined;
      if (!row) continue;
      const episodeId = Number(row.id);
      episodeIds.set(episode.episode, episodeId);
      upsertMapping({
        kind: 'episode',
        legacyKey: `S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')}`,
        newId: String(episodeId),
        decision: 'created',
        note: episode.messageLink ? `旧消息: ${episode.messageLink}` : null,
      });
    }

    if (sourceId !== null) {
      for (const drama of plan.dramas) {
        const inserted = db
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                created_at, updated_at)
             VALUES (?, ?, ?, 1, 3600, ?, 0, 1, NULL, NULL, ?, ?)
             ON CONFLICT(drama_id, source_id) DO NOTHING`,
          )
          .run(dramaId, sourceId, drama.qualityPref, settings.timezone, now, now);
        const row = db
          .prepare('SELECT id FROM subscriptions WHERE drama_id = ? AND source_id = ?')
          .get(dramaId, sourceId) as { id: number } | undefined;
        if (row) {
          // Imported rules land in the child tables only; the row is created
          // disabled so an operator reviews the keywords before enabling it.
          if (Number(inserted.changes) > 0) {
            replaceSubscriptionKeywords(Number(row.id), 'include', drama.includeKeywords);
            replaceSubscriptionKeywords(Number(row.id), 'exclude', []);
          }
          upsertMapping({
            kind: 'subscription',
            legacyKey: `${drama.title}::${sourceKeyOf(plan)}`,
            newId: String(row.id),
            decision: 'created',
            note: `包含词 ${JSON.stringify(drama.includeKeywords)}；默认未启用（enabled=0），需人工确认规则后开启`,
          });
        }
      }
    }
  }

  const mediaRoot = plan.mediaDir;
  for (const item of plan.media) {
    const legacyKey = item.legacyPath || `episode:${item.episode}`;
    if (item.decision !== 'claim' || !item.resolvedPath || !item.sha256 || dramaId === null) {
      upsertMapping({
        kind: 'media',
        legacyKey,
        newId: null,
        decision: 'needs_review',
        note: item.reason,
      });
      continue;
    }
    const episodeId = episodeIds.get(item.episode);
    if (!episodeId) {
      upsertMapping({
        kind: 'media',
        legacyKey,
        newId: null,
        decision: 'needs_review',
        note: '找不到对应集记录，未写入库存',
      });
      continue;
    }
    const existing = db
      .prepare('SELECT id FROM media_files WHERE path = ?')
      .get(item.resolvedPath) as { id: number } | undefined;
    if (existing) {
      upsertMapping({
        kind: 'media',
        legacyKey,
        newId: String(existing.id),
        decision: 'existing',
        note: '库存已存在同路径文件记录，未重复写入',
      });
      continue;
    }
    const archivedAt = item.archivedAt ?? now;
    const result = db
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, ?)`,
      )
      .run(
        dramaId,
        episodeId,
        item.quality,
        item.resolvedPath,
        item.size ?? 0,
        item.sha256,
        archivedAt,
        now,
      );
    upsertMapping({
      kind: 'media',
      legacyKey,
      newId: String(result.lastInsertRowid),
      decision: 'claimed',
      note: `哈希核对通过（旧记录可信 SHA-256）；文件保持原位置，未复制未改名（媒体根 ${mediaRoot}）`,
    });
  }

  // Path mapping records: Windows/UNC → new logical roots (never moved on disk).
  upsertMapping({
    kind: 'path',
    legacyKey: 'mediaDir',
    newId: plan.mediaDir,
    decision: 'mapped',
    note: '旧 NAS/下载路径按文件名映射到新媒体卷；旧视频保持原位，未复制未改名',
  });
  return mappings;
}

function sourceKeyOf(plan: LegacyPlan): string {
  const source = plan.sources[0];
  return source ? source.channelKey : 'legacy-unknown';
}

function storedBatchResult(
  row: BatchRow,
  plan: LegacyPlan,
): LegacyImportResult {
  let summary = plan.summary;
  let conflicts = plan.conflicts;
  let warnings = plan.warnings;
  try {
    const parsed = JSON.parse(row.summary_json) as {
      summary?: ImportSummary;
      conflicts?: LegacyConflict[];
      warnings?: string[];
    };
    if (parsed.summary) summary = parsed.summary;
    if (Array.isArray(parsed.conflicts)) conflicts = parsed.conflicts;
    if (Array.isArray(parsed.warnings)) warnings = parsed.warnings;
  } catch {
    /* keep freshly computed values */
  }
  return {
    dryRun: false,
    batchId: Number(row.id),
    duplicate: true,
    summary,
    mappings: listBatchMappings(Number(row.id)),
    conflicts,
    warnings,
    legacyFiles: plan.legacyFiles,
  };
}

export async function runLegacyImport(
  options: RunLegacyImportOptions,
): Promise<LegacyPreview | LegacyImportResult> {
  const dir = path.resolve(options.dir ?? defaultLegacyDir());
  const mediaDir = path.resolve(options.mediaDir ?? currentMediaDir());
  const plan = await buildLegacyPlan({ dir, mediaDir, ...(options.scanLimits ? { scanLimits: options.scanLimits } : {}) });

  if (options.dryRun) {
    return toLegacyPreview(plan);
  }
  if (options.confirm !== true) {
    throw errors.badRequest('正式导入需要显式传入 confirm:true（可先用 dryRun:true 预览）');
  }

  const db = getDb();
  const existing = db
    .prepare('SELECT * FROM import_batches WHERE idempotency_key = ?')
    .get(plan.idempotencyKey) as BatchRow | undefined;
  if (existing && existing.state === 'completed') {
    return storedBatchResult(existing, plan);
  }

  let batchId: number;
  if (existing) {
    batchId = Number(existing.id);
    db.prepare('UPDATE import_batches SET state = ?, dry_run = 0, source_dir = ? WHERE id = ?').run(
      'running',
      plan.dir,
      batchId,
    );
  } else {
    const inserted = db
      .prepare(
        `INSERT INTO import_batches (idempotency_key, state, source_dir, dry_run, summary_json, created_at, finished_at)
         VALUES (?, 'running', ?, 0, '{}', ?, NULL)`,
      )
      .run(plan.idempotencyKey, plan.dir, nowIso());
    batchId = Number(inserted.lastInsertRowid);
  }

  let mappings: ImportMappingDTO[];
  let summary = plan.summary;
  try {
    mappings = transaction(() => applyPlan(plan, batchId));
    summary = {
      ...plan.summary,
      sources: plan.sources.length,
      dramas: plan.dramas.length,
      episodes: plan.episodes.length,
      subscriptions: plan.sources.length > 0 ? 1 : 0,
      mediaExisting: mappings.filter(
        (mapping) => mapping.kind === 'media' && mapping.decision === 'existing',
      ).length,
    };
    db.prepare(
      'UPDATE import_batches SET state = ?, summary_json = ?, finished_at = ? WHERE id = ?',
    ).run('completed', batchSummaryPayload(plan, summary), nowIso(), batchId);
  } catch (error) {
    try {
      db.prepare('UPDATE import_batches SET state = ?, summary_json = ?, finished_at = ? WHERE id = ?').run(
        'failed',
        JSON.stringify({ error: (error as Error).message }),
        nowIso(),
        batchId,
      );
    } catch {
      /* best effort */
    }
    throw error;
  }

  recordEvent({
    severity: 'info',
    category: 'import',
    refType: 'import_batch',
    refId: batchId,
    message: `旧项目导入完成：认领 ${summary.mediaClaimed} 个文件、待核对 ${summary.mediaNeedsReview} 项、冲突 ${summary.conflicts} 项`,
    data: { dir: plan.dir, summary },
  });

  return {
    dryRun: false,
    batchId,
    duplicate: false,
    summary,
    mappings,
    conflicts: plan.conflicts,
    warnings: plan.warnings,
    legacyFiles: plan.legacyFiles,
  };
}

function listBatchMappings(batchId: number): ImportMappingDTO[] {
  const rows = getDb()
    .prepare(
      'SELECT kind, legacy_key, new_id, decision, note FROM import_mappings WHERE batch_id = ? ORDER BY id',
    )
    .all(batchId) as {
    kind: string;
    legacy_key: string;
    new_id: string | null;
    decision: string;
    note: string | null;
  }[];
  return rows.map((row) => ({
    kind: row.kind,
    legacyKey: row.legacy_key,
    newId: row.new_id,
    decision: row.decision,
    note: row.note,
  }));
}

export function listImportBatches(): ImportBatchDTO[] {
  const rows = getDb()
    .prepare('SELECT * FROM import_batches ORDER BY id DESC LIMIT 50')
    .all() as unknown as BatchRow[];
  return rows.map((row) => {
    let summary: ImportSummary | null = null;
    let conflicts: LegacyConflict[] = [];
    let warnings: string[] = [];
    try {
      const parsed = JSON.parse(row.summary_json) as {
        summary?: ImportSummary;
        conflicts?: LegacyConflict[];
        warnings?: string[];
      };
      summary = parsed.summary ?? null;
      conflicts = Array.isArray(parsed.conflicts) ? parsed.conflicts : [];
      warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
    } catch {
      summary = null;
    }
    return {
      id: Number(row.id),
      state: row.state,
      sourceDir: row.source_dir,
      dryRun: Number(row.dry_run) === 1,
      summary,
      conflicts,
      warnings,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  });
}

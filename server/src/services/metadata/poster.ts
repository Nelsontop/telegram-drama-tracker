/**
 * Poster localisation (task-24, report §2.6/§5).
 *
 * Every provider poster is downloaded server-side into `<dataDir>/posters/` using
 * content addressing (`<sha256>.<ext>`), because douban returns 418 without a
 * Referer and bangumi/wikipedia images are not reachable from the browser.
 * Validation: content-type + magic bytes + size ceiling; a failed poster never
 * blocks the episode-count write.
 */

import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getDb } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import { getMetadataDeps } from './deps.ts';
import {
  POSTER_MAX_BYTES,
  POSTER_TIMEOUT_MS,
  type PosterAsset,
  type PosterMimeType,
} from './types.ts';

export const POSTERS_DIR_NAME = 'posters';
const LEGACY_INDEX_NAME = 'index.json';
const POSTER_EXTS = new Set(['jpg', 'png', 'webp']);

interface LegacyPosterManifestEntry {
  sha256: string;
  ext: 'jpg' | 'png' | 'webp';
  mimeType: PosterMimeType;
  bytes: number;
  sourceUrl: string;
  updatedAt: string;
}

interface LegacyPosterManifest {
  byDramaId: Record<string, LegacyPosterManifestEntry>;
}

export function postersDir(dataDir: string): string {
  return path.join(dataDir, POSTERS_DIR_NAME);
}

function legacyIndexPath(dataDir: string): string {
  return path.join(postersDir(dataDir), LEGACY_INDEX_NAME);
}

function posterLocalPath(sha256: string, ext: string): string {
  return `${POSTERS_DIR_NAME}/${sha256}.${ext}`;
}

function extForAsset(asset: PosterAsset): 'jpg' | 'png' | 'webp' {
  if (asset.localPath.endsWith('.png')) return 'png';
  if (asset.localPath.endsWith('.webp')) return 'webp';
  return 'jpg';
}

function mimeForExt(ext: string): PosterMimeType {
  return ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
}

function upsertPosterAsset(row: {
  dramaId: number;
  sha256: string;
  ext: string;
  mimeType: string;
  bytes: number;
  sourceUrl: string;
  updatedAt: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO poster_assets
         (drama_id, sha256, ext, mime_type, bytes, source_url, local_path, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(drama_id) DO UPDATE SET
         sha256 = excluded.sha256,
         ext = excluded.ext,
         mime_type = excluded.mime_type,
         bytes = excluded.bytes,
         source_url = excluded.source_url,
         local_path = excluded.local_path,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.dramaId,
      row.sha256,
      row.ext,
      row.mimeType,
      row.bytes,
      row.sourceUrl,
      posterLocalPath(row.sha256, row.ext),
      row.updatedAt,
    );
}

function sniffImageMime(body: Buffer): { mimeType: PosterMimeType; ext: 'jpg' | 'png' | 'webp' } | null {
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    body.length >= 8 &&
    body[0] === 0x89 &&
    body[1] === 0x50 &&
    body[2] === 0x4e &&
    body[3] === 0x47
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (
    body.length >= 12 &&
    body.toString('ascii', 0, 4) === 'RIFF' &&
    body.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

export interface StorePosterInput {
  sourceUrl: string;
  referer?: string;
  dataDir: string;
  deadlineMs?: number;
}

/** Downloads + validates a poster, returning a content-addressed asset or null. */
export async function storePoster(input: StorePosterInput): Promise<PosterAsset | null> {
  const deps = getMetadataDeps();
  if (!/^https?:\/\//i.test(input.sourceUrl)) return null;
  const timeoutMs = Math.max(
    500,
    Math.min(
      POSTER_TIMEOUT_MS,
      (input.deadlineMs ?? deps.now().getTime() + POSTER_TIMEOUT_MS) - deps.now().getTime(),
    ),
  );
  if (timeoutMs <= 500) return null;
  try {
    const response = await deps.fetcher({
      url: input.sourceUrl,
      headers: {
        ...(input.referer ? { referer: input.referer } : {}),
        accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
      },
      timeoutMs,
    });
    if (response.status !== 200) return null;
    const contentType = (response.headers['content-type'] ?? '').toLowerCase();
    const body = response.body;
    if (body.length === 0 || body.length > POSTER_MAX_BYTES) return null;
    const sniffed = sniffImageMime(body);
    if (!sniffed) return null;
    if (contentType !== '' && !contentType.startsWith('image/')) return null;
    // Content-type must agree with the magic bytes (downgrade attacks / HTML errors).
    if (contentType !== '' && !contentType.includes(sniffed.mimeType.split('/')[1] ?? '')) {
      if (!(sniffed.mimeType === 'image/jpeg' && contentType.includes('jpg'))) return null;
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    const fileName = `${sha256}.${sniffed.ext}`;
    const target = path.join(postersDir(input.dataDir), fileName);
    try {
      await stat(target);
    } catch {
      await mkdir(postersDir(input.dataDir), { recursive: true });
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, body);
      await rename(temp, target);
    }
    return {
      sourceUrl: input.sourceUrl,
      localPath: `${POSTERS_DIR_NAME}/${fileName}`,
      mimeType: sniffed.mimeType,
      bytes: body.length,
      sha256,
    };
  } catch {
    return null;
  }
}

/** Associate the local asset with a drama so `GET /api/dramas/:id/poster` can serve it. */
export async function linkPosterToDrama(
  _dataDir: string,
  dramaId: number,
  asset: PosterAsset,
): Promise<void> {
  const ext = extForAsset(asset);
  upsertPosterAsset({
    dramaId,
    sha256: asset.sha256,
    ext,
    mimeType: asset.mimeType,
    bytes: asset.bytes,
    sourceUrl: asset.sourceUrl,
    updatedAt: getMetadataDeps().now().toISOString(),
  });
}

export async function clearPosterForDrama(_dataDir: string, dramaId: number): Promise<void> {
  getDb().prepare('DELETE FROM poster_assets WHERE drama_id = ?').run(dramaId);
}

export interface LocalPosterFile {
  absolutePath: string;
  mimeType: PosterMimeType;
  bytes: number;
  sha256: string;
}

export async function getPosterForDrama(
  dataDir: string,
  dramaId: number,
): Promise<LocalPosterFile | null> {
  const row = getDb()
    .prepare('SELECT sha256, ext, mime_type, bytes FROM poster_assets WHERE drama_id = ?')
    .get(dramaId) as
    | { sha256: string; ext: string; mime_type: string; bytes: number }
    | undefined;
  if (!row) return null;
  const absolutePath = path.join(postersDir(dataDir), `${row.sha256}.${row.ext}`);
  try {
    const info = await stat(absolutePath);
    if (!info.isFile() || info.size !== Number(row.bytes)) return null;
  } catch {
    return null;
  }
  return {
    absolutePath,
    mimeType: row.mime_type as PosterMimeType,
    bytes: Number(row.bytes),
    sha256: row.sha256,
  };
}

/**
 * One-shot import of the legacy `posters/index.json` into `poster_assets`.
 *
 * The file is deleted only after a successful transaction; a malformed file or
 * a failed write keeps it in place and records a warning instead of blocking
 * startup (the poster route then simply reports "no poster").
 */
export async function migrateLegacyPosterIndex(dataDir: string): Promise<void> {
  const indexPath = legacyIndexPath(dataDir);
  let raw: string;
  try {
    raw = await readFile(indexPath, 'utf8');
  } catch {
    return;
  }
  const db = getDb();
  try {
    const parsed = JSON.parse(raw) as Partial<LegacyPosterManifest>;
    const byDramaId = parsed.byDramaId ?? {};
    const dramaExists = db.prepare('SELECT 1 AS ok FROM dramas WHERE id = ?');
    db.exec('BEGIN');
    try {
      for (const [key, value] of Object.entries(byDramaId)) {
        const dramaId = Number(key);
        if (!Number.isInteger(dramaId) || dramaId <= 0) continue;
        if (!dramaExists.get(dramaId)) continue;
        if (!value || typeof value !== 'object') continue;
        const sha256 = typeof value.sha256 === 'string' ? value.sha256 : '';
        if (!/^[0-9a-f]{64}$/.test(sha256)) continue;
        const ext = POSTER_EXTS.has(value.ext) ? value.ext : 'jpg';
        const bytes = Number(value.bytes);
        if (!Number.isFinite(bytes) || bytes < 0) continue;
        upsertPosterAsset({
          dramaId,
          sha256,
          ext,
          mimeType:
            typeof value.mimeType === 'string' && value.mimeType.startsWith('image/')
              ? value.mimeType
              : mimeForExt(ext),
          bytes,
          sourceUrl: typeof value.sourceUrl === 'string' ? value.sourceUrl : '',
          updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso(),
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    await unlink(indexPath);
  } catch (error) {
    recordEvent({
      severity: 'warning',
      category: 'metadata',
      message: `旧海报索引迁移失败，已保留 ${LEGACY_INDEX_NAME}：${(error as Error).message}`,
      data: { path: indexPath },
    });
  }
}

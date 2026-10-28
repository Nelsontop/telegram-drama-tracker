/**
 * Poster localisation (task-24, report §2.6/§5).
 *
 * Every provider poster is downloaded server-side into `<dataDir>/posters/` using
 * content addressing (`<sha256>.<ext>`), because douban returns 418 without a
 * Referer and bangumi/wikipedia images are not reachable from the browser.
 * Validation: content-type + magic bytes + size ceiling; a failed poster never
 * blocks the episode-count write.
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getMetadataDeps } from './deps.ts';
import {
  POSTER_MAX_BYTES,
  POSTER_TIMEOUT_MS,
  type PosterAsset,
  type PosterMimeType,
} from './types.ts';

export const POSTERS_DIR_NAME = 'posters';
const MANIFEST_NAME = 'index.json';

interface PosterManifestEntry {
  sha256: string;
  ext: 'jpg' | 'png' | 'webp';
  mimeType: PosterMimeType;
  bytes: number;
  sourceUrl: string;
  updatedAt: string;
}

interface PosterManifest {
  byDramaId: Record<string, PosterManifestEntry>;
}

export function postersDir(dataDir: string): string {
  return path.join(dataDir, POSTERS_DIR_NAME);
}

function manifestPath(dataDir: string): string {
  return path.join(postersDir(dataDir), MANIFEST_NAME);
}

async function readManifest(dataDir: string): Promise<PosterManifest> {
  try {
    const raw = await readFile(manifestPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PosterManifest>;
    return { byDramaId: parsed.byDramaId ?? {} };
  } catch {
    return { byDramaId: {} };
  }
}

async function writeManifest(dataDir: string, manifest: PosterManifest): Promise<void> {
  const dir = postersDir(dataDir);
  await mkdir(dir, { recursive: true });
  const temp = `${manifestPath(dataDir)}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await rename(temp, manifestPath(dataDir));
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
  dataDir: string,
  dramaId: number,
  asset: PosterAsset,
): Promise<void> {
  const manifest = await readManifest(dataDir);
  manifest.byDramaId[String(dramaId)] = {
    sha256: asset.sha256,
    ext: asset.localPath.endsWith('.png') ? 'png' : asset.localPath.endsWith('.webp') ? 'webp' : 'jpg',
    mimeType: asset.mimeType,
    bytes: asset.bytes,
    sourceUrl: asset.sourceUrl,
    updatedAt: getMetadataDeps().now().toISOString(),
  };
  await writeManifest(dataDir, manifest);
}

export async function clearPosterForDrama(dataDir: string, dramaId: number): Promise<void> {
  const manifest = await readManifest(dataDir);
  if (!(String(dramaId) in manifest.byDramaId)) return;
  delete manifest.byDramaId[String(dramaId)];
  await writeManifest(dataDir, manifest);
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
  const manifest = await readManifest(dataDir);
  const entry = manifest.byDramaId[String(dramaId)];
  if (!entry) return null;
  const absolutePath = path.join(postersDir(dataDir), `${entry.sha256}.${entry.ext}`);
  try {
    const info = await stat(absolutePath);
    if (!info.isFile() || info.size !== entry.bytes) return null;
  } catch {
    return null;
  }
  return {
    absolutePath,
    mimeType: entry.mimeType,
    bytes: entry.bytes,
    sha256: entry.sha256,
  };
}

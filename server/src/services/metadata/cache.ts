/**
 * Provider response cache + in-flight de-duplication (task-24, report §4/§5).
 *
 * - Success payloads live 30 days, failures 1 day (negative cache) so a captcha
 *   or timeout does not hammer the provider again.
 * - Concurrent requests for the same `provider:query` share one promise: the
 *   global queue is serial anyway, but manual refresh + creation can race.
 * - Only parsed payloads (JSON) are stored; raw HTML/Cookies are never persisted.
 */

import { all, get, run } from '../../db/index.ts';
import { nowIso, safeJsonParse } from '../../lib/util.ts';
import { getMetadataDeps } from './deps.ts';
import {
  METADATA_FAILURE_TTL_SECONDS,
  METADATA_SUCCESS_TTL_SECONDS,
  type MetadataProvider,
  type RawMetadataHit,
} from './types.ts';

export interface MetadataCachePayload {
  hit: RawMetadataHit | null;
  captcha: boolean;
  reason: string | null;
  /** True for negative results (kept 1 day only). */
  failed: boolean;
}

function normalizeQuery(query: string): string {
  return query.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function metadataQueryKey(provider: MetadataProvider, query: string): string {
  return `${provider}:${normalizeQuery(query)}`;
}

interface CacheRow {
  result_json: string;
  created_at: string;
  expires_at: string;
}

export function readMetadataCache(
  provider: MetadataProvider,
  query: string,
): MetadataCachePayload | null {
  const key = metadataQueryKey(provider, query);
  const row = get<CacheRow>(
    'SELECT result_json, created_at, expires_at FROM metadata_cache WHERE provider = ? AND query_key = ?',
    provider,
    key,
  );
  if (!row) return null;
  if (Date.parse(row.expires_at) <= getMetadataDeps().now().getTime()) return null;
  return safeJsonParse<MetadataCachePayload | null>(row.result_json, null);
}

export function writeMetadataCache(
  provider: MetadataProvider,
  query: string,
  payload: MetadataCachePayload,
): void {
  const now = getMetadataDeps().now();
  const ttlSeconds = payload.failed ? METADATA_FAILURE_TTL_SECONDS : METADATA_SUCCESS_TTL_SECONDS;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const key = metadataQueryKey(provider, query);
  run(
    `INSERT INTO metadata_cache (provider, query_key, result_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider, query_key) DO UPDATE SET
       result_json = excluded.result_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`,
    provider,
    key,
    JSON.stringify(payload),
    now.toISOString(),
    expiresAt,
  );
}

/** Drop rows whose TTL elapsed (called from the worker's idle maintenance tick). */
export function purgeExpiredMetadataCache(): number {
  const now = nowIso();
  const result = run('DELETE FROM metadata_cache WHERE expires_at <= ?', now);
  return result.changes;
}

export function clearMetadataCache(): void {
  run('DELETE FROM metadata_cache');
}

const inFlight = new Map<string, Promise<unknown>>();

/** Share one in-flight provider request for the same `provider:query`. */
export function withMetadataInFlight<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = task().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

export function resetMetadataInFlightForTests(): void {
  inFlight.clear();
}

export function metadataCacheRowCount(): number {
  return all<{ total: number }>('SELECT COUNT(*) AS total FROM metadata_cache')[0]?.total ?? 0;
}

/**
 * Build identity for health checks and the dev finalizer (Slice 3A).
 *
 * Preference order:
 *  1. `APP_BUILD_COMMIT` (explicit identity from the service unit / container)
 *  2. `git -C <repo> rev-parse HEAD` (the live checkout's current commit)
 *
 * A missing git binary, a non-repo directory or any failure returns `null`
 * instead of throwing: health endpoints must stay available even on a host
 * where the checkout metadata is not visible.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface BuildCommitOptions {
  /** Override the repository root (tests / tools); defaults to this checkout. */
  repoRoot?: string;
}

let cache = new Map<string, string | null>();

function defaultRepoRoot(): string {
  // server/src/services -> repository root
  return path.resolve(import.meta.dirname, '..', '..', '..');
}

function readGitHead(repoRoot: string): string | null {
  try {
    const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.error || result.status !== 0) return null;
    const sha = String(result.stdout ?? '').trim();
    return sha === '' ? null : sha;
  } catch {
    return null;
  }
}

/**
 * Current build commit. `APP_BUILD_COMMIT` is read on every call (so a unit
 * restart or a test can override it); the git fallback is cached per repo root
 * because it is a synchronous subprocess.
 */
export function getBuildCommit(options: BuildCommitOptions = {}): string | null {
  const fromEnv = String(process.env.APP_BUILD_COMMIT ?? '').trim();
  if (fromEnv !== '') return fromEnv;

  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot());
  if (cache.has(repoRoot)) return cache.get(repoRoot) ?? null;
  const value = readGitHead(repoRoot);
  cache.set(repoRoot, value);
  return value;
}

/** Test hook: forget the cached git lookup (env overrides are never cached). */
export function resetBuildInfoCacheForTests(): void {
  cache = new Map();
}

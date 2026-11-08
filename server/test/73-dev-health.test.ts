/**
 * Slice 3A — health identity + worker heartbeat.
 *
 * The finalizer decides "did the new build actually start?" from
 * `/api/health.build.commit`; the old-build fallback uses `startedAt`. These
 * tests pin both the env override and the cached git fallback (including the
 * "git is unavailable" path, which must not throw).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  getBuildCommit,
  resetBuildInfoCacheForTests,
} from '../src/services/build-info.ts';
import { createTestApp, waitFor } from '../src/testing/harness.ts';
import {
  getWorkerHeartbeat,
  registerTickHandler,
  resetWorkerHeartbeatForTests,
  runTickOnce,
  setWorkerHeartbeatIntervalForTests,
  startWorkerLoop,
  stopWorkerLoop,
} from '../src/workers/registry.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'health-test',
  GIT_AUTHOR_EMAIL: 'health-test@example.com',
  GIT_COMMITTER_NAME: 'health-test',
  GIT_COMMITTER_EMAIL: 'health-test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

async function createRepoWithCommit(): Promise<{ root: string; sha: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'build-info-'));
  git(root, 'init', '-b', 'main');
  await writeFile(path.join(root, 'README.md'), 'one\n', 'utf8');
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'one');
  return { root, sha: git(root, 'rev-parse', 'HEAD') };
}

test('health：返回 build.commit/startedAt 与 worker 心跳，ready 保持兼容', async () => {
  const previous = process.env.APP_BUILD_COMMIT;
  process.env.APP_BUILD_COMMIT = 'env-sha-73';
  resetBuildInfoCacheForTests();
  resetWorkerHeartbeatForTests();
  const t = await createTestApp();
  try {
    const health = await t.client.get('/api/health');
    assert.equal(health.status, 200);
    const body = health.body as {
      status: string;
      schemaVersion: string;
      startedAt: string;
      build: { commit: string | null; startedAt: string };
      worker: { lastTickAt: string | null };
    };
    assert.equal(body.status, 'ok');
    assert.equal(body.build.commit, 'env-sha-73');
    assert.equal(body.build.startedAt, body.startedAt);
    assert.equal(body.worker.lastTickAt, null);

    await runTickOnce();
    const afterTick = (await t.client.get('/api/health')).body as {
      worker: { lastTickAt: string | null };
    };
    assert.ok(afterTick.worker.lastTickAt);
    assert.ok(Number.isFinite(Date.parse(afterTick.worker.lastTickAt)));

    const ready = await t.client.get('/api/health/ready');
    assert.equal(ready.status, 200);
    const readyBody = ready.body as {
      status: string;
      schemaVersion: string;
      checks: { database: boolean; frontendBuilt: boolean; mediaVisible: boolean };
    };
    assert.match(readyBody.schemaVersion, /^\d+_.*\.sql$/);
    assert.equal(typeof readyBody.checks.database, 'boolean');
    assert.equal(typeof readyBody.checks.frontendBuilt, 'boolean');
    assert.equal(typeof readyBody.checks.mediaVisible, 'boolean');
  } finally {
    await t.close();
    if (previous === undefined) delete process.env.APP_BUILD_COMMIT;
    else process.env.APP_BUILD_COMMIT = previous;
    resetBuildInfoCacheForTests();
    resetWorkerHeartbeatForTests();
  }
});

test('build-info：APP_BUILD_COMMIT 优先，git 结果按 repo 缓存，reset 后重读', async () => {
  const repo = await createRepoWithCommit();
  const previous = process.env.APP_BUILD_COMMIT;
  try {
    process.env.APP_BUILD_COMMIT = 'explicit-sha';
    resetBuildInfoCacheForTests();
    assert.equal(getBuildCommit({ repoRoot: repo.root }), 'explicit-sha');

    delete process.env.APP_BUILD_COMMIT;
    resetBuildInfoCacheForTests();
    assert.equal(getBuildCommit({ repoRoot: repo.root }), repo.sha);

    await writeFile(path.join(repo.root, 'README.md'), 'two\n', 'utf8');
    git(repo.root, 'add', '-A');
    git(repo.root, 'commit', '-m', 'two');
    const secondSha = git(repo.root, 'rev-parse', 'HEAD');
    assert.notEqual(secondSha, repo.sha);

    // Cached: a new commit is invisible until the cache is reset.
    assert.equal(getBuildCommit({ repoRoot: repo.root }), repo.sha);
    resetBuildInfoCacheForTests();
    assert.equal(getBuildCommit({ repoRoot: repo.root }), secondSha);
  } finally {
    if (previous === undefined) delete process.env.APP_BUILD_COMMIT;
    else process.env.APP_BUILD_COMMIT = previous;
    resetBuildInfoCacheForTests();
    await rm(repo.root, { recursive: true, force: true });
  }
});

test('build-info：没有 git / 不是仓库时返回 null 且不抛错', async () => {
  const previousPath = process.env.PATH;
  const previousCommit = process.env.APP_BUILD_COMMIT;
  const root = await mkdtemp(path.join(tmpdir(), 'build-info-missing-'));
  try {
    delete process.env.APP_BUILD_COMMIT;
    resetBuildInfoCacheForTests();
    // A non-repository alone is enough to exercise the fallback failure path.
    assert.equal(getBuildCommit({ repoRoot: root }), null);

    // Also cover a missing git binary.
    resetBuildInfoCacheForTests();
    process.env.PATH = '/nonexistent-bin';
    assert.equal(getBuildCommit({ repoRoot: root }), null);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCommit === undefined) delete process.env.APP_BUILD_COMMIT;
    else process.env.APP_BUILD_COMMIT = previousCommit;
    resetBuildInfoCacheForTests();
    await rm(root, { recursive: true, force: true });
  }
});

test('worker 心跳：handler 长时间不返回时 lastTickAt 仍按 liveness 周期推进', async () => {
  const t = await createTestApp({ telegramReady: true });
  resetWorkerHeartbeatForTests();
  setWorkerHeartbeatIntervalForTests(20);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  registerTickHandler('heartbeat-hang-test', () => gate);
  let tickPromise: Promise<void> | null = null;
  try {
    // Long tick interval: the only thing that can refresh the heartbeat during
    // the hanging pass is the independent liveness timer.
    await startWorkerLoop(60_000);
    tickPromise = runTickOnce();
    const first = await waitFor(async () => getWorkerHeartbeat().lastTickAt, {
      timeoutMs: 3000,
      label: 'initial heartbeat',
    });
    const advanced = await waitFor(
      async () => {
        const current = getWorkerHeartbeat().lastTickAt;
        return current && Date.parse(current) > Date.parse(first) ? current : null;
      },
      { timeoutMs: 3000, label: 'heartbeat advanced while handler hangs' },
    );
    assert.ok(Date.parse(advanced) > Date.parse(first));
  } finally {
    stopWorkerLoop();
    release();
    if (tickPromise) await tickPromise;
    setWorkerHeartbeatIntervalForTests(null);
    resetWorkerHeartbeatForTests();
    await t.close();
  }
});

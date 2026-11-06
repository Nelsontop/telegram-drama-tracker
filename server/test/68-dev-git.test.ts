/**
 * Slice 2A — git plumbing against throwaway repositories under mkdtemp.
 * No network, no live repo: a bare "origin" plus a seed clone.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  cloneJobRepo,
  cloneLocalBranch,
  commitCount,
  diffFiles,
  diffText,
  fetchOrigin,
  headSha,
  isClean,
  pushBranch,
  resolveRepoInfo,
} from '../src/services/dev/git.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'dev-test',
  GIT_AUTHOR_EMAIL: 'dev-test@example.com',
  GIT_COMMITTER_NAME: 'dev-test',
  GIT_COMMITTER_EMAIL: 'dev-test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

interface Fixture {
  root: string;
  origin: string;
  seed: string;
  mainSha: string;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'dev-git-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  await mkdir(seed);
  git(root, 'init', '--bare', 'origin.git');
  git(seed, 'init', '-b', 'main');
  git(seed, 'remote', 'add', 'origin', origin);
  await mkdir(path.join(seed, 'server', 'src'), { recursive: true });
  await writeFile(path.join(seed, 'server', 'src', 'foo.ts'), 'export const value = 1;\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'init');
  git(seed, 'push', '-u', 'origin', 'main');
  const mainSha = git(seed, 'rev-parse', 'HEAD');
  return { root, origin, seed, mainSha };
}

async function cleanup(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

test('git：resolveRepoInfo 从子目录上溯并读取 origin', async () => {
  const fixture = await createFixture();
  try {
    const nested = path.join(fixture.seed, 'server', 'src');
    const info = await resolveRepoInfo({ startDir: nested });
    assert.equal(info.ok, true, JSON.stringify(info));
    if (!info.ok) return;
    assert.equal(info.info.root, fixture.seed);
    assert.equal(info.info.remoteUrl, fixture.origin);

    const missing = await resolveRepoInfo({ startDir: path.join(fixture.root, 'nowhere') });
    assert.equal(missing.ok, false);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：cloneJobRepo 建独立 clone + auto 分支，base=origin/main', async () => {
  const fixture = await createFixture();
  try {
    const jobDir = path.join(fixture.root, 'jobs', '1', 'repo');
    const result = await cloneJobRepo({
      remoteUrl: fixture.origin,
      jobDir,
      jobId: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.branch, 'auto/1');
    assert.equal(result.baseSha, fixture.mainSha);
    assert.equal(git(jobDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'auto/1');
    assert.equal(git(jobDir, 'rev-parse', 'origin/main'), fixture.mainSha);
    assert.equal(await headSha(jobDir), fixture.mainSha);
    assert.equal(await isClean(jobDir), true);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：isClean 检测未跟踪文件；diff/commitCount/push 分支', async () => {
  const fixture = await createFixture();
  try {
    const jobDir = path.join(fixture.root, 'jobs', '2', 'repo');
    const clone = await cloneJobRepo({ remoteUrl: fixture.origin, jobDir, jobId: 2 });
    assert.equal(clone.ok, true, JSON.stringify(clone.error));
    assert.equal(clone.baseSha, fixture.mainSha);

    // Untracked file counts as dirty.
    await writeFile(path.join(jobDir, 'untracked.txt'), 'x\n');
    assert.equal(await isClean(jobDir), false);
    await rm(path.join(jobDir, 'untracked.txt'));

    await writeFile(path.join(jobDir, 'server', 'src', 'foo.ts'), 'export const value = 2;\n');
    await writeFile(path.join(jobDir, 'server', 'src', 'bar.ts'), 'export const bar = true;\n');
    assert.equal(await isClean(jobDir), false);
    git(jobDir, 'add', '-A');
    git(jobDir, 'commit', '-m', 'feat: change foo');
    assert.equal(await isClean(jobDir), true);

    const files = await diffFiles(jobDir, clone.baseSha ?? fixture.mainSha);
    const paths = files.map((file) => `${file.status}:${file.path}`).sort();
    assert.deepEqual(paths, ['added:server/src/bar.ts', 'modified:server/src/foo.ts']);

    const diff = await diffText(jobDir, clone.baseSha ?? fixture.mainSha);
    assert.match(diff, /\+export const value = 2;/);

    assert.equal(await commitCount(jobDir, clone.baseSha ?? fixture.mainSha), 1);
    const head = await headSha(jobDir);
    assert.ok(head);

    const push = await pushBranch(jobDir, 'auto/2');
    assert.equal(push.ok, true, JSON.stringify(push.error));
    assert.equal(git(fixture.origin, 'rev-parse', 'auto/2'), head);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：cloneLocalBranch 在全新 clone 上定位 branch tip', async () => {
  const fixture = await createFixture();
  try {
    const jobDir = path.join(fixture.root, 'jobs', '3', 'repo');
    const clone = await cloneJobRepo({ remoteUrl: fixture.origin, jobDir, jobId: 3 });
    assert.equal(clone.ok, true);
    await writeFile(path.join(jobDir, 'server', 'src', 'foo.ts'), 'export const value = 3;\n');
    git(jobDir, 'add', '-A');
    git(jobDir, 'commit', '-m', 'feat: 3');
    const head = await headSha(jobDir);

    const verifyDir = path.join(fixture.root, 'jobs', '3', 'verify');
    const verified = await cloneLocalBranch({
      sourceDir: jobDir,
      dir: verifyDir,
      branch: 'auto/3',
      expectedSha: head,
    });
    assert.equal(verified.ok, true, JSON.stringify(verified.error));
    assert.equal(verified.headSha, head);
    assert.equal(git(verifyDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'auto/3');
    assert.equal(await isClean(verifyDir), true);

    const mismatch = await cloneLocalBranch({
      sourceDir: jobDir,
      dir: path.join(fixture.root, 'jobs', '3', 'verify2'),
      branch: 'auto/3',
      expectedSha: fixture.mainSha,
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error?.message ?? '', /HEAD/);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：push 失败返回结构化错误与 stderr 尾部', async () => {
  const fixture = await createFixture();
  try {
    const jobDir = path.join(fixture.root, 'jobs', '4', 'repo');
    const clone = await cloneJobRepo({ remoteUrl: fixture.origin, jobDir, jobId: 4 });
    assert.equal(clone.ok, true);
    await writeFile(path.join(jobDir, 'server', 'src', 'foo.ts'), 'export const value = 4;\n');
    git(jobDir, 'add', '-A');
    git(jobDir, 'commit', '-m', 'feat: 4');

    git(jobDir, 'remote', 'set-url', 'origin', path.join(fixture.root, 'missing.git'));
    const push = await pushBranch(jobDir, 'auto/4');
    assert.equal(push.ok, false);
    assert.equal(push.branch, 'auto/4');
    assert.ok(push.error);
    assert.equal(push.error?.code, 'command_failed');
    assert.ok((push.error?.stderrTail.length ?? 0) > 0);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：clone 失败（remote 不存在）返回结构化错误', async () => {
  const fixture = await createFixture();
  try {
    const result = await cloneJobRepo({
      remoteUrl: path.join(fixture.root, 'does-not-exist.git'),
      jobDir: path.join(fixture.root, 'jobs', '5', 'repo'),
      jobId: 5,
    });
    assert.equal(result.ok, false);
    assert.equal(result.baseSha, null);
    assert.equal(result.error?.code, 'command_failed');
    assert.ok((result.error?.stderrTail.length ?? 0) > 0);
  } finally {
    await cleanup(fixture.root);
  }
});

test('git：fetchOrigin 成功且失败可判定', async () => {
  const fixture = await createFixture();
  try {
    const jobDir = path.join(fixture.root, 'jobs', '6', 'repo');
    await cloneJobRepo({ remoteUrl: fixture.origin, jobDir, jobId: 6 });
    const ok = await fetchOrigin(jobDir);
    assert.equal(ok.ok, true, JSON.stringify(ok.error));
    git(jobDir, 'remote', 'set-url', 'origin', path.join(fixture.root, 'missing.git'));
    const bad = await fetchOrigin(jobDir);
    assert.equal(bad.ok, false);
    assert.ok(bad.error);
  } finally {
    await cleanup(fixture.root);
  }
});

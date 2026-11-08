/**
 * Slice 2A git plumbing for the dev agent.
 *
 * Every command goes through `spawn` with an argument array (never a shell), so
 * a branch name or path with spaces/quotes cannot become a second command.
 * Failures are returned as structured values with a bounded stderr tail; callers
 * (`runner.ts`) decide the job state. Nothing here touches the live worktree:
 * the executor always clones into its own directory.
 */

import { spawn } from 'node:child_process';
import { access, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

export interface GitExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra environment variables (tests only; credentials are never passed). */
  env?: Record<string, string>;
}

export interface GitExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the configured timeout killed the process. */
  timedOut: boolean;
  /** Spawn-level error (binary missing, cwd gone), not a non-zero exit. */
  spawnError: string | null;
}

export type GitExec = (args: string[], options?: GitExecOptions) => Promise<GitExecResult>;

export interface DevGitError {
  code:
    | 'git_missing'
    | 'spawn_failed'
    | 'timeout'
    | 'command_failed'
    | 'invalid_repo'
    | 'invalid_output';
  message: string;
  stderrTail: string;
  exitCode: number | null;
}

export interface DevDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Source path for renames/copies. */
  from?: string;
}

const STDERR_TAIL = 2000;
const DEFAULT_TIMEOUT_MS = 120_000;
const CLONE_TIMEOUT_MS = 300_000;

/**
 * Remove credentials embedded in a remote URL / git stderr before it is shown
 * in a job error, event or log. `https://user:token@host` → `https://***@host`.
 * Also masks bare GitHub/GitLab token shapes that git may echo.
 */
export function redactCredentials(text: string): string {
  return String(text ?? '')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|glpat)_[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '***');
}

export function tailText(text: string, max = STDERR_TAIL): string {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return value.slice(value.length - max);
}

/** Real git runner. Never invoked by unit tests except the dedicated git suite. */
export const defaultGitExec: GitExec = (args, options = {}) =>
  new Promise<GitExecResult>((resolve) => {
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', args, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}), GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: (error as Error).message,
      });
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    const finish = (exitCode: number | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: spawnError === null && !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        spawnError,
      });
    };
    child.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(
        null,
        code === 'ENOENT' ? 'git 可执行文件不存在' : (error as Error).message,
      );
    });
    child.on('close', (code) => finish(code, null));
  });

export function toGitError(result: GitExecResult, fallback: string): DevGitError {
  if (result.spawnError !== null) {
    return {
      code: /可执行文件不存在|ENOENT/.test(result.spawnError) ? 'git_missing' : 'spawn_failed',
      message: redactCredentials(result.spawnError),
      stderrTail: redactCredentials(tailText(result.stderr || result.spawnError)),
      exitCode: result.exitCode,
    };
  }
  if (result.timedOut) {
    return {
      code: 'timeout',
      message: fallback,
      stderrTail: redactCredentials(tailText(result.stderr)),
      exitCode: result.exitCode,
    };
  }
  return {
    code: 'command_failed',
    message: fallback,
    stderrTail: redactCredentials(tailText(result.stderr)),
    exitCode: result.exitCode,
  };
}

async function run(
  exec: GitExec,
  args: string[],
  options: GitExecOptions,
): Promise<GitExecResult> {
  return exec(args, options);
}

/* --------------------------------------------------------------- repo lookup */

export interface RepoInfo {
  root: string;
  remoteUrl: string;
}

async function isRepoRoot(candidate: string): Promise<boolean> {
  try {
    await access(path.join(candidate, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Walk up from `startDir` (default: this module's directory, then cwd) until a
 * `.git` entry is found, then read `remote.origin.url`. Tests inject `startDir`
 * so they never depend on the real checkout.
 */
export async function resolveRepoInfo(
  options: { startDir?: string; exec?: GitExec } = {},
): Promise<{ ok: true; info: RepoInfo } | { ok: false; error: DevGitError }> {
  const exec = options.exec ?? defaultGitExec;
  const starts = options.startDir
    ? [path.resolve(options.startDir)]
    : [path.resolve(import.meta.dirname), path.resolve(process.cwd())];
  let root: string | null = null;
  for (const start of starts) {
    let current = start;
    for (;;) {
      if (await isRepoRoot(current)) {
        root = current;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (root) break;
  }
  if (!root) {
    return {
      ok: false,
      error: {
        code: 'invalid_repo',
        message: '未找到 git 仓库',
        stderrTail: '',
        exitCode: null,
      },
    };
  }
  const remote = await run(exec, ['remote', 'get-url', 'origin'], { cwd: root });
  if (!remote.ok || remote.stdout.trim() === '') {
    return {
      ok: false,
      error:
        remote.ok
          ? {
              code: 'invalid_output',
              message: 'origin 远程地址为空',
              stderrTail: '',
              exitCode: null,
            }
          : toGitError(remote, '读取 origin 远程地址失败'),
    };
  }
  return { ok: true, info: { root, remoteUrl: remote.stdout.trim() } };
}

/* ---------------------------------------------------------------------- clone */

export interface CloneJobRepoOptions {
  remoteUrl: string;
  jobDir: string;
  jobId: number;
  branch?: string;
  baseBranch?: string;
  exec?: GitExec;
  timeoutMs?: number;
}

export interface CloneJobRepoResult {
  ok: boolean;
  jobDir: string;
  branch: string;
  baseSha: string | null;
  error: DevGitError | null;
}

export function devBranchName(jobId: number): string {
  return `auto/${jobId}`;
}

/**
 * Independent clone (not a worktree of the live repo) + a fresh branch from
 * `origin/main`. The returned `baseSha` is the sha the diff is computed against.
 */
export async function cloneJobRepo(options: CloneJobRepoOptions): Promise<CloneJobRepoResult> {
  const exec = options.exec ?? defaultGitExec;
  const branch = options.branch ?? devBranchName(options.jobId);
  const baseBranch = options.baseBranch ?? 'main';
  const jobDir = path.resolve(options.jobDir);
  const timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS;

  await rm(jobDir, { recursive: true, force: true });
  await mkdir(path.dirname(jobDir), { recursive: true });

  const clone = await run(exec, ['clone', '--no-hardlinks', options.remoteUrl, jobDir], {
    timeoutMs,
  });
  if (!clone.ok) {
    return { ok: false, jobDir, branch, baseSha: null, error: toGitError(clone, '克隆仓库失败') };
  }
  const fetch = await run(exec, ['fetch', 'origin', baseBranch], { cwd: jobDir, timeoutMs });
  if (!fetch.ok) {
    return { ok: false, jobDir, branch, baseSha: null, error: toGitError(fetch, '拉取 origin 失败') };
  }
  const checkout = await run(exec, ['checkout', '-B', branch, `origin/${baseBranch}`], {
    cwd: jobDir,
    timeoutMs,
  });
  if (!checkout.ok) {
    return {
      ok: false,
      jobDir,
      branch,
      baseSha: null,
      error: toGitError(checkout, '创建开发分支失败'),
    };
  }
  const head = await run(exec, ['rev-parse', 'HEAD'], { cwd: jobDir });
  if (!head.ok || head.stdout.trim() === '') {
    return {
      ok: false,
      jobDir,
      branch,
      baseSha: null,
      error: head.ok
        ? {
            code: 'invalid_output',
            message: '无法读取 base sha',
            stderrTail: '',
            exitCode: null,
          }
        : toGitError(head, '读取 base sha 失败'),
    };
  }
  return { ok: true, jobDir, branch, baseSha: head.stdout.trim(), error: null };
}

export interface CloneLocalBranchOptions {
  sourceDir: string;
  dir: string;
  branch: string;
  expectedSha?: string | null;
  exec?: GitExec;
  timeoutMs?: number;
}

export interface CloneLocalBranchResult {
  ok: boolean;
  dir: string;
  headSha: string | null;
  error: DevGitError | null;
}

/**
 * Fresh verification clone taken from the agent clone (a local path, still a
 * full clone). Verification never runs inside the agent workspace, so an agent
 * could not have tampered with the checkout that proves the branch works.
 */
export async function cloneLocalBranch(
  options: CloneLocalBranchOptions,
): Promise<CloneLocalBranchResult> {
  const exec = options.exec ?? defaultGitExec;
  const dir = path.resolve(options.dir);
  const timeoutMs = options.timeoutMs ?? CLONE_TIMEOUT_MS;
  await rm(dir, { recursive: true, force: true });
  await mkdir(path.dirname(dir), { recursive: true });
  const clone = await run(
    exec,
    ['clone', '--no-hardlinks', '--branch', options.branch, options.sourceDir, dir],
    { timeoutMs },
  );
  if (!clone.ok) {
    return { ok: false, dir, headSha: null, error: toGitError(clone, '创建验收克隆失败') };
  }
  const head = await run(exec, ['rev-parse', 'HEAD'], { cwd: dir });
  if (!head.ok || head.stdout.trim() === '') {
    return {
      ok: false,
      dir,
      headSha: null,
      error: head.ok
        ? { code: 'invalid_output', message: '无法读取验收 sha', stderrTail: '', exitCode: null }
        : toGitError(head, '读取验收 sha 失败'),
    };
  }
  const headSha = head.stdout.trim();
  if (options.expectedSha && options.expectedSha !== headSha) {
    return {
      ok: false,
      dir,
      headSha,
      error: {
        code: 'invalid_output',
        message: '验收克隆的 HEAD 与开发分支不一致',
        stderrTail: '',
        exitCode: null,
      },
    };
  }
  return { ok: true, dir, headSha, error: null };
}

/* ----------------------------------------------------------------- inspection */

export async function headSha(
  cwd: string,
  exec: GitExec = defaultGitExec,
): Promise<string | null> {
  const result = await run(exec, ['rev-parse', 'HEAD'], { cwd });
  return result.ok ? result.stdout.trim() || null : null;
}

/** Clean means no staged, unstaged or untracked files (`--porcelain`). */
export async function isClean(cwd: string, exec: GitExec = defaultGitExec): Promise<boolean> {
  const result = await run(exec, ['status', '--porcelain=v1', '--untracked-files=normal'], { cwd });
  return result.ok && result.stdout.trim() === '';
}

function mapStatus(code: string): DevDiffFile['status'] {
  switch (code) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    default:
      return 'modified';
  }
}

/** `git diff --name-status -z base..HEAD` parsed into path + status. */
export async function diffFiles(
  cwd: string,
  baseRef: string,
  exec: GitExec = defaultGitExec,
): Promise<DevDiffFile[]> {
  const result = await run(exec, ['diff', '--name-status', '-z', `${baseRef}..HEAD`], { cwd });
  if (!result.ok) {
    // Fail closed: an empty list would otherwise look like "no changes" and be
    // silently allowed by the diff policy.
    throw new Error(
      `读取 diff 文件列表失败（${redactCredentials(tailText(result.stderr)) || 'git diff 失败'}）`,
    );
  }
  const parts = result.stdout.split('\0');
  const files: DevDiffFile[] = [];
  let index = 0;
  while (index < parts.length) {
    const status = parts[index++] ?? '';
    if (status === '') continue;
    const code = status[0] ?? 'M';
    if (code === 'R' || code === 'C') {
      const from = parts[index++] ?? '';
      const to = parts[index++] ?? '';
      if (to === '') continue;
      files.push({ path: to, status: code === 'R' ? 'renamed' : 'modified', from });
      continue;
    }
    const filePath = parts[index++] ?? '';
    if (filePath === '') continue;
    files.push({ path: filePath, status: mapStatus(code) });
  }
  return files;
}

export async function diffText(
  cwd: string,
  baseRef: string,
  exec: GitExec = defaultGitExec,
  maxBytes = 2 * 1024 * 1024,
): Promise<string> {
  const result = await run(exec, ['diff', '--no-color', `${baseRef}..HEAD`], { cwd });
  if (!result.ok) {
    // Fail closed: an empty diff would skip every policy check.
    throw new Error(
      `读取 diff 内容失败（${redactCredentials(tailText(result.stderr)) || 'git diff 失败'}）`,
    );
  }
  return result.stdout.length <= maxBytes ? result.stdout : result.stdout.slice(0, maxBytes);
}

/* -------------------------------------------------------- Slice 3B1 merge */

/**
 * Raw `git status --porcelain` output (empty string = clean). Returns null when
 * the command itself failed, so callers can distinguish "dirty" from "unknown"
 * instead of treating an error as clean.
 */
export async function statusPorcelain(
  cwd: string,
  exec: GitExec = defaultGitExec,
): Promise<string | null> {
  const result = await run(exec, ['status', '--porcelain=v1', '--untracked-files=normal'], { cwd });
  return result.ok ? result.stdout : null;
}

/** Full sha for an existing ref, or null when it cannot be resolved. */
export async function revParse(
  cwd: string,
  ref: string,
  exec: GitExec = defaultGitExec,
): Promise<string | null> {
  const result = await run(exec, ['rev-parse', '--verify', '--quiet', ref], { cwd });
  if (!result.ok) return null;
  const sha = result.stdout.trim();
  return sha === '' ? null : sha;
}

/** Sha of `refs/heads/<branch>` on a remote (`git ls-remote --heads`). */
export async function remoteHead(
  cwd: string,
  remote = 'origin',
  branch = 'main',
  exec: GitExec = defaultGitExec,
): Promise<string | null> {
  const result = await run(exec, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], {
    cwd,
    timeoutMs: 60_000,
    env: { GIT_TERMINAL_PROMPT: '0' },
  });
  if (!result.ok) return null;
  const first = result.stdout.trim().split('\n')[0] ?? '';
  const sha = first.split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

/** Paths under `dir` in `ref`; null when the tree cannot be listed. */
export async function lsTreeFiles(
  cwd: string,
  ref: string,
  dir: string,
  exec: GitExec = defaultGitExec,
): Promise<string[] | null> {
  const result = await run(exec, ['ls-tree', '--name-only', '-z', ref, '--', dir], { cwd });
  if (!result.ok) return null;
  return result.stdout
    .split('\0')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

export interface GitOperationResult {
  ok: boolean;
  error: DevGitError | null;
}

/** `git merge --ff-only <ref>`: never creates a merge commit or resolves conflicts. */
export async function mergeFfOnly(
  cwd: string,
  ref: string,
  exec: GitExec = defaultGitExec,
): Promise<GitOperationResult> {
  // A ref starting with '-' would be parsed as an option; reject it explicitly.
  if (ref === '' || ref.startsWith('-')) {
    return {
      ok: false,
      error: {
        code: 'invalid_output',
        message: '合并引用不合法',
        stderrTail: '',
        exitCode: null,
      },
    };
  }
  const result = await run(exec, ['merge', '--ff-only', ref], { cwd, timeoutMs: 120_000 });
  return {
    ok: result.ok,
    error: result.ok ? null : toGitError(result, '快进合并失败'),
  };
}

export interface MergeNoFfResult extends GitOperationResult {
  /** Paths with unmerged entries when the merge hit a conflict. */
  conflictFiles: string[];
}

/** Unmerged paths after a conflicted merge; empty when none can be read. */
export async function unmergedFiles(
  cwd: string,
  exec: GitExec = defaultGitExec,
): Promise<string[]> {
  const result = await run(exec, ['diff', '--name-only', '--diff-filter=U', '-z'], { cwd });
  if (!result.ok) return [];
  return result.stdout
    .split('\0')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/**
 * `git merge --no-ff <ref>` inside the job clone: keeps a real merge commit so
 * replaying the job branch onto a newer main stays auditable. Never resolves
 * conflicts; callers must `mergeAbort` and keep the branch untouched.
 */
export async function mergeNoFf(
  cwd: string,
  ref: string,
  exec: GitExec = defaultGitExec,
): Promise<MergeNoFfResult> {
  if (ref === '' || ref.startsWith('-')) {
    return {
      ok: false,
      error: {
        code: 'invalid_output',
        message: '合并引用不合法',
        stderrTail: '',
        exitCode: null,
      },
      conflictFiles: [],
    };
  }
  const result = await run(exec, ['merge', '--no-ff', '--no-edit', ref], {
    cwd,
    timeoutMs: 180_000,
  });
  if (result.ok) return { ok: true, error: null, conflictFiles: [] };
  const conflictFiles = await unmergedFiles(cwd, exec);
  return {
    ok: false,
    error: toGitError(result, '合并 origin/main 失败'),
    conflictFiles,
  };
}

/** `git merge --abort`: restores the branch to its pre-merge tip. */
export async function mergeAbort(
  cwd: string,
  exec: GitExec = defaultGitExec,
): Promise<GitOperationResult> {
  const result = await run(exec, ['merge', '--abort'], { cwd, timeoutMs: 60_000 });
  return {
    ok: result.ok,
    error: result.ok ? null : toGitError(result, '中止合并失败'),
  };
}

/** `git reset --hard <sha>` used only to undo a not-yet-started live merge. */
export async function resetHard(
  cwd: string,
  sha: string,
  exec: GitExec = defaultGitExec,
): Promise<GitOperationResult> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return {
      ok: false,
      error: {
        code: 'invalid_output',
        message: '回滚目标 sha 不合法',
        stderrTail: '',
        exitCode: null,
      },
    };
  }
  const result = await run(exec, ['reset', '--hard', sha], { cwd, timeoutMs: 60_000 });
  return {
    ok: result.ok,
    error: result.ok ? null : toGitError(result, '回滚 live HEAD 失败'),
  };
}

export async function commitCount(
  cwd: string,
  baseRef: string,
  exec: GitExec = defaultGitExec,
): Promise<number> {
  const result = await run(exec, ['rev-list', '--count', `${baseRef}..HEAD`], { cwd });
  if (!result.ok) return 0;
  const value = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(value) ? value : 0;
}

/* -------------------------------------------------------------------- remotes */

export interface GitPushResult {
  ok: boolean;
  branch: string;
  error: DevGitError | null;
}

export async function pushBranch(
  cwd: string,
  branch: string,
  exec: GitExec = defaultGitExec,
): Promise<GitPushResult> {
  const result = await run(exec, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], {
    cwd,
    timeoutMs: 180_000,
  });
  return {
    ok: result.ok,
    branch,
    error: result.ok ? null : toGitError(result, '推送开发分支失败'),
  };
}

export async function fetchOrigin(
  cwd: string,
  baseBranch = 'main',
  exec: GitExec = defaultGitExec,
): Promise<{ ok: boolean; error: DevGitError | null }> {
  const result = await run(exec, ['fetch', 'origin', baseBranch], { cwd, timeoutMs: 180_000 });
  return { ok: result.ok, error: result.ok ? null : toGitError(result, '拉取 origin 失败') };
}

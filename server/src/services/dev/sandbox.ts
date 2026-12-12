/**
 * Slice 2B1 — bwrap filesystem sandbox for one dev job.
 *
 * Design (plan §4 E1/G3):
 *  - The job sees exactly: read-only system dirs, a few `/etc` files it needs to
 *    resolve DNS/TLS, the node/opencode binaries, its own clone (rw), the shared
 *    `node_modules` (ro) and its private `jobHome` (rw).
 *  - The live repository, `data/`, `logs/`, gh/ssh credentials and the user's
 *    OpenCode config/data are never bound. `--clearenv` keeps every ambient
 *    variable (including provider keys) out of the sandbox.
 *  - Network is intentionally NOT unshared: the model API is reached through the
 *    per-job loopback proxy (`llm-proxy.ts`), which needs normal sockets. The
 *    sandbox can still only reach what the host network permits; the proxy is
 *    the only holder of the real model key.
 *  - `--die-with-parent` guarantees bwrap's namespace dies with the worker.
 *
 * `runInSandbox` spawns bwrap in its own process group and kills the whole group
 * on timeout/cancel. stdout/stderr are streamed into one log file so the job row
 * keeps evidence; the argv echoed into the log has env values redacted.
 */

import { spawn } from 'node:child_process';
import { createWriteStream, realpathSync } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ constants */

/**
 * The live checkout this process was started from. A job clone never lives
 * here (see `runner.ts`), and binding any part of it would hand the sandbox the
 * real `data/`, `logs/`, `artifacts/` or the repository remote configuration.
 * Overridable only so tests can pin a synthetic live root.
 */
export const LIVE_REPO_ROOT = path.resolve(
  process.env.DEV_LIVE_REPO_ROOT ?? path.resolve(import.meta.dirname, '..', '..', '..', '..'),
);

/** Live runtime directories that must never be mounted into a sandbox. */
export const LIVE_REPO_PROTECTED_DIRS = ['data', 'logs', 'artifacts'] as const;

/** Read-only system trees. Only existing paths are bound. */
export const SYSTEM_RO_DIRS = ['/usr', '/bin', '/lib', '/lib64', '/sbin'] as const;

/** `/etc` files a process needs for user lookup, DNS and TLS. */
export const SYSTEM_ETC_FILES = [
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ssl/openssl.cnf',
  '/etc/localtime',
] as const;

/** `/etc` directories needed for CA trust. */
export const SYSTEM_ETC_DIRS = ['/etc/ssl', '/etc/ssl/certs'] as const;

/**
 * Credential / state paths that must never be mounted into a job. Exported so
 * tests can assert `buildBwrapArgs()` output contains none of them.
 */
export function protectedHomePaths(home = os.homedir()): string[] {
  return [
    path.join(home, '.ssh'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.config', 'opencode'),
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.local', 'state', 'opencode'),
  ];
}

export const PROTECTED_REPO_ENTRIES = ['data', 'logs', 'artifacts'] as const;

const RESERVED_ENV = new Set([
  'HOME',
  'PATH',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'TMPDIR',
]);

const MAX_LOG_TAIL_BYTES = 16 * 1024;

/**
 * bwrap setup failures that mean the *host* cannot create a sandbox.
 *
 * Deliberately does NOT match every `bwrap:` line: ordinary runtime errors
 * such as `bwrap: Can't chdir to …` or `bwrap: Can't execvp …` are not a
 * missing sandbox capability and must not be reported as
 * `sandbox_unavailable` (they used to be swallowed into that bucket).
 */
const BWRAP_FAILURE_PATTERN =
  /No permissions to creating new namespace|Creating new namespace failed|Operation not permitted|Failed to unshare|setting up uid map|setting up gid map|Can't mount proc|Unable to create namespace/i;

/** Last real stderr line, so the job explains *why* bwrap failed. */
function bwrapFailureReason(
  stderr: string,
  spawnError: string | null,
  exitCode: number | null,
): string | null {
  if (spawnError) return spawnError;
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const last = lines.at(-1);
  if (last) return last.slice(0, 400);
  return exitCode === null ? null : `bwrap exit ${exitCode}`;
}

/* --------------------------------------------------------------------- input */

export interface BuildBwrapArgsInput {
  /** The job's clone. Mounted read-write at the same path. */
  jobRepo: string;
  /** Shared dependency tree. Mounted read-only at `<jobRepo>/node_modules`. */
  nodeModules?: string | null;
  /** Private per-job HOME/XDG/TMP dir. Mounted read-write at the same path. */
  jobHome: string;
  /** OpenCode binary to expose. */
  opencodeBin?: string | null;
  /** Node binary to expose. Defaults to the running `process.execPath`. */
  nodeBin?: string | null;
  /** Extra environment variables (never the real model key). */
  env?: Record<string, string> | null;
  /** Command to execute after `--`. */
  command: string;
  args?: string[];
  /** Working directory inside the sandbox. Defaults to `jobRepo`. */
  cwd?: string;
  /** Extra read-only paths (tests: fake binaries). */
  extraRoPaths?: string[];
  /** Extra read-write paths. */
  extraRwPaths?: string[];
}

/* ------------------------------------------------------------------ helpers */

async function exists(target: string): Promise<boolean> {
  try {
    await access(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Reject a bind source that would hand a job the live repo, runtime data,
 * credentials or OpenCode state. Guards against a future caller passing `home`,
 * `/` or a parent directory that contains the live checkout.
 */
export function assertSafeBindSource(source: string, home = os.homedir()): void {
  const resolved = path.resolve(source);
  let real: string = resolved;
  try {
    real = realpathSync.native(resolved);
  } catch {
    /* the path may not exist yet (job dirs are created later) */
  }
  const candidates = real === resolved ? [resolved] : [resolved, real];

  if (resolved === path.parse(resolved).root) {
    throw new Error(`沙箱拒绝绑定根目录：${resolved}`);
  }
  if (resolved === path.resolve(home) || real === path.resolve(home)) {
    throw new Error('沙箱拒绝绑定整个 home 目录');
  }
  for (const protectedPath of protectedHomePaths(home)) {
    for (const candidate of candidates) {
      if (isInside(protectedPath, candidate)) {
        throw new Error(`沙箱拒绝绑定凭据/状态目录：${candidate}`);
      }
    }
  }
  for (const dir of LIVE_REPO_PROTECTED_DIRS) {
    const blocked = path.join(LIVE_REPO_ROOT, dir);
    for (const candidate of candidates) {
      if (isInside(blocked, candidate)) {
        throw new Error(`沙箱拒绝绑定 live ${dir}/：${candidate}`);
      }
    }
  }
  // The shared dependency tree is the one live-repo subtree the plan explicitly
  // mounts read-only (agent tests need it). Everything else in the live repo is
  // rejected below.
  //
  // `some`, not `every`: a verification clone may expose the dependencies via
  // `verify/node_modules -> <live>/node_modules`. In that case `resolved` lives
  // in the clone while `real` is the live tree, so only one candidate matches —
  // and that is still safe, because the path exposes nothing but the dependency
  // tree. A symlink that resolves outside it keeps failing the checks below.
  const liveNodeModules = path.join(LIVE_REPO_ROOT, 'node_modules');
  const isLiveNodeModules = candidates.some((candidate) => isInside(liveNodeModules, candidate));
  if (!isLiveNodeModules) {
    for (const candidate of candidates) {
      if (isInside(LIVE_REPO_ROOT, candidate)) {
        throw new Error(`沙箱拒绝绑定 live 仓库：${candidate}`);
      }
      // Binding a parent of the live repo would expose it transitively.
      if (isInside(candidate, LIVE_REPO_ROOT)) {
        throw new Error(`沙箱拒绝绑定包含 live 仓库的目录：${candidate}`);
      }
    }
  }
}

function nodeBindPaths(nodeBin: string): string[] {
  return [nodeBin, path.dirname(nodeBin)];
}

function opencodeBindPaths(opencodeBin: string): string[] {
  return [opencodeBin, path.dirname(opencodeBin)];
}

/** Values are not echoed when the argv is written into the job log. */
export function redactBwrapArgs(args: string[]): string[] {
  const redacted: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index] ?? '';
    redacted.push(value);
    if (value === '--setenv') {
      // Skip the name, replace the value.
      if (index + 1 < args.length) redacted.push(args[index + 1] ?? '');
      if (index + 2 < args.length) redacted.push('***');
      index += 2;
    }
  }
  return redacted;
}

/* ------------------------------------------------------------------- argv */

/**
 * Build the complete `bwrap` argv (options + `--` + command). Pure: it only
 * inspects the filesystem for path existence, never creates anything.
 */
export async function buildBwrapArgs(input: BuildBwrapArgsInput): Promise<string[]> {
  const jobRepo = path.resolve(input.jobRepo);
  const jobHome = path.resolve(input.jobHome);
  const cwd = path.resolve(input.cwd ?? jobRepo);
  assertSafeBindSource(jobRepo);
  assertSafeBindSource(jobHome);

  const args: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-uts',
    '--unshare-ipc',
  ];

  // Ephemeral /tmp and a minimal /dev + /proc must come BEFORE any bind whose
  // target (or source) lives under /tmp. bwrap applies mounts in argv order, so
  // a later `--tmpfs /tmp` would shadow a job dir created at
  // /tmp/drama-tracker-dev/<id>/repo and `--chdir` would fail (production has
  // no TMPDIR, so job dirs live in /tmp). bwrap creates the bind parents inside
  // the fresh tmpfs itself; the host directories are not required.
  args.push('--tmpfs', '/tmp', '--dev', '/dev', '--proc', '/proc');

  // System trees (read-only, only what exists).
  for (const dir of SYSTEM_RO_DIRS) {
    if (await exists(dir)) args.push('--ro-bind', dir, dir);
  }
  for (const dir of SYSTEM_ETC_DIRS) {
    if (await exists(dir)) args.push('--ro-bind', dir, dir);
  }
  for (const file of SYSTEM_ETC_FILES) {
    if (await exists(file)) args.push('--ro-bind', file, file);
  }

  // Runtime paths: node + opencode binaries and their directories.
  const nodeBin = path.resolve(input.nodeBin ?? process.execPath);
  const runtimePaths = new Set<string>();
  if (await exists(nodeBin)) {
    for (const candidate of nodeBindPaths(nodeBin)) runtimePaths.add(candidate);
  }
  if (input.opencodeBin) {
    const resolved = path.resolve(input.opencodeBin);
    if (await exists(resolved)) {
      for (const candidate of opencodeBindPaths(resolved)) runtimePaths.add(candidate);
    }
  }
  for (const extra of input.extraRoPaths ?? []) {
    const resolved = path.resolve(extra);
    assertSafeBindSource(resolved);
    if (await exists(resolved)) runtimePaths.add(resolved);
  }
  for (const candidate of [...runtimePaths].sort()) {
    assertSafeBindSource(candidate);
    args.push('--ro-bind', candidate, candidate);
  }

  // Writable surfaces: job clone, node_modules (ro overlay), job home.
  args.push('--bind', jobRepo, jobRepo);
  if (input.nodeModules) {
    const nodeModules = path.resolve(input.nodeModules);
    assertSafeBindSource(nodeModules);
    args.push('--ro-bind', nodeModules, path.join(jobRepo, 'node_modules'));
  }
  args.push('--bind', jobHome, jobHome);
  for (const extra of input.extraRwPaths ?? []) {
    const resolved = path.resolve(extra);
    assertSafeBindSource(resolved);
    args.push('--bind', resolved, resolved);
  }

  // Ephemeral /tmp + minimal /dev/proc are pushed before every bind (see top).

  // Environment: cleared, then a fixed whitelist. HOME/XDG/TMP always point
  // into jobHome so the agent cannot see or write user state.
  const pathDirs = [
    path.dirname(nodeBin),
    input.opencodeBin ? path.dirname(path.resolve(input.opencodeBin)) : '',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((dir) => dir !== '');
  const baseEnv: Record<string, string> = {
    PATH: [...new Set(pathDirs)].join(':'),
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'UTC',
    GIT_AUTHOR_NAME: 'dev-agent',
    GIT_AUTHOR_EMAIL: 'dev-agent@localhost',
    GIT_COMMITTER_NAME: 'dev-agent',
    GIT_COMMITTER_EMAIL: 'dev-agent@localhost',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    HOME: jobHome,
    XDG_CONFIG_HOME: path.join(jobHome, '.config'),
    XDG_DATA_HOME: path.join(jobHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(jobHome, '.cache'),
    TMPDIR: path.join(jobHome, 'tmp'),
  };
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (RESERVED_ENV.has(key)) continue;
    baseEnv[key] = value;
  }

  args.push('--clearenv');
  for (const [key, value] of Object.entries(baseEnv)) {
    args.push('--setenv', key, value);
  }

  args.push('--chdir', cwd, '--', input.command, ...(input.args ?? []));
  return args;
}

/* -------------------------------------------------------------------- run */

export interface RunInSandboxInput extends BuildBwrapArgsInput {
  logDir: string;
  /** Log basename; defaults to `agent.log`. */
  logName?: string;
  timeoutMs: number;
  /** Abort = cancellation: the whole process group is killed. */
  signal?: AbortSignal;
  bwrapBin?: string;
  onSpawn?: (pid: number | null) => void;
}

export interface RunInSandboxResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  logPath: string;
  spawnError: string | null;
  /** True when bwrap itself could not create the sandbox (ENOENT/EPERM/…). */
  sandboxUnavailable: boolean;
  /** Real bwrap reason when the sandbox could not be created. */
  sandboxReason?: string | null;
  /** Best-effort tail of stdout+stderr (bounded). */
  outputTail: string;
  /**
   * Set only when the log file itself could not be written (open/flush failure).
   * `logPath` may then be missing on disk even though the run finished.
   */
  logError?: string | null;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Spawn bwrap (detached → own process group) and stream stdout/stderr into the
 * log file. Timeout and abort both SIGKILL the group, so no orphaned agent can
 * keep running after the job is marked `timed_out`/`cancelled`.
 */
export async function runInSandbox(input: RunInSandboxInput): Promise<RunInSandboxResult> {
  const startedAt = Date.now();
  const logDir = path.resolve(input.logDir);
  const logPath = path.join(logDir, input.logName ?? 'agent.log');
  const bwrapBin = input.bwrapBin ?? 'bwrap';
  const timeoutMs = Math.max(1_000, input.timeoutMs);

  await mkdir(logDir, { recursive: true });
  await mkdir(path.resolve(input.jobHome), { recursive: true });
  await mkdir(path.join(path.resolve(input.jobHome), '.config'), { recursive: true });
  await mkdir(path.join(path.resolve(input.jobHome), '.local', 'share'), { recursive: true });
  await mkdir(path.join(path.resolve(input.jobHome), '.local', 'state'), { recursive: true });
  await mkdir(path.join(path.resolve(input.jobHome), '.cache'), { recursive: true });
  await mkdir(path.join(path.resolve(input.jobHome), 'tmp'), { recursive: true });
  // bwrap cannot create a mount point under a path that is itself a later bind,
  // so the empty `node_modules` mount point must exist inside the clone first.
  // An empty directory is invisible to git (`isClean` stays true).
  if (input.nodeModules) {
    await mkdir(path.join(path.resolve(input.jobRepo), 'node_modules'), { recursive: true });
  }

  let args: string[];
  try {
    args = await buildBwrapArgs(input);
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - startedAt,
      logPath,
      spawnError: (error as Error).message,
      sandboxUnavailable: false,
      sandboxReason: null,
      outputTail: '',
    };
  }

  const log = createWriteStream(logPath, { flags: 'a' });
  const header = [
    `# sandbox run ${new Date().toISOString()}`,
    `$ ${[bwrapBin, ...redactBwrapArgs(args)].join(' ')}`,
    `cwd: ${path.resolve(input.cwd ?? input.jobRepo)}`,
    '',
  ].join('\n');
  log.write(`${header}\n`);

  // `createWriteStream` 打开 fd 与落盘都是异步的：`log.end()` 会立刻返回，若此时就
  // resolve，调用方紧接着 `readFile(result.logPath)` 会和写流竞态——高负载下读到
  // ENOENT（test/70 的偶发红灯即此）。这里等写流真正关闭（'close'）或写失败
  // （'error'）后再 resolve，并把写流错误挂到结果上，不静默吞掉。
  let logError: string | null = null;
  const logSettled = new Promise<void>((settle) => {
    log.once('close', () => settle());
    // 持久监听（不是 once）：写流报错后仍可能再触发一次 'error'（例如 end/flush 失败），
    // 没有监听者的 'error' 会让进程抛未捕获异常。
    log.on('error', (error: Error) => {
      logError ??= error.message;
      settle();
    });
  });
  const closeLog = async (): Promise<void> => {
    if (!log.writableEnded) log.end();
    await logSettled;
  };

  return await new Promise<RunInSandboxResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    /** Resolve 只在日志写流关闭之后发生（见上面的 logSettled），并带上写流错误。 */
    const settle = (result: RunInSandboxResult): void => {
      void closeLog().then(() => resolve(logError === null ? result : { ...result, logError }));
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bwrapBin, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
    } catch (error) {
      const message = (error as Error).message;
      log.write(`\nspawn error: ${message}\n`);
      settle({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: Date.now() - startedAt,
        logPath,
        spawnError: message,
        sandboxUnavailable: true,
        sandboxReason: message,
        outputTail: '',
      });
      return;
    }

    const append = (chunk: Buffer, target: 'stdout' | 'stderr'): void => {
      const text = chunk.toString('utf8');
      if (target === 'stdout') stdout = (stdout + text).slice(-MAX_LOG_TAIL_BYTES);
      else stderr = (stderr + text).slice(-MAX_LOG_TAIL_BYTES);
      log.write(chunk);
    };
    child.stdout?.on('data', (chunk: Buffer) => append(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => append(chunk, 'stderr'));
    child.on('spawn', () => {
      input.onSpawn?.(child.pid ?? null);
      // The signal may already have been aborted between spawn() and 'spawn'.
      if (cancelled) killProcessGroup(child.pid, 'SIGKILL');
    });

    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      killProcessGroup(child.pid, 'SIGKILL');
    };
    if (input.signal) {
      if (input.signal.aborted) onAbort();
      else input.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessGroup(child.pid, 'SIGKILL');
    }, timeoutMs);
    timer.unref?.();

    const finish = (spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      const durationMs = Date.now() - startedAt;
      // bwrap prints its own setup failures ("bwrap: …", namespace/uid-map
      // errors) before ever executing the job command. Those must surface as
      // `sandbox_unavailable`, not as an opaque `opencode_exit_1`.
      const sandboxUnavailable =
        spawnError !== null
          ? /ENOENT|EACCES|EPERM|bwrap 可执行文件不存在/.test(spawnError)
          : exitCode !== 0 && BWRAP_FAILURE_PATTERN.test(stderr);
      const sandboxReason = sandboxUnavailable
        ? bwrapFailureReason(stderr, spawnError, exitCode)
        : null;
      log.write(
        `\n# exit=${exitCode === null ? 'null' : exitCode}` +
          `${exitSignal ? ` signal=${exitSignal}` : ''}` +
          `${timedOut ? ' timed_out' : ''}${cancelled ? ' cancelled' : ''}` +
          `${sandboxUnavailable ? ' sandbox_unavailable' : ''}` +
          ` duration_ms=${durationMs}\n`,
      );
      settle({
        ok: spawnError === null && !timedOut && !cancelled && exitCode === 0,
        exitCode,
        signal: exitSignal,
        timedOut,
        cancelled,
        durationMs,
        logPath,
        spawnError,
        sandboxUnavailable,
        sandboxReason,
        outputTail: `${stdout}${stderr}`,
      });
    };

    child.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      const message =
        code === 'ENOENT' ? `bwrap 可执行文件不存在：${bwrapBin}` : (error as Error).message;
      finish(message);
    });
    child.on('close', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      finish(null);
    });
  });
}

export interface BwrapSupport {
  available: boolean;
  /** Stable machine-readable reason when `available === false`. */
  code: 'sandbox_unavailable' | null;
  reason: string | null;
}

/** Probe: is bwrap present and does this host allow unprivileged user namespaces? */
export async function detectBwrapSupport(bwrapBin = 'bwrap'): Promise<BwrapSupport> {
  const binds: string[] = [];
  for (const dir of SYSTEM_RO_DIRS) {
    if (await exists(dir)) binds.push('--ro-bind', dir, dir);
  }
  return await new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        bwrapBin,
        [
          ...binds,
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--clearenv',
          '--',
          '/bin/sh',
          '-c',
          'exit 0',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      resolve({
        available: false,
        code: 'sandbox_unavailable',
        reason: (error as Error).message,
      });
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-1024);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve({ available: false, code: 'sandbox_unavailable', reason: 'bwrap probe timeout' });
    }, 10_000);
    timer.unref?.();
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        available: false,
        code: 'sandbox_unavailable',
        reason:
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'bwrap 不存在'
            : (error as Error).message,
      });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        available: code === 0,
        code: code === 0 ? null : 'sandbox_unavailable',
        reason: code === 0 ? null : stderr.trim() || `bwrap exit ${code ?? 'null'}`,
      });
    });
  });
}

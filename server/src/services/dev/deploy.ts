/**
 * Slice 3A: systemd-run launcher for the independent finalizer.
 *
 * This module only *starts* `scripts/dev-finalizer.mjs` in a transient user
 * unit. It never merges, restarts the live service itself or pushes `main`;
 * those actions belong to the finalizer process so a tracker restart cannot
 * leave the deploy half-done inside the application process.
 *
 * No shell is involved: every argument is passed as an array element to
 * `spawn`. Environment values are explicit `--setenv=` flags because the
 * transient unit does not inherit the caller's environment.
 */

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

export interface FinalizerJobRef {
  id: number;
}

export interface LaunchFinalizerOptions {
  job: FinalizerJobRef;
  repoRoot: string;
  dbPath: string;
  prevSha: string;
  mergeSha: string;
  service: string;
  port: number;
  expectedSchema: string;
  /** Extra environment; overrides `process.env` for the selected keys. */
  env?: Record<string, string | undefined>;
  /** Override the node binary (tests); defaults to `process.execPath`. */
  nodePath?: string;
  /** Override the runner (tests); defaults to `spawn` without a shell. */
  runner?: FinalizerCommandRunner;
}

export interface FinalizerCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export type FinalizerCommandRunner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<FinalizerCommandResult>;

export interface FinalizerInvocation {
  unit: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  scriptPath: string;
  logPath: string;
}

export interface LaunchFinalizerResult {
  ok: boolean;
  unit: string;
  argv: string[];
  error: string | null;
}

/** Environment keys the transient unit needs to reach systemd and git. */
const REQUIRED_ENV_KEYS = [
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'HOME',
  'PATH',
  'SSH_AUTH_SOCK',
  'GIT_SSH_COMMAND',
  'LANG',
] as const;

const RUN_TIMEOUT_MS = 15_000;

export function defaultFinalizerRunner(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<FinalizerCommandResult> {
  return new Promise<FinalizerCommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env: options.env,
        // Never a shell: the argv array is the complete command.
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        error: (error as Error).message,
      });
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(1_000, options.timeoutMs));
    timer.unref?.();

    const finish = (code: number | null, error: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: error === null && !timedOut && code === 0,
        code,
        stdout,
        stderr,
        error: error ?? (timedOut ? 'systemd-run 超时' : null),
      });
    };
    child.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(null, code === 'ENOENT' ? 'systemd-run 不存在' : (error as Error).message);
    });
    child.on('close', (code) => finish(code, null));
  });
}

function mergedEnv(overrides: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
  return { ...process.env, ...(overrides ?? {}) };
}

/** Build the complete argv + unit name without executing anything. */
export function buildFinalizerInvocation(options: LaunchFinalizerOptions): FinalizerInvocation {
  const jobId = Math.trunc(options.job.id);
  if (!Number.isFinite(jobId) || jobId <= 0) throw new Error('dev job id 不合法');
  const port = Math.trunc(options.port);
  if (!Number.isFinite(port) || port <= 0) throw new Error('health port 不合法');

  const repoRoot = path.resolve(options.repoRoot);
  const dbPath = path.resolve(options.dbPath);
  const scriptPath = path.resolve(repoRoot, 'scripts', 'dev-finalizer.mjs');
  const logPath = path.resolve(repoRoot, 'logs', `dev-finalizer-${jobId}.log`);
  const unit = `dev-finalize-${jobId}`;
  const env = mergedEnv(options.env);
  // HOME/PATH are required by git and node; never rely on the transient unit
  // inheriting them from the caller.
  if (!env.HOME) env.HOME = homedir();
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  const nodePath = path.resolve(options.nodePath ?? process.execPath);

  const argv: string[] = [
    '--user',
    '--collect',
    '--no-block',
    `--unit=${unit}`,
    `--working-directory=${repoRoot}`,
  ];
  for (const key of REQUIRED_ENV_KEYS) {
    const value = env[key];
    if (typeof value !== 'string' || value === '') continue;
    argv.push(`--setenv=${key}=${value}`);
  }
  argv.push(
    nodePath,
    scriptPath,
    '--job-id',
    String(jobId),
    '--db',
    dbPath,
    '--repo',
    repoRoot,
    '--service',
    options.service,
    '--port',
    String(port),
    '--prev-sha',
    options.prevSha,
    '--merge-sha',
    options.mergeSha,
    '--expected-schema',
    options.expectedSchema,
    '--log',
    logPath,
  );

  return { unit, argv, env, scriptPath, logPath };
}

/**
 * Start the transient finalizer unit. Returns `ok=false` for a spawn failure or
 * a non-zero `systemd-run`; the unit name is always returned so the caller can
 * log/observe it. This does not wait for the deploy: `--no-block` is used.
 */
export async function launchFinalizer(
  options: LaunchFinalizerOptions,
): Promise<LaunchFinalizerResult> {
  let invocation: FinalizerInvocation;
  try {
    invocation = buildFinalizerInvocation(options);
  } catch (error) {
    return {
      ok: false,
      unit: '',
      argv: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const runner = options.runner ?? defaultFinalizerRunner;
  const result = await runner('systemd-run', invocation.argv, {
    env: invocation.env,
    timeoutMs: RUN_TIMEOUT_MS,
  });
  return {
    ok: result.ok,
    unit: invocation.unit,
    argv: invocation.argv,
    error: result.ok
      ? null
      : (result.error ??
        (result.stderr.trim() !== ''
          ? result.stderr.trim()
          : `systemd-run 退出码 ${result.code ?? 'null'}`)),
  };
}

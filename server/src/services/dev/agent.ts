/**
 * Slice 2B2 — real OpenCode driver.
 *
 * OpenCode V2 ships a built-in `/goal <objective>` command (the `GoalPlugin`
 * keeps re-prompting the same session until an internal reviewer reports
 * completion, or rounds/stalls are exhausted). We try it first:
 *
 *   opencode run --standalone --auto --format json --agent dev-autopilot \\
 *     --title dev-<id> "/goal <objective>"
 *
 * If that does not produce a commit + clean worktree (older CLI without
 * `/goal`, goal paused, or the model simply stopped), a judge loop takes over:
 * a plain prompt round, then up to `maxFallbackRounds` continuations on the
 * same session via `--session <id>`. Every round is judged from git state
 * (`base..HEAD` commit count + `git status --porcelain`), never from model
 * prose. A failed/timeout/cancelled round terminates the job; we never report a
 * fabricated success.
 *
 * `--format json` output is streamed to the job log for evidence, not used as a
 * correctness signal. The session id is extracted best-effort; `null` is fine.
 *
 * Flow: sandbox preflight → per-job LLM proxy → config/brief inside jobHome →
 * bwrap → round(s) → structured result.
 */

import { execFile } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadQqLlmConfig, type QqLlmConfig } from '../qq/llm.ts';
import {
  buildDevAgentConfig,
  homeOpencodeConfigDir,
  renderAgentBrief,
  writeAgentConfig,
  type WrittenAgentConfig,
} from './agent-config.ts';
import { proxySessionId, startDevLlmProxy, type DevLlmProxy } from './llm-proxy.ts';
import type { DevAgentOutcome, DevAgentRequest } from './runner.ts';
import {
  detectBwrapSupport,
  runInSandbox,
  type BwrapSupport,
  type RunInSandboxResult,
} from './sandbox.ts';
import type { DevJob } from './types.ts';

/** OpenCode's own objective budget; the CLI prompt is truncated well below OS limits. */
export const AGENT_OBJECTIVE_MAX = 4000;
/** `/goal ` prefix for the first attempt. */
export const AGENT_GOAL_PREFIX = '/goal ';
/** Plain-prompt rounds after a failed/incomplete `/goal` attempt (total, including the first). */
export const AGENT_MAX_FALLBACK_ROUNDS = 5;

/**
 * Always the last objective line, never truncated. Mirrors the enforceable diff
 * policy so the agent is not rejected for something it was never told.
 */
export const AGENT_POLICY_LINE =
  '自检：不删表/不改已有迁移/不改 package.json/不写真实密钥（测试夹具用占位符）/运行时代码只允许带 WHERE 的 DELETE；受保护路径（services/dev、services/qq、auth、settings、迁移、依赖）只出分支。';

/* --------------------------------------------------------------- invocation */

export interface OpencodeInvocationInput {
  repoDir: string;
  configDir: string;
  job: Pick<DevJob, 'id' | 'title'>;
  /** Goal text from the brief (already human-readable). */
  goal: string;
  /** Absolute path of the brief the agent should read first. */
  briefPath?: string;
  /** Default true: try `/goal` before any judge loop (2B2). */
  useGoal?: boolean;
}

export interface OpencodeInvocation {
  command: 'run';
  args: string[];
  /** The prompt passed as the last argument (with `/goal ` when enabled). */
  message: string;
  objective: string;
  usedGoalCommand: boolean;
}

function renderObjective(input: OpencodeInvocationInput, withGoalPrefix: boolean): string {
  const budget = withGoalPrefix ? AGENT_OBJECTIVE_MAX - AGENT_GOAL_PREFIX.length : AGENT_OBJECTIVE_MAX;
  const header = [
    `任务 #${input.job.id}：${input.job.title}`,
    input.briefPath ? `完整简报：${input.briefPath}` : '',
    `仓库根目录：${input.repoDir}（只允许在此目录内工作）`,
    '先阅读 AGENTS.md 并遵守；完成后在当前分支提交 commit，保持工作区干净；不要 push，不要重启服务。',
  ]
    .filter((part) => part !== '')
    .join('\n');
  // The policy line is pinned to the tail: reserve its space first, then spend
  // the remainder on the header and the (possibly huge) goal.
  const headerRoom = Math.max(0, budget - AGENT_POLICY_LINE.length - 1);
  const headerText = header.length > headerRoom ? header.slice(0, headerRoom) : header;
  const usedWithoutGoal = headerText.length + 1 + AGENT_POLICY_LINE.length;
  const goalRoom = Math.max(0, budget - usedWithoutGoal - 1);
  const goalText = input.goal ? input.goal.slice(0, goalRoom) : '';
  return [headerText, goalText, AGENT_POLICY_LINE]
    .filter((part) => part !== '')
    .join('\n');
}

/** Build the exact first-round `opencode run` argv. Pure so tests can pin it. */
export function buildOpencodeInvocation(input: OpencodeInvocationInput): OpencodeInvocation {
  const usedGoalCommand = input.useGoal !== false;
  const objective = renderObjective(input, usedGoalCommand);
  const message = usedGoalCommand ? `${AGENT_GOAL_PREFIX}${objective}` : objective;
  return {
    command: 'run',
    args: [
      'run',
      '--standalone',
      '--auto',
      '--format',
      'json',
      '--agent',
      'dev-autopilot',
      '--title',
      `dev-${input.job.id}`,
      message,
    ],
    message,
    objective,
    usedGoalCommand,
  };
}

export interface FallbackInvocationInput {
  repoDir: string;
  job: Pick<DevJob, 'id' | 'title'>;
  goal: string;
  briefPath?: string;
  /** Session from a previous round; when absent a fresh session is created. */
  sessionId?: string | null;
  /** Judgement from the previous round, quoted back to the model. */
  previousReason?: string | null;
}

/** Plain-prompt / continuation argv used by the judge loop. */
export function buildFallbackInvocation(input: FallbackInvocationInput): OpencodeInvocation {
  const base = renderObjective(
    {
      repoDir: input.repoDir,
      configDir: '',
      job: input.job,
      goal: input.goal,
      briefPath: input.briefPath,
    },
    false,
  );
  const message =
    input.sessionId && input.sessionId !== ''
      ? [
          '继续同一个任务，直到完成并提交 commit（不要 push、不要重启服务）。',
          `目标：${input.goal}`,
          input.previousReason ? `上一轮检查结果：${input.previousReason}` : '',
          '请继续修改当前仓库；完成后运行 git add -A && git commit，并保持工作区干净。',
        ]
          .filter((line) => line !== '')
          .join('\n')
          .slice(0, AGENT_OBJECTIVE_MAX)
      : base;
  const args = [
    'run',
    '--standalone',
    '--auto',
    '--format',
    'json',
    '--agent',
    'dev-autopilot',
  ];
  if (input.sessionId && input.sessionId !== '') args.push('--session', input.sessionId);
  else args.push('--title', `dev-${input.job.id}-fallback`);
  args.push(message);
  return { command: 'run', args, message, objective: base, usedGoalCommand: false };
}

/* -------------------------------------------------------------- git judge */

export interface AgentProgress {
  done: boolean;
  commits: number;
  clean: boolean;
  head: string | null;
  reason: string;
}

/** Run a read-only git command on the host (the clone, never the live repo). */
function gitOutput(repoDir: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', repoDir, ...args],
      {
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr || error.message)));
        else resolve(String(stdout));
      },
    );
  });
}

/**
 * Deterministic completion check: at least one commit after `baseSha` and a
 * clean worktree. Model self-reports are never trusted.
 */
export async function judgeAgentProgress(input: {
  repoDir: string;
  baseSha: string | null;
}): Promise<AgentProgress> {
  try {
    const head = (await gitOutput(input.repoDir, ['rev-parse', 'HEAD'])).trim();
    if (!input.baseSha) {
      return { done: false, commits: 0, clean: false, head, reason: '缺少 base commit，无法判定是否产生新提交' };
    }
    const rawCount = (await gitOutput(input.repoDir, [
      'rev-list',
      '--count',
      `${input.baseSha}..HEAD`,
    ])).trim();
    const commits = Number.parseInt(rawCount, 10);
    const commitsCount = Number.isFinite(commits) ? commits : 0;
    const status = (await gitOutput(input.repoDir, ['status', '--porcelain'])).trim();
    const clean = status === '';
    if (commitsCount <= 0) {
      return { done: false, commits: 0, clean, head, reason: '尚未产生新提交' };
    }
    if (!clean) {
      return {
        done: false,
        commits: commitsCount,
        clean: false,
        head,
        reason: '工作区仍有未提交改动',
      };
    }
    return { done: true, commits: commitsCount, clean: true, head, reason: '已产生提交且工作区干净' };
  } catch (error) {
    return {
      done: false,
      commits: 0,
      clean: false,
      head: null,
      reason: sanitizeAgentError(error),
    };
  }
}

/* ------------------------------------------------------------------- agent */

export type DevAgentMode = 'goal' | 'prompt' | 'fallback';

export interface DevAgentDeps {
  /** Defaults to `$OPENCODE_BIN` or `~/.opencode/bin/opencode` when present. */
  opencodeBin?: string;
  nodeBin?: string;
  bwrapBin?: string;
  /** Shared dependency tree mounted read-only at `<repo>/node_modules`. */
  nodeModules?: string | null;
  /** Per-job workspace root. Defaults to the clone's parent directory. */
  jobRoot?: string;
  homeDir?: string;
  /** Defaults to `<homeDir>/.config/opencode` (the only mounted config path). */
  configDir?: string;
  /** Extra sandbox env (never the real key). */
  env?: Record<string, string>;
  extraRoPaths?: string[];
  extraRwPaths?: string[];
  loadLlmConfig?: () => Pick<QqLlmConfig, 'baseUrl' | 'model' | 'apiKey'>;
  startProxy?: (input: Parameters<typeof startDevLlmProxy>[0]) => Promise<DevLlmProxy>;
  runSandbox?: (input: Parameters<typeof runInSandbox>[0]) => Promise<RunInSandboxResult>;
  detectSandbox?: (bwrapBin?: string) => Promise<BwrapSupport>;
  judgeProgress?: (input: { repoDir: string; baseSha: string | null }) => Promise<AgentProgress>;
  onSpawn?: (pid: number | null) => void;
  now?: () => Date;
  maxFallbackRounds?: number;
}

export interface DevAgentRunResult extends DevAgentOutcome {
  timedOut?: boolean;
  cancelled?: boolean;
  exitCode?: number | null;
  logPath?: string | null;
  configPath?: string | null;
  proxyBaseUrl?: string | null;
  mode?: DevAgentMode | null;
  rounds?: number;
  goalExitCode?: number | null;
  goalRecognized?: boolean | null;
  sandboxUnavailable?: boolean;
  sandboxReason?: string | null;
  detail?: string | null;
}

const MAX_ERROR_LENGTH = 200;

/** Never echo a key/token; keep only a short stable reason. */
export function sanitizeAgentError(
  raw: unknown,
  secrets: readonly string[] = [],
  maxLength = MAX_ERROR_LENGTH,
): string {
  let text = raw instanceof Error ? raw.message : String(raw ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('***');
  }
  text = text
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return 'agent_error';
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function defaultOpencodeBin(): string {
  const fromEnv = String(process.env.OPENCODE_BIN ?? '').trim();
  return fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.opencode', 'bin', 'opencode');
}

/** Extract a session id from `--format json` output, best effort only. */
export function extractSessionId(output: string): string | null {
  const pattern = /"session(?:[_-]?id|ID)"\s*:\s*"([^"]+)"/i;
  const match = pattern.exec(String(output ?? ''));
  return match?.[1] ?? null;
}

/**
 * Best-effort evidence that OpenCode's built-in `/goal` GoalPlugin actually
 * activated. OpenCode v2.2.5 `run` sends `/goal …` as ordinary prompt text (the
 * command transform is TUI-only), so this stays false there. We still keep the
 * `/goal` first attempt for builds where it does activate.
 */
export function detectGoalActivation(output: string): boolean {
  return /"type"\s*:\s*"goal|"goalID"\s*:|goal continuation/i.test(String(output ?? ''));
}

async function prepareBrief(request: DevAgentRequest, homeDir: string): Promise<string> {
  const target = path.join(homeDir, 'brief.md');
  try {
    await copyFile(request.briefPath, target);
    return target;
  } catch {
    const text = renderAgentBrief({
      jobId: request.jobId,
      jobTitle: request.job.title,
      requestText: request.job.requestText,
      brief: request.job.brief,
      model: '',
      proxyBaseUrl: '',
      proxyToken: '',
    });
    await writeFile(target, text, { encoding: 'utf8', mode: 0o600 });
    return target;
  }
}

interface RoundInput {
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
  homeDir: string;
  repoDir: string;
  logDir: string;
  signal?: AbortSignal;
  opencodeBin: string;
  nodeBin: string;
  nodeModules: string | null;
  bwrapBin?: string;
  extraRoPaths: string[];
  extraRwPaths: string[];
  onSpawn?: (pid: number | null) => void;
}

/**
 * Real agent runner factory. Wired as the production default by
 * `workers/dev-worker.ts`; only runs when `qqDevEnabled` is on.
 */
export function createDevAgentRunner(
  deps: DevAgentDeps = {},
): (request: DevAgentRequest) => Promise<DevAgentRunResult> {
  return async (request: DevAgentRequest): Promise<DevAgentRunResult> => {
    const loadConfig = deps.loadLlmConfig ?? loadQqLlmConfig;
    const config = loadConfig();
    if (!config || typeof config.apiKey !== 'string' || config.apiKey === '') {
      return {
        ok: false,
        error: '模型凭据未配置（需要在设置中配置 LLM API Key）',
        detail: 'credentials_missing',
      };
    }

    const jobRoot = path.resolve(deps.jobRoot ?? path.dirname(request.repoDir));
    const homeDir = path.resolve(deps.homeDir ?? path.join(jobRoot, 'home'));
    const configDir = path.resolve(deps.configDir ?? homeOpencodeConfigDir(homeDir));
    const opencodeBin = path.resolve(deps.opencodeBin ?? defaultOpencodeBin());
    const nodeBin = deps.nodeBin ? path.resolve(deps.nodeBin) : process.execPath;
    const startProxy = deps.startProxy ?? startDevLlmProxy;
    const sandboxRun = deps.runSandbox ?? runInSandbox;
    const detectSandbox = deps.detectSandbox ?? detectBwrapSupport;
    const judge = deps.judgeProgress ?? judgeAgentProgress;
    const maxRounds = Math.max(1, deps.maxFallbackRounds ?? AGENT_MAX_FALLBACK_ROUNDS);
    const nodeModules = deps.nodeModules ?? null;
    const secrets: string[] = [config.apiKey];

    // Fail fast and structurally: a host without bwrap/userns is not an
    // `opencode_exit_N`; it is `sandbox_unavailable`.
    try {
      const support = await detectSandbox(deps.bwrapBin);
      if (!support.available) {
        return {
          ok: false,
          error: 'sandbox_unavailable',
          detail: sanitizeAgentError(support.reason ?? 'bwrap 不可用'),
          sandboxUnavailable: true,
          sandboxReason: sanitizeAgentError(support.reason ?? 'bwrap 不可用'),
        };
      }
    } catch (error) {
      const reason = sanitizeAgentError(error);
      return {
        ok: false,
        error: 'sandbox_unavailable',
        detail: reason,
        sandboxUnavailable: true,
        sandboxReason: reason,
      };
    }

    const deadlineAt = Date.now() + Math.max(1_000, request.timeoutMs);
    const remaining = (): number => Math.max(1_000, deadlineAt - Date.now());

    let proxy: DevLlmProxy | null = null;
    let pid: number | null = null;
    let logPath: string | null = null;
    let configPath: string | null = null;
    let proxyBaseUrl: string | null = null;
    let sessionId: string | null = request.repair?.sessionId ?? null;
    let rounds = 0;
    let goalExitCode: number | null = null;
    let goalRecognized: boolean | null = null;

    const baseResult = (
      extra: Partial<DevAgentRunResult> & { ok: boolean },
    ): DevAgentRunResult => ({
      pid,
      logPath,
      configPath,
      proxyBaseUrl,
      sessionId,
      rounds,
      goalExitCode,
      goalRecognized,
      ...extra,
    });

    const runRound = async (args: string[], env: Record<string, string>) => {
      const result = await sandboxRun({
        jobRepo: request.repoDir,
        nodeModules,
        jobHome: homeDir,
        opencodeBin,
        nodeBin,
        command: opencodeBin,
        args,
        cwd: request.repoDir,
        env,
        extraRoPaths: deps.extraRoPaths ?? [],
        extraRwPaths: deps.extraRwPaths ?? [],
        logDir: request.logDir,
        logName: 'agent.log',
        timeoutMs: remaining(),
        signal: request.signal,
        bwrapBin: deps.bwrapBin,
        onSpawn: (spawnedPid) => {
          pid = spawnedPid;
          deps.onSpawn?.(spawnedPid);
        },
      });
      logPath = result.logPath;
      if (sessionId === null) sessionId = extractSessionId(result.outputTail);
      return result;
    };

    /** Convert a sandbox result into a terminal failure, or `null` to continue. */
    const terminalFailure = (run: RunInSandboxResult): DevAgentRunResult | null => {
      if (run.cancelled) {
        return baseResult({ ok: false, cancelled: true, error: 'agent_cancelled', exitCode: run.exitCode });
      }
      if (run.timedOut) {
        return baseResult({ ok: false, timedOut: true, error: 'agent_timeout', exitCode: run.exitCode });
      }
      if (run.sandboxUnavailable) {
        const reason = run.sandboxReason ?? 'bwrap 无法建立沙箱';
        return baseResult({
          ok: false,
          error: 'sandbox_unavailable',
          sandboxUnavailable: true,
          sandboxReason: sanitizeAgentError(reason, secrets),
          detail: sanitizeAgentError(reason, secrets),
          exitCode: run.exitCode,
        });
      }
      if (run.spawnError !== null) {
        return baseResult({
          ok: false,
          error: sanitizeAgentError(run.spawnError, secrets),
          exitCode: run.exitCode,
        });
      }
      return null;
    };

    try {
      proxy = await startProxy({
        upstreamBaseUrl: config.baseUrl,
        apiKey: config.apiKey,
        model: config.model,
        sessionId: proxySessionId(request.jobId),
      });
      secrets.push(proxy.token);
      proxyBaseUrl = proxy.baseUrl;

      await mkdir(homeDir, { recursive: true });
      const written: WrittenAgentConfig = await writeAgentConfig(configDir, {
        jobId: request.jobId,
        jobTitle: request.job.title,
        requestText: request.job.requestText,
        brief: request.job.brief,
        model: config.model,
        proxyBaseUrl: proxy.baseUrl,
        proxyToken: proxy.token,
      });
      configPath = written.configPath;
      const briefPath = await prepareBrief(request, homeDir);
      const sandboxEnv: Record<string, string> = {
        ...(deps.env ?? {}),
        DEV_AGENT_LLM_KEY: proxy.token,
        // Both point inside the writable job home; the sandbox mounts it.
        OPENCODE_CONFIG: written.configPath,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      };

      const startedSha =
        request.baseSha ??
        ((await gitOutput(request.repoDir, ['rev-parse', 'HEAD']).catch(() => '')).trim() || null);

      const goalInvocation = buildOpencodeInvocation({
        repoDir: request.repoDir,
        configDir,
        job: { id: request.job.id, title: request.job.title },
        goal: request.job.brief?.goal ?? request.job.title,
        briefPath,
      });

      /* ------------------------------------------------------------ /goal */
      // A repair round must continue the existing session with the policy
      // violations, so it skips `/goal` and goes straight to the judge loop.
      if (!request.repair && !request.signal?.aborted) {
        rounds += 1;
        const goalRun = await runRound(goalInvocation.args, sandboxEnv);
        goalExitCode = goalRun.exitCode;
        goalRecognized = detectGoalActivation(goalRun.outputTail);
        const failed = terminalFailure(goalRun);
        if (failed) return failed;
        if (goalRun.exitCode === 0) {
          const progress = await judge({ repoDir: request.repoDir, baseSha: startedSha });
          if (progress.done) {
            return baseResult({
              ok: true,
              mode: goalRecognized ? 'goal' : 'prompt',
              exitCode: 0,
              sessionId,
            });
          }
        }
        // `/goal` missing/paused/no commit → deterministic judge loop below.
      }

      if (request.signal?.aborted) {
        return baseResult({ ok: false, cancelled: true, error: 'agent_cancelled', mode: null });
      }

      /* ------------------------------------------------------- judge loop */
      let lastReason: string | null = request.repair
        ? `策略拒绝：${request.repair.reasons.join('；')}`
        : null;
      // One repair round only: the runner re-evaluates the diff afterwards.
      let roundsLeft = request.repair ? 1 : maxRounds;
      while (roundsLeft > 0) {
        if (request.signal?.aborted) {
          return baseResult({ ok: false, cancelled: true, error: 'agent_cancelled', mode: 'fallback' });
        }
        roundsLeft -= 1;
        rounds += 1;
        const invocation = buildFallbackInvocation({
          repoDir: request.repoDir,
          job: { id: request.job.id, title: request.job.title },
          goal: request.job.brief?.goal ?? request.job.title,
          briefPath,
          sessionId,
          previousReason: lastReason,
        });
        const run = await runRound(invocation.args, sandboxEnv);
        const failed = terminalFailure(run);
        if (failed) return { ...failed, mode: 'fallback' };
        if (run.exitCode !== 0) {
          return baseResult({
            ok: false,
            mode: 'fallback',
            exitCode: run.exitCode,
            error: `opencode_exit_${run.exitCode === null ? 'null' : run.exitCode}`,
          });
        }
        const progress = await judge({ repoDir: request.repoDir, baseSha: startedSha });
        if (progress.done) {
          return baseResult({
            ok: true,
            mode: 'fallback',
            exitCode: 0,
            sessionId,
          });
        }
        lastReason = progress.reason;
        if (sessionId === null) {
          // Without a session we can still retry with a fresh prompt, but we
          // make the degradation explicit in the result detail.
          lastReason = `${progress.reason}（无 session id，下一轮重新开始）`;
        }
      }

      return baseResult({
        ok: false,
        mode: 'fallback',
        exitCode: 0,
        error: 'goal_incomplete',
        detail: sanitizeAgentError(lastReason ?? `${maxRounds} 轮后仍未完成`, secrets),
      });
    } catch (error) {
      return baseResult({
        ok: false,
        error: sanitizeAgentError(error, secrets),
      });
    } finally {
      if (proxy) {
        try {
          await proxy.close();
        } catch {
          /* closing is best effort */
        }
      }
    }
  };
}

/** Shared singleton used by the production worker. */
export const realDevAgentRunner = createDevAgentRunner({
  opencodeBin: defaultOpencodeBin(),
  // Read-only shared dependency tree; the clone itself has no node_modules.
  nodeModules: path.resolve(import.meta.dirname, '..', '..', '..', '..', 'node_modules'),
});

/** Convenience: the default deps object for the production runner. */
export function defaultDevAgentDeps(): DevAgentDeps {
  const repoNodeModules = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'node_modules');
  return {
    opencodeBin: defaultOpencodeBin(),
    nodeModules: repoNodeModules,
  };
}

/** Re-export so callers do not need to import agent-config directly. */
export { buildDevAgentConfig };

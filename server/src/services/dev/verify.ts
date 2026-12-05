/**
 * Slice 2A deterministic verification selection + execution.
 *
 * `selectVerification` implements `AGENTS.md §7.2` as pure code: changed paths →
 * S/M/L + the concrete `server/test/*.test.ts` files. Anything we cannot narrow
 * (app.ts, db/index.ts, testing harness, package.json, migrations, unknown
 * modules) escalates to L, which runs the full suite.
 *
 * `runVerification` runs on the fresh branch-tip clone produced by
 * `git.cloneLocalBranch`, never on the agent workspace. The command runner is
 * injectable so unit tests never execute the real suite.
 */

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isGeneratedAsset } from './policy.ts';

export type VerifyLevel = 'S' | 'M' | 'L';

export interface VerifyCommand {
  /** Stable log basename. */
  name: string;
  command: string;
  args: string[];
}

export interface VerificationPlan {
  level: VerifyLevel;
  /** Repo-relative test file paths, e.g. `server/test/55-bare-episode-parse.test.ts`. */
  testFiles: string[];
  commands: VerifyCommand[];
  buildWeb: boolean;
  reason: string;
}

const LEVEL_ORDER: Record<VerifyLevel, number> = { S: 0, M: 1, L: 2 };

const TEST_FILES: Record<string, string> = {
  '00': '00-smoke.test.ts',
  '01': '01-access.test.ts',
  '02': '02-telegram.test.ts',
  '03': '03-catalog.test.ts',
  '04': '04-download.test.ts',
  '05': '05-schedule.test.ts',
  '06': '06-recovery.test.ts',
  '07': '07-storage.test.ts',
  '09': '09-backup.test.ts',
  '10': '10-playwright-adapter.test.ts',
  '11': '11-proxy-settings.test.ts',
  '12': '12-telegram-restore.test.ts',
  '13': '13-manual-tasks.test.ts',
  '15': '15-qq-workflow.test.ts',
  '17': '17-coverage-feedback.test.ts',
  '18': '18-quality-4k.test.ts',
  '20': '20-aired-boundary.test.ts',
  '21': '21-qq-llm-intent.test.ts',
  '22': '22-metadata.test.ts',
  '23': '23-metadata-e2e.test.ts',
  '24': '24-metadata-overwrite.test.ts',
  '26': '26-metadata-extended.test.ts',
  '27': '27-media-type.test.ts',
  '28': '28-movie-mode.test.ts',
  '29': '29-metadata-auto-apply.test.ts',
  '30-metadata-merge': '30-metadata-merge.test.ts',
  '31-static-delivery': '31-static-delivery.test.ts',
  '31-storage-free-bytes': '31-storage-free-bytes.test.ts',
  '32-missing-episode-governance': '32-missing-episode-governance.test.ts',
  '32-qq-reliability': '32-qq-reliability.test.ts',
  '33-json-compression': '33-json-compression.test.ts',
  '34': '34-task-pagination.test.ts',
  '35': '35-qq-chat-reply.test.ts',
  '36': '36-initial-backfill.test.ts',
  '37': '37-coverage-downloadable.test.ts',
  '38': '38-initial-catchup.test.ts',
  '39': '39-task-retirement.test.ts',
  '40': '40-episode-fallback.test.ts',
  '43': '43-search-bind.test.ts',
  '44': '44-search-seed.test.ts',
  '45': '45-completion-card.test.ts',
  '47': '47-json-tables-phase2.test.ts',
  '49': '49-task-push-all-groups.test.ts',
  '50': '50-qq-autopick-source.test.ts',
  '51': '51-size-floor-accept.test.ts',
  '53': '53-movie-completion.test.ts',
  '54': '54-auto-switch-source.test.ts',
  '55': '55-bare-episode-parse.test.ts',
  '66': '66-dev-jobs.test.ts',
  '67': '67-dev-runner.test.ts',
  '68': '68-dev-git.test.ts',
  '69': '69-dev-policy.test.ts',
  '70': '70-dev-sandbox.test.ts',
  '71': '71-dev-agent.test.ts',
  '72': '72-dev-opencode.test.ts',
  '73': '73-dev-health.test.ts',
  '74': '74-dev-finalizer.test.ts',
  '75': '75-dev-automerge.test.ts',
  '100': '100-watchdog-rules.test.ts',
  '101': '101-watchdog-store.test.ts',
  '102': '102-watchdog-tick.test.ts',
  '103': '103-watchdog-route.test.ts',
};

interface ModuleRule {
  id: string;
  pattern: RegExp;
  level: VerifyLevel;
  tests: string[];
  reason: string;
}

const MODULE_RULES: readonly ModuleRule[] = [
  {
    id: 'matcher',
    pattern: /^server\/src\/services\/matcher\.ts$/,
    level: 'M',
    tests: ['55', '51', '03', '18', '28'],
    reason: 'matcher（解析/匹配/画质/体积）',
  },
  {
    id: 'scheduler',
    pattern: /^server\/src\/services\/scheduler\.ts$/,
    level: 'M',
    tests: ['54', '44', '40', '38', '36', '05', '39', '32-missing-episode-governance'],
    reason: 'scheduler（tick/扫描/补集/seed/换源）',
  },
  {
    id: 'catalog',
    pattern: /^server\/src\/services\/catalog\.ts$/,
    level: 'M',
    tests: ['03', '04', '05', '17', '27', '36', '38', '40', '44', '50', '51', '54'],
    reason: 'catalog（共享数据层）',
  },
  {
    id: 'coverage',
    pattern: /^server\/src\/services\/coverage\.ts$/,
    level: 'S',
    tests: ['17', '20', '28', '37', '45', '53'],
    reason: 'coverage（覆盖/完结/进度）',
  },
  {
    id: 'download',
    pattern: /^server\/src\/services\/(?:download|task-queue)\.ts$/,
    level: 'M',
    tests: ['04', '13', '34', '39', '49', '07'],
    reason: 'download/task-queue（任务/推送/退役）',
  },
  {
    id: 'qq',
    pattern: /^server\/src\/services\/qq\//,
    level: 'M',
    tests: ['15', '21', '32-qq-reliability', '35', '43', '50', '51'],
    reason: 'QQ 工作流模块',
  },
  {
    id: 'metadata',
    pattern: /^server\/src\/services\/metadata\//,
    level: 'S',
    tests: ['22', '23', '24', '26', '27', '29', '30-metadata-merge'],
    reason: 'metadata 模块',
  },
  {
    id: 'storage',
    pattern: /^server\/src\/services\/(?:archive|reconcile)\.ts$/,
    level: 'M',
    tests: ['06', '07', '31-storage-free-bytes', '33-json-compression'],
    reason: '归档/存储/对账',
  },
  {
    id: 'backup',
    pattern: /^server\/src\/services\/backup\.ts$/,
    level: 'S',
    tests: ['09', '06'],
    reason: '备份/恢复',
  },
  {
    id: 'telegram',
    pattern: /^server\/src\/adapters\/|^server\/src\/services\/telegram/,
    level: 'S',
    tests: ['02', '10', '12'],
    reason: 'Telegram 适配/恢复',
  },
  {
    // 值守自带检测/规则/状态机/自动建单四层；豁免清单必须覆盖它们的全部用例，
    // 否则「改坏检测」能被更小的测试集合放行。路由用例 103 覆盖 API 与网页契约。
    id: 'watchdog',
    pattern: /^server\/src\/services\/watchdog\//,
    level: 'M',
    tests: ['100', '101', '102', '103'],
    reason: '自动值守（检测/规则/状态机/自动修复）',
  },
  {
    id: 'watchdog-worker',
    pattern: /^server\/src\/workers\/watchdog-worker\.ts$/,
    level: 'M',
    tests: ['102'],
    reason: '自动值守 worker',
  },
  {
    id: 'watchdog-route',
    pattern: /^server\/src\/routes\/watchdog\.ts$/,
    level: 'M',
    tests: ['103', '00', '01'],
    reason: '自动值守路由',
  },
  {
    id: 'access',
    pattern:
      /^server\/src\/routes\/|^server\/src\/services\/(?:auth|access|static|proxy)[^/]*\.ts$/,
    level: 'M',
    tests: ['00', '01', '31-static-delivery', '11'],
    reason: '访问/认证/静态交付/代理',
  },
  {
    id: 'dev',
    pattern: /^server\/src\/services\/dev\//,
    level: 'M',
    tests: ['66', '67', '68', '69', '70', '71', '72', '73', '74', '75'],
    reason: 'Dev 执行器',
  },
  {
    // The finalizer runs outside the application process and owns restart,
    // health, rollback and `push main`. Any change here must be exercised by
    // the full suite instead of a narrowed module set.
    id: 'dev-finalizer-script',
    pattern: /^scripts\/dev-finalizer\.mjs$/,
    level: 'L',
    tests: ['74', '75'],
    reason: 'Dev finalizer 脚本（进程外部署）',
  },
  {
    id: 'events',
    pattern: /^server\/src\/events\.ts$/,
    level: 'M',
    tests: ['00', '01'],
    reason: '事件审计',
  },
];

/** Paths that force the full suite regardless of what else changed. */
const FULL_SUITE_PATTERNS: readonly RegExp[] = [
  /^server\/src\/app\.ts$/,
  /^server\/src\/db\/index\.ts$/,
  /^server\/src\/index\.ts$/,
  /^server\/src\/testing\//,
  /^server\/src\/db\/migrations\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^npm-shrinkwrap\.json$/,
  /^pnpm-lock\.yaml$/,
  /^yarn\.lock$/,
  /^tsconfig\.json$/,
  /^vite\.config\.ts$/,
];

function testPath(id: string): string {
  return `server/test/${TEST_FILES[id] ?? `${id}.test.ts`}`;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function maxLevel(a: VerifyLevel, b: VerifyLevel): VerifyLevel {
  return LEVEL_ORDER[a] >= LEVEL_ORDER[b] ? a : b;
}

function isFrontend(file: string): boolean {
  return file.startsWith('web/src/') || file.startsWith('web/');
}

function isDoc(file: string): boolean {
  return /^(?:docs\/|.*\.md$)/.test(file);
}

function isTestFile(file: string): boolean {
  return /^server\/test\/.+\.test\.ts$/.test(file);
}

/** True only for a docs/README-only diff (no code, no config). */
function docsOnly(files: string[]): boolean {
  return files.length > 0 && files.every((file) => isDoc(file));
}

function buildCommands(testFiles: string[], level: VerifyLevel, hasFrontend = false): VerifyCommand[] {
  const commands: VerifyCommand[] = [];
  if (level === 'L') {
    commands.push({ name: 'npm-test', command: 'npm', args: ['test'] });
  } else if (testFiles.length > 0) {
    commands.push({
      name: 'node-test',
      command: 'node',
      args: ['--test', '--test-concurrency=1', ...testFiles],
    });
  }
  commands.push({ name: 'tsc', command: 'npx', args: ['tsc', '-p', 'tsconfig.json', '--noEmit'] });
  if (hasFrontend) {
    commands.push({ name: 'build-web', command: 'npm', args: ['run', 'build:web'] });
  }
  return commands;
}

/**
 * Map changed paths to the minimum defensible verification plan (§7.2/§7.3).
 * Deterministic: same input always yields the same level/tests/commands.
 */
export function selectVerification(files: string[]): VerificationPlan {
  const normalized = unique(
    files.map((file) => String(file ?? '').trim().replace(/^\.\//, '')).filter((file) => file !== ''),
  );

  if (normalized.length === 0) {
    return {
      level: 'L',
      testFiles: [],
      commands: [
        { name: 'npm-test', command: 'npm', args: ['test'] },
        {
          name: 'tsc',
          command: 'npx',
          args: ['tsc', '-p', 'tsconfig.json', '--noEmit'],
        },
      ],
      buildWeb: false,
      reason: '无文件列表，无法收窄 → L',
    };
  }

  const fullSuitePath = normalized.find((file) =>
    FULL_SUITE_PATTERNS.some((pattern) => pattern.test(file)),
  );
  // `build:web` outputs only exist because the frontend changed, so they keep
  // the frontend acceptance surface (tsc + build:web) even when the accompanying
  // `web/src/**` edit is not part of the same diff.
  const hasGeneratedAssets = normalized.some(isGeneratedAsset);
  const hasFrontend = hasGeneratedAssets || normalized.some(isFrontend);
  if (fullSuitePath) {
    return {
      level: 'L',
      testFiles: [],
      commands: buildCommands([], 'L', hasFrontend),
      buildWeb: hasFrontend,
      reason: `触及共享接缝（${fullSuitePath}）→ L`,
    };
  }

  const matchedRules: ModuleRule[] = [];
  const unmatched: string[] = [];
  for (const file of normalized) {
    const rule = MODULE_RULES.find((candidate) => candidate.pattern.test(file));
    if (rule) {
      if (!matchedRules.some((item) => item.id === rule.id)) matchedRules.push(rule);
    } else if (
      !isTestFile(file) &&
      !isFrontend(file) &&
      !isDoc(file) &&
      !isGeneratedAsset(file)
    ) {
      unmatched.push(file);
    }
  }

  if (unmatched.length > 0) {
    return {
      level: 'L',
      testFiles: [],
      commands: buildCommands([], 'L', hasFrontend),
      buildWeb: hasFrontend,
      reason: `无法收窄的路径（${unmatched[0]}）→ L`,
    };
  }

  if (docsOnly(normalized)) {
    return {
      level: 'S',
      testFiles: [],
      commands: buildCommands([], 'S'),
      buildWeb: false,
      reason: '仅文档改动 → S',
    };
  }

  const directTests = normalized.filter(isTestFile);
  let level: VerifyLevel = 'S';
  const tests: string[] = [...directTests];
  for (const rule of matchedRules) {
    level = maxLevel(level, rule.level);
    tests.push(...rule.tests.map(testPath));
  }
  if (hasFrontend) level = maxLevel(level, 'S');
  if (matchedRules.length >= 4) level = 'L';

  if (matchedRules.length === 0 && directTests.length === 0) {
    // Frontend-only or docs mixed with something else: tsc always applies.
    return {
      level,
      testFiles: [],
      commands: buildCommands([], level, hasFrontend),
      buildWeb: hasFrontend,
      reason: '仅前端/文档改动',
    };
  }

  const testFiles = unique(tests);
  const reason =
    matchedRules.length > 0
      ? matchedRules.map((rule) => rule.reason).join(' + ')
      : '仅测试文件改动';

  return {
    level,
    testFiles,
    commands: buildCommands(testFiles, level, hasFrontend),
    buildWeb: hasFrontend,
    reason,
  };
}

/* ---------------------------------------------------------------- execution */

export interface CommandOutcome {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  error: string | null;
}

export interface VerifyCommandContext {
  cwd: string;
  logDir: string;
  timeoutMs: number;
}

export type VerifyCommandRunner = (
  command: VerifyCommand,
  context: VerifyCommandContext,
) => Promise<CommandOutcome>;

export interface VerifyCommandResult extends VerifyCommand {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  logPath: string;
  error: string | null;
}

export interface RunVerificationInput {
  cwd: string;
  files: string[];
  logDir: string;
  runner?: VerifyCommandRunner;
  plan?: VerificationPlan;
  /** Per-command timeout. Defaults to 15 minutes. */
  timeoutMs?: number;
}

export interface RunVerificationResult {
  ok: boolean;
  level: VerifyLevel;
  commands: VerifyCommandResult[];
  failures: string[];
  logDir: string;
  plan: VerificationPlan;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;

function defaultRunner(logDir: string): VerifyCommandRunner {
  return (command, context) =>
    new Promise<CommandOutcome>((resolve) => {
      const started = Date.now();
      const logPath = path.join(logDir, `${command.name}.log`);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command.command, command.args, {
          cwd: context.cwd,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        void writeFile(
          logPath,
          `$ ${command.command} ${command.args.join(' ')}\nspawn error: ${(error as Error).message}\n`,
        );
        resolve({
          ok: false,
          code: null,
          timedOut: false,
          durationMs: Date.now() - started,
          error: (error as Error).message,
        });
        return;
      }
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, Math.max(1_000, context.timeoutMs));
      timer.unref?.();
      const finish = async (code: number | null, error: string | null): Promise<void> => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const header = [
          `$ ${command.command} ${command.args.join(' ')}`,
          `cwd: ${context.cwd}`,
          `exit: ${code === null ? 'null' : code}${timedOut ? ' (timed out)' : ''}`,
          '',
        ].join('\n');
        try {
          await writeFile(logPath, `${header}${stdout}\n--- stderr ---\n${stderr}\n`);
        } catch {
          /* evidence is best effort; the verdict still stands */
        }
        resolve({
          ok: !timedOut && error === null && code === 0,
          code,
          timedOut,
          durationMs: Date.now() - started,
          error,
        });
      };
      child.on('error', (error) => void finish(null, (error as Error).message));
      child.on('close', (code) => void finish(code, null));
    });
}

/**
 * Execute the plan sequentially and stop at the first failure. Returns the
 * verdict plus every command that ran and its log file, so the job row can
 * point at evidence.
 */
export async function runVerification(
  input: RunVerificationInput,
): Promise<RunVerificationResult> {
  const plan = input.plan ?? selectVerification(input.files);
  const logDir = path.resolve(input.logDir);
  await mkdir(logDir, { recursive: true });
  const runner = input.runner ?? defaultRunner(logDir);
  const timeoutMs = input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const commands: VerifyCommandResult[] = [];
  const failures: string[] = [];

  for (const command of plan.commands) {
    const outcome = await runner(command, { cwd: input.cwd, logDir, timeoutMs });
    commands.push({
      ...command,
      ...outcome,
      logPath: path.join(logDir, `${command.name}.log`),
    });
    if (!outcome.ok) {
      failures.push(
        outcome.timedOut ? `${command.name}:timeout` : `${command.name}:exit_${outcome.code ?? 'null'}`,
      );
      break;
    }
  }

  return {
    ok: failures.length === 0 && commands.length === plan.commands.length,
    level: plan.level,
    commands,
    failures,
    logDir,
    plan,
  };
}

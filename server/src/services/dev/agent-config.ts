/**
 * Per-job OpenCode V2 configuration + brief (Slice 2B1, wired for real in 2B2).
 *
 * The generated `opencode.json` never contains the real provider key. It only
 * knows a provider id (`devproxy`), the loopback proxy URL and the env var
 * `DEV_AGENT_LLM_KEY`, whose value is the per-job random token injected by the
 * sandbox environment.
 *
 * It must be written **inside the job home** (`<jobHome>/.config/opencode/`)
 * because that is the only writable path the bwrap sandbox mounts besides the
 * clone. `OPENCODE_CONFIG` and `XDG_CONFIG_HOME` point there; a path outside
 * the job home would not exist inside the sandbox.
 *
 * Permissions are deny-by-default for the dangerous surfaces: edits are allowed
 * (that is the job), but `git push`, `systemctl`, `gh`, `sudo`, webfetch and
 * websearch are explicitly denied. The bwrap filesystem is the second layer.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DevBrief } from './types.ts';

export const DEV_AGENT_NAME = 'dev-autopilot';
export const DEV_PROVIDER_ID = 'devproxy';
export const DEV_LLM_ENV = 'DEV_AGENT_LLM_KEY';
export const OPENCODE_CONFIG_SCHEMA = 'https://opencode.ai/config.json';
export const OPENCODE_PROVIDER_PACKAGE = '@opencode/ai/providers/openai-compatible';

/**
 * The only mounted place OpenCode can read its config from: `<jobHome>/.config/
 * opencode`. `XDG_CONFIG_HOME` is set to `<jobHome>/.config` by the sandbox.
 */
export function homeOpencodeConfigDir(jobHome: string): string {
  return path.join(path.resolve(jobHome), '.config', 'opencode');
}

/** `OPENCODE_CONFIG` value for a job; always inside the mounted job home. */
export function homeOpencodeConfigPath(jobHome: string): string {
  return path.join(homeOpencodeConfigDir(jobHome), 'opencode.json');
}

export interface AgentConfigInput {
  jobId: number;
  jobTitle: string;
  requestText: string;
  brief: DevBrief | null;
  /** Real model id, e.g. `deepseek-chat`. */
  model: string;
  /** Loopback proxy base URL, e.g. `http://127.0.0.1:41234/v1`. */
  proxyBaseUrl: string;
  /** Per-job random bearer token (NOT the provider key). */
  proxyToken: string;
  /** Absolute path of the brief inside the sandbox (`$HOME/brief.md`). */
  briefPath?: string;
}

/** Provider-safe model key. Kept stable so tests can pin the config shape. */
export function modelKeyFor(model: string): string {
  const key = String(model ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-');
  return key === '' ? 'default' : key;
}

const BOUNDARY_RULES = [
  '先阅读仓库根目录的 AGENTS.md，并遵守其中的全部强制规则（角色分工、测试选择、UI 规范）。',
  '只修改当前工作目录中的代码；不要访问仓库之外的路径。',
  '不要读写 data/、logs/、artifacts/；不要读取任何凭据、.env、SSH/gh/OpenCode 配置。',
  '不要修改依赖清单或锁文件；不要删除/重命名已有数据库迁移。',
  '不要 git push、不要重启或停止服务、不要执行 systemctl/gh/sudo；不要使用 webfetch/websearch。',
  '完成后把改动提交到当前分支（git add -A && git commit），并保持工作区干净。',
];

/** System prompt for `dev-autopilot`: brief + boundaries, no secrets. */
export function renderAgentInstructions(input: AgentConfigInput): string {
  const brief = input.brief;
  const lines = [
    '你是 dev-autopilot：在本仓库的独立 clone 中完成一个小型开发/修复任务。',
    '',
    `任务 #${input.jobId}：${input.jobTitle}`,
    `原始需求：${input.requestText}`,
  ];
  if (brief) {
    lines.push(
      '',
      `目标：${brief.goal}`,
      `现状：${brief.current}`,
      `期望行为：${brief.expected}`,
      `验收标准：${brief.acceptance}`,
      `范围外：${brief.outOfScope}`,
      `风险：${brief.risk}`,
    );
  }
  if (input.briefPath) lines.push('', `完整简报：${input.briefPath}`);
  lines.push('', '硬性边界：', ...BOUNDARY_RULES.map((rule) => `- ${rule}`));
  return lines.join('\n');
}

/** The full OpenCode V2 config object written to `config/opencode.json`. */
export function buildDevAgentConfig(input: AgentConfigInput): Record<string, unknown> {
  const modelKey = modelKeyFor(input.model);
  return {
    $schema: OPENCODE_CONFIG_SCHEMA,
    model: `${DEV_PROVIDER_ID}/${modelKey}`,
    default_agent: DEV_AGENT_NAME,
    update: 'disable',
    providers: {
      [DEV_PROVIDER_ID]: {
        name: 'Dev Proxy',
        env: [DEV_LLM_ENV],
        package: OPENCODE_PROVIDER_PACKAGE,
        settings: { baseURL: input.proxyBaseUrl },
        models: {
          [modelKey]: { modelID: input.model, name: input.model },
        },
      },
    },
    agents: {
      [DEV_AGENT_NAME]: {
        description: 'Repo dev autopilot',
        mode: 'primary',
        system: renderAgentInstructions(input),
        permissions: [
          { action: 'edit', resource: '*', effect: 'allow' },
          { action: 'shell', resource: 'git push *', effect: 'deny' },
          { action: 'shell', resource: 'systemctl *', effect: 'deny' },
          { action: 'shell', resource: 'gh *', effect: 'deny' },
          { action: 'shell', resource: 'sudo *', effect: 'deny' },
          { action: 'webfetch', resource: '*', effect: 'deny' },
          { action: 'websearch', resource: '*', effect: 'deny' },
        ],
      },
    },
  };
}

/** Human-readable `brief.md` for the agent (and audit evidence). */
export function renderAgentBrief(input: AgentConfigInput): string {
  const brief = input.brief;
  const lines = [
    `# 开发任务 #${input.jobId}`,
    '',
    `标题：${input.jobTitle}`,
    `原始需求：${input.requestText}`,
    '',
  ];
  if (brief) {
    lines.push(
      '## 目标',
      brief.goal,
      '',
      '## 现状',
      brief.current,
      '',
      '## 期望行为',
      brief.expected,
      '',
      '## 验收标准',
      brief.acceptance,
      '',
      '## 范围外',
      brief.outOfScope,
      '',
      '## 风险',
      brief.risk,
      '',
    );
  }
  lines.push('## 必须遵守', ...BOUNDARY_RULES.map((rule) => `- ${rule}`), '');
  return lines.join('\n');
}

export interface WrittenAgentConfig {
  configDir: string;
  configPath: string;
  briefPath: string;
  config: Record<string, unknown>;
  briefText: string;
}

/**
 * Write `opencode.json` (mode 0600) and `brief.md` into `configDir`. The job
 * token lives in this file, so the mode is restrictive even though it is not
 * the provider key.
 */
export async function writeAgentConfig(
  configDir: string,
  input: AgentConfigInput & { briefFileName?: string },
): Promise<WrittenAgentConfig> {
  const dir = path.resolve(configDir);
  await mkdir(dir, { recursive: true });
  const configPath = path.join(dir, 'opencode.json');
  const briefPath = path.join(dir, input.briefFileName ?? 'brief.md');
  const config = buildDevAgentConfig(input);
  const briefText = renderAgentBrief(input);
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await writeFile(briefPath, briefText, { encoding: 'utf8', mode: 0o600 });
  return { configDir: dir, configPath, briefPath, config, briefText };
}

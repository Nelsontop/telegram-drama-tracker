import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AdapterMode, AdapterModeSource } from '../config.ts';
import { get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { nowIso } from '../lib/util.ts';
import { getAdapter, getConfig } from '../runtime.ts';
import { findChromiumExecutable, probeBrowser } from '../adapters/playwright/browser.ts';
import { describeProxy, resolveEffectiveProxy } from './network.ts';
import { getSettings, probeStorage, type StorageDiagnosis } from './settings.ts';
import { profileSnapshot, sanitizeTelegramText } from './telegram.ts';

/**
 * Environment wizard diagnostics and dependency install jobs.
 *
 * Detection is read-only: Chromium is located with the adapter's own
 * `findChromiumExecutable()` and probe-launched with an 8s timeout, ffmpeg /
 * ffprobe are queried via `-version`, storage goes through the shared
 * `probeStorage()`, and proxy / Telegram reuse the adapters' owners so the
 * wizard can never disagree with the running system. Jobs are in-memory (no
 * schema change) and keep only the latest 5 results.
 */

export type EnvironmentTool = 'chromium' | 'ffmpeg';
export type EnvironmentSeverity = 'blocking' | 'recommended' | 'optional';
export type EnvironmentIssueAction =
  'install-chromium' | 'install-ffmpeg' | 'recheck' | 'settings' | 'sources' | 'library' | null;
export type EnvironmentJobState = 'running' | 'succeeded' | 'failed';

export interface EnvironmentJob {
  id: number;
  tool: EnvironmentTool;
  state: EnvironmentJobState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  /** Recent output: ANSI stripped, CR normalized to LF, last 16 KiB by UTF-8 bytes. */
  output: string;
  message: string | null;
}

export interface EnvironmentIssue {
  id: string;
  severity: EnvironmentSeverity;
  title: string;
  detail: string;
  action: EnvironmentIssueAction;
}

export interface ChromiumStatus {
  found: boolean;
  usable: boolean;
  executable: string | null;
  reason: string | null;
  installable: boolean;
  installHint: string;
}

export interface MediaToolStatus {
  found: boolean;
  version: string | null;
  executable: string | null;
  reason: string | null;
}

export interface FfmpegStatus extends MediaToolStatus {
  installable: boolean;
  installHint: string;
}

export interface EnvironmentStatus {
  checkedAt: string;
  ready: boolean;
  node: { version: string; required: string; ok: boolean };
  platform: { os: string; arch: string };
  adapter: {
    mode: AdapterMode;
    source: AdapterModeSource;
    chromiumRequired: boolean;
    restartRequired: boolean;
  };
  chromium: ChromiumStatus;
  ffmpeg: FfmpegStatus;
  ffprobe: MediaToolStatus;
  storage: { downloads: StorageDiagnosis; media: StorageDiagnosis };
  proxy: string | null;
  telegram: { state: string; lastError: string | null };
  guide: { connected: boolean; sources: number; dramas: number };
  jobs: EnvironmentJob[];
  issues: EnvironmentIssue[];
}

const SUPPORTED_NODE_MAJOR = 24;
const NODE_REQUIRED = `>=${SUPPORTED_NODE_MAJOR} <${SUPPORTED_NODE_MAJOR + 1}`;

const CHROMIUM_PROBE_TIMEOUT_MS = 8_000;
const CHROMIUM_PROBE_CACHE_TTL_MS = 30_000;
const CHROMIUM_INSTALL_HINT = 'npx playwright-core install chromium';
const MEDIA_TOOL_PROBE_TIMEOUT_MS = 5_000;
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const JOB_OUTPUT_LIMIT_BYTES = 16 * 1024;
const JOB_RAW_OUTPUT_LIMIT_BYTES = 64 * 1024;
const MAX_RETAINED_JOBS = 5;

const TOOL_LABELS: Record<EnvironmentTool, string> = { chromium: 'Chromium', ffmpeg: 'ffmpeg' };

interface InstallCommand {
  command: string;
  args: string[];
}

interface JobRecord {
  id: number;
  tool: EnvironmentTool;
  state: EnvironmentJobState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  rawOutput: string;
  message: string | null;
  commands: InstallCommand[];
}

interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error: Error | null;
  timedOut: boolean;
}

interface ChromiumProbeCacheEntry {
  executable: string;
  ok: boolean;
  reason: string | null;
  checkedAt: number;
}

const jobs: JobRecord[] = [];
let nextJobId = 1;
let chromiumProbeCache: ChromiumProbeCacheEntry | null = null;

export function resetEnvironmentProbeCache(): void {
  chromiumProbeCache = null;
}

function clearChromiumProbeCache(): void {
  chromiumProbeCache = null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const FAILURE_REASON_MAX_LENGTH = 240;

/** Collapse newlines/extra whitespace and bound diagnostic text shown in the wizard. */
function compactFailureReason(reason: string): string {
  const compact = reason.replace(/\s+/g, ' ').trim();
  if (compact.length <= FAILURE_REASON_MAX_LENGTH) return compact;
  return `${compact.slice(0, FAILURE_REASON_MAX_LENGTH - 1)}…`;
}

/** Keep the last `maxBytes` bytes of UTF-8 text without cutting a code point. */
function tailUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

function appendLimited(text: string, chunk: string, maxBytes: number): string {
  return tailUtf8(text + chunk, maxBytes);
}

/** Strip terminal escapes and normalize CR/CRLF to LF before display/log storage. */
function cleanTerminalOutput(raw: string): string {
  const withoutAnsi = raw
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-9A-Za-z]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '');
  return withoutAnsi.replace(/\r\n?/g, '\n');
}

function toEnvironmentJob(record: JobRecord): EnvironmentJob {
  return {
    id: record.id,
    tool: record.tool,
    state: record.state,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    exitCode: record.exitCode,
    output: tailUtf8(cleanTerminalOutput(record.rawOutput), JOB_OUTPUT_LIMIT_BYTES),
    message: record.message,
  };
}

function listEnvironmentJobs(): EnvironmentJob[] {
  return jobs.slice(0, MAX_RETAINED_JOBS).map(toEnvironmentJob);
}

/** Drop the oldest finished jobs until at most 5 remain (never evict a running one). */
function retainLatestJobs(): void {
  while (jobs.length > MAX_RETAINED_JOBS) {
    let dropIndex = -1;
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      const candidate = jobs[i];
      if (candidate && candidate.state !== 'running') {
        dropIndex = i;
        break;
      }
    }
    if (dropIndex === -1) break;
    jobs.splice(dropIndex, 1);
  }
}

function appendJobOutput(record: JobRecord, chunk: string): void {
  record.rawOutput = appendLimited(record.rawOutput, chunk, JOB_RAW_OUTPUT_LIMIT_BYTES);
}

/**
 * Run a fixed argv command without a shell. Output is streamed to `onOutput`
 * in arrival order; the returned promise resolves on close, spawn error, or
 * timeout (child killed with SIGKILL).
 */
function runCommand(
  file: string,
  args: string[],
  options: { timeoutMs: number; onOutput?: (chunk: string) => void },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* child may already have exited */
        }
      },
      Math.max(1, options.timeoutMs),
    );
    timer.unref();

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, signal, stdout, stderr, error, timedOut });
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendLimited(stdout, chunk, 64 * 1024);
      options.onOutput?.(chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendLimited(stderr, chunk, 64 * 1024);
      options.onOutput?.(chunk);
    });
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function executableExtensions(): string[] {
  if (process.platform !== 'win32') return [''];
  const raw = process.env.PATHEXT?.trim() || '.EXE;.CMD;.BAT;.COM';
  return raw
    .split(';')
    .filter(Boolean)
    .map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`));
}

/** Locate a fixed command name on PATH without invoking a shell or `which`. */
function findOnPath(command: string): string | null {
  if (command.includes('/') || command.includes('\\')) {
    return existsSync(command) ? path.resolve(command) : null;
  }
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const extensions = executableExtensions();
  const hasExtension = process.platform === 'win32' && path.extname(command) !== '';
  const names = hasExtension ? [command] : extensions.map((ext) => `${command}${ext}`);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return path.resolve(candidate);
    }
  }
  return null;
}

interface FfmpegInstallPlan {
  installable: boolean;
  hint: string;
  commands: InstallCommand[];
}

function resolveFfmpegInstallPlan(): FfmpegInstallPlan {
  if (process.platform === 'linux') {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const sudo = isRoot ? null : findOnPath('sudo');
    const managers: Array<{ name: string; steps: string[][] }> = [
      { name: 'apt-get', steps: [['update'], ['install', '-y', 'ffmpeg']] },
      { name: 'dnf', steps: [['makecache'], ['install', '-y', 'ffmpeg']] },
      { name: 'yum', steps: [['makecache'], ['install', '-y', 'ffmpeg']] },
      { name: 'apk', steps: [['update'], ['add', '--no-cache', 'ffmpeg']] },
      { name: 'pacman', steps: [['-Sy'], ['-S', '--noconfirm', 'ffmpeg']] },
      { name: 'zypper', steps: [['refresh'], ['install', '-y', 'ffmpeg']] },
    ];
    for (const manager of managers) {
      const resolved = findOnPath(manager.name);
      if (!resolved) continue;
      const prefix = isRoot ? '' : 'sudo ';
      const hint = manager.steps.map((args) => `${prefix}${manager.name} ${args.join(' ')}`).join(' && ');
      if (!isRoot && !sudo) return { installable: false, hint, commands: [] };
      const commands: InstallCommand[] = manager.steps.map((args) =>
        sudo ? { command: sudo, args: ['-n', resolved, ...args] } : { command: resolved, args },
      );
      return { installable: true, hint, commands };
    }
    return {
      installable: false,
      hint: 'sudo apt-get update && sudo apt-get install -y ffmpeg',
      commands: [],
    };
  }
  if (process.platform === 'darwin') {
    const brew =
      findOnPath('brew') ??
      ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((candidate) => existsSync(candidate)) ??
      null;
    if (brew) {
      return {
        installable: true,
        hint: 'brew install ffmpeg',
        commands: [{ command: brew, args: ['install', 'ffmpeg'] }],
      };
    }
    return { installable: false, hint: 'brew install ffmpeg', commands: [] };
  }
  if (process.platform === 'win32') {
    const managers: Array<{ name: string; args: string[] }> = [
      {
        name: 'winget',
        args: [
          'install',
          '--id',
          'Gyan.FFmpeg',
          '-e',
          '--accept-source-agreements',
          '--accept-package-agreements',
        ],
      },
      { name: 'choco', args: ['install', 'ffmpeg', '-y'] },
      { name: 'scoop', args: ['install', 'ffmpeg'] },
    ];
    for (const manager of managers) {
      const resolved = findOnPath(manager.name);
      if (!resolved) continue;
      return {
        installable: true,
        hint: `${manager.name} ${manager.args.join(' ')}`,
        commands: [{ command: resolved, args: manager.args }],
      };
    }
    return {
      installable: false,
      hint: 'winget install --id Gyan.FFmpeg -e',
      commands: [],
    };
  }
  return {
    installable: false,
    hint: '请手动安装 ffmpeg 与 ffprobe，并确保它们在 PATH 中',
    commands: [],
  };
}

function playwrightCliPath(): string {
  return path.resolve(import.meta.dirname, '..', '..', '..', 'node_modules', 'playwright-core', 'cli.js');
}

function chromiumMissingReason(): string {
  const explicit = process.env.CHROMIUM_EXECUTABLE?.trim();
  if (explicit) {
    return `环境变量 CHROMIUM_EXECUTABLE 指向的文件不存在：${explicit}`;
  }
  return '未找到 Chromium 可执行文件：请安装 Chromium，或设置 CHROMIUM_EXECUTABLE 指向可执行文件';
}

async function detectChromium(refresh: boolean): Promise<ChromiumStatus> {
  const installable = existsSync(playwrightCliPath());
  const installHint = CHROMIUM_INSTALL_HINT;
  const executable = findChromiumExecutable();
  if (!executable) {
    return {
      found: false,
      usable: false,
      executable: null,
      reason: compactFailureReason(chromiumMissingReason()),
      installable,
      installHint,
    };
  }

  let cached = chromiumProbeCache;
  if (
    refresh ||
    !cached ||
    cached.executable !== executable ||
    Date.now() - cached.checkedAt >= CHROMIUM_PROBE_CACHE_TTL_MS
  ) {
    const result = await probeBrowser(executable, CHROMIUM_PROBE_TIMEOUT_MS);
    cached = { executable, ok: result.ok, reason: result.reason, checkedAt: Date.now() };
    chromiumProbeCache = cached;
  }
  return {
    found: true,
    usable: cached.ok,
    executable,
    reason: cached.ok ? null : compactFailureReason(cached.reason ?? 'Chromium 启动探测失败'),
    installable,
    installHint,
  };
}

async function detectMediaTool(
  name: 'ffmpeg' | 'ffprobe',
  envName: 'FFMPEG_PATH' | 'FFPROBE_PATH',
): Promise<MediaToolStatus> {
  const explicit = process.env[envName]?.trim();
  const candidate = explicit ? path.resolve(explicit) : findOnPath(name);
  if (!candidate || !existsSync(candidate)) {
    return {
      found: false,
      version: null,
      executable: null,
      reason: explicit
        ? `环境变量 ${envName} 指向的可执行文件不存在：${explicit}`
        : `未在 PATH 中找到 ${name}，可安装或设置 ${envName}`,
    };
  }

  const result = await runCommand(candidate, ['-version'], {
    timeoutMs: MEDIA_TOOL_PROBE_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return { found: false, version: null, executable: candidate, reason: `${name} -version 超时` };
  }
  if (result.error) {
    return {
      found: false,
      version: null,
      executable: candidate,
      reason: `无法运行 ${name}：${result.error.message}`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      found: false,
      version: null,
      executable: candidate,
      reason: `${name} -version 异常退出（退出码 ${result.exitCode ?? '未知'}）`,
    };
  }
  const version = firstNonEmptyLine(result.stdout) ?? firstNonEmptyLine(result.stderr);
  if (!version) {
    return {
      found: false,
      version: null,
      executable: candidate,
      reason: `${name} -version 未输出可解析的版本`,
    };
  }
  return { found: true, version: version.slice(0, 300), executable: candidate, reason: null };
}

async function detectMediaTools(): Promise<{ ffmpeg: FfmpegStatus; ffprobe: MediaToolStatus }> {
  const [ffmpeg, ffprobe, plan] = await Promise.all([
    detectMediaTool('ffmpeg', 'FFMPEG_PATH'),
    detectMediaTool('ffprobe', 'FFPROBE_PATH'),
    Promise.resolve(resolveFfmpegInstallPlan()),
  ]);
  return {
    ffmpeg: { ...ffmpeg, installable: plan.installable, installHint: plan.hint },
    ffprobe,
  };
}

export async function buildEnvironmentStatus(
  options: { refresh?: boolean } = {},
): Promise<EnvironmentStatus> {
  const refresh = options.refresh === true;
  const config = getConfig();
  const adapter = getAdapter();
  const settings = getSettings();

  const [chromium, mediaTools, downloads, media] = await Promise.all([
    detectChromium(refresh),
    detectMediaTools(),
    probeStorage('downloads', settings.downloadsDir),
    probeStorage('media', settings.mediaDir),
  ]);
  const { ffmpeg, ffprobe } = mediaTools;

  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
  const node = {
    version: process.version,
    required: NODE_REQUIRED,
    ok: nodeMajor === SUPPORTED_NODE_MAJOR,
  };
  const platform = { os: process.platform, arch: process.arch };

  const source: AdapterModeSource = config.adapterModeSource ?? 'override';
  const mode = adapter.mode;
  const chromiumRequired = source === 'auto' || mode === 'playwright';
  const restartRequired = source === 'auto' && mode === 'mock' && chromium.usable;

  const snapshot = profileSnapshot();
  const lastError = sanitizeTelegramText(snapshot.lastError);
  const connected = snapshot.state === 'ready';
  const sourceCount = get<{ n: number }>("SELECT COUNT(*) AS n FROM sources WHERE kind = 'channel'")?.n ?? 0;
  const dramaCount = get<{ n: number }>('SELECT COUNT(*) AS n FROM dramas')?.n ?? 0;
  const guide = { connected, sources: sourceCount, dramas: dramaCount };
  const proxy = describeProxy(resolveEffectiveProxy());

  const issues: EnvironmentIssue[] = [];
  if (!node.ok) {
    issues.push({
      id: 'node',
      severity: 'blocking',
      title: 'Node.js 版本不满足要求',
      detail: `当前 ${node.version}，需要 ${node.required}`,
      action: null,
    });
  }
  if (!chromium.usable) {
    issues.push({
      id: 'chromium',
      severity: chromiumRequired ? 'blocking' : 'optional',
      title: chromium.found ? 'Chromium 不可用' : '未找到 Chromium',
      detail: chromium.reason ?? 'Chromium 不可用',
      action: chromium.installable ? 'install-chromium' : 'recheck',
    });
  }
  if (!ffmpeg.found || !ffprobe.found) {
    const missing: string[] = [];
    if (!ffmpeg.found) missing.push(`ffmpeg：${ffmpeg.reason ?? '未找到'}`);
    if (!ffprobe.found) missing.push(`ffprobe：${ffprobe.reason ?? '未找到'}`);
    if (!ffmpeg.installable) missing.push('请手动安装后重新检测');
    issues.push({
      id: 'ffmpeg',
      severity: 'optional',
      title: '缺少 ffmpeg 或 ffprobe',
      detail: missing.join('；'),
      action: ffmpeg.installable ? 'install-ffmpeg' : 'recheck',
    });
  }
  if (!downloads.ok) {
    issues.push({
      id: 'storage-downloads',
      severity: 'blocking',
      title: '下载目录不可用',
      detail: downloads.reason ?? '下载目录未通过写入检查',
      action: 'settings',
    });
  }
  if (!media.ok) {
    issues.push({
      id: 'storage-media',
      severity: 'blocking',
      title: '媒体目录不可用',
      detail: media.reason ?? '媒体目录未通过写入检查',
      action: 'settings',
    });
  }
  if (restartRequired) {
    issues.push({
      id: 'adapter-restart',
      severity: 'recommended',
      title: '重启后自动启用真实 Telegram 模式',
      detail: '已检测到可用的 Chromium，当前仍运行在 mock 模式；重启服务后会自动切换。',
      action: null,
    });
  }
  if (!connected) {
    issues.push({
      id: 'telegram',
      severity: 'recommended',
      title: 'Telegram 未连接',
      detail: lastError ? `当前状态：${snapshot.state}；${lastError}` : `当前状态：${snapshot.state}`,
      action: 'sources',
    });
  }
  if (sourceCount === 0) {
    issues.push({
      id: 'sources',
      severity: 'recommended',
      title: '尚未添加频道来源',
      detail: '添加一个 Telegram 频道作为来源。',
      action: 'sources',
    });
  }
  if (dramaCount === 0) {
    issues.push({
      id: 'dramas',
      severity: 'optional',
      title: '尚未添加剧集',
      detail: '添加剧集并订阅后才会开始扫描与下载。',
      action: 'library',
    });
  }

  const ready =
    node.ok && downloads.ok && media.ok && (!chromiumRequired || chromium.usable) && !restartRequired;

  return {
    checkedAt: nowIso(),
    ready,
    node,
    platform,
    adapter: { mode, source, chromiumRequired, restartRequired },
    chromium,
    ffmpeg,
    ffprobe,
    storage: { downloads, media },
    proxy,
    telegram: { state: snapshot.state, lastError },
    guide,
    jobs: listEnvironmentJobs(),
    issues,
  };
}

export function isEnvironmentTool(value: unknown): value is EnvironmentTool {
  return value === 'chromium' || value === 'ffmpeg';
}

function hasRunningJob(tool: EnvironmentTool): boolean {
  return jobs.some((job) => job.tool === tool && job.state === 'running');
}

async function finishInstallJob(record: JobRecord, result: CommandResult): Promise<void> {
  record.exitCode = result.exitCode;
  let verified = false;
  let message: string;
  if (result.timedOut) {
    message = '安装超时（15 分钟）';
  } else if (result.error) {
    message = `无法启动安装命令：${result.error.message}`;
  } else if (result.exitCode !== 0) {
    message = `安装命令失败（退出码 ${result.exitCode ?? '未知'}）`;
  } else if (record.tool === 'chromium') {
    const chromium = await detectChromium(true);
    verified = chromium.usable;
    if (verified) {
      message = 'Chromium 安装完成并通过启动检测';
    } else if (chromium.found) {
      message = `已找到 Chromium 可执行文件但启动检测仍失败：${chromium.reason ?? '未知原因'}`;
    } else {
      message = '安装命令已完成，但仍未找到 Chromium 可执行文件';
    }
  } else {
    const { ffmpeg, ffprobe } = await detectMediaTools();
    verified = ffmpeg.found && ffprobe.found;
    message = verified ? 'ffmpeg 与 ffprobe 已可用' : '安装命令已完成，但 ffmpeg 或 ffprobe 仍不可用';
  }
  if (record.tool === 'chromium') clearChromiumProbeCache();
  record.finishedAt = nowIso();
  record.state = verified ? 'succeeded' : 'failed';
  record.message = message;
}

async function runInstallJob(record: JobRecord): Promise<void> {
  try {
    const deadline = Date.now() + INSTALL_TIMEOUT_MS;
    let last: CommandResult | null = null;
    for (const command of record.commands) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        last = {
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          error: null,
          timedOut: true,
        };
        break;
      }
      last = await runCommand(command.command, command.args, {
        timeoutMs: remaining,
        onOutput: (chunk) => appendJobOutput(record, chunk),
      });
      if (last.timedOut || last.error || last.exitCode !== 0) break;
    }
    if (!last) {
      last = {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: null,
        timedOut: true,
      };
    }
    await finishInstallJob(record, last);
  } catch (error) {
    if (record.tool === 'chromium') clearChromiumProbeCache();
    record.finishedAt = nowIso();
    record.state = 'failed';
    record.message = `安装任务异常：${errorMessage(error)}`;
  }
}

/**
 * Start an install job in the background. Validation conflicts are thrown as
 * `AppError` (400 invalid tool, 409 conflict); a successful start returns the
 * running job snapshot and the route replies 202.
 */
export async function startEnvironmentInstall(tool: unknown): Promise<EnvironmentJob> {
  if (!isEnvironmentTool(tool)) {
    throw errors.badRequest('tool 必须是 chromium 或 ffmpeg');
  }
  if (hasRunningJob(tool)) {
    throw errors.conflict(`${TOOL_LABELS[tool]} 安装任务正在进行，请等待完成`);
  }

  let commands: InstallCommand[];
  if (tool === 'chromium') {
    const explicit = process.env.CHROMIUM_EXECUTABLE?.trim();
    if (explicit && !existsSync(explicit)) {
      throw errors.conflict(
        `CHROMIUM_EXECUTABLE 指向的文件不存在（${explicit}）；请先移除或修正该环境变量，否则安装后仍会被它覆盖`,
      );
    }
    const chromium = await detectChromium(false);
    if (chromium.usable) {
      throw errors.conflict('Chromium 已可用，无需安装');
    }
    const cliPath = playwrightCliPath();
    if (!existsSync(cliPath)) {
      throw errors.conflict('未找到 playwright-core 安装入口，请先安装项目依赖（npm ci）');
    }
    commands = [{ command: process.execPath, args: [cliPath, 'install', 'chromium'] }];
  } else {
    const { ffmpeg, ffprobe } = await detectMediaTools();
    if (ffmpeg.found && ffprobe.found) {
      throw errors.conflict('ffmpeg 与 ffprobe 已可用，无需安装');
    }
    const plan = resolveFfmpegInstallPlan();
    if (!plan.installable) {
      throw errors.conflict('未找到可用的系统包管理器，请按提示手动安装 ffmpeg 与 ffprobe');
    }
    commands = plan.commands;
  }

  // Re-check after the awaits above: two concurrent requests must not both start.
  if (hasRunningJob(tool)) {
    throw errors.conflict(`${TOOL_LABELS[tool]} 安装任务正在进行，请等待完成`);
  }

  const record: JobRecord = {
    id: nextJobId,
    tool,
    state: 'running',
    startedAt: nowIso(),
    finishedAt: null,
    exitCode: null,
    rawOutput: '',
    message: null,
    commands,
  };
  nextJobId += 1;
  jobs.unshift(record);
  retainLatestJobs();
  void runInstallJob(record);
  return toEnvironmentJob(record);
}

import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { chromium, type Route } from 'playwright-core';
import { AdapterError } from '../types.ts';

/**
 * Chromium discovery, minimal launch probe and single-writer profile lock.
 *
 * The service never downloads a browser at runtime; the Linux container image
 * is expected to ship Chromium (or point CHROMIUM_EXECUTABLE at it). This module
 * only reports what is actually present. There is no fallback to the mock
 * adapter: if no executable can be found, the adapter fails closed with
 * `unsupported`.
 */

export const TELEGRAM_WEB_URL = 'https://web.telegram.org/k/';
export const ADAPTER_ID = 'telegram-web-k-playwright/v1';
export const ADAPTER_VERSION = '1.0.0';

export const PROFILE_LOCK_FILE = '.adapter-profile.lock';

export interface ProfileLockInfo {
  pid: number;
  host: string;
  startedAt: string;
  adapter: string;
}

export interface ProfileLock extends ProfileLockInfo {
  profileDir: string;
  lockPath: string;
}

export interface BrowserProbeResult {
  ok: boolean;
  reason: string | null;
}

const ownedLocks = new Map<string, string>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const [lockPath] of ownedLocks) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* best effort only; a stale lock is detected by pid/host on next start */
      }
    }
    ownedLocks.clear();
  });
}

function truncate(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Environment passed explicitly so tests can exercise discovery without mutating process.env. */
export function findChromiumExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.CHROMIUM_EXECUTABLE?.trim();
  if (explicit) {
    return existsSync(explicit) ? path.resolve(explicit) : null;
  }

  // The path bundled with the installed playwright-core build, when downloaded.
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    /* playwright-core without its browser registry; fall through to cache scan */
  }

  for (const candidate of scanPlaywrightCache(env)) {
    if (existsSync(candidate)) return candidate;
  }

  for (const candidate of systemBrowserCandidates(env)) {
    if (candidate && existsSync(candidate)) return candidate;
  }

  return null;
}

function playwrightCacheRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (configured && configured !== '0') roots.push(configured);

  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local');
    roots.push(path.join(localAppData, 'ms-playwright'));
  } else if (process.platform === 'darwin') {
    roots.push(path.join(homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else {
    const xdg = env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache');
    roots.push(path.join(xdg, 'ms-playwright'));
  }
  return roots;
}

/** Chromium executables inside a Playwright browser cache, newest revision first. */
function scanPlaywrightCache(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  for (const root of playwrightCacheRoots(env)) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => revisionOf(b) - revisionOf(a));
    const headlessDirs = entries
      .filter((name) => /^chromium_headless_shell-\d+$/.test(name))
      .sort((a, b) => revisionOf(b) - revisionOf(a));

    for (const name of chromiumDirs) {
      const base = path.join(root, name);
      for (const relative of [
        path.join('chrome-win64', 'chrome.exe'),
        path.join('chrome-win', 'chrome.exe'),
        path.join('chrome-linux', 'chrome'),
        path.join('chrome-linux64', 'chrome'),
        path.join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join('chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ]) {
        candidates.push(path.join(base, relative));
      }
    }
    for (const name of headlessDirs) {
      const base = path.join(root, name);
      for (const relative of [
        path.join('chrome-win', 'headless_shell.exe'),
        path.join('chrome-linux', 'headless_shell'),
        path.join('chrome-mac', 'headless_shell'),
      ]) {
        candidates.push(path.join(base, relative));
      }
    }
  }
  return candidates;
}

function revisionOf(dirName: string): number {
  const match = /-(\d+)$/.exec(dirName);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function systemBrowserCandidates(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local');
    return [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge',
    '/snap/bin/chromium',
  ];
}

/** Chromium proxy configuration for networks that cannot reach Telegram directly. */
export interface ProxySettings {
  server: string;
  username?: string;
  password?: string;
  bypass?: string;
}

/**
 * Explicit proxy only: the adapter never guesses a system proxy. Configure with
 * TELEGRAM_PROXY_SERVER=http://host:port (or socks5://host:port) plus optional
 * TELEGRAM_PROXY_USERNAME / TELEGRAM_PROXY_PASSWORD / TELEGRAM_PROXY_BYPASS.
 */
export function resolveProxySettings(env: NodeJS.ProcessEnv = process.env): ProxySettings | null {
  const raw = env.TELEGRAM_PROXY_SERVER?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol)) return null;
  const settings: ProxySettings = { server: raw };
  const username = env.TELEGRAM_PROXY_USERNAME?.trim();
  const password = env.TELEGRAM_PROXY_PASSWORD?.trim();
  if (username) settings.username = username;
  if (password) settings.password = password;
  const bypass = env.TELEGRAM_PROXY_BYPASS?.trim();
  if (bypass) settings.bypass = bypass;
  return settings;
}

/**
 * 广告/统计域名的 apex 列表：百科、豆瓣这类页面会加载大量第三方埋点（Facebook
 * Pixel、Twitter 卡片、Yahoo 广告…），这些域名都在境外，走代理时白烧机场配额，
 * 而且对抓取毫无价值。
 *
 * 两个用途：
 *  - `--host-resolver-rules` 的解析层黑洞（无代理时仍然有效，见 defaultLaunchArgs）；
 *  - `isTrackerHost()` + `page.route()` 的请求层拦截（代理下域名由代理解析，
 *    解析层规则不生效，只有请求层 abort 才能真正省掉流量，见 metadata/deps.ts）。
 *
 * 需要临时放开解析层黑洞时设 CHROMIUM_ALLOW_TRACKERS=1。
 */
export const TRACKER_DOMAINS: readonly string[] = [
  'facebook.com',
  'facebook.net',
  'fbcdn.net',
  'twitter.com',
  'twimg.com',
  'yimg.com',
  'yahoo.com',
  'doubleclick.net',
  'googlesyndication.com',
  'google-analytics.com',
  'googletagmanager.com',
  'scorecardresearch.com',
  'criteo.com',
  'taboola.com',
  'outbrain.com',
  'mmstat.com',
  'tanx.com',
  'cnzz.com',
  '51.la',
  'umeng.com',
];

/** 命中 apex 本身或任意子域；大小写不敏感，容忍尾部点，空串/非法输入返回 false。 */
export function isTrackerHost(hostname: string): boolean {
  if (typeof hostname !== 'string') return false;
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  return TRACKER_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** 由 TRACKER_DOMAINS 派生的解析层规则，保持 3ec1f0d 中 20 条 MAP 的原样顺序。 */
const TRACKER_HOST_RULES = TRACKER_DOMAINS.map(
  (domain) => `MAP *.${domain} ~NOTFOUND`,
).join(', ');

/**
 * Playwright 请求级拦截：埋点域名在请求离开浏览器之前 abort，走不走代理都省流量。
 * URL 无法解析时按普通请求放行，绝不误伤内容页本身。
 */
export async function trackerRouteHandler(route: Route): Promise<void> {
  let hostname: string;
  try {
    hostname = new URL(route.request().url()).hostname;
  } catch {
    await route.continue();
    return;
  }
  if (isTrackerHost(hostname)) {
    await route.abort();
    return;
  }
  await route.continue();
}

/** Headless-safe Chromium switches; `--no-sandbox` is opt-in for containers that need it. */
export function defaultLaunchArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const args = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-hang-monitor',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-sync',
    '--hide-scrollbars',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-service-autorun',
    '--password-store=basic',
    '--use-mock-keychain',
  ];
  const allowTrackers = (env.CHROMIUM_ALLOW_TRACKERS ?? '').toLowerCase();
  if (!['1', 'true', 'yes'].includes(allowTrackers)) {
    args.push(`--host-resolver-rules=${TRACKER_HOST_RULES}`);
  }
  const noSandbox = (env.CHROMIUM_NO_SANDBOX ?? '').toLowerCase();
  if (noSandbox === '1' || noSandbox === 'true' || noSandbox === 'yes') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  return args;
}

/**
 * Minimal real probe: launch an ephemeral (non-persistent) Chromium, open
 * about:blank and close it. Never touches the Telegram profile directory.
 */
export async function probeBrowser(executablePath: string, timeoutMs = 30_000): Promise<BrowserProbeResult> {
  if (!existsSync(executablePath)) {
    return { ok: false, reason: `Chromium 可执行文件不存在：${executablePath}` };
  }
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: defaultLaunchArgs(),
      timeout: timeoutMs,
    });
    const page = await browser.newPage();
    await page.goto('about:blank', { timeout: timeoutMs });
    await browser.close();
    browser = null;
    return { ok: true, reason: null };
  } catch (error) {
    if (browser) {
      try {
        await browser.close();
      } catch {
        /* ignore cleanup failure */
      }
    }
    return { ok: false, reason: `启动 Chromium 失败：${truncate(errorMessage(error))}` };
  }
}

export function profileLockPath(profileDir: string): string {
  return path.join(profileDir, PROFILE_LOCK_FILE);
}

export async function readProfileLock(profileDir: string): Promise<ProfileLockInfo | null> {
  try {
    const raw = await readFile(profileLockPath(profileDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProfileLockInfo>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      typeof parsed.host !== 'string' ||
      typeof parsed.startedAt !== 'string'
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: parsed.host,
      startedAt: parsed.startedAt,
      adapter: typeof parsed.adapter === 'string' ? parsed.adapter : '',
    };
  } catch {
    return null;
  }
}

function isProfileLockActive(info: ProfileLockInfo): boolean {
  if (info.host !== hostname()) {
    // A lock written by another container/host cannot be verified from here.
    // Refusing is the safe option: a second writer must never touch the profile.
    return true;
  }
  if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH';
  }
}

function activeLockMessage(info: ProfileLockInfo): string {
  return (
    `同一 Telegram 浏览器 profile 已有活跃写入者（pid=${info.pid}，主机=${info.host}，启动于 ${info.startedAt}），` +
    '拒绝启动第二个实例。请等待该进程退出并正常关闭浏览器；确认无其它实例后，' +
    `可手动删除 ${PROFILE_LOCK_FILE} 锁文件后重试。`
  );
}

/**
 * Atomic single-writer lock for the persistent Chromium profile. Chromium itself
 * must not be opened in the same user-data-dir by two processes; this lock makes
 * that a clear, typed failure instead of a corrupt profile.
 */
export async function acquireProfileLock(profileDir: string): Promise<ProfileLock> {
  await mkdir(profileDir, { recursive: true });
  const lockPath = profileLockPath(profileDir);
  const info: ProfileLockInfo = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    adapter: ADAPTER_ID,
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await writeFile(lockPath, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      installExitHook();
      ownedLocks.set(lockPath, info.startedAt);
      return { ...info, profileDir, lockPath };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw new AdapterError(
          'storage',
          `无法写入浏览器 profile 锁文件（${path.basename(lockPath)}）：${truncate(errorMessage(error))}`,
        );
      }
      const existing = await readProfileLock(profileDir);
      if (!existing) {
        throw new AdapterError(
          'unsupported',
          `浏览器 profile 锁文件已存在但内容无法解析（可能上次写入中断）。请确认没有其它实例在使用同一 profile，` +
            `然后删除 ${PROFILE_LOCK_FILE} 后重试。`,
        );
      }
      if (isProfileLockActive(existing)) {
        throw new AdapterError('unsupported', activeLockMessage(existing));
      }
      // Stale lock from a dead process: remove and retry the exclusive create.
      try {
        await unlink(lockPath);
      } catch {
        /* another process may have won the race; loop retries */
      }
    }
  }

  throw new AdapterError(
    'unsupported',
    `浏览器 profile 锁文件反复被其它进程占用（${PROFILE_LOCK_FILE}），拒绝并发写入同一 Telegram profile。`,
  );
}

/** Release only a lock this process still owns (guards against stale takeover races). */
export async function releaseProfileLock(lock: ProfileLock | null): Promise<void> {
  if (!lock) return;
  ownedLocks.delete(lock.lockPath);
  const current = await readProfileLock(lock.profileDir);
  if (!current) return;
  if (current.pid !== lock.pid || current.startedAt !== lock.startedAt) return;
  try {
    await unlink(lock.lockPath);
  } catch {
    /* already gone */
  }
}

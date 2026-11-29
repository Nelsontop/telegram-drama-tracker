/**
 * Ambient metadata dependencies (task-24): real HTTP/Chromium implementations by
 * default, injectable fakes for tests (the test suite never touches the network).
 *
 * Tests call `configureMetadataDeps({ fetcher, baikeLoader, autoEnrich: () => true })`
 * before exercising the API; production code never injects anything.
 */

import { chromium, type Browser, type Page } from 'playwright-core';
import {
  defaultLaunchArgs,
  findChromiumExecutable,
  trackerRouteHandler,
} from '../../adapters/playwright/browser.ts';
import { resolveEffectiveProxy } from '../network.ts';
import { getConfig } from '../../runtime.ts';
import type {
  BaikePageLoader,
  BaikePageResult,
  MetadataDeps,
  MetadataFetcher,
  MetadataFetchResponse,
  MetadataLogEvent,
} from './types.ts';
import { DESKTOP_USER_AGENT } from './types.ts';

function readAutoEnrichEnv(): boolean | null {
  const explicit = process.env.APP_METADATA_ENRICH?.trim().toLowerCase();
  if (explicit === '1' || explicit === 'true' || explicit === 'yes') return true;
  if (explicit === '0' || explicit === 'false' || explicit === 'no') return false;
  return null;
}

/**
 * Auto-enrichment defaults to ON in production and OFF for test-mode apps
 * (`allowTestRoutes`, i.e. the mock adapter). Overridable with APP_METADATA_ENRICH.
 */
export function defaultAutoEnrich(): boolean {
  const explicit = readAutoEnrichEnv();
  if (explicit !== null) return explicit;
  try {
    return !getConfig().allowTestRoutes;
  } catch {
    return false;
  }
}

export const realFetcher: MetadataFetcher = async (input) => {
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 10_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(input.url, {
      headers: {
        'user-agent': DESKTOP_USER_AGENT,
        'accept-language': 'zh-CN,zh;q=0.9',
        ...(input.headers ?? {}),
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: response.status, url: response.url, headers, body } satisfies MetadataFetchResponse;
  } finally {
    clearTimeout(timer);
  }
};

interface BaikeBrowserState {
  browser: Browser | null;
  lastUsedAt: number;
}

const baikeState: BaikeBrowserState = { browser: null, lastUsedAt: 0 };

async function launchBaikeBrowser(): Promise<Browser> {
  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    throw new Error('未找到可用的 Chromium（设置 CHROMIUM_EXECUTABLE 或在容器内安装）');
  }
  // task-32/D2: honour the application-level network proxy first (settings page)
  // and fall back to TELEGRAM_PROXY_SERVER for deployment-time configuration.
  const proxy = resolveEffectiveProxy();
  // 有代理时域名交给代理解析，`--host-resolver-rules` 不产生任何拦截效果；更糟的是
  // 它是同名开关里的最后一个，会覆盖 Playwright 为 SOCKS5 自注入的
  // `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"` DNS 守卫。
  // 因此代理下让出解析层开关，埋点域名改由 page.route() 在请求层 abort。
  const args = proxy
    ? defaultLaunchArgs({ ...process.env, CHROMIUM_ALLOW_TRACKERS: '1' })
    : defaultLaunchArgs();
  return chromium.launch({
    headless: true,
    executablePath,
    args,
    ...(proxy ? { proxy } : {}),
    timeout: 30_000,
  });
}

const realBaikeLoader: BaikePageLoader = async (url, options) => {
  if (!baikeState.browser || !baikeState.browser.isConnected()) {
    baikeState.browser = await launchBaikeBrowser();
  }
  const browser = baikeState.browser;
  baikeState.lastUsedAt = Date.now();
  let page: Page | null = null;
  try {
    page = await browser.newPage({ userAgent: DESKTOP_USER_AGENT, locale: 'zh-CN' });
    page.setDefaultNavigationTimeout(options.timeoutMs);
    // 埋点/广告域名在请求层直接 abort：请求不出浏览器，与域名由谁解析无关。
    await page.route('**/*', trackerRouteHandler);
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: options.timeoutMs,
    });
    // Give the React infoBox a short chance to render, but never beyond the budget
    // (a throttled Baidu page can stall ~31s; the caller's timeout must cut it off).
    await page.waitForTimeout(800);
    const html = await page.content();
    const result: BaikePageResult = {
      status: response?.status() ?? 0,
      finalUrl: page.url(),
      html,
    };
    scheduleIdleBrowserClose();
    return result;
  } finally {
    if (page) await page.close().catch(() => undefined);
  }
};

/** Close the shared Chromium after it has been idle for `maxIdleMs` (best effort). */
export async function releaseIdleBaikeBrowser(maxIdleMs: number): Promise<boolean> {
  const browser = baikeState.browser;
  if (!browser) return false;
  if (Date.now() - baikeState.lastUsedAt < maxIdleMs) return false;
  baikeState.browser = null;
  await browser.close().catch(() => undefined);
  return true;
}

let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Whether the real Chromium path will go through an effective proxy (application
 * settings first, then `TELEGRAM_PROXY_SERVER`). This is a diagnostic for the
 * "direct 403 / infoBox-less variant" symptom and must match the actual launch,
 * which passes `resolveEffectiveProxy()` into `chromium.launch({ proxy })`.
 */
export function metadataUsesProxy(): boolean {
  try {
    return resolveEffectiveProxy() !== null;
  } catch {
    return false;
  }
}

/**
 * Schedule an unref'd idle close so an open Chromium never keeps the process
 * alive after enrichment finishes (graceful shutdown without app.ts changes).
 */
function scheduleIdleBrowserClose(ms = 5 * 60 * 1000): void {
  if (idleCloseTimer) clearTimeout(idleCloseTimer);
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null;
    void releaseIdleBaikeBrowser(ms);
  }, ms);
  idleCloseTimer.unref?.();
}

export async function closeBaikeBrowser(): Promise<void> {
  const browser = baikeState.browser;
  baikeState.browser = null;
  if (browser) await browser.close().catch(() => undefined);
}

function isTestMode(): boolean {
  try {
    return getConfig().allowTestRoutes;
  } catch {
    return true;
  }
}

/** Logs only provider/timing/confidence/captcha markers — never HTML or credentials. */
const realLogger = (event: MetadataLogEvent): void => {
  if (isTestMode()) return;
  const parts = [`[metadata] ${event.event}`, event.provider ?? '-'];
  if (event.durationMs !== undefined) parts.push(`${event.durationMs}ms`);
  if (event.confidence !== undefined) parts.push(`confidence=${event.confidence}`);
  if (event.captcha !== undefined) parts.push(`captcha=${event.captcha}`);
  if (event.message) parts.push(event.message);
  console.info(parts.join(' '));
};

function createDefaultDeps(): MetadataDeps {
  return {
    fetcher: realFetcher,
    baikeLoader: realBaikeLoader,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    autoEnrich: defaultAutoEnrich,
    logger: realLogger,
  };
}

let deps: MetadataDeps = createDefaultDeps();

export function getMetadataDeps(): MetadataDeps {
  return deps;
}

/** Test hook: merge overrides (fetcher/baikeLoader/now/sleep/autoEnrich/logger). */
export function configureMetadataDeps(patch: Partial<MetadataDeps>): void {
  deps = { ...deps, ...patch };
}

/** Test hook: restore real defaults. */
export function resetMetadataDeps(): void {
  deps = createDefaultDeps();
}

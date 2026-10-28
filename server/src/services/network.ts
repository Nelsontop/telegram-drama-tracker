import type { ProxySettings } from '../adapters/playwright/browser.ts';
import { resolveProxySettings } from '../adapters/playwright/browser.ts';
import { getSettings, type AppSettings } from './settings.ts';

export type ProxyProtocol = 'socks5' | 'http';

export type ProxySettingsView = Pick<
  AppSettings,
  'networkProxyEnabled' | 'networkProxyHost' | 'networkProxyPort' | 'networkProxyProtocol'
>;

/**
 * Turn the "IP + port" settings fields into a Playwright proxy descriptor.
 * Returns null when the proxy is disabled or incomplete.
 */
export function buildProxyFromSettings(settings: ProxySettingsView): ProxySettings | null {
  if (!settings.networkProxyEnabled) return null;
  const host = (settings.networkProxyHost ?? '').trim();
  const port = settings.networkProxyPort;
  if (!host || !port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const scheme = settings.networkProxyProtocol === 'http' ? 'http' : 'socks5';
  return { server: `${scheme}://${host}:${port}` };
}

/** Human-readable form used by diagnostics/UI, e.g. "socks5://127.0.0.1:3067". */
export function describeProxy(proxy: ProxySettings | null): string | null {
  if (!proxy) return null;
  return proxy.server;
}

/**
 * Effective outbound proxy for the browser adapter: application settings win,
 * environment variables remain as a deployment-time fallback (Docker/Compose).
 * Safe to call before the database exists (unit tests) — falls back to env.
 */
export function resolveEffectiveProxy(): ProxySettings | null {
  try {
    const fromSettings = buildProxyFromSettings(getSettings());
    if (fromSettings) return fromSettings;
    const settings = getSettings();
    if (settings.networkProxyEnabled) return null; // enabled but incomplete: do not silently use env
  } catch {
    /* database not ready: use environment only */
  }
  return resolveProxySettings();
}

/** Validates a host accepted by the "IP + port" field (IPv4, hostname, or IPv6 literal). */
export function isValidProxyHost(raw: string): boolean {
  const host = raw.trim();
  if (!host || host.length > 253) return false;
  if (host.includes('/') || host.includes('://') || host.includes(' ')) return false;
  if (/^\[[0-9a-fA-F:.]+\]$/.test(host)) return true; // [::1]
  if (host.includes(':')) return /^[0-9a-fA-F:]+$/.test(host); // bare IPv6
  return /^[A-Za-z0-9.-]+$/.test(host) && !host.startsWith('.') && !host.endsWith('.');
}

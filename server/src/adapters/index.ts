import type { AppConfig } from '../config.ts';
import type { WebAdapter } from './types.ts';
import { MockTelegramAdapter } from './mock.ts';

/**
 * Adapter selection. The mock adapter is fixture-backed; the Playwright adapter
 * drives the official Telegram Web K in a dedicated headless Chromium profile.
 */
export async function createAdapter(config: AppConfig): Promise<WebAdapter> {
  if (config.adapterMode === 'playwright') {
    const module = await import('./playwright.ts');
    return new module.PlaywrightTelegramAdapter(config);
  }
  return new MockTelegramAdapter(config.dataDir);
}

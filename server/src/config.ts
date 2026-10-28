import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export type AdapterMode = 'mock' | 'playwright';

export interface AppConfig {
  host: string;
  port: number;
  /** Root of persistent application data (database, sessions, mock fixtures). */
  dataDir: string;
  /** Default download staging directory; DB settings may override at runtime. */
  downloadsDir: string;
  /** Default media root; DB settings may override at runtime. */
  mediaDir: string;
  adapterMode: AdapterMode;
  /** Directory with the built SPA; served in production. */
  staticDir: string;
  sessionSecret: string;
  /** Exposes /api/_test/* helpers. Only enabled for mock adapter or explicit env. */
  allowTestRoutes: boolean;
  /** Background worker + scheduler loop. Tests usually drive it manually. */
  workerEnabled: boolean;
  workerIntervalMs: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
}

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function loadSessionSecret(dataDir: string): string {
  const explicit = process.env.APP_SESSION_SECRET;
  if (explicit && explicit.length >= 16) return explicit;
  const secretPath = path.join(dataDir, 'session-secret.key');
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const secret = randomBytes(48).toString('base64url');
  writeFileSync(secretPath, secret, { mode: 0o600 });
  return secret;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(
    overrides.dataDir ?? process.env.APP_DATA_DIR ?? path.join(repoRoot, 'data'),
  );
  mkdirSync(dataDir, { recursive: true });
  const adapterMode = (overrides.adapterMode ??
    (process.env.TELEGRAM_ADAPTER === 'playwright' ? 'playwright' : 'mock')) as AdapterMode;
  const config: AppConfig = {
    host: overrides.host ?? process.env.APP_HOST ?? '0.0.0.0',
    port: overrides.port ?? Number(process.env.APP_PORT ?? 8787),
    dataDir,
    downloadsDir: path.resolve(
      overrides.downloadsDir ?? process.env.APP_DOWNLOADS_DIR ?? path.join(dataDir, 'downloads'),
    ),
    mediaDir: path.resolve(
      overrides.mediaDir ?? process.env.APP_MEDIA_DIR ?? path.join(dataDir, 'media'),
    ),
    adapterMode,
    staticDir: path.resolve(overrides.staticDir ?? path.join(repoRoot, 'public')),
    sessionSecret: overrides.sessionSecret ?? loadSessionSecret(dataDir),
    allowTestRoutes:
      overrides.allowTestRoutes ?? boolEnv('APP_ALLOW_TEST_ROUTES', adapterMode === 'mock'),
    workerEnabled: overrides.workerEnabled ?? boolEnv('APP_WORKER_ENABLED', true),
    workerIntervalMs: overrides.workerIntervalMs ?? Number(process.env.APP_WORKER_INTERVAL_MS ?? 1000),
    logLevel: (overrides.logLevel ?? (process.env.APP_LOG_LEVEL as AppConfig['logLevel']) ?? 'info'),
  };
  return config;
}

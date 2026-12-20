import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { findChromiumExecutable } from './adapters/playwright/browser.ts';

export type AdapterMode = 'mock' | 'playwright';
export type AdapterModeSource = 'override' | 'env' | 'auto';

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
  /** How `adapterMode` was chosen: caller override, TELEGRAM_ADAPTER, or auto-detected Chromium. */
  adapterModeSource?: AdapterModeSource;
  /** Directory with the built SPA; served in production. */
  staticDir: string;
  sessionSecret: string;
  /** Exposes /api/_test/* helpers. Only enabled for mock adapter or explicit env. */
  allowTestRoutes: boolean;
  /** Background worker + scheduler loop. Tests usually drive it manually. */
  workerEnabled: boolean;
  workerIntervalMs: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  /**
   * Daily automatic backup (`APP_BACKUP_ENABLED`). Omitted = **disabled**, so a
   * service that never opts in takes no backups and writes no files/events.
   */
  backupEnabled?: boolean;
  /** Root of the backup directories (`APP_BACKUP_DIR`, default `<dataDir>/backups`). */
  backupDir?: string;
  /** Completed backups to keep (`APP_BACKUP_RETENTION`, default 7, min 1). */
  backupRetention?: number;
  /** Local hour of the daily run (`APP_BACKUP_HOUR`, default 4). */
  backupHour?: number;
  /** Local minute of the daily run (`APP_BACKUP_MINUTE`, default 30). */
  backupMinute?: number;
}

/**
 * Backup defaults. They are **optional** fields on `AppConfig` on purpose:
 * `loadConfig()` always fills them, while the two tests that build an
 * `AppConfig` literal (adapter fixtures) keep compiling and simply inherit
 * "disabled / 7 / 04:30" through `backupSettings()`.
 */
export const BACKUP_DEFAULTS = {
  enabled: false,
  retention: 7,
  hour: 4,
  minute: 30,
} as const;

/** Backup settings with every default applied, so callers never re-derive them. */
export interface BackupSettings {
  enabled: boolean;
  dir: string;
  retention: number;
  hour: number;
  minute: number;
}

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

/** Integer env knob, clamped to `[min, max]`; anything unparsable uses `fallback`. */
function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return clampInt(value, min, max);
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Resolved backup settings.
 *
 * `retention` is clamped to `>= 1` on purpose: "0 = delete everything" is not a
 * retention policy, and the newest backup must always survive (`pruneBackups`).
 * The hour/minute are the **local** wall clock, matching `OnCalendar` in
 * `deploy/systemd/drama-backup.timer`.
 */
export function backupSettings(config: AppConfig): BackupSettings {
  return {
    enabled: config.backupEnabled ?? BACKUP_DEFAULTS.enabled,
    dir: path.resolve(config.backupDir ?? path.join(config.dataDir, 'backups')),
    retention: clampInt(config.backupRetention ?? BACKUP_DEFAULTS.retention, 1, 500),
    hour: clampInt(config.backupHour ?? BACKUP_DEFAULTS.hour, 0, 23),
    minute: clampInt(config.backupMinute ?? BACKUP_DEFAULTS.minute, 0, 59),
  };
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

/**
 * Adapter mode precedence: caller override → explicit TELEGRAM_ADAPTER
 * (`playwright` / `mock`) → auto-detect Chromium. An explicit `playwright`
 * still fails closed when the browser is missing; auto only picks it when the
 * executable is actually present.
 */
function resolveAdapterMode(overrides: Partial<AppConfig>): {
  mode: AdapterMode;
  source: AdapterModeSource;
} {
  if (overrides.adapterMode !== undefined) {
    return { mode: overrides.adapterMode, source: 'override' };
  }
  const envMode = process.env.TELEGRAM_ADAPTER;
  if (envMode === 'playwright' || envMode === 'mock') {
    return { mode: envMode, source: 'env' };
  }
  return { mode: findChromiumExecutable() ? 'playwright' : 'mock', source: 'auto' };
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(
    overrides.dataDir ?? process.env.APP_DATA_DIR ?? path.join(repoRoot, 'data'),
  );
  mkdirSync(dataDir, { recursive: true });
  const adapterDecision = resolveAdapterMode(overrides);
  const adapterMode = adapterDecision.mode;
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
    adapterModeSource: adapterDecision.source,
    staticDir: path.resolve(overrides.staticDir ?? path.join(repoRoot, 'public')),
    sessionSecret: overrides.sessionSecret ?? loadSessionSecret(dataDir),
    allowTestRoutes:
      overrides.allowTestRoutes ?? boolEnv('APP_ALLOW_TEST_ROUTES', adapterMode === 'mock'),
    workerEnabled: overrides.workerEnabled ?? boolEnv('APP_WORKER_ENABLED', true),
    workerIntervalMs: overrides.workerIntervalMs ?? Number(process.env.APP_WORKER_INTERVAL_MS ?? 1000),
    logLevel: (overrides.logLevel ?? (process.env.APP_LOG_LEVEL as AppConfig['logLevel']) ?? 'info'),
    backupEnabled: overrides.backupEnabled ?? boolEnv('APP_BACKUP_ENABLED', BACKUP_DEFAULTS.enabled),
    backupDir: path.resolve(
      overrides.backupDir ?? process.env.APP_BACKUP_DIR ?? path.join(dataDir, 'backups'),
    ),
    backupRetention:
      overrides.backupRetention ?? intEnv('APP_BACKUP_RETENTION', BACKUP_DEFAULTS.retention, 1, 500),
    backupHour: overrides.backupHour ?? intEnv('APP_BACKUP_HOUR', BACKUP_DEFAULTS.hour, 0, 23),
    backupMinute: overrides.backupMinute ?? intEnv('APP_BACKUP_MINUTE', BACKUP_DEFAULTS.minute, 0, 59),
  };
  return config;
}

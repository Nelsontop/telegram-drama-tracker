/**
 * Environment wizard endpoints (contract: artifacts/environment-wizard/contract.md §2).
 *
 * Reuses the single transport in `./api.ts`; the wire payload already has the
 * shape below (no snake_case twin or legacy variant to decode).
 */
import { request } from './api.ts';
import type { StorageDiagnosis } from './types.ts';

export type EnvironmentSeverity = 'blocking' | 'recommended' | 'optional';

export type EnvironmentIssueAction =
  'install-chromium' | 'install-ffmpeg' | 'recheck' | 'settings' | 'sources' | 'library' | null;

export type EnvironmentTool = 'chromium' | 'ffmpeg';
export type EnvironmentJobState = 'running' | 'succeeded' | 'failed';
export type EnvironmentAdapterMode = 'mock' | 'playwright';
export type EnvironmentAdapterSource = 'override' | 'env' | 'auto';

export interface EnvironmentJob {
  id: number;
  tool: EnvironmentTool;
  state: EnvironmentJobState;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  /** Tail of the install output (≤16KB, ANSI stripped). */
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

export interface EnvironmentNode {
  version: string;
  /** e.g. `>=24 <25` */
  required: string;
  ok: boolean;
}

export interface EnvironmentPlatform {
  os: string;
  arch: string;
}

export interface EnvironmentAdapter {
  mode: EnvironmentAdapterMode;
  source: EnvironmentAdapterSource;
  chromiumRequired: boolean;
  restartRequired: boolean;
}

export interface EnvironmentChromium {
  found: boolean;
  usable: boolean;
  executable: string | null;
  reason: string | null;
  installable: boolean;
  installHint: string;
}

export interface EnvironmentToolProbe {
  found: boolean;
  version: string | null;
  executable: string | null;
  reason: string | null;
}

export interface EnvironmentFfmpeg extends EnvironmentToolProbe {
  installable: boolean;
  installHint: string;
}

export interface EnvironmentTelegram {
  state: string;
  lastError: string | null;
}

export interface EnvironmentGuide {
  connected: boolean;
  sources: number;
  dramas: number;
}

export interface EnvironmentStorage {
  downloads: StorageDiagnosis;
  media: StorageDiagnosis;
}

export interface EnvironmentStatus {
  checkedAt: string;
  ready: boolean;
  node: EnvironmentNode;
  platform: EnvironmentPlatform;
  adapter: EnvironmentAdapter;
  chromium: EnvironmentChromium;
  ffmpeg: EnvironmentFfmpeg;
  ffprobe: EnvironmentToolProbe;
  storage: EnvironmentStorage;
  /** Description of the effective proxy, or null when none applies. */
  proxy: string | null;
  telegram: EnvironmentTelegram;
  guide: EnvironmentGuide;
  jobs: EnvironmentJob[];
  issues: EnvironmentIssue[];
}

export interface EnvironmentInstallResult {
  job: EnvironmentJob;
}

export async function getEnvironmentStatus(refresh = false): Promise<EnvironmentStatus> {
  return request<EnvironmentStatus>('GET', refresh ? '/api/environment?refresh=1' : '/api/environment');
}

export async function startEnvironmentInstall(tool: EnvironmentTool): Promise<EnvironmentInstallResult> {
  return request<EnvironmentInstallResult>('POST', '/api/environment/install', { tool });
}

/** First-run setup endpoints: usable before any administrator exists. */
export async function getSetupEnvironmentStatus(refresh = false): Promise<EnvironmentStatus> {
  return request<EnvironmentStatus>(
    'GET',
    refresh ? '/api/setup/environment?refresh=1' : '/api/setup/environment',
  );
}

export async function startSetupEnvironmentInstall(tool: EnvironmentTool): Promise<EnvironmentInstallResult> {
  return request<EnvironmentInstallResult>('POST', '/api/setup/environment/install', { tool });
}

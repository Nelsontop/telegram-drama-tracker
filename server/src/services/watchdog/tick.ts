/**
 * 常驻值守（ops watchdog）扫描入口（Slice 3）。
 *
 * 一轮扫描是**只读采集 → 纯规则 → 有限副作用**的流水线：
 *   1. 开关/维护窗口闸门；
 *   2. 代理 / 出网 / 存储探针（有界超时，异常折成失败，不打断扫描）；
 *      出网探测经「应用有效代理」（与 `resolveEffectiveProxy()` 同一规则：
 *      settings 优先、env 回退；settings 启用但配置不完整时不回退 env；
 *      没有有效代理时直连）；
 *   3. `collectWatchSnapshot` + `evaluateRules`；新发现与重开各发一次告警；
 *   4. `syncFixJobs`：把关联 dev 任务的终态映射回异常单状态机；
 *   5. `acceptIncidents`：缺席计数、观察窗口验收、自愈结案、复发升级；
 *   6. `maybeQueueFix`：全部闸门通过才建**一条**修复任务。
 *
 * 常驻方式是 `workers/registry.ts` 的 tick：`watchdogTick` 只启动后台扫描后
 * 立即返回，绝不 await，下载/调度 worker 共用同一个泵。时间一律由 `now()`
 * 注入，测试不需要真实等待。
 */

import { recordEvent } from '../../events.ts';
import { DEV_JOB_ACTIVE_STATES } from '../../../../shared/taxonomy.ts';
import { enqueueAlert, sanitizeAlertText, type AlertEnqueueResult, type AlertInput } from '../alerts.ts';
import { adapterQueuePausedUntil } from '../adapter-failure-breaker.ts';
import { isMaintenanceActive } from '../maintenance.ts';
import { startOfLocalDayUtc } from '../daily-report.ts';
import { cancelJob, findAnyActiveJob, findBlockingDevJob, getJob } from '../dev/jobs.ts';
import { resolveProxySettings } from '../../adapters/playwright/browser.ts';
import { buildProxyFromSettings } from '../network.ts';
import {
  getSettings,
  probeStorage as realProbeStorage,
  type AppSettings,
  type StorageDiagnosis,
  type StorageKind,
} from '../settings.ts';
import {
  WATCHDOG_FIX_COOLDOWN_MS,
  countWatchdogJobsSince,
  evaluateFixGate,
  lastWatchdogJobAt,
  queueFixJob,
  type FixGateReason,
} from './autofix.ts';
import {
  DEFAULT_EGRESS_TIMEOUT_MS,
  advanceProbeHealth,
  probeHttp,
  probeTcp,
  type ProbeHealth,
  type ProbeResult,
} from './probe.ts';
import {
  collectWatchSnapshot,
  evaluateRules,
  EXPECTED_BY_KIND,
  FALLBACK_EXPECTED,
  isEgressConfigured,
  isProxyConfigured,
  sanitizeWatchdogText,
} from './rules.ts';
import {
  appendIncidentEvent,
  countIncidentsByStatus,
  listIncidents,
  markAbsent,
  resolveIncident,
  updateIncident,
  upsertFinding,
} from './store.ts';
import type { WatchdogFinding, WatchdogIncident, WatchdogIncidentStatus } from './types.ts';

/* ------------------------------------------------------------------ 注入 */

export interface WatchdogScanDeps {
  now?: () => Date;
  probeProxy?: (settings: AppSettings) => Promise<ProbeResult>;
  probeEgress?: (settings: AppSettings) => Promise<ProbeResult>;
  probeStorage?: (kind: StorageKind, path: string) => Promise<StorageDiagnosis>;
  enqueueAlert?: typeof enqueueAlert;
  adapterPausedUntil?: (nowMs: number) => number | null;
}

export interface WatchdogScanResult {
  skipped: 'disabled' | 'maintenance' | null;
  findings: number;
  created: number;
  reopened: number;
  jobsCreated: number;
  alertsQueued: number;
  errors: string[];
}

export interface WatchdogHealth {
  lastScanAt: string | null;
  lastScanOk: boolean;
  lastError: string | null;
  findings: number;
  enabled: boolean;
  open: number;
  fixQueued: number;
  fixing: number;
  observing: number;
  escalated: number;
}

/* ---------------------------------------------------------------- 常量 */

/** 存储探测节流（计划 §8：15 分钟一次）。 */
const STORAGE_PROBE_INTERVAL_MS = 15 * 60_000;
/** 同一拒绝原因最多每 30 分钟写一次 `auto_fix_skipped`，避免刷事件表。 */
const SKIP_EVENT_INTERVAL_MS = 30 * 60_000;
/** 连续失败到第几轮才发 P1 告警（计划 §8：连续 3 次）。 */
const SCAN_FAILURE_ALERT_STREAK = 3;
/** 自愈结案：open / fix_queued 的门槛。 */
const SELF_CLEAR_ABSENT_SCANS = 3;
const SELF_CLEAR_QUIET_MS = 15 * 60_000;
/** escalated 单自愈更保守，避免把人工已接手的单悄悄关掉。 */
const ESCALATED_SELF_CLEAR_QUIET_MS = 60 * 60_000;
/** 单轮最多处理的异常单数（防止异常单表异常增长时拖垮 tick）。 */
const INCIDENT_SCAN_LIMIT = 500;

/*
 * 活跃 dev 状态由 `shared/taxonomy.ts` 派生（S8b）：本文件只回答「这个状态归谁」，
 * 不再自带值表。`DEV_JOB_ACTIVE_STATES` = 计划 §6 状态机左侧（任务仍在该异常单名下
 * 推进）；「不在 ACTIVE 里就保守升级」的兜底分支覆盖了原先那份 `ESCALATE_DEV_STATUSES`
 * 死名单（S8b 补丁已删：它在本文件 0 引用，`succeeded` 在更早的 `fix_deployed` 分支
 * 就 `continue` 了）。升级口径若真要枚举化，请在 taxonomy 里加分组。
 */
const ACTIVE_DEV_STATUSES: readonly string[] = DEV_JOB_ACTIVE_STATES;

/** 未结案的状态集合（`resolved` 之外的全部）。 */
const NON_TERMINAL_STATUSES: readonly WatchdogIncidentStatus[] = [
  'open',
  'fix_queued',
  'fixing',
  'observing',
  'escalated',
];

const SKIP_REASON_LABELS: Record<string, string> = {
  persistence: '异常尚未稳定（需要连续两轮命中）',
  muted: '该异常处于静音窗口',
  attempts: '该异常已自动尝试过一次',
};

const HEALTHY_PROBE: ProbeResult = { ok: true, reason: null, durationMs: 0 };
const SKIP_PROBE: ProbeResult = { ok: false, reason: 'probe_error', durationMs: 0 };

/* ------------------------------------------------------------ 模块状态 */

let overrides: WatchdogScanDeps = {};
let probeHealth: { proxy: ProbeHealth; egress: ProbeHealth } = {
  proxy: { ok: true, reason: null, consecutiveFailures: 0 },
  egress: { ok: true, reason: null, consecutiveFailures: 0 },
};
let storageProbeState: {
  at: number;
  downloads: StorageDiagnosis | null;
  media: StorageDiagnosis | null;
} | null = null;
let scanState: {
  lastScanAt: string | null;
  lastScanOk: boolean;
  lastError: string | null;
  findings: number;
} = { lastScanAt: null, lastScanOk: false, lastError: null, findings: 0 };
let inFlightRun: Promise<void> | null = null;
let lastScanStartedAt = 0;
const skipLoggedAt = new Map<string, number>();
/** 连续失败轮数（成功即清零）；只在内存里，进程重启后重新累计。 */
let scanFailureStreak = 0;
/** 本轮连续失败是否已经告过警，避免每轮刷同一条 P1。 */
let scanFailureAlerted = false;

/** 测试注入点：覆盖探针/告警/时钟，生产不设置。 */
export function setWatchdogDepsForTests(deps: WatchdogScanDeps): void {
  overrides = deps;
}

/** 回到「刚启动」的内存态：探针计数、存储缓存、节流时间、健康快照全部清空。 */
export function resetWatchdogForTests(): void {
  overrides = {};
  probeHealth = {
    proxy: { ok: true, reason: null, consecutiveFailures: 0 },
    egress: { ok: true, reason: null, consecutiveFailures: 0 },
  };
  storageProbeState = null;
  scanState = { lastScanAt: null, lastScanOk: false, lastError: null, findings: 0 };
  inFlightRun = null;
  lastScanStartedAt = 0;
  skipLoggedAt.clear();
  scanFailureStreak = 0;
  scanFailureAlerted = false;
}

/* ---------------------------------------------------------------- 小工具 */

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const value = String(error ?? '');
  return value === '' ? 'unknown_error' : value;
}

function emptyResult(): WatchdogScanResult {
  return {
    skipped: null,
    findings: 0,
    created: 0,
    reopened: 0,
    jobsCreated: 0,
    alertsQueued: 0,
    errors: [],
  };
}

function defaultProbeProxy(settings: AppSettings): Promise<ProbeResult> {
  return probeTcp(settings.networkProxyHost, Number(settings.networkProxyPort ?? 0), 2000);
}

/**
 * 出网探测默认实现：目标 URL 取 settings，出站代理取「应用有效代理」
 * （与 `resolveEffectiveProxy()` 等价，但以传入的 `settings` 为准：settings 优先、
 * env 回退；settings 启用但配置不完整时不回退 env）。没有有效代理时 probeHttp
 * 直连。导出供测试/诊断直接调用。
 */
export function defaultProbeEgress(settings: AppSettings): Promise<ProbeResult> {
  const fromSettings = buildProxyFromSettings(settings);
  const proxy = fromSettings ?? (settings.networkProxyEnabled ? null : resolveProxySettings());
  return probeHttp(settings.opsWatchdogProbeUrl, DEFAULT_EGRESS_TIMEOUT_MS, proxy);
}

/** 探针唯一允许的失败形态是「一条失败结果」，绝不允许把异常抛给扫描。 */
async function safeProbe(
  label: string,
  errors: string[],
  fn: () => Promise<ProbeResult>,
): Promise<ProbeResult> {
  try {
    const result = await fn();
    if (!result || typeof result.ok !== 'boolean') return SKIP_PROBE;
    return result;
  } catch {
    errors.push(label);
    return SKIP_PROBE;
  }
}

function severityRank(incident: WatchdogIncident): number {
  return incident.severity === 'P0' ? 0 : 1;
}

/** 告警里给人工看的「期望行为」：与 brief 用同一张映射表。 */
function expectedForKind(kind: string): string {
  return EXPECTED_BY_KIND[kind] ?? FALLBACK_EXPECTED;
}

/**
 * 全部未结案异常单。`listIncidents` 一次只接受一个状态，这里合并五个非终态；
 * limit 是总上限，超过就不再往后翻（单轮扫描有界优先于完整）。
 */
function listNonTerminalIncidents(limit: number): WatchdogIncident[] {
  const collected: WatchdogIncident[] = [];
  for (const status of NON_TERMINAL_STATUSES) {
    if (collected.length >= limit) break;
    const page = listIncidents({ status, limit: 200 });
    collected.push(...page.items);
  }
  return collected.slice(0, limit);
}

/** 告警正文：只放 kind/级别/规则给的事实与证据，最终再按 900 字符脱敏。 */
function findingAlertContent(finding: WatchdogFinding): string {
  let evidence: string;
  try {
    evidence = JSON.stringify(finding.evidence ?? {});
  } catch {
    evidence = '{}';
  }
  return `类型：${finding.kind}；级别：${finding.severity}；${finding.detail}；期望：${finding.expected}；证据：${evidence}`;
}

/* ---------------------------------------------------------------- 告警 */

async function queueAlert(
  input: AlertInput,
  deps: WatchdogScanDeps,
  result: WatchdogScanResult,
): Promise<AlertEnqueueResult> {
  const enqueue = deps.enqueueAlert ?? enqueueAlert;
  const payload: AlertInput = {
    level: input.level,
    eventType: input.eventType,
    dedupeKey: input.dedupeKey,
    title: sanitizeAlertText(input.title, 120) || '值守告警',
    content: sanitizeAlertText(input.content, 900),
  };
  try {
    const outcome = await enqueue(payload);
    if (outcome && outcome.queued === true) result.alertsQueued += 1;
    return outcome ?? { queued: false };
  } catch (error) {
    result.errors.push(`alert:${sanitizeWatchdogText(errorMessage(error), 120)}`);
    return { queued: false };
  }
}

/* ------------------------------------------------------------ 探针/存储 */

async function collectStorage(
  now: Date,
  settings: AppSettings,
  deps: WatchdogScanDeps,
  errors: string[],
): Promise<{ downloads: StorageDiagnosis | null; media: StorageDiagnosis | null }> {
  const nowMs = now.getTime();
  if (storageProbeState && nowMs - storageProbeState.at < STORAGE_PROBE_INTERVAL_MS) {
    return { downloads: storageProbeState.downloads, media: storageProbeState.media };
  }
  const probe = deps.probeStorage ?? realProbeStorage;
  const run = async (kind: StorageKind, target: string): Promise<StorageDiagnosis | null> => {
    try {
      return await probe(kind, target);
    } catch {
      errors.push(`storage.${kind}`);
      return null;
    }
  };
  const downloads = await run('downloads', settings.downloadsDir);
  const media = await run('media', settings.mediaDir);
  storageProbeState = { at: nowMs, downloads, media };
  return { downloads, media };
}

/* ------------------------------------------------------- ⑥ 验收状态机 */

function settleDeadline(now: Date, settleMinutes: number): string {
  const minutes = Number.isFinite(settleMinutes) ? Math.max(1, Math.trunc(settleMinutes)) : 30;
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

async function escalateIncident(
  incident: WatchdogIncident,
  now: Date,
  jobStatus: string | null,
  deps: WatchdogScanDeps,
  result: WatchdogScanResult,
): Promise<void> {
  updateIncident(incident.id, 'escalated', {}, now);
  appendIncidentEvent(
    incident.id,
    'fix_escalated',
    jobStatus === null
      ? '关联修复任务已不存在（job_missing），需人工处理'
      : `修复任务停在 ${jobStatus}，自动修复不能继续，需人工处理`,
    { jobStatus },
    now,
  );
  await queueAlert(
    {
      // 升级告警的级别跟随异常本身的级别：P0 异常不能被降级成 P1 汇总。
      level: incident.severity,
      eventType: 'watchdog.fix_escalated',
      dedupeKey: `watchdog:${incident.fingerprint}:escalated`,
      title: `[值守] ${incident.title} 需人工处理`,
      content: `值守异常「${incident.title}」（${incident.kind}）的自动修复没有走到成功终态${
        jobStatus === null ? '（任务已不存在）' : `（任务停在 ${jobStatus}）`
      }，请人工接手。期望：${expectedForKind(incident.kind)}`,
    },
    deps,
    result,
  );
}

/**
 * 把关联 dev 任务的终态映射回异常单：
 *  - 任务被 worker 认领（离开 `queued`/`received`/`clarifying`）→ `fix_queued`
 *    提升为 `fixing`；仍停在 `queued` 时**不**提升，留给 `acceptIncidents`
 *    判定「异常自己消失 → 取消任务」；
 *  - `succeeded` → `observing` + settle 截止时间；
 *  - 半路终态 / 任务不存在 → `escalated`（`branch_ready` 绝不冒充修复成功）。
 *
 * 判定只看任务状态、不看本轮是否仍看见异常：跟着 `seen` 提升会让排队的修复
 * 任务在异常自愈后继续跑，且 `fix_queued` 自愈分支永远走不到。
 */
async function syncFixJobs(
  now: Date,
  settings: AppSettings,
  deps: WatchdogScanDeps,
  result: WatchdogScanResult,
): Promise<void> {
  const candidates = listNonTerminalIncidents(INCIDENT_SCAN_LIMIT).filter(
    (incident) =>
      incident.status === 'fix_queued' || incident.status === 'fixing' || incident.status === 'observing',
  );

  for (const incident of candidates) {
    try {
      if (incident.devJobId === null) {
        await escalateIncident(incident, now, null, deps, result);
        continue;
      }
      const job = getJob(incident.devJobId);
      if (!job) {
        await escalateIncident(incident, now, null, deps, result);
        continue;
      }
      const status = String(job.status);

      if (status === 'succeeded') {
        if (incident.status === 'observing') continue;
        if (incident.status === 'fix_queued') updateIncident(incident.id, 'fixing', {}, now);
        const settleUntil = settleDeadline(now, settings.opsWatchdogSettleMinutes);
        updateIncident(incident.id, 'observing', { settleUntil }, now);
        appendIncidentEvent(
          incident.id,
          'fix_deployed',
          `修复任务 #${job.id} 已上线，进入观察窗口`,
          { devJobId: job.id, settleUntil },
          now,
        );
        await queueAlert(
          {
            level: 'P1',
            eventType: 'watchdog.fix_deployed',
            dedupeKey: `watchdog:${incident.fingerprint}:fix_deployed`,
            title: `[值守] ${incident.title} 已修复待观察`,
            content: `值守异常「${incident.title}」（${incident.kind}）的修复任务 #${job.id} 已成功，进入观察窗口（${settleUntil}）。若窗口内复发会自动升级人工。`,
          },
          deps,
          result,
        );
        continue;
      }

      if (ACTIVE_DEV_STATUSES.includes(status)) {
        if (incident.status === 'fix_queued') {
          // 只有任务真正被 worker 认领（离开 queued/received/clarifying）才进入
          // `fixing`。和「本轮是否仍看见异常」无关：一旦跟着 seen 提升，异常消失
          // 后 acceptIncidents 的 fix_queued 自愈分支就永远走不到，排队任务也不会
          // 被取消。
          const started = status !== 'queued' && status !== 'received' && status !== 'clarifying';
          if (started) updateIncident(incident.id, 'fixing', {}, now);
        }
        continue;
      }

      // 半路终态与未知状态都保守升级：宁可多叫一次人，也不假装修好了。
      await escalateIncident(incident, now, status, deps, result);
    } catch (error) {
      result.errors.push(`sync:${incident.id}`);
    }
  }
}

function resolveSelfCleared(incident: WatchdogIncident, now: Date, absentScans: number): void {
  resolveIncident(incident.id, 'self_cleared', now);
  appendIncidentEvent(incident.id, 'self_cleared', '异常已连续多轮未被发现，自动结案', { absentScans }, now);
}

/**
 * 缺席侧的验收/自愈：
 *  - `observing` + settle 到期 → `resolved(fix_verified)`；
 *  - `open` / `escalated` 连续 3 轮未见且安静够久 → `resolved(self_cleared)`；
 *  - `fix_queued` 且任务还停在 `queued` → 先取消任务再自愈；
 *  - `fixing` 运行中不自动结案。
 */
async function acceptIncidents(
  now: Date,
  seen: Set<string>,
  deps: WatchdogScanDeps,
  result: WatchdogScanResult,
): Promise<void> {
  const incidents = listNonTerminalIncidents(INCIDENT_SCAN_LIMIT);
  const nowMs = now.getTime();

  for (const incident of incidents) {
    try {
      if (seen.has(incident.fingerprint)) {
        // 观察窗口内复发：修的是代码，但异常还在 —— 立刻升级，不自动建第二个任务。
        if (incident.status === 'observing') {
          updateIncident(incident.id, 'escalated', {}, now);
          appendIncidentEvent(
            incident.id,
            'fix_regressed',
            '观察窗口内异常复发，自动修复未生效',
            { jobStatus: 'succeeded' },
            now,
          );
          await queueAlert(
            {
              level: incident.severity,
              eventType: 'watchdog.fix_regressed',
              dedupeKey: `watchdog:${incident.fingerprint}:fix_regressed`,
              title: `[值守] ${incident.title} 修复后复发`,
              content: `值守异常「${incident.title}」（${incident.kind}）在观察窗口内再次出现，说明自动修复没有解决根因，请人工接手。`,
            },
            deps,
            result,
          );
        }
        continue;
      }

      const updated = markAbsent(incident.id, now);
      if (!updated) continue;
      const absentScans = updated.absentScans;
      const lastSeenMs = Date.parse(incident.lastSeenAt);
      const quietMs = Number.isFinite(lastSeenMs) ? nowMs - lastSeenMs : Number.POSITIVE_INFINITY;
      const oldEnoughAbsent = absentScans >= SELF_CLEAR_ABSENT_SCANS && quietMs > SELF_CLEAR_QUIET_MS;

      if (incident.status === 'observing') {
        const settleMs = incident.settleUntil ? Date.parse(incident.settleUntil) : Number.NaN;
        if (Number.isFinite(settleMs) && settleMs <= nowMs) {
          resolveIncident(incident.id, 'fix_verified', now);
          appendIncidentEvent(
            incident.id,
            'accepted',
            '观察窗口内未再复发，异常已验收结案',
            { jobId: incident.devJobId, settleUntil: incident.settleUntil },
            now,
          );
        }
        continue;
      }

      if (incident.status === 'open') {
        if (oldEnoughAbsent) resolveSelfCleared(incident, now, absentScans);
        continue;
      }

      if (incident.status === 'escalated') {
        if (absentScans >= SELF_CLEAR_ABSENT_SCANS && quietMs > ESCALATED_SELF_CLEAR_QUIET_MS) {
          resolveSelfCleared(incident, now, absentScans);
        }
        continue;
      }

      if (incident.status === 'fix_queued') {
        if (!oldEnoughAbsent || incident.devJobId === null) continue;
        const job = getJob(incident.devJobId);
        if (!job || job.status !== 'queued') continue;
        try {
          cancelJob(job.id, 'watchdog_self_cleared');
        } catch {
          // 任务已被并发接管/取消：状态机冲突不影响异常单结案。
        }
        resolveSelfCleared(incident, now, absentScans);
        continue;
      }

      // fixing：执行器还在跑，不自动结案。
    } catch (error) {
      result.errors.push(`accept:${incident.id}`);
    }
  }
}

/* -------------------------------------------------------- ⑦ 自动建任务 */

function logAutoFixSkip(incident: WatchdogIncident, reason: FixGateReason, now: Date): void {
  const key = `${incident.id}:${reason}`;
  const last = skipLoggedAt.get(key) ?? 0;
  if (now.getTime() - last < SKIP_EVENT_INTERVAL_MS) return;
  skipLoggedAt.set(key, now.getTime());
  try {
    appendIncidentEvent(
      incident.id,
      'auto_fix_skipped',
      `本轮未自动修复：${SKIP_REASON_LABELS[reason] ?? reason}`,
      { reason },
      now,
    );
  } catch {
    skipLoggedAt.delete(key);
  }
}

/**
 * 自动建单。开关关闭、有活跃/阻塞任务、冷却或日额度用尽时**直接返回**，
 * 不逐条记 skip（否则每轮扫描都会刷事件表）；逐条拒绝只在真正走到候选阶段时记。
 */
function maybeQueueFix(now: Date, settings: AppSettings, result: WatchdogScanResult): number {
  if (settings.opsWatchdogAutoFixEnabled !== true || settings.qqDevEnabled !== true) return 0;
  try {
    if (findAnyActiveJob()) return 0;
    if (findBlockingDevJob()) return 0;

    const dayStart = startOfLocalDayUtc(now, settings.timezone).toISOString();
    const jobsToday = countWatchdogJobsSince(dayStart);
    const lastJobAt = lastWatchdogJobAt();
    const lastMs = lastJobAt ? Date.parse(lastJobAt) : Number.NaN;
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < WATCHDOG_FIX_COOLDOWN_MS) return 0;
    if (jobsToday >= settings.opsWatchdogDailyJobLimit) return 0;

    const open = listIncidents({ status: 'open', limit: 200 }).items;
    const ordered = open.slice().sort((a, b) => {
      const rank = severityRank(a) - severityRank(b);
      if (rank !== 0) return rank;
      const aFirst = Date.parse(a.firstSeenAt);
      const bFirst = Date.parse(b.firstSeenAt);
      if (!Number.isFinite(aFirst) || !Number.isFinite(bFirst)) return a.id - b.id;
      return aFirst === bFirst ? a.id - b.id : aFirst - bFirst;
    });

    for (const incident of ordered) {
      const gate = evaluateFixGate({
        incident,
        settings,
        now,
        activeJob: false,
        blockingJob: false,
        jobsToday,
        lastJobAt,
      });
      if (gate.ok) {
        queueFixJob(incident, now);
        return 1;
      }
      if (gate.reason === 'persistence' || gate.reason === 'muted' || gate.reason === 'attempts') {
        logAutoFixSkip(incident, gate.reason, now);
      }
    }
  } catch (error) {
    result.errors.push(`autofix:${sanitizeWatchdogText(errorMessage(error), 120)}`);
  }
  return 0;
}

/* -------------------------------------------------------------- 扫描主体 */

export async function runWatchdogScan(deps: WatchdogScanDeps = {}): Promise<WatchdogScanResult> {
  const merged: WatchdogScanDeps = { ...overrides, ...deps };
  const now = merged.now?.() ?? new Date();
  const result = emptyResult();

  try {
    const settings = getSettings();
    if (settings.opsWatchdogEnabled !== true) {
      result.skipped = 'disabled';
      return result;
    }
    if (isMaintenanceActive()) {
      result.skipped = 'maintenance';
      return result;
    }

    /* 探针：配置缺失视为「不需要探测」，结果是健康而不是失败。 */
    const proxyResult = isProxyConfigured(settings)
      ? await safeProbe('probe.proxy', result.errors, () =>
          (merged.probeProxy ?? defaultProbeProxy)(settings),
        )
      : HEALTHY_PROBE;
    probeHealth.proxy = advanceProbeHealth(probeHealth.proxy, proxyResult);

    const egressResult = isEgressConfigured(settings)
      ? await safeProbe('probe.egress', result.errors, () =>
          (merged.probeEgress ?? defaultProbeEgress)(settings),
        )
      : HEALTHY_PROBE;
    probeHealth.egress = advanceProbeHealth(probeHealth.egress, egressResult);

    const storage = await collectStorage(now, settings, merged, result.errors);

    const adapterPausedUntil = (merged.adapterPausedUntil ?? adapterQueuePausedUntil)(now.getTime()) ?? null;
    const { snapshot, errors: snapshotErrors } = await collectWatchSnapshot({
      now,
      settings,
      proxy: probeHealth.proxy,
      egress: probeHealth.egress,
      storage,
      adapterPausedUntil,
    });
    for (const name of snapshotErrors) result.errors.push(`snapshot.${name}`);

    const findings = evaluateRules(snapshot);
    result.findings = findings.length;
    const seen = new Set(findings.map((finding) => finding.fingerprint));

    for (const finding of findings) {
      const upserted = upsertFinding(finding, now);
      if (upserted.created) result.created += 1;
      if (upserted.reopened) result.reopened += 1;
      if (!upserted.created && !upserted.reopened) continue;
      const action = upserted.created ? 'detected' : 'reopened';
      await queueAlert(
        {
          level: finding.severity,
          eventType: `watchdog.${finding.kind}`,
          dedupeKey: `watchdog:${finding.fingerprint}:${action}`,
          title: `[值守] ${finding.title}`,
          content: findingAlertContent(finding),
        },
        merged,
        result,
      );
    }

    await syncFixJobs(now, settings, merged, result);
    await acceptIncidents(now, seen, merged, result);
    result.jobsCreated = maybeQueueFix(now, settings, result);

    scanState = {
      lastScanAt: now.toISOString(),
      lastScanOk: true,
      lastError: null,
      findings: findings.length,
    };
    return result;
  } catch (error) {
    scanState = {
      lastScanAt: now.toISOString(),
      lastScanOk: false,
      lastError: sanitizeWatchdogText(errorMessage(error), 200),
      findings: result.findings,
    };
    throw error;
  }
}

/* ------------------------------------------------------------ tick 宿主 */

/**
 * 记录一次扫描失败（计划 §8）：每轮都写 `watchdog.scan_failed` 事件，连续第
 * 3 轮才发一条 P1 告警——值守器自己坏掉时，只有告警能让人知道；但每轮都告警
 * 会把「检测停摆」刷成噪音，所以同一轮连续失败只告一次，直到恢复成功。
 *
 * 告警走和规则告警同一个 `enqueueAlert`（P1 每日汇总窗口），不新增通道。
 */
export async function recordWatchdogScanFailure(
  error: unknown,
  deps: WatchdogScanDeps = overrides,
): Promise<void> {
  scanFailureStreak += 1;
  const detail = sanitizeWatchdogText(errorMessage(error), 200);

  try {
    recordEvent({
      severity: 'error',
      category: 'watchdog.scan_failed',
      message: '值守扫描失败',
      data: { error: detail },
    });
  } catch {
    // 事件写入失败不能再抛：失败记录本身不能变成新的失败源。
  }

  if (scanFailureStreak < SCAN_FAILURE_ALERT_STREAK || scanFailureAlerted) return;
  scanFailureAlerted = true;

  const enqueue = deps.enqueueAlert ?? enqueueAlert;
  try {
    await enqueue({
      level: 'P1',
      eventType: 'watchdog.scan_failed',
      dedupeKey: 'watchdog:scan_failed:consecutive',
      title: '[值守] 扫描连续失败',
      content: sanitizeAlertText(
        `值守扫描连续 ${scanFailureStreak} 次失败，自动检测可能已停摆，请检查 /api/health 与日志。最近错误：${detail}`,
        900,
      ),
    });
  } catch {
    // 告警通道故障不能盖住「扫描已经失败」这个事实。
  }
}

/**
 * 常驻 tick：只负责「现在能不能扫描」，真正的扫描在后台跑。
 * 已有 inFlight、开关关闭、或未到 `opsWatchdogIntervalSeconds` 都直接返回。
 */
export async function watchdogTick(): Promise<void> {
  if (inFlightRun) return;

  let settings: AppSettings;
  try {
    settings = getSettings();
  } catch {
    return;
  }
  if (settings.opsWatchdogEnabled !== true) return;

  const intervalMs = Math.max(1_000, (Number(settings.opsWatchdogIntervalSeconds) || 120) * 1_000);
  const startedAt = Date.now();
  if (lastScanStartedAt > 0 && startedAt - lastScanStartedAt < intervalMs) return;
  lastScanStartedAt = startedAt;

  inFlightRun = runWatchdogScan(overrides)
    .then(() => {
      // 一次成功扫描（含 skipped）即视为恢复：清零连续失败计数，允许下次再告警。
      scanFailureStreak = 0;
      scanFailureAlerted = false;
    })
    .catch(async (error: unknown) => {
      await recordWatchdogScanFailure(error, overrides);
    })
    .finally(() => {
      inFlightRun = null;
    });
  // 刻意不 await：扫描与下载/调度共用同一个 tick 泵。
}

/** 测试/维护用：等当前后台扫描结束（含其自身的错误处理）。 */
export async function awaitWatchdogIdle(): Promise<void> {
  for (let guard = 0; guard < 1_000; guard += 1) {
    const pending = inFlightRun;
    if (!pending) return;
    try {
      await pending;
    } catch {
      // runWatchdogScan 的失败已在 watchdogTick 内部记录。
    }
    if (inFlightRun === pending) return;
  }
}

/** 健康检查：内存态 + 未结案计数；任何一步失败都降级为保守值，绝不影响 /api/health。 */
export function getWatchdogHealth(): WatchdogHealth {
  let enabled = false;
  try {
    enabled = getSettings().opsWatchdogEnabled === true;
  } catch {
    enabled = false;
  }
  let counts: Record<WatchdogIncidentStatus, number> | null = null;
  try {
    counts = countIncidentsByStatus();
  } catch {
    counts = null;
  }
  return {
    lastScanAt: scanState.lastScanAt,
    lastScanOk: scanState.lastScanOk,
    lastError: scanState.lastError,
    findings: scanState.findings,
    enabled,
    open: counts?.open ?? 0,
    fixQueued: counts?.fix_queued ?? 0,
    fixing: counts?.fixing ?? 0,
    observing: counts?.observing ?? 0,
    escalated: counts?.escalated ?? 0,
  };
}

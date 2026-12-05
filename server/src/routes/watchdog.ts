/**
 * Ops watchdog API: summary, incident list/detail and the three admin actions
 * (scan / mute / retry-fix) added for the 自动值守 page.
 *
 * Admin session and the `x-dsh-client` mutation header are enforced globally by
 * app.ts; this module deliberately adds no public route and no execution hook.
 * Writes re-read the incident after the store call so the page always renders
 * the server's state instead of guessing the transition.
 *
 * Contract: docs/implementation/ops-watchdog-plan.md §7.
 */

import type { FastifyInstance } from 'fastify';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, optionalInt, optionalString } from '../lib/validate.ts';
import { startOfLocalDayUtc } from '../services/daily-report.ts';
import { findAnyActiveJob, findBlockingDevJob } from '../services/dev/jobs.ts';
import { getSettings } from '../services/settings.ts';
import {
  WATCHDOG_FIX_COOLDOWN_MS,
  countWatchdogJobsSince,
  lastWatchdogJobAt,
  queueFixJob,
} from '../services/watchdog/autofix.ts';
import { isEgressConfigured, isProxyConfigured } from '../services/watchdog/rules.ts';
import {
  countIncidentsByStatus,
  countResolvedSince,
  getIncident,
  listIncidentEvents,
  listIncidents,
  setIncidentMutedUntil,
} from '../services/watchdog/store.ts';
import { getWatchdogHealth, runWatchdogScan } from '../services/watchdog/tick.ts';
import {
  WATCHDOG_INCIDENT_STATUSES,
  isWatchdogIncidentStatus,
  type WatchdogIncident,
  type WatchdogIncidentEvent,
  type WatchdogIncidentStatus,
} from '../services/watchdog/types.ts';
import type {
  WireWatchdogIncident,
  WireWatchdogIncidentEvent,
  WireWatchdogSummary,
} from '../../../shared/wire.ts';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MAX_OFFSET = 100_000;
const KIND_MAX_LENGTH = 120;
const DEFAULT_MUTE_MINUTES = 360;
const MAX_MUTE_MINUTES = 10_080;
const INCIDENT_EVENT_LIMIT = 200;

function queryRecord(query: unknown): Record<string, unknown> {
  return query && typeof query === 'object' ? (query as Record<string, unknown>) : {};
}

/**
 * Store DTO → wire shape. Pure field mapping: the store already stores sanitised
 * `detail` / `evidence`, so re-filtering here would only hide facts from the UI.
 */
export function wireIncident(incident: WatchdogIncident): WireWatchdogIncident {
  return {
    id: incident.id,
    fingerprint: incident.fingerprint,
    dedupeGroup: incident.dedupeGroup,
    kind: incident.kind,
    severity: incident.severity,
    title: incident.title,
    detail: incident.detail,
    evidence: incident.evidence,
    status: incident.status,
    autoFixable: incident.autoFixable,
    occurrences: incident.occurrences,
    consecutiveSeen: incident.consecutiveSeen,
    absentScans: incident.absentScans,
    reopenCount: incident.reopenCount,
    devJobId: incident.devJobId,
    fixAttempts: incident.fixAttempts,
    lastFixAt: incident.lastFixAt,
    settleUntil: incident.settleUntil,
    mutedUntil: incident.mutedUntil,
    firstSeenAt: incident.firstSeenAt,
    lastSeenAt: incident.lastSeenAt,
    resolvedAt: incident.resolvedAt,
    resolution: incident.resolution,
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
  };
}

function wireEvent(event: WatchdogIncidentEvent): WireWatchdogIncidentEvent {
  return {
    id: event.id,
    incidentId: event.incidentId,
    kind: event.kind,
    message: event.message,
    data: event.data,
    createdAt: event.createdAt,
  };
}

/** Page header + counters + auto-fix budget; mirrored by `POST /scan`. */
function buildSummary(now: Date = new Date()): WireWatchdogSummary {
  const settings = getSettings();
  const health = getWatchdogHealth();
  const counts = countIncidentsByStatus();
  const dayStart = startOfLocalDayUtc(now, settings.timezone).toISOString();
  const lastJobAt = lastWatchdogJobAt();
  const lastJobMs = lastJobAt ? Date.parse(lastJobAt) : Number.NaN;
  const cooldownMs = Number.isFinite(lastJobMs) ? lastJobMs + WATCHDOG_FIX_COOLDOWN_MS : Number.NaN;
  return {
    enabled: settings.opsWatchdogEnabled === true,
    autoFixEnabled: settings.opsWatchdogAutoFixEnabled === true,
    devEnabled: settings.qqDevEnabled === true,
    intervalSeconds: settings.opsWatchdogIntervalSeconds,
    settleMinutes: settings.opsWatchdogSettleMinutes,
    dailyJobLimit: settings.opsWatchdogDailyJobLimit,
    lastScanAt: health.lastScanAt,
    lastScanOk: health.lastScanOk,
    lastError: health.lastError,
    counts: {
      open: counts.open,
      fixQueued: counts.fix_queued,
      fixing: counts.fixing,
      observing: counts.observing,
      escalated: counts.escalated,
      resolvedToday: countResolvedSince(dayStart),
    },
    autoFix: {
      usedToday: countWatchdogJobsSince(dayStart),
      dailyLimit: settings.opsWatchdogDailyJobLimit,
      // 冷却窗口结束时间；已过期时明确返回 null，页面不必自己算时间。
      cooldownUntil:
        Number.isFinite(cooldownMs) && cooldownMs > now.getTime()
          ? new Date(cooldownMs).toISOString()
          : null,
    },
    probe: {
      configured: isProxyConfigured(settings) || isEgressConfigured(settings),
      // 从未扫描过就没有「上次探测结果」，null 与 false 在页面上语义不同。
      lastOk: health.lastScanAt ? health.lastScanOk : null,
    },
  };
}

function incidentOrThrow(id: number): WatchdogIncident {
  const incident = getIncident(id);
  if (!incident) throw errors.notFound('值守异常不存在');
  return incident;
}

export function register(app: FastifyInstance): void {
  app.get('/api/watchdog/summary', async () => buildSummary());

  app.get('/api/watchdog/incidents', async (request) => {
    const query = queryRecord(request.query);
    const rawStatus = optionalString(query, 'status', { max: 32, label: 'status' });
    let status: WatchdogIncidentStatus | undefined;
    if (rawStatus !== undefined && rawStatus !== null) {
      if (!isWatchdogIncidentStatus(rawStatus)) {
        throw errors.badRequest(`status 必须是 ${WATCHDOG_INCIDENT_STATUSES.join(' / ')} 之一`);
      }
      status = rawStatus;
    }
    const kind = optionalString(query, 'kind', { max: KIND_MAX_LENGTH, label: 'kind' });
    const limit =
      optionalInt(query, 'limit', { min: 1, max: MAX_PAGE_SIZE, label: 'limit' }) ??
      DEFAULT_PAGE_SIZE;
    const offset = optionalInt(query, 'offset', { min: 0, max: MAX_OFFSET, label: 'offset' }) ?? 0;

    const page = listIncidents({
      ...(status ? { status } : {}),
      ...(kind ? { kind } : {}),
      limit,
      offset,
    });
    return { items: page.items.map(wireIncident), total: page.total };
  });

  app.get('/api/watchdog/incidents/:id', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const incident = incidentOrThrow(id);
    return {
      incident: wireIncident(incident),
      events: listIncidentEvents(id, INCIDENT_EVENT_LIMIT).map(wireEvent),
    };
  });

  app.post('/api/watchdog/scan', async () => {
    const result = await runWatchdogScan();
    return { result, summary: buildSummary() };
  });

  app.post('/api/watchdog/incidents/:id/mute', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const body = bodyObject(request.body ?? {});
    const minutes =
      optionalInt(body, 'minutes', { min: 1, max: MAX_MUTE_MINUTES, label: '静音分钟数' }) ??
      DEFAULT_MUTE_MINUTES;
    // 静音只写 `muted_until`：状态机保持原状，扫描侧自行抑制自动修复与告警。
    const until = new Date(Date.now() + minutes * 60_000).toISOString();
    const incident = setIncidentMutedUntil(id, until);
    return { incident: wireIncident(incident) };
  });

  app.post('/api/watchdog/incidents/:id/retry-fix', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const incident = incidentOrThrow(id);
    if (incident.status !== 'open' && incident.status !== 'escalated') {
      throw errors.conflict('异常已结束或正在处理', { status: incident.status });
    }
    // 值守任务复用了 dev worker 的单任务闸门：有活跃或未收尾任务时排队只会互相阻塞。
    if (findAnyActiveJob() || findBlockingDevJob()) {
      throw errors.conflict('当前有活跃/未收尾的开发任务');
    }
    // `queueFixJob` 在事务内重读状态；并发点击/扫描抢先时会自行抛 409，原样透传。
    const job = queueFixJob(incident, new Date());
    const latest = incidentOrThrow(id);
    return { jobId: job.id, incident: wireIncident(latest) };
  });
}

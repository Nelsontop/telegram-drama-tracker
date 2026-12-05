/**
 * Daily proxy traffic alert (P0).
 *
 * Once per local day, if the airport quota consumed so far exceeds
 * `TRAFFIC_ALERT_GB` (default 50GB), push one QQ group alert through the
 * existing P0 channel (`enqueueAlert` → most recent QQ group active message).
 *
 * Data comes from the v2guard probe log (`traffic-usage.ts`); this worker only
 * decides *whether* today crossed the line. `alert_messages.dedupe_key =
 * 'traffic.daily.<dateKey>'` is the durable "already alerted today" ledger, so a
 * restart (or a second worker tick an hour later) cannot push the same page
 * twice. An unreadable log, a below-threshold day, an already-alerted day and a
 * delivery failure all stay silent — alerting must never throw.
 *
 * Registered at import time so `workers/registry.ts` autoloads it; no `index.ts`
 * change is needed. In-process throttle: at most one check every five minutes.
 */

import { get, isDbInitialized } from '../db/index.ts';
import { enqueueAlert, type AlertEnqueueResult, type AlertInput } from '../services/alerts.ts';
import {
  readDailyProxyUsage,
  type DailyProxyUsage,
} from '../services/traffic-usage.ts';
import { registerTickHandler } from './registry.ts';

/** One check per five minutes is plenty for an hourly-updated log. */
export const TRAFFIC_ALERT_THROTTLE_MS = 5 * 60 * 1000;
export const TRAFFIC_ALERT_DEFAULT_GB = 50;
export const TRAFFIC_ALERT_EVENT_TYPE = 'traffic.daily';

export type TrafficAlertReason =
  | 'throttled'
  | 'no_data'
  | 'below_threshold'
  | 'already_alerted'
  | 'alerted'
  | 'failed';

export interface TrafficAlertTickResult {
  /** False when the five-minute throttle skipped this tick. */
  checked: boolean;
  usedGb: number;
  alerted: boolean;
  available: boolean;
  dateKey: string | null;
  thresholdGb: number;
  reason: TrafficAlertReason;
}

export interface TrafficAlertDeps {
  now?: Date;
  logPath?: string;
  thresholdGb?: number;
  enqueueAlert?: (input: AlertInput) => Promise<AlertEnqueueResult | void>;
  hasAlertToday?: (dateKey: string) => boolean | Promise<boolean>;
  readUsage?: (options: { path?: string; now: Date }) => Promise<DailyProxyUsage>;
}

/** Threshold knob: `TRAFFIC_ALERT_GB`, invalid values fall back to 50. */
export function trafficAlertThresholdGb(): number {
  const raw = Number(process.env.TRAFFIC_ALERT_GB ?? TRAFFIC_ALERT_DEFAULT_GB);
  return Number.isFinite(raw) && raw > 0 ? raw : TRAFFIC_ALERT_DEFAULT_GB;
}

export function trafficAlertDedupeKey(dateKey: string): string {
  return `${TRAFFIC_ALERT_EVENT_TYPE}.${dateKey}`;
}

/** 50 → `50`, 52.5 → `52.5` (thresholds are human-round numbers). */
function formatThresholdGb(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

function formatAmountGb(value: number): string {
  return value.toFixed(2);
}

export function buildTrafficAlertTitle(thresholdGb: number): string {
  return `今日代理流量超过 ${formatThresholdGb(thresholdGb)}GB`;
}

/** Numbers only: no log path, no token, no source IP. */
export function buildTrafficAlertContent(
  usage: Pick<DailyProxyUsage, 'usedGb' | 'remainingGb'>,
  thresholdGb: number,
): string {
  const head = `今日代理流量已用 ${formatAmountGb(usage.usedGb)}GB（阈值 ${formatThresholdGb(thresholdGb)}GB）`;
  return usage.remainingGb === null
    ? `${head}。`
    : `${head}，机场剩余 ${formatAmountGb(usage.remainingGb)}GB。`;
}

/**
 * Any state counts as "already alerted today": a pending row will be retried by
 * the alert maintenance loop, a skipped one (no reachable group) has already
 * spent its one shot for the day.
 */
async function hasAlertRowForDay(dateKey: string): Promise<boolean> {
  if (!isDbInitialized()) return false;
  const row = get<{ id: number }>(
    'SELECT id FROM alert_messages WHERE dedupe_key = ? LIMIT 1',
    trafficAlertDedupeKey(dateKey),
  );
  return row !== undefined;
}

let lastCheckMs: number | null = null;

/** Test hook: forget the in-process throttle. */
export function resetTrafficAlertThrottleForTests(): void {
  lastCheckMs = null;
}

/**
 * One worker tick. Returns a structured result so tests can assert on the
 * decision without looking at the database.
 */
export async function runTrafficAlertTick(
  deps: TrafficAlertDeps = {},
): Promise<TrafficAlertTickResult> {
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const thresholdGb = deps.thresholdGb ?? trafficAlertThresholdGb();
  const base = {
    usedGb: 0,
    alerted: false,
    available: false,
    dateKey: null,
    thresholdGb,
  };

  if (lastCheckMs !== null && nowMs - lastCheckMs < TRAFFIC_ALERT_THROTTLE_MS) {
    return { ...base, checked: false, reason: 'throttled' };
  }
  // Arm the throttle before any IO: a broken log must not be re-read every tick.
  lastCheckMs = nowMs;

  const readUsage = deps.readUsage ?? readDailyProxyUsage;
  let usage: DailyProxyUsage;
  try {
    usage = await readUsage({ ...(deps.logPath === undefined ? {} : { path: deps.logPath }), now });
  } catch {
    return { ...base, checked: true, reason: 'no_data' };
  }

  const result = {
    checked: true,
    usedGb: usage.usedGb,
    alerted: false,
    available: usage.available,
    dateKey: usage.dateKey,
    thresholdGb,
  };
  if (!usage.available) return { ...result, reason: 'no_data' };
  if (usage.usedGb < thresholdGb) return { ...result, reason: 'below_threshold' };

  const hasAlertToday = deps.hasAlertToday ?? hasAlertRowForDay;
  let alertedToday = false;
  try {
    alertedToday = await hasAlertToday(usage.dateKey);
  } catch {
    alertedToday = false;
  }
  if (alertedToday) return { ...result, reason: 'already_alerted' };

  const enqueue = deps.enqueueAlert ?? enqueueAlert;
  try {
    const queued = await enqueue({
      level: 'P0',
      eventType: TRAFFIC_ALERT_EVENT_TYPE,
      title: buildTrafficAlertTitle(thresholdGb),
      content: buildTrafficAlertContent(usage, thresholdGb),
      dedupeKey: trafficAlertDedupeKey(usage.dateKey),
    });
    // Another process may have queued the same day's page first.
    if (queued !== undefined && queued !== null && queued.deduped === true) {
      return { ...result, reason: 'already_alerted' };
    }
    return { ...result, alerted: true, reason: 'alerted' };
  } catch {
    return { ...result, reason: 'failed' };
  }
}

registerTickHandler('traffic-alert', async () => {
  await runTrafficAlertTick();
});

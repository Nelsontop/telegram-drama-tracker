/**
 * Daily proxy (airport) traffic usage, parsed from an external quota log.
 *
 * The probe appends one line per hour:
 *
 *   2026-12-05T15:04:53+08:00  remain=486.71GB  delta_remain=-3.16GB  reset=27d  source=203.0.113.10  nas_rx=11067.7MiB  nas_tx=660.6MiB
 *
 * `delta_remain` is the change of the remaining quota since the previous probe:
 *  - negative → that much quota was consumed;
 *  - positive → top-up / monthly reset (not usage, ignored);
 *  - `n/a`    → the probe could not compute it (ignored).
 *
 * Today's usage is the sum of the absolute negative deltas of the current
 * calendar day. The day boundary is the probe's own local day, `+08:00` (this
 * host's timezone; China has no DST, so a fixed offset is exact). Pinning the
 * zone — instead of the process-local one — keeps the "day" identical whatever
 * `TZ` the service happens to run with.
 *
 * Pure parsing plus one optional `readFile`; nothing here touches the DB, alerts
 * or network. A missing/corrupt log must stay a silent "no data" case.
 */

import { readFile } from 'node:fs/promises';

export interface QuotaLogOptions {
  /** Reference instant; its local calendar day is the day being measured. */
  now: Date;
  /** Explicit `YYYY-MM-DD` day, so tests never depend on the host timezone. */
  dateKey?: string;
}

export interface DailyTrafficUsage {
  /** Local calendar day the numbers belong to (`YYYY-MM-DD`). */
  dateKey: string;
  /** Sum of |negative delta_remain| for the day, two decimals. */
  usedGb: number;
  /** `remain` of the day's last usable line, or null when never reported. */
  remainingGb: number | null;
  /** `source` of the day's last line that carried one. */
  source: string | null;
  /** How many log lines fell on this day (fields may still be partial). */
  samples: number;
}

export interface DailyProxyUsage extends DailyTrafficUsage {
  /** False when the log could not be read at all (missing file, IO error). */
  available: boolean;
}

export interface ReadTrafficOptions {
  path?: string;
  now?: Date;
  dateKey?: string;
  /** Test seam: replace the filesystem read (may throw to simulate IO errors). */
  readFile?: (filePath: string) => string | Promise<string>;
}

/** GB per unit, as the quota log spells units. Unknown units are skipped. */
const GIGABYTE_UNITS: Record<string, number> = {
  '': 1,
  G: 1,
  GB: 1,
  GIB: 1,
  T: 1000,
  TB: 1000,
  TIB: 1024,
  M: 0.001,
  MB: 0.001,
  MIB: 1 / 1024,
};

/** `48.71GB` / `-6.90GB` / `1.2 GiB` → gigabytes; null when unparsable. */
function parseGigabytes(raw: string | undefined): number | null {
  const value = (raw ?? '').trim();
  if (value === '') return null;
  const match = /^(-?\d+(?:\.\d+)?)\s*([A-Za-z]*)$/.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toUpperCase();
  const factor = GIGABYTE_UNITS[unit];
  if (!Number.isFinite(amount) || factor === undefined) return null;
  return amount * factor;
}

/** The probe's own day (`+08:00`, no DST); `TZ` of the process must not matter. */
const QUOTA_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Calendar day (`YYYY-MM-DD`) of an instant in the probe's zone. */
function quotaDateKeyOf(date: Date): string {
  const shifted = new Date(date.getTime() + QUOTA_TZ_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

interface QuotaLine {
  at: Date;
  remainGb: number | null;
  deltaGb: number | null;
  source: string | null;
}

/**
 * One data line → its fields. The timestamp must be the first whitespace-
 * separated token; every other `key=value` token is looked up by name, so extra
 * spaces, missing fields, reordering or unknown keys never throw.
 */
function parseQuotaLine(line: string): QuotaLine | null {
  const tokens = line.trim().split(/\s+/).filter((token) => token !== '');
  if (tokens.length === 0) return null;
  const at = new Date(tokens[0] ?? '');
  if (Number.isNaN(at.getTime())) return null;

  const fields = new Map<string, string>();
  for (const token of tokens.slice(1)) {
    const separator = token.indexOf('=');
    if (separator <= 0) continue;
    const key = token.slice(0, separator).toLowerCase();
    const value = token.slice(separator + 1).trim();
    if (value === '' || fields.has(key)) continue;
    fields.set(key, value);
  }

  const deltaRaw = fields.get('delta_remain');
  const delta =
    deltaRaw === undefined || deltaRaw.toLowerCase() === 'n/a'
      ? null
      : parseGigabytes(deltaRaw);
  const source = fields.get('source')?.trim();
  return {
    at,
    remainGb: parseGigabytes(fields.get('remain')),
    deltaGb: delta,
    source: source === undefined || source === '' ? null : source,
  };
}

function roundGb(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Today's usage from the raw log text. Lines outside the target day are
 * ignored, positive deltas (top-ups) and `n/a` deltas contribute nothing.
 */
export function parseQuotaLog(text: string, options: QuotaLogOptions): DailyTrafficUsage {
  const dateKey = options.dateKey ?? quotaDateKeyOf(options.now);
  let usedGb = 0;
  let remainingGb: number | null = null;
  let source: string | null = null;
  let samples = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = parseQuotaLine(rawLine);
    if (line === null) continue;
    if (quotaDateKeyOf(line.at) !== dateKey) continue;
    samples += 1;
    if (line.deltaGb !== null && line.deltaGb < 0) usedGb += Math.abs(line.deltaGb);
    if (line.remainGb !== null) remainingGb = line.remainGb;
    if (line.source !== null) source = line.source;
  }

  return { dateKey, usedGb: roundGb(usedGb), remainingGb, source, samples };
}

/** Configured quota log path (`TRAFFIC_QUOTA_LOG`); empty string means alerts stay silent. */
export function trafficQuotaLogPath(): string {
  return process.env.TRAFFIC_QUOTA_LOG?.trim() ?? '';
}

function unavailableUsage(dateKey: string): DailyProxyUsage {
  return { available: false, dateKey, usedGb: 0, remainingGb: null, source: null, samples: 0 };
}

/**
 * Read the quota log and parse today's usage. An unconfigured path or a
 * missing/unreadable file is a normal state (`available: false`), never an
 * exception: the alert worker must stay silent instead of pushing a page.
 */
export async function readDailyProxyUsage(
  options: ReadTrafficOptions = {},
): Promise<DailyProxyUsage> {
  const now = options.now ?? new Date();
  const dateKey = options.dateKey ?? quotaDateKeyOf(now);
  const logPath = options.path?.trim() || trafficQuotaLogPath();
  if (logPath === '') return unavailableUsage(dateKey);
  const reader = options.readFile ?? ((filePath: string) => readFile(filePath, 'utf8'));
  try {
    const text = await reader(logPath);
    return { available: true, ...parseQuotaLog(text, { now, dateKey }) };
  } catch {
    return unavailableUsage(dateKey);
  }
}

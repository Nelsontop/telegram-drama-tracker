import type { DevJobDTO, DevJobEventDTO, DevJobStatus } from './types.ts';

/** Mirrors server `DEV_TERMINAL_STATUSES`; live durations stop advancing here. */
export const DEV_TERMINAL_STATUSES: ReadonlySet<DevJobStatus> = new Set<DevJobStatus>([
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolled_back',
  'rollback_failed',
]);

export function isDevJobTerminal(status: DevJobStatus): boolean {
  return DEV_TERMINAL_STATUSES.has(status);
}

export type DevStageKey = 'analysis' | 'execution' | 'verification' | 'merge';

export interface DevStageTiming {
  key: DevStageKey;
  label: string;
  /** null means a boundary is missing, not zero elapsed time. */
  durationMs: number | null;
}

export interface DevJobTiming {
  totalMs: number | null;
  stages: DevStageTiming[];
}

const STAGE_LABELS: Record<DevStageKey, string> = {
  analysis: '分析',
  execution: '执行',
  verification: '验收',
  merge: '合并上线',
};

const STAGE_ORDER: readonly DevStageKey[] = ['analysis', 'execution', 'verification', 'merge'];

function parseTime(value?: string | null): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** Earliest timestamp among events of the given kinds. */
function firstEventAt(events: readonly DevJobEventDTO[], kinds: readonly string[]): number | null {
  let earliest: number | null = null;
  for (const event of events) {
    if (!kinds.includes(event.kind)) continue;
    const time = parseTime(event.createdAt);
    if (time === null) continue;
    if (earliest === null || time < earliest) earliest = time;
  }
  return earliest;
}

function lastEventAt(events: readonly DevJobEventDTO[]): number | null {
  let latest: number | null = null;
  for (const event of events) {
    const time = parseTime(event.createdAt);
    if (time === null) continue;
    if (latest === null || time > latest) latest = time;
  }
  return latest;
}

function jobStart(job: DevJobDTO, events: readonly DevJobEventDTO[]): number | null {
  return parseTime(job.createdAt) ?? firstEventAt(events, ['created', 'web_created']);
}

function jobEnd(job: DevJobDTO, events: readonly DevJobEventDTO[], now: number): number {
  const finished = parseTime(job.finishedAt);
  if (finished !== null) return finished;
  if (isDevJobTerminal(job.status)) {
    return parseTime(job.updatedAt) ?? lastEventAt(events) ?? now;
  }
  return now;
}

function emptyStages(): Record<DevStageKey, DevStageTiming> {
  return {
    analysis: { key: 'analysis', label: STAGE_LABELS.analysis, durationMs: null },
    execution: { key: 'execution', label: STAGE_LABELS.execution, durationMs: null },
    verification: { key: 'verification', label: STAGE_LABELS.verification, durationMs: null },
    merge: { key: 'merge', label: STAGE_LABELS.merge, durationMs: null },
  };
}

/**
 * Splits a job into analysis → execution → verification → merge using event
 * timestamps. Only segments with both boundaries are reported; a missing
 * boundary yields `null` (rendered as unknown), never a fabricated `0`.
 */
export function devJobTiming(
  job: DevJobDTO,
  events: readonly DevJobEventDTO[],
  now: number,
): DevJobTiming {
  const stages = emptyStages();
  const list = (): DevStageTiming[] => STAGE_ORDER.map((key) => stages[key]);

  const start = jobStart(job, events);
  if (start === null) return { totalMs: null, stages: list() };

  const end = Math.max(start, jobEnd(job, events, now));
  const totalMs = end - start;
  const clamp = (value: number): number => Math.min(end, Math.max(start, value));

  const runningAt = firstEventAt(events, ['running']);
  const testingAt = firstEventAt(events, ['testing']);
  const mergeAt = firstEventAt(events, ['merging', 'push', 'restarting']);

  // Without a running event the job never left pre-execution: the whole span is
  // analysis/queue time, and later stages stay unknown.
  if (runningAt === null) {
    stages.analysis.durationMs = totalMs;
    return { totalMs, stages: list() };
  }

  let cursor = clamp(runningAt);
  stages.analysis.durationMs = cursor - start;

  const executionEnd = clamp(testingAt ?? mergeAt ?? end);
  stages.execution.durationMs = executionEnd - cursor;
  cursor = executionEnd;

  if (testingAt !== null) {
    const verificationEnd = clamp(mergeAt ?? end);
    stages.verification.durationMs = Math.max(0, verificationEnd - cursor);
    cursor = Math.max(cursor, verificationEnd);
  }

  if (mergeAt !== null) {
    const mergeStart = Math.max(cursor, clamp(mergeAt));
    stages.merge.durationMs = Math.max(0, end - mergeStart);
  }

  return { totalMs, stages: list() };
}

/** Total wall-clock time from creation to finish (or now while running). */
export function devJobTotalMs(
  job: DevJobDTO,
  events: readonly DevJobEventDTO[],
  now: number,
): number | null {
  const start = jobStart(job, events);
  if (start === null) return null;
  return Math.max(0, jobEnd(job, events, now) - start);
}

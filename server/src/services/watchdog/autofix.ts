/**
 * 常驻值守（ops watchdog）自动修复闸门与建单（Slice 3）。
 *
 * 职责边界：
 *  - `evaluateFixGate` 是纯函数：把「异常单 + 设置 + 现状」压成一个允许/拒绝
 *    结论，拒绝原因固定且有序，测试可以逐条断言，tick 只负责按结论执行；
 *  - `buildFixBrief` 只做拼装与脱敏，不读库；brief 里绝不出现绝对路径、凭据或
 *    消息正文，证据摘要统一过 `sanitizeWatchdogText`；
 *  - `queueFixJob` 是唯一副作用入口：建 `dev_jobs`（`group_openid='watchdog'`）、
 *    迁移异常单到 `fix_queued`、写异常事件与审计事件。它不启动执行器——复用现有
 *    dev worker 的 `queued` 认领路径。
 *
 * 自动修复是**第二道**开关：`opsWatchdogAutoFixEnabled` 之外还要求
 * `qqDevEnabled`（dev worker 的真实执行闸门），否则只检测、只告警。
 */

import { get, transaction } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { errors } from '../../lib/errors.ts';
import { createJob } from '../dev/jobs.ts';
import type { DevBrief, DevJob } from '../dev/types.ts';
import type { AppSettings } from '../settings.ts';
import { EXPECTED_BY_KIND, FALLBACK_EXPECTED, sanitizeWatchdogText } from './rules.ts';
import { appendIncidentEvent, getIncident, updateIncident } from './store.ts';
import type { WatchdogIncident } from './types.ts';

/** 每个异常单只自动尝试一次；失败/半成品一律交人工（计划 §5.4）。 */
export const WATCHDOG_FIX_MAX_ATTEMPTS = 1;
/** 两条值守修复任务之间的最小间隔（计划 §5.5）。 */
export const WATCHDOG_FIX_COOLDOWN_MS = 180 * 60_000;

/** 拒绝原因；顺序即闸门顺序。 */
export type FixGateReason =
  | 'auto_fix_disabled'
  | 'dev_disabled'
  | 'not_auto_fixable'
  | 'persistence'
  | 'muted'
  | 'attempts'
  | 'busy'
  | 'blocking_job'
  | 'cooldown'
  | 'daily_limit';

export type FixGate = { ok: true } | { ok: false; reason: FixGateReason };

export interface FixGateInput {
  incident: WatchdogIncident;
  settings: AppSettings;
  now: Date;
  /** 全局已有活跃 dev 任务（`findAnyActiveJob()`）。 */
  activeJob: boolean;
  /** 存在未收尾的自动上线（`findBlockingDevJob()`），不能再叠一条。 */
  blockingJob: boolean;
  /** 本地日界内已创建的值守任务数。 */
  jobsToday: number;
  /** 最近一条值守任务创建时间（ISO），用于冷却判定。 */
  lastJobAt: string | null;
}

const TITLE_PREFIX = '[值守] ';
const TITLE_MAX_LENGTH = 120;
const CURRENT_MAX_LENGTH = 2000;
const EVIDENCE_MAX_LENGTH = 400;

/** 值守任务的归属标记（`dev_jobs.group_openid`）。 */
export const WATCHDOG_JOB_GROUP = 'watchdog';

const GATE_OK: FixGate = { ok: true };

function denied(reason: FixGateReason): FixGate {
  return { ok: false, reason };
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 静音判定：`muted_until` 未到即抑制自动修复（状态保持不变）。 */
function isMuted(incident: WatchdogIncident, now: Date): boolean {
  if (!incident.mutedUntil) return false;
  const untilMs = Date.parse(incident.mutedUntil);
  if (!Number.isFinite(untilMs)) return false;
  return untilMs > now.getTime();
}

function isCoolingDown(lastJobAt: string | null, now: Date): boolean {
  if (!lastJobAt) return false;
  const lastMs = Date.parse(lastJobAt);
  if (!Number.isFinite(lastMs)) return false;
  return now.getTime() - lastMs < WATCHDOG_FIX_COOLDOWN_MS;
}

/**
 * 固定顺序的闸门：先看开关，再看这条异常够不够格，最后看系统现在忙不忙。
 * 顺序不能调换——否则「开关关着」的拒绝原因会被「今天没额度」盖住，日志会撒谎。
 */
export function evaluateFixGate(input: FixGateInput): FixGate {
  const { incident, settings, now } = input;

  if (settings.opsWatchdogAutoFixEnabled !== true) return denied('auto_fix_disabled');
  if (settings.qqDevEnabled !== true) return denied('dev_disabled');
  if (!incident.autoFixable) return denied('not_auto_fixable');
  if (incident.consecutiveSeen < 2) return denied('persistence');
  if (isMuted(incident, now)) return denied('muted');
  if (incident.fixAttempts >= WATCHDOG_FIX_MAX_ATTEMPTS) return denied('attempts');
  if (input.activeJob) return denied('busy');
  if (input.blockingJob) return denied('blocking_job');
  if (isCoolingDown(input.lastJobAt, now)) return denied('cooldown');
  if (input.jobsToday >= settings.opsWatchdogDailyJobLimit) return denied('daily_limit');
  return GATE_OK;
}

/** 本地日界（含）之后创建的值守任务数。 */
export function countWatchdogJobsSince(sinceIso: string): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM dev_jobs WHERE group_openid = 'watchdog' AND created_at >= ?",
    sinceIso,
  );
  return Number(row?.n ?? 0);
}

/** 最近一条值守任务的创建时间；没有则为 null。 */
export function lastWatchdogJobAt(): string | null {
  const row = get<{ at: string | null }>(
    "SELECT MAX(created_at) AS at FROM dev_jobs WHERE group_openid = 'watchdog'",
  );
  const value = row?.at;
  return typeof value === 'string' && value !== '' ? value : null;
}

/** evidence 只做展示用摘要：序列化失败回落空对象，再统一脱敏。 */
function evidenceSummary(evidence: Record<string, unknown>): string {
  let raw: string;
  try {
    raw = JSON.stringify(evidence ?? {});
  } catch {
    raw = '{}';
  }
  if (typeof raw !== 'string') raw = '{}';
  return sanitizeWatchdogText(raw, EVIDENCE_MAX_LENGTH);
}

/**
 * 异常单 → dev brief（固定六字段，中文）。`current` 只写可核对的事实：
 * kind/级别/次数/最近一次/脱敏证据；不写规则没给过的推测。
 */
export function buildFixBrief(incident: WatchdogIncident): DevBrief {
  const expected = EXPECTED_BY_KIND[incident.kind] ?? FALLBACK_EXPECTED;
  const evidence = evidenceSummary(incident.evidence);
  const current = truncate(
    [
      `类型 ${incident.kind}`,
      `级别 ${incident.severity}`,
      `累计出现 ${incident.occurrences} 次`,
      `最近一次 ${incident.lastSeenAt}`,
      `证据 ${evidence}`,
    ].join('；'),
    CURRENT_MAX_LENGTH,
  );
  return {
    goal: `修复值守异常「${incident.title}」（${incident.kind}），让系统回到规则期望的状态`,
    current,
    expected,
    acceptance:
      '回归测试（受影响模块定向用例）通过；tsc --noEmit 无错误；不修改值守阈值/开关；观察窗口内不再出现该异常',
    outOfScope: '不关闭/放宽检测、不删除告警/任务/数据、不改依赖、不 force push',
    risk: 'watchdog 自身路径受保护；值守修复任务验收通过且开启自动上线时可自动合并；不得为了让任务通过而放宽检测',
  };
}

/** brief → 纯文本（作为 `dev_jobs.request_text`，与 brief_json 内容一致）。 */
function briefText(brief: DevBrief): string {
  return [
    `目标：${brief.goal}`,
    `现状：${brief.current}`,
    `期望：${brief.expected}`,
    `验收：${brief.acceptance}`,
    `不做：${brief.outOfScope}`,
    `风险：${brief.risk}`,
  ].join('\n');
}

/**
 * 建一条值守修复任务并推进异常单。
 *
 * `source_message_id = watchdog:<incidentId>:<attempt>` 是幂等键，`createJob`
 * 的 `created=false` 同样使用其 id。
 *
 * 幂等与并发：函数在**同一个事务**里先重读异常单，只有 `open` / `escalated`
 * 才建任务。第二次点击（或并发的两个 tick）会因为状态已是 `fix_queued` 直接
 * 409 并回滚，不会先插一行 `dev_jobs` 再抛错留下孤儿排队任务。
 */
export function queueFixJob(incident: WatchdogIncident, now: Date): DevJob {
  return transaction(() => {
    const current = getIncident(incident.id);
    if (!current || (current.status !== 'open' && current.status !== 'escalated')) {
      throw errors.conflict('值守异常当前不可创建修复任务', {
        status: current?.status ?? null,
      });
    }
    const brief = buildFixBrief(current);
    const attempt = current.fixAttempts + 1;
    const created = createJob({
      groupOpenId: WATCHDOG_JOB_GROUP,
      requesterOpenid: WATCHDOG_JOB_GROUP,
      requesterRole: 'system',
      sourceMessageId: `watchdog:${current.id}:${attempt}`,
      title: truncate(`${TITLE_PREFIX}${current.title}`, TITLE_MAX_LENGTH),
      requestText: briefText(brief),
      brief,
      status: 'queued',
    });
    const job = created.job;

    updateIncident(
      current.id,
      'fix_queued',
      {
        devJobId: job.id,
        fixAttempts: attempt,
        lastFixAt: now.toISOString(),
      },
      now,
    );

    appendIncidentEvent(
      current.id,
      'auto_fix_queued',
      `已创建值守修复任务 #${job.id}`,
      { devJobId: job.id, attempt },
      now,
    );

    recordEvent({
      category: 'watchdog',
      refType: 'dev_job',
      refId: job.id,
      message: `值守已自动创建修复任务 #${job.id}`,
      data: { incidentId: current.id, fingerprint: current.fingerprint },
    });

    return job;
  });
}

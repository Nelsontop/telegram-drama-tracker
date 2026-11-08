/**
 * Dev-agent trigger parser (plan §1/§3). Pure functions: no DB, no network.
 *
 * Only explicit prefixes opt into the dev surface:
 *   `/dev …`, `开发 …`, `修复 …`, `取消开发`
 *
 * Everyday drama commands (`想看 …` / `状态` / `选 N` / `帮助`) must keep going
 * through the normal QQ workflow: they never match here.
 */

import { normalizeCommandText, stripMentions } from './commands.ts';

export type DevCommandAction = 'brief' | 'answer' | 'status' | 'cancel' | 'help' | 'retry';

export interface ParsedDevCommand {
  action: DevCommandAction;
  /** Requirement (brief) or owner answer (answer); empty for the other actions. */
  text: string;
  normalizedText: string;
}

export interface ParseDevCommandOptions {
  /**
   * True when the group has an open clarification question. Only then does
   * `/dev <任意文字>` mean "answer"; otherwise it is a new brief.
   */
  hasPendingClarification?: boolean;
}

export const DEV_HELP_TEXT = [
  '开发助手',
  '· /dev <需求>：提交功能或修复需求（助手会按推荐默认直接开工，无需回答问卷）',
  '· /dev 状态：查看当前任务',
  '· /dev 重试：暂停或历史澄清任务按推荐默认重新入队',
  '· /dev 停止：取消当前任务',
  '· /dev 帮助：显示本说明',
].join('\n');

const DEV_SLASH = /^\/dev(?:\s+(.*))?$/iu;
/** Tolerate `/dev状态`, `/dev帮助` without a space (but never `/devops`). */
const DEV_SLASH_TIGHT =
  /^\/dev(状态|进度|帮助|说明|停止|取消|重试|继续|retry|resume|status|help|cancel|stop)$/iu;
const DEV_WORD = /^(开发|修复)\s*(.*)$/u;
const DEV_CANCEL_WORD = /^取消\s*开发$/u;

function isStatusToken(value: string): boolean {
  return /^(?:状态|进度|status)$/iu.test(value);
}

function isCancelToken(value: string): boolean {
  return /^(?:停止|取消|cancel|stop)$/iu.test(value);
}

function isHelpToken(value: string): boolean {
  return /^(?:帮助|说明|help)$/iu.test(value);
}

function isRetryToken(value: string): boolean {
  return /^(?:重试|继续|retry|resume)$/iu.test(value);
}

function base(action: DevCommandAction, text: string, normalizedText: string): ParsedDevCommand {
  return { action, text: text.trim(), normalizedText };
}

/** Cheap pre-check so callers only hit the DB when the message might be dev. */
export function looksLikeDevCommand(text: string): boolean {
  const normalized = stripMentions(normalizeCommandText(String(text ?? '')));
  if (normalized === '') return false;
  if (DEV_CANCEL_WORD.test(normalized)) return true;
  return DEV_SLASH.test(normalized) || DEV_SLASH_TIGHT.test(normalized) || DEV_WORD.test(normalized);
}

export function parseDevCommand(
  text: string,
  options: ParseDevCommandOptions = {},
): ParsedDevCommand | null {
  const normalized = stripMentions(normalizeCommandText(String(text ?? '')));
  if (normalized === '') return null;
  if (DEV_CANCEL_WORD.test(normalized)) return base('cancel', '', normalized);

  const tight = DEV_SLASH_TIGHT.exec(normalized);
  if (tight) {
    const token = tight[1] ?? '';
    if (isStatusToken(token)) return base('status', '', normalized);
    if (isCancelToken(token)) return base('cancel', '', normalized);
    if (isRetryToken(token)) return base('retry', '', normalized);
    return base('help', '', normalized);
  }

  const slash = DEV_SLASH.exec(normalized);
  if (slash) {
    const rest = (slash[1] ?? '').trim();
    if (rest === '') return base('help', '', normalized);
    if (isStatusToken(rest)) return base('status', '', normalized);
    if (isCancelToken(rest)) return base('cancel', '', normalized);
    if (isHelpToken(rest)) return base('help', '', normalized);
    if (isRetryToken(rest)) return base('retry', '', normalized);
    if (options.hasPendingClarification === true) {
      return base('answer', rest, normalized);
    }
    return base('brief', rest, normalized);
  }

  const word = DEV_WORD.exec(normalized);
  if (word) {
    const rest = (word[2] ?? '').trim();
    if (rest === '') return base('help', '', normalized);
    if (isStatusToken(rest)) return base('status', '', normalized);
    if (isCancelToken(rest)) return base('cancel', '', normalized);
    if (isHelpToken(rest)) return base('help', '', normalized);
    // `开发 …` / `修复 …` are always new briefs; answers require `/dev`.
    return base('brief', rest, normalized);
  }

  return null;
}

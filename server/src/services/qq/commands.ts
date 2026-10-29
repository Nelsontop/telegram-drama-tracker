/**
 * QQ command parsing — pure functions, no database or network access (QQ02).
 *
 * Commands are plain text (official QQ bots deliver `content` with the @bot
 * prefix already stripped). Parsing is deliberately forgiving: full-width
 * characters, extra spaces and the various ways users quote a drama title all
 * normalize to the same command.
 */

/**
 * Parsed kinds cover both the deterministic rule parser and the LLM intent
 * layer. `parseQqCommand` only ever returns the first five; `unsupported` /
 * `reject` come from natural-language intent analysis
 * (docs/implementation/qq-llm-intent.md §5.2).
 */
export type QqCommandKind =
  | 'watch'
  | 'status'
  | 'help'
  | 'choose'
  | 'unknown'
  | 'unsupported'
  | 'reject';

export interface ParsedQqCommand {
  kind: QqCommandKind;
  /** Text after mention/CQ-code cleanup (for audit). */
  normalizedText: string;
  rawText: string;
  dramaTitle: string | null;
  /** 1-based choice index for `选 N`. */
  choiceIndex: number | null;
}

export const MAX_REPLY_LENGTH = 1000;
const SAFE_REPLY_LENGTH = 900;

const WATCH_PREFIX =
  /^(我要看|我想看|我想看下|我想追|我要追|帮我追一下|帮我追|帮忙追一下|帮忙追|帮我订阅|帮我看(?!看)|帮我找一下|帮我找|给我找一下|给我找|想看下|想看|想追|想订阅|追剧|追一下|追|订阅|求剧|求资源|能看|能追)\s*[:：,，、]?\s*(.*)$/;
const STATUS_PREFIX =
  /^(状态|进度|更新到哪|更新到哪了|更到哪|播到哪|追到哪|下载到哪|查到哪|什么进度|查询|status)\s*(?:了|呢)?\s*[:：,，、]?\s*(.*)$/i;
const CHOOSE_PREFIX = /^(?:选|选择|选第)\s*(?:第)?\s*(\d{1,2})\s*[号]?$/;
const HELP_PATTERN = /^(?:帮助|help|指令|菜单|说明|\/help|？|\?)$/i;

const QUOTE_CHARS = /[《》「」『』“”"'‘’【】\[\]()（）<>]/g;
const EDGE_PUNCT = /^[\s，,。.！!？?、:：;；\-—_~·…]+|[\s，,。.！!？?、:：;；\-—_~·…]+$/g;

export const QQ_HELP_TEXT = [
  'Q 群追剧助手',
  '· 想看 <剧名>：帮你在已添加的频道里找这部剧并开始下载（也可以说「我想追 XX」）',
  '· 状态 [剧名]：看看追到哪了、还缺几集',
  '· 选 N：出现多个结果时，回数字选一个',
  '· 帮助：再看一遍这份说明',
  '只处理追剧相关的事，其他请求会拒绝。',
].join('\n');

/** Full-width → half-width and whitespace normalization used by every parser. */
export function normalizeCommandText(text: string): string {
  const halfWidth = text.replace(/[\uff01-\uff5e]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0),
  );
  return halfWidth.replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Remove OneBot CQ codes / at-markup / leading @mentions (defensive). */
export function stripMentions(text: string): string {
  return text
    .replace(/\[CQ:[^\]]*\]/g, ' ')
    .replace(/<at[^>]*>[^<]*<\/at>/gi, ' ')
    .replace(/<@[^>]*>/g, ' ')
    .replace(/^(?:\s*@\S+)+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanInlineTitle(value: string): string {
  let title = normalizeCommandText(value);
  title = title.replace(QUOTE_CHARS, ' ');
  // Users may type the hashtag form directly (`想看 #繁花`): the tag marker is
  // not part of the title.
  title = title.replace(/^[\s#]+/, '');
  title = title.replace(EDGE_PUNCT, ' ');
  return title.replace(/\s+/g, ' ').trim();
}

export function parseQqCommand(text: string): ParsedQqCommand {
  const rawText = text ?? '';
  const normalizedText = stripMentions(normalizeCommandText(rawText));
  const base: ParsedQqCommand = {
    kind: 'unknown',
    normalizedText,
    rawText,
    dramaTitle: null,
    choiceIndex: null,
  };
  if (normalizedText === '') return base;

  if (HELP_PATTERN.test(normalizedText)) return { ...base, kind: 'help' };

  const choose = CHOOSE_PREFIX.exec(normalizedText);
  if (choose) {
    const index = Number.parseInt(choose[1] ?? '', 10);
    if (Number.isInteger(index) && index >= 1 && index <= 20) {
      return { ...base, kind: 'choose', choiceIndex: index };
    }
  }

  const watch = WATCH_PREFIX.exec(normalizedText);
  if (watch) {
    const title = cleanInlineTitle(watch[2] ?? '');
    return { ...base, kind: 'watch', dramaTitle: title === '' ? null : title };
  }

  const status = STATUS_PREFIX.exec(normalizedText);
  if (status) {
    const title = cleanInlineTitle(status[2] ?? '');
    return { ...base, kind: 'status', dramaTitle: title === '' ? null : title };
  }

  return base;
}

/**
 * Reply sanitizer: QQ group messages must stay plain text, cannot contain URLs
 * (platform rejects them) and must never echo local paths or secrets.
 */
export function sanitizeReplyText(text: string, maxLength = SAFE_REPLY_LENGTH): string {
  let value = String(text ?? '');
  value = value.replace(/https?:\/\/\S+/gi, '');
  value = value.replace(/www\.\S+/gi, '');
  value = value.replace(/\bt\.me\/\S+/gi, '');
  value = value.replace(/[A-Za-z]:\\[^\s，。；、]+/g, '[路径已省略]');
  value = value.replace(/(?:\/[\w.\-]+){3,}/g, '[路径已省略]');
  value = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  value = value
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n');
  value = value.replace(/\n{3,}/g, '\n\n').trim();
  return truncateReplyText(value, maxLength);
}

export function truncateReplyText(text: string, maxLength = SAFE_REPLY_LENGTH): string {
  const limit = Math.min(Math.max(16, maxLength), MAX_REPLY_LENGTH);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

/** Turn a comma/space separated list into a stable unique list (for keywords). */
export function uniqueKeywords(values: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const keyword = (value ?? '').trim();
    const key = keyword.toLowerCase();
    if (keyword === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(keyword);
  }
  return result;
}

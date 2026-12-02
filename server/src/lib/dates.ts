/**
 * Outbound text helpers shared by the Telegram/QQ text layers.
 *
 * Lives in `lib/` because the QQ transport (`services/qq/official.ts`) needs it
 * without pulling any service dependency: every QQ outbound string (cards,
 * notices, daily report, LLM-rewritten text) passes through one choke point.
 */

/**
 * QQ 客户端会把 ISO 日期（`2026-11-26`、`2026-11-26 上`、`2026-12-03T02:01:05.123Z`）
 * 识别成可点击的日期/链接：出站文本统一改写成中文日期。只用于给人看的文本，
 * 不要用于文件名、wire DTO 或任何会被反解析的字段。
 *
 * `formatAirDateLabel`（coverage 的 wire 标签）必须保持 ISO 形态，前端
 * `splitDateCellLabel` 依赖它反解析；中文化只发生在出站文本这一层。
 */

/**
 * Branch order matters:
 *  1. URL — must win over everything, or a link's own path gets rewritten;
 *     the character class stops at CJK punctuation/quotes/angle brackets so
 *     `http://x/2026-11-26)。2026-11-27` does not swallow the trailing date.
 *  2. ISO date + optional clock (`2026-11-26T10:00:05.123Z`, `2026-11-26 10:00`)
 *     — the clock half must be consumed here, or the date branch below would
 *     leave a half-rewritten `2026年11月26日T10:00:05.123Z`.
 */
const URL_OR_DATE = new RegExp(
  [
    String.raw`https?:\/\/[^\s，。、；：！？（）【】「」《》"'<>]+`,
    String.raw`(?<!\d)\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?(?!\d)`,
  ].join('|'),
  'g',
);

/** Splits one already-matched date/datetime fragment; both halves are optional. */
const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

export function humanizeDatesForClient(text: string): string {
  // The overwhelming majority of outbound text carries no hyphen at all.
  if (!text || !text.includes('-')) return text;
  return text.replace(URL_OR_DATE, (match: string): string => {
    // A link is never rewritten, even when its path looks like a date.
    if (match.startsWith('http://') || match.startsWith('https://')) return match;
    const parsed = DATE_PARTS.exec(match);
    if (!parsed) return match;
    const year = parsed[1];
    const mm = Number(parsed[2]);
    const dd = Number(parsed[3]);
    // Impossible dates stay untouched instead of rendering 2026年13月40日.
    if (!(mm >= 1 && mm <= 12)) return match;
    if (!(dd >= 1 && dd <= 31)) return match;
    // Clock keeps hour:minute[:second]; `T`, milliseconds and the `Z` suffix go.
    const hours = parsed[4] as string | undefined;
    const minutes = parsed[5] as string | undefined;
    const seconds = parsed[6] as string | undefined;
    const clock =
      hours && minutes ? ` ${hours}:${minutes}${seconds ? `:${seconds}` : ''}` : '';
    return `${year}年${mm}月${dd}日${clock}`;
  });
}

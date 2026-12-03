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

/* ------------------------------------------------- date-unit (期) labels */

/** Strict `YYYY-MM-DD` splitter for the date-unit label below (nothing else). */
const AIR_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Real calendar day check: `2026-02-30` / `2026-13-01` are not air dates. */
function isValidAirDate(value: string): boolean {
  const match = AIR_DATE_ONLY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!(month >= 1 && month <= 12)) return false;
  if (!(day >= 1 && day <= 31)) return false;
  const stamp = new Date(Date.UTC(year, month - 1, day));
  // `Date.UTC` maps 0..99 to 19xx; setting the full year keeps the check exact.
  stamp.setUTCFullYear(year);
  return (
    stamp.getUTCFullYear() === year &&
    stamp.getUTCMonth() === month - 1 &&
    stamp.getUTCDate() === day
  );
}

/**
 * date 模式综艺的「期」标签：`2026年12月3日（下）`。
 * 合成集号（`202612032`）绝不能出现在用户可见文本里。
 */
export function formatAirDateUnitLabel(
  airDate: string | null | undefined,
  part: number | null | undefined,
): string | null {
  const base = (airDate ?? '').trim();
  if (!isValidAirDate(base)) return null;
  // Reuse the outbound humanizer so one implementation owns the date format.
  const date = humanizeDatesForClient(base);
  if (part === 1) return `${date}（上）`;
  if (part === 2) return `${date}（下）`;
  return date;
}

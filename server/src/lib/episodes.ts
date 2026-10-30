/**
 * Shared, pure episode-number formatting helpers.
 *
 * Lives in `lib/` so both the alert cards (`services/alerts.ts`) and the QQ
 * progress notifier (`services/qq/progress.ts`) can use one implementation
 * without importing each other (alerts pulls in the QQ transport; progress must
 * stay importable without the alert scheduler).
 */

/** `[1,3,4,5]` → `1、3-5`; consecutive runs compress to `a-b`. */
export function formatEpisodeRanges(episodes: readonly number[]): string {
  const sorted = [...new Set(episodes.filter((value) => Number.isFinite(value) && value > 0))].sort(
    (a, b) => a - b,
  );
  const parts: string[] = [];
  let index = 0;
  while (index < sorted.length) {
    const start = sorted[index]!;
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1;
      end = sorted[index]!;
    }
    parts.push(start === end ? String(start) : `${start}-${end}`);
    index += 1;
  }
  return parts.join('、');
}

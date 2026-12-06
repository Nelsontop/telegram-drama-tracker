/**
 * The one owner of "what is one 期 of a media-library season".
 *
 * `/api/library` lists one bucket per **episode row**, and a date-named variety
 * show stores a split 期 as two rows (`part` 1=上 / 2=下) sharing one `airDate`.
 * The media library groups those rows back into one period; numbered dramas get
 * one period per episode, so their behaviour is unchanged.
 *
 * DOM-free on purpose: `server/test/134-library-periods.test.ts` imports this
 * module directly, the same way `133-drama-grid.test.ts` imports `drama-grid`.
 *
 * Naming: the date branch reuses `dateCellDisplay()` (no second date-truncation
 * implementation); the numbered branch reuses `mediaEpisodeLabel()`, which keeps
 * a legacy synthetic key (`202610291` with no `airDate`) from ever reaching the
 * UI as a nine-digit machine number.
 */
import { dateCellDisplay, mediaEpisodeLabel } from './drama-grid.ts';
import type { LibraryEpisodeDTO } from './types.ts';

/** One 期 of a season: the row itself, or the 上/下 rows of one air date. */
export interface LibraryPeriod {
  /** Stable React key: `date:2026-10-29` for date mode, `ep:12` otherwise. */
  key: string;
  /** Chip text: `10-29` in date mode, the plain number otherwise. */
  display: string;
  /** Full label for `title` / `aria-label`: `2026-10-29` or `第 12 集`. */
  label: string;
  dateMode: boolean;
  /** Merged rows of this period, ascending by `episodeNumber`. */
  episodes: LibraryEpisodeDTO[];
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` that also exists on the calendar; anything else means "no date". */
function calendarDate(value?: string | null): string | null {
  const text = value?.trim();
  if (!text) return null;
  const match = ISO_DATE.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return text;
}

/** Groups one season's episode rows into periods (date mode merges 上/下). */
export function groupLibraryPeriods(episodes: LibraryEpisodeDTO[]): LibraryPeriod[] {
  const byDate = new Map<string, LibraryEpisodeDTO[]>();
  const singles: LibraryEpisodeDTO[] = [];
  for (const episode of episodes ?? []) {
    const airDate = calendarDate(episode?.airDate);
    if (!airDate) {
      singles.push(episode);
      continue;
    }
    const bucket = byDate.get(airDate);
    if (bucket) bucket.push(episode);
    else byDate.set(airDate, [episode]);
  }

  const byNumber = (a: LibraryEpisodeDTO, b: LibraryEpisodeDTO): number =>
    (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0);
  const periods: LibraryPeriod[] = [];
  // Date periods first, ascending by date.
  for (const airDate of [...byDate.keys()].sort((a, b) => a.localeCompare(b))) {
    periods.push({
      key: `date:${airDate}`,
      display: dateCellDisplay(airDate),
      label: airDate,
      dateMode: true,
      episodes: [...byDate.get(airDate)!].sort(byNumber),
    });
  }
  // Then numbered rows, ascending by episode number.
  for (const episode of [...singles].sort(byNumber)) {
    const label = mediaEpisodeLabel(episode.episodeNumber);
    periods.push({
      key: `ep:${episode.episodeNumber}`,
      display: label.display,
      label: label.label,
      dateMode: false,
      episodes: [episode],
    });
  }
  return periods;
}

/**
 * `web/src/library-periods.ts` — one 期 of a media-library season.
 *
 * The module is DOM-free on purpose: these tests import it straight from
 * `web/src/` (the way `133-drama-grid.test.ts` does), so the merge rule, the
 * naming and the ordering are asserted without React and without a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupLibraryPeriods } from '../../web/src/library-periods.ts';
import type { LibraryEpisodeDTO } from '../../web/src/types.ts';

/* ---------------------------------------------------------------- fixtures */

function row(
  episodeNumber: number,
  airDate: string | null = null,
  part: number | null = null,
): LibraryEpisodeDTO {
  return { episodeNumber, title: null, airDate, part, mediaFiles: [] };
}

/**
 * The 13 rows of 后会友期 (drama 11) as `/api/library` now sends them: a whole
 * 期 on 2026-10-22 plus six split 期, each stored as 上 + 下.
 */
const VARIETY_ROWS: LibraryEpisodeDTO[] = [
  row(202610220, '2026-10-22', null),
  row(202610291, '2026-10-29', 1),
  row(202610292, '2026-10-29', 2),
  row(202611051, '2026-11-05', 1),
  row(202611052, '2026-11-05', 2),
  row(202611121, '2026-11-12', 1),
  row(202611122, '2026-11-12', 2),
  row(202611191, '2026-11-19', 1),
  row(202611192, '2026-11-19', 2),
  row(202611261, '2026-11-26', 1),
  row(202611262, '2026-11-26', 2),
  row(202612031, '2026-12-03', 1),
  row(202612032, '2026-12-03', 2),
];

/* ------------------------------------------------------------- date mode */

test('date mode: 13 rows of 后会友期 become 7 periods named by date', () => {
  const periods = groupLibraryPeriods(VARIETY_ROWS);
  assert.equal(periods.length, 7);
  assert.deepEqual(
    periods.map((period) => period.display),
    ['10-22', '10-29', '11-05', '11-12', '11-19', '11-26', '12-03'],
  );
  assert.deepEqual(
    periods.map((period) => period.label),
    ['2026-10-22', '2026-10-29', '2026-11-05', '2026-11-12', '2026-11-19', '2026-11-26', '2026-12-03'],
  );
  assert.deepEqual(
    periods.map((period) => period.key),
    [
      'date:2026-10-22',
      'date:2026-10-29',
      'date:2026-11-05',
      'date:2026-11-12',
      'date:2026-11-19',
      'date:2026-11-26',
      'date:2026-12-03',
    ],
  );
  assert.ok(periods.every((period) => period.dateMode), 'every remain a date period');
  // 期 count, not row count: 13 rows → 7 periods, 6 of them merged.
  assert.equal(
    periods.reduce((sum, period) => sum + period.episodes.length, 0),
    13,
  );
});

test('date mode: 上/下 rows of one air date merge into one period, ascending', () => {
  const periods = groupLibraryPeriods(VARIETY_ROWS);
  const split = periods.find((period) => period.key === 'date:2026-10-29');
  assert.ok(split, 'expected the 2026-10-29 period');
  assert.equal(split.episodes.length, 2);
  assert.deepEqual(
    split.episodes.map((episode) => episode.episodeNumber),
    [202610291, 202610292],
  );
  assert.deepEqual(
    split.episodes.map((episode) => episode.part),
    [1, 2],
  );

  const whole = periods.find((period) => period.key === 'date:2026-10-22');
  assert.ok(whole, 'expected the 2026-10-22 period');
  assert.equal(whole.episodes.length, 1, 'a whole 期 stays one row');
  assert.equal(whole.episodes[0]?.part, null);

  // Input order must not matter: the merged rows come back sorted by number.
  const shuffled = groupLibraryPeriods([VARIETY_ROWS[2]!, VARIETY_ROWS[1]!]);
  assert.deepEqual(
    shuffled[0]?.episodes.map((episode) => episode.episodeNumber),
    [202610291, 202610292],
  );
});

/* --------------------------------------------------------- numbered mode */

test('numbered mode: 24 plain rows stay 24 periods, one per episode', () => {
  const rows = Array.from({ length: 24 }, (_, index) => row(index + 1));
  const periods = groupLibraryPeriods(rows);
  assert.equal(periods.length, 24);
  assert.deepEqual(
    periods.map((period) => period.display),
    Array.from({ length: 24 }, (_, index) => String(index + 1)),
  );
  assert.deepEqual(
    periods.map((period) => period.label),
    Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 集`),
  );
  assert.deepEqual(
    periods.map((period) => period.key),
    Array.from({ length: 24 }, (_, index) => `ep:${index + 1}`),
  );
  assert.ok(periods.every((period) => period.dateMode === false));
  assert.ok(periods.every((period) => period.episodes.length === 1));
});

test('numbered mode: rows are ordered by episode number, not by input order', () => {
  const periods = groupLibraryPeriods([row(3), row(1), row(2)]);
  assert.deepEqual(
    periods.map((period) => period.key),
    ['ep:1', 'ep:2', 'ep:3'],
  );
});

/* ---------------------------------------------------------------- edges */

test('empty input is an empty list', () => {
  assert.deepEqual(groupLibraryPeriods([]), []);
});

test('an illegal airDate degrades to a numbered period instead of throwing', () => {
  const rows = [
    row(202610291, '2026-13-99', 1),
    row(202610292, '2026-13-99', 2),
    row(202611051, '', 1),
    row(202611052, '2026-02-30', 2),
    row(202611121, 'not-a-date', 1),
  ];
  const periods = groupLibraryPeriods(rows);
  // No merge on a broken date: every row keeps its own period, and the synthetic
  // key never reaches the UI as a nine-digit machine number.
  assert.equal(periods.length, 5);
  assert.ok(periods.every((period) => period.dateMode === false));
  assert.deepEqual(
    periods.map((period) => period.display),
    ['10-29上', '10-29下', '11-05上', '11-05下', '11-12上'],
  );
  assert.deepEqual(
    periods.map((period) => period.label),
    ['2026-10-29 上', '2026-10-29 下', '2026-11-05 上', '2026-11-05 下', '2026-11-12 上'],
  );
  assert.ok(
    periods.every((period) => !/^\d{9}$/.test(period.display)),
    'a machine key must never be printed as the chip text',
  );
});

test('mixed input: date periods first by date, then numbered by episode', () => {
  const rows = [row(5), row(202611051, '2026-11-05', 1), row(2), row(202610291, '2026-10-29', 1)];
  const periods = groupLibraryPeriods(rows);
  assert.deepEqual(
    periods.map((period) => period.key),
    ['date:2026-10-29', 'date:2026-11-05', 'ep:2', 'ep:5'],
  );
});

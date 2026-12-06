/**
 * `web/src/drama-grid.ts` — the episode/date grid view model.
 *
 * The module is DOM-free on purpose: these tests import it straight from
 * `web/src/` (the same way `127-http-contract` imports `web/src/api.ts`), so the
 * six cell states, the coverage-set precedence and both naming modes are
 * asserted without React and without a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dateCellDisplay,
  dateLabelFromEpisodeKey,
  dramaGrid,
  episodeHasMedia,
  episodeKeyFromDateLabel,
  formatDateCellLabel,
  hasMediaFiles,
  hasUsableMedia,
  mediaEpisodeLabel,
  type EpisodeCellLabel,
  type Grid,
  type GridCell,
} from '../../web/src/drama-grid.ts';
import type { CoverageDTO, DramaDTO, EpisodeDTO } from '../../web/src/types.ts';

/* ---------------------------------------------------------------- fixtures */

function coverage(patch: Partial<CoverageDTO> = {}): CoverageDTO {
  return {
    have: 0,
    missing: [],
    missingTotal: 0,
    downloadableMissing: [],
    // Left undefined on purpose: old backends omit the split, and the grid must
    // then fall back to the plain 缺集 reading (hasDownloadableInfo === false).
    unlocatedMissingCount: 0,
    total: 0,
    totalKnown: false,
    season: 1,
    missingEpisodes: [],
    knownAiredEpisode: 0,
    airedBoundarySource: 'observed',
    observedMaxEpisode: 0,
    crossObservedMaxEpisode: 0,
    upcoming: [],
    upcomingCount: 0,
    mode: 'episode',
    missingDates: [],
    downloadableMissingDates: [],
    observedDates: [],
    archivedDates: [],
    ...patch,
  } as unknown as CoverageDTO;
}

function drama(episodes: EpisodeDTO[], patch: Partial<CoverageDTO> = {}): DramaDTO {
  return {
    id: 1,
    title: '样例剧',
    year: null,
    totalEpisodes: null,
    airedEpisodes: null,
    status: 'watching',
    posterUrl: null,
    notes: null,
    aliases: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mediaType: 'tv',
    episodes,
    coverage: coverage(patch),
  } as unknown as DramaDTO;
}

function cells(grid: Grid): GridCell[] {
  return grid.seasonGroups.flatMap((group) => group.cells);
}

function only(grid: Grid): GridCell {
  const all = cells(grid);
  assert.equal(all.length, 1, `expected exactly one episode cell, got ${all.length}`);
  return all[0]!;
}

function cellAt(grid: Grid, episode: number): GridCell {
  const found = cells(grid).find((cell) => cell.episode === episode);
  assert.ok(found, `expected a cell for episode ${episode}`);
  return found;
}

/* ------------------------------------------------------------------ states */

test('archived: a media row wins over every coverage list', () => {
  const cell = only(
    dramaGrid({
      drama: drama([{ season: 1, episode: 1, hasMedia: true }], { knownAiredEpisode: 1 }),
      boundary: { episode: 9 },
    }),
  );
  assert.equal(cell.state, 'archived');
  assert.equal(cell.stateText, '已入库');
  assert.equal(cell.tone, 'have');
  assert.equal(cell.hasMedia, true);
  assert.equal(cell.disabled, true);
  assert.equal(cell.queue, null);
  assert.equal(cell.title, '第 1 集 · 已入库，不可重复下载');
  assert.equal(cell.ariaLabel, '第 1 集 · 已入库');
  assert.equal(['episode-cell', cell.tone].filter(Boolean).join(' '), 'episode-cell have');
});

test('archived + upcoming keeps both classes and the lock (old JSX behaviour)', () => {
  const cell = only(
    dramaGrid({
      drama: drama(
        [{ season: 1, episode: 1, hasMedia: true }],
        { upcoming: [{ season: 1, episode: 1 }], upcomingCount: 1, missing: [{ season: 1, episode: 1 }], missingTotal: 1 },
      ),
      boundary: { episode: 1 },
    }),
  );
  assert.equal(cell.state, 'archived');
  assert.equal(cell.stateText, '已入库');
  assert.equal(cell.tone, 'have upcoming');
  assert.equal(cell.upcoming, true);
  assert.equal(cell.disabled, true);
  assert.equal(cell.queue, null);
  assert.equal(cell.title, '第 1 集 · 已入库，不可重复下载');
});

test('upcoming: locked cell explains the aired boundary and never queues', () => {
  const grid = dramaGrid({
    drama: drama(
      [{ season: 1, episode: 1, hasMedia: true }, { season: 1, episode: 2 }],
      { upcoming: [{ season: 1, episode: 2 }], upcomingCount: 1, knownAiredEpisode: 1 },
    ),
    boundary: { episode: 1 },
  });
  const cell = cells(grid).find((item) => item.state === 'upcoming');
  assert.ok(cell, 'expected one upcoming cell');
  assert.equal(cell.stateText, '未播出');
  assert.equal(cell.tone, 'upcoming');
  assert.equal(cell.disabled, false);
  assert.equal(cell.queue, null);
  assert.equal(cell.upcomingInfo, '暂未观察到更新（已播到第 1 集），暂不创建任务。');
  assert.equal(cell.title, '第 2 集 · 暂未观察到更新（已播到第 1 集），点击查看说明');
  assert.equal(cell.ariaLabel, '第 2 集 · 未播出');
});

test('catchup_pending: first-creation rewind explains itself instead of 未定位', () => {
  const cell = cellAt(
    dramaGrid({
      drama: drama([{ season: 1, episode: 1, hasMedia: true }], {
        missing: [{ season: 1, episode: 2 }],
        missingTotal: 1,
        downloadableMissingCount: 0,
      }),
      catchupActive: true,
    }),
    2,
  );
  assert.equal(cell.state, 'catchup_pending');
  assert.equal(cell.stateText, '待回补');
  assert.equal(cell.tone, '');
  assert.deepEqual(cell.queue, { season: 1, episode: 2 });
  assert.equal(cell.title, '第 2 集 · 正在回补历史，稍后自动检查；点击立即尝试');
});

test('unlocated: missing without a candidate', () => {
  const cell = cellAt(
    dramaGrid({
      drama: drama([{ season: 1, episode: 1, hasMedia: true }], {
        missing: [{ season: 1, episode: 2 }],
        missingTotal: 1,
        downloadableMissingCount: 0,
      }),
    }),
    2,
  );
  assert.equal(cell.state, 'unlocated');
  assert.equal(cell.stateText, '未定位');
  assert.equal(cell.tone, '');
  assert.equal(cell.title, '第 2 集 · 来源暂未找到可下载资源，点击尝试刷新来源');
});

test('missing: a candidate exists, so the cell keeps the orange 缺集 look', () => {
  const cell = cellAt(
    dramaGrid({
      drama: drama([{ season: 1, episode: 1, hasMedia: true }], {
        missing: [{ season: 1, episode: 2 }],
        missingTotal: 1,
        downloadableMissing: [{ season: 1, episode: 2 }],
        downloadableMissingCount: 1,
      }),
    }),
    2,
  );
  assert.equal(cell.state, 'missing');
  assert.equal(cell.stateText, '缺集');
  assert.equal(cell.tone, 'missing');
  assert.deepEqual(cell.queue, { season: 1, episode: 2 });
  assert.equal(cell.title, '第 2 集 · 缺集，点击立即创建下载任务');
  assert.equal(['episode-cell', cell.tone].join(' '), 'episode-cell missing');
});

test('absent: an episode row nobody covers', () => {
  const cell = only(dramaGrid({ drama: drama([{ season: 1, episode: 3 }]) }));
  assert.equal(cell.state, 'absent');
  assert.equal(cell.stateText, '未入库');
  assert.equal(cell.tone, '');
  assert.equal(cell.disabled, false);
  assert.deepEqual(cell.queue, { season: 1, episode: 3 });
  assert.equal(cell.title, '第 3 集 · 未入库，点击立即创建下载任务');
});

/* ------------------------------------------------------------- date naming */

test('date mode: split 期 keeps 上/下 in the label but compacts the button text', () => {
  assert.equal(formatDateCellLabel('2024-05-01', 1), '2024-05-01 上');
  assert.equal(formatDateCellLabel('2024-05-01', 2), '2024-05-01 下');
  assert.equal(formatDateCellLabel('2024-05-01', null), '2024-05-01');
  assert.equal(dateCellDisplay('2024-05-01 上'), '05-01上');
  assert.equal(dateCellDisplay('2024-05-01'), '05-01');
  assert.equal(episodeKeyFromDateLabel('2024-05-01 上'), 202405011);
  assert.equal(episodeKeyFromDateLabel('2024-05-01 下'), 202405012);
  assert.equal(episodeKeyFromDateLabel('2024-05-01'), 202405010);
});

test('date mode grid: 已入库 / 可补 / 缺期 / 已观测未入库 / 未入库', () => {
  const grid = dramaGrid({
    drama: drama(
      [
        { season: 1, episode: 1, airDate: '2024-05-01', part: 1, hasMedia: true },
        { season: 1, episode: 2, airDate: '2024-05-08' },
      ],
      {
        mode: 'date',
        have: 1,
        missingDates: ['2024-05-08', '2024-05-22'],
        downloadableMissingDates: ['2024-05-08'],
        observedDates: ['2024-05-15'],
        archivedDates: ['2024-05-01 上'],
      },
    ),
  });
  assert.equal(grid.mode, 'date');
  assert.equal(grid.seasonGroups.length, 0);
  const byLabel = new Map(grid.dateCells.map((cell) => [cell.label, cell]));
  assert.equal(byLabel.get('2024-05-01 上')?.state, 'archived');
  assert.equal(byLabel.get('2024-05-01 上')?.display, '05-01上');
  assert.equal(byLabel.get('2024-05-08')?.state, 'downloadable');
  assert.equal(byLabel.get('2024-05-08')?.stateText, '可补');
  assert.equal(byLabel.get('2024-05-08')?.tone, 'missing');
  assert.equal(byLabel.get('2024-05-08')?.disabled, false);
  // The episode row carries the real number, so the click keeps it (not the
  // synthetic date key); coverage-only date cells fall back to that key.
  assert.deepEqual(byLabel.get('2024-05-08')?.queue, {
    season: 1,
    episode: 2,
    label: '2024-05-08',
  });
  assert.deepEqual(byLabel.get('2024-05-22')?.queue, {
    season: 1,
    episode: 202405220,
    label: '2024-05-22',
  });
  assert.equal(byLabel.get('2024-05-15')?.state, 'observed');
  assert.equal(byLabel.get('2024-05-15')?.stateText, '已观测未入库');
  assert.equal(byLabel.get('2024-05-22')?.state, 'unlocated');
  assert.equal(byLabel.get('2024-05-22')?.stateText, '未定位');
  assert.deepEqual(
    grid.dateCells.map((cell) => cell.label),
    ['2024-05-01 上', '2024-05-08', '2024-05-15', '2024-05-22'],
  );
});

test('date mode: catch-up turns 未定位 into 待回补, and a label without a date key is locked', () => {
  const grid = dramaGrid({
    drama: drama([], {
      mode: 'date',
      missingDates: ['2024-06-01'],
      downloadableMissingDates: [],
    }),
    catchupActive: true,
  });
  const pending = grid.dateCells.find((cell) => cell.label === '2024-06-01');
  assert.equal(pending?.state, 'catchup_pending');
  assert.equal(pending?.stateText, '待回补');
  assert.equal(pending?.queue?.episode, 202406010);

  const odd = dramaGrid({
    drama: drama([], { mode: 'date', observedDates: ['特辑'] }),
  });
  const special = odd.dateCells[0]!;
  assert.equal(special.label, '特辑');
  assert.equal(special.state, 'observed');
  assert.equal(special.episode, null);
  assert.equal(special.disabled, true);
  assert.equal(special.queue, null);
});

/* --------------------------------------------------- media library naming */

test('media library: synthetic date keys become the same labels the drama grid uses', () => {
  const whole: EpisodeCellLabel = mediaEpisodeLabel(202610220);
  assert.deepEqual(whole, { display: '10-22', label: '2026-10-22', dateMode: true });
  assert.deepEqual(mediaEpisodeLabel(202610291), {
    display: '10-29上',
    label: '2026-10-29 上',
    dateMode: true,
  });
  assert.deepEqual(mediaEpisodeLabel(202610292), {
    display: '10-29下',
    label: '2026-10-29 下',
    dateMode: true,
  });
  // One owner: the chip text is exactly `dateCellDisplay(full label)`.
  for (const key of [202610220, 202610291, 202610292]) {
    const label = mediaEpisodeLabel(key);
    assert.equal(label.label, dateLabelFromEpisodeKey(key));
    assert.equal(label.display, dateCellDisplay(label.label));
  }
});

test('media library: ordinary episode numbers keep the number and 第 N 集', () => {
  assert.deepEqual(mediaEpisodeLabel(12), { display: '12', label: '第 12 集', dateMode: false });
  assert.deepEqual(mediaEpisodeLabel(3), { display: '3', label: '第 3 集', dateMode: false });
  assert.deepEqual(mediaEpisodeLabel(1), { display: '1', label: '第 1 集', dateMode: false });
});

test('media library: missing or illegal keys fall back instead of throwing', () => {
  for (const value of [null, undefined, 0, -3, 1.5, Number.NaN]) {
    assert.deepEqual(
      mediaEpisodeLabel(value),
      { display: '—', label: '未知集', dateMode: false },
      `value=${String(value)}`,
    );
  }
  // Nine digits that are not a valid `YYYYMMDD * 10 + part` key are machine
  // data, never a real episode number.
  assert.deepEqual(mediaEpisodeLabel(202610223), {
    display: '—',
    label: '未知集',
    dateMode: false,
  });
});

test('media library: 后会友期 的 13 个真实键都收敛成不超过 6 字的标签', () => {
  // Keys read from a read-only copy of data/app.db (drama id 11, 13 episodes).
  const keys = [
    202610220, 202610291, 202610292, 202611051, 202611052, 202611121, 202611122, 202611191,
    202611192, 202611261, 202611262, 202612031, 202612032,
  ];
  assert.equal(keys.length, 13);
  for (const key of keys) {
    const label = mediaEpisodeLabel(key);
    assert.equal(label.dateMode, true, `key ${key}`);
    assert.notEqual(label.display, String(key), `key ${key} leaked its raw number`);
    assert.match(label.display, /^\d{2}-\d{2}[上下]?$/, `key ${key} → ${label.display}`);
    // `10-22` (5 chars) or `10-29上` (6 with the 上/下 half marker).
    assert.ok(label.display.length <= 6, `key ${key} → ${label.display}`);
    assert.match(label.label, /^\d{4}-\d{2}-\d{2}( [上下])?$/, `key ${key} → ${label.label}`);
  }
});

/* ------------------------------------------------------------- ownership */

test('ADR-0007: a `missing` media row is not usable, and the wire rule is explicit', () => {
  assert.equal(hasUsableMedia([{ verifyState: 'missing' }]), false);
  assert.equal(hasUsableMedia([{ verifyState: 'missing' }, { verifyState: 'verified' }]), true);
  assert.equal(hasUsableMedia([]), false);
  assert.equal(hasMediaFiles([{ verifyState: 'missing' }]), true);
  // Today's grid answer: the drama wire only carries hasMedia/mediaFileId, so a
  // per-file `missing` flag cannot flip a cell. Kept explicit on purpose.
  assert.equal(episodeHasMedia({ mediaFiles: [{ verifyState: 'missing' }] }), true);
  assert.equal(episodeHasMedia({ hasMedia: false, mediaFileId: null, mediaFiles: [] }), false);
  assert.equal(episodeHasMedia({ mediaFileId: 7 }), true);
  assert.equal(episodeHasMedia({ hasMedia: true }), true);
  assert.equal(episodeHasMedia(null), false);
});

/* --------------------------------------------------------------- counting */

test('counts: have / missing / upcoming / total', () => {
  const grid = dramaGrid({
    drama: drama(
      [
        { season: 1, episode: 1, hasMedia: true },
        { season: 1, episode: 2 },
        { season: 1, episode: 3 },
        { season: 1, episode: 4, hasMedia: true },
      ],
      {
        missing: [{ season: 1, episode: 2 }],
        downloadableMissing: [{ season: 1, episode: 2 }],
        downloadableMissingCount: 1,
        upcoming: [{ season: 1, episode: 3 }],
        upcomingCount: 1,
      },
    ),
  });
  assert.deepEqual(grid.counts, { have: 2, missing: 1, upcoming: 1, total: 4 });
});

test('counts: empty drama is an empty grid', () => {
  for (const input of [null, drama([])]) {
    const grid = dramaGrid({ drama: input });
    assert.equal(grid.mode, 'episode');
    assert.equal(grid.seasonGroups.length, 0);
    assert.equal(grid.dateCells.length, 0);
    assert.deepEqual(grid.counts, { have: 0, missing: 0, upcoming: 0, total: 0 });
  }
});

/* --------------------------------------------------------------- grouping */

test('coverage-only units become cells, seasons and episodes stay sorted', () => {
  const grid = dramaGrid({
    drama: drama(
      [{ season: 2, episode: 1 }],
      { missing: [{ season: 1, episode: 3 }, { season: 1, episode: 1 }], missingTotal: 2 },
    ),
  });
  assert.deepEqual(
    grid.seasonGroups.map((group) => group.season),
    [1, 2],
  );
  assert.deepEqual(
    grid.seasonGroups.map((group) => group.cells.map((cell) => cell.episode)),
    [[1, 3], [1]],
  );
  assert.equal(cells(grid)[0]?.state, 'missing');
});

test('legacy bare episode numbers keep the season-1 reading', () => {
  const grid = dramaGrid({ drama: drama([], { missing: [5], missingTotal: 1 }) });
  const cell = only(grid);
  assert.equal(cell.key, '1:5');
  assert.equal(cell.label, '第 5 集');
  assert.equal(cell.state, 'missing');
});

test('episode mode with an air date names the cell by date but keeps the number key', () => {
  const cell = only(
    dramaGrid({ drama: drama([{ season: 1, episode: 7, airDate: '2024-06-01', part: 2 }]) }),
  );
  assert.equal(cell.key, '1:7');
  assert.equal(cell.label, '2024-06-01 下');
  assert.equal(cell.display, '06-01下');
  // The air-date label travels with the click (it is the flash text).
  assert.deepEqual(cell.queue, { season: 1, episode: 7, label: '2024-06-01 下' });
});

test('priority: 可补(missing) beats 未定位, archived beats both, upcoming beats catch-up', () => {
  const grid = dramaGrid({
    drama: drama(
      [
        { season: 1, episode: 1, hasMedia: true },
        { season: 1, episode: 2 },
        { season: 1, episode: 3 },
      ],
      {
        missing: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
        ],
        downloadableMissing: [
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
        ],
        downloadableMissingCount: 2,
        upcoming: [{ season: 1, episode: 3 }],
      },
    ),
  });
  const byEpisode = new Map(cells(grid).map((cell) => [cell.episode, cell]));
  assert.equal(byEpisode.get(1)?.state, 'archived');
  assert.equal(byEpisode.get(2)?.state, 'missing');
  assert.equal(byEpisode.get(3)?.state, 'upcoming');
});

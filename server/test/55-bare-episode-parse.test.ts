/**
 * 裸集号约定（last-resort episode parsing）.
 *
 * Some channels post a quoted title plus a bare number (`《#破冰行动 46》`) and
 * attach a bare file name (`46.mp4`). Both carry no unit, so they are parsed
 * only after every explicit marker (`S01E46` / `2x03` / `第46集` / `EP46` /
 * `46集`); a 4-digit year/title (`2019.mp4`) must stay unparseable.
 *
 * Run: node --test --test-concurrency=1 server/test/55-bare-episode-parse.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchMessage, parseEpisode, type MatchContext } from '../src/services/matcher.ts';

const TITLE = '破冰行动';
const SMALL_FILE_BYTES = 4096;
/** Above the 10 MiB floor used in the matchMessage checks. */
const LARGE_FILE_BYTES = 11 * 1024 * 1024;

function matchContext(overrides: Partial<MatchContext> = {}): MatchContext {
  return {
    dramaTitle: TITLE,
    aliases: [],
    rules: {
      include: [TITLE],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      totalEpisodes: null,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType: 'tv',
    minFileSizeBytes: 0,
    ...overrides,
  };
}

function decisionFor(options: {
  text: string;
  fileName: string;
  sizeBytes: number;
  floorBytes?: number;
  context?: Partial<MatchContext>;
}) {
  return matchMessage(
    matchContext({ minFileSizeBytes: options.floorBytes ?? 0, ...options.context }),
    { messageKey: 'bare-1', link: null, text: options.text, attachments: [] },
    { attachmentKey: 'bare-a1', fileName: options.fileName, sizeBytes: options.sizeBytes },
  );
}

/* ------------------------------------------------------------------ */
/* parseEpisode: bare file name                                       */
/* ------------------------------------------------------------------ */

test('parseEpisode: 裸文件名集号（1–3 位数字）', () => {
  const table: [string, number | null][] = [
    ['46.mp4', 46],
    ['07.mkv', 7],
    ['1.webm', 1],
    ['999.avi', 999],
    ['46.MP4', 46],
    // 4 位数字是年份/分辨率，不是集号。
    ['2019.mp4', null],
    ['1080p.mp4', null],
    ['1234.mkv', null],
    // 仅匹配「整个文件名就是数字 + 扩展名」的约定。
    ['破冰行动.46.mp4', null],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseEpisode(text), expected, `parseEpisode(${text})`);
  }
});

/* ------------------------------------------------------------------ */
/* parseEpisode: quoted bare episode                                  */
/* ------------------------------------------------------------------ */

test('parseEpisode: 《剧名 数字》裸集号', () => {
  const table: [string, number | null][] = [
    ['《#破冰行动 46》', 46],
    ['《破冰行动 08》', 8],
    ['《#破冰行动 46》 1080p', 46],
    // 数字后面还有内容（分辨率），不构成裸集号。
    ['《破冰行动 1080p》', null],
    ['《破冰行动 4K》', null],
    // 显式规则仍然优先，不会被裸规则改写。
    ['《破冰行动》 第46集', 46],
    ['《破冰行动 第46集》', 46],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseEpisode(text), expected, `parseEpisode(${text})`);
  }
});

/* ------------------------------------------------------------------ */
/* explicit markers keep priority                                     */
/* ------------------------------------------------------------------ */

test('parseEpisode: 显式集号规则不回归且优先于裸约定', () => {
  const table: [string, number | null][] = [
    ['S01E12', 12],
    ['破冰行动 S01E12 1080p', 12],
    ['2x03', 3],
    ['破冰行动 02x03', 3],
    ['EP08', 8],
    ['破冰行动 EP08', 8],
    ['46集', 46],
    ['破冰行动 46集', 46],
    ['破冰行动 第46集', 46],
    ['破冰行动 第46集 1080p', 46],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseEpisode(text), expected, `parseEpisode(${text})`);
  }

  // 正文的显式集号不被文件名里的裸数字覆盖。
  const sameNumber = decisionFor({
    text: '破冰行动 第46集 1080p',
    fileName: '46.mp4',
    sizeBytes: LARGE_FILE_BYTES,
  });
  assert.equal(sameNumber.verdict, 'matched', sameNumber.reason);
  assert.equal(sameNumber.episodeNumber, 46);
  assert.equal(sameNumber.seasonNumber, 1);

  // 文件名不同只会触发「集号不一致」人工确认，正文集号仍是 46。
  const mismatched = decisionFor({
    text: '破冰行动 第46集 1080p',
    fileName: '07.mp4',
    sizeBytes: LARGE_FILE_BYTES,
  });
  assert.equal(mismatched.verdict, 'needs_review', mismatched.reason);
  assert.equal(mismatched.episodeNumber, 46);
  assert.match(mismatched.reason, /集号/);
});

/* ------------------------------------------------------------------ */
/* matchMessage: size floor + quoted/file convention together          */
/* ------------------------------------------------------------------ */

test('matchMessage: 《#破冰行动 46》+ 46.mp4 低于体积门槛时 blockedBy=size', () => {
  const blocked = decisionFor({
    text: '《#破冰行动 46》',
    fileName: '46.mp4',
    sizeBytes: SMALL_FILE_BYTES,
    floorBytes: 10 * 1024 * 1024,
  });
  assert.equal(blocked.verdict, 'excluded', blocked.reason);
  assert.equal(blocked.blockedBy, 'size');
  assert.equal(blocked.episodeNumber, 46);
  assert.match(blocked.reason, /小于最小下载限制/);

  // 同一条帖子把体积放大到门槛之上：不再被体积拦截，正常判定为可下载。
  const matched = decisionFor({
    text: '《#破冰行动 46》',
    fileName: '46.mp4',
    sizeBytes: LARGE_FILE_BYTES,
    floorBytes: 10 * 1024 * 1024,
  });
  assert.equal(matched.verdict, 'matched', matched.reason);
  assert.equal(matched.blockedBy, undefined);
  assert.equal(matched.episodeNumber, 46);
  assert.equal(matched.seasonNumber, 1);
  assert.equal(matched.parsed.episode, 46);
});

/* ------------------------------------------------------------------ */
/* movies keep no episode                                             */
/* ------------------------------------------------------------------ */

test('movie: 年份/片名文件不产生集号', () => {
  assert.equal(parseEpisode('流浪地球.2019.mp4'), null);
  assert.equal(parseEpisode('流浪地球.mp4'), null);

  const movieContext: Partial<MatchContext> = {
    dramaTitle: '流浪地球',
    rules: {
      include: ['流浪地球'],
      exclude: [],
      qualityPref: null,
      startEpisode: null,
      totalEpisodes: null,
    },
    mediaType: 'movie',
  };
  const withYear = decisionFor({
    text: '流浪地球',
    fileName: '流浪地球.2019.mp4',
    sizeBytes: 5 * 1024 * 1024 * 1024,
    context: movieContext,
  });
  assert.equal(withYear.verdict, 'matched', withYear.reason);
  assert.equal(withYear.episodeNumber, null);
  assert.equal(withYear.seasonNumber, null);
  assert.equal(withYear.parsed.episode, null);

  const plain = decisionFor({
    text: '流浪地球',
    fileName: '流浪地球.mp4',
    sizeBytes: LARGE_FILE_BYTES,
    context: movieContext,
  });
  assert.equal(plain.verdict, 'matched', plain.reason);
  assert.equal(plain.episodeNumber, null);
  assert.equal(plain.seasonNumber, null);
});

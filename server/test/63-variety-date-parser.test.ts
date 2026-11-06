/**
 * 综艺「日期命名」支持 — slice D1（迁移 025 + matcher + bind）。
 *
 * Covers:
 *  - `parseAirDate`：六种真实日期写法、合法性校验、8 位数字边界、多日期选择；
 *  - matcher：variety 纯日期 → matched（episode=null, airDate）；tv 仍 excluded；
 *    期号 + 日期 → 期号优先；`-正片` 纯日期；movie 兜底不再误吞；
 *  - bind：unknown + 纯日期 → inferredMediaType='variety'；日期去重键；
 *    `describeBindCandidate` 单位「期」；unknown + 电影整片仍为 movie（回归）；
 *  - schema：迁移 025 的列与索引存在。
 *
 * Run: node --test server/test/63-variety-date-parser.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  matchMessage,
  parseAirDate,
  parsePart,
  type MatchContext,
} from '../src/services/matcher.ts';
import {
  bindSourceForDrama,
  describeBindCandidate,
  type BindInput,
} from '../src/services/qq/bind.ts';
import { resetQqLlmForTests } from '../src/services/qq/llm.ts';
import { resetTitleTranslationCacheForTests } from '../src/services/qq/translate.ts';
import { updateSettings } from '../src/services/settings.ts';
import { setAdapterForTests } from '../src/runtime.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import type {
  ScanPage,
  ScanRequest,
  SearchRequest,
  WebAdapter,
  WebMessage,
} from '../src/adapters/types.ts';

// Tests control the LLM config; environment defaults would leak in.
for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

/* ------------------------------------------------------------------ */
/* 1. schema: migration 025                                            */
/* ------------------------------------------------------------------ */

function columnNames(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function indexNames(table: string): string[] {
  return (getDb().prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

test('迁移 025：variety_format / air_date 列与 (drama_id, air_date) 索引存在', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.ok(columnNames('dramas').includes('variety_format'));
    assert.ok(columnNames('candidates').includes('air_date'));
    assert.ok(columnNames('episodes').includes('air_date'));
    assert.ok(columnNames('candidates').includes('part'));
    assert.ok(columnNames('episodes').includes('part'));
    assert.ok(indexNames('candidates').includes('idx_candidates_air_date'));
    assert.ok(indexNames('episodes').includes('idx_episodes_air_date'));
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. parseAirDate                                                     */
/* ------------------------------------------------------------------ */

test('parseAirDate：六种日期写法归一化为 YYYY-MM-DD', () => {
  const table: [string, string | null][] = [
    ['2026-10-24', '2026-10-24'],
    ['2026.10.24', '2026-10-24'],
    ['2026_10_24', '2026-10-24'],
    ['2026/10/24', '2026-10-24'],
    ['20261024', '2026-10-24'],
    ['2026年10月24日', '2026-10-24'],
    ['2026年10月24', '2026-10-24'],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseAirDate(text), expected, `parseAirDate(${text})`);
  }
});

test('parseAirDate：真实文件名形态', () => {
  const table: [string, string | null][] = [
    ['你好2026.10.24-期.mp4', '2026-10-24'],
    ['你好2026.10.17-期(2).mp4', '2026-10-17'],
    ['2026.05.30-正片.mp4', '2026-05-30'],
    ['偏爱2026.10.27_第2期上_4K.mp4', '2026-10-27'],
    ['后2026_11_05_第4期（上）_4K_seg1.mp4', '2026-11-05'],
    ['《running man》20261101期 #4k', '2026-11-01'],
    ['20261105期', '2026-11-05'],
    ['2026.07.25-期.mp4', '2026-07-25'],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseAirDate(text), expected, `parseAirDate(${text})`);
  }
});

test('parseAirDate：无效年月日与数字边界', () => {
  const table: [string, string | null][] = [
    ['2026.13.24', null],
    ['2026.10.32', null],
    ['2026.00.10', null],
    ['2026.10.00', null],
    ['1999.10.24', null],
    ['2100.10.24', null],
    ['2026.10.245', null],
    ['20261324', null],
    ['x202610241', null],
    ['2026.10', null],
    ['2026', null],
    ['第12期', null],
    ['2160p', null],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseAirDate(text), expected, `parseAirDate(${text})`);
  }
});

test('parseAirDate：多个日期时优先靠近「期/正片/完整版/高清」的一个，否则第一个', () => {
  assert.equal(parseAirDate('2026.10.17-第4期 2026.10.24-期'), '2026-10-24');
  assert.equal(parseAirDate('2026.10.17 2026.10.24-正片'), '2026-10-24');
  assert.equal(parseAirDate('2026.10.24 2026.10.31'), '2026-10-24');
  assert.equal(parseAirDate('2026.10.17-期 2026.10.24'), '2026-10-17');
});

test('parsePart：只认期/集附近或括号内的上/下，不从标题猜测', () => {
  const table: [string, 1 | 2 | null][] = [
    ['第4期（上）', 1],
    ['第4期(上)', 1],
    ['第3期下', 2],
    ['2026.11.05-期上', 1],
    ['2026.11.05-期下', 2],
    ['后2026_11_05_第4期（上）_4K_seg1.mp4', 1],
    ['后会友期（下）', 2],
    ['后会友期 综艺', null],
    ['《后会友期》20261105期上 #4K', 1],
    ['第4期上架', null],
    ['第4期', null],
  ];
  for (const [text, expected] of table) {
    assert.equal(parsePart(text), expected, `parsePart(${text})`);
  }
});

/* ------------------------------------------------------------------ */
/* 3. matcher: variety date rules                                      */
/* ------------------------------------------------------------------ */

function matchContext(
  dramaTitle: string,
  overrides: Partial<MatchContext> = {},
): MatchContext {
  return {
    dramaTitle,
    aliases: [],
    rules: {
      include: [dramaTitle],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      totalEpisodes: null,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType: 'variety',
    minFileSizeBytes: 0,
    ...overrides,
  };
}

function decide(
  context: MatchContext,
  text: string,
  fileName: string,
  sizeBytes = 4096,
): ReturnType<typeof matchMessage> {
  return matchMessage(
    context,
    { messageKey: 'date-msg', link: null, text, attachments: [] },
    { attachmentKey: 'date-att', fileName, sizeBytes },
  );
}

test('matcher：variety 纯日期资源 matched（episode=null, airDate）', () => {
  const decision = decide(
    matchContext('你好星期六'),
    '《你好星期六》2026.10.24-期 #4k',
    '你好2026.10.24-期.mp4',
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.seasonNumber, 1);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.parsed.episode, null);
  assert.equal(decision.airDate, '2026-10-24');
  assert.equal(decision.parsed.airDate, '2026-10-24');
  assert.equal(decision.part, null);
});

test('matcher：tv 上下文不把日期当集号，仍 excluded', () => {
  const decision = decide(
    matchContext('你好星期六', { mediaType: 'tv' }),
    '《你好星期六》2026.10.24-期 #4k',
    '你好2026.10.24-期.mp4',
  );
  assert.equal(decision.verdict, 'excluded');
  assert.match(decision.reason, /无法解析集数/);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.parsed.episode, null);
});

test('matcher：期号 + 日期 → 日期身份优先（episode=null, part），期号仅审计', () => {
  const decision = decide(
    matchContext('偏爱'),
    '偏爱 2026.10.27 第2期上 2160p',
    '偏爱2026.10.27_第2期上_4K.mp4',
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.episodeNumber, null, '日期身份优先于第2期');
  assert.equal(decision.seasonNumber, 1);
  assert.equal(decision.airDate, '2026-10-27');
  assert.equal(decision.part, 1);
  assert.equal(decision.parsed.episode, 2, '期号保留在 parsed 仅作审计');
});

test('matcher：2026.05.30-正片.mp4 纯日期 matched', () => {
  const decision = decide(
    matchContext('你好星期六'),
    '你好星期六 2026.05.30-正片 #4k',
    '2026.05.30-正片.mp4',
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.airDate, '2026-05-30');
});

test('matcher：真实形态 后2026_11_05_第4期（上） → 日期身份 + part=1', () => {
  const decision = decide(
    matchContext('后会友期'),
    '《后会友期》2026_11_05 第4期（上） #4k',
    '后2026_11_05_第4期（上）_4K_seg1.mp4',
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.airDate, '2026-11-05');
  assert.equal(decision.part, 1);
  assert.equal(decision.parsed.episode, 4, '期号仅审计');
});

test('matcher：20261105 期上 / 期下 → 同一日期两个独立单元', () => {
  const upper = decide(
    matchContext('后会友期'),
    '《后会友期》20261105期上 #4K',
    '第4期（上）_seg1.mp4',
  );
  const lower = decide(
    matchContext('后会友期'),
    '《后会友期》20261105期下 #4K',
    '第4期（下）_seg1.mp4',
  );
  assert.deepEqual(
    [upper.verdict, upper.episodeNumber, upper.airDate, upper.part],
    ['matched', null, '2026-11-05', 1],
    upper.reason,
  );
  assert.deepEqual(
    [lower.verdict, lower.episodeNumber, lower.airDate, lower.part],
    ['matched', null, '2026-11-05', 2],
    lower.reason,
  );
});

test('matcher：无日期「第12期」仍是期号身份（回归）', () => {
  const decision = decide(matchContext('后会友期'), '后会友期 第12期 #4K', 'variety-12.mp4');
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.episodeNumber, 12);
  assert.equal(decision.airDate, null);
  assert.equal(decision.part, null);
});

test('matcher：正文与附件上/下标注冲突 → needs_review', () => {
  const decision = decide(
    matchContext('后会友期'),
    '《后会友期》20261105期上 #4K',
    '第4期（下）_seg1.mp4',
  );
  assert.equal(decision.verdict, 'needs_review', decision.reason);
  assert.match(decision.reason, /上\/下归属不一致/);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.airDate, '2026-11-05');
});

test('matcher：纯日期 4K 单期 ≥4GiB 不按合集包处理（体积启发式仅对期号/集号行生效）', () => {
  const fiveGib = 5 * 1024 * 1024 * 1024;
  const decision = decide(
    matchContext('你好星期六'),
    '《你好星期六》2026.10.24-期 #4k',
    '你好2026.10.24-期.mp4',
    fiveGib,
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.airDate, '2026-10-24');
  assert.equal(decision.parsed.collection, false, '纯日期单期不得被体积启发式判为合集');

  // 有期号的行沿用原有体积启发式（行为不变）。
  const numbered = decide(
    matchContext('你好星期六'),
    '你好星期六 第3期 2160p',
    '第3期.mp4',
    fiveGib,
  );
  assert.equal(numbered.verdict, 'needs_review', numbered.reason);
  assert.match(numbered.reason, /多集集合附件/);
});

test('matcher：纯日期「完整版」不单独判合集；「合集/全集」仍 needs_review', () => {
  const fullCut = decide(
    matchContext('你好星期六'),
    '《你好星期六》2026.10.24-完整版 #4k',
    '你好2026.10.24-完整版.mp4',
  );
  assert.equal(fullCut.verdict, 'matched', fullCut.reason);
  assert.equal(fullCut.episodeNumber, null);
  assert.equal(fullCut.airDate, '2026-10-24');

  const pack = decide(
    matchContext('你好星期六'),
    '《你好星期六》2026.10.24-期 合集 #4k',
    '你好2026.10.24-期.mp4',
  );
  assert.equal(pack.verdict, 'needs_review', pack.reason);
  assert.match(pack.reason, /多集集合附件/);
});

/* ------------------------------------------------------------------ */
/* 4. bind: unknown auto-detection + date dedupe                       */
/* ------------------------------------------------------------------ */

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, now, now);
  return Number(result.lastInsertRowid);
}

function mediaMessage(
  messageKey: string,
  text: string,
  fileName: string,
  sizeBytes = 4096,
): WebMessage {
  return {
    messageKey,
    link: `https://t.me/channel-date/${messageKey}`,
    text,
    postedAt: '2026-10-24T12:00:00.000Z',
    attachments: [{ attachmentKey: `${messageKey}-att`, fileName, sizeBytes, mimeType: 'video/mp4' }],
  };
}

function page(messages: WebMessage[]): ScanPage {
  return { messages, nextCursor: null, end: true, buildFingerprint: null };
}

interface FakeAdapter extends WebAdapter {
  searches: SearchRequest[];
  scans: ScanRequest[];
}

function createFakeAdapter(hits: WebMessage[]): FakeAdapter {
  const searches: SearchRequest[] = [];
  const scans: ScanRequest[] = [];
  return {
    mode: 'mock',
    searches,
    scans,
    async connect() {
      throw new Error('not used');
    },
    async disconnect() {
      throw new Error('not used');
    },
    async status() {
      throw new Error('not used');
    },
    async getQr() {
      throw new Error('not used');
    },
    async submitPassword() {
      throw new Error('not used');
    },
    async listChannels() {
      throw new Error('not used');
    },
    async resolveChannel() {
      throw new Error('not used');
    },
    async search(request: SearchRequest) {
      searches.push(request);
      return page(hits);
    },
    async scan(request: ScanRequest) {
      scans.push(request);
      return page([]);
    },
    async download() {
      throw new Error('not used');
    },
    async probe() {
      throw new Error('not used');
    },
    async shutdown() {
      throw new Error('not used');
    },
  };
}

interface BindScene {
  t: TestApp;
  sourceId: number;
  close(): Promise<void>;
}

async function createBindScene(): Promise<BindScene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    minDownloadSizeMb: 0,
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqLlmEnabled: false,
  });
  const sourceId = insertSource('channel-date', '日期综艺频道');
  return {
    t,
    sourceId,
    async close() {
      resetQqLlmForTests();
      resetTitleTranslationCacheForTests();
      await t.close();
    },
  };
}

function bindInput(overrides: Partial<BindInput> = {}): BindInput {
  return {
    dramaTitle: '你好星期六',
    aliases: [],
    totalEpisodes: null,
    defaultSourceId: null,
    preferredQuality: '2160p',
    otherDramaTitles: [],
    mediaType: 'unknown',
    ...overrides,
  };
}

test('bind：unknown + 纯日期综艺 → inferredMediaType=variety，日期去重，单位「期」', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([
        mediaMessage('d-24', '《你好星期六》2026.10.24-期 #4k', '你好2026.10.24-期.mp4'),
        // 同日重传（文件名带 (2)）不得重复计数。
        mediaMessage('d-24b', '《你好星期六》2026.10.24-期 #4k', '你好2026.10.24-期(2).mp4'),
        mediaMessage('d-17', '《你好星期六》2026.10.17-期 #4k', '你好2026.10.17-期.mp4'),
      ]),
    );
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound', JSON.stringify(result.candidates[0]?.scanError));
    assert.equal(result.inferredMediaType, 'variety', '纯日期综艺不得推断为 movie');
    assert.equal(result.matchedEpisodes, 2, '按日期去重');
    assert.deepEqual(
      result.matched.map((item) => [item.season, item.episode, item.airDate, item.part]),
      [
        [1, 202610170, '2026-10-17', null],
        [1, 202610240, '2026-10-24', null],
      ],
    );
    assert.equal(result.sourceId, scene.sourceId);
    const candidate = result.candidates[0];
    assert.ok(candidate);
    assert.match(describeBindCandidate(candidate, 1), /命中 2 期/);
  } finally {
    await scene.close();
  }
});

test('bind：unknown + 同日 上/下 → 2 个日期单元（inferredMediaType=variety）', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([
        mediaMessage('v-up', '《后会友期》20261105期上 #4K', '第4期（上）_seg1.mp4'),
        mediaMessage('v-down', '《后会友期》20261105期下 #4K', '第4期（下）_seg1.mp4'),
      ]),
    );
    const result = await bindSourceForDrama(bindInput({ dramaTitle: '后会友期' }));
    assert.equal(result.status, 'bound', JSON.stringify(result.candidates[0]?.scanError));
    assert.equal(result.inferredMediaType, 'variety');
    assert.equal(result.matchedEpisodes, 2, '同一日期的上/下各算一个单元');
    assert.deepEqual(
      result.matched.map((item) => [item.episode, item.airDate, item.part]),
      [
        [202611051, '2026-11-05', 1],
        [202611052, '2026-11-05', 2],
      ],
    );
    const candidate = result.candidates[0];
    assert.ok(candidate);
    assert.match(describeBindCandidate(candidate, 1), /命中 2 期/);
  } finally {
    await scene.close();
  }
});

test('bind：unknown + 电影整片 → 仍识别 movie（回归，不被日期规则误吞）', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([mediaMessage('m-1', '你好星期六 2160p', '你好星期六.mp4')]),
    );
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.inferredMediaType, 'movie');
    assert.equal(result.matchedEpisodes, 1);
    assert.equal(result.movieHints.length, 1);
  } finally {
    await scene.close();
  }
});

test('bind：unknown 同时有 tv 集号与纯日期 → tv 优先', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([
        mediaMessage('t-1', '你好星期六 第1集 2160p', 'ep01.mp4'),
        mediaMessage('d-24', '《你好星期六》2026.10.24-期 #4k', '你好2026.10.24-期.mp4'),
      ]),
    );
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.inferredMediaType, 'tv', 'tv 命中优先，日期资源不改变自动顺序');
    assert.deepEqual(result.matched.map((item) => item.episode), [1]);
  } finally {
    await scene.close();
  }
});

test('bind：显式 tv + 只有纯日期资源 → no_match（显式类型不回落 variety）', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([
        mediaMessage('d-24', '《你好星期六》2026.10.24-期 #4k', '你好2026.10.24-期.mp4'),
      ]),
    );
    const result = await bindSourceForDrama(bindInput({ mediaType: 'tv' }));
    assert.equal(result.status, 'no_match');
    assert.equal(result.inferredMediaType, null);
  } finally {
    await scene.close();
  }
});

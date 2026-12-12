/**
 * VS03 (catalog) tests: Chinese/SxxEyy episode parsing, rule matching, candidate
 * preview (跨页, idempotent, never creates downloads), confirm/reject, coverage,
 * episode/media aggregation and delete guards.
 *
 * Run: node --test server/test/03-catalog.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestApp,
  seedTelegramFixtures,
  type MockAttachmentSpec,
  type MockMessageSpec,
  type TelemetryFixtureSpec,
  type TestApp,
} from '../src/testing/harness.ts';
import { all, get, run } from '../src/db/index.ts';
import { nowIso, sleep } from '../src/lib/util.ts';
import {
  compactText,
  matchMessage,
  parseEpisode,
  parseEpisodeRange,
  parseQualities,
  parseSeason,
  type MatchContext,
  type MatchDecision,
  type MatchMessageInput,
  type MatchRules,
} from '../src/services/matcher.ts';
import type {
  CandidateDTO,
  DramaDTO,
  EpisodeDTO,
  PreviewResult,
  SubscriptionDTO,
} from '../src/services/catalog.ts';
import { computeCoverage, type CoverageDTO } from '../src/services/coverage.ts';
import { updateSettings } from '../src/services/settings.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const CHANNEL_KEY = 'dramachannel';
const DRAMA_TITLE = '庆余年';
const TOTAL_EPISODES = 25;

function attachment(key: string): { attachmentKey: string; fileName: string } {
  return { attachmentKey: key, fileName: `${key}.mp4` };
}

function message(messageKey: string, text: string, keys: string[]): MockMessageSpec {
  return { messageKey, text, attachments: keys.map(attachment) };
}

function sizedAttachment(key: string, sizeBytes: number): MockAttachmentSpec {
  return { attachmentKey: key, fileName: `${key}.mp4`, sizeBytes };
}

/**
 * 25 messages / 25 attachments, spanning 3 pages at limit=10:
 * matched 22, needs_review 1 (合集), excluded 2 (排除词 / 其它剧).
 */
function mainFixtures(): TelemetryFixtureSpec {
  const items: MockMessageSpec[] = [
    message('m001', '庆余年 第二季 第01集 2160p 国语 中字', ['v001']),
    message('m002', '庆余年 第二季 第02集 1080p', ['v002']),
    message('m003', '庆余年 第二季 第 3 集 4K', ['v003']),
    message('m004', '庆余年 第二季 第四集', ['v004']),
    message('m005', '庆余年 第二季 第05集 预告 1080p', ['v005']),
    message('m006', '庆余年 第二季 全集 1080p 第06-12集', ['v006']),
    message('m007', '其它剧集 第一集 1080p', ['v007']),
    message('m008', '庆余年 第二季 第08集 1080p', ['v008']),
    message('m009', '庆余年 第二季 第09集 2160p', ['v009']),
    message('m010', '庆余年 第二季 第10集 1080p 双版本', ['v010a', 'v010b']),
    message('m011', '庆余年 第二季 更新至第10集', []),
  ];
  for (let episode = 12; episode <= 24; episode += 1) {
    const key = `v${String(episode).padStart(3, '0')}`;
    const quality = episode === 12 ? '720p' : '1080p';
    items.push(
      message(
        `m${String(episode).padStart(3, '0')}`,
        `庆余年 第二季 第${episode}集 ${quality}`,
        [key],
      ),
    );
  }
  items.push(message('m025', '庆余年 第三季 第01集 1080p', ['v025']));
  return {
    channels: [{ channelKey: CHANNEL_KEY, title: '测试追剧频道', username: '@dramachannel' }],
    messages: { [CHANNEL_KEY]: items },
  };
}

function crimeFixtures(): TelemetryFixtureSpec {
  return {
    channels: [{ channelKey: 'crimedrama', title: '犯罪现场频道', username: '@crimedrama' }],
    messages: {
      crimedrama: [
        message('c001', '犯罪现场 第01集 1080p 国语', ['crime01']),
      ],
    },
  };
}

/* ------------------------------------------------------------------ */
/* harness helpers                                                    */
/* ------------------------------------------------------------------ */

interface CatalogHarness {
  t: TestApp;
  dramaId: number;
  sourceId: number;
  subscriptionId: number;
  channelKey: string;
}

interface SetupOptions {
  fixtures?: TelemetryFixtureSpec;
  channelKey?: string;
  title?: string;
  aliases?: string[];
  totalEpisodes?: number | null;
  rules?: Record<string, unknown>;
  subscription?: boolean;
  telegram?: boolean;
  extraDramas?: { title: string; year?: number | null; aliases?: string[] }[];
}

function insertSource(channelKey: string, title = '测试追剧频道'): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    channelKey,
    title,
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

function dbCount(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ total: number }>(sql, ...params);
  return row ? Number(row.total) : 0;
}

/** `/api/setup` intentionally does not set a session cookie, so log in explicitly. */
async function createAuthedApp(
  options: Parameters<typeof createTestApp>[0] = {},
): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, ...options });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

async function setupCatalog(options: SetupOptions = {}): Promise<CatalogHarness> {
  const fixtures = options.fixtures ?? mainFixtures();
  const t = await createAuthedApp({ telegramReady: options.telegram !== false });
  // Preview shares the scan's global size floor. The synthetic fixtures are a
  // few KB, so the shipped 500 MB default would exclude every message; disable
  // the floor here and let the dedicated floor test switch it back on.
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, fixtures);
  try {
    const channelKey = options.channelKey ?? Object.keys(fixtures.messages)[0] ?? CHANNEL_KEY;
    const sourceId = insertSource(channelKey);
    for (const extra of options.extraDramas ?? []) {
      const created = await t.client.post('/api/dramas', {
        title: extra.title,
        year: extra.year ?? null,
        aliases: extra.aliases ?? [],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
    }
    const created = await t.client.post('/api/dramas', {
      title: options.title ?? DRAMA_TITLE,
      aliases: options.aliases ?? ['庆余年第二季'],
      totalEpisodes: options.totalEpisodes === undefined ? TOTAL_EPISODES : options.totalEpisodes,
      status: 'watching',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;
    let subscriptionId = 0;
    if (options.subscription !== false) {
      const saved = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
        sourceId,
        include: [],
        exclude: ['预告'],
        startEpisode: 1,
        scheduleIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
        enabled: false,
        ...options.rules,
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      subscriptionId = (saved.body as { subscription: SubscriptionDTO }).subscription.id;
    }
    return { t, dramaId, sourceId, subscriptionId, channelKey };
  } catch (error) {
    await t.close();
    throw error;
  }
}

async function preview(
  harness: CatalogHarness,
  body: Record<string, unknown> = {},
): Promise<PreviewResult> {
  const response = await harness.t.client.post(`/api/dramas/${harness.dramaId}/preview`, body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as PreviewResult;
}

function candidateKey(candidate: CandidateDTO): string {
  return `${candidate.messageKey}:${candidate.attachmentKey}`;
}

function findCandidate(
  candidates: CandidateDTO[],
  messageKey: string,
  attachmentKey?: string,
): CandidateDTO {
  const found = candidates.find(
    (candidate) =>
      candidate.messageKey === messageKey &&
      (attachmentKey === undefined || candidate.attachmentKey === attachmentKey),
  );
  assert.ok(found, `缺少候选 ${messageKey}${attachmentKey ? `:${attachmentKey}` : ''}`);
  return found;
}

function verdictCount(candidates: CandidateDTO[], verdict: string): number {
  return candidates.filter((candidate) => candidate.verdict === verdict).length;
}

function saveSubscription(
  harness: CatalogHarness,
  rules: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return harness.t.client.put(`/api/dramas/${harness.dramaId}/subscription`, {
    sourceId: harness.sourceId,
    include: [],
    exclude: ['预告'],
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: false,
    ...rules,
  });
}

interface DetailResponse {
  id: number;
  title: string;
  seasons: { number: number; episodeCount: number }[];
  episodes: EpisodeDTO[];
  subscription: SubscriptionDTO | null;
  candidates: CandidateDTO[];
  /** 页元数据：不 include 时为 0/false，字段始终存在（加法契约）。 */
  candidatesTotal: number;
  candidatesTruncated: boolean;
  coverage: CoverageDTO;
}

/** `GET /api/dramas/:id` with an explicit query; the 200 is part of the contract. */
async function fetchDetail(
  t: TestApp,
  dramaId: number,
  query = '',
): Promise<DetailResponse> {
  const response = await t.client.get(`/api/dramas/${dramaId}${query}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DetailResponse;
}

/**
 * The detail **with** the candidate list. The list is opt-in since the endpoint
 * stopped embedding the whole subscription history (`?include=candidates`), so
 * the assertions that pin the list and its order ask for it explicitly.
 */
async function getDetail(harness: CatalogHarness): Promise<DetailResponse> {
  return fetchDetail(harness.t, harness.dramaId, '?include=candidates');
}

/**
 * The detail **as every page receives it**: no query at all.
 *
 * An "the candidates must be absent" assertion has to go through this helper.
 * Asking with `?include=candidates` makes such an assertion trivially true (the
 * request itself brings the list back), which is exactly the degenerate shape
 * this helper exists to prevent.
 */
async function getDetailDefault(t: TestApp, dramaId: number): Promise<DetailResponse> {
  return fetchDetail(t, dramaId);
}

/* ------------------------------------------------------------------ */
/* matcher unit tests (pure functions)                                */
/* ------------------------------------------------------------------ */

test('matcher 解析中英文集数（表驱动）', () => {
  const table: [string, number | null][] = [
    ['庆余年 第12集', 12],
    ['庆余年 第 12 集', 12],
    ['庆余年 第十二集', 12],
    ['庆余年 第二十集', 20],
    ['庆余年 第九十九集', 99],
    ['庆余年 EP12', 12],
    ['庆余年 E12', 12],
    ['庆余年 S02E03', 3],
    ['庆余年 02x03', 3],
    ['庆余年 Episode 7', 7],
    ['庆余年 第3集', 3],
    ['庆余年 第１２集', 12],
    ['庆余年 只有花絮', null],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseEpisode(text), expected, `parseEpisode(${text})`);
  }
});

test('matcher 解析季号/画质并归一化全角', () => {
  assert.equal(parseSeason('庆余年 第2季'), 2);
  assert.equal(parseSeason('庆余年 第二季'), 2);
  assert.equal(parseSeason('庆余年 第一季'), 1);
  assert.equal(parseSeason('庆余年 S02'), 2);
  assert.equal(parseSeason('庆余年 Season 2'), 2);
  assert.equal(parseSeason('庆余年 第12集'), null);

  assert.deepEqual(parseQualities('庆余年 2160p'), ['2160p']);
  assert.deepEqual(parseQualities('庆余年 4K'), ['2160p']);
  assert.deepEqual(parseQualities('庆余年 ４Ｋ'), ['2160p']);
  assert.deepEqual(parseQualities('庆余年 1080p WEB-DL'), ['1080p']);
  assert.deepEqual(parseQualities('庆余年 720p'), ['720p']);
  assert.deepEqual(parseQualities('庆余年 480p'), ['480p']);
  assert.deepEqual(parseQualities('庆余年 1080p HDR 2160p'), ['1080p', '2160p']);

  assert.deepEqual(parseEpisodeRange('庆余年 第06-12集'), { from: 6, to: 12 });
  assert.deepEqual(parseEpisodeRange('庆余年 全12集'), { from: 1, to: 12 });
  assert.deepEqual(parseEpisodeRange('庆余年 EP01-EP12'), { from: 1, to: 12 });
  assert.equal(parseEpisodeRange('庆余年 第1集'), null);

  // 全角 + 空格/标点归一化后按剧名/关键词包含匹配。
  assert.equal(compactText('《庆余年》 第二季'), '庆余年第二季');
  assert.equal(compactText('ＥＰ１２　４Ｋ'), 'ep124k');
});

function matchContext(
  rules: Partial<MatchRules> = {},
  overrides: Partial<MatchContext> = {},
): MatchContext {
  return {
    dramaTitle: DRAMA_TITLE,
    aliases: ['庆余年第二季'],
    rules: {
      include: [],
      exclude: [],
      qualityPref: null,
      startEpisode: null,
      totalEpisodes: null,
      ...rules,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    ...overrides,
  };
}

function matchInput(
  text: string,
  options: { fileName?: string; sizeBytes?: number | null } = {},
): MatchMessageInput {
  const attachmentInput = {
    attachmentKey: 'att-1',
    fileName: options.fileName ?? 'v.mp4',
    sizeBytes: options.sizeBytes === undefined ? 2048 : options.sizeBytes,
  };
  return {
    messageKey: 'm-1',
    link: 'https://t.me/dramachannel/1',
    text,
    attachments: [attachmentInput],
  };
}

function decide(
  context: MatchContext,
  text: string,
  options: { fileName?: string; sizeBytes?: number | null } = {},
): MatchDecision {
  const input = matchInput(text, options);
  const attachmentInput = input.attachments[0];
  assert.ok(attachmentInput);
  return matchMessage(context, input, attachmentInput);
}

test('matcher 判定 matched / needs_review / excluded 且理由可解释', () => {
  // matched：季/集/画质齐全。
  const matched = decide(matchContext(), '庆余年 第二季 第12集 2160p');
  assert.equal(matched.verdict, 'matched');
  assert.equal(matched.seasonNumber, 2);
  assert.equal(matched.episodeNumber, 12);
  assert.equal(matched.quality, '2160p');
  assert.ok(matched.reason.includes('庆余年'));
  assert.ok(matched.reason.includes('第 2 季第 12 集'));

  // 无季号且剧集单季 → 缺省 season=1。
  const defaultSeason = decide(matchContext(), '庆余年 第07集 1080p');
  assert.equal(defaultSeason.verdict, 'matched');
  assert.equal(defaultSeason.seasonNumber, 1);

  // 排除词优先。
  const excluded = decide(matchContext({ exclude: ['预告'] }), '庆余年 第二季 第05集 预告 1080p');
  assert.equal(excluded.verdict, 'excluded');
  assert.ok(excluded.reason.includes('预告'));

  // 包含词不命中。
  const includeMiss = decide(matchContext({ include: ['国语'] }), '庆余年 第二季 第05集 1080p');
  assert.equal(includeMiss.verdict, 'excluded');
  assert.ok(includeMiss.reason.includes('包含词'));

  // 剧名不匹配。
  const titleMiss = decide(matchContext(), '其它剧集 第一集 1080p');
  assert.equal(titleMiss.verdict, 'excluded');
  assert.ok(titleMiss.reason.includes('剧名'));

  // 同名不同剧：消息同时命中库里另一部剧。
  const sameTitle = decide(
    matchContext({}, { otherDramaTitles: ['庆余年'] }),
    '庆余年 第二季 第12集 1080p',
  );
  assert.equal(sameTitle.verdict, 'needs_review');
  assert.ok(sameTitle.reason.includes('同名'));

  // 集合附件（集数区间 / 大体积）。
  const range = decide(matchContext(), '庆余年 第二季 第06-12集 1080p');
  assert.equal(range.verdict, 'needs_review');
  assert.ok(range.reason.includes('集合'));
  assert.deepEqual(range.parsed.episodeRange, { from: 6, to: 12 });
  const bigPack = decide(matchContext(), '庆余年 第二季 第12集 1080p', {
    sizeBytes: 5 * 1024 * 1024 * 1024,
  });
  assert.equal(bigPack.verdict, 'needs_review');
  assert.ok(bigPack.reason.includes('集合'));

  // 季号未知（多季剧但消息未标注）与未收录季。
  const seasonUnknown = decide(matchContext({}, { knownSeasons: [1, 2] }), '庆余年 第05集 1080p');
  assert.equal(seasonUnknown.verdict, 'needs_review');
  assert.ok(seasonUnknown.reason.includes('季号'));
  const seasonMissing = decide(matchContext({}, { knownSeasons: [2] }), '庆余年 第三季 第01集 1080p');
  assert.equal(seasonMissing.verdict, 'needs_review');
  assert.ok(seasonMissing.reason.includes('第 3 季'));

  // 起始集 / 总集数。
  const beforeStart = decide(matchContext({ startEpisode: 5 }), '庆余年 第二季 第03集 1080p');
  assert.equal(beforeStart.verdict, 'excluded');
  assert.ok(beforeStart.reason.includes('起始集'));
  const overTotal = decide(matchContext({ totalEpisodes: 10 }), '庆余年 第二季 第11集 1080p');
  assert.equal(overTotal.verdict, 'excluded');
  assert.ok(overTotal.reason.includes('总集数'));

  // 画质偏好是上限 + 降级顺序：低于偏好仍匹配并注明降级，未标注待核对，
  // 高于上限排除，正文/文件名冲突待核对。
  const qualityDowngrade = decide(
    matchContext({ qualityPref: '2160p' }),
    '庆余年 第二季 第12集 1080p',
  );
  assert.equal(qualityDowngrade.verdict, 'matched');
  assert.equal(qualityDowngrade.quality, '1080p');
  assert.ok(qualityDowngrade.reason.includes('1080p'));
  assert.ok(qualityDowngrade.reason.includes('2160p'));
  assert.ok(qualityDowngrade.reason.includes('低于偏好') || qualityDowngrade.reason.includes('降级'));
  const qualityAboveCeiling = decide(
    matchContext({ qualityPref: '1080p' }),
    '庆余年 第二季 第12集 2160p',
  );
  assert.equal(qualityAboveCeiling.verdict, 'excluded');
  assert.ok(qualityAboveCeiling.reason.includes('高于画质偏好上限'));
  const qualityUnknown = decide(matchContext({ qualityPref: '2160p' }), '庆余年 第二季 第12集');
  assert.equal(qualityUnknown.verdict, 'needs_review');
  assert.ok(qualityUnknown.reason.includes('未标注画质'));
  const qualityConflict = decide(matchContext(), '庆余年 第二季 第12集 2160p', {
    fileName: 'qingyu-1080p.mp4',
  });
  assert.equal(qualityConflict.verdict, 'needs_review');
  assert.ok(qualityConflict.reason.includes('冲突'));

  // 正文集数与文件名集数不一致。
  const episodeConflict = decide(matchContext(), '庆余年 第二季 第12集 1080p', {
    fileName: 'QingYu-S02E05.mp4',
  });
  assert.equal(episodeConflict.verdict, 'needs_review');
  assert.ok(episodeConflict.reason.includes('不一致'));
});

test('matcher 最小体积下限：小于下限排除，下限为 0/未知体积不排除', () => {
  const text = '庆余年 第二季 第12集 2160p';
  const smallSize = 256 * 1024;
  const floor = 1024 * 1024;

  // 正下限 + 小附件 → 直接排除，理由说明最小体积限制。
  const belowFloor = decide(matchContext({}, { minFileSizeBytes: floor }), text, {
    sizeBytes: smallSize,
  });
  assert.equal(belowFloor.verdict, 'excluded');
  assert.ok(
    belowFloor.reason.includes('最小下载限制') || belowFloor.reason.includes('体积'),
    belowFloor.reason,
  );

  // 下限为 0 → 不因体积排除，走正常匹配。
  const noFloor = decide(matchContext({}, { minFileSizeBytes: 0 }), text, {
    sizeBytes: smallSize,
  });
  assert.equal(noFloor.verdict, 'matched');
  assert.equal(noFloor.episodeNumber, 12);

  // 下限未设置（undefined）→ 同样不因体积排除。
  const unsetFloor = decide(matchContext(), text, { sizeBytes: smallSize });
  assert.equal(unsetFloor.verdict, 'matched');

  // 未知体积 + 正下限 → 不猜测，不因体积排除。
  const unknownSize = decide(matchContext({}, { minFileSizeBytes: floor }), text, {
    sizeBytes: null,
  });
  assert.equal(unknownSize.verdict, 'matched');
});

/* ------------------------------------------------------------------ */
/* dramas CRUD                                                        */
/* ------------------------------------------------------------------ */

test('建剧校验、列表过滤与 PATCH', async () => {
  const t = await createAuthedApp();
  try {
    const missingTitle = await t.client.post('/api/dramas', {});
    assert.equal(missingTitle.status, 400);
    const badYear = await t.client.post('/api/dramas', { title: '测试', year: 1800 });
    assert.equal(badYear.status, 400);
    const badStatus = await t.client.post('/api/dramas', { title: '测试', status: 'bogus' });
    assert.equal(badStatus.status, 400);

    const created = await t.client.post('/api/dramas', {
      title: '漫长的季节',
      aliases: ['The Long Season', '漫长季节'],
      year: 2023,
      totalEpisodes: 12,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const drama = (created.body as { drama: DramaDTO }).drama;
    assert.equal(drama.title, '漫长的季节');
    assert.deepEqual(drama.aliases, ['The Long Season', '漫长季节']);
    assert.equal(drama.year, 2023);
    assert.equal(drama.totalEpisodes, 12);
    assert.equal(drama.status, 'watching');

    const second = await t.client.post('/api/dramas', { title: '隐秘的角落', status: 'completed' });
    assert.equal(second.status, 201);

    const list = await t.client.get('/api/dramas');
    assert.equal(list.status, 200);
    assert.equal((list.body as { dramas: DramaDTO[] }).dramas.length, 2);

    const search = await t.client.get('/api/dramas?q=%E6%BC%AB%E9%95%BF');
    const searchDramas = (search.body as { dramas: DramaDTO[] }).dramas;
    assert.equal(searchDramas.length, 1);
    assert.equal(searchDramas[0]?.title, '漫长的季节');

    const byStatus = await t.client.get('/api/dramas?status=completed');
    assert.equal((byStatus.body as { dramas: DramaDTO[] }).dramas.length, 1);

    const invalidFilter = await t.client.get('/api/dramas?status=bogus');
    assert.equal(invalidFilter.status, 400);

    const patched = await t.client.patch(`/api/dramas/${drama.id}`, {
      year: 2024,
      notes: '很好看',
      aliases: ['长长的季节'],
      status: 'paused',
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const patchedDrama = (patched.body as { drama: DramaDTO }).drama;
    assert.equal(patchedDrama.year, 2024);
    assert.equal(patchedDrama.notes, '很好看');
    assert.deepEqual(patchedDrama.aliases, ['长长的季节']);
    assert.equal(patchedDrama.status, 'paused');

    const missingPatch = await t.client.patch('/api/dramas/99999', { notes: 'x' });
    assert.equal(missingPatch.status, 404);

    // 详情：无订阅时 subscription=null，coverage 依据总集数给出全部缺集。
    // 走**默认**请求（不带 `?include=`）：这条断言说的是"没人要列表时就没有列表"，
    // 用 include 帮手拿数据会让它恒真（帮手自己把列表要回来了）。
    const detailBody = await getDetailDefault(t, drama.id);
    assert.equal(detailBody.subscription, null);
    assert.deepEqual(detailBody.candidates, []);
    assert.equal(detailBody.coverage.total, 12);
    assert.equal(detailBody.coverage.totalKnown, true);
    // v2 已播边界语义变更：无任何候选/集数/媒体 → 边界=0，全部计入 upcoming。
    assert.equal(detailBody.coverage.knownAiredEpisode, 0);
    assert.equal(detailBody.coverage.missingTotal, 0);
    assert.equal(detailBody.coverage.upcomingCount, 12);
    assert.deepEqual(detailBody.coverage.upcoming[0], { season: 1, episode: 1 });
    assert.equal(detailBody.coverage.completedAutoDetected, false);

    // 上面那条 `candidates: []` 在这个 fixture 里是**恒真**的：该剧没有订阅，服务端
    // 无论"默认是否内嵌"都会返回空数组（`listCandidatesBySubscription(-1)` 也是空，
    // 而给这部还没有订阅的剧加订阅会撞上同一用例里 `subscription === null` 的断言）。
    // 所以这里补一个真有候选的场景，让"默认不内嵌"这件事可被证伪：同一部剧加上订阅
    // 和 1 条候选后，**默认**响应仍必须是 `[]`，只有 `?include=candidates` 才带出来。
    const teethSource = insertSource('detail-default-teeth');
    const teethSaved = await t.client.put(`/api/dramas/${drama.id}/subscription`, {
      sourceId: teethSource,
      include: [],
      exclude: [],
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: false,
    });
    assert.equal(teethSaved.status, 200, JSON.stringify(teethSaved.body));
    const teethSubscriptionId = (teethSaved.body as { subscription: SubscriptionDTO }).subscription.id;
    const teethAt = nowIso();
    run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, 'detail-default-1', 'https://t.me/detail-default/1',
               '漫长的季节 第1集', 'detail-default-1', 'detail-default-1.mp4',
               'matched', '匹配成功', 'auto', 1, 1, ?, ?)`,
      teethSubscriptionId,
      teethSource,
      drama.id,
      teethAt,
      teethAt,
    );

    const withCandidatesDefault = await getDetailDefault(t, drama.id);
    assert.deepEqual(
      withCandidatesDefault.candidates,
      [],
      '默认详情不得内嵌候选（即使这部剧已经有候选）',
    );
    const withCandidatesIncluded = await fetchDetail(t, drama.id, '?include=candidates');
    assert.equal(withCandidatesIncluded.candidates.length, 1, '显式 include 才带出候选');
    assert.equal(withCandidatesIncluded.candidates[0]?.episode, 1);
    assert.deepEqual(withCandidatesIncluded.candidates[0]?.verdict, 'matched');
    // 默认与 include 只允许差在候选列表本身和它的两个页元数据上
    // （`candidatesTotal`/`candidatesTruncated`：不 include 时是 0/false，
    //   include 时是真实的 total/截断标记 —— 这是设计，不是漂移）。
    assert.deepEqual(
      { ...withCandidatesDefault, candidates: null, candidatesTotal: null, candidatesTruncated: null },
      { ...withCandidatesIncluded, candidates: null, candidatesTotal: null, candidatesTruncated: null },
      '默认响应除候选列表（及其页元数据）外必须与 include 响应一致',
    );
    // 页元数据本身也钉住：默认 0 条、include 1 条且未截断。
    assert.equal(withCandidatesDefault.candidatesTotal, 0);
    assert.equal(withCandidatesDefault.candidatesTruncated, false);
    assert.equal(withCandidatesIncluded.candidatesTotal, 1);
    assert.equal(withCandidatesIncluded.candidatesTruncated, false);

    const deleted = await t.client.del(`/api/dramas/${drama.id}`);
    assert.equal(deleted.status, 204);
    const gone = await t.client.get(`/api/dramas/${drama.id}`);
    assert.equal(gone.status, 404);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* subscription rule draft                                             */
/* ------------------------------------------------------------------ */

test('订阅规则保存、校验与 rule_version 递增', async () => {
  const harness = await setupCatalog({ subscription: false });
  const { t, dramaId, sourceId } = harness;
  try {
    const noSource = await t.client.put(`/api/dramas/${dramaId}/subscription`, {});
    assert.equal(noSource.status, 400);

    const unknownSource = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId: 99999,
    });
    assert.equal(unknownSource.status, 422);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM subscriptions WHERE drama_id = ?', dramaId), 0);

    const badQuality = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      qualityPref: '8K',
    });
    assert.equal(badQuality.status, 400);
    const badTimezone = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      timezone: 'Mars/Base',
    });
    assert.equal(badTimezone.status, 400);
    const badInterval = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      scheduleIntervalSeconds: 10,
    });
    assert.equal(badInterval.status, 400);
    const badStart = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      startEpisode: 0,
    });
    assert.equal(badStart.status, 400);

    const rules = {
      sourceId,
      include: ['国语'],
      exclude: ['预告'],
      qualityPref: '2160p',
      startEpisode: 3,
      scheduleIntervalSeconds: 7200,
      timezone: 'Asia/Shanghai',
      enabled: true,
    };
    const saved = await t.client.put(`/api/dramas/${dramaId}/subscription`, rules);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const subscription = (saved.body as { subscription: SubscriptionDTO }).subscription;
    assert.deepEqual(subscription.include, ['国语']);
    assert.deepEqual(subscription.exclude, ['预告']);
    assert.equal(subscription.qualityPref, '2160p');
    assert.equal(subscription.startEpisode, 3);
    assert.equal(subscription.scheduleIntervalSeconds, 7200);
    assert.equal(subscription.enabled, true);
    assert.equal(subscription.ruleVersion, 1);
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM subscriptions WHERE drama_id = ?', dramaId),
      1,
      '一部剧只保留一条订阅规则',
    );

    const resaved = await t.client.put(`/api/dramas/${dramaId}/subscription`, rules);
    assert.equal(resaved.status, 200);
    assert.equal(
      (resaved.body as { subscription: SubscriptionDTO }).subscription.ruleVersion,
      1,
      '规则未变不递增版本',
    );

    const changed = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      ...rules,
      exclude: ['预告', '花絮'],
    });
    assert.equal(changed.status, 200);
    const changedSubscription = (changed.body as { subscription: SubscriptionDTO }).subscription;
    assert.equal(changedSubscription.ruleVersion, 2);
    assert.deepEqual(changedSubscription.exclude, ['预告', '花絮']);
    assert.equal(
      dbCount(
        'SELECT COUNT(*) AS total FROM subscription_revisions WHERE subscription_id = ?',
        changedSubscription.id,
      ),
      2,
    );
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* preview                                                            */
/* ------------------------------------------------------------------ */

test('预览跨页生成候选、理由可解释且绝不创建下载任务', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 10 });
    assert.equal(result.scanned.pages, 3);
    assert.equal(result.scanned.messages, 25);
    assert.equal(result.scanned.cursor, null);
    assert.equal(typeof result.buildFingerprint, 'string');
    assert.equal(result.buildFingerprint?.length, 16);

    const candidates = result.candidates;
    assert.equal(candidates.length, 25);
    assert.equal(new Set(candidates.map(candidateKey)).size, 25, '候选身份唯一');
    assert.equal(verdictCount(candidates, 'matched'), 22);
    assert.equal(verdictCount(candidates, 'needs_review'), 1);
    assert.equal(verdictCount(candidates, 'excluded'), 2);

    // 无附件的消息不产生候选；一条消息两个附件产生两条候选。
    assert.equal(candidates.filter((candidate) => candidate.messageKey === 'm011').length, 0);
    assert.equal(candidates.filter((candidate) => candidate.messageKey === 'm010').length, 2);

    // 解析结果与理由。
    const matched = findCandidate(candidates, 'm001');
    assert.equal(matched.verdict, 'matched');
    assert.equal(matched.season, 2);
    assert.equal(matched.episode, 1);
    assert.equal(matched.quality, '2160p');
    assert.equal(matched.reviewState, 'auto');
    assert.ok((matched.reason ?? '').includes('命中'));
    assert.equal(matched.messageLink, 'https://t.me/dramachannel/m001');

    const pack = findCandidate(candidates, 'm006');
    assert.equal(pack.verdict, 'needs_review');
    assert.equal(pack.reviewState, 'needs_review');
    assert.ok((pack.reason ?? '').includes('集合'));
    assert.deepEqual(pack.parsed?.episodeRange, { from: 6, to: 12 });

    const excludedByWord = findCandidate(candidates, 'm005');
    assert.equal(excludedByWord.verdict, 'excluded');
    assert.ok((excludedByWord.reason ?? '').includes('预告'));

    const excludedByTitle = findCandidate(candidates, 'm007');
    assert.equal(excludedByTitle.verdict, 'excluded');
    assert.ok((excludedByTitle.reason ?? '').includes('剧名'));

    assert.ok(candidates.every((candidate) => (candidate.reason ?? '').length > 0));
    assert.ok(
      candidates.every((candidate) => (candidate.messageLink ?? '').startsWith('https://t.me/')),
    );

    // 预览绝不产生下载任务，也不创建 episodes。
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM download_tasks'), 0);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM episodes WHERE drama_id = ?', dramaId), 0);
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM candidates WHERE drama_id = ?', dramaId),
      25,
    );

    // 带 cursor 的续页：从第 11 条开始，limit=5 → 3 页 15 条消息。
    const resumed = await preview(harness, { limit: 5, cursor: '10' });
    assert.equal(resumed.scanned.pages, 3);
    assert.equal(resumed.scanned.messages, 15);
    assert.equal(resumed.candidates.length, 25);
  } finally {
    await t.close();
  }
});

test('重复预览幂等（UNIQUE 不重复、updated_at 更新、规则变化只改判定）', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    const first = await preview(harness, { limit: 10 });
    const firstById = new Map(first.candidates.map((candidate) => [candidate.id, candidate]));
    const firstIds = [...firstById.keys()].sort((left, right) => left - right);

    await sleep(25);
    const second = await preview(harness, { limit: 10 });
    assert.equal(second.candidates.length, 25);
    assert.deepEqual(
      second.candidates.map((candidate) => candidate.id).sort((left, right) => left - right),
      firstIds,
      '重复预览复用同一批候选行',
    );
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM candidates'), 25);
    for (const candidate of second.candidates) {
      const before = firstById.get(candidate.id);
      assert.ok(before);
      assert.ok(
        candidate.updatedAt >= before.updatedAt,
        `updated_at 应更新：${candidate.id} ${candidate.updatedAt} < ${before.updatedAt}`,
      );
    }
    assert.ok(second.candidates.some((candidate) => candidate.updatedAt > (firstById.get(candidate.id)?.updatedAt ?? '')));

    // 改排除词后重跑：判定与理由变化，但候选行身份不变。
    const saved = await saveSubscription(harness, { exclude: ['预告', '全集'] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const third = await preview(harness, { limit: 10 });
    assert.equal(third.candidates.length, 25);
    const pack = findCandidate(third.candidates, 'm006');
    assert.equal(pack.verdict, 'excluded');
    assert.ok((pack.reason ?? '').includes('全集'));
    assert.deepEqual(
      third.candidates.map((candidate) => candidate.id).sort((left, right) => left - right),
      firstIds,
    );
    assert.equal(findCandidate(third.candidates, 'm001').verdict, 'matched');
  } finally {
    await t.close();
  }
});

test('包含词生效：修改规则后候选判定随之变化', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    const saved = await saveSubscription(harness, { include: ['国语'] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const result = await preview(harness, { limit: 50 });
    assert.equal(result.candidates.length, 25);
    assert.equal(verdictCount(result.candidates, 'matched'), 1);
    assert.equal(verdictCount(result.candidates, 'excluded'), 24);
    assert.equal(findCandidate(result.candidates, 'm001').verdict, 'matched');
    const m002 = findCandidate(result.candidates, 'm002');
    assert.equal(m002.verdict, 'excluded');
    assert.ok((m002.reason ?? '').includes('包含词'));

    // 清空包含词后恢复。
    const cleared = await saveSubscription(harness, { include: [] });
    assert.equal(cleared.status, 200);
    const restored = await preview(harness, { limit: 50 });
    assert.equal(verdictCount(restored.candidates, 'matched'), 22);
    assert.equal(verdictCount(restored.candidates, 'needs_review'), 1);
    assert.equal(verdictCount(restored.candidates, 'excluded'), 2);
  } finally {
    await t.close();
  }
});

test('画质偏好：低于偏好按降级匹配、未标注待核对', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    const saved = await saveSubscription(harness, { qualityPref: '2160p' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const result = await preview(harness, { limit: 50 });

    assert.equal(findCandidate(result.candidates, 'm001').verdict, 'matched'); // 2160p
    assert.equal(findCandidate(result.candidates, 'm003').verdict, 'matched'); // 4K
    assert.equal(findCandidate(result.candidates, 'm009').verdict, 'matched'); // 2160p

    const low1080 = findCandidate(result.candidates, 'm002');
    assert.equal(low1080.verdict, 'matched');
    assert.ok((low1080.reason ?? '').includes('1080p'));
    assert.ok((low1080.reason ?? '').includes('2160p'));
    assert.ok(
      (low1080.reason ?? '').includes('低于偏好') || (low1080.reason ?? '').includes('降级'),
    );

    const low720 = findCandidate(result.candidates, 'm012');
    assert.equal(low720.verdict, 'matched');
    assert.ok((low720.reason ?? '').includes('720p'));
    assert.ok((low720.reason ?? '').includes('2160p'));

    const unknownQuality = findCandidate(result.candidates, 'm004');
    assert.equal(unknownQuality.verdict, 'needs_review');
    assert.ok((unknownQuality.reason ?? '').includes('未标注画质'));

    assert.equal(verdictCount(result.candidates, 'matched'), 21);
    assert.equal(verdictCount(result.candidates, 'needs_review'), 2);
    assert.equal(verdictCount(result.candidates, 'excluded'), 2);
  } finally {
    await t.close();
  }
});

test('同名不同剧要求人工确认而不是自动命中', async () => {
  const harness = await setupCatalog({
    fixtures: crimeFixtures(),
    channelKey: 'crimedrama',
    title: '犯罪现场',
    aliases: [],
    totalEpisodes: 12,
    extraDramas: [{ title: '犯罪现场', year: 2021 }],
  });
  try {
    const result = await preview(harness);
    assert.equal(result.candidates.length, 1);
    const candidate = findCandidate(result.candidates, 'c001');
    assert.equal(candidate.verdict, 'needs_review');
    assert.equal(candidate.reviewState, 'needs_review');
    assert.ok((candidate.reason ?? '').includes('同名'));
    assert.equal(verdictCount(result.candidates, 'matched'), 0);
  } finally {
    await harness.t.close();
  }
});

test('预览应用与扫描相同的体积下限：低于下限 excluded，高于下限 matched', async () => {
  const harness = await setupCatalog({
    fixtures: {
      channels: [{ channelKey: CHANNEL_KEY, title: '测试追剧频道', username: '@dramachannel' }],
      messages: {
        [CHANNEL_KEY]: [
          {
            messageKey: 'f001',
            text: '庆余年 第二季 第01集 1080p',
            attachments: [sizedAttachment('tiny', 4096)],
          },
          {
            messageKey: 'f002',
            text: '庆余年 第二季 第02集 1080p',
            attachments: [sizedAttachment('full', 2 * 1024 * 1024)],
          },
        ],
      },
    },
  });
  try {
    // setupCatalog disables the floor so the tiny fixtures stay visible; switch
    // it back on here to prove preview reads the same floor as the scan.
    updateSettings({ minDownloadSizeMb: 1 });
    const result = await preview(harness);
    const belowFloor = findCandidate(result.candidates, 'f001');
    assert.equal(belowFloor.verdict, 'excluded');
    assert.ok((belowFloor.reason ?? '').includes('最小下载限制'), belowFloor.reason ?? '');
    const aboveFloor = findCandidate(result.candidates, 'f002');
    assert.equal(aboveFloor.verdict, 'matched');
    assert.equal(verdictCount(result.candidates, 'matched'), 1);
    assert.equal(verdictCount(result.candidates, 'excluded'), 1);
  } finally {
    await harness.t.close();
  }
});

test('预览按综艺日期命名匹配（mediaType 与扫描一致）', async () => {
  const harness = await setupCatalog({
    fixtures: {
      channels: [{ channelKey: CHANNEL_KEY, title: '测试追剧频道', username: '@dramachannel' }],
      messages: {
        [CHANNEL_KEY]: [
          message('d001', '《你好星期六》2026.10.24-期 #4k', ['date01']),
        ],
      },
    },
    title: '你好星期六',
    aliases: [],
    totalEpisodes: null,
  });
  try {
    // tv/unknown 不把日期当集号：预览先按 excluded 记录。
    const before = await preview(harness);
    assert.equal(findCandidate(before.candidates, 'd001').verdict, 'excluded');

    const patched = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      mediaType: 'variety',
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));

    const after = await preview(harness);
    const candidate = findCandidate(after.candidates, 'd001');
    assert.equal(candidate.verdict, 'matched');
    assert.ok((candidate.reason ?? '').includes('2026-10-24'), candidate.reason ?? '');
    assert.ok((candidate.reason ?? '').includes('期'), candidate.reason ?? '');
  } finally {
    await harness.t.close();
  }
});

test('其它剧只有别名重合时不误判同名不同剧（其它剧只看标题）', async () => {
  const harness = await setupCatalog({
    fixtures: {
      channels: [{ channelKey: CHANNEL_KEY, title: '测试追剧频道', username: '@dramachannel' }],
      messages: {
        [CHANNEL_KEY]: [message('a001', '庆余年 第二季 第01集 1080p', ['alias01'])],
      },
    },
    // 另一部剧的「别名」与本剧标题相同：扫描只看其它剧标题，预览必须一致。
    extraDramas: [{ title: '权力的游戏', year: 2011, aliases: ['庆余年'] }],
  });
  try {
    const result = await preview(harness);
    const candidate = findCandidate(result.candidates, 'a001');
    assert.equal(candidate.verdict, 'matched');
    assert.ok(!(candidate.reason ?? '').includes('同名'), candidate.reason ?? '');
    assert.equal(verdictCount(result.candidates, 'needs_review'), 0);
  } finally {
    await harness.t.close();
  }
});

test('跨季集与集合包标记 needs_review（确认季号后重跑）', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    const initial = await preview(harness, { limit: 50 });
    assert.equal(findCandidate(initial.candidates, 'm025').verdict, 'matched');
    const target = findCandidate(initial.candidates, 'm001');
    const confirmed = await t.client.post(`/api/candidates/${target.id}/confirm`, { episode: 1 });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal((confirmed.body as { episode: EpisodeDTO }).episode.season, 2);

    const afterConfirm = await preview(harness, { limit: 50 });
    const seasonThree = findCandidate(afterConfirm.candidates, 'm025');
    assert.equal(seasonThree.verdict, 'needs_review');
    assert.ok((seasonThree.reason ?? '').includes('第 3 季'));
    assert.equal(verdictCount(afterConfirm.candidates, 'matched'), 21);
    assert.equal(verdictCount(afterConfirm.candidates, 'needs_review'), 2);
    // 人工确认结果不会被重扫覆盖。
    const preserved = findCandidate(afterConfirm.candidates, 'm001');
    assert.equal(preserved.reviewState, 'confirmed');
    assert.equal(preserved.season, 2);
    assert.equal(preserved.episode, 1);
  } finally {
    await t.close();
  }
});

test('预览前置条件：缺订阅 409、Telegram 未授权 409 not_connected', async () => {
  const noSubscription = await setupCatalog({ subscription: false });
  try {
    const response = await noSubscription.t.client.post(
      `/api/dramas/${noSubscription.dramaId}/preview`,
      {},
    );
    assert.equal(response.status, 409);
  } finally {
    await noSubscription.t.close();
  }

  const notConnected = await setupCatalog({ telegram: false });
  try {
    const response = await notConnected.t.client.post(
      `/api/dramas/${notConnected.dramaId}/preview`,
      {},
    );
    assert.equal(response.status, 409);
    const body = response.body as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'not_connected');
    assert.ok(body.error.message.length > 0);
  } finally {
    await notConnected.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* confirm / reject                                                   */
/* ------------------------------------------------------------------ */

test('确认候选幂等创建 episode 与 season 行，非法参数被拒绝', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const candidate = findCandidate(result.candidates, 'm002');
    assert.equal(candidate.season, 2);
    assert.equal(candidate.episode, 2);

    const confirmed = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      episode: 2,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const body = confirmed.body as { candidate: CandidateDTO; episode: EpisodeDTO };
    assert.equal(body.candidate.reviewState, 'confirmed');
    assert.equal(body.candidate.season, 2);
    assert.equal(body.candidate.episode, 2);
    assert.equal(body.episode.season, 2);
    assert.equal(body.episode.episode, 2);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM episodes WHERE drama_id = ?', dramaId), 1);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM seasons WHERE drama_id = ?', dramaId), 1);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM seasons WHERE drama_id = ? AND number = 2', dramaId), 1);

    const again = await t.client.post(`/api/candidates/${candidate.id}/confirm`, { episode: 2 });
    assert.equal(again.status, 200);
    assert.equal((again.body as { episode: EpisodeDTO }).episode.id, body.episode.id);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM episodes WHERE drama_id = ?', dramaId), 1);

    // 人工修正季号 → 另一条 episode 行（同一候选被改派）。
    const override = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 1,
      episode: 1,
    });
    assert.equal(override.status, 200);
    assert.equal((override.body as { episode: EpisodeDTO }).episode.season, 1);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM episodes WHERE drama_id = ?', dramaId), 2);

    const badEpisode = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      episode: 0,
    });
    assert.equal(badEpisode.status, 400);
    const missingCandidate = await t.client.post('/api/candidates/999999/confirm', {
      episode: 1,
    });
    assert.equal(missingCandidate.status, 404);
  } finally {
    await t.close();
  }
});

/**
 * `quality` on confirm is the human correction of the matcher's guess — the
 * detail page's confirm sheet edits exactly this field besides 季/集. Contract:
 * absent keeps the stored value, `null`/`''` clears it, a canonical value
 * (incl. the `4K` input alias) overwrites it, anything else is a 400 that
 * confirms nothing.
 */
test('确认候选可修正画质（absent=保留 / null=清空 / 非法=400 且不确认）', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const candidate = findCandidate(result.candidates, 'm002');
    assert.equal(candidate.quality, '1080p', '前置：解析出的画质是 1080p');
    const storedQuality = (): string | null =>
      get<{ quality: string | null }>('SELECT quality FROM candidates WHERE id = ?', candidate.id)
        ?.quality ?? null;

    // 1) 带画质确认：响应与库都改成修正值。
    const corrected = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 2,
      episode: 2,
      quality: '480p',
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    const correctedBody = corrected.body as { candidate: CandidateDTO };
    assert.equal(correctedBody.candidate.quality, '480p');
    assert.equal(correctedBody.candidate.reviewState, 'confirmed');
    assert.equal(storedQuality(), '480p');

    // 2) 不带画质再确认（幂等）：不得抹掉人工修正值。
    const again = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 2,
      episode: 2,
    });
    assert.equal(again.status, 200);
    assert.equal((again.body as { candidate: CandidateDTO }).candidate.quality, '480p');
    assert.equal(storedQuality(), '480p');

    // 3) `4K` 是输入别名，落库为 2160p。
    const alias = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 2,
      episode: 2,
      quality: '4K',
    });
    assert.equal(alias.status, 200);
    assert.equal((alias.body as { candidate: CandidateDTO }).candidate.quality, '2160p');
    assert.equal(storedQuality(), '2160p');

    // 4) 非法画质：400，且候选行一个字节都不动（解析发生在确认之前）。
    const invalid = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 2,
      episode: 2,
      quality: '8K',
    });
    assert.equal(invalid.status, 400);
    assert.equal(storedQuality(), '2160p');
    assert.equal(
      dbCount("SELECT COUNT(*) AS total FROM candidates WHERE id = ? AND review_state = 'confirmed'", candidate.id),
      1,
    );

    // 5) 空串 = 清空画质。
    const cleared = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 2,
      episode: 2,
      quality: '',
    });
    assert.equal(cleared.status, 200);
    assert.equal((cleared.body as { candidate: CandidateDTO }).candidate.quality, null);
    assert.equal(storedQuality(), null);
  } finally {
    await t.close();
  }
});

test('排除候选后可按 reviewState 过滤列表', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const candidate = findCandidate(result.candidates, 'm008');

    const rejected = await t.client.post(`/api/candidates/${candidate.id}/reject`, {
      reason: '字幕组错误',
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    const body = (rejected.body as { candidate: CandidateDTO }).candidate;
    assert.equal(body.reviewState, 'rejected');
    assert.ok((body.reason ?? '').includes('字幕组错误'));

    const rejectedList = await t.client.get(
      `/api/dramas/${dramaId}/candidates?reviewState=rejected`,
    );
    assert.equal((rejectedList.body as { candidates: CandidateDTO[] }).candidates.length, 1);

    const confirmedList = await t.client.get(
      `/api/dramas/${dramaId}/candidates?reviewState=confirmed`,
    );
    assert.equal((confirmedList.body as { candidates: CandidateDTO[] }).candidates.length, 0);

    const allList = await t.client.get(`/api/dramas/${dramaId}/candidates`);
    assert.equal((allList.body as { candidates: CandidateDTO[] }).candidates.length, 25);

    const badFilter = await t.client.get(
      `/api/dramas/${dramaId}/candidates?reviewState=bogus`,
    );
    assert.equal(badFilter.status, 400);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* episodes / media aggregation                                       */
/* ------------------------------------------------------------------ */

test('集数列表通过 media_files 关联 hasMedia', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const first = findCandidate(result.candidates, 'm001');
    const second = findCandidate(result.candidates, 'm002');
    const confirmedFirst = await t.client.post(`/api/candidates/${first.id}/confirm`, {
      season: 1,
      episode: 1,
    });
    assert.equal(confirmedFirst.status, 200, JSON.stringify(confirmedFirst.body));
    const firstEpisode = (confirmedFirst.body as { episode: EpisodeDTO }).episode;
    const confirmedSecond = await t.client.post(`/api/candidates/${second.id}/confirm`, {
      season: 1,
      episode: 2,
    });
    assert.equal(confirmedSecond.status, 200);

    const now = nowIso();
    run(
      `INSERT INTO media_files (
         drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
         verify_state, archived_at, created_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, ?)`,
      dramaId,
      firstEpisode.id,
      '1080p',
      '/media/庆余年/S01E01.mp4',
      2112,
      'a'.repeat(64),
      now,
      now,
    );

    const episodesResponse = await t.client.get(`/api/dramas/${dramaId}/episodes`);
    assert.equal(episodesResponse.status, 200);
    const episodes = (episodesResponse.body as { episodes: EpisodeDTO[] }).episodes;
    assert.equal(episodes.length, 2);
    const withMedia = episodes[0];
    assert.ok(withMedia);
    assert.equal(withMedia.season, 1);
    assert.equal(withMedia.episode, 1);
    assert.equal(withMedia.hasMedia, true);
    assert.equal(typeof withMedia.mediaFileId, 'number');
    const withoutMedia = episodes[1];
    assert.ok(withoutMedia);
    assert.equal(withoutMedia.episode, 2);
    assert.equal(withoutMedia.hasMedia, false);
    assert.equal(withoutMedia.mediaFileId, null);
  } finally {
    await t.close();
  }
});

test('详情聚合季节/集数/订阅/候选/覆盖率，删除有媒体的剧默认保留磁盘文件', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const candidate = findCandidate(result.candidates, 'm001');
    const confirmed = await t.client.post(`/api/candidates/${candidate.id}/confirm`, { episode: 1 });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const episode = (confirmed.body as { episode: EpisodeDTO }).episode;

    const now = nowIso();
    run(
      `INSERT INTO media_files (
         drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
         verify_state, archived_at, created_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, ?)`,
      dramaId,
      episode.id,
      '2160p',
      '/media/庆余年/S02E01.mp4',
      4096,
      'b'.repeat(64),
      now,
      now,
    );

    const detail = await getDetail(harness);
    assert.equal(detail.id, dramaId);
    assert.equal(detail.title, DRAMA_TITLE);
    // S6: the detail used to repeat the whole drama under a nested `drama` key.
    assert.equal('drama' in detail, false, '详情只发一份，不再嵌套 drama 副本');
    assert.deepEqual(detail.seasons, [{ number: 2, episodeCount: 1 }]);
    assert.equal(detail.episodes.length, 1);
    assert.equal(detail.episodes[0]?.hasMedia, true);
    assert.ok(detail.subscription);
    assert.equal(detail.subscription.ruleVersion, 1);
    assert.deepEqual(detail.subscription.exclude, ['预告']);
    assert.equal(detail.candidates.length, 25);
    assert.equal(detail.coverage.total, TOTAL_EPISODES);
    assert.equal(detail.coverage.have, 1);
    // v2 已播边界语义变更：观察到的最大已匹配集号为 24（尚无第 25 集）→
    // 缺集只算 2..24（23 个），第 25 集归入 upcoming。
    assert.equal(detail.coverage.knownAiredEpisode, 24);
    assert.equal(detail.coverage.missingTotal, TOTAL_EPISODES - 2);
    assert.equal(detail.coverage.upcomingCount, 1);
    assert.deepEqual(detail.coverage.upcoming, [{ season: 2, episode: 25 }]);
    assert.equal(detail.coverage.season, 2);

    // 删除不再被入库文件挡住：行级联清理，磁盘文件默认保留（路径在媒体目录外）。
    const deleteResponse = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(deleteResponse.status, 204, JSON.stringify(deleteResponse.body));
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM media_files WHERE drama_id = ?', dramaId), 0);
  } finally {
    await t.close();
  }
});

test('删除剧集：下载记录随剧删除，干净剧 204 并级联清理候选', async () => {
  const harness = await setupCatalog();
  const { t } = harness;
  try {
    await preview(harness, { limit: 50 });

    // 另一部有任务引用的剧。
    const taskDrama = await t.client.post('/api/dramas', { title: '任务占用剧' });
    assert.equal(taskDrama.status, 201);
    const taskDramaId = (taskDrama.body as { drama: DramaDTO }).drama.id;
    const now = nowIso();
    run(
      `INSERT INTO download_tasks (
         idempotency_key, kind, drama_id, target_path, state, created_at, updated_at
       ) VALUES (?, 'download', ?, ?, 'queued', ?, ?)`,
      `manual:test:${taskDramaId}`,
      taskDramaId,
      '/media/任务占用剧/S01E01.mp4',
      now,
      now,
    );
    const taskDelete = await t.client.del(`/api/dramas/${taskDramaId}`);
    assert.equal(taskDelete.status, 204, JSON.stringify(taskDelete.body));
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM dramas WHERE id = ?', taskDramaId), 0);
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM download_tasks WHERE drama_id = ?', taskDramaId),
      0,
      '下载记录随剧集自动删除',
    );

    // 干净剧（有候选、无媒体/任务）→ 204 且候选级联删除。
    const cleanDrama = await t.client.post('/api/dramas', { title: '可删除剧' });
    assert.equal(cleanDrama.status, 201);
    const cleanDramaId = (cleanDrama.body as { drama: DramaDTO }).drama.id;
    const cleanPreview = await t.client.post(`/api/dramas/${cleanDramaId}/preview`, {});
    assert.equal(cleanPreview.status, 409, '没有订阅规则时不能预览');
    const cleanSave = await t.client.put(`/api/dramas/${cleanDramaId}/subscription`, {
      sourceId: harness.sourceId,
      exclude: ['预告'],
    });
    assert.equal(cleanSave.status, 200, JSON.stringify(cleanSave.body));
    const cleanResult = await t.client.post(`/api/dramas/${cleanDramaId}/preview`, {
      limit: 50,
    });
    assert.equal(cleanResult.status, 200);
    assert.ok(dbCount('SELECT COUNT(*) AS total FROM candidates WHERE drama_id = ?', cleanDramaId) > 0);

    const cleanDelete = await t.client.del(`/api/dramas/${cleanDramaId}`);
    assert.equal(cleanDelete.status, 204);
    assert.equal(
      dbCount('SELECT COUNT(*) AS total FROM candidates WHERE drama_id = ?', cleanDramaId),
      0,
    );
    assert.equal(dbCount('SELECT COUNT(*) AS total FROM subscriptions WHERE drama_id = ?', cleanDramaId), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* coverage                                                           */
/* ------------------------------------------------------------------ */

test('缺集重算写入 subscription_missing；总集数未知时不编造缺集', async () => {
  const harness = await setupCatalog();
  const { t, dramaId } = harness;
  try {
    const result = await preview(harness, { limit: 50 });
    const candidate = findCandidate(result.candidates, 'm001');
    const confirmed = await t.client.post(`/api/candidates/${candidate.id}/confirm`, {
      season: 1,
      episode: 1,
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const confirmedEpisode = (confirmed.body as { episode: EpisodeDTO }).episode;

    // 仅确认映射、尚未下载：episode 行存在但没有 media_files → 仍算缺集。
    const recomputedBeforeMedia = await t.client.post(
      `/api/dramas/${dramaId}/coverage/recompute`,
      {},
    );
    assert.equal(recomputedBeforeMedia.status, 200, JSON.stringify(recomputedBeforeMedia.body));
    const beforeMedia = (recomputedBeforeMedia.body as { coverage: CoverageDTO }).coverage;
    assert.equal(beforeMedia.have, 0);
    // v2 已播边界语义变更：观察到的最大已匹配集号为 24 → 缺集 1..24（24 个），
    // 第 25 集尚未播出、不计入缺集（upcoming）。
    assert.equal(beforeMedia.knownAiredEpisode, 24);
    assert.equal(beforeMedia.missingTotal, 24);
    assert.equal(beforeMedia.upcomingCount, 1);

    // 归档文件出现后（media_files）才算已入库。
    const now = nowIso();
    run(
      `INSERT INTO media_files (
         drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
         verify_state, archived_at, created_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, ?)`,
      dramaId,
      confirmedEpisode.id,
      '1080p',
      '/media/庆余年/S01E01.mp4',
      2112,
      'c'.repeat(64),
      now,
      now,
    );

    const recomputed = await t.client.post(`/api/dramas/${dramaId}/coverage/recompute`, {});
    assert.equal(recomputed.status, 200, JSON.stringify(recomputed.body));
    const coverage = (recomputed.body as { coverage: CoverageDTO }).coverage;
    assert.equal(coverage.have, 1);
    // v2 已播边界语义变更：边界=24（观察值）→ 缺集 2..24 共 23 个，第 25 集 upcoming。
    assert.equal(coverage.missingTotal, 23);
    assert.equal(coverage.upcomingCount, 1);
    assert.equal(coverage.total, 25);
    assert.equal(coverage.totalKnown, true);
    assert.equal(coverage.season, 1);
    assert.deepEqual(coverage.missing[0], { season: 1, episode: 2 });

    const storedMissing = all<{ season: number; episode: number }>(
      `SELECT season, episode FROM subscription_missing m
         JOIN subscriptions s ON s.id = m.subscription_id
        WHERE s.drama_id = ? ORDER BY season ASC, episode ASC`,
      dramaId,
    ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) }));
    assert.equal(storedMissing.length, 23);
    assert.deepEqual(storedMissing[0], { season: 1, episode: 2 });

    // 调度复用：可直接传入「已入库集」集合与已播边界，跳过 media_files 查询
    // （可选参数，向后兼容）。
    const injected = computeCoverage({
      dramaId,
      totalEpisodes: 25,
      startEpisode: 1,
      season: 1,
      airedBoundary: 25,
      archivedEpisodes: [1, 2, 3],
    });
    assert.equal(injected.have, 3);
    assert.equal(injected.missingTotal, 22);
    assert.deepEqual(injected.missing[0], { season: 1, episode: 4 });

    // verify_state='missing' 的文件不算已入库。
    run(`UPDATE media_files SET verify_state = 'missing' WHERE drama_id = ?`, dramaId);
    const missingFile = await t.client.post(
      `/api/dramas/${dramaId}/coverage/recompute`,
      {},
    );
    const missingFileCoverage = (missingFile.body as { coverage: CoverageDTO }).coverage;
    assert.equal(missingFileCoverage.have, 0);
    // v2 已播边界语义变更：边界=24 → 缺集 1..24（24 个），第 25 集为 upcoming。
    assert.equal(missingFileCoverage.missingTotal, 24);

    // 总集数未知：missing 为空，不编造。
    const unknown = await t.client.post('/api/dramas', { title: '未知集数剧' });
    assert.equal(unknown.status, 201);
    const unknownId = (unknown.body as { drama: DramaDTO }).drama.id;
    const unknownSub = await t.client.put(`/api/dramas/${unknownId}/subscription`, {
      sourceId: harness.sourceId,
      exclude: ['预告'],
    });
    assert.equal(unknownSub.status, 200, JSON.stringify(unknownSub.body));
    const unknownCoverageResponse = await t.client.post(
      `/api/dramas/${unknownId}/coverage/recompute`,
      {},
    );
    assert.equal(unknownCoverageResponse.status, 200, JSON.stringify(unknownCoverageResponse.body));
    const unknownCoverage = (unknownCoverageResponse.body as { coverage: CoverageDTO }).coverage;
    assert.equal(unknownCoverage.totalKnown, false);
    assert.equal(unknownCoverage.missingTotal, 0);
    assert.deepEqual(unknownCoverage.missing, []);
    const unknownStored = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM subscription_missing m
         JOIN subscriptions s ON s.id = m.subscription_id
        WHERE s.drama_id = ?`,
      unknownId,
    );
    assert.equal(Number(unknownStored?.n ?? -1), 0);

    // 缺订阅规则时重算 → 409。
    const noRule = await t.client.post('/api/dramas', { title: '无规则剧', totalEpisodes: 3 });
    assert.equal(noRule.status, 201);
    const noRuleId = (noRule.body as { drama: DramaDTO }).drama.id;
    const noRuleCoverage = await t.client.post(
      `/api/dramas/${noRuleId}/coverage/recompute`,
      {},
    );
    assert.equal(noRuleCoverage.status, 409);
  } finally {
    await t.close();
  }
});

/**
 * D8 — 小体积阻断流程（`web/src/size-blocked.ts`）的 test surface。
 *
 * 模块 DOM-free：这里直接 import 页面真正使用的会话，注入内存读写 adapter，
 * 不需要 React / 浏览器 / HTTP。钉住旧页面里的规则：
 *  - 三个入口（扫描结果行 / 单集 409 details / 电影 409 details）归一化到同一
 *    `SizeBlockedResource` interface（缺 mediaType/fileName 等字段也能收敛）；
 *  - 顺序强制下载（逐项 await），单项失败不阻断其余项；
 *  - 部分失败保留剩余 prompt、记录错误、不发成功提示；全部成功才清空并提示；
 *  - sheet 关闭保留 notice、重开恢复、notice 随成功项同步移除、busy 中关闭被忽略；
 *  - 单元身份（日期期 / 集 / 电影）与标题、体积/下限/画质文案。
 *
 * Run: node --test --test-concurrency=1 server/test/147-size-blocked-flow.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createSizeBlockedSession,
  sizeBlockedEpisodeKey,
  sizeBlockedFromError,
  sizeBlockedMetaLabel,
  sizeBlockedTitle,
  type SizeBlockedAdapters,
  type SizeBlockedSession,
} from '../../web/src/size-blocked.ts';
import type { SizeBlockedResource } from '../../web/src/types.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function resource(overrides: Partial<SizeBlockedResource> = {}): SizeBlockedResource {
  return {
    candidateId: 1,
    mediaType: 'tv',
    season: 1,
    episode: 1,
    airDate: null,
    part: null,
    sizeBytes: 4128,
    minSizeBytes: 1_048_576,
    quality: '1080p',
    fileName: 'ep01.mp4',
    messageLink: 'https://t.me/sizechannel/s-1',
    ...overrides,
  };
}

interface CallLog {
  movies: number[];
  episodes: {
    season: number;
    episode: number;
    options: { candidateId: number; ignoreSizeFloor: boolean; scan: boolean };
  }[];
  detailReloads: number;
  libraryReloads: number;
  notices: string[];
}

interface Flow {
  session: SizeBlockedSession;
  calls: CallLog;
  fail: Set<number>;
}

/** 内存世界：写 adapter 记账，`fail` 中 candidateId 的写入会抛错。 */
function makeFlow(): Flow {
  const calls: CallLog = {
    movies: [],
    episodes: [],
    detailReloads: 0,
    libraryReloads: 0,
    notices: [],
  };
  const fail = new Set<number>();
  const adapters: SizeBlockedAdapters = {
    downloadMovie: async (candidateId) => {
      calls.movies.push(candidateId);
      if (fail.has(candidateId)) throw new Error(`电影 ${candidateId} 失败`);
      return { ok: true };
    },
    downloadEpisode: async (season, episode, options) => {
      calls.episodes.push({ season, episode, options });
      if (fail.has(options.candidateId)) throw new Error(`单集 ${options.candidateId} 失败`);
      return { ok: true };
    },
    reloadDetail: () => {
      calls.detailReloads += 1;
    },
    reloadLibrary: () => {
      calls.libraryReloads += 1;
    },
    notifySuccess: (message) => {
      calls.notices.push(message);
    },
  };
  return { session: createSizeBlockedSession(adapters), calls, fail };
}

/* ------------------------------------------------------------------ */
/* 3 entries → one resource interface                                  */
/* ------------------------------------------------------------------ */

test('147: 三个入口归一化——扫描行、单集 409 details、电影 409 details', () => {
  const flow = makeFlow();

  // 1) 扫描结果：完整行（含 fileName/airDate/part）原样归一化进 sheet。
  const scanRow = resource({
    candidateId: 11,
    mediaType: 'variety',
    season: 1,
    episode: 202610292,
    airDate: '2026-10-29',
    part: 2,
    fileName: 'variety-1029.mp4',
  });
  flow.session.showScan([scanRow]);
  assert.deepEqual(flow.session.getSnapshot().prompt, [scanRow]);
  assert.equal(flow.session.getSnapshot().error, null);

  // 扫描行的缺省字段：mediaType 缺省 tv，其余数值/字符串收敛为 0/null。
  flow.session.showScan([{ candidateId: 16, sizeBytes: 'bad' } as unknown as SizeBlockedResource]);
  assert.deepEqual(flow.session.getSnapshot().prompt, [
    {
      candidateId: 16,
      mediaType: 'tv',
      season: null,
      episode: null,
      airDate: null,
      part: null,
      sizeBytes: 0,
      minSizeBytes: 0,
      quality: null,
      fileName: null,
      messageLink: null,
    },
  ]);

  // 2) 单集 409 details：服务端只发 reason/candidateId/season/episode/size/quality/link。
  const episodeDetails = {
    reason: 'size_floor',
    candidateId: 12,
    season: 1,
    episode: 2,
    sizeBytes: 4128,
    minSizeBytes: 1_048_576,
    quality: '1080p',
    messageLink: 'https://t.me/sizechannel/s-2',
  };
  assert.equal(flow.session.showBlockedError(episodeDetails, 'variety'), true);
  assert.deepEqual(flow.session.getSnapshot().prompt, [
    {
      candidateId: 12,
      mediaType: 'variety',
      season: 1,
      episode: 2,
      airDate: null,
      part: null,
      sizeBytes: 4128,
      minSizeBytes: 1_048_576,
      quality: '1080p',
      fileName: null,
      messageLink: 'https://t.me/sizechannel/s-2',
    },
  ]);
  assert.equal(flow.session.getSnapshot().error, null);

  // airDate 优先，缺省时兼容 snake_case 的 air_date。
  assert.equal(
    flow.session.showBlockedError(
      { ...episodeDetails, candidateId: 13, airDate: '2026-11-01', air_date: '2026-11-02', part: 1 },
      'variety',
    ),
    true,
  );
  assert.equal(flow.session.getSnapshot().prompt![0]!.airDate, '2026-11-01');
  assert.equal(flow.session.getSnapshot().prompt![0]!.part, 1);
  assert.equal(
    flow.session.showBlockedError(
      { ...episodeDetails, candidateId: 14, air_date: '2026-11-02', part: 1 },
      'variety',
    ),
    true,
  );
  assert.equal(flow.session.getSnapshot().prompt![0]!.airDate, '2026-11-02');

  // 3) 电影 409 details：mediaType 由入口传入，season/episode 保持 null。
  assert.equal(
    flow.session.showBlockedError(
      {
        reason: 'size_floor',
        candidateId: 15,
        season: null,
        episode: null,
        sizeBytes: 4128,
        minSizeBytes: 1_048_576,
        quality: '2160p',
        messageLink: null,
      },
      'movie',
    ),
    true,
  );
  assert.deepEqual(flow.session.getSnapshot().prompt, [
    {
      candidateId: 15,
      mediaType: 'movie',
      season: null,
      episode: null,
      airDate: null,
      part: null,
      sizeBytes: 4128,
      minSizeBytes: 1_048_576,
      quality: '2160p',
      fileName: null,
      messageLink: null,
    },
  ]);

  // 纯函数入口保持同一判定：非 size_floor / 缺 candidateId 返回 null。
  assert.equal(sizeBlockedFromError(episodeDetails, 'tv')?.candidateId, 12);
  assert.equal(sizeBlockedFromError({ ...episodeDetails, reason: 'other' }, 'tv'), null);
  assert.equal(sizeBlockedFromError({ ...episodeDetails, candidateId: undefined }, 'tv'), null);
});

test('147: 非 size_floor / 缺 candidateId / 非对象 details 不打开 sheet 且不改状态', () => {
  const flow = makeFlow();
  flow.session.showScan([resource({ candidateId: 21 })]);
  const before = flow.session.getSnapshot();
  const cases: [unknown, 'tv' | 'variety' | 'movie'][] = [
    [null, 'tv'],
    [undefined, 'tv'],
    ['size_floor', 'tv'],
    [{ reason: 'other', candidateId: 22 }, 'tv'],
    [{ reason: 'SIZE_FLOOR', candidateId: 22 }, 'tv'],
    [{ reason: 'size_floor' }, 'tv'],
    [{ reason: 'size_floor', candidateId: '22' }, 'movie'],
  ];
  for (const [details, mediaType] of cases) {
    assert.equal(flow.session.showBlockedError(details, mediaType), false);
    assert.equal(flow.session.getSnapshot(), before);
  }
});

/* ------------------------------------------------------------------ */
/* unit identity / display text                                        */
/* ------------------------------------------------------------------ */

test('147: 单元身份（日期期/集/电影）与展示文案', () => {
  const episode = resource({ mediaType: 'tv', candidateId: 1, season: 1, episode: 7 });
  assert.equal(sizeBlockedTitle(episode), '第 7 集');
  assert.equal(sizeBlockedEpisodeKey(episode), 7);

  assert.equal(sizeBlockedTitle(resource({ mediaType: 'movie', season: null, episode: null })), '电影资源');
  assert.equal(sizeBlockedEpisodeKey(resource({ mediaType: 'movie', season: null, episode: null })), null);

  // 日期期：airDate 优先，part 1/2 带 上/下，合成集号是 YYYYMMDD*10+part。
  const date = resource({
    mediaType: 'variety',
    season: 1,
    episode: null,
    airDate: '2026-10-29',
    part: 2,
  });
  assert.equal(sizeBlockedTitle(date), '2026-10-29 下');
  assert.equal(sizeBlockedEpisodeKey(date), 202610292);
  const whole = resource({ mediaType: 'variety', season: 1, episode: null, airDate: '2026-10-29' });
  assert.equal(sizeBlockedTitle(whole), '2026-10-29');
  assert.equal(sizeBlockedEpisodeKey(whole), 202610290);

  // 没有 airDate 时从合成集号反推日期标签。
  const derived = resource({
    mediaType: 'variety',
    season: 1,
    episode: 202610291,
    airDate: null,
    part: null,
  });
  assert.equal(sizeBlockedTitle(derived), '2026-10-29 上');
  assert.equal(sizeBlockedEpisodeKey(derived), 202610291);

  // 没有期次标识时仍显示 第 0 集，但下载前会判为缺少期次。
  assert.equal(sizeBlockedTitle(resource({ episode: null, airDate: null })), '第 0 集');
  assert.equal(sizeBlockedEpisodeKey(resource({ episode: null, airDate: null })), null);

  // 行副标题：体积 / 下限 / 画质（2160p 显示 4K）。
  assert.equal(
    sizeBlockedMetaLabel(resource({ sizeBytes: 4128, minSizeBytes: 1_048_576, quality: '2160p' })),
    '4.03 KB / 下限 1.00 MB · 4K',
  );
  assert.equal(
    sizeBlockedMetaLabel(resource({ sizeBytes: 4128, minSizeBytes: 1_048_576, quality: null })),
    '4.03 KB / 下限 1.00 MB',
  );
});

/* ------------------------------------------------------------------ */
/* sequential force download + partial failure                         */
/* ------------------------------------------------------------------ */

test('147: 顺序强制下载——按行顺序调用，单项失败不阻断其余，部分失败保留剩余行', async () => {
  const flow = makeFlow();
  flow.session.showScan([
    resource({ candidateId: 11, episode: 1 }),
    resource({ candidateId: 12, episode: 2 }),
    resource({ candidateId: 13, episode: 3 }),
  ]);
  flow.fail.add(12);

  await flow.session.forceDownloadAll();

  assert.deepEqual(flow.calls.episodes, [
    { season: 1, episode: 1, options: { candidateId: 11, ignoreSizeFloor: true, scan: false } },
    { season: 1, episode: 2, options: { candidateId: 12, ignoreSizeFloor: true, scan: false } },
    { season: 1, episode: 3, options: { candidateId: 13, ignoreSizeFloor: true, scan: false } },
  ]);
  assert.deepEqual(flow.calls.movies, []);
  // 只有成功的两项触发了详情/库重读。
  assert.equal(flow.calls.detailReloads, 2);
  assert.equal(flow.calls.libraryReloads, 2);
  // 部分失败不发成功提示。
  assert.deepEqual(flow.calls.notices, []);

  let snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.busy, null);
  assert.equal(snapshot.error, '单集 12 失败');
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [12],
  );
  assert.equal(snapshot.notice, null);

  // 重试失败项：成功后清空 prompt、清错误、发单项提示。
  flow.fail.delete(12);
  await flow.session.forceDownload(snapshot.prompt![0]!);
  snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.notice, null);
  assert.deepEqual(flow.calls.notices, ['已创建下载任务']);
  assert.equal(flow.calls.detailReloads, 3);
  assert.equal(flow.calls.libraryReloads, 3);
});

test('147: 批量全部成功——提示「已创建 N 个下载任务」并清空 prompt/notice', async () => {
  const flow = makeFlow();
  flow.session.showScan([
    resource({ candidateId: 31, episode: 1 }),
    resource({ candidateId: 32, episode: 2 }),
  ]);
  // 先关闭再重开：notice 已存在时全部成功也要清空它。
  flow.session.close();
  assert.deepEqual(
    flow.session.getSnapshot().notice?.map((item) => item.candidateId),
    [31, 32],
  );
  flow.session.reopen();
  await flow.session.forceDownloadAll();

  const snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.notice, null);
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.busy, null);
  assert.deepEqual(flow.calls.notices, ['已创建 2 个下载任务']);
  assert.equal(flow.calls.detailReloads, 2);
  assert.equal(flow.calls.libraryReloads, 2);
});

test('147: 电影入口强制下载走 movie adapter 并清理 sheet/notice', async () => {
  const flow = makeFlow();
  assert.equal(
    flow.session.showBlockedError(
      {
        reason: 'size_floor',
        candidateId: 41,
        season: null,
        episode: null,
        sizeBytes: 4128,
        minSizeBytes: 1_048_576,
        quality: '2160p',
        messageLink: null,
      },
      'movie',
    ),
    true,
  );
  await flow.session.forceDownload(flow.session.getSnapshot().prompt![0]!);

  assert.deepEqual(flow.calls.movies, [41]);
  assert.deepEqual(flow.calls.episodes, []);
  assert.equal(flow.calls.detailReloads, 1);
  assert.equal(flow.calls.libraryReloads, 1);
  assert.deepEqual(flow.calls.notices, ['已创建下载任务']);
  const snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.notice, null);
  assert.equal(snapshot.error, null);
});

test('147: 缺少期次标识时记录错误、不调用 adapter，其余项照常下载', async () => {
  const flow = makeFlow();
  flow.session.showScan([
    resource({ candidateId: 61, episode: null, airDate: null }),
    resource({ candidateId: 62, episode: 5 }),
  ]);

  await flow.session.forceDownloadAll();

  assert.deepEqual(
    flow.calls.episodes.map((call) => call.options.candidateId),
    [62],
  );
  const snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.error, '缺少期次标识，无法创建下载任务');
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [61],
  );
  assert.equal(flow.calls.notices.length, 0);
  assert.equal(flow.calls.detailReloads, 1);
});

test('147: 严格串行、busy 标记（单/批量）、busy 中 close 与重复触发被忽略', async () => {
  const calls: number[] = [];
  const gates: Record<number, Promise<void>> = {};
  const session = createSizeBlockedSession({
    downloadMovie: async () => {
      throw new Error('unused');
    },
    downloadEpisode: async (_season, _episode, options) => {
      calls.push(options.candidateId);
      await gates[options.candidateId];
      return {};
    },
    reloadDetail: () => {},
    reloadLibrary: () => {},
    notifySuccess: () => {},
  });

  session.showScan([resource({ candidateId: 51, episode: 1 }), resource({ candidateId: 52, episode: 2 })]);
  let resolve51!: () => void;
  let resolve52!: () => void;
  gates[51] = new Promise((resolve) => {
    resolve51 = resolve;
  });
  gates[52] = new Promise((resolve) => {
    resolve52 = resolve;
  });

  const bulk = session.forceDownloadAll();
  assert.equal(session.getSnapshot().busy, 'all');
  // 第一项未完成前，第二项不得开始。
  assert.deepEqual(calls, [51]);

  // busy 中：关闭 sheet 与重复强制下载都被忽略。
  session.close();
  assert.notEqual(session.getSnapshot().prompt, null);
  await session.forceDownload(resource({ candidateId: 51, episode: 1 }));
  assert.deepEqual(calls, [51]);

  resolve51();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [51, 52]);
  assert.equal(session.getSnapshot().busy, 'all');
  resolve52();
  await bulk;
  assert.equal(session.getSnapshot().busy, null);
  assert.equal(session.getSnapshot().prompt, null);

  // 单项 busy 标记是 candidateId。
  session.showScan([resource({ candidateId: 53, episode: 3 })]);
  let resolve53!: () => void;
  gates[53] = new Promise((resolve) => {
    resolve53 = resolve;
  });
  const single = session.forceDownload(session.getSnapshot().prompt![0]!);
  assert.equal(session.getSnapshot().busy, '53');
  resolve53();
  await single;
  assert.equal(session.getSnapshot().busy, null);
  assert.equal(session.getSnapshot().prompt, null);
});

/* ------------------------------------------------------------------ */
/* notice / error lifecycle                                            */
/* ------------------------------------------------------------------ */

test('147: 提示生命周期——关闭保留 notice、重开恢复、部分失败同步移除成功项、成功清空', async () => {
  const flow = makeFlow();
  flow.session.showScan([
    resource({ candidateId: 71, episode: 1 }),
    resource({ candidateId: 72, episode: 2 }),
  ]);

  // 关闭（跳过）：prompt 变 notice，清错误。
  flow.session.close();
  let snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.error, null);
  assert.deepEqual(
    snapshot.notice?.map((item) => item.candidateId),
    [71, 72],
  );
  // 无 prompt 时再次关闭不改已有 notice。
  flow.session.close();
  assert.deepEqual(
    flow.session.getSnapshot().notice?.map((item) => item.candidateId),
    [71, 72],
  );

  // 重开：notice 变 prompt，notice 本身保留（与原页面一致）。
  flow.session.reopen();
  snapshot = flow.session.getSnapshot();
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [71, 72],
  );
  assert.deepEqual(
    snapshot.notice?.map((item) => item.candidateId),
    [71, 72],
  );

  // 部分失败：71 失败、72 成功 → prompt 剩 [71]，notice 同步移除 72，
  // 错误保留、不发成功提示（与原页面一致）。
  flow.fail.add(71);
  await flow.session.forceDownloadAll();
  snapshot = flow.session.getSnapshot();
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [71],
  );
  assert.deepEqual(
    snapshot.notice?.map((item) => item.candidateId),
    [71],
  );
  assert.equal(snapshot.error, '单集 71 失败');
  assert.equal(snapshot.busy, null);
  assert.deepEqual(flow.calls.notices, []);

  // 重试单项成功：错误清空、prompt 与 notice 清空、发单项成功提示。
  flow.fail.delete(71);
  await flow.session.forceDownload(snapshot.prompt![0]!);
  snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.notice, null);
  assert.deepEqual(flow.calls.notices, ['已创建下载任务']);

  // 409 入口命中：打开单项 prompt。
  flow.session.showBlockedError(
    {
      reason: 'size_floor',
      candidateId: 73,
      season: 1,
      episode: 3,
      sizeBytes: 4128,
      minSizeBytes: 1_048_576,
      quality: '1080p',
      messageLink: null,
    },
    'tv',
  );
  snapshot = flow.session.getSnapshot();
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [73],
  );
  // 关闭：当前 prompt 变 notice。
  flow.session.close();
  assert.deepEqual(
    flow.session.getSnapshot().notice?.map((item) => item.candidateId),
    [73],
  );
  // dismiss 关闭 notice。
  flow.session.dismissNotice();
  assert.equal(flow.session.getSnapshot().notice, null);

  // 新扫描命中非空：打开新 prompt，旧 notice 仍在（原页面不移除）。
  flow.session.showScan([resource({ candidateId: 74 })]);
  flow.session.close();
  flow.session.showScan([resource({ candidateId: 75 })]);
  snapshot = flow.session.getSnapshot();
  assert.deepEqual(
    snapshot.prompt?.map((item) => item.candidateId),
    [75],
  );
  assert.deepEqual(
    snapshot.notice?.map((item) => item.candidateId),
    [74],
  );

  // 空扫描：同时清空 prompt / notice / error。
  flow.session.showScan([]);
  snapshot = flow.session.getSnapshot();
  assert.equal(snapshot.prompt, null);
  assert.equal(snapshot.notice, null);
  assert.equal(snapshot.error, null);
  // notice 为空时重开是 no-op。
  flow.session.reopen();
  assert.equal(flow.session.getSnapshot().prompt, null);
});

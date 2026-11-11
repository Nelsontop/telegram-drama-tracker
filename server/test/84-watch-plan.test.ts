/**
 * Slice 06 — watch is a plan value.
 *
 * `planWatch` is driven directly with injected bind results, so every ladder
 * rung is asserted without a transport or a database:
 *   subscribe / ambiguous→auto-pick / ask_size / no_match / no_sources,
 *   ADR-0004 (0 hits ⇒ no writes) and the coverage-first auto-pick.
 * `executeWatchPlan` is driven with injected write deps to prove the 4K
 * fallback (subscription loses its quality filter) and that a zero-hit plan
 * only writes command bookkeeping. Every plan under test is produced by
 * `planWatch` / `acceptedSizePlan` / `sourceChoicePlan` — never by a hand-built
 * literal — so the plan and the outcome can never drift apart.
 *
 * Run: node --test --test-concurrency=1 server/test/84-watch-plan.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebMessage } from '../src/adapters/types.ts';
import type { DramaDTO } from '../src/services/catalog.ts';
import type { Quality } from '../src/services/matcher.ts';
import type {
  BindCandidate,
  BindInput,
  BindResult,
  SizeBlockedMatch,
} from '../src/services/qq/bind.ts';
import type { ManualScanResult } from '../src/services/scheduler.ts';
import { buildQqUserReplyTemplate } from '../src/services/qq/llm.ts';
import {
  acceptedSizePlan,
  executeWatchPlan,
  planWatch,
  sourceChoicePlan,
  type DramaMediaType,
  type DramaTaskSummary,
  type WatchCommandPatch,
  type WatchExecutionContext,
  type WatchExecuteDeps,
  type WatchCoverage,
  type WatchSubscription,
} from '../src/services/qq/watch-plan.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const SETTINGS = {
  qqDefaultSourceId: null,
  qqDefaultQuality: '2160p',
  schedulerIntervalSeconds: 3600,
  timezone: 'Asia/Shanghai',
} as const;

const MIB = 1024 * 1024;

function message(key: string): WebMessage {
  return {
    messageKey: key,
    link: `https://t.me/channel/${key}`,
    text: `测试剧 第 1 集 ${key}`,
    postedAt: '2026-01-01T00:00:00.000Z',
    attachments: [
      { attachmentKey: `${key}-att`, fileName: `${key}.mp4`, sizeBytes: 2 * MIB, mimeType: 'video/mp4' },
    ],
  };
}

function sizeEpisode(episode: number, overrides: Partial<SizeBlockedMatch> = {}): SizeBlockedMatch {
  return {
    season: 1,
    episode,
    quality: '1080p',
    sizeBytes: 4096,
    fileName: `ep${episode}.mp4`,
    ...overrides,
  };
}

function candidate(overrides: Partial<BindCandidate> = {}): BindCandidate {
  return {
    sourceId: 1,
    sourceTitle: '来源A',
    matchedEpisodes: 0,
    bestQuality: null,
    qualityFallback: false,
    matched: [],
    sizeBlocked: [],
    sizeBlockedMessages: [],
    movieFiles: [],
    scanError: null,
    matchedMessages: [],
    matchedKeywords: [],
    search: [],
    usedFallbackScan: false,
    ...overrides,
  };
}

function bindResult(overrides: Partial<BindResult> = {}): BindResult {
  return {
    status: 'no_match',
    sourceId: null,
    sourceTitle: null,
    matchedEpisodes: 0,
    matched: [],
    sizeBlocked: [],
    sizeBlockedMessages: [],
    bestQuality: null,
    qualityFallback: false,
    usedDefaultSource: false,
    candidates: [],
    inferredMediaType: null,
    movieHints: [],
    matchedMessages: [],
    matchedKeywords: [],
    search: [],
    usedFallbackScan: false,
    translation: { keywords: [], source: 'none', error: null },
    ...overrides,
  };
}

function boundBind(overrides: Partial<BindResult> = {}): BindResult {
  const seed = [message('m-1')];
  const top = candidate({
    sourceId: 1,
    sourceTitle: '来源A',
    matchedEpisodes: 2,
    bestQuality: '2160p',
    matchedMessages: seed,
    matchedKeywords: ['测试剧'],
  });
  return bindResult({
    status: 'bound',
    sourceId: 1,
    sourceTitle: '来源A',
    matchedEpisodes: 2,
    bestQuality: '2160p',
    candidates: [top],
    matchedMessages: seed,
    matchedKeywords: ['测试剧'],
    ...overrides,
  });
}

function dramaDto(overrides: Partial<DramaDTO> = {}): DramaDTO {
  return {
    id: 7,
    title: '已有剧',
    year: null,
    aliases: [],
    totalEpisodes: null,
    airedEpisodes: null,
    status: 'watching',
    posterUrl: null,
    notes: null,
    progress: null,
    varietyFormat: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function subscription(id: number, overrides: Partial<WatchSubscription> = {}): WatchSubscription {
  return {
    id,
    sourceId: 1,
    include: ['测试剧'],
    exclude: [],
    qualityPref: '2160p',
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
    allowSmallFiles: false,
    ...overrides,
  };
}

function coverageStub(overrides: Partial<WatchCoverage> = {}): WatchCoverage {
  return {
    have: 0,
    totalKnown: false,
    missingTotal: 0,
    downloadableMissingCount: 0,
    mode: 'episode',
    missingDates: [],
    archivedDates: [],
    ...overrides,
  };
}

function scanResult(overrides: Record<string, unknown> = {}): ManualScanResult {
  return {
    scanned: 0,
    ingested: 0,
    matchedCandidates: 0,
    tasksCreated: 0,
    taskIds: [],
    tasksRetried: 0,
    retriedTaskIds: [],
    upcomingCount: 0,
    airedBoundary: 0,
    cancelledUpcoming: 0,
    mediaType: 'tv',
    initialCatchupRemaining: 0,
    initialCatchupFinished: false,
    seedMessages: 0,
    skippedCatchup: false,
    reusedCandidates: 0,
    ...overrides,
  } as unknown as ManualScanResult;
}

/* ------------------------------------------------------------------ */
/* planWatch: subscribe                                               */
/* ------------------------------------------------------------------ */

test('planWatch: 有命中 → subscribe，seed 来自命中消息且不写库', async () => {
  const bindInputs: BindInput[] = [];
  const plan = await planWatch({
    title: '测试剧',
    settings: SETTINGS,
    deps: {
      bind: async (input) => {
        bindInputs.push(input);
        return boundBind();
      },
      // A new-title plan must never need the existing-drama lookup.
      getDrama: () => {
        throw new Error('new title must not read an existing drama');
      },
      otherDramaTitles: () => {
        throw new Error('new title must not read other drama titles');
      },
    },
  });

  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;
  assert.equal(plan.dramaId, null);
  assert.equal(plan.title, '测试剧');
  assert.equal(plan.bind.status, 'bound');
  assert.equal(plan.bind.sourceId, 1);
  // The ladder origin carries the auto-pick audit fact; the seed is re-derived
  // by the execution from this very bind result (after any metadata re-bind).
  assert.deepEqual(plan.origin, { kind: 'discovery', autoPick: null });
  assert.equal(bindInputs.length, 1);
  assert.equal(bindInputs[0]?.mediaType, 'unknown');
  assert.equal(bindInputs[0]?.defaultSourceId, null);
  assert.equal(bindInputs[0]?.preferredQuality, '2160p');
});

test('planWatch: 来源命中接近 → 覆盖优先自动选定，不再追问', async () => {
  const top = candidate({
    sourceId: 4,
    sourceTitle: '覆盖多',
    matchedEpisodes: 5,
    bestQuality: '1080p',
    matchedMessages: [message('top-1')],
  });
  const second = candidate({
    sourceId: 2,
    sourceTitle: '覆盖少',
    matchedEpisodes: 4,
    bestQuality: '2160p',
  });
  const plan = await planWatch({
    title: '测试剧',
    settings: SETTINGS,
    deps: {
      bind: async () =>
        bindResult({
          status: 'ambiguous',
          matchedEpisodes: 5,
          sourceId: null,
          sourceTitle: null,
          candidates: [top, second],
          matchedMessages: [message('top-1')],
        }),
    },
  });

  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;
  // `ambiguous` never escapes: the plan value is already a concrete subscribe.
  assert.equal(plan.bind.status, 'bound');
  assert.equal(plan.bind.sourceId, 4, 'coverage wins over quality');
  assert.equal(plan.bind.matchedEpisodes, 5);
  assert.deepEqual(plan.origin, { kind: 'discovery', autoPick: { consideredSources: 2 } });
});

/* ------------------------------------------------------------------ */
/* planWatch: ask_size                                                */
/* ------------------------------------------------------------------ */

test('planWatch: 只有低于体积下限的命中 → ask_size，不建剧', async () => {
  const blocked = sizeEpisode(46);
  const plan = await planWatch({
    title: '破冰行动',
    settings: SETTINGS,
    deps: {
      bind: async () =>
        bindResult({
          status: 'no_match',
          matchedEpisodes: 0,
          candidates: [
            candidate({
              sourceId: 3,
              sourceTitle: '破冰频道',
              sizeBlocked: [blocked],
              sizeBlockedMessages: [message('ice-46')],
            }),
          ],
          sizeBlocked: [blocked],
          sizeBlockedMessages: [message('ice-46')],
        }),
    },
  });

  assert.equal(plan.kind, 'ask_size');
  if (plan.kind !== 'ask_size') return;
  assert.equal(plan.dramaId, null);
  assert.equal(plan.title, '破冰行动');
  assert.equal(plan.candidate.sourceId, 3);
  assert.equal(plan.candidate.sourceTitle, '破冰频道');
  assert.deepEqual(
    plan.candidate.sizeBlocked.map((episode) => [episode.season, episode.episode]),
    [[1, 46]],
  );
  assert.equal(
    'reply' in plan,
    false,
    'the prompt text is built by the execution from the same floor it stores',
  );
});

test('planWatch: 已有剧无订阅 + 只有小体积 → ask_size 带 dramaId 和剧名', async () => {
  const captured: BindInput[] = [];
  const plan = await planWatch({
    dramaId: 7,
    settings: SETTINGS,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '已有剧', aliases: ['别名'] }),
      readMediaType: () => 'tv',
      otherDramaTitles: () => ['别的剧'],
      bind: async (input) => {
        captured.push(input);
        return bindResult({
          status: 'no_match',
          matchedEpisodes: 0,
          candidates: [
            candidate({
              sourceId: 9,
              sourceTitle: '来源九',
              sizeBlocked: [sizeEpisode(3)],
            }),
          ],
        });
      },
    },
  });

  assert.equal(plan.kind, 'ask_size');
  if (plan.kind !== 'ask_size') return;
  assert.equal(plan.dramaId, 7);
  assert.equal(plan.title, '已有剧');
  assert.equal(plan.candidate.sourceId, 9);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.mediaType, 'tv');
  assert.deepEqual(captured[0]?.otherDramaTitles, ['别的剧']);
  assert.deepEqual(captured[0]?.aliases, ['别名']);
});

/* ------------------------------------------------------------------ */
/* planWatch: zero-hit outcomes                                       */
/* ------------------------------------------------------------------ */

test('planWatch: 0 命中 → no_match；不创建剧/订阅，也不碰写入口', async () => {
  const plan = await planWatch({
    title: '不存在的剧',
    settings: SETTINGS,
    deps: {
      bind: async () =>
        bindResult({
          status: 'no_match',
          candidates: [candidate({ sourceId: 1, scanError: 'unauthorized' })],
        }),
      getDrama: () => {
        throw new Error('no_match must not read/write a drama');
      },
    },
  });

  assert.equal(plan.kind, 'no_match');
  if (plan.kind !== 'no_match') return;
  const text = plan.reply.join('\n');
  assert.match(text, /没找到《不存在的剧》。我看了现有的 1 个频道/);
  assert.match(text, /其中 1 个频道暂时打不开/);
});

test('planWatch: 无来源 → no_sources（同一句「还没有可用的频道」），执行端独立为 no_source', async () => {
  const plan = await planWatch({
    title: '测试剧',
    settings: SETTINGS,
    deps: { bind: async () => bindResult({ status: 'no_sources' }) },
  });

  assert.equal(plan.kind, 'no_sources');
  if (plan.kind !== 'no_sources') return;
  assert.equal(
    plan.reply[0],
    '没找到《测试剧》：还没有可用的频道。请先在网页端「来源管理」添加频道，然后再发「想看 测试剧」。',
  );

  const patches: WatchCommandPatch[] = [];
  const outcome = await executeWatchPlan(
    { commandId: 5, settings: SETTINGS, updateCommand: (patch) => patches.push(patch) },
    plan,
  );
  assert.equal(outcome.kind, 'no_source');
  assert.equal('reason' in outcome, false, 'no_source is not a no_match');
  assert.deepEqual(patches, [{ state: 'no_source', error: 'no_sources' }]);
});

test('planWatch: 明确 tv 的已有剧 0 命中 → 附电影文件提示（额外扫描一次）', async () => {
  let hintScans = 0;
  const plan = await planWatch({
    dramaId: 7,
    settings: SETTINGS,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '电影剧' }),
      readMediaType: () => 'tv',
      otherDramaTitles: () => [],
      bind: async () => bindResult({ status: 'no_match', candidates: [candidate()] }),
      scanMovieHints: async () => {
        hintScans += 1;
        return [
          { sourceId: 1, sourceTitle: '来源A', count: 2, examples: ['a.mp4'], scanError: null },
        ];
      },
    },
  });

  assert.equal(plan.kind, 'no_match');
  if (plan.kind !== 'no_match') return;
  assert.equal(hintScans, 1);
  assert.match(plan.reply.join('\n'), /另外发现有 2 个没有集号的电影文件/);
  assert.match(plan.reply.join('\n'), /类型改成「电影」/);
});

/* ------------------------------------------------------------------ */
/* executeWatchPlan: zero-hit writes nothing                          */
/* ------------------------------------------------------------------ */

test('executeWatchPlan: 0 命中只写命令状态，不触发任何业务写入', async () => {
  const plan = await planWatch({
    title: '不存在的剧',
    settings: SETTINGS,
    deps: { bind: async () => bindResult({ status: 'no_match' }) },
  });
  const patches: WatchCommandPatch[] = [];
  let writeCalls = 0;
  const forbidden = () => {
    writeCalls += 1;
    throw new Error('zero-hit execution must not write business rows');
  };
  const ctx: WatchExecutionContext = {
    commandId: 42,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    deps: {
      createDrama: forbidden,
      saveSubscription: forbidden,
      seedBackfill: forbidden,
      requestScan: forbidden,
      backfillMediaType: forbidden,
      deleteCandidates: forbidden,
    } satisfies WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'bind', 'the plan stage proved 0 hits: nothing was created');
  assert.equal(outcome.dramaId, null);
  assert.match(outcome.reply.join('\n'), /没找到《不存在的剧》/);
  assert.deepEqual(patches, [{ state: 'no_match', error: 'no_match' }]);
  assert.equal(writeCalls, 0);
});

/* ------------------------------------------------------------------ */
/* executeWatchPlan: 4K fallback                                      */
/* ------------------------------------------------------------------ */

test('executeWatchPlan: 首次扫描 0 匹配 → 去掉 4K 过滤重扫并说明降级', async () => {
  // The plan value still carries the discovered 1080p bind (no 4K hit).
  const plan = await planWatch({
    dramaId: 7,
    settings: SETTINGS,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      otherDramaTitles: () => [],
      bind: async () =>
        boundBind({
          qualityFallback: false,
          bestQuality: '1080p',
          candidates: [
            candidate({
              sourceId: 1,
              sourceTitle: '来源A',
              matchedEpisodes: 1,
              bestQuality: '1080p',
            }),
          ],
        }),
    },
  });
  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;

  const patches: WatchCommandPatch[] = [];
  const subscriptionWrites: Array<{ qualityPref: Quality | null; enabled: boolean }> = [];
  const scans: Array<Record<string, unknown>> = [];
  const deletions: number[] = [];
  const scanRequests: number[] = [];
  let statsCalls = 0;
  let subSeq = 0;

  const ctx: WatchExecutionContext = {
    commandId: 1,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      varietyFormat: () => null,
      coverage: () => coverageStub(),
      countArchived: () => 0,
      persistAliases: (drama) => drama,
      backfillMediaType: () => false,
      saveSubscription: (_dramaId, input) => {
        subscriptionWrites.push({ qualityPref: input.qualityPref, enabled: input.enabled });
        subSeq += 1;
        return subscription(100 + subSeq, {
          sourceId: input.sourceId,
          include: input.include,
          qualityPref: input.qualityPref,
          enabled: input.enabled,
        });
      },
      seedBackfill: () => undefined,
      candidateStats: () => {
        statsCalls += 1;
        // First scan: the 4K rule matched nothing; rescan: one episode matched.
        return { matched: statsCalls === 1 ? 0 : 1, needsReview: 0 };
      },
      scan: async (_subscriptionId, options) => {
        scans.push({ ...options });
        return statsCalls === 0
          ? { scan: scanResult({ tasksCreated: 0, initialCatchupRemaining: 0 }), error: null }
          : { scan: scanResult({ tasksCreated: 1, taskIds: [5] }), error: null };
      },
      deleteCandidates: (subscriptionId) => deletions.push(subscriptionId),
      requestScan: (subscriptionId) => scanRequests.push(subscriptionId),
    } satisfies WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'subscribed');
  if (outcome.kind !== 'subscribed') return;
  assert.equal(outcome.subscriptionId, 102);
  assert.deepEqual(outcome.reply, [
    '《测试剧》找到了，已经开始下载（1080P 画质）。',
    '没找到 4K，先用现有最清楚的版本下载。',
  ]);
  assert.equal(deletions.length, 1, 'rescan drops the 4K-judged candidates once');
  assert.equal(scanRequests.length, 1);
  assert.equal(scans.length, 2, 'the rescan is the only retry');
  assert.deepEqual(
    (scans[0]?.seedMessages as WebMessage[] | undefined)?.map((item) => item.messageKey),
    ['m-1'],
    'the seed is re-derived from the plan bind, not carried as a stale plan field',
  );

  assert.equal(subscriptionWrites.length, 2);
  assert.equal(subscriptionWrites[0]?.qualityPref, '2160p');
  assert.equal(subscriptionWrites[1]?.qualityPref, null, 'fallback drops the 4K filter');
  assert.equal(subscriptionWrites[1]?.enabled, true);

  const last = patches[patches.length - 1];
  assert.ok(last, 'execution must book the command');
  assert.equal(last.state, 'done');
  assert.equal(last.subscriptionId, 102);
  assert.deepEqual(last.taskIds, [5]);
  const facts = JSON.parse(last.factsJson ?? '{}') as Record<string, unknown>;
  assert.equal(facts.qualityPref, null);
  assert.equal(facts.qualityFallback, true);
  assert.equal(facts.fallbackQuality, '1080p');
  assert.equal(facts.sourceId, 1);
  assert.equal(facts.seedMessages, 1);
});

test('executeWatchPlan: 命中不足 4K 但 bind 已标记 qualityFallback → 直接按降级订阅', async () => {
  const plan = await planWatch({
    dramaId: 7,
    settings: SETTINGS,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      otherDramaTitles: () => [],
      bind: async () => boundBind({ qualityFallback: true, bestQuality: '1080p' }),
    },
  });
  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;

  const writes: Array<Quality | null> = [];
  let scans = 0;
  const ctx: WatchExecutionContext = {
    commandId: 2,
    settings: SETTINGS,
    updateCommand: () => undefined,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      varietyFormat: () => null,
      coverage: () => coverageStub(),
      countArchived: () => 0,
      persistAliases: (drama) => drama,
      backfillMediaType: () => false,
      saveSubscription: (_dramaId, input) => {
        writes.push(input.qualityPref);
        return subscription(200, { qualityPref: input.qualityPref });
      },
      seedBackfill: () => undefined,
      candidateStats: () => ({ matched: 0, needsReview: 0 }),
      scan: async () => {
        scans += 1;
        return { scan: scanResult({ tasksCreated: 1, taskIds: [9] }), error: null };
      },
      deleteCandidates: () => {
        throw new Error('a bind-level fallback must not rescan');
      },
      requestScan: () => undefined,
    } satisfies WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'subscribed');
  assert.equal(scans, 1);
  assert.deepEqual(writes, [null], 'the 4K preference is dropped up front');
  assert.match(outcome.reply.join('\n'), /没找到 4K/);
});

/* ------------------------------------------------------------------ */
/* executeWatchPlan: source choice keeps its old media-type behaviour */
/* ------------------------------------------------------------------ */

test('executeWatchPlan: 选来源（source choice）不推断/不回填媒体类型，默认 watch 仍会推断', async () => {
  // Both plans are produced by the real builders; the policy lives in the plan
  // (`origin: 'chosen_source'` vs `'discovery'`), never in a call-site option.
  const chosenPlan = sourceChoicePlan(
    7,
    '未知剧',
    boundBind({ inferredMediaType: 'variety', sourceTitle: '综艺来源' }),
  );
  const discoveryPlan = await planWatch({
    dramaId: 7,
    settings: SETTINGS,
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '未知剧' }),
      readMediaType: () => 'unknown',
      otherDramaTitles: () => [],
      bind: async () => boundBind({ inferredMediaType: 'variety', sourceTitle: '综艺来源' }),
    },
  });

  // The drama type is unknown when the plan starts.
  function context(): {
    ctx: WatchExecutionContext;
    patches: WatchCommandPatch[];
    state: { mediaType: 'tv' | 'variety' | 'movie' | 'unknown' };
  } {
    const patches: WatchCommandPatch[] = [];
    const state: { mediaType: 'tv' | 'variety' | 'movie' | 'unknown' } = {
      mediaType: 'unknown',
    };
    const ctx: WatchExecutionContext = {
      commandId: 3,
      settings: SETTINGS,
      updateCommand: (patch) => patches.push(patch),
      deps: {
        getDrama: () => dramaDto({ id: 7, title: '未知剧' }),
        readMediaType: () => state.mediaType,
        backfillMediaType: (_dramaId, inferred) => {
          state.mediaType = inferred;
          return true;
        },
        persistAliases: (drama) => drama,
        saveSubscription: (_dramaId, input) =>
          subscription(300, { qualityPref: input.qualityPref }),
        seedBackfill: () => undefined,
        candidateStats: () => ({ matched: 1, needsReview: 0 }),
        scan: async () => ({
          scan: scanResult({ tasksCreated: 1, taskIds: [1] }),
          error: null,
        }),
        requestScan: () => undefined,
        countArchived: () => 0,
        varietyFormat: () => null,
        coverage: () => coverageStub(),
      } satisfies WatchExecuteDeps,
    };
    return { ctx, patches, state };
  }

  // Source choice: the plan says never infer → no CAS write, no auto-recognition.
  const chosen = context();
  const chosenOutcome = await executeWatchPlan(chosen.ctx, chosenPlan);
  assert.equal(chosenOutcome.kind, 'subscribed');
  assert.equal(chosen.state.mediaType, 'unknown', 'choosing a source must not change media_type');
  assert.doesNotMatch(chosenOutcome.reply.join('\n'), /已自动识别/);
  const chosenFacts = JSON.parse(
    (chosen.patches[chosen.patches.length - 1]?.factsJson ?? '{}') as string,
  ) as Record<string, unknown>;
  assert.equal('inferredMediaType' in chosenFacts, false);

  // Default watch ladder: the discovery plan still infers media_type.
  const watched = context();
  const watchOutcome = await executeWatchPlan(watched.ctx, discoveryPlan);
  assert.equal(watchOutcome.kind, 'subscribed');
  assert.equal(watched.state.mediaType, 'variety', 'the default watch path still infers media_type');
  assert.match(watchOutcome.reply.join('\n'), /已自动识别为综艺节目。/);
  const watchFacts = JSON.parse(
    (watched.patches[watched.patches.length - 1]?.factsJson ?? '{}') as string,
  ) as Record<string, unknown>;
  assert.equal(watchFacts.inferredMediaType, 'variety');
});

/* ------------------------------------------------------------------ */
/* planWatch: resume                                                  */
/* ------------------------------------------------------------------ */

test('planWatch: 已有订阅 → resume；不 bind、不读剧、不写库', async () => {
  const plan = await planWatch({
    dramaId: 7,
    existing: subscription(55),
    settings: SETTINGS,
    deps: {
      bind: () => {
        throw new Error('a resume must not run discovery');
      },
      getDrama: () => {
        throw new Error('a resume decides without reading the drama');
      },
      otherDramaTitles: () => {
        throw new Error('a resume needs no title exclusions');
      },
    },
  });

  assert.equal(plan.kind, 'resume');
  if (plan.kind !== 'resume') return;
  assert.equal(plan.dramaId, 7);
  assert.equal(plan.subscription.id, 55);
  assert.equal('reply' in plan, false, 'the resume reply is decided by the execution');
});

/* ------------------------------------------------------------------ */
/* executeWatchPlan: the resume ladder                                */
/* ------------------------------------------------------------------ */

interface ResumeScene {
  ctx: WatchExecutionContext;
  patches: WatchCommandPatch[];
  calls: {
    created: number;
    seeded: number;
    retried: number[];
    retriedOk: boolean;
    scans: number;
    requests: number;
    composedActions: string[];
  };
  subscriptionWrites: Array<{ allowSmallFiles: boolean | undefined; enabled: boolean; qualityPref: string | null }>;
}

interface ResumeSceneOptions {
  scan?: ManualScanResult | null;
  error?: string | null;
  stats?: { matched: number; needsReview: number };
  archived?: number;
  latest?: DramaTaskSummary | null;
  coverage?: WatchCoverage;
  mediaType?: DramaMediaType;
  catchup?: number;
  retriedOk?: boolean;
}

function taskSummary(overrides: Partial<DramaTaskSummary> = {}): DramaTaskSummary {
  return {
    id: 30,
    state: 'downloading',
    progress_bytes: 0,
    total_bytes: null,
    error_code: null,
    target_quality: '2160p',
    archive_phase: null,
    archive_progress_bytes: 0,
    archive_total_bytes: null,
    ...overrides,
  };
}

function resumeScene(options: ResumeSceneOptions = {}): ResumeScene {
  const patches: WatchCommandPatch[] = [];
  const calls: ResumeScene['calls'] = {
    created: 0,
    seeded: 0,
    retried: [],
    retriedOk: options.retriedOk ?? true,
    scans: 0,
    requests: 0,
    composedActions: [],
  };
  const subscriptionWrites: ResumeScene['subscriptionWrites'] = [];
  const ctx: WatchExecutionContext = {
    commandId: 11,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    replyContext: { text: '想看 测试剧', groupOpenId: 'group-1' },
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => options.mediaType ?? 'tv',
      countArchived: () => options.archived ?? 0,
      coverage: () => options.coverage ?? coverageStub(),
      latestTask: () => options.latest ?? null,
      initialCatchupRemaining: () => options.catchup ?? 0,
      varietyFormat: () => null,
      persistAliases: (drama) => drama,
      backfillMediaType: () => false,
      createDrama: () => {
        calls.created += 1;
        return dramaDto();
      },
      deleteCandidates: () => {
        throw new Error('a resume never drops candidates');
      },
      seedDiscovered: () => {
        throw new Error('a resume never seeds discovery messages');
      },
      saveSubscription: (_dramaId, input) => {
        subscriptionWrites.push({
          allowSmallFiles: input.allowSmallFiles,
          enabled: input.enabled,
          qualityPref: input.qualityPref,
        });
        return subscription(500, {
          sourceId: input.sourceId,
          include: input.include,
          qualityPref: input.qualityPref,
          enabled: input.enabled,
        });
      },
      seedBackfill: () => {
        calls.seeded += 1;
      },
      scan: async () => {
        calls.scans += 1;
        return { scan: options.scan ?? scanResult(), error: options.error ?? null };
      },
      candidateStats: () => options.stats ?? { matched: 0, needsReview: 0 },
      requestScan: () => {
        calls.requests += 1;
      },
      retryTask: (taskId) => {
        calls.retried.push(taskId);
        return { ok: calls.retriedOk };
      },
      composeReply: async ({ facts }) => {
        calls.composedActions.push(facts.actionTaken);
        return { text: buildQqUserReplyTemplate(facts), source: 'template' };
      },
    } satisfies WatchExecuteDeps,
  };
  return { ctx, patches, calls, subscriptionWrites };
}

function lastPatch(patches: WatchCommandPatch[]): WatchCommandPatch {
  const patch = patches[patches.length - 1];
  assert.ok(patch, 'the execution must book the command');
  return patch;
}

test('resume: 已全部入库 → already_done，且不新建剧/任务', async () => {
  const scene = resumeScene({
    archived: 8,
    coverage: coverageStub({ have: 8, totalKnown: true, missingTotal: 0 }),
  });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'already_done');
  assert.equal(scene.calls.created, 0);
  assert.equal(scene.calls.scans, 1);
  assert.equal(scene.calls.requests, 1, 'the next tick must continue the catch-up');
  assert.match(outcome.reply[0] ?? '', /《测试剧》已经全部入库了，不用再下啦。/);
  const patch = lastPatch(scene.patches);
  assert.equal(patch.state, 'done');
  assert.equal(patch.subscriptionId, 500, 'the command row is the only carrier of that id');
  assert.deepEqual(patch.taskIds, []);
  assert.equal(patch.error, null);
  const facts = JSON.parse(patch.factsJson ?? '{}') as Record<string, unknown>;
  assert.equal(facts.action, 'already_done');
  assert.equal(facts.source, 'template');
  assert.equal(facts.archivedCount, 8);
});

test('resume: 首建回补未完成 → catching_up，不得说已经开始下载', async () => {
  const scene = resumeScene({
    scan: scanResult({ initialCatchupRemaining: 3 }),
    catchup: 3,
  });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'catching_up');
  assert.match(
    outcome.reply[0] ?? '',
    /《测试剧》找到了，正在回补更早的集数，扫完会一次性开始下载。/,
  );
  assert.doesNotMatch(outcome.reply[0] ?? '', /已经开始下载/);
  const facts = JSON.parse(lastPatch(scene.patches).factsJson ?? '{}') as Record<string, unknown>;
  assert.equal(facts.action, 'catching_up');
});

test('resume: 扫描建了任务 → started，任务 id 写进命令', async () => {
  const scene = resumeScene({
    scan: scanResult({ tasksCreated: 2, taskIds: [41, 42] }),
  });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'started');
  assert.match(outcome.reply[0] ?? '', /《测试剧》找到了，已经开始下载（4K 画质）。/);
  const patch = lastPatch(scene.patches);
  assert.deepEqual(patch.taskIds, [41, 42]);
  const facts = JSON.parse(patch.factsJson ?? '{}') as Record<string, unknown>;
  assert.equal(facts.tasksCreated, 2);
});

test('resume: 正在下载 → active，带进度且不新建任务', async () => {
  const scene = resumeScene({
    latest: taskSummary({ id: 30, state: 'downloading', progress_bytes: 40, total_bytes: 100 }),
  });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'active');
  assert.match(outcome.reply[0] ?? '', /正在下载，已经完成 40%/);
  assert.equal(scene.calls.retried.length, 0);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
});

test('resume: failed 任务 → retried，retry 复用同一条任务 id', async () => {
  const scene = resumeScene({ latest: taskSummary({ id: 30, state: 'failed' }) });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'retried');
  assert.deepEqual(scene.calls.retried, [30]);
  assert.match(outcome.reply[0] ?? '', /上次没下成，我已经重新开始了/);
  const patch = lastPatch(scene.patches);
  assert.deepEqual(patch.taskIds, [30]);
  const facts = JSON.parse(patch.factsJson ?? '{}') as Record<string, unknown>;
  assert.equal(facts.retriedTaskId, 30);
  assert.equal(facts.latestTaskId, 30);
});

test('resume: retry 失败 → retry_failed，不写任务 id', async () => {
  const scene = resumeScene({
    latest: taskSummary({ id: 30, state: 'cancelled' }),
    retriedOk: false,
  });
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'retry_failed');
  assert.match(outcome.reply[0] ?? '', /想重新开始但没成功/);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
});

test('resume: 0 命中且无任务 → no_candidate；零命中不创建任何业务行', async () => {
  const scene = resumeScene();
  const plan = await planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'no_candidate');
  assert.match(outcome.reply[0] ?? '', /暂时还没有可下载的新内容，我会继续帮你留意。/);
  // Zero hits write nothing beyond re-enabling the existing subscription and the
  // command bookkeeping: no drama, no seed, no candidate deletion, no task id.
  assert.equal(scene.calls.created, 0);
  assert.equal(scene.calls.seeded, 0);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
  assert.equal(scene.subscriptionWrites.length, 1, 'the resume only re-enables the stored row');
  assert.equal(scene.subscriptionWrites[0]?.enabled, true);
  assert.equal(
    scene.subscriptionWrites[0]?.allowSmallFiles,
    false,
    'the stored floor bypass is carried through, never invented',
  );
});

/* ------------------------------------------------------------------ */
/* acceptedSizePlan + its execution                                   */
/* ------------------------------------------------------------------ */

function acceptedSizeArgs() {
  return {
    kind: 'size_accept' as const,
    title: '破冰行动',
    sourceId: 3,
    sourceTitle: '破冰频道',
    sizeFloorBytes: MIB,
    dramaId: 7 as number | null,
    episodes: [sizeEpisode(46)],
    messages: [message('ice-46')],
  };
}

test('acceptedSizePlan: 接受体积问句 → subscribe 计划，origin 带发现消息', () => {
  const plan = acceptedSizePlan(acceptedSizeArgs(), 7);
  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;
  assert.equal(plan.dramaId, 7);
  assert.equal(plan.title, '破冰行动');
  assert.equal(plan.bind.status, 'bound');
  assert.equal(plan.bind.sourceId, 3);
  assert.equal(plan.origin.kind, 'accepted_size');
  if (plan.origin.kind !== 'accepted_size') return;
  assert.deepEqual(
    plan.origin.messages.map((item) => item.messageKey),
    ['ice-46'],
  );
});

test('executeWatchPlan: 接受体积 → 体积豁免订阅 + 重放发现消息 + 不重扫', async () => {
  const patches: WatchCommandPatch[] = [];
  const pendingPatches: WatchCommandPatch[] = [];
  const writes: Array<Record<string, unknown>> = [];
  const seeded: string[][] = [];
  const scans: string[] = [];
  let scanRequests = 0;
  const ctx: WatchExecutionContext = {
    commandId: 21,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    updatePendingCommand: (patch) => pendingPatches.push(patch),
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '破冰行动', aliases: [] }),
      readMediaType: () => 'tv',
      readDramaMediaType: () => 'tv',
      saveSubscription: (_dramaId, input) => {
        writes.push({ ...input });
        return subscription(600, { sourceId: input.sourceId, include: input.include });
      },
      seedDiscovered: (_subscriptionId, messages) =>
        seeded.push(messages.map((item) => item.messageKey)),
      scan: async () => {
        scans.push('scan');
        return { scan: scanResult(), error: null };
      },
      requestScan: () => {
        scanRequests += 1;
      },
    } as WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, acceptedSizePlan(acceptedSizeArgs(), 7));
  assert.equal(outcome.kind, 'subscribed');
  if (outcome.kind !== 'subscribed') return;
  assert.equal(outcome.dramaId, 7);
  assert.equal(outcome.subscriptionId, 600);
  assert.equal(outcome.reply.length, 1);
  assert.match(outcome.reply[0] ?? '', /好的，已接受小文件，正在为你回补\/下载《破冰行动》…/);

  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.allowSmallFiles, true, 'accept bypasses the size floor');
  assert.equal(writes[0]?.qualityPref, null, 'accept drops the quality preference');
  assert.deepEqual(writes[0]?.include, ['破冰行动']);
  assert.deepEqual(seeded, [['ice-46']], 'the discovery messages are re-ingested');
  assert.equal(scans.length, 0, 'no 4K rescan: an accepted question has no quality filter');
  assert.equal(scanRequests, 1);

  assert.deepEqual(pendingPatches, [
    { state: 'done', dramaId: 7, subscriptionId: 600, pendingAction: 'accept' },
  ]);
  assert.deepEqual(patches, [
    { command: 'accept', state: 'done', dramaId: 7, subscriptionId: 600 },
  ]);
});

test('executeWatchPlan: 小体积问句的 pending 与 state 落在同一个 patch（同一事务）', async () => {
  const plan = await planWatch({
    title: '破冰行动',
    settings: SETTINGS,
    deps: {
      bind: async () =>
        bindResult({
          status: 'no_match',
          matchedEpisodes: 0,
          candidates: [
            candidate({
              sourceId: 3,
              sourceTitle: '破冰频道',
              sizeBlocked: [sizeEpisode(46)],
              sizeBlockedMessages: [message('ice-46')],
            }),
          ],
          sizeBlocked: [sizeEpisode(46)],
          sizeBlockedMessages: [message('ice-46')],
        }),
    },
  });
  assert.equal(plan.kind, 'ask_size');
  if (plan.kind !== 'ask_size') return;

  const patches: WatchCommandPatch[] = [];
  const ctx: WatchExecutionContext = {
    commandId: 31,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    deps: { minDownloadSize: () => MIB } satisfies WatchExecuteDeps,
  };
  const outcome = await executeWatchPlan(ctx, plan);

  assert.equal(outcome.kind, 'asked_size');
  if (outcome.kind !== 'asked_size') return;
  assert.equal(outcome.title, '破冰行动');
  assert.equal(outcome.sourceId, 3);
  // The prompt is built from the same floor the pending question stores.
  const text = outcome.reply.join('\n');
  assert.match(text, /《破冰行动》找到了 1 集/);
  assert.match(text, /低于当前 1MB 下载下限/);
  assert.match(text, /回复「接受」或「取消」/);
  // One patch ⇒ the caller's writer persists the question and the state in one
  // transaction (the pre-refactor flow committed the question, then the state).
  assert.equal(patches.length, 1, 'pending + state must not be two writes');
  const patch = patches[0];
  assert.ok(patch);
  assert.equal(patch.state, 'awaiting_size_accept');
  assert.equal(patch.pending?.kind, 'size_accept');
  if (patch.pending?.kind !== 'size_accept') return;
  assert.equal(patch.pending.sourceId, 3);
  assert.deepEqual(patch.pending.messages.map((item) => item.messageKey), ['ice-46']);
});

test('executeWatchPlan: 元数据重绑 0 命中 → no_match/reason=rebind，带真实 dramaId', async () => {
  // A real plan: the new-title ladder proved hits with an `unknown` probe that
  // inferred variety, then the created drama was metadata-classified as tv and
  // the stricter tv re-bind found nothing.
  const plan = await planWatch({
    title: '测试剧',
    settings: SETTINGS,
    deps: {
      bind: async () => boundBind({ inferredMediaType: 'variety' }),
      getDrama: () => {
        throw new Error('a new title must not read an existing drama');
      },
      otherDramaTitles: () => {
        throw new Error('a new title must not read other drama titles');
      },
    },
  });
  assert.equal(plan.kind, 'subscribe');
  if (plan.kind !== 'subscribe') return;
  assert.equal(plan.origin.kind, 'discovery');

  const patches: WatchCommandPatch[] = [];
  const ctx: WatchExecutionContext = {
    commandId: 41,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    deps: {
      createDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      refreshMetadata: async () => undefined,
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      // The metadata re-bind (tv rules) finds nothing.
      bind: async () => bindResult({ status: 'no_match', candidates: [candidate()] }),
      saveSubscription: () => {
        throw new Error('a zero-hit execution must not write a subscription');
      },
      scan: async () => {
        throw new Error('a zero-hit execution must not scan');
      },
    } satisfies WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'rebind', 'a subscribe plan that ends as no_match is a rebind');
  assert.equal(outcome.dramaId, 7, 'the drama was created before the re-bind failed');
  assert.match(outcome.reply.join('\n'), /没找到《测试剧》。我看了现有的 1 个频道/);
  assert.deepEqual(patches, [
    { dramaId: 7 },
    { state: 'no_match', error: 'no_match' },
  ]);
});

test('executeWatchPlan: 选来源的计划无资源 → no_match/reason=rebind，不写订阅', async () => {
  // `选 N` on a stale source question: the chosen source holds nothing, so the
  // subscribe plan degrades at execution. Same reason, no subscription row.
  const plan = sourceChoicePlan(7, '测试剧', bindResult({ status: 'no_match' }));
  const patches: WatchCommandPatch[] = [];
  const ctx: WatchExecutionContext = {
    commandId: 42,
    settings: SETTINGS,
    updateCommand: (patch) => patches.push(patch),
    deps: {
      getDrama: () => dramaDto({ id: 7, title: '测试剧' }),
      readMediaType: () => 'tv',
      saveSubscription: () => {
        throw new Error('a zero-hit execution must not write a subscription');
      },
      scan: async () => {
        throw new Error('a zero-hit execution must not scan');
      },
    } satisfies WatchExecuteDeps,
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'rebind');
  assert.equal(outcome.dramaId, 7);
  assert.match(outcome.reply[0] ?? '', /没找到《测试剧》可以下载的资源，暂时不建追剧。/);
  assert.deepEqual(patches, [{ state: 'no_match', error: 'no_match' }]);
});

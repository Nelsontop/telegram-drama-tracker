/**
 * Slice 06 / S4 — watch is a plan value, and execution is facts → decision → writer.
 *
 * `planWatch` is driven directly with injected bind results, so every ladder rung
 * is asserted without a transport or a database:
 *   subscribe / ambiguous→auto-pick / ask_size / no_match / no_sources,
 *   ADR-0004 (0 hits ⇒ no writes) and the coverage-first auto-pick.
 *
 * `decideWatchStep` is pure: the resume ladder (all eight conclusions), the 4K
 * downgrade, the media-type backfill and the metadata rebind are asserted from a
 * facts literal alone — no context, no deps, no database.
 *
 * `executeWatchPlan` is driven with a *recording* writer and a facts stub, so a
 * test states what it expects to be written instead of stubbing 12 unrelated
 * functions: `calls.writes` is the executed write plan, `patches` is the command
 * bookkeeping. Every plan under test is produced by `planWatch` /
 * `acceptedSizePlan` / `sourceChoicePlan` — never by a hand-built literal — so the
 * plan and the outcome can never drift apart.
 *
 * Run: node --test --test-concurrency=1 server/test/84-watch-plan.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebMessage } from '../src/adapters/types.ts';
import type { DramaDTO, SubscriptionInput } from '../src/services/catalog.ts';
import type {
  BindCandidate,
  BindInput,
  BindResult,
  SizeBlockedMatch,
} from '../src/services/qq/bind.ts';
import type { ManualScanResult } from '../src/services/scheduler.ts';
import type { CommandOutcome } from '../src/services/qq/command-lifecycle.ts';
import { buildQqUserReplyTemplate } from '../src/services/qq/llm.ts';
import {
  acceptedSizePlan,
  decideWatchStep,
  executeWatchPlan,
  planWatch,
  sourceChoicePlan,
  type DecideInput,
  type DramaMediaType,
  type DramaTaskSummary,
  type WatchExecutionContext,
  type WatchExecuteDeps,
  type WatchFactsReader,
  type WatchCoverage,
  type ScanOptions,
  type WatchScanFacts,
  type WatchSubscription,
  type WatchWriter,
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

/** One facts snapshot, the only input a post-scan decision may see. */
function scanFacts(overrides: Partial<WatchScanFacts> = {}): WatchScanFacts {
  return {
    mediaType: 'tv',
    varietyFormat: null,
    coverage: coverageStub(),
    archivedCount: 0,
    latestTask: null,
    candidateStats: { matched: 0, needsReview: 0 },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* execution fixture: recording writer + facts stub                   */
/* ------------------------------------------------------------------ */

interface WriteCalls {
  /** Ordered log of the business writes the execution performed. */
  writes: string[];
  subscriptions: Array<{ dramaId: number; input: SubscriptionInput }>;
  created: string[];
  metadata: number[];
  aliases: number;
  backfills: Array<'tv' | 'variety' | 'movie'>;
  discovered: string[][];
  dropped: number[];
  requests: number[];
}

function recordingWriter(
  options: { backfillOk?: boolean } = {},
): { writer: WatchWriter; calls: WriteCalls } {
  const calls: WriteCalls = {
    writes: [],
    subscriptions: [],
    created: [],
    metadata: [],
    aliases: 0,
    backfills: [],
    discovered: [],
    dropped: [],
    requests: [],
  };
  const writer: WatchWriter = {
    createDrama: (title) => {
      calls.writes.push('createDrama');
      calls.created.push(title);
      return dramaDto({ id: 7, title });
    },
    refreshMetadata: async (dramaId) => {
      calls.writes.push('refreshMetadata');
      calls.metadata.push(dramaId);
    },
    persistAliases: (drama) => {
      calls.writes.push('persistAliases');
      calls.aliases += 1;
      return drama;
    },
    backfillMediaType: (_dramaId, inferred) => {
      calls.writes.push('backfillMediaType');
      calls.backfills.push(inferred);
      return options.backfillOk ?? true;
    },
    saveSubscription: (dramaId, input) => {
      calls.writes.push('saveSubscription');
      calls.subscriptions.push({ dramaId, input });
      return subscription(100 + calls.subscriptions.length, {
        sourceId: input.sourceId,
        include: input.include,
        qualityPref: input.qualityPref,
        enabled: input.enabled,
        allowSmallFiles: input.allowSmallFiles,
      });
    },
    seedDiscovered: (_subscriptionId, messages) => {
      calls.writes.push('seedDiscovered');
      calls.discovered.push(messages.map((item) => item.messageKey));
    },
    dropCandidates: (subscriptionId) => {
      calls.writes.push('dropCandidates');
      calls.dropped.push(subscriptionId);
    },
    requestScan: (subscriptionId) => {
      calls.writes.push('requestScan');
      calls.requests.push(subscriptionId);
    },
  };
  return { writer, calls };
}

interface FactsCalls {
  drama: number;
  mediaType: number;
  snapshots: Array<{ dramaId: number; subscriptionId: number }>;
}

interface ExecutionOptions {
  /** One snapshot (or one per `snapshot()` call, when a test needs two). */
  facts?: Partial<WatchScanFacts> | ((call: number) => Partial<WatchScanFacts>);
  /** Media type the `mediaType` probe answers (default `facts.mediaType`). */
  mediaTypeRead?: DramaMediaType;
  drama?: DramaDTO;
  catchup?: number;
  minSize?: number;
  writer?: { writer: WatchWriter; calls: WriteCalls };
  scan?: (subscriptionId: number, options: ScanOptions) => Promise<{
    scan: ManualScanResult | null;
    error: string | null;
  }>;
  bind?: (input: BindInput, sourceId?: number) => Promise<BindResult>;
  retryOk?: boolean;
  commandId?: number;
  updatePendingCommand?: boolean;
}

interface Execution {
  ctx: WatchExecutionContext;
  patches: CommandOutcome[];
  pendingPatches: CommandOutcome[];
  calls: WriteCalls;
  factsCalls: FactsCalls;
  retried: number[];
  scans: Array<Record<string, unknown>>;
  composed: string[];
}

/**
 * One execution with recording seams. A test overrides only what it asserts on:
 * `facts` (the snapshot numbers), `scan` (the scan result) and `writer` (nearly
 * never — the recorder is the assertion).
 */
function execution(options: ExecutionOptions = {}): Execution {
  const patches: CommandOutcome[] = [];
  const pendingPatches: CommandOutcome[] = [];
  const retried: number[] = [];
  const scans: Array<Record<string, unknown>> = [];
  const composed: string[] = [];
  const factsAt = (call: number): WatchScanFacts =>
    scanFacts(typeof options.facts === 'function' ? options.facts(call) : options.facts);
  const factsCalls: FactsCalls = { drama: 0, mediaType: 0, snapshots: [] };
  const recorded = options.writer ?? recordingWriter();
  const reader: WatchFactsReader = {
    drama: (dramaId) => {
      factsCalls.drama += 1;
      return options.drama ?? dramaDto({ id: dramaId, title: '测试剧' });
    },
    mediaType: () => {
      factsCalls.mediaType += 1;
      return options.mediaTypeRead ?? factsAt(0).mediaType;
    },
    minDownloadSizeBytes: () => options.minSize ?? MIB,
    initialCatchupRemaining: () => options.catchup ?? 0,
    snapshot: (input) => {
      factsCalls.snapshots.push(input);
      return factsAt(factsCalls.snapshots.length - 1);
    },
  };
  const ctx: WatchExecutionContext = {
    commandId: options.commandId ?? 11,
    settings: SETTINGS,
    answer: (outcome) => patches.push(outcome),
    ...(options.updatePendingCommand === false
      ? {}
      : { answerQuestion: (outcome: CommandOutcome) => pendingPatches.push(outcome) }),
    replyContext: { text: '想看 测试剧', groupOpenId: 'group-1' },
    deps: {
      facts: reader,
      writer: recorded.writer,
      scan: async (subscriptionId, scanOptions) => {
        scans.push({ ...scanOptions } as Record<string, unknown>);
        if (options.scan !== undefined) return options.scan(subscriptionId, scanOptions);
        return { scan: scanResult(), error: null };
      },
      ...(options.bind === undefined ? {} : { bind: options.bind }),
      retryTask: (taskId) => {
        retried.push(taskId);
        return { ok: options.retryOk ?? true };
      },
      composeReply: async ({ facts: replyFacts }) => {
        composed.push(replyFacts.actionTaken);
        return { text: buildQqUserReplyTemplate(replyFacts), source: 'template' };
      },
    } satisfies WatchExecuteDeps,
  };
  return {
    ctx,
    patches,
    pendingPatches,
    calls: recorded.calls,
    factsCalls,
    retried,
    scans,
    composed,
  };
}

function lastPatch(patches: CommandOutcome[]): CommandOutcome {
  const patch = patches[patches.length - 1];
  assert.ok(patch, 'the execution must book the command');
  return patch;
}

function patchFacts(patch: CommandOutcome): Record<string, unknown> {
  return JSON.parse(patch.factsJson ?? '{}') as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* decideWatchStep: the resume ladder (pure, no execution)            */
/* ------------------------------------------------------------------ */

function resumeInput(overrides: Partial<Extract<DecideInput, { phase: 'resume' }>> = {}) {
  return {
    phase: 'resume' as const,
    facts: scanFacts(),
    scanError: null,
    tasksCreated: 0,
    catchupRemaining: 0,
    retry: null,
    ...overrides,
  };
}

test('decide(resume)：八种结论各自由 facts 唯一决定', () => {
  // 1. scan error wins over every fact.
  assert.deepEqual(decideWatchStep(resumeInput({ scanError: 'scan boom' })), {
    kind: 'resume',
    action: 'scan_failed',
    retryTaskId: null,
  });
  // 2. complete (all known units archived).
  assert.deepEqual(
    decideWatchStep(
      resumeInput({
        facts: scanFacts({
          archivedCount: 8,
          coverage: coverageStub({ have: 8, totalKnown: true, missingTotal: 0 }),
        }),
      }),
    ),
    { kind: 'resume', action: 'already_done', retryTaskId: null },
  );
  // 3. first-creation catch-up still running.
  assert.deepEqual(decideWatchStep(resumeInput({ catchupRemaining: 3 })), {
    kind: 'resume',
    action: 'catching_up',
    retryTaskId: null,
  });
  // 4. this scan created tasks.
  assert.deepEqual(decideWatchStep(resumeInput({ tasksCreated: 2 })), {
    kind: 'resume',
    action: 'started',
    retryTaskId: null,
  });
  // 5. latest task holds a lease.
  assert.deepEqual(
    decideWatchStep(resumeInput({ facts: scanFacts({ latestTask: taskSummary() }) })),
    { kind: 'resume', action: 'active', retryTaskId: null },
  );
  // 6/7. a failed/cancelled task: retry first, then settle on the write result.
  const failed = scanFacts({ latestTask: taskSummary({ id: 30, state: 'failed' }) });
  assert.deepEqual(decideWatchStep(resumeInput({ facts: failed })), {
    kind: 'retry-task',
    taskId: 30,
  });
  assert.deepEqual(decideWatchStep(resumeInput({ facts: failed, retry: { ok: true } })), {
    kind: 'resume',
    action: 'retried',
    retryTaskId: 30,
  });
  assert.deepEqual(decideWatchStep(resumeInput({ facts: failed, retry: { ok: false } })), {
    kind: 'resume',
    action: 'retry_failed',
    retryTaskId: null,
  });
  // 8. nothing matched and no task exists.
  assert.deepEqual(decideWatchStep(resumeInput()), {
    kind: 'resume',
    action: 'no_candidate',
    retryTaskId: null,
  });
});

test('decide(resume)：优先级与 HEAD 的内联梯子一致（错误 > 完成 > 新任务 > 回补 > 活跃 > 重试）', () => {
  // An error outranks "complete": the coverage read is not trusted after a failure.
  assert.equal(
    (
      decideWatchStep(
        resumeInput({
          scanError: 'boom',
          tasksCreated: 3,
          facts: scanFacts({
            archivedCount: 8,
            coverage: coverageStub({ have: 8, totalKnown: true }),
          }),
        }),
      ) as { action: string }
    ).action,
    'scan_failed',
  );
  // Created tasks win over a background catch-up budget (`started`).
  assert.equal(
    (
      decideWatchStep(
        resumeInput({
          catchupRemaining: 2,
          tasksCreated: 1,
          facts: scanFacts({ latestTask: taskSummary() }),
        }),
      ) as { action: string }
    ).action,
    'started',
  );
  // With no task created, a pending catch-up still yields `catching_up`.
  assert.equal(
    (
      decideWatchStep(
        resumeInput({
          catchupRemaining: 2,
          tasksCreated: 0,
          facts: scanFacts({ latestTask: taskSummary() }),
        }),
      ) as { action: string }
    ).action,
    'catching_up',
  );
  // A movie is complete as soon as one file exists (task-19 rule).
  assert.equal(
    (
      decideWatchStep(
        resumeInput({
          facts: scanFacts({
            mediaType: 'movie',
            archivedCount: 1,
            coverage: coverageStub({ have: 1, totalKnown: false }),
          }),
        }),
      ) as { action: string }
    ).action,
    'already_done',
  );
  // An episodic drama with one file and unknown total is NOT complete.
  assert.equal(
    (
      decideWatchStep(
        resumeInput({
          facts: scanFacts({
            archivedCount: 1,
            coverage: coverageStub({ have: 1, totalKnown: false, missingTotal: 0 }),
          }),
        }),
      ) as { action: string }
    ).action,
    'no_candidate',
  );
});

test('decide(subscribe-after-scan)：只有「非电影 + 匹配 0 + 无错 + bind 未降级」才重扫', () => {
  const base = { phase: 'subscribe-after-scan' as const, scanError: null, qualityFallback: false };
  assert.deepEqual(decideWatchStep({ ...base, facts: scanFacts() }), {
    kind: 'rescan-without-quality',
  });
  assert.deepEqual(
    decideWatchStep({ ...base, facts: scanFacts({ candidateStats: { matched: 1, needsReview: 0 } }) }),
    { kind: 'stay' },
  );
  assert.deepEqual(decideWatchStep({ ...base, qualityFallback: true, facts: scanFacts() }), {
    kind: 'stay',
  });
  assert.deepEqual(decideWatchStep({ ...base, scanError: 'boom', facts: scanFacts() }), {
    kind: 'stay',
  });
  assert.deepEqual(
    decideWatchStep({ ...base, facts: scanFacts({ mediaType: 'movie' }) }),
    { kind: 'stay' },
    'a movie has no episode matches: it must never be rescanned for 4K',
  );
});

test('decide(media-type)：只有 discovery + 已推断 + 仍是 unknown 才回填', () => {
  const step = (origin: 'discovery' | 'accepted_size' | 'chosen_source', inferred: 'tv' | 'variety' | 'movie' | null, mediaType: DramaMediaType) =>
    decideWatchStep({ phase: 'media-type', origin, inferred, mediaType });
  assert.deepEqual(step('discovery', 'variety', 'unknown'), {
    kind: 'backfill-media-type',
    mediaType: 'variety',
  });
  assert.deepEqual(step('chosen_source', 'variety', 'unknown'), { kind: 'keep-media-type' });
  assert.deepEqual(step('accepted_size', 'tv', 'unknown'), { kind: 'keep-media-type' });
  assert.deepEqual(step('discovery', null, 'unknown'), { kind: 'keep-media-type' });
  assert.deepEqual(step('discovery', 'variety', 'tv'), { kind: 'keep-media-type' });
  assert.deepEqual(step('discovery', 'variety', 'movie'), { kind: 'keep-media-type' });
});

test('decide(rebind)：元数据类型与命中类型都已知且不同才重绑', () => {
  assert.deepEqual(decideWatchStep({ phase: 'rebind', metadataType: 'tv', hitType: 'variety' }), {
    kind: 'rebind',
    mediaType: 'tv',
  });
  assert.deepEqual(decideWatchStep({ phase: 'rebind', metadataType: 'tv', hitType: 'tv' }), {
    kind: 'keep-bind',
  });
  assert.deepEqual(decideWatchStep({ phase: 'rebind', metadataType: 'unknown', hitType: 'tv' }), {
    kind: 'keep-bind',
  });
  assert.deepEqual(decideWatchStep({ phase: 'rebind', metadataType: 'unknown', hitType: 'unknown' }), {
    kind: 'keep-bind',
  });
});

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
      // Reason for the two throws left in this file: the plan stage has no fact
      // snapshot, and a new-title plan must never reach these two existing-drama
      // reads. A no-op stub would silently hide a regression.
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
      // Same reason as above: the plan stage reads no drama for a zero-hit title.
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

  const scene = execution({ commandId: 5 });
  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'no_source');
  assert.equal('reason' in outcome, false, 'no_source is not a no_match');
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-source', error: 'no_sources' }]);
  assert.deepEqual(scene.calls.writes, [], 'a zero-hit reply writes no business row');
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
  // The recording writer *is* the assertion: every business write would show up
  // in `calls.writes`, so an empty log proves "no drama, no subscription, no
  // scan request" without a throw used as a probe.
  const scene = execution({ commandId: 42 });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'bind', 'the plan stage proved 0 hits: nothing was created');
  assert.equal(outcome.dramaId, null);
  assert.match(outcome.reply.join('\n'), /没找到《不存在的剧》/);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
  assert.deepEqual(scene.calls.writes, []);
  assert.equal(scene.scans.length, 0, 'a zero-hit plan never scans');
  assert.equal(scene.factsCalls.snapshots.length, 0, 'a zero-hit plan needs no facts');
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

  let scans = 0;
  const scene = execution({
    // First snapshot (after the 4K scan): nothing matched. Second (after the
    // rescan): one episode matched — that is what makes the fallback stick.
    facts: (call) => ({
      candidateStats: { matched: call === 0 ? 0 : 1, needsReview: 0 },
    }),
    scan: async () => {
      scans += 1;
      return scans === 1
        ? { scan: scanResult({ tasksCreated: 0, initialCatchupRemaining: 0 }), error: null }
        : { scan: scanResult({ tasksCreated: 1, taskIds: [5] }), error: null };
    },
  });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'subscribed');
  if (outcome.kind !== 'subscribed') return;
  assert.equal(outcome.subscriptionId, 102);
  assert.deepEqual(outcome.reply, [
    '《测试剧》找到了，已经开始下载（1080P 画质）。',
    '没找到 4K，先用现有最清楚的版本下载。',
  ]);
  assert.deepEqual(scene.calls.dropped, [102], 'rescan drops the 4K-judged candidates once');
  assert.equal(scene.calls.requests.length, 1);
  assert.equal(scene.scans.length, 2, 'the rescan is the only retry');
  assert.deepEqual(
    (scene.scans[0]?.seedMessages as WebMessage[] | undefined)?.map((item) => item.messageKey),
    ['m-1'],
    'the seed is re-derived from the plan bind, not carried as a stale plan field',
  );

  assert.equal(scene.calls.subscriptions.length, 2);
  assert.equal(scene.calls.subscriptions[0]?.input.qualityPref, '2160p');
  assert.equal(scene.calls.subscriptions[1]?.input.qualityPref, null, 'fallback drops the 4K filter');
  assert.equal(scene.calls.subscriptions[1]?.input.enabled, true);

  const last = lastPatch(scene.patches);
  assert.equal(last.kind, 'terminal');
  assert.equal(last.kind === 'terminal' ? last.reason : null, 'handled');
  assert.equal(last.subscriptionId, 102);
  assert.deepEqual(last.taskIds, [5]);
  const facts = patchFacts(last);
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

  const scene = execution({
    facts: scanFacts({ candidateStats: { matched: 0, needsReview: 0 } }),
    scan: async () => ({ scan: scanResult({ tasksCreated: 1, taskIds: [9] }), error: null }),
  });
  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'subscribed');
  assert.equal(scene.scans.length, 1);
  assert.deepEqual(
    scene.calls.subscriptions.map((item) => item.input.qualityPref),
    [null],
    'the 4K preference is dropped up front',
  );
  assert.deepEqual(scene.calls.dropped, [], 'a bind-level fallback must not rescan');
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
  function sceneFor() {
    return execution({
      drama: dramaDto({ id: 7, title: '未知剧' }),
      mediaTypeRead: 'unknown',
      facts: scanFacts({ mediaType: 'unknown', candidateStats: { matched: 1, needsReview: 0 } }),
      scan: async () => ({ scan: scanResult({ tasksCreated: 1, taskIds: [1] }), error: null }),
    });
  }

  // Source choice: the plan says never infer → no CAS write, no auto-recognition.
  const chosen = sceneFor();
  const chosenOutcome = await executeWatchPlan(chosen.ctx, chosenPlan);
  assert.equal(chosenOutcome.kind, 'subscribed');
  assert.deepEqual(chosen.calls.backfills, [], 'choosing a source must not change media_type');
  assert.doesNotMatch(chosenOutcome.reply.join('\n'), /已自动识别/);
  assert.equal('inferredMediaType' in patchFacts(lastPatch(chosen.patches)), false);

  // Default watch ladder: the discovery plan still infers media_type.
  const watched = sceneFor();
  const watchOutcome = await executeWatchPlan(watched.ctx, discoveryPlan);
  assert.equal(watchOutcome.kind, 'subscribed');
  assert.deepEqual(watched.calls.backfills, ['variety'], 'the default watch path infers media_type');
  assert.match(watchOutcome.reply.join('\n'), /已自动识别为综艺节目。/);
  assert.equal(patchFacts(lastPatch(watched.patches)).inferredMediaType, 'variety');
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
      // Plan-stage "must not read" probes: the resume plan is decided from the
      // stored subscription alone, so none of these three may run.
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
/* executeWatchPlan: the resume ladder end to end                     */
/* ------------------------------------------------------------------ */

function resumePlan() {
  return planWatch({ dramaId: 7, existing: subscription(55), settings: SETTINGS });
}

test('resume: 已全部入库 → already_done，且不新建剧/任务', async () => {
  const scene = execution({
    facts: scanFacts({
      archivedCount: 8,
      coverage: coverageStub({ have: 8, totalKnown: true, missingTotal: 0 }),
    }),
  });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'already_done');
  assert.equal(scene.calls.created.length, 0);
  assert.equal(scene.scans.length, 1);
  assert.equal(scene.calls.requests.length, 1, 'the next tick must continue the catch-up');
  assert.match(outcome.reply[0] ?? '', /《测试剧》已经全部入库了，不用再下啦。/);
  const patch = lastPatch(scene.patches);
  assert.equal(patch.kind, 'terminal');
  assert.equal(patch.kind === 'terminal' ? patch.reason : null, 'handled');
  assert.equal(patch.subscriptionId, 101, 'the command row is the only carrier of that id');
  assert.deepEqual(patch.taskIds, []);
  assert.equal(patch.error, null);
  const facts = patchFacts(patch);
  assert.equal(facts.action, 'already_done');
  assert.equal(facts.source, 'template');
  assert.equal(facts.archivedCount, 8);
});

test('resume: 首建回补未完成 → catching_up，不得说已经开始下载', async () => {
  const scene = execution({
    catchup: 3,
    scan: async () => ({ scan: scanResult({ initialCatchupRemaining: 3 }), error: null }),
  });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'catching_up');
  assert.match(
    outcome.reply[0] ?? '',
    /《测试剧》找到了，正在回补更早的集数，扫完会一次性开始下载。/,
  );
  assert.doesNotMatch(outcome.reply[0] ?? '', /已经开始下载/);
  assert.equal(patchFacts(lastPatch(scene.patches)).action, 'catching_up');
});

test('resume: 扫描建了任务 → started，任务 id 写进命令', async () => {
  const scene = execution({
    scan: async () => ({ scan: scanResult({ tasksCreated: 2, taskIds: [41, 42] }), error: null }),
  });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'started');
  assert.match(outcome.reply[0] ?? '', /《测试剧》找到了，已经开始下载（4K 画质）。/);
  const patch = lastPatch(scene.patches);
  assert.deepEqual(patch.taskIds, [41, 42]);
  assert.equal(patchFacts(patch).tasksCreated, 2);
});

test('resume: 正在下载 → active，带进度且不新建任务', async () => {
  const scene = execution({
    facts: scanFacts({
      latestTask: taskSummary({ id: 30, state: 'downloading', progress_bytes: 40, total_bytes: 100 }),
    }),
  });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'active');
  assert.match(outcome.reply[0] ?? '', /正在下载，已经完成 40%/);
  assert.deepEqual(scene.retried, []);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
});

test('resume: failed 任务 → retried，retry 复用同一条任务 id', async () => {
  const scene = execution({ facts: scanFacts({ latestTask: taskSummary({ id: 30, state: 'failed' }) }) });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'retried');
  assert.deepEqual(scene.retried, [30]);
  assert.match(outcome.reply[0] ?? '', /上次没下成，我已经重新开始了/);
  const patch = lastPatch(scene.patches);
  assert.deepEqual(patch.taskIds, [30]);
  const facts = patchFacts(patch);
  assert.equal(facts.retriedTaskId, 30);
  assert.equal(facts.latestTaskId, 30);
});

test('resume: retry 失败 → retry_failed，不写任务 id', async () => {
  const scene = execution({
    facts: scanFacts({ latestTask: taskSummary({ id: 30, state: 'cancelled' }) }),
    retryOk: false,
  });
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'retry_failed');
  assert.match(outcome.reply[0] ?? '', /想重新开始但没成功/);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
  assert.equal(patchFacts(lastPatch(scene.patches)).retriedTaskId, null);
});

test('resume: 0 命中且无任务 → no_candidate；零命中不创建任何业务行', async () => {
  const scene = execution();
  const outcome = await executeWatchPlan(scene.ctx, await resumePlan());

  assert.equal(outcome.kind, 'resumed');
  if (outcome.kind !== 'resumed') return;
  assert.equal(outcome.action, 'no_candidate');
  assert.match(outcome.reply[0] ?? '', /暂时还没有可下载的新内容，我会继续帮你留意。/);
  // Zero hits write nothing beyond re-enabling the existing subscription and the
  // command bookkeeping: no drama, no seed, no candidate deletion, no task id.
  assert.deepEqual(scene.calls.writes, ['saveSubscription', 'requestScan']);
  assert.deepEqual(lastPatch(scene.patches).taskIds, []);
  assert.equal(scene.calls.subscriptions.length, 1, 'the resume only re-enables the stored row');
  assert.equal(scene.calls.subscriptions[0]?.input.enabled, true);
  assert.equal(
    scene.calls.subscriptions[0]?.input.allowSmallFiles,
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
  const scene = execution({
    commandId: 21,
    drama: dramaDto({ id: 7, title: '破冰行动', aliases: [] }),
  });
  const outcome = await executeWatchPlan(scene.ctx, acceptedSizePlan(acceptedSizeArgs(), 7));

  assert.equal(outcome.kind, 'subscribed');
  if (outcome.kind !== 'subscribed') return;
  assert.equal(outcome.dramaId, 7);
  assert.equal(outcome.subscriptionId, 101);
  assert.equal(outcome.reply.length, 1);
  assert.match(outcome.reply[0] ?? '', /好的，已接受小文件，正在为你回补\/下载《破冰行动》…/);

  assert.equal(scene.calls.subscriptions.length, 1);
  assert.equal(scene.calls.subscriptions[0]?.input.allowSmallFiles, true, 'accept bypasses the size floor');
  assert.equal(scene.calls.subscriptions[0]?.input.qualityPref, null, 'accept drops the quality preference');
  assert.deepEqual(scene.calls.subscriptions[0]?.input.include, ['破冰行动']);
  assert.deepEqual(scene.calls.discovered, [['ice-46']], 'the discovery messages are re-ingested');
  assert.equal(scene.scans.length, 0, 'no 4K rescan: an accepted question has no quality filter');
  assert.equal(scene.calls.requests.length, 1);

  assert.deepEqual(scene.pendingPatches, [
    { kind: 'terminal', reason: 'handled', dramaId: 7, subscriptionId: 101, pendingAction: 'accept' },
  ]);
  assert.deepEqual(scene.patches, [
    { kind: 'terminal', reason: 'handled', command: 'accept', dramaId: 7, subscriptionId: 101 },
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

  const scene = execution({ commandId: 31, minSize: MIB });
  const outcome = await executeWatchPlan(scene.ctx, plan);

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
  assert.equal(scene.patches.length, 1, 'pending + state must not be two writes');
  const patch = scene.patches[0];
  assert.ok(patch);
  assert.equal(patch.kind, 'awaiting');
  if (patch.kind !== 'awaiting') return;
  assert.equal(patch.question.kind, 'size_accept');
  if (patch.question.kind !== 'size_accept') return;
  assert.equal(patch.question.sourceId, 3);
  assert.deepEqual(patch.question.messages.map((item) => item.messageKey), ['ice-46']);
  assert.deepEqual(scene.calls.writes, [], 'a question writes no business row');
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
      // Plan-stage probes, same reason as the first test: a new-title ladder
      // reads no existing drama, and a silent stub would hide a regression.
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

  // The metadata re-bind (tv rules) finds nothing; the bind seam answers twice.
  const binds: Array<{ sourceId?: number }> = [];
  const scene = execution({
    commandId: 41,
    drama: dramaDto({ id: 7, title: '测试剧' }),
    mediaTypeRead: 'tv',
    bind: async (_input, sourceId) => {
      binds.push({ ...(sourceId === undefined ? {} : { sourceId }) });
      return bindResult({ status: 'no_match', candidates: [candidate()] });
    },
  });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'rebind', 'a subscribe plan that ends as no_match is a rebind');
  assert.equal(outcome.dramaId, 7, 'the drama was created before the re-bind failed');
  assert.match(outcome.reply.join('\n'), /没找到《测试剧》。我看了现有的 1 个频道/);
  assert.deepEqual(scene.patches, [
    { kind: 'unchanged', dramaId: 7 },
    { kind: 'terminal', reason: 'no-match', error: 'no_match' },
  ]);
  assert.deepEqual(scene.calls.writes, ['createDrama', 'refreshMetadata'], 'no subscription after a failed rebind');
  assert.equal(binds.length, 1, 'exactly one metadata re-bind');
  assert.equal(scene.scans.length, 0, 'a failed rebind never scans');
});

test('executeWatchPlan: 选来源的计划无资源 → no_match/reason=rebind，不写订阅', async () => {
  // `选 N` on a stale source question: the chosen source holds nothing, so the
  // subscribe plan degrades at execution. Same reason, no subscription row.
  const plan = sourceChoicePlan(7, '测试剧', bindResult({ status: 'no_match' }));
  const scene = execution({ commandId: 42, drama: dramaDto({ id: 7, title: '测试剧' }) });
  const outcome = await executeWatchPlan(scene.ctx, plan);

  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'rebind');
  assert.equal(outcome.dramaId, 7);
  assert.match(outcome.reply[0] ?? '', /没找到《测试剧》可以下载的资源，暂时不建追剧。/);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
  assert.deepEqual(scene.calls.writes, []);
  assert.equal(scene.scans.length, 0);
});

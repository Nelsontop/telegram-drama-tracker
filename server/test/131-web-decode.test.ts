/**
 * c5 — the web decode module's test surface.
 *
 * Before this slice, `web/src/api.ts` decoded every reply inline: 16 `normalise*`
 * helpers and 22 `unwrapList`/`unwrapObject` key guesses were unreachable from a
 * test (`server/test/127` only drives `request`), so no payload variant was ever
 * pinned. `web/src/decode.ts` now owns that knowledge behind three functions —
 * `readObject` / `readList` / `readPage` — and this suite feeds fixtures straight
 * through them: no server, no browser, no HTTP.
 *
 * What each block is for:
 *
 * - envelope forms: `{ shape }` and the bare payload must decode the same;
 * - variant tolerance per shape: legacy spellings, `number | string` counters,
 *   string rows, `null` where an object was expected;
 * - broken envelopes: the shapes that used to throw an `ApiError` still throw,
 *   carrying `status`/`code` (`toApiError` in `api.ts` lifts them);
 * - purity: a frozen payload decodes without a write.
 *
 * The list is deliberately shape-driven, not function-driven: these are the facts
 * `api.ts` callers depend on, not the helpers that produce them.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readList, readObject, readPage } from '../../web/src/decode.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** The failure facts `toApiError` lifts onto `ApiError`. */
function thrownFacts(run: () => unknown): { status?: unknown; code?: unknown; message: string } {
  try {
    run();
  } catch (error) {
    const shaped = error as Error & { status?: unknown; code?: unknown };
    return { status: shaped.status, code: shaped.code, message: shaped.message };
  }
  throw new Error('expected the decoder to reject this payload');
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A complete `/api/settings` response body (every shared field + envelope). */
function settingsPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const diagnosis = {
    path: '/mnt/media',
    kind: 'media',
    ok: true,
    writable: true,
    readable: true,
    identityLabel: 'drama-test',
    identityMatches: true,
    freeBytes: 1024,
    reason: null,
    checkedAt: '2026-12-19T00:00:00.000Z',
  };
  return {
    timezone: 'Asia/Shanghai',
    downloadsDir: '/mnt/downloads',
    mediaDir: '/mnt/media',
    mediaIdentityLabel: 'drama-test',
    schedulerIntervalSeconds: 3600,
    maxTaskAttempts: 3,
    autoArchive: true,
    minDownloadSizeMb: 500,
    preferSmallerSameResolution: true,
    allowLanAccess: true,
    networkProxyEnabled: false,
    networkProxyHost: '',
    networkProxyPort: null,
    networkProxyProtocol: 'socks5',
    qqBotEnabled: false,
    qqBotProvider: 'official',
    qqBotAppId: '',
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: true,
    qqRateLimitPerUserPerMinute: 5,
    qqRateLimitPerGroupPerMinute: 20,
    qqLlmEnabled: false,
    qqLlmBaseUrl: 'https://example.invalid/v1',
    qqLlmModel: 'test-model',
    qqLlmTimeoutMs: 8000,
    qqDevEnabled: false,
    qqDevGroupAllowlist: [],
    qqDevOwnerOpenIds: [],
    qqDevAutoMergeEnabled: false,
    qqDevPhaseCEnabled: false,
    qqDevMaxRuntimeMinutes: 60,
    qqDevDailyLimit: 3,
    qqDevHourlyPerGroup: 1,
    qqDevClarifyTimeoutMinutes: 30,
    qqDevMaxClarifyRounds: 2,
    botQueryEnabled: true,
    botQueryUsername: 'Youxiu_bot',
    botQueryTimeoutMs: 20000,
    botQueryCacheTtlSeconds: 1800,
    botQueryMaxPages: 3,
    qqWatchBotFallbackEnabled: true,
    qqBotFallbackQueueEnabled: true,
    opsWatchdogEnabled: false,
    opsWatchdogAutoFixEnabled: false,
    opsWatchdogIntervalSeconds: 120,
    opsWatchdogSettleMinutes: 30,
    opsWatchdogDailyJobLimit: 2,
    opsWatchdogProbeUrl: '',
    webhookEnabled: false,
    webhookUrl: '',
    webhookEvents: 'alert,incident',
    webhookSecretSet: false,
    storage: {
      downloads: { ...diagnosis, path: '/mnt/downloads', kind: 'downloads' },
      media: diagnosis,
    },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* envelope forms                                                      */
/* ------------------------------------------------------------------ */

test('readObject: `{ drama }` 包裹与裸对象解码结果一致', () => {
  const drama = { id: 7, title: '尚公主', status: 'watching' };
  const wrapped = readObject({ drama }, 'drama');
  const bare = readObject(drama, 'drama');
  assert.deepEqual(wrapped, drama);
  assert.deepEqual(bare, drama);
});

test('readObject: 未知字段不炸，且原样保留（未来字段不会被丢弃）', () => {
  const payload = {
    drama: { id: 9, title: '未知字段测试', futureField: { nested: [1, 2] }, seasonNumber: 1 },
  };
  const decoded = readObject(payload, 'drama') as unknown as Record<string, unknown>;
  assert.equal(decoded.id, 9);
  assert.deepEqual(decoded.futureField, { nested: [1, 2] });
  assert.equal(decoded.seasonNumber, 1);
});

test('readList: 裸数组、`{ dramas: [...] }`、非数组三种回复都收敛成数组', () => {
  const rows = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(readList(rows, 'dramas'), rows);
  assert.deepEqual(readList({ dramas: rows }, 'dramas'), rows);
  assert.deepEqual(readList({ drama: rows[0] }, 'dramas'), []);
  assert.deepEqual(readList(null, 'dramas'), []);
});

test('readList: 别名键（backups / items）都认', () => {
  const rows = [{ id: 3 }];
  assert.deepEqual(readList({ backups: rows }, 'backups'), rows);
  assert.deepEqual(readList({ items: rows }, 'backups'), rows);
});

/* ------------------------------------------------------------------ */
/* per-shape variant tolerance                                         */
/* ------------------------------------------------------------------ */

test('settings: `{ settings }` 与裸对象等价，完整公开字段 + envelope 才通过校验', () => {
  const settings = settingsPayload();
  assert.deepEqual(readObject({ settings }, 'settings'), settings);
  assert.deepEqual(readObject(settings, 'settings'), settings);

  // 废弃/密钥字段不属于公开形状：解码结果不会带出它们。
  const decoded = readObject(
    settingsPayload({ workerConcurrency: 4, webhookSecret: 'plaintext' }),
    'settings',
  ) as unknown as Record<string, unknown>;
  assert.equal('workerConcurrency' in decoded, false);
  assert.equal('webhookSecret' in decoded, false);

  // 坏 envelope / 缺字段 / 错类型 / 坏 storage 都走统一 DecodeError。
  for (const bad of [
    { settings: [] },
    { settings: {} },
    settingsPayload({ webhookSecretSet: 'yes' }),
    settingsPayload({ qqDefaultQuality: '8k' }),
    settingsPayload({ qqDevGroupAllowlist: ['ok', 1] }),
    settingsPayload({ storage: { downloads: null, media: null } }),
  ]) {
    const facts = thrownFacts(() => readObject(bad, 'settings'));
    assert.equal(facts.status, 0);
    assert.equal(facts.code, 'bad_response');
    assert.match(facts.message, /设置响应格式异常/);
  }
});

test('setupStatus: 缺字段/非字符串管理员名收敛成 null，未知类型布尔化', () => {
  assert.deepEqual(readObject({}, 'setupStatus'), { initialized: false, adminUsername: null });
  assert.deepEqual(readObject({ initialized: 'yes', adminUsername: 42 }, 'setupStatus'), {
    initialized: true,
    adminUsername: null,
  });
});

test('telegramStatus: state 支持字符串/对象两种旧写法，缺省为 disconnected', () => {
  assert.deepEqual(readObject({}, 'telegramStatus').status, { state: 'disconnected' });
  assert.deepEqual(readObject({ status: 'ready' }, 'telegramStatus').status, { state: 'ready' });
  assert.deepEqual(
    readObject({ status: { state: 'qr_pending', mode: 'web' } }, 'telegramStatus').status,
    { state: 'qr_pending', mode: 'web' },
  );
  // profile/sources 不是对象时不能炸，只收敛成空对象。
  assert.deepEqual(readObject({ profile: null, sources: 'x' }, 'telegramStatus').profile, {});
});

test('telegramQr: 缺 dataUrl 抛 404/qr_unavailable，缺过期时间收敛成空串', () => {
  const facts = thrownFacts(() => readObject({ qr: { expiresAt: '2026-01-01T00:00:00Z' } }, 'telegramQr'));
  assert.equal(facts.status, 404);
  assert.equal(facts.code, 'qr_unavailable');
  assert.deepEqual(readObject({ qr: { dataUrl: 'data:image/png;base64,AA' } }, 'telegramQr'), {
    dataUrl: 'data:image/png;base64,AA',
    expiresAt: '',
  });
});

test('telegramDiagnostics: 频道行支持字符串旧形态，两种列表各自收敛', () => {
  const decoded = readObject(
    { channels: { accessible: ['demo_channel', { channelKey: 'b', title: 'B', accessible: true }] } },
    'telegramDiagnostics',
  );
  assert.deepEqual(decoded.channels?.accessible?.[0], { channelKey: 'demo_channel', title: 'demo_channel' });
  assert.equal(decoded.channels?.accessible?.[1]?.channelKey, 'b');
  assert.equal(decoded.channels?.accessible?.[1]?.accessible, true);
  assert.deepEqual(decoded.channels?.inaccessible, []);
});

test('sourceScan: scanned 接受 boolean|number，字符串与缺失都留 undefined', () => {
  assert.equal(readObject({ scanned: true }, 'sourceScan').scanned, true);
  assert.equal(readObject({ scanned: 3 }, 'sourceScan').scanned, 3);
  assert.equal(readObject({ scanned: 'yes' }, 'sourceScan').scanned, undefined);
  assert.equal(readObject({ messages: '12' }, 'sourceScan').messages, undefined);
});

test('metadataRefresh: 单条 suggestion/多条 suggestions 合并，legacy applied 数值不被丢掉', () => {
  const merged = readObject({ suggestion: { provider: 'douban', total_episodes: 24 } }, 'metadataRefresh');
  assert.equal(merged.suggestion?.provider, 'douban');
  assert.equal(merged.suggestion?.totalEpisodes, 24);
  assert.equal(merged.suggestions?.length, 1);

  const legacy = readObject(
    { applied: { totalEpisodes: 12, poster: true }, suggestions: [{ provider: 'baike' }] },
    'metadataRefresh',
  );
  assert.equal(legacy.applied?.totalEpisodes, 12);
  assert.equal(legacy.applied?.poster, true);

  const shaped = readObject(
    { applied: { totalEpisodes: { before: null, after: 16 }, poster: { replaced: true } } },
    'metadataRefresh',
  );
  assert.deepEqual(shaped.applied?.totalEpisodes, { before: null, after: 16 });
  assert.deepEqual(shaped.applied?.poster, { replaced: true });

  // 空 applied 不生成半截对象。
  assert.equal(readObject({}, 'metadataRefresh').applied, undefined);
});

test('manualScan: 数字字符串计数被强转，缺 candidateId 的 sizeBlocked 行被丢弃', () => {
  const decoded = readObject(
    {
      scan: { scanned: '5', ingested: '2', tasksCreated: 1, taskIds: [11], tasksRetried: '0' },
      subscription: { id: '4', enabled: 1 },
      sizeBlocked: [{ season: 1, episode: 2 }, { candidateId: 8, sizeBytes: 100 }],
      sizeFloorBytes: '2048',
    },
    'manualScan',
  );
  assert.equal(decoded.scan.scanned, 5);
  assert.equal(decoded.scan.ingested, 2);
  assert.equal(decoded.scan.tasksRetried, 0);
  assert.deepEqual(decoded.scan.taskIds, [11]);
  assert.deepEqual(decoded.scan.retriedTaskIds, []);
  assert.deepEqual(decoded.subscription, { id: 4, enabled: true });
  assert.equal(decoded.sizeBlocked?.length, 1);
  assert.equal(decoded.sizeBlocked?.[0]?.candidateId, 8);
  assert.equal(decoded.sizeBlocked?.[0]?.sizeBytes, 100);
});

test('botSearch: 缺 token/index 的结果行被丢弃，ctx 只补服务端没回显的 query/page', () => {
  const decoded = readObject(
    {
      results: [{ index: 1, title: 'A', token: 'tok-a' }, { title: '没有 token' }, { token: '没有 index' }],
      totalCount: '7',
    },
    'botSearch',
    { query: '尚公主', page: 2 },
  );
  assert.equal(decoded.results.length, 1);
  assert.equal(decoded.results[0]?.token, 'tok-a');
  assert.equal(decoded.query, '尚公主');
  assert.equal(decoded.page, 2);
  assert.equal(decoded.totalCount, 1);
  assert.equal(decoded.totalPages, 1);
  assert.equal(decoded.cached, false);

  const echoed = readObject({ query: 'x', page: 3, results: [] }, 'botSearch', { query: 'y', page: 9 });
  assert.equal(echoed.query, 'x');
  assert.equal(echoed.page, 3);
});

test('qqStatus: snake_case 别名、缺省值、以及 status/config 的 appIdMasked 互填', () => {
  const decoded = readObject(
    {
      status: { enabled: true, last_error: 'x', app_id_masked: null },
      config: { app_id_masked: 'wx***01', rate_limit_per_user_per_minute: '6' },
      groups: ['openid-1', { group_openid: 'openid-2', whitelist: true }],
      modules: { workflow: true, progress: 0 },
      checked_at: '2026-12-06T00:00:00Z',
    },
    'qqStatus',
  );
  assert.equal(decoded.status.enabled, true);
  assert.equal(decoded.status.lastError, 'x');
  assert.equal(decoded.status.appIdMasked, 'wx***01');
  assert.equal(decoded.config.appIdMasked, 'wx***01');
  assert.equal(decoded.config.rateLimitPerUserPerMinute, 5);
  assert.equal(decoded.config.llmTimeoutMs, 6000);
  assert.equal(decoded.groups.length, 2);
  assert.deepEqual(decoded.groups[0], {
    groupOpenId: 'openid-1',
    title: null,
    allowed: false,
    defaultSourceId: null,
    firstSeenAt: '',
    lastSeenAt: '',
  });
  assert.equal(decoded.groups[1]?.allowed, true);
  // 布尔位只认真正的 boolean：`0`/`1` 不算 true（与旧 `asBoolean` 一致）。
  assert.deepEqual(decoded.modules, { workflow: true, progress: false });
  assert.equal(decoded.groupCount, 2);
  assert.equal(decoded.delivery.pending, 0);
  assert.equal(decoded.checkedAt, '2026-12-06T00:00:00Z');
});

test('readList(qqGroups): 无 openid 的行被丢弃，字符串行保留', () => {
  const rows = readList({ groups: ['a', { title: '没有 id' }, { groupId: 'b' }] }, 'qqGroups');
  assert.deepEqual(
    rows.map((row) => row.groupOpenId),
    ['a', 'b'],
  );
});

test('taskPage/taskDetail: 分页计数只留数字，`{task}` 包裹与裸行等价', () => {
  const page = readObject({ tasks: [{ id: 1 }], counts: { queued: '2', error: 1, bad: 'x' } }, 'taskPage');
  assert.deepEqual(page.counts, { error: 1 });
  assert.equal(page.total, 1);

  assert.deepEqual(readObject({ task: { id: 5 } }, 'taskDetail'), { task: { id: 5 } });
  assert.deepEqual(readObject({ id: 5 }, 'taskDetail'), { task: { id: 5 } });
});

test('libraryDrama: group/library/裸对象/回退成 groups 首项，四种回复都能落成一组', () => {
  const group = { dramaId: 1, title: 'A', seasons: [] };
  assert.deepEqual(readObject({ group }, 'libraryDrama'), group);
  assert.deepEqual(readObject({ library: group }, 'libraryDrama'), group);
  assert.deepEqual(readObject(group, 'libraryDrama'), group);
  assert.deepEqual(readObject({ groups: [group] }, 'libraryDrama'), group);
  assert.equal(readObject({}, 'libraryDrama'), null);
});

test('mediaProblemPage: 问题行保留、坏行丢弃，counts 缺省 0，窗口回显走 ctx/页面口径', () => {
  const decoded = readObject(
    {
      problems: [{ mediaFileId: 7, outcome: 'missing', relativePath: 'a.mp4' }, null, 'bad'],
      total: '9',
      truncated: 1,
      counts: { missing: 3, size_mismatch: '2', hash_mismatch: 4, other: 9 },
    },
    'mediaProblemPage',
  );
  assert.equal(decoded.problems.length, 1);
  assert.equal(decoded.problems[0]!.mediaFileId, 7);
  assert.equal(decoded.problems[0]!.relativePath, 'a.mp4');
  assert.equal(decoded.total, 1, '非数字 total 回退为有效行数');
  assert.equal(decoded.limit, 20);
  assert.equal(decoded.offset, 0);
  assert.equal(decoded.truncated, false, '只有严格 true 才是 truncated');
  assert.deepEqual(decoded.counts, { missing: 3, size_mismatch: 0, hash_mismatch: 4 });

  const full = readObject(
    {
      problems: [],
      total: 45,
      limit: 20,
      offset: 20,
      truncated: true,
      counts: { missing: 45 },
    },
    'mediaProblemPage',
  );
  assert.equal(full.total, 45);
  assert.equal(full.offset, 20);
  assert.equal(full.truncated, true);
  assert.equal(full.counts.missing, 45);
  assert.equal(full.counts.size_mismatch, 0);
  assert.equal(full.counts.hash_mismatch, 0);

  const fromCtx = readObject({ problems: [] }, 'mediaProblemPage', { limit: 20, offset: 40 });
  assert.equal(fromCtx.limit, 20);
  assert.equal(fromCtx.offset, 40);
  assert.equal(readObject({}, 'mediaProblemPage').total, 0);
});

test('inventoryScanResult: 计数缺省 0、limit 走 ctx/200、hash 严格布尔、samples 过滤坏行', () => {
  const decoded = readObject(
    {
      checked: 200,
      ok: '180',
      restored: 3,
      scannedAt: '2026-12-19T00:00:00.000Z',
      hash: 'yes',
      samples: [{ mediaFileId: 1, outcome: 'missing' }, null],
    },
    'inventoryScanResult',
  );
  assert.equal(decoded.checked, 200);
  assert.equal(decoded.ok, 0, '数字字符串不修复');
  assert.equal(decoded.restored, 3);
  assert.equal(decoded.limit, 200);
  assert.equal(decoded.offset, 0);
  assert.equal(decoded.hash, false);
  assert.equal(decoded.samples.length, 1);
  assert.equal(decoded.samples[0]!.mediaFileId, 1);

  const echoed = readObject(
    { checked: 5, limit: 20, offset: 40, hash: true, scannedAt: 'now', samples: [] },
    'inventoryScanResult',
    { limit: 200, offset: 0 },
  );
  assert.equal(echoed.limit, 20);
  assert.equal(echoed.offset, 40);
  assert.equal(echoed.hash, true);
  assert.equal(echoed.scannedAt, 'now');

  const empty = readObject({}, 'inventoryScanResult', { limit: 50, offset: 10 });
  assert.equal(empty.checked, 0);
  assert.equal(empty.ok, 0);
  assert.equal(empty.limit, 50);
  assert.equal(empty.offset, 10);
  assert.equal(empty.hash, false);
  assert.deepEqual(empty.samples, []);
  assert.equal(typeof empty.scannedAt, 'string');
  assert.ok(empty.scannedAt.length > 0);
});

/* ------------------------------------------------------------------ */
/* broken envelopes keep their failure facts                           */
/* ------------------------------------------------------------------ */

test('devJob/devLogs: 坏 envelope 抛 bad_response，日志可从 text 反推行并补 jobId', () => {
  const broken = thrownFacts(() =>
    readObject({ job: { status: 'running' } }, 'devJob', { message: '创建开发任务的响应格式异常' }),
  );
  assert.equal(broken.status, 0);
  assert.equal(broken.code, 'bad_response');
  assert.equal(broken.message, '创建开发任务的响应格式异常');

  const logs = readObject({ text: 'a\nb' }, 'devLogs', { jobId: 42 });
  assert.equal(logs.jobId, 42);
  assert.deepEqual(logs.lines, ['a', 'b']);
  assert.equal(logs.empty, false);

  const empty = readObject({ lines: [1, null, 'x'] }, 'devLogs', { jobId: 7 });
  assert.deepEqual(empty.lines, ['x']);
  assert.deepEqual(empty.files, []);
});

test('botResource/botImport: 缺关键字段时抛 bad_response（不是静默给空串）', () => {
  const resource = thrownFacts(() => readObject({ token: 't' }, 'botResource'));
  assert.equal(resource.code, 'bad_response');
  assert.match(resource.message, /文件名/);

  const imported = thrownFacts(() => readObject({ dramaId: 1, episodeId: 2 }, 'botImport'));
  assert.equal(imported.code, 'bad_response');
  assert.equal(
    readObject({ dramaId: 1, episodeId: 2, candidateId: 3 }, 'botImport').duplicate,
    false,
  );
});

test('taskDelete: 服务端省略 id 时用 ctx 补齐，ok 缺省为 true', () => {
  assert.deepEqual(readObject({}, 'taskDelete', { id: 12 }), { ok: true, id: 12 });
  assert.deepEqual(readObject({ ok: false, id: 13 }, 'taskDelete', { id: 12 }), { ok: false, id: 13 });
});

test('hint: code/message 支持 reason/tip 别名，空对象与缺省都收敛成 null', () => {
  const aliased = readObject({ hint: { reason: '没有可补的缺集', tip: '去来源页诊断' } }, 'coverageRecompute');
  assert.equal(aliased.hint?.message, '没有可补的缺集');
  assert.equal(aliased.hint?.suggestion, '去来源页诊断');
  assert.equal(aliased.hint?.code, 'unknown');
  assert.equal(readObject({ hint: {} }, 'coverageRecompute').hint, null);
  assert.equal(readObject({}, 'coverageRecompute').hint, null);
});

test('qqLlmTest: snake_case 意图字段与缺省 intent', () => {
  const decoded = readObject(
    { ok: true, checked_at: 'now', intent: { drama_title: '尚公主', choice_index: 2, intent: 'download' } },
    'qqLlmTest',
  );
  assert.equal(decoded.ok, true);
  assert.equal(decoded.checkedAt, 'now');
  assert.equal(decoded.intent?.dramaTitle, '尚公主');
  assert.equal(decoded.intent?.choiceIndex, 2);
  assert.equal(decoded.intent?.kind, 'download');
  assert.equal(readObject({}, 'qqLlmTest').intent, undefined);
});

test('botResource: metadata 的别名字段过滤非字符串，缺省字段为 null', () => {
  const decoded = readObject(
    { fileName: 'a.mkv', metadata: { title: 5, aliases: ['x', 1, null], region: 'CN' } },
    'botResource',
    { token: 'tok' },
  );
  assert.equal(decoded.fileName, 'a.mkv');
  assert.equal(decoded.token, 'tok');
  assert.equal(decoded.metadata.title, null);
  assert.deepEqual(decoded.metadata.aliases, ['x']);
  assert.equal(decoded.metadata.region, 'CN');
  assert.equal(decoded.metadata.cast, null);
  assert.equal(decoded.sizeBytes, null);
});

/* ------------------------------------------------------------------ */
/* readPage                                                           */
/* ------------------------------------------------------------------ */

test('readPage: `{ jobs }` 与 `{ items }` 两种行键，total 缺省为行数', () => {
  const jobs = readPage({ jobs: [{ id: 1 }, { id: 2 }] }, 'devJobs');
  assert.equal(jobs.items.length, 2);
  assert.equal(jobs.total, 2);

  const incidents = readPage({ items: [{ id: 3 }], total: 9 }, 'watchdogIncidents');
  assert.equal(incidents.items.length, 1);
  assert.equal(incidents.total, 9);

  assert.deepEqual(readPage({}, 'devJobs'), { items: [], total: 0 });
});

/* ------------------------------------------------------------------ */
/* purity                                                             */
/* ------------------------------------------------------------------ */

test('解码不写输入：整份 payload 冻结后仍能解码', () => {
  const frozen = deepFreeze({
    suggestions: [{ provider: 'baike', matched_title: 'X' }],
    applied: { totalEpisodes: { before: 1, after: 2 } },
  });
  const decoded = readObject(frozen, 'metadataRefresh');
  assert.equal(decoded.suggestions?.[0]?.matchedTitle, 'X');
  assert.deepEqual(decoded.applied?.totalEpisodes, { before: 1, after: 2 });
});

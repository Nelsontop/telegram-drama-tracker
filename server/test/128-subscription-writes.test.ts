/**
 * Slice S2b — the *behaviour* half of `subscriptions.ts`.
 *
 * S2 moved every subscription write into one module and `test/121` proved the
 * rows it writes are byte-identical to the statements it replaced. What stayed
 * unpinned (recorded in the S2 acceptance report) are the five decisions the
 * module makes while writing:
 *
 *  1. `rule_version` is gated by the *stored* rules (`storedRulesKey`): a re-save
 *     of the same rule is a no-op, a changed rule is +1 version and one revision
 *     snapshot, and a schedule/enabled-only change is not a rule change;
 *  2. the primary↔fallback role swap: the old primary becomes a disabled
 *     fallback with its targets dropped, the promoted row gets the new rules and
 *     a reset switch ledger (`auto_switch_at`/`count` stay as history);
 *  3. `ensureBotSubscription` creates a clean `kind='bot'`/`enabled=0` row and
 *     rewrites an existing one in place, never touching `rule_version`;
 *  4. `recordScanResult` owns exactly `last_scan_at` / `next_run_at` /
 *     `allow_small_files` and leaves the row alone when a field is omitted;
 *  5. the four `recordAutoSwitchChange` arms each touch only their own columns,
 *     and `switch` is optimistically locked on `source_id`.
 *
 * Run: node --test server/test/128-subscription-writes.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { saveSubscription, subscriptionFallbackEpisodes } from '../src/services/catalog.ts';
import {
  applyFallbackSubscription,
  ensureBotSubscription,
  fallbackTargets,
  recordAutoSwitchChange,
  recordScanResult,
  savePrimarySubscription,
  subscriptionKeywords,
} from '../src/services/subscriptions.ts';
import { createTestApp, seedSubscription } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ fixtures */

const STAMP = '2026-12-01T00:00:00.000Z';
const LATER = '2026-12-02T03:04:05.000Z';

interface SubscriptionRow {
  id: number;
  drama_id: number;
  source_id: number;
  kind: string;
  enabled: number;
  rule_version: number;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  last_scan_at: string | null;
  next_run_at: string | null;
  allow_small_files: number;
  created_at: string;
  updated_at: string;
  auto_switch_probe_at: string | null;
  auto_switch_seen_max: number;
  auto_switch_at: string | null;
  auto_switch_count: number;
  auto_switch_probe_outcome: string | null;
}

function rowOf(subscriptionId: number): SubscriptionRow {
  const row = get<SubscriptionRow>('SELECT * FROM subscriptions WHERE id = ?', subscriptionId);
  assert.ok(row, `订阅 #${subscriptionId} 必须存在`);
  return row;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number((get<{ n: number }>(sql, ...params) as { n: number } | undefined)?.n ?? 0);
}

function revisionCount(subscriptionId: number): number {
  return count(
    'SELECT COUNT(*) AS n FROM subscription_revisions WHERE subscription_id = ?',
    subscriptionId,
  );
}

interface Scene {
  addDrama(title: string): number;
  addSource(channelKey: string): number;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp();
  const stamp = nowIso();
  let sequence = 0;
  return {
    addDrama(title) {
      sequence += 1;
      return Number(
        run(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES (?, 2026, NULL, 'watching', 'tv', ?, ?)`,
          `${title}-${sequence}`,
          stamp,
          stamp,
        ).lastInsertRowid,
      );
    },
    addSource(channelKey) {
      return Number(
        run(
          `INSERT INTO sources (channel_key, title, health, last_scan_at, created_at, updated_at)
           VALUES (?, ?, 'healthy', NULL, ?, ?)`,
          `${channelKey}-${Math.random()}`,
          channelKey,
          stamp,
          stamp,
        ).lastInsertRowid,
      );
    },
    close: () => t.close(),
  };
}

/** A `savePrimarySubscription` intent with one rule set, overridable per case. */
function primaryInput(
  dramaId: number,
  sourceId: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    dramaId,
    sourceId,
    include: ['契约剧'],
    exclude: [],
    qualityPref: null,
    startEpisode: null,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
    at: STAMP,
    ...overrides,
  };
}

/* ------------------------------------------- 1. rule_version is rule-gated */

test('128: rule_version 门控 —— 同规则重存不 +1，规则变化才 +1', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('门控剧');
    const sourceId = scene.addSource('gate-channel');

    const created = savePrimarySubscription(primaryInput(dramaId, sourceId));
    assert.equal(created.rulesChanged, true, '建行就是版本 1');
    assert.equal(created.ruleVersion, 1);
    assert.equal(rowOf(created.subscriptionId).rule_version, 1);

    // The same rule again: nothing to bump, nothing to snapshot.
    const same = savePrimarySubscription(primaryInput(dramaId, sourceId));
    assert.equal(same.subscriptionId, created.subscriptionId);
    assert.equal(same.rulesChanged, false, '同一规则重存不算规则变化');
    assert.equal(same.ruleVersion, 1, '同一规则重存不得 +1');
    assert.equal(rowOf(created.subscriptionId).rule_version, 1);

    // Schedule / enabled / timezone are not part of the rule identity.
    const scheduleOnly = savePrimarySubscription(
      primaryInput(dramaId, sourceId, {
        scheduleIntervalSeconds: 1800,
        timezone: 'UTC',
        enabled: false,
      }),
    );
    assert.equal(scheduleOnly.rulesChanged, false, '只改调度/开关不算规则变化');
    assert.equal(scheduleOnly.ruleVersion, 1);
    const scheduleRow = rowOf(created.subscriptionId);
    assert.equal(scheduleRow.schedule_interval_seconds, 1800, '调度仍然被保存');
    assert.equal(scheduleRow.timezone, 'UTC');
    assert.equal(scheduleRow.enabled, 0);

    // One rule field changes: +1, and exactly one new revision snapshot.
    const changed = savePrimarySubscription(
      primaryInput(dramaId, sourceId, { include: ['契约剧', '另一个词'], enabled: true }),
    );
    assert.equal(changed.rulesChanged, true);
    assert.equal(changed.ruleVersion, 2, '规则变化才 +1');
    assert.equal(rowOf(created.subscriptionId).rule_version, 2);
    assert.deepEqual(subscriptionKeywords(created.subscriptionId, 'include'), ['契约剧', '另一个词']);

    // The revision snapshot is the catalog half: `saveSubscription` appends it
    // only when the version moved (a version without its snapshot is unusable).
    const saveInput = {
      sourceId,
      include: ['契约剧', '另一个词'],
      exclude: [],
      qualityPref: null,
      startEpisode: null,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    };
    saveSubscription(dramaId, saveInput);
    assert.equal(revisionCount(created.subscriptionId), 0, '首存没有走过的路径不补写 revision');
    const reSaved = saveSubscription(dramaId, { ...saveInput });
    assert.equal(reSaved.ruleVersion, 2, '同一规则重存不 +1');
    assert.equal(revisionCount(created.subscriptionId), 0, '同一规则重存不写 revision');

    const ruleChanged = saveSubscription(dramaId, { ...saveInput, exclude: ['预告'] });
    assert.equal(ruleChanged.ruleVersion, 3);
    assert.equal(revisionCount(created.subscriptionId), 1, '规则变化写且只写一条 revision');
    assert.equal(count('SELECT COUNT(*) AS n FROM subscription_revisions'), 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------- 2. the primary <-> fallback swap */

test('128: 主订阅与 fallback 互换 —— 旧主降级清目标，被提升行重置 auto_switch_*', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('换位剧');
    const sourceA = scene.addSource('swap-a');
    const sourceB = scene.addSource('swap-b');

    const primaryId = seedSubscription({
      dramaId,
      sourceId: sourceA,
      include: ['旧规则'],
      at: STAMP,
    });
    const fallbackId = seedSubscription({
      dramaId,
      sourceId: sourceB,
      kind: 'fallback',
      include: ['旧规则'],
      fallbackEpisodes: [{ season: 1, episode: 5 }],
      at: STAMP,
    });
    // A row that was promoted out of a fallback before can still carry the
    // targets it had; demoting it must drop them (a fallback with stale targets
    // would scan an episode nobody asked for).
    fallbackTargets(primaryId, [{ season: 1, episode: 9 }]);
    assert.deepEqual(subscriptionFallbackEpisodes(primaryId), [{ season: 1, episode: 9 }]);

    run(
      `UPDATE subscriptions
          SET auto_switch_probe_at = ?, auto_switch_seen_max = 7,
              auto_switch_probe_outcome = 'no_better_source',
              auto_switch_at = ?, auto_switch_count = 2
        WHERE id = ?`,
      '2026-11-30T00:00:00.000Z',
      '2026-11-29T00:00:00.000Z',
      fallbackId,
    );

    const swapped = savePrimarySubscription(
      primaryInput(dramaId, sourceB, {
        include: ['新规则'],
        exclude: ['预告'],
        qualityPref: '1080p',
        startEpisode: 3,
        scheduleIntervalSeconds: 1800,
        timezone: 'UTC',
        at: LATER,
      }),
    );
    assert.equal(swapped.swapped, true, '目标源已有 fallback 行 → 换位而不是改写 source_id');
    assert.equal(swapped.subscriptionId, fallbackId, '被提升的就是那一行');
    assert.equal(swapped.rulesChanged, true);
    assert.equal(swapped.ruleVersion, 2, '提升行的规则变了，版本 +1');

    // The demoted row: role + enabled only; targets dropped, rules kept.
    const demoted = rowOf(primaryId);
    assert.equal(demoted.kind, 'fallback');
    assert.equal(demoted.enabled, 0, '旧主必须停用（它的来源已经不是订阅的来源）');
    assert.equal(demoted.source_id, sourceA, '旧主保留自己的来源');
    assert.equal(demoted.rule_version, 1, '降级不算规则变化');
    assert.equal(demoted.updated_at, LATER);
    assert.deepEqual(subscriptionFallbackEpisodes(primaryId), [], '降级必须清空目标集');
    assert.deepEqual(subscriptionKeywords(primaryId, 'include'), ['旧规则'], '降级不动规则');

    // The promoted row: new rules + reset ledger, history kept.
    const promoted = rowOf(fallbackId);
    assert.equal(promoted.kind, 'primary');
    assert.equal(promoted.source_id, sourceB);
    assert.equal(promoted.enabled, 1);
    assert.equal(promoted.rule_version, 2);
    assert.equal(promoted.quality_pref, '1080p');
    assert.equal(promoted.start_episode, 3);
    assert.equal(promoted.schedule_interval_seconds, 1800);
    assert.equal(promoted.timezone, 'UTC');
    assert.equal(promoted.updated_at, LATER);
    assert.deepEqual(subscriptionKeywords(fallbackId, 'include'), ['新规则']);
    assert.deepEqual(subscriptionKeywords(fallbackId, 'exclude'), ['预告']);

    assert.equal(promoted.auto_switch_probe_at, null, '提升行的探针结论从头开始');
    assert.equal(promoted.auto_switch_probe_outcome, null);
    assert.equal(promoted.auto_switch_seen_max, 0);
    assert.equal(
      promoted.auto_switch_at,
      '2026-11-29T00:00:00.000Z',
      '换源历史（at/count）保留，不是被清零',
    );
    assert.equal(promoted.auto_switch_count, 2);

    // Exactly one primary for the drama afterwards.
    assert.equal(
      count("SELECT COUNT(*) AS n FROM subscriptions WHERE drama_id = ? AND kind = 'primary'", dramaId),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- 3. the bot row */

test('128: bot 订阅 —— 建行是 kind=bot/enabled=0/版本 1，改写不动 rule_version', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('机器人剧');
    const sourceId = scene.addSource('bot-channel');

    const botId = ensureBotSubscription({ dramaId, sourceId, timezone: 'UTC', at: STAMP });
    const created = rowOf(botId);
    assert.equal(created.kind, 'bot');
    assert.equal(created.enabled, 0, '调度器不得扫描 bot 行');
    assert.equal(created.rule_version, 1, 'bot 行没有规则：版本从 1 开始');
    assert.equal(created.quality_pref, null);
    assert.equal(created.start_episode, null);
    assert.equal(created.schedule_interval_seconds, 3600);
    assert.equal(created.timezone, 'UTC');
    assert.equal(created.allow_small_files, 0);
    assert.equal(created.last_scan_at, null);
    assert.equal(created.next_run_at, null);
    assert.equal(created.created_at, STAMP);
    assert.equal(created.updated_at, STAMP);

    // Calling it again on a row that is already the bot row is a no-op (no
    // `updated_at` churn), so the bot import stays idempotent.
    assert.equal(ensureBotSubscription({ dramaId, sourceId, timezone: 'UTC', at: LATER }), botId);
    assert.equal(rowOf(botId).updated_at, STAMP, '已经是 bot 行就不再改');

    // A row another path made for the same (drama, source) is rewritten in place:
    // `rule_version` is *not* reset by the rewrite (the UPDATE does not write it),
    // so a promoted-then-imported drama keeps its history — see the S2b report.
    const dramaTwo = scene.addDrama('机器人历史剧');
    const saved = savePrimarySubscription(primaryInput(dramaTwo, sourceId));
    savePrimarySubscription(primaryInput(dramaTwo, sourceId, { include: ['规则二'] }));
    savePrimarySubscription(primaryInput(dramaTwo, sourceId, { include: ['规则三'] }));
    assert.equal(rowOf(saved.subscriptionId).rule_version, 3);

    const rewrittenId = ensureBotSubscription({
      dramaId: dramaTwo,
      sourceId,
      timezone: 'Asia/Shanghai',
      at: LATER,
    });
    assert.equal(rewrittenId, saved.subscriptionId, '改写同一行（UNIQUE(drama_id, source_id)）');
    const rewritten = rowOf(rewrittenId);
    assert.equal(rewritten.kind, 'bot');
    assert.equal(rewritten.enabled, 0);
    assert.equal(rewritten.updated_at, LATER);
    assert.equal(
      rewritten.rule_version,
      3,
      '现状：改写只动 kind/enabled，不把 rule_version 归 1（bot 行没有规则，版本是历史）',
    );
    assert.deepEqual(subscriptionKeywords(rewrittenId, 'include'), ['规则三'], '改写不清规则词');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- 4. recordScanResult */

test('128: recordScanResult —— 只改自己那一列，不给就保持原值', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('扫描结果剧');
    const sourceId = scene.addSource('scan-result-channel');
    const subscriptionId = seedSubscription({
      dramaId,
      sourceId,
      allowSmallFiles: true,
      lastScanAt: '2026-11-01T00:00:00.000Z',
      nextRunAt: '2026-11-02T00:00:00.000Z',
      at: STAMP,
    });

    // An empty record is not a write at all (`updated_at` included).
    recordScanResult(subscriptionId, {});
    assert.equal(rowOf(subscriptionId).updated_at, STAMP, '空记录不得写行');

    // `clearAllowSmallFiles: false` is "not asked", not "clear it".
    recordScanResult(subscriptionId, { clearAllowSmallFiles: false });
    const untouched = rowOf(subscriptionId);
    assert.equal(untouched.allow_small_files, 1, 'false 不等于清放行');
    assert.equal(untouched.updated_at, STAMP);

    // `lastScanAt` only.
    recordScanResult(subscriptionId, { lastScanAt: '2026-11-03T00:00:00.000Z' });
    const afterLast = rowOf(subscriptionId);
    assert.equal(afterLast.last_scan_at, '2026-11-03T00:00:00.000Z');
    assert.equal(afterLast.next_run_at, '2026-11-02T00:00:00.000Z', 'next_run_at 原值保留');
    assert.equal(afterLast.allow_small_files, 1, 'allow_small_files 原值保留');
    assert.notEqual(afterLast.updated_at, STAMP, '真写了一次');

    // `nextRunAt` only.
    recordScanResult(subscriptionId, { nextRunAt: '2026-11-04T00:00:00.000Z' });
    const afterNext = rowOf(subscriptionId);
    assert.equal(afterNext.next_run_at, '2026-11-04T00:00:00.000Z');
    assert.equal(afterNext.last_scan_at, '2026-11-03T00:00:00.000Z', 'last_scan_at 原值保留');
    assert.equal(afterNext.allow_small_files, 1);

    // `clearAllowSmallFiles: true` only.
    recordScanResult(subscriptionId, { clearAllowSmallFiles: true });
    const afterClear = rowOf(subscriptionId);
    assert.equal(afterClear.allow_small_files, 0, '放行到期才清');
    assert.equal(afterClear.last_scan_at, '2026-11-03T00:00:00.000Z');
    assert.equal(afterClear.next_run_at, '2026-11-04T00:00:00.000Z');
    assert.equal(afterClear.rule_version, 1, '规则版本不归它管');
    assert.equal(afterClear.kind, 'primary');

    // All three together.
    recordScanResult(subscriptionId, {
      lastScanAt: '2026-11-05T00:00:00.000Z',
      nextRunAt: '2026-11-06T00:00:00.000Z',
      clearAllowSmallFiles: true,
    });
    const all = rowOf(subscriptionId);
    assert.equal(all.last_scan_at, '2026-11-05T00:00:00.000Z');
    assert.equal(all.next_run_at, '2026-11-06T00:00:00.000Z');
    assert.equal(all.allow_small_files, 0);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------- 5. the auto-switch ledger */

test('128: recordAutoSwitchChange 四态 —— 各改各的列，switch 按 source_id 乐观锁', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('换源台账剧');
    const sourceA = scene.addSource('ledger-a');
    const sourceB = scene.addSource('ledger-b');
    const subscriptionId = seedSubscription({ dramaId, sourceId: sourceA, at: STAMP });

    // reset: the probe verdict restarts, the switch history stays.
    run(
      `UPDATE subscriptions
          SET auto_switch_probe_at = '2026-11-30T00:00:00.000Z', auto_switch_seen_max = 12,
              auto_switch_probe_outcome = 'no_better_source',
              auto_switch_at = '2026-11-20T00:00:00.000Z', auto_switch_count = 4
        WHERE id = ?`,
      subscriptionId,
    );
    assert.equal(recordAutoSwitchChange(subscriptionId, { action: 'reset' }), false);
    const afterReset = rowOf(subscriptionId);
    assert.equal(afterReset.auto_switch_probe_at, null);
    assert.equal(afterReset.auto_switch_seen_max, 0);
    assert.equal(afterReset.auto_switch_probe_outcome, null);
    assert.equal(afterReset.auto_switch_at, '2026-11-20T00:00:00.000Z', 'reset 不动换源历史');
    assert.equal(afterReset.auto_switch_count, 4);
    assert.equal(afterReset.source_id, sourceA, 'reset 不动来源');

    // observe: monotonic, and it does not touch `updated_at` (a scan observation
    // is not a rule write).
    const beforeObserve = rowOf(subscriptionId);
    assert.equal(recordAutoSwitchChange(subscriptionId, { action: 'observe', maxEpisode: 9 }), false);
    const observed = rowOf(subscriptionId);
    assert.equal(observed.auto_switch_seen_max, 9);
    assert.equal(observed.auto_switch_probe_at, null, 'observe 不动探针');
    assert.equal(observed.updated_at, beforeObserve.updated_at, 'observe 不写 updated_at');
    recordAutoSwitchChange(subscriptionId, { action: 'observe', maxEpisode: 4 });
    assert.equal(rowOf(subscriptionId).auto_switch_seen_max, 9, 'observe 是单调的（MAX）');

    // probe: the verdict only.
    assert.equal(
      recordAutoSwitchChange(subscriptionId, {
        action: 'probe',
        at: '2026-11-30T02:00:00.000Z',
        outcome: 'flood_wait',
      }),
      false,
    );
    const probed = rowOf(subscriptionId);
    assert.equal(probed.auto_switch_probe_at, '2026-11-30T02:00:00.000Z');
    assert.equal(probed.auto_switch_probe_outcome, 'flood_wait');
    assert.equal(probed.auto_switch_seen_max, 9, 'probe 不动观察值');
    assert.equal(probed.auto_switch_at, '2026-11-20T00:00:00.000Z', 'probe 不动换源历史');
    assert.equal(probed.updated_at, beforeObserve.updated_at, 'probe 也不写 updated_at');

    // switch: wins the optimistic lock (the row is still on `fromSourceId`).
    // `updated_at` must be proven to be *written by this statement*, and the old
    // "two calls land in different milliseconds" proof is not sound: `nowIso()`
    // only has millisecond resolution, so a fast write path (statement cache,
    // `synchronous = NORMAL`) puts observe/probe/switch in the same millisecond
    // and the timestamps compare equal by clock granularity alone. Seed the
    // column with a sentinel that `nowIso()` can never produce and assert the
    // switch moved it off that value — true only if the UPDATE assigns
    // `updated_at`, independent of clock precision and write speed. The columns
    // that only the switch branch rewrites (`source_id`, `auto_switch_*`) are
    // asserted right below.
    const SENTINEL = '2000-01-01T00:00:00.000Z';
    assert.equal(
      run('UPDATE subscriptions SET updated_at = ? WHERE id = ?', SENTINEL, subscriptionId).changes,
      1,
    );
    assert.equal(rowOf(subscriptionId).updated_at, SENTINEL);
    assert.equal(
      recordAutoSwitchChange(subscriptionId, {
        action: 'switch',
        sourceId: sourceB,
        fromSourceId: sourceA,
        at: '2026-11-30T03:00:00.000Z',
        seenMax: 11,
      }),
      true,
    );
    const switched = rowOf(subscriptionId);
    assert.equal(switched.source_id, sourceB);
    assert.equal(switched.auto_switch_at, '2026-11-30T03:00:00.000Z');
    assert.equal(switched.auto_switch_probe_at, '2026-11-30T03:00:00.000Z');
    assert.equal(switched.auto_switch_probe_outcome, 'switched');
    assert.equal(switched.auto_switch_seen_max, 11, '换源后的基线是新来源的观察值');
    assert.equal(switched.auto_switch_count, 5, 'count +1');
    assert.notEqual(switched.updated_at, SENTINEL, 'switch 写 updated_at');
    assert.ok(
      switched.updated_at > SENTINEL,
      `switch 的 updated_at 必须是本次写入（实际 ${switched.updated_at}）`,
    );

    // A concurrent manual switch already moved the row: the loser gets `false`
    // and must not overwrite the winner.
    const beforeLosingSwitch = rowOf(subscriptionId);
    assert.equal(
      recordAutoSwitchChange(subscriptionId, {
        action: 'switch',
        sourceId: sourceA,
        fromSourceId: sourceA,
        at: '2026-11-30T04:00:00.000Z',
        seenMax: 99,
      }),
      false,
      'source_id 已不是 fromSourceId → 乐观锁失败',
    );
    assert.deepEqual(rowOf(subscriptionId), beforeLosingSwitch, '失败的 switch 一个字段都不改');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------ fallback retire (S2 arm) */

test('128: applyFallbackSubscription retire —— 只有 fallback 行会被停用并清目标集', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('退役剧');
    const sourceId = scene.addSource('retire-channel');
    const fallbackId = seedSubscription({
      dramaId,
      sourceId,
      kind: 'fallback',
      fallbackEpisodes: [
        { season: 1, episode: 5 },
        { season: 1, episode: 6 },
      ],
      at: STAMP,
    });

    const retired = applyFallbackSubscription({ action: 'retire', subscriptionId: fallbackId, at: LATER });
    assert.deepEqual(retired, { subscriptionId: fallbackId, created: false, retired: true });
    const row = rowOf(fallbackId);
    assert.equal(row.enabled, 0);
    assert.equal(row.kind, 'fallback', 'retire 不改角色，只停用');
    assert.equal(row.updated_at, LATER);
    assert.deepEqual(subscriptionFallbackEpisodes(fallbackId), [], '退役清空目标集');

    // A primary row is not a fallback: the UPDATE's `kind = 'fallback'` guard
    // refuses it, and nothing is cleared.
    const primaryId = seedSubscription({ dramaId, sourceId: scene.addSource('retire-primary'), at: STAMP });
    fallbackTargets(primaryId, [{ season: 2, episode: 1 }]);
    const refused = applyFallbackSubscription({ action: 'retire', subscriptionId: primaryId, at: LATER });
    assert.equal(refused.retired, false);
    assert.equal(rowOf(primaryId).enabled, 1, '主订阅不会被 retire 停用');
    assert.deepEqual(subscriptionFallbackEpisodes(primaryId), [{ season: 2, episode: 1 }]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------ the child tables (S2c) */

/**
 * The three child tables moved into `subscriptions.ts` (S2c). Their *contract*
 * did not: keywords are trimmed, de-duplicated and stored with
 * `sort_order = index` (migration 016's backfill semantics), and a fallback's
 * target set is read back ordered by `(season, episode)` regardless of the
 * insertion order. Both writers used to live in `catalog.ts`; these assertions
 * are the reason the move is invisible to callers.
 */
test('128: 子表新入口 —— 关键词 trim/去重/sort_order 与 fallback 目标读写', async () => {
  const scene = await createScene();
  try {
    const dramaId = scene.addDrama('子表剧');
    const sourceId = scene.addSource('child-table-channel');
    const subscriptionId = seedSubscription({ dramaId, sourceId, at: STAMP });

    // trim + drop empties + de-duplicate, order kept, sort_order = index.
    subscriptionKeywords(subscriptionId, 'include', [' 尚公主 ', '尚公主', '', '#尚公主']);
    assert.deepEqual(subscriptionKeywords(subscriptionId, 'include'), ['尚公主', '#尚公主']);
    assert.deepEqual(
      all<{ keyword: string; sort_order: number }>(
        'SELECT keyword, sort_order FROM subscription_include WHERE subscription_id = ? ORDER BY sort_order',
        subscriptionId,
      ).map((row) => [row.keyword, Number(row.sort_order)]),
      [
        ['尚公主', 0],
        ['#尚公主', 1],
      ],
      'sort_order 就是写入顺序的下标（与 migration 016 的回填一致）',
    );

    // Replacing is a full replace, not a merge.
    subscriptionKeywords(subscriptionId, 'include', ['预告']);
    assert.deepEqual(subscriptionKeywords(subscriptionId, 'include'), ['预告']);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM subscription_include WHERE subscription_id = ?', subscriptionId),
      1,
    );
    // The other reason's list is untouched (each kind owns its own table).
    subscriptionKeywords(subscriptionId, 'exclude', ['花絮']);
    assert.deepEqual(subscriptionKeywords(subscriptionId, 'include'), ['预告']);

    // Fallback targets: a primary row tracks none, the set is deduped, and the
    // read order is the reader's `ORDER BY` — not the insertion order.
    assert.deepEqual(fallbackTargets(subscriptionId), []);
    const rowBefore = rowOf(subscriptionId);
    fallbackTargets(subscriptionId, [
      { season: 1, episode: 2 },
      { season: 1, episode: 2 },
      { season: 1, episode: 1 },
    ]);
    assert.deepEqual(fallbackTargets(subscriptionId), [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ]);
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM subscription_fallback_episodes WHERE subscription_id = ?',
        subscriptionId,
      ),
      2,
      '重复目标只落一行',
    );
    assert.deepEqual(
      rowOf(subscriptionId),
      rowBefore,
      '写子表不碰 subscriptions 行（kind/enabled/rule_version 都不动）',
    );

    fallbackTargets(subscriptionId, []);
    assert.deepEqual(fallbackTargets(subscriptionId), []);
  } finally {
    await scene.close();
  }
});

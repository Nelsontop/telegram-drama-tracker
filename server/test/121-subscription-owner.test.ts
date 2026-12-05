/**
 * Slice S2 — `subscriptions.ts` owns the row.
 *
 * Moving 19 inline writes into one module is exactly the kind of change that
 * keeps every behavioural test green while quietly altering the *shape* of the
 * stored rows (the pre-S2 primary INSERT never named `kind`, the fallback INSERT
 * did, and `next_run_at` / `allow_small_files` were spelled out per site).
 *
 * This test therefore keeps the pre-S2 statements as an oracle: the same drama
 * pair is written twice — once with the old inline SQL, once through
 * `savePrimarySubscription` + `applyFallbackSubscription` inside a single
 * transaction — and the two pairs are compared field by field.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run, transaction } from '../src/db/index.ts';
import {
  replaceSubscriptionFallbackEpisodes,
  replaceSubscriptionKeywords,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
} from '../src/services/catalog.ts';
import {
  applyFallbackSubscription,
  savePrimarySubscription,
} from '../src/services/subscriptions.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/** One fixed timestamp for both pairs, so `created_at`/`updated_at` compare too. */
const STAMP = '2026-12-01T00:00:00.000Z';
const INCLUDE = ['契约测试剧'];
const EXCLUDE = ['预告'];
const TARGET = { season: 1, episode: 5 };

/** The columns the migration could have changed; child tables included. */
interface SubscriptionShape {
  kind: string;
  next_run_at: string | null;
  allow_small_files: number;
  enabled: number;
  rule_version: number;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  last_scan_at: string | null;
  created_at: string;
  updated_at: string;
  include: string[];
  exclude: string[];
  fallback_episodes: { season: number; episode: number }[];
}

function shapeOf(subscriptionId: number): SubscriptionShape {
  const row = get<Omit<SubscriptionShape, 'include' | 'exclude' | 'fallback_episodes'>>(
    `SELECT kind, next_run_at, allow_small_files, enabled, rule_version, quality_pref,
            start_episode, schedule_interval_seconds, timezone, last_scan_at,
            created_at, updated_at
       FROM subscriptions WHERE id = ?`,
    subscriptionId,
  );
  assert.ok(row, `subscription #${subscriptionId} must exist`);
  return {
    ...row,
    allow_small_files: Number(row.allow_small_files),
    enabled: Number(row.enabled),
    rule_version: Number(row.rule_version),
    include: subscriptionKeywords(subscriptionId, 'include'),
    exclude: subscriptionKeywords(subscriptionId, 'exclude'),
    fallback_episodes: subscriptionFallbackEpisodes(subscriptionId),
  };
}

function addSource(t: TestApp, channelKey: string): number {
  return run(
    `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
     VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    channelKey,
    `契约频道 ${channelKey}`,
    STAMP,
    STAMP,
  ).lastInsertRowid;
}

function addDrama(t: TestApp, title: string): number {
  return run(
    `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
     VALUES (?, 2026, 12, 'watching', 'tv', ?, ?)`,
    title,
    STAMP,
    STAMP,
  ).lastInsertRowid;
}

test('S2: 主订阅 + fallback 在同一事务写入后与旧实现逐字段相同', async () => {
  const t = await createTestApp();
  try {
    const primarySource = addSource(t, 'contract-primary');
    const fallbackSource = addSource(t, 'contract-fallback');
    const legacyDrama = addDrama(t, '旧实现剧');
    const newDrama = addDrama(t, '新实现剧');

    // ---- oracle: the statements S2 replaced (catalog.ts primary INSERT,
    // scheduler.ts fallback INSERT + its keyword/target child writes) ----------
    const legacy = transaction(() => {
      const primaryId = run(
        `INSERT INTO subscriptions (
           drama_id, source_id, quality_pref, start_episode,
           schedule_interval_seconds, timezone, enabled, rule_version,
           allow_small_files, created_at, updated_at
         ) VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, 0, ?, ?)`,
        legacyDrama,
        primarySource,
        STAMP,
        STAMP,
      ).lastInsertRowid;
      replaceSubscriptionKeywords(primaryId, 'include', INCLUDE);
      replaceSubscriptionKeywords(primaryId, 'exclude', EXCLUDE);
      const fallbackId = run(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at,
            next_run_at, kind, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, 'fallback', ?, ?)`,
        legacyDrama,
        fallbackSource,
        STAMP,
        STAMP,
      ).lastInsertRowid;
      replaceSubscriptionKeywords(fallbackId, 'include', INCLUDE);
      replaceSubscriptionKeywords(fallbackId, 'exclude', EXCLUDE);
      replaceSubscriptionFallbackEpisodes(fallbackId, [TARGET]);
      return { primaryId, fallbackId };
    });

    // ---- the same pair, written through the module in one transaction --------
    const saved = transaction(() => {
      const primary = savePrimarySubscription({
        dramaId: newDrama,
        sourceId: primarySource,
        include: INCLUDE,
        exclude: EXCLUDE,
        qualityPref: null,
        startEpisode: null,
        scheduleIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
        enabled: true,
        at: STAMP,
      });
      const fallback = applyFallbackSubscription({
        action: 'ensure',
        dramaId: newDrama,
        sourceId: fallbackSource,
        copyFrom: {
          qualityPref: null,
          startEpisode: null,
          scheduleIntervalSeconds: 3600,
          timezone: 'Asia/Shanghai',
        },
        include: INCLUDE,
        exclude: EXCLUDE,
        targets: [TARGET],
        at: STAMP,
      });
      return { primary, fallback };
    });

    assert.equal(saved.primary.ruleVersion, 1, 'a created row starts at version 1');
    assert.equal(saved.primary.swapped, false, 'a plain create never trades roles');
    assert.equal(saved.fallback.created, true);
    assert.equal(saved.fallback.retired, false);

    // The three fields the contract names, spelled out before the deep compare.
    const primaryShape = shapeOf(saved.primary.subscriptionId);
    const fallbackShape = shapeOf(saved.fallback.subscriptionId);
    assert.equal(primaryShape.kind, 'primary', 'kind stays the schema default');
    assert.equal(primaryShape.next_run_at, null);
    assert.equal(primaryShape.allow_small_files, 0);
    assert.equal(fallbackShape.kind, 'fallback');
    assert.equal(fallbackShape.next_run_at, null, 'a fresh fallback is due immediately');
    assert.equal(fallbackShape.allow_small_files, 0);

    // …and then every stored field, against the pre-S2 statements.
    assert.deepEqual(primaryShape, shapeOf(legacy.primaryId), 'primary row shape');
    assert.deepEqual(fallbackShape, shapeOf(legacy.fallbackId), 'fallback row shape');
  } finally {
    await t.close();
  }
});

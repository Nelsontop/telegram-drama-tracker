/**
 * Automatic primary-source switch (docs/implementation/auto-switch-source-plan.md).
 *
 * A scheduled tick scans the subscription's bound source; when that source lags
 * behind the aired target — or, with an unknown target, stopped growing — the
 * other configured sources are searched and the subscription is *fixed* to the
 * source that is furthest ahead, then re-scanned in the same tick.
 *
 * Covered here (plan §8):
 *  1. `target_ahead`: A stops at E8, B has E9 → switch, count/time, new-origin
 *     candidates, E9 task, event data, reset cursor + backfill seed;
 *  2. no better source → no switch, only `probe_at`, no new candidates/tasks;
 *  3. `stalled` mode (unknown target) and the cooldown gate;
 *  4. second lag → switch back, `count = 2`, one switch per tick;
 *  5. movies / paused / fallback / disabled never switch; a source that already
 *     has a subscription row (or needs re-auth) is not a candidate;
 *  6. the old source's candidates and its tasks' `candidate_id` are preserved;
 *  7. event payload and the merged tick statistics;
 *  8. `flood_wait` aborts the probe with a warning, starts the cooldown and does
 *     not fail the tick;
 *  9. a manual source change (plain or primary/fallback swap) restarts the
 *     bookkeeping: `probe_at`/`seen_max`/`probe_outcome` are cleared,
 *     `at`/`count` are history;
 * 10. a lost archive file (`verify_state='missing'`) does not raise the baseline;
 * 11. probe cadence (migration 024): `target_ahead` retries after 30min, a
 *     `stalled` source after 1h, `no_better_source` waits 6h only in `stalled`
 *     mode, and `flood_wait` always waits 6h; every probe records its outcome.
 *
 * Everything runs against the mock Telegram adapter (keyword search is a
 * case-insensitive substring match over the fixture message text); no real
 * Telegram access.
 */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { saveSubscription } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  autoSwitchLaggingSource,
  tickScheduler,
  type SchedulerTickResult,
} from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TestApp,
} from '../src/testing/harness.ts';

const CHANNEL_A = 'auto-src-a';
const CHANNEL_B = 'auto-src-b';
const CHANNEL_C = 'auto-src-c';
const CHANNEL_D = 'auto-src-d';

const HOUR = 3600_000;
const MINUTE = 60_000;
/** Fixed "now" of the first tick: cooldown assertions work on absolute stamps. */
const T0 = '2026-11-01T08:00:00.000Z';

/* ------------------------------------------------------------------ helpers */

interface ChannelSpec {
  key: string;
  title: string;
}

const CHANNELS: ChannelSpec[] = [
  { key: CHANNEL_A, title: '源A' },
  { key: CHANNEL_B, title: '源B' },
  { key: CHANNEL_C, title: '源C' },
  { key: CHANNEL_D, title: '源D' },
];

function plusHours(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * HOUR).toISOString();
}

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * MINUTE).toISOString();
}

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

/** `base + episode` keeps message keys numeric (the backfill seed needs a mid). */
function episodeMessage(
  title: string,
  episode: number,
  base: number,
  options: { quality?: string } = {},
): MockMessageSpec {
  const key = String(base + episode);
  const quality = options.quality ?? '2160p';
  return {
    messageKey: key,
    text: `${title} 第${episode}集 ${quality}`,
    attachments: [
      {
        attachmentKey: `${key}-att`,
        fileName: `${title}.E${String(episode).padStart(2, '0')}.${quality}.mp4`,
        content: makeMp4({ episode, paddingBytes: 4096 + episode * 16 }),
      },
    ],
  };
}

/** Episode range helper: `episodes(标题, 1, 8, 1000)` → E1..E8 with keys 1001..1008. */
function episodes(title: string, from: number, to: number, base: number): MockMessageSpec[] {
  const messages: MockMessageSpec[] = [];
  for (let episode = from; episode <= to; episode += 1) {
    messages.push(episodeMessage(title, episode, base));
  }
  return messages;
}

function insertSource(channelKey: string, title: string, health = 'healthy'): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(channelKey, title, `@${channelKey}`, health, now, now);
  return Number(result.lastInsertRowid);
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

interface SubscriptionDbRow {
  id: number;
  drama_id: number;
  source_id: number;
  kind: string;
  enabled: number;
  last_scan_at: string | null;
  next_run_at: string | null;
  auto_switch_probe_at: string | null;
  auto_switch_seen_max: number;
  auto_switch_probe_outcome: string | null;
  auto_switch_at: string | null;
  auto_switch_count: number;
}

function subscriptionRow(subscriptionId: number): SubscriptionDbRow {
  const row = getDb()
    .prepare('SELECT * FROM subscriptions WHERE id = ?')
    .get(subscriptionId) as SubscriptionDbRow | undefined;
  assert.ok(row, `subscription #${subscriptionId} must exist`);
  return row;
}

interface CursorDbRow {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_done: number;
  backfill_pages: number;
  latest_scanned_at: string | null;
}

function cursorRow(subscriptionId: number): CursorDbRow | undefined {
  return getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as CursorDbRow | undefined;
}

interface EventDbRow {
  severity: string;
  message: string;
  data_json: string | null;
}

const SWITCH_EVENT_FILTER =
  "category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ? AND message LIKE '%已自动切换并固定到%'";

function switchEvents(subscriptionId: number): EventDbRow[] {
  return getDb()
    .prepare(`SELECT severity, message, data_json FROM events WHERE ${SWITCH_EVENT_FILTER} ORDER BY id ASC`)
    .all(String(subscriptionId)) as unknown as EventDbRow[];
}

function warningEvents(subscriptionId: number, like: string): EventDbRow[] {
  return getDb()
    .prepare(
      `SELECT severity, message, data_json FROM events
        WHERE category = 'scheduler' AND ref_id = ? AND severity = 'warning' AND message LIKE ?
        ORDER BY id ASC`,
    )
    .all(String(subscriptionId), `%${like}%`) as unknown as EventDbRow[];
}

function taskEpisodes(dramaId: number): number[] {
  const rows = getDb()
    .prepare(
      `SELECT e.episode_number AS ep FROM download_tasks t
         JOIN episodes e ON e.id = t.episode_id
        WHERE t.drama_id = ? ORDER BY ep ASC`,
    )
    .all(dramaId) as Array<{ ep: number }>;
  return rows.map((row) => Number(row.ep));
}

function matchedCandidateEpisodes(subscriptionId: number, sourceId: number): number[] {
  const rows = getDb()
    .prepare(
      `SELECT episode_number AS ep FROM candidates
        WHERE subscription_id = ? AND source_id = ? AND episode_number IS NOT NULL
          AND (verdict = 'matched' OR review_state = 'confirmed')
        ORDER BY ep ASC`,
    )
    .all(subscriptionId, sourceId) as Array<{ ep: number }>;
  return rows.map((row) => Number(row.ep));
}

function updateDrama(dramaId: number, patch: { airedEpisodes?: number | null; status?: string }): void {
  const assignments: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.airedEpisodes !== undefined) {
    assignments.push('aired_episodes = ?');
    params.push(patch.airedEpisodes);
  }
  if (patch.status !== undefined) {
    assignments.push('status = ?');
    params.push(patch.status);
  }
  assignments.push('updated_at = ?');
  params.push(nowIso(), dramaId);
  getDb().prepare(`UPDATE dramas SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
}

function updateSubscription(subscriptionId: number, sql: string, ...params: (string | number | null)[]): void {
  getDb()
    .prepare(`UPDATE subscriptions SET ${sql} WHERE id = ?`)
    .run(...params, subscriptionId);
}

/** A stale cursor of the *old* channel: the switch must drop it. */
function seedStaleCursor(subscriptionId: number): void {
  const stamp = nowIso();
  getDb()
    .prepare(
      `INSERT INTO subscription_cursors
         (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
          backfill_scanned_at, backfill_done, backfill_pages, initial_catchup_remaining,
          created_at, updated_at)
       VALUES (?, '777', NULL, NULL, NULL, 0, 0, 0, ?, ?)`,
    )
    .run(subscriptionId, stamp, stamp);
}

interface Scene {
  t: TestApp;
  sources: Record<string, number>;
  setMessages(channelKey: string, messages: MockMessageSpec[]): Promise<void>;
  setSourceHealth(sourceId: number, health: string): void;
  addDrama(spec: {
    title: string;
    totalEpisodes?: number | null;
    airedEpisodes?: number | null;
    status?: string;
    mediaType?: string;
  }): number;
  subscribe(dramaId: number, sourceId: number, title: string, enabled?: boolean): number;
  tick(at: string): Promise<SchedulerTickResult>;
  setFaults(faults: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  const messages: Record<string, MockMessageSpec[]> = {};
  for (const channel of CHANNELS) messages[channel.key] = [];
  const reseed = (): Promise<void> =>
    seedTelegramFixtures(t.dataDir, {
      channels: CHANNELS.map((channel) => ({
        channelKey: channel.key,
        title: channel.title,
        username: `@${channel.key}`,
        accessible: true,
      })),
      messages,
    });
  await reseed();
  const sources: Record<string, number> = {};
  for (const channel of CHANNELS) {
    sources[channel.key] = insertSource(channel.key, channel.title);
  }
  return {
    t,
    sources,
    async setMessages(channelKey, items) {
      messages[channelKey] = items;
      await reseed();
    },
    setSourceHealth(sourceId, health) {
      getDb()
        .prepare('UPDATE sources SET health = ?, updated_at = ? WHERE id = ?')
        .run(health, nowIso(), sourceId);
    },
    addDrama(spec) {
      const now = nowIso();
      return Number(
        getDb()
          .prepare(
            `INSERT INTO dramas
               (title, year, total_episodes, aired_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            spec.title,
            spec.totalEpisodes ?? null,
            spec.airedEpisodes ?? null,
            spec.status ?? 'watching',
            spec.mediaType ?? 'tv',
            now,
            now,
          ).lastInsertRowid,
      );
    },
    subscribe(dramaId, sourceId, title, enabled = true) {
      return saveSubscription(dramaId, {
        sourceId,
        include: [title],
        exclude: [],
        qualityPref: '2160p',
        startEpisode: 1,
        scheduleIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
        enabled,
      }).id;
    },
    tick(at) {
      return tickScheduler({ now: () => new Date(at) });
    },
    async setFaults(faults) {
      await writeFile(
        path.join(t.dataDir, 'mock', 'telegram', 'faults.json'),
        `${JSON.stringify(faults)}\n`,
        'utf8',
      );
    },
    close: () => t.close(),
  };
}

/* ------------------------------------------------- 1. target_ahead switch */

test('自动换源：已播第 9 集而当前来源只到 E8 → 搜索并固定到 E9 来源，同轮建任务并重置游标', async () => {
  const scene = await createScene();
  try {
    const title = '换源剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    seedStaleCursor(subscriptionId);

    const tick = await scene.tick(T0);

    // Merged statistics: 8 tasks from the A scan + the E9 task found on B.
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    assert.equal(tick.tasksCreated, 9, JSON.stringify(tick));
    assert.equal(tick.scanned, 9, 'A page (8) + B page (1) are both counted');

    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB, 'source_id is the fixed source');
    assert.equal(row.auto_switch_count, 1);
    assert.equal(row.auto_switch_at, T0);
    assert.equal(row.auto_switch_probe_at, T0);
    assert.equal(row.auto_switch_probe_outcome, 'switched', 'the successful switch is audited');
    assert.equal(row.auto_switch_seen_max, 9);

    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(matchedCandidateEpisodes(subscriptionId, sourceB), [9], 'candidate comes from B');
    assert.deepEqual(matchedCandidateEpisodes(subscriptionId, sourceA), [1, 2, 3, 4, 5, 6, 7, 8]);

    // Cursor: channel A's position is gone, the backfill is anchored at B's hit.
    const cursor = cursorRow(subscriptionId);
    assert.ok(cursor, 'the re-scan recreates the cursor row');
    assert.equal(cursor.latest_cursor, null, 'stale cursor of the old channel is reset');
    assert.equal(cursor.backfill_cursor, '2009', 'backfill anchored at the oldest new-source hit');

    const events = switchEvents(subscriptionId);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'info');
    assert.match(events[0]?.message ?? '', /来源「源A」落后（最高 E8）/);
    assert.match(events[0]?.message ?? '', /已自动切换并固定到「源B」（最高 E9，命中第 9 集）/);
    const data = JSON.parse(events[0]?.data_json ?? '{}') as {
      fromSourceId: number;
      fromMax: number;
      toSourceId: number;
      toMax: number;
      episodes: number[];
      mode: string;
      probe: Array<{ sourceId: number; maxEpisode: number; episodes: number[] }>;
    };
    assert.equal(data.fromSourceId, sourceA);
    assert.equal(data.fromMax, 8);
    assert.equal(data.toSourceId, sourceB);
    assert.equal(data.toMax, 9);
    assert.deepEqual(data.episodes, [9]);
    assert.equal(data.mode, 'target_ahead');
    const probeB = data.probe.find((item) => item.sourceId === sourceB);
    assert.ok(probeB, 'the winning source is listed in the probe payload');
    assert.equal(probeB.maxEpisode, 9);
    assert.deepEqual(probeB.episodes, [9]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------ 2. no better source */

test('自动换源：没有更靠前的来源 → 不换源，只写 probe_at，不产生新候选/任务', async () => {
  const scene = await createScene();
  try {
    const title = '无优剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, episodes(title, 1, 8, 2000));
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA, 'no switch without a source that is further ahead');
    assert.equal(row.auto_switch_count, 0);
    assert.equal(row.auto_switch_at, null);
    assert.equal(row.auto_switch_probe_at, T0, 'the probe itself is remembered');
    assert.equal(row.auto_switch_probe_outcome, 'no_better_source');
    assert.equal(row.auto_switch_seen_max, 8);

    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?', subscriptionId),
      8,
      'probing must not ingest foreign candidates',
    );
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND source_id = ?',
        subscriptionId,
        scene.sources[CHANNEL_B] as number,
      ),
      0,
    );
    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(switchEvents(subscriptionId).length, 0, 'no switch event without a switch');

    // Every other configured source was searched and reported (with 0 hits above
    // the baseline, i.e. the audit shows what was probed).
    updateSubscription(subscriptionId, 'auto_switch_probe_at = NULL');
    const probed = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(probed.switched, false);
    assert.equal(probed.reason, 'no_better_source');
    assert.deepEqual(
      probed.probe.map((item) => [item.sourceId, item.maxEpisode]),
      [
        [scene.sources[CHANNEL_B] as number, 0],
        [scene.sources[CHANNEL_C] as number, 0],
        [scene.sources[CHANNEL_D] as number, 0],
      ],
    );
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, T0);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_outcome, 'no_better_source');

    // Cadence: a known aired target must be re-probed after 30 minutes, not
    // after the old 6h window (that wait hid 尚公主 E22).
    const tooEarly = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusMinutes(T0, 29)),
    );
    assert.equal(tooEarly.switched, false);
    assert.equal(tooEarly.reason, 'cooldown', '29 minutes is inside the target cooldown');

    const retried = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusMinutes(T0, 31)),
    );
    assert.equal(retried.switched, false);
    assert.equal(retried.reason, 'no_better_source', 'target_ahead probes again after 30min');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, plusMinutes(T0, 31));
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------- 3. stalled + cooldown */

test('自动换源 stalled：总集数未知且来源本轮没有增长 → 冷却到期后探测并换源', async () => {
  const scene = await createScene();
  try {
    const title = '停滞剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: null, airedEpisodes: null });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    updateSubscription(
      subscriptionId,
      'auto_switch_probe_at = ?, auto_switch_seen_max = ?',
      plusHours(T0, -7),
      8,
    );

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB);
    assert.equal(row.auto_switch_count, 1);
    assert.equal(row.auto_switch_probe_outcome, 'switched');
    const events = switchEvents(subscriptionId);
    assert.equal(events.length, 1);
    const data = JSON.parse(events[0]?.data_json ?? '{}') as { mode: string };
    assert.equal(data.mode, 'stalled', 'unknown target uses the stalled mode');
    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  } finally {
    await scene.close();
  }
});

test('自动换源：探测时间在冷却期内 → 即使来源停滞也不探测', async () => {
  const scene = await createScene();
  try {
    const title = '冷却剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: null, airedEpisodes: null });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    const probeAt = plusHours(T0, -1 / 60); // one minute ago
    updateSubscription(
      subscriptionId,
      'auto_switch_probe_at = ?, auto_switch_seen_max = ?',
      probeAt,
      8,
    );

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA, 'cooldown blocks the switch');
    assert.equal(row.auto_switch_count, 0);
    assert.equal(row.auto_switch_probe_at, probeAt, 'a skipped probe does not move the anchor');
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND source_id = ?',
        subscriptionId,
        scene.sources[CHANNEL_B] as number,
      ),
      0,
    );

    const direct = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(direct.switched, false);
    assert.equal(direct.reason, 'cooldown');
  } finally {
    await scene.close();
  }
});

/* ------------------------------ 3b. probe cadence per mode and outcome (024) */

test('自动换源 stalled：距上次探测不足 1 小时不探测，满 1 小时后探测并换源', async () => {
  const scene = await createScene();
  try {
    const title = '一小时剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: null, airedEpisodes: null });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, []);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    // The seeding tick cannot probe yet (no growth history, `seenMax = 0`).
    await scene.tick(T0);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, null);

    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);

    updateSubscription(
      subscriptionId,
      'auto_switch_probe_at = ?, auto_switch_seen_max = 8, auto_switch_probe_outcome = NULL',
      plusMinutes(T0, -59),
    );
    const early = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(early.switched, false);
    assert.equal(early.mode, 'stalled');
    assert.equal(early.reason, 'cooldown', '59 minutes is inside the 1h stalled cooldown');

    updateSubscription(subscriptionId, 'auto_switch_probe_at = ?', plusMinutes(T0, -61));
    const late = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(late.mode, 'stalled');
    assert.equal(late.switched, true, JSON.stringify(late));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB);
    assert.equal(row.auto_switch_probe_outcome, 'switched');
  } finally {
    await scene.close();
  }
});

test('自动换源 stalled：上次无更优来源 → 6 小时长冷却内不再探测', async () => {
  const scene = await createScene();
  try {
    const title = '长冷却剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: null, airedEpisodes: null });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    await scene.tick(T0);
    updateSubscription(
      subscriptionId,
      'auto_switch_probe_at = NULL, auto_switch_seen_max = 8, auto_switch_probe_outcome = NULL',
    );

    const probed = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(probed.mode, 'stalled');
    assert.equal(probed.reason, 'no_better_source');
    let row = subscriptionRow(subscriptionId);
    assert.equal(row.auto_switch_probe_at, T0);
    assert.equal(row.auto_switch_probe_outcome, 'no_better_source');

    const oneHour = await autoSwitchLaggingSource(subscriptionId, new Date(plusHours(T0, 1)));
    assert.equal(oneHour.reason, 'cooldown', 'an empty stalled probe is not retried after 1h');
    const justBefore = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusMs(T0, 6 * HOUR - MINUTE)),
    );
    assert.equal(justBefore.reason, 'cooldown', 'the 6h window is still running');
    const afterLong = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusMs(T0, 6 * HOUR + MINUTE)),
    );
    assert.equal(afterLong.reason, 'no_better_source', 'the long cooldown expired');
    row = subscriptionRow(subscriptionId);
    assert.equal(row.auto_switch_probe_at, plusMs(T0, 6 * HOUR + MINUTE));
    assert.equal(row.auto_switch_probe_outcome, 'no_better_source');
  } finally {
    await scene.close();
  }
});

test('自动换源 stalled：上次被限流 → 仍按 6 小时长冷却', async () => {
  const scene = await createScene();
  try {
    const title = '限流长冷却剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: null, airedEpisodes: null });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    await scene.tick(T0);
    updateSubscription(
      subscriptionId,
      'auto_switch_probe_at = NULL, auto_switch_seen_max = 8, auto_switch_probe_outcome = NULL',
    );

    await scene.setFaults({ floodWaitSeconds: 30 });
    const flooded = await autoSwitchLaggingSource(subscriptionId, new Date(T0));
    assert.equal(flooded.reason, 'flood_wait');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_outcome, 'flood_wait');

    await scene.setFaults({});
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);

    const oneHour = await autoSwitchLaggingSource(subscriptionId, new Date(plusHours(T0, 1)));
    assert.equal(oneHour.reason, 'cooldown', 'flood_wait keeps the long cooldown in stalled mode');
    const recovered = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusMs(T0, 6 * HOUR + MINUTE)),
    );
    assert.equal(recovered.switched, true, JSON.stringify(recovered));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB);
    assert.equal(row.auto_switch_probe_outcome, 'switched');
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------- 4. second lag switches */

test('自动换源：换过的来源再次落后 → 再切回，count=2，同一 tick 只换一次', async () => {
  const scene = await createScene();
  try {
    const title = '再切剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    await scene.tick(T0);
    let row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB, 'first switch A → B');
    assert.equal(row.auto_switch_count, 1);

    // B stays at E9 while A gains E10 and the aired target moves to 10.
    updateDrama(dramaId, { airedEpisodes: 10 });
    await scene.setMessages(CHANNEL_A, [...episodes(title, 1, 8, 1000), episodeMessage(title, 10, 1000)]);
    const tick = await scene.tick(plusHours(T0, 7));
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA, 'second switch B → A');
    assert.equal(row.auto_switch_count, 2);
    assert.equal(row.auto_switch_seen_max, 10);
    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(tick.tasksCreated, 1, 'only the E10 task is new');

    const events = switchEvents(subscriptionId);
    assert.equal(events.length, 2, 'exactly one switch per tick (no chain)');
    const second = JSON.parse(events[1]?.data_json ?? '{}') as {
      fromSourceId: number;
      toSourceId: number;
      fromMax: number;
      toMax: number;
      mode: string;
    };
    assert.equal(second.fromSourceId, sourceB);
    assert.equal(second.toSourceId, sourceA);
    assert.equal(second.fromMax, 9);
    assert.equal(second.toMax, 10);
    assert.equal(second.mode, 'target_ahead');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_count, 2);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- 5. eligibility */

test('自动换源：电影不触发', async () => {
  const scene = await createScene();
  try {
    const title = '电影剧';
    const dramaId = scene.addDrama({
      title,
      totalEpisodes: 12,
      airedEpisodes: 9,
      mediaType: 'movie',
    });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA);
    assert.equal(row.auto_switch_count, 0);
    assert.equal(row.auto_switch_probe_at, null, 'a movie is never probed at all');
    assert.equal(switchEvents(subscriptionId).length, 0);
  } finally {
    await scene.close();
  }
});

test('自动换源：暂停的剧不触发', async () => {
  const scene = await createScene();
  try {
    const title = '暂停剧';
    const dramaId = scene.addDrama({
      title,
      totalEpisodes: 12,
      airedEpisodes: 9,
      status: 'paused',
    });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA);
    assert.equal(row.auto_switch_count, 0);
    assert.equal(row.auto_switch_probe_at, null);
  } finally {
    await scene.close();
  }
});

test('自动换源：备用订阅与停用的主订阅都不触发', async () => {
  const scene = await createScene();
  try {
    const title = '角色剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 8 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    // One scan first: `coveredMax > 0` must not be the reason the gate trips.
    await scene.tick(T0);

    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, kind, next_run_at, created_at, updated_at)
         VALUES (?, ?, '2160p', 1, 3600, 'Asia/Shanghai', 1, 1, 'fallback', NULL, ?, ?)`,
      )
      .run(dramaId, scene.sources[CHANNEL_C] as number, stamp, stamp);
    const fallback = getDb()
      .prepare("SELECT id FROM subscriptions WHERE drama_id = ? AND kind = 'fallback'")
      .get(dramaId) as { id: number };

    updateSubscription(subscriptionId, 'enabled = 0');
    const fallbackResult = await autoSwitchLaggingSource(
      fallback.id,
      new Date(plusHours(T0, 7)),
    );
    assert.equal(fallbackResult.switched, false);
    assert.equal(fallbackResult.reason, 'not_eligible', 'fallback subscriptions never switch');

    const disabledResult = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(plusHours(T0, 7)),
    );
    assert.equal(disabledResult.switched, false);
    assert.equal(disabledResult.reason, 'not_eligible', 'a disabled subscription never switches');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_count, 0);
  } finally {
    await scene.close();
  }
});

test('自动换源：已有订阅行的来源与需要重新授权的来源都不作为候选', async () => {
  const scene = await createScene();
  try {
    const title = '候选剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    const sourceC = scene.sources[CHANNEL_C] as number;
    const sourceD = scene.sources[CHANNEL_D] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 10, 2000)]);
    await scene.setMessages(CHANNEL_C, [episodeMessage(title, 10, 3000)]);
    await scene.setMessages(CHANNEL_D, [episodeMessage(title, 10, 4000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    // B already has a (retired) fallback row: switching there would violate
    // UNIQUE(drama_id, source_id). D is unusable because it needs re-auth.
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, kind, next_run_at, created_at, updated_at)
         VALUES (?, ?, '2160p', 1, 3600, 'Asia/Shanghai', 0, 1, 'fallback', NULL, ?, ?)`,
      )
      .run(dramaId, sourceB, stamp, stamp);
    scene.setSourceHealth(sourceD, 'reauth_required');

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceC, 'only the eligible source may win (B would win by id)');
    assert.equal(row.auto_switch_count, 1);
    const data = JSON.parse(switchEvents(subscriptionId)[0]?.data_json ?? '{}') as {
      toSourceId: number;
      probe: Array<{ sourceId: number }>;
    };
    assert.equal(data.toSourceId, sourceC);
    const probed = data.probe.map((item) => item.sourceId);
    assert.ok(probed.includes(sourceC));
    assert.equal(probed.includes(sourceB), false, 'a source with a subscription row is skipped');
    assert.equal(probed.includes(sourceD), false, 'a reauth source is skipped');
  } finally {
    await scene.close();
  }
});

/* ---------------------------------- 6. old candidates / tasks are preserved */

test('自动换源：保留旧来源候选与旧任务的 candidate_id', async () => {
  const scene = await createScene();
  try {
    const title = '保留剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 8 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, []);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    // First scan: target == covered → no probe, no switch.
    await scene.tick(T0);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, null);
    const before = getDb()
      .prepare('SELECT id, candidate_id FROM download_tasks ORDER BY id ASC')
      .all() as Array<{ id: number; candidate_id: number | null }>;
    assert.equal(before.length, 8);
    assert.ok(before.every((task) => task.candidate_id !== null));

    updateDrama(dramaId, { airedEpisodes: 9 });
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    await scene.tick(plusHours(T0, 7));

    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB);
    assert.equal(row.auto_switch_count, 1);

    // Old candidates of A are still there (and still usable for downloads).
    assert.deepEqual(matchedCandidateEpisodes(subscriptionId, sourceA), [1, 2, 3, 4, 5, 6, 7, 8]);
    const after = getDb()
      .prepare('SELECT id, candidate_id FROM download_tasks WHERE id IN (SELECT id FROM download_tasks ORDER BY id ASC LIMIT 8) ORDER BY id ASC')
      .all() as Array<{ id: number; candidate_id: number | null }>;
    assert.deepEqual(
      after,
      before,
      'the switch never rewrites the existing tasks or their candidate',
    );
    const newTask = getDb()
      .prepare(
        `SELECT t.candidate_id AS candidate_id, c.source_id AS source_id
           FROM download_tasks t JOIN candidates c ON c.id = t.candidate_id
          WHERE t.drama_id = ? AND t.id NOT IN (${before.map(() => '?').join(', ')})
          ORDER BY t.id ASC`,
      )
      .get(dramaId, ...before.map((task) => task.id)) as
      | { candidate_id: number; source_id: number }
      | undefined;
    assert.ok(newTask, 'the E9 task is created from a B candidate');
    assert.equal(newTask.source_id, sourceB);
  } finally {
    await scene.close();
  }
});

/* ------------------- 6b. a lost archive file must not raise the baseline */

/**
 * A media row whose file disappeared. The coverage/reconcile rule
 * (`verify_state <> 'missing'`) treats it as *not* available, so it may not
 * count towards `mediaMax`.
 */
function insertLostMedia(dramaId: number, season: number, episode: number): void {
  const episodeRow = ensureEpisode(dramaId, season, episode);
  const stamp = nowIso();
  getDb()
    .prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
          archived_at, created_at)
       VALUES (?, ?, NULL, '2160p', ?, 4096, ?, 'missing', ?, ?)`,
    )
    .run(
      dramaId,
      episodeRow.id,
      `lost/drama-${dramaId}-S${season}E${episode}.mp4`,
      '0'.repeat(64),
      stamp,
      stamp,
    );
}

test('自动换源：丢失的归档文件（verify_state=missing）不抬高 baseline，仍会换源', async () => {
  const scene = await createScene();
  try {
    const title = '丢文件剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    // E9 was archived once and its file is gone: the row survives as 'missing'.
    insertLostMedia(dramaId, 1, 9);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    const row = subscriptionRow(subscriptionId);
    assert.equal(
      row.source_id,
      sourceB,
      'a lost file must not count as archived (target E9 > covered E8 → switch)',
    );
    assert.equal(row.auto_switch_count, 1);
    assert.equal(row.auto_switch_seen_max, 9);
    assert.deepEqual(matchedCandidateEpisodes(subscriptionId, sourceB), [9]);
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ? AND verify_state = 'missing'",
        dramaId,
      ),
      1,
      'the lost media row itself is untouched',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 7. flood_wait aborts the probe only */

test('自动换源：探测遇到 flood_wait → 中止、写 warning 并落 probe_at；target_ahead 也按 6h 长冷却', async () => {
  const scene = await createScene();
  try {
    const title = '限流剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 8 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, []);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    await scene.tick(T0);

    updateDrama(dramaId, { airedEpisodes: 9 });
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    await scene.setFaults({ floodWaitSeconds: 30 });

    const floodAt = plusHours(T0, 7);
    const flooded = await autoSwitchLaggingSource(subscriptionId, new Date(floodAt));
    assert.equal(flooded.switched, false);
    assert.equal(flooded.reason, 'flood_wait');
    assert.equal(flooded.mode, 'target_ahead', 'the aired target is still ahead (E9 > E8)');
    assert.equal(subscriptionRow(subscriptionId).source_id, sourceA, 'the switch is postponed');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_count, 0);
    assert.equal(
      subscriptionRow(subscriptionId).auto_switch_probe_at,
      floodAt,
      'an aborted probe still starts the cooldown',
    );
    assert.equal(
      subscriptionRow(subscriptionId).auto_switch_probe_outcome,
      'flood_wait',
      'the rate limit is remembered as the probe outcome',
    );
    const warnings = warningEvents(subscriptionId, '限流中止');
    assert.equal(warnings.length, 1, 'the flood is audited as a warning');
    assert.equal(warnings[0]?.severity, 'warning');

    // The flood is over, but the long cooldown still applies: `flood_wait`
    // outranks `target_ahead`, otherwise the 30min target cadence would hammer
    // a source Telegram is still rate-limiting.
    await scene.setFaults({});
    const duringCooldown = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(Date.parse(floodAt) + 60_000),
    );
    assert.equal(duringCooldown.switched, false);
    assert.equal(duringCooldown.reason, 'cooldown');
    assert.equal(subscriptionRow(subscriptionId).source_id, sourceA);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, floodAt);

    const afterTargetCooldown = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(Date.parse(floodAt) + 30 * MINUTE),
    );
    assert.equal(
      afterTargetCooldown.reason,
      'cooldown',
      'the 30min target cadence must not override the flood cooldown',
    );

    const justBeforeLong = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(Date.parse(floodAt) + 6 * HOUR - MINUTE),
    );
    assert.equal(justBeforeLong.reason, 'cooldown', '5h59m is still inside the flood cooldown');
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_at, floodAt);

    // After the long cooldown the lag is still there and the switch happens.
    const recovered = await autoSwitchLaggingSource(
      subscriptionId,
      new Date(Date.parse(floodAt) + 6 * HOUR + MINUTE),
    );
    assert.equal(recovered.switched, true, JSON.stringify(recovered));
    assert.equal(subscriptionRow(subscriptionId).source_id, sourceB);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_count, 1);
    assert.equal(subscriptionRow(subscriptionId).auto_switch_probe_outcome, 'switched');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------ 8. switch environment off */

test('自动换源：AUTO_SWITCH_SOURCE=off 时完全不判定', async () => {
  const scene = await createScene();
  const previous = process.env.AUTO_SWITCH_SOURCE;
  try {
    const title = '开关剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 9 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);

    process.env.AUTO_SWITCH_SOURCE = 'off';
    const tick = await scene.tick(T0);
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    const row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceA);
    assert.equal(row.auto_switch_count, 0);
    assert.equal(row.auto_switch_probe_at, null);
    assert.equal(row.auto_switch_seen_max, 0, 'even the history is untouched when disabled');
    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    if (previous === undefined) delete process.env.AUTO_SWITCH_SOURCE;
    else process.env.AUTO_SWITCH_SOURCE = previous;
    await scene.close();
  }
});

/* --------------------------- 9. manual source change restarts bookkeeping */

test('手动换源：普通换源与主/备换位都清空 probe_at/seen_max，保留 auto_switch_at/count', async () => {
  const scene = await createScene();
  try {
    const title = '手动剧';
    const dramaId = scene.addDrama({ title, totalEpisodes: 12, airedEpisodes: 8 });
    const sourceA = scene.sources[CHANNEL_A] as number;
    const sourceB = scene.sources[CHANNEL_B] as number;
    await scene.setMessages(CHANNEL_A, episodes(title, 1, 8, 1000));
    await scene.setMessages(CHANNEL_B, [episodeMessage(title, 9, 2000)]);
    const subscriptionId = scene.subscribe(dramaId, sourceA, title);
    await scene.tick(T0);

    const historyAt = '2026-10-31T00:00:00.000Z';
    updateSubscription(
      subscriptionId,
      `auto_switch_probe_at = ?, auto_switch_seen_max = 8, auto_switch_at = ?,
       auto_switch_count = 3, auto_switch_probe_outcome = 'no_better_source'`,
      T0,
      historyAt,
    );

    // (a) plain change: B has no row yet, so `source_id` is rewritten directly.
    scene.subscribe(dramaId, sourceB, title);
    let row = subscriptionRow(subscriptionId);
    assert.equal(row.source_id, sourceB);
    assert.equal(row.auto_switch_probe_at, null, 'a manual change restarts the probe cooldown');
    assert.equal(row.auto_switch_seen_max, 0);
    assert.equal(row.auto_switch_probe_outcome, null, 'the previous judgment is dropped too');
    assert.equal(row.auto_switch_at, historyAt, 'switch history is kept');
    assert.equal(row.auto_switch_count, 3);

    // (b) role swap: A already has a fallback row, so the two rows trade roles.
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, kind, next_run_at, created_at, updated_at)
         VALUES (?, ?, '2160p', 1, 3600, 'Asia/Shanghai', 0, 1, 'fallback', NULL, ?, ?)`,
      )
      .run(dramaId, sourceA, stamp, stamp);
    const fallback = getDb()
      .prepare("SELECT id FROM subscriptions WHERE drama_id = ? AND source_id = ? AND kind = 'fallback'")
      .get(dramaId, sourceA) as { id: number };
    updateSubscription(
      fallback.id,
      "auto_switch_probe_at = ?, auto_switch_seen_max = 5, auto_switch_probe_outcome = 'flood_wait'",
      T0,
    );

    const swapped = scene.subscribe(dramaId, sourceA, title);
    assert.equal(swapped, fallback.id, 'the fallback row becomes the primary row');
    row = subscriptionRow(fallback.id);
    assert.equal(row.kind, 'primary');
    assert.equal(row.source_id, sourceA);
    assert.equal(row.auto_switch_probe_at, null, 'the promoted row restarts from scratch');
    assert.equal(row.auto_switch_seen_max, 0);
    assert.equal(row.auto_switch_probe_outcome, null);
    assert.equal(subscriptionRow(subscriptionId).kind, 'fallback', 'the old primary was demoted');
  } finally {
    await scene.close();
  }
});

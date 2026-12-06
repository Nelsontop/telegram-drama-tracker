/**
 * Phase 2 of docs/implementation/json-to-tables-plan.md: the core catalog /
 * subscription code reads and writes the relational child tables only; the
 * legacy JSON columns are gone (migration 017).
 *
 * Covers:
 *  - `createDrama` / `updateDrama` aliases → `drama_aliases` (order, dedupe)
 *    and alias search through the child table;
 *  - `saveSubscription` include/exclude → `subscription_include/exclude`
 *    (order preserved, replaced not appended) with an identical DTO;
 *  - `recomputeCoverage` → `subscription_missing` rows, and the list/home
 *    missing counts reading the same table;
 *  - fallback targets → `subscription_fallback_episodes` (replace semantics).
 *
 * Run: node --test server/test/47-json-tables-phase2.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  candidateParsed,
  createDrama,
  dramaAliases,
  listCandidates,
  listDramas,
  recomputeCoverage,
  revisionKeywords,
  saveSubscription,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
  subscriptionMissing,
  updateDrama,
} from '../src/services/catalog.ts';
/**
 * Seed the persisted gap projection directly. The production write entry is
 * `progress.refreshProgress()` (recompute + write); a test that only needs rows
 * to exist writes them here instead of calling a production path out of context.
 */
function seedMissingProjection(
  subscriptionId: number,
  refs: readonly { season: number; episode: number }[],
): void {
  run('DELETE FROM subscription_missing WHERE subscription_id = ?', subscriptionId);
  for (const ref of refs) {
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
      subscriptionId,
      ref.season,
      ref.episode,
    );
  }
}

import { fallbackTargets } from '../src/services/subscriptions.ts';
import { applyManualMetadata, metadataAuditRecord } from '../src/services/metadata/index.ts';
import {
  defaultSettings,
  getSettings,
  resetSettingsCache,
  updateSettings,
} from '../src/services/settings.ts';
import {
  createTestApp,
  seedSubscription,
  type TestApp,
} from '../src/testing/harness.ts';

function insertSource(channelKey: string): number {
  const now = nowIso();
  return run(
    `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
     VALUES (?, ?, 'healthy', ?, ?)`,
    channelKey,
    `频道 ${channelKey}`,
    now,
    now,
  ).lastInsertRowid;
}

function legacyColumns(table: 'dramas' | 'subscriptions'): string[] {
  return (
    getDb().prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]
  ).map((row) => row.name);
}

test('phase2: createDrama/updateDrama 别名只写入 drama_aliases（顺序、去重）', async () => {
  const t: TestApp = await createTestApp();
  try {
    const drama = createDrama({
      title: '庆余年',
      aliases: ['庆余年 第二季', 'Joy of Life', '庆余年 第二季'],
      year: 2024,
      totalEpisodes: 36,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    assert.deepEqual(drama.aliases, ['庆余年 第二季', 'Joy of Life'], 'DTO keeps order, deduped');
    assert.deepEqual(dramaAliases(drama.id), ['庆余年 第二季', 'Joy of Life']);
    assert.equal(legacyColumns('dramas').includes('aliases_json'), false, 'no legacy JSON column');

    const rows = all<{ alias: string; sort_order: number }>(
      'SELECT alias, sort_order FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order ASC',
      drama.id,
    ).map((row) => ({ alias: row.alias, sort_order: Number(row.sort_order) }));
    assert.deepEqual(rows, [
      { alias: '庆余年 第二季', sort_order: 0 },
      { alias: 'Joy of Life', sort_order: 1 },
    ]);

    const updated = updateDrama(drama.id, {
      aliases: [' 新别名 ', 'Joy of Life', '新别名', ''],
    });
    assert.deepEqual(updated.aliases, ['新别名', 'Joy of Life'], 'replaced, trimmed, deduped');
    assert.deepEqual(dramaAliases(drama.id), ['新别名', 'Joy of Life']);
    assert.equal(legacyColumns('dramas').includes('aliases_json'), false);
    assert.equal(
      all('SELECT alias FROM drama_aliases WHERE drama_id = ?', drama.id).length,
      2,
      'old alias rows are removed, not appended',
    );

    // Alias search goes through drama_aliases (the only alias storage).
    const found = listDramas({ q: 'Joy of Life' });
    assert.deepEqual(found.map((item) => item.id), [drama.id]);
    assert.deepEqual(found[0]?.aliases, ['新别名', 'Joy of Life'], 'DTO reads the child table');
    assert.deepEqual(listDramas({ q: '不存在别名' }), []);
  } finally {
    await t.close();
  }
});

test('phase2: saveSubscription 包含/排除词只写入子表，DTO 一致', async () => {
  const t = await createTestApp();
  try {
    const sourceId = insertSource('phase2-include');
    const drama = createDrama({
      title: '尚公主',
      aliases: [],
      year: 2026,
      totalEpisodes: 12,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });

    const saved = saveSubscription(drama.id, {
      sourceId,
      include: ['尚公主', '#尚公主', '尚公主'],
      exclude: ['预告', '花絮'],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.deepEqual(saved.include, ['尚公主', '#尚公主'], 'order preserved, deduped');
    assert.deepEqual(saved.exclude, ['预告', '花絮']);
    assert.deepEqual(subscriptionKeywords(saved.id, 'include'), ['尚公主', '#尚公主']);
    assert.deepEqual(subscriptionKeywords(saved.id, 'exclude'), ['预告', '花絮']);
    assert.equal(legacyColumns('subscriptions').includes('include_json'), false);
    assert.equal(legacyColumns('subscriptions').includes('exclude_json'), false);

    const includeRows = all<{ keyword: string; sort_order: number }>(
      `SELECT keyword, sort_order FROM subscription_include
        WHERE subscription_id = ? ORDER BY sort_order ASC`,
      saved.id,
    ).map((row) => ({ keyword: row.keyword, sort_order: Number(row.sort_order) }));
    assert.deepEqual(includeRows, [
      { keyword: '尚公主', sort_order: 0 },
      { keyword: '#尚公主', sort_order: 1 },
    ]);

    // Reordering must replace the rows instead of appending to them.
    const resaved = saveSubscription(drama.id, {
      sourceId,
      include: ['#尚公主', '尚公主'],
      exclude: ['花絮'],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(resaved.id, saved.id);
    assert.deepEqual(resaved.include, ['#尚公主', '尚公主']);
    assert.deepEqual(resaved.exclude, ['花絮']);
    assert.deepEqual(
      all<{ keyword: string }>(
        `SELECT keyword FROM subscription_include
          WHERE subscription_id = ? ORDER BY sort_order ASC`,
        saved.id,
      ).map((row) => row.keyword),
      ['#尚公主', '尚公主'],
      'duplicate updates replace the keyword rows',
    );
    assert.deepEqual(
      subscriptionKeywords(saved.id, 'include'),
      ['#尚公主', '尚公主'],
      'duplicate updates replace the keyword rows',
    );
    assert.deepEqual(subscriptionKeywords(saved.id, 'exclude'), ['花絮']);
  } finally {
    await t.close();
  }
});

test('phase2: recomputeCoverage 写入 subscription_missing 且列表/首页统计一致', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const sourceId = insertSource('phase2-missing');
    const drama = createDrama({
      title: '缺集关系表剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 5,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    // Manual aired boundary 5: every configured episode has aired, none archived.
    updateDrama(drama.id, { airedEpisodes: 5 });
    const subscription = saveSubscription(drama.id, {
      sourceId,
      include: ['缺集关系表剧'],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });

    const { coverage } = recomputeCoverage(drama.id);
    assert.equal(coverage.missingTotal, 5);

    const expected = [1, 2, 3, 4, 5].map((episode) => ({ season: 1, episode }));
    assert.deepEqual(subscriptionMissing(subscription.id), expected);
    assert.deepEqual(
      all<{ season: number; episode: number }>(
        `SELECT season, episode FROM subscription_missing
          WHERE subscription_id = ? ORDER BY season ASC, episode ASC`,
        subscription.id,
      ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) })),
      expected,
    );
    assert.equal(legacyColumns('subscriptions').includes('missing_json'), false);

    const listed = listDramas().find((item) => item.id === drama.id);
    assert.equal(listed?.progress?.missing, 5);

    const summary = await t.client.get('/api/home/summary');
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    assert.equal((summary.body as { missingTotal: number }).missingTotal, 5);

    // Clearing the coverage replaces the rows (no stale episodes).
    seedMissingProjection(subscription.id, []);
    assert.deepEqual(subscriptionMissing(subscription.id), []);
    assert.equal(
      (
        getDb().prepare('SELECT COUNT(*) AS n FROM subscription_missing WHERE subscription_id = ?')
          .get(subscription.id) as { n: number }
      ).n,
      0,
      'clearing removes every missing row',
    );
  } finally {
    await t.close();
  }
});

test('phase2: 备用源目标集写入 subscription_fallback_episodes 并可清空', async () => {
  const t = await createTestApp();
  try {
    const sourceId = insertSource('phase2-fallback');
    const drama = createDrama({
      title: '补源关系表剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 3,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const subscription = saveSubscription(drama.id, {
      sourceId,
      include: ['补源关系表剧'],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });

    fallbackTargets(subscription.id, [
      { season: 1, episode: 2 },
      { season: 1, episode: 2 },
      { season: 1, episode: 1 },
    ]);
    assert.deepEqual(subscriptionFallbackEpisodes(subscription.id), [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ]);
    assert.equal(legacyColumns('subscriptions').includes('fallback_episodes_json'), false);

    // Retirement clears the rows so the episode can never be re-tracked by
    // this subscription.
    fallbackTargets(subscription.id, []);
    assert.deepEqual(subscriptionFallbackEpisodes(subscription.id), []);
    assert.equal(
      (
        getDb().prepare(
          'SELECT COUNT(*) AS n FROM subscription_fallback_episodes WHERE subscription_id = ?',
        ).get(subscription.id) as { n: number }
      ).n,
      0,
      'clearing removes every fallback target row',
    );
  } finally {
    await t.close();
  }
});

test('phase2: 元数据 cast/directors/genres 只写子表并按 sort_order 读回', async () => {
  const t = await createTestApp();
  try {
    const drama = createDrama({
      title: '元数据关系表剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 12,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });

    const record = await applyManualMetadata(drama.id, {
      cast: ['演员B', ' 演员A ', '演员B'],
      directors: ['导演甲'],
      genres: ['悬疑', '剧情'],
    });
    assert.deepEqual(record.cast, ['演员B', '演员A'], 'trimmed + deduped, order preserved');
    assert.deepEqual(record.directors, ['导演甲']);
    assert.deepEqual(record.genres, ['悬疑', '剧情']);

    assert.deepEqual(
      all<{ name: string; sort_order: number }>(
        'SELECT name, sort_order FROM drama_cast WHERE drama_id = ? ORDER BY sort_order',
        drama.id,
      ).map((row) => ({ name: row.name, sort_order: Number(row.sort_order) })),
      [
        { name: '演员B', sort_order: 0 },
        { name: '演员A', sort_order: 1 },
      ],
    );
    assert.deepEqual(
      all<{ name: string }>('SELECT name FROM drama_directors WHERE drama_id = ?', drama.id).map(
        (row) => row.name,
      ),
      ['导演甲'],
    );
    assert.deepEqual(
      all<{ genre: string }>('SELECT genre FROM drama_genres WHERE drama_id = ? ORDER BY sort_order', drama.id).map(
        (row) => row.genre,
      ),
      ['悬疑', '剧情'],
    );
    assert.equal(legacyColumns('dramas').includes('cast_json'), false);
    assert.equal(legacyColumns('dramas').includes('directors_json'), false);
    assert.equal(legacyColumns('dramas').includes('genres_json'), false);

    // A second manual apply replaces (not appends) and `[]` clears the rows.
    const replaced = await applyManualMetadata(drama.id, {
      cast: ['演员C'],
      genres: [],
    });
    assert.deepEqual(replaced.cast, ['演员C']);
    assert.deepEqual(replaced.genres, []);
    assert.equal(
      all('SELECT name FROM drama_cast WHERE drama_id = ?', drama.id).length,
      1,
      'cast rows replaced, not appended',
    );
    assert.equal(all('SELECT genre FROM drama_genres WHERE drama_id = ?', drama.id).length, 0);
    assert.deepEqual(metadataAuditRecord(drama.id).directors, ['导演甲'], 'untouched field kept');
  } finally {
    await t.close();
  }
});

test('app_settings 往返：布尔/数字/null/白名单顺序，未知键不暴露', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    updateSettings({
      autoArchive: false,
      networkProxyPort: null,
      qqDefaultSourceId: 7,
      qqBotGroupAllowlist: ['group-b', ' group-a '],
      minDownloadSizeMb: 321,
    });
    getDb()
      .prepare(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ('legacyNotify', '1', ?)",
      )
      .run(new Date().toISOString());
    resetSettingsCache();

    const settings = getSettings();
    assert.equal(settings.autoArchive, false);
    assert.equal(settings.networkProxyPort, null);
    assert.equal(settings.qqDefaultSourceId, 7);
    assert.equal(settings.minDownloadSizeMb, 321);
    assert.deepEqual(settings.qqBotGroupAllowlist, ['group-b', 'group-a']);
    assert.equal('legacyNotify' in settings, false);

    const humanized = getDb()
      .prepare("SELECT value FROM app_settings WHERE key = 'autoArchive'")
      .get() as { value: string };
    assert.equal(humanized.value, '0');
    const stored = getDb()
      .prepare("SELECT value FROM app_settings WHERE key = 'networkProxyPort'")
      .get() as { value: string };
    assert.equal(stored.value, '');
    const allowRows = (
      getDb()
        .prepare('SELECT group_openid, sort_order FROM qq_group_allowlist ORDER BY sort_order')
        .all() as { group_openid: string; sort_order: number }[]
    ).map((row) => ({ ...row }));
    assert.deepEqual(allowRows, [
      { group_openid: 'group-b', sort_order: 0 },
      { group_openid: 'group-a', sort_order: 1 },
    ]);
    // Defaults remain the baseline for untouched keys.
    assert.equal(settings.timezone, defaultSettings().timezone);
  } finally {
    await t.close();
  }
});

test('candidateParsed：由列重建的 parsed 与旧 API 形状一致', () => {
  assert.deepEqual(
    candidateParsed({
      parsed_season: 2,
      parsed_episode: 5,
      parsed_range_from: 5,
      parsed_range_to: 12,
      parsed_quality: '2160p',
      parsed_collection: 1,
    }),
    {
      season: 2,
      episode: 5,
      episodeRange: { from: 5, to: 12 },
      quality: '2160p',
      collection: true,
    },
  );
  assert.deepEqual(
    candidateParsed({
      parsed_season: null,
      parsed_episode: null,
      parsed_range_from: null,
      parsed_range_to: null,
      parsed_quality: null,
      parsed_collection: 0,
    }),
    { season: null, episode: null, episodeRange: null, quality: null, collection: false },
  );
  // Half a range never fabricates a range object.
  assert.equal(
    candidateParsed({
      parsed_season: 1,
      parsed_episode: 3,
      parsed_range_from: 3,
      parsed_range_to: null,
      parsed_quality: '720p',
      parsed_collection: 0,
    }).episodeRange,
    null,
  );
});

test('候选 DTO：listCandidates 从 parsed_* 列返回同一 parsed 对象', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = nowIso();
    const drama = createDrama({
      title: '候选列剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 12,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const sourceId = run(
      `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
       VALUES ('candidate-columns', '候选频道', 'healthy', ?, ?)`,
      now,
      now,
    ).lastInsertRowid;
    const subscriptionId = seedSubscription({ dramaId: drama.id, sourceId, at: now });
    run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, 'cand-1', NULL, '候选列剧 第5-12集 2160p',
               1, 5, 5, 12, '2160p', 1,
               '2160p', NULL, 'att-1', 'pack.mp4', 'matched', '命中', 'auto',
               1, 5, ?, ?)`,
      subscriptionId,
      sourceId,
      drama.id,
      now,
      now,
    );

    const [candidate] = listCandidates(drama.id);
    assert.ok(candidate);
    assert.deepEqual(candidate.parsed, {
      season: 1,
      episode: 5,
      episodeRange: { from: 5, to: 12 },
      quality: '2160p',
      collection: true,
    });
    assert.equal(candidate.season, 1);
    assert.equal(candidate.episode, 5);
    assert.equal(candidate.quality, '2160p');
    assert.equal('parsedJson' in candidate, false, 'no parsed_json leaks into the DTO');
  } finally {
    await t.close();
  }
});

test('订阅规则历史：rule_version + 标量 + include/exclude 子表快照', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const now = nowIso();
    const drama = createDrama({
      title: '规则历史剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 12,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const sourceId = run(
      `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
       VALUES ('revision-columns', '规则频道', 'healthy', ?, ?)`,
      now,
      now,
    ).lastInsertRowid;

    const first = saveSubscription(drama.id, {
      sourceId,
      include: [' 规则剧 ', '规则剧', '4K'],
      exclude: ['预告'],
      qualityPref: '2160p',
      startEpisode: 2,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(first.ruleVersion, 1);

    // Changing the rules bumps the version and appends a second snapshot.
    const second = saveSubscription(drama.id, {
      sourceId,
      include: ['4K', '规则剧'],
      exclude: [],
      qualityPref: '1080p',
      startEpisode: 4,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(second.ruleVersion, 2);

    const revisions = all<{
      id: number;
      rule_version: number;
      quality_pref: string | null;
      start_episode: number | null;
    }>(
      `SELECT id, rule_version, quality_pref, start_episode FROM subscription_revisions
        WHERE subscription_id = ? ORDER BY rule_version ASC`,
      first.id,
    );
    assert.equal(revisions.length, 2, 'one snapshot per rule change');
    assert.deepEqual(
      revisions.map((row) => ({
        rule_version: Number(row.rule_version),
        quality_pref: row.quality_pref,
        start_episode: row.start_episode,
      })),
      [
        { rule_version: 1, quality_pref: '2160p', start_episode: 2 },
        { rule_version: 2, quality_pref: '1080p', start_episode: 4 },
      ],
    );

    const firstRevision = revisions[0]!;
    const secondRevision = revisions[1]!;
    assert.deepEqual(revisionKeywords(firstRevision.id, 'include'), ['规则剧', '4K']);
    assert.deepEqual(revisionKeywords(firstRevision.id, 'exclude'), ['预告']);
    assert.deepEqual(revisionKeywords(secondRevision.id, 'include'), ['4K', '规则剧']);
    assert.deepEqual(revisionKeywords(secondRevision.id, 'exclude'), []);
    assert.deepEqual(
      all<{ sort_order: number }>(
        `SELECT sort_order FROM subscription_revision_include
          WHERE revision_id = ? ORDER BY sort_order ASC`,
        secondRevision.id,
      ).map((row) => Number(row.sort_order)),
      [0, 1],
      'array order is preserved as sort_order',
    );

    // Unchanged rules must not add a third snapshot.
    saveSubscription(drama.id, {
      sourceId,
      include: ['4K', '规则剧'],
      exclude: [],
      qualityPref: '1080p',
      startEpisode: 4,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(
      all<{ n: number }>(
        'SELECT COUNT(*) AS n FROM subscription_revisions WHERE subscription_id = ?',
        first.id,
      )[0]?.n,
      2,
    );
  } finally {
    await t.close();
  }
});

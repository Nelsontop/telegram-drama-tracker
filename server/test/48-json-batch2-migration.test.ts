/**
 * Batch 2 of docs/implementation/json-to-tables-plan.md:
 *   candidates.parsed_json              → `parsed_*` columns
 *   qq_commands.intent_json             → `intent_*` columns
 *   subscription_revisions.rules_json   → `quality_pref` / `start_episode` +
 *                                          `subscription_revision_include/exclude`
 *
 * Migration 018 backfills real SQLite databases migrated to 017; 019 drops the
 * three JSON columns. The tests also pin the unchanged public DTO shapes
 * (`candidates[].parsed`, rule history rows).
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, getDb, run, schemaVersion } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  candidateParsed,
  createDrama,
  listCandidates,
  revisionKeywords,
  saveSubscription,
} from '../src/services/catalog.ts';
import { createTestApp } from '../src/testing/harness.ts';

const migrationsDir = path.join(import.meta.dirname, '..', 'src', 'db', 'migrations');
const MIGRATION_018 = '018_candidate_intent_revision_tables.sql';
const MIGRATION_019 = '019_drop_candidate_intent_revision_json.sql';
/** Latest migration of the production sequence (bumped when a new one is added). */
const MIGRATION_LATEST = '023_auto_switch_source.sql';
const STAMP = '2026-10-30T00:00:00.000Z';

function migrationFilesBefore(target: string): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => /^\d+.*\.sql$/.test(name) && name < target)
    .sort();
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

/** Opens a throwaway database migrated to 017 (the base schema for batch 2). */
function openBaseDb(dir: string): DatabaseSync {
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of migrationFilesBefore(MIGRATION_018)) {
    db.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  return db;
}

function seedCatalog(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO dramas (id, title, created_at, updated_at) VALUES (1, '测试剧', ?, ?)`,
  ).run(STAMP, STAMP);
  db.prepare(
    `INSERT INTO sources (id, channel_key, title, created_at, updated_at)
     VALUES (1, 'testchannel', '测试频道', ?, ?)`,
  ).run(STAMP, STAMP);
  db.prepare(
    `INSERT INTO subscriptions (id, drama_id, source_id, created_at, updated_at)
     VALUES (1, 1, 1, ?, ?)`,
  ).run(STAMP, STAMP);
}

function insertCandidateRow(db: DatabaseSync, id: number, parsedJson: string): void {
  db.prepare(
    `INSERT INTO candidates
       (id, subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        parsed_json, quality, size_bytes, attachment_key, attachment_name, verdict, reason,
        review_state, season_number, episode_number, first_seen_at, updated_at)
     VALUES (?, 1, 1, 1, ?, NULL, '测试剧 第5集', ?, '1080p', NULL, ?, NULL,
             'matched', '命中', 'auto', 1, 5, ?, ?)`,
  ).run(id, `msg-${id}`, parsedJson, `att-${id}`, STAMP, STAMP);
}

test('迁移 018：candidates.parsed_json 回填为带类型的 parsed_* 列', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig018-parsed-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCandidateRow(
      db,
      1,
      JSON.stringify({
        season: 2,
        episode: 5,
        episodeRange: { from: 5, to: 12 },
        quality: '2160p',
        collection: true,
      }),
    );
    insertCandidateRow(db, 2, '{}');
    insertCandidateRow(db, 3, 'not-json');
    insertCandidateRow(db, 4, JSON.stringify({ collection: 1 }));

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_018), 'utf8'));

    const rows = db
      .prepare(
        `SELECT id, parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
                parsed_quality, parsed_collection
           FROM candidates ORDER BY id ASC`,
      )
      .all() as Record<string, unknown>[];
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        {
          id: 1,
          parsed_season: 2,
          parsed_episode: 5,
          parsed_range_from: 5,
          parsed_range_to: 12,
          parsed_quality: '2160p',
          parsed_collection: 1,
        },
        {
          id: 2,
          parsed_season: null,
          parsed_episode: null,
          parsed_range_from: null,
          parsed_range_to: null,
          parsed_quality: null,
          parsed_collection: 0,
        },
        {
          id: 3,
          parsed_season: null,
          parsed_episode: null,
          parsed_range_from: null,
          parsed_range_to: null,
          parsed_quality: null,
          parsed_collection: 0,
        },
        {
          id: 4,
          parsed_season: null,
          parsed_episode: null,
          parsed_range_from: null,
          parsed_range_to: null,
          parsed_quality: null,
          parsed_collection: 1,
        },
      ],
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 018：qq_commands.intent_json 回填 intent_* 列并补 intent_source', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig018-intent-'));
  const db = openBaseDb(dir);
  try {
    const insertCommand = db.prepare(
      `INSERT INTO qq_commands
         (id, group_openid, message_id, raw_text, intent_source, intent_json, created_at, updated_at)
       VALUES (?, 'group-1', ?, '测试', ?, ?, ?, ?)`,
    );
    insertCommand.run(
      1,
      'msg-1',
      null,
      JSON.stringify({
        kind: 'watch',
        dramaTitle: '测试剧',
        choiceIndex: null,
        reason: '用户想追剧',
        source: 'llm',
        model: 'deepseek-chat',
        latencyMs: 812,
        error: null,
      }),
      STAMP,
      STAMP,
    );
    // An already recorded source is authoritative (COALESCE keeps it).
    insertCommand.run(
      2,
      'msg-2',
      'rules',
      JSON.stringify({ kind: 'status', dramaTitle: null, source: 'llm' }),
      STAMP,
      STAMP,
    );
    insertCommand.run(3, 'msg-3', null, 'not-json', STAMP, STAMP);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_018), 'utf8'));

    const rows = db
      .prepare(
        `SELECT id, intent_source, intent_kind, intent_title, intent_choice_index,
                intent_reason, intent_model, intent_latency_ms, intent_error
           FROM qq_commands ORDER BY id ASC`,
      )
      .all() as Record<string, unknown>[];
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        {
          id: 1,
          intent_source: 'llm',
          intent_kind: 'watch',
          intent_title: '测试剧',
          intent_choice_index: null,
          intent_reason: '用户想追剧',
          intent_model: 'deepseek-chat',
          intent_latency_ms: 812,
          intent_error: null,
        },
        {
          id: 2,
          intent_source: 'rules',
          intent_kind: 'status',
          intent_title: null,
          intent_choice_index: null,
          intent_reason: null,
          intent_model: null,
          intent_latency_ms: null,
          intent_error: null,
        },
        {
          id: 3,
          intent_source: null,
          intent_kind: null,
          intent_title: null,
          intent_choice_index: null,
          intent_reason: null,
          intent_model: null,
          intent_latency_ms: null,
          intent_error: null,
        },
      ],
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 018：subscription_revisions 快照拆为标量 + include/exclude 子表', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig018-revision-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    const insertRevision = db.prepare(
      `INSERT INTO subscription_revisions (id, subscription_id, rule_version, rules_json, created_at)
       VALUES (?, 1, ?, ?, ?)`,
    );
    insertRevision.run(
      1,
      1,
      JSON.stringify({
        include: [' 词A ', '词B', '', 42],
        exclude: ['排除', ' 预告 '],
        qualityPref: '2160p',
        startEpisode: 3,
      }),
      STAMP,
    );
    insertRevision.run(2, 2, 'not-json', STAMP);
    insertRevision.run(3, 3, JSON.stringify({ include: '不是数组' }), STAMP);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_018), 'utf8'));

    const revisions = db
      .prepare(
        'SELECT id, quality_pref, start_episode FROM subscription_revisions ORDER BY id ASC',
      )
      .all() as Record<string, unknown>[];
    assert.deepEqual(
      revisions.map((row) => ({ ...row })),
      [
        { id: 1, quality_pref: '2160p', start_episode: 3 },
        { id: 2, quality_pref: null, start_episode: null },
        { id: 3, quality_pref: null, start_episode: null },
      ],
    );

    const includeRows = db
      .prepare(
        `SELECT revision_id, keyword, sort_order FROM subscription_revision_include
          ORDER BY revision_id ASC, sort_order ASC`,
      )
      .all() as Record<string, unknown>[];
    assert.deepEqual(
      includeRows.map((row) => ({ ...row })),
      [
        { revision_id: 1, keyword: '词A', sort_order: 0 },
        { revision_id: 1, keyword: '词B', sort_order: 1 },
      ],
    );

    const excludeRows = db
      .prepare(
        `SELECT revision_id, keyword, sort_order FROM subscription_revision_exclude
          ORDER BY revision_id ASC, sort_order ASC`,
      )
      .all() as Record<string, unknown>[];
    assert.deepEqual(
      excludeRows.map((row) => ({ ...row })),
      [
        { revision_id: 1, keyword: '排除', sort_order: 0 },
        { revision_id: 1, keyword: '预告', sort_order: 1 },
      ],
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 019：删除三个旧 JSON 列，数据与保留 JSON 列保持', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig019-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCandidateRow(
      db,
      1,
      JSON.stringify({ season: 1, episode: 5, quality: '1080p', collection: false }),
    );
    db.prepare(
      `INSERT INTO qq_commands
         (id, group_openid, message_id, raw_text, intent_json, created_at, updated_at)
       VALUES (1, 'group-1', 'msg-1', '测试', ?, ?, ?)`,
    ).run(JSON.stringify({ kind: 'watch', dramaTitle: '测试剧', source: 'llm' }), STAMP, STAMP);
    db.prepare(
      `INSERT INTO subscription_revisions (id, subscription_id, rule_version, rules_json, created_at)
       VALUES (1, 1, 1, ?, ?)`,
    ).run(JSON.stringify({ include: ['词A'], exclude: [], qualityPref: '720p', startEpisode: 2 }), STAMP);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_018), 'utf8'));
    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_019), 'utf8'));

    assert.equal(tableColumns(db, 'candidates').includes('parsed_json'), false);
    assert.equal(tableColumns(db, 'qq_commands').includes('intent_json'), false);
    assert.equal(tableColumns(db, 'subscription_revisions').includes('rules_json'), false);

    // Backfilled data survives the drop.
    const candidate = db
      .prepare(
        'SELECT parsed_season, parsed_episode, parsed_quality, parsed_collection FROM candidates WHERE id = 1',
      )
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...candidate }, {
      parsed_season: 1,
      parsed_episode: 5,
      parsed_quality: '1080p',
      parsed_collection: 0,
    });
    const command = db
      .prepare(
        'SELECT intent_source, intent_kind, intent_title FROM qq_commands WHERE id = 1',
      )
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...command }, {
      intent_source: 'llm',
      intent_kind: 'watch',
      intent_title: '测试剧',
    });
    const revision = db
      .prepare('SELECT quality_pref, start_episode FROM subscription_revisions WHERE id = 1')
      .get() as Record<string, unknown>;
    assert.deepEqual({ ...revision }, { quality_pref: '720p', start_episode: 2 });
    assert.deepEqual(
      (
        db
          .prepare('SELECT keyword FROM subscription_revision_include WHERE revision_id = 1')
          .all() as { keyword: string }[]
      ).map((row) => row.keyword),
      ['词A'],
    );

    // Retained JSON is now exactly: audit/cache/backup + transient command state.
    const retained: Array<[string, string]> = [
      ['events', 'data_json'],
      ['import_batches', 'summary_json'],
      ['backups', 'manifest_json'],
      ['qq_commands', 'args_json'],
      ['metadata_cache', 'result_json'],
    ];
    for (const [table, column] of retained) {
      assert.equal(tableColumns(db, table).includes(column), true, `${table}.${column} kept`);
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('生产迁移序列跑到 023：业务 JSON 列全部消失，schema 版本为 023', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(schemaVersion(), MIGRATION_LATEST);
    assert.equal(tableColumns(getDb(), 'candidates').includes('parsed_json'), false);
    assert.equal(tableColumns(getDb(), 'qq_commands').includes('intent_json'), false);
    assert.equal(
      tableColumns(getDb(), 'subscription_revisions').includes('rules_json'),
      false,
    );
    for (const column of [
      'parsed_season',
      'parsed_episode',
      'parsed_range_from',
      'parsed_range_to',
      'parsed_quality',
      'parsed_collection',
    ]) {
      assert.equal(tableColumns(getDb(), 'candidates').includes(column), true, column);
    }
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* Public DTO shapes stay unchanged                                    */
/* ------------------------------------------------------------------ */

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
    const subscriptionId = run(
      `INSERT INTO subscriptions
         (drama_id, source_id, schedule_interval_seconds, timezone, enabled, created_at, updated_at)
       VALUES (?, ?, 3600, 'Asia/Shanghai', 1, ?, ?)`,
      drama.id,
      sourceId,
      now,
      now,
    ).lastInsertRowid;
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

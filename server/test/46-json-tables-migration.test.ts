/**
 * Migration 016 (business JSON → relational tables) + legacy poster index import.
 *
 * The backfill is exercised against a real SQLite database that is migrated to
 * 015 first, seeded with legacy JSON columns, and then upgraded with 016 — the
 * same SQL the migration runner executes in production.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getDb, schemaVersion } from '../src/db/index.ts';
import {
  defaultSettings,
  getSettings,
  resetSettingsCache,
  updateSettings,
} from '../src/services/settings.ts';
import { migrateLegacyPosterIndex } from '../src/services/metadata/poster.ts';
import { createTestApp } from '../src/testing/harness.ts';

const migrationsDir = path.join(import.meta.dirname, '..', 'src', 'db', 'migrations');
const MIGRATION_016 = '016_business_json_tables.sql';
const STAMP = '2026-10-30T00:00:00.000Z';

function migrationFilesBefore(target: string): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => /^\d+.*\.sql$/.test(name) && name < target)
    .sort();
}

test('迁移 016：从旧 JSON 列回填子表（dramas/subscriptions/qq_commands）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig016-'));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const file of migrationFilesBefore(MIGRATION_016)) {
      db.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    db.prepare(
      `INSERT INTO dramas (id, title, aliases_json, cast_json, directors_json, genres_json, created_at, updated_at)
       VALUES (1, '测试剧', ?, ?, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify([' 别名A ', '', '别名B', 42]),
      JSON.stringify(['演员1', ' 演员2 ']),
      JSON.stringify(['导演1']),
      JSON.stringify(['剧情', ' 悬疑 ']),
      STAMP,
      STAMP,
    );
    db.prepare(
      `INSERT INTO sources (id, channel_key, title, created_at, updated_at)
       VALUES (1, 'testchannel', '测试频道', ?, ?)`,
    ).run(STAMP, STAMP);
    db.prepare(
      `INSERT INTO subscriptions
         (id, drama_id, source_id, include_json, exclude_json, missing_json,
          fallback_episodes_json, created_at, updated_at)
       VALUES (1, 1, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify([' 词A ', '词B', '']),
      JSON.stringify(['排除']),
      JSON.stringify([
        { season: 1, episode: 3 },
        { episode: 4 },
        { season: 2, episode: 3 },
        { season: 1, episode: 3 },
        { season: 'x', episode: 5 },
        { season: 1, episode: null },
      ]),
      JSON.stringify([{ season: 1, episode: 9 }]),
      STAMP,
      STAMP,
    );
    db.prepare(
      `INSERT INTO qq_commands (id, group_openid, message_id, raw_text, task_ids_json, created_at, updated_at)
       VALUES (1, 'group-1', 'msg-1', '下载 1', ?, ?, ?)`,
    ).run(JSON.stringify([12, 13, '14', null]), STAMP, STAMP);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_016), 'utf8'));

    const rows = <T>(sql: string): T[] =>
      (db.prepare(sql).all() as T[]).map((row) => ({ ...row }));

    assert.deepEqual(
      rows<{ alias: string; sort_order: number }>(
        'SELECT alias, sort_order FROM drama_aliases ORDER BY sort_order',
      ),
      [
        { alias: '别名A', sort_order: 0 },
        { alias: '别名B', sort_order: 2 },
      ],
    );
    assert.deepEqual(
      rows<{ name: string; sort_order: number }>(
        'SELECT name, sort_order FROM drama_cast ORDER BY sort_order',
      ),
      [
        { name: '演员1', sort_order: 0 },
        { name: '演员2', sort_order: 1 },
      ],
    );
    assert.deepEqual(rows<{ name: string }>('SELECT name FROM drama_directors'), [
      { name: '导演1' },
    ]);
    assert.deepEqual(
      rows<{ genre: string; sort_order: number }>(
        'SELECT genre, sort_order FROM drama_genres ORDER BY sort_order',
      ),
      [
        { genre: '剧情', sort_order: 0 },
        { genre: '悬疑', sort_order: 1 },
      ],
    );

    assert.deepEqual(
      rows<{ keyword: string; sort_order: number }>(
        'SELECT keyword, sort_order FROM subscription_include ORDER BY sort_order',
      ),
      [
        { keyword: '词A', sort_order: 0 },
        { keyword: '词B', sort_order: 1 },
      ],
    );
    assert.deepEqual(rows<{ keyword: string }>('SELECT keyword FROM subscription_exclude'), [
      { keyword: '排除' },
    ]);
    assert.deepEqual(
      rows<{ season: number; episode: number }>(
        'SELECT season, episode FROM subscription_missing ORDER BY season, episode',
      ),
      [
        { season: 1, episode: 3 },
        { season: 1, episode: 4 },
        { season: 2, episode: 3 },
      ],
    );
    assert.deepEqual(
      rows<{ season: number; episode: number }>(
        'SELECT season, episode FROM subscription_fallback_episodes',
      ),
      [{ season: 1, episode: 9 }],
    );
    assert.deepEqual(
      rows<{ task_id: number; sort_order: number }>(
        'SELECT task_id, sort_order FROM qq_command_tasks ORDER BY sort_order',
      ),
      [
        { task_id: 12, sort_order: 0 },
        { task_id: 13, sort_order: 1 },
      ],
    );
    assert.equal(
      (
        db.prepare('SELECT COUNT(*) AS n FROM poster_assets').get() as { n: number }
      ).n,
      0,
      'poster_assets 由启动迁移导入，016 保持空表',
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 016：settings 的 app/maintenance 行回填新表并序列化类型', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig016-settings-'));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const file of migrationFilesBefore(MIGRATION_016)) {
      db.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
    }
    const insertSetting = db.prepare(
      'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)',
    );
    insertSetting.run(
      'app',
      JSON.stringify({
        timezone: 'Asia/Tokyo',
        autoArchive: false,
        qqNotifyEnabled: true,
        minDownloadSizeMb: 123,
        networkProxyPort: null,
        mediaIdentityLabel: '',
        qqDefaultQuality: '720p',
        qqBotGroupAllowlist: ['g1', ' g2 ', ''],
        legacyKey: 'kept-as-row',
      }),
      STAMP,
    );
    insertSetting.run(
      'maintenance',
      JSON.stringify({
        active: true,
        reason: 'backup',
        startedAt: '2026-10-29T20:00:00.000Z',
        updatedAt: '2026-10-29T20:01:00.000Z',
      }),
      '2026-10-29T20:01:00.000Z',
    );

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_016), 'utf8'));

    const appRows = (
      db
        .prepare('SELECT key, value, updated_at FROM app_settings ORDER BY key')
        .all() as { key: string; value: string; updated_at: string }[]
    ).map((row) => ({ ...row }));
    const byKey = new Map(appRows.map((row) => [row.key, row.value]));
    assert.equal(byKey.get('timezone'), 'Asia/Tokyo');
    assert.equal(byKey.get('autoArchive'), '0');
    assert.equal(byKey.get('qqNotifyEnabled'), '1');
    assert.equal(byKey.get('minDownloadSizeMb'), '123');
    assert.equal(byKey.get('networkProxyPort'), '');
    assert.equal(byKey.get('mediaIdentityLabel'), '');
    assert.equal(byKey.get('qqDefaultQuality'), '720p');
    assert.equal(byKey.get('legacyKey'), 'kept-as-row');
    assert.equal(byKey.has('qqBotGroupAllowlist'), false);
    assert.ok(appRows.every((row) => row.updated_at === STAMP));

    assert.deepEqual(
      (
        db
          .prepare('SELECT group_openid, sort_order FROM qq_group_allowlist ORDER BY sort_order')
          .all() as { group_openid: string; sort_order: number }[]
      ).map((row) => ({ ...row })),
      [
        { group_openid: 'g1', sort_order: 0 },
        { group_openid: 'g2', sort_order: 1 },
      ],
    );

    assert.deepEqual(
      (
        db
          .prepare('SELECT id, active, reason, started_at, updated_at FROM maintenance_state')
          .all() as Record<string, unknown>[]
      ).map((row) => ({ ...row })),
      [
        {
          id: 1,
          active: 1,
          reason: 'backup',
          started_at: '2026-10-29T20:00:00.000Z',
          updated_at: '2026-10-29T20:01:00.000Z',
        },
      ],
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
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

test('旧海报索引：启动迁移导入 poster_assets 并删除 index.json', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const drama = getDb()
      .prepare(`INSERT INTO dramas (title, created_at, updated_at) VALUES ('海报剧', ?, ?)`)
      .run(STAMP, STAMP);
    const dramaId = Number(drama.lastInsertRowid);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const postersDir = path.join(t.dataDir, 'posters');
    await mkdir(postersDir, { recursive: true });
    await writeFile(path.join(postersDir, `${sha256}.jpg`), bytes);
    await writeFile(
      path.join(postersDir, 'index.json'),
      JSON.stringify({
        byDramaId: {
          [String(dramaId)]: {
            sha256,
            ext: 'jpg',
            mimeType: 'image/jpeg',
            bytes: bytes.length,
            sourceUrl: 'https://img.example/poster.jpg',
            updatedAt: STAMP,
          },
          '9999': {
            sha256,
            ext: 'jpg',
            mimeType: 'image/jpeg',
            bytes: bytes.length,
            sourceUrl: 'https://img.example/missing.jpg',
            updatedAt: STAMP,
          },
          bad: { sha256: 'not-a-sha', ext: 'jpg', bytes: 1 },
        },
      }),
      'utf8',
    );

    await migrateLegacyPosterIndex(t.dataDir);

    const rows = (
      getDb()
        .prepare(
          'SELECT drama_id, sha256, ext, mime_type, bytes, source_url, local_path, updated_at FROM poster_assets',
        )
        .all() as Record<string, unknown>[]
    ).map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      {
        drama_id: dramaId,
        sha256,
        ext: 'jpg',
        mime_type: 'image/jpeg',
        bytes: bytes.length,
        source_url: 'https://img.example/poster.jpg',
        local_path: `posters/${sha256}.jpg`,
        updated_at: STAMP,
      },
    ]);
    assert.equal(existsSync(path.join(postersDir, 'index.json')), false);
    assert.equal(existsSync(path.join(postersDir, `${sha256}.jpg`)), true);
  } finally {
    await t.close();
  }
});

test('旧海报索引损坏：保留文件并记录 warning，不抛出', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const postersDir = path.join(t.dataDir, 'posters');
    await mkdir(postersDir, { recursive: true });
    await writeFile(path.join(postersDir, 'index.json'), '{not-json', 'utf8');

    await migrateLegacyPosterIndex(t.dataDir);

    assert.equal(existsSync(path.join(postersDir, 'index.json')), true);
    const warning = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'metadata' AND severity = 'warning'",
      )
      .get() as { n: number };
    assert.ok(Number(warning.n) >= 1);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* Migration 017: drop legacy JSON columns/tables                      */
/* ------------------------------------------------------------------ */

const MIGRATION_017 = '017_drop_legacy_json.sql';
const MIGRATION_019 = '019_drop_candidate_intent_revision_json.sql';
/** Latest migration of the production sequence (bumped when a new one is added). */
const MIGRATION_LATEST = '023_auto_switch_source.sql';

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

test('迁移 017：删除旧 JSON 列与 settings 表，新表数据和审计 JSON 保留', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig017-'));
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const file of migrationFilesBefore(MIGRATION_016)) {
      db.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
    }

    db.prepare(
      `INSERT INTO dramas (id, title, aliases_json, cast_json, directors_json, genres_json, created_at, updated_at)
       VALUES (1, '测试剧', ?, ?, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify(['别名A']),
      JSON.stringify(['演员1']),
      JSON.stringify(['导演1']),
      JSON.stringify(['剧情']),
      STAMP,
      STAMP,
    );
    db.prepare(
      `INSERT INTO sources (id, channel_key, title, created_at, updated_at)
       VALUES (1, 'testchannel', '测试频道', ?, ?)`,
    ).run(STAMP, STAMP);
    db.prepare(
      `INSERT INTO subscriptions
         (id, drama_id, source_id, include_json, exclude_json, missing_json,
          fallback_episodes_json, created_at, updated_at)
       VALUES (1, 1, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify(['词A']),
      JSON.stringify(['排除']),
      JSON.stringify([{ season: 1, episode: 3 }]),
      JSON.stringify([{ season: 1, episode: 9 }]),
      STAMP,
      STAMP,
    );
    db.prepare(
      `INSERT INTO qq_commands (id, group_openid, message_id, raw_text, task_ids_json, args_json, intent_json, created_at, updated_at)
       VALUES (1, 'group-1', 'msg-1', '下载 1', ?, '{}', NULL, ?, ?)`,
    ).run(JSON.stringify([12, 13]), STAMP, STAMP);
    db.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('app', ?, ?)`,
    ).run(JSON.stringify({ timezone: 'Asia/Tokyo', qqBotGroupAllowlist: ['g1'] }), STAMP);
    db.prepare(
      `INSERT INTO subscription_revisions (subscription_id, rule_version, rules_json, created_at)
       VALUES (1, 1, '{"include":["词A"]}', ?)`,
    ).run(STAMP);

    // 016 backfills, then 017 drops the legacy columns/table.
    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_016), 'utf8'));
    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_017), 'utf8'));

    assert.deepEqual(tableColumns(db, 'drama_aliases'), ['drama_id', 'alias', 'sort_order']);
    for (const column of ['aliases_json', 'cast_json', 'directors_json', 'genres_json']) {
      assert.equal(tableColumns(db, 'dramas').includes(column), false, `dramas.${column} dropped`);
    }
    for (const column of [
      'include_json',
      'exclude_json',
      'missing_json',
      'fallback_episodes_json',
    ]) {
      assert.equal(
        tableColumns(db, 'subscriptions').includes(column),
        false,
        `subscriptions.${column} dropped`,
      );
    }
    assert.equal(tableColumns(db, 'qq_commands').includes('task_ids_json'), false);
    assert.equal(tableColumns(db, 'sources').includes('cursor_json'), false);

    const settingsTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
      .get();
    assert.equal(settingsTable, undefined, 'legacy settings table is dropped');

    const rows = <T>(sql: string, ...params: (string | number | null)[]): T[] =>
      (db.prepare(sql).all(...params) as T[]).map((row) => ({ ...row }));
    assert.deepEqual(rows<{ alias: string }>('SELECT alias FROM drama_aliases'), [
      { alias: '别名A' },
    ]);
    assert.deepEqual(rows<{ keyword: string }>('SELECT keyword FROM subscription_include'), [
      { keyword: '词A' },
    ]);
    assert.deepEqual(
      rows<{ season: number; episode: number }>(
        'SELECT season, episode FROM subscription_missing',
      ),
      [{ season: 1, episode: 3 }],
    );
    assert.deepEqual(
      rows<{ task_id: number }>('SELECT task_id FROM qq_command_tasks ORDER BY sort_order'),
      [{ task_id: 12 }, { task_id: 13 }],
    );
    assert.deepEqual(
      rows<{ timezone: string }>("SELECT value AS timezone FROM app_settings WHERE key = 'timezone'"),
      [{ timezone: 'Asia/Tokyo' }],
    );
    assert.deepEqual(
      rows<{ group_openid: string }>('SELECT group_openid FROM qq_group_allowlist'),
      [{ group_openid: 'g1' }],
    );

    // Audit/cache/backup JSON columns must survive 017.
    const retained: Array<[string, string]> = [
      ['subscription_revisions', 'rules_json'],
      ['candidates', 'parsed_json'],
      ['events', 'data_json'],
      ['import_batches', 'summary_json'],
      ['backups', 'manifest_json'],
      ['qq_commands', 'args_json'],
      ['qq_commands', 'intent_json'],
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

test('生产迁移序列跑到 023：schema 版本与新表存在，旧列不存在', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(schemaVersion(), MIGRATION_LATEST);
    const tables = (
      getDb()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    for (const table of [
      'drama_aliases',
      'drama_cast',
      'drama_directors',
      'drama_genres',
      'subscription_include',
      'subscription_exclude',
      'subscription_missing',
      'subscription_fallback_episodes',
      'subscription_revision_include',
      'subscription_revision_exclude',
      'qq_command_tasks',
      'app_settings',
      'qq_group_allowlist',
      'maintenance_state',
      'poster_assets',
    ]) {
      assert.equal(tables.includes(table), true, `${table} exists`);
    }
    assert.equal(tables.includes('settings'), false, 'legacy settings table is gone');
    assert.equal(tableColumns(getDb(), 'sources').includes('cursor_json'), false);
    assert.equal(tableColumns(getDb(), 'dramas').includes('aliases_json'), false);
    assert.equal(tableColumns(getDb(), 'subscriptions').includes('missing_json'), false);
    assert.equal(tableColumns(getDb(), 'qq_commands').includes('task_ids_json'), false);
    assert.equal(tableColumns(getDb(), 'candidates').includes('parsed_json'), false);
    assert.equal(tableColumns(getDb(), 'qq_commands').includes('intent_json'), false);
    assert.equal(tableColumns(getDb(), 'subscription_revisions').includes('rules_json'), false);
  } finally {
    await t.close();
  }
});

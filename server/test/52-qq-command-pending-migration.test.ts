/**
 * Batch 3 of docs/implementation/json-to-tables-plan.md (§6.2):
 *   qq_commands.args_json's *pending question* payloads →
 *     pending_* columns + `qq_command_choices` / `qq_command_size_{episodes,
 *     messages,attachments}`.
 *
 * Reply facts stay in `args_json` (audit) — the column is retained and there is
 * no drop-column migration after 021. The tests pin three things:
 *   1. the backfill copies every field (including order and explicit false);
 *   2. the public `args` wire shape is byte-for-byte the old `JSON.parse`;
 *   3. pending child rows cascade with the command and facts are untouched.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  getDb,
  schemaVersion,
} from '../src/db/index.ts';
import { commandArgsDto } from '../src/routes/qq.ts';
import { createTestApp } from '../src/testing/harness.ts';

const migrationsDir = path.join(import.meta.dirname, '..', 'src', 'db', 'migrations');
const MIGRATION_021 = '021_qq_command_pending_state.sql';
/** Latest migration of the production sequence (bumped when a new one is added). */
const MIGRATION_LATEST = '023_auto_switch_source.sql';
const STAMP = '2026-11-01T00:00:00.000Z';

type Dict = Record<string, unknown>;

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

/** Opens a throwaway database migrated to 020 (the base schema for batch 3). */
function openBaseDb(dir: string): DatabaseSync {
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of migrationFilesBefore(MIGRATION_021)) {
    db.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  return db;
}

function seedCatalog(db: DatabaseSync): void {
  db.prepare(`INSERT INTO dramas (id, title, created_at, updated_at) VALUES (1, '测试剧', ?, ?)`).run(
    STAMP,
    STAMP,
  );
  db.prepare(
    `INSERT INTO sources (id, channel_key, title, created_at, updated_at)
     VALUES (1, 'testchannel', '测试频道', ?, ?)`,
  ).run(STAMP, STAMP);
  db.prepare(
    `INSERT INTO subscriptions (id, drama_id, source_id, created_at, updated_at)
     VALUES (1, 1, 1, ?, ?)`,
  ).run(STAMP, STAMP);
}

function insertCommand(db: DatabaseSync, id: number, args: unknown): void {
  const raw = typeof args === 'string' ? args : JSON.stringify(args);
  db.prepare(
    `INSERT INTO qq_commands
       (id, group_openid, message_id, raw_text, command, args_json, state, created_at, updated_at)
     VALUES (?, 'group-1', ?, '测试', 'watch', ?, 'received', ?, ?)`,
  ).run(id, `msg-${id}`, raw, STAMP, STAMP);
}

/** Exactly what the old column stored and the old route's `JSON.parse` returned. */
function legacyWire(value: unknown): Dict {
  return JSON.parse(JSON.stringify(value)) as Dict;
}

function row(db: DatabaseSync, id: number): Dict {
  return db.prepare('SELECT * FROM qq_commands WHERE id = ?').get(id) as Dict;
}

/** The command's `args` exactly as `GET /api/qq/messages` builds it. */
function argsOf(db: DatabaseSync, id: number): Dict {
  const choices = db
    .prepare('SELECT * FROM qq_command_choices WHERE command_id = ? ORDER BY sort_order ASC')
    .all(id);
  const episodes = db
    .prepare('SELECT * FROM qq_command_size_episodes WHERE command_id = ? ORDER BY sort_order ASC')
    .all(id);
  const messages = db
    .prepare('SELECT * FROM qq_command_size_messages WHERE command_id = ? ORDER BY sort_order ASC')
    .all(id);
  const attachments = db
    .prepare(
      `SELECT * FROM qq_command_size_attachments
        WHERE command_id = ? ORDER BY message_order ASC, sort_order ASC`,
    )
    .all(id);
  return commandArgsDto(
    row(db, id) as Parameters<typeof commandArgsDto>[0],
    { choices, episodes, messages, attachments } as unknown as Parameters<
      typeof commandArgsDto
    >[1],
  );
}

function count(db: DatabaseSync, table: string, id: number): number {
  const result = db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE command_id = ?`)
    .get(id) as { n: number };
  return Number(result.n);
}

/* ------------------------------------------------------------------ */
/* choice questions                                                    */
/* ------------------------------------------------------------------ */

const DRAMA_ARGS = {
  kind: 'drama',
  candidates: [
    { kind: 'drama', dramaId: 11, title: '剧甲' },
    { kind: 'drama', dramaId: 12, title: '剧乙' },
  ],
};

// `qualityFallback: false` must stay an explicit false; a candidate that never
// carried the optional keys must not grow `matchedEpisodes/bestQuality/...`.
const SOURCE_ARGS = {
  kind: 'source',
  candidates: [
    {
      kind: 'source',
      sourceId: 1,
      title: '频道A',
      matchedEpisodes: 3,
      bestQuality: '2160p',
      qualityFallback: false,
    },
    { kind: 'source', sourceId: 2, title: '频道B' },
  ],
};

test('迁移 021：drama/source 选择回填为列 + choices，args 与旧 JSON 深等', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-choices-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCommand(db, 1, DRAMA_ARGS);
    insertCommand(db, 2, SOURCE_ARGS);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));

    assert.equal(row(db, 1).pending_kind, 'drama');
    assert.equal(row(db, 1).args_json, '{}', 'pending payload leaves args_json');
    assert.equal(row(db, 2).pending_kind, 'source');

    const choices = db
      .prepare(
        `SELECT sort_order, kind, drama_id, title, source_id, matched_episodes,
                best_quality, quality_fallback
           FROM qq_command_choices WHERE command_id = 2 ORDER BY sort_order ASC`,
      )
      .all() as Dict[];
    assert.deepEqual(
      choices.map((choice) => ({ ...choice })),
      [
        {
          sort_order: 0,
          kind: 'source',
          drama_id: null,
          title: '频道A',
          source_id: 1,
          matched_episodes: 3,
          best_quality: '2160p',
          quality_fallback: 0,
        },
        {
          sort_order: 1,
          kind: 'source',
          drama_id: null,
          title: '频道B',
          source_id: 2,
          matched_episodes: null,
          best_quality: null,
          quality_fallback: null,
        },
      ],
      'array order → sort_order, absent keys → NULL, explicit false → 0',
    );

    assert.deepEqual(argsOf(db, 1), legacyWire(DRAMA_ARGS));
    assert.deepEqual(argsOf(db, 2), legacyWire(SOURCE_ARGS));
    // `deepEqual` alone would also accept an explicit `undefined`; pin absence.
    const secondCandidate = (argsOf(db, 2).candidates as Dict[])[1] as Dict;
    assert.equal('qualityFallback' in secondCandidate, false);
    assert.equal('matchedEpisodes' in secondCandidate, false);
    assert.equal('bestQuality' in secondCandidate, false);
    assert.equal((argsOf(db, 1) as { candidates: Dict[] }).candidates.length, 2);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* size-floor question                                                 */
/* ------------------------------------------------------------------ */

const SIZE_ARGS = {
  kind: 'size_accept',
  title: '破冰行动',
  sourceId: 1,
  sourceTitle: '测试频道',
  sizeFloorBytes: 1048576,
  dramaId: null,
  episodes: [
    { season: 1, episode: 46, quality: null, sizeBytes: 4096, fileName: '46.mp4' },
    { season: 2, episode: 1, quality: '1080p', sizeBytes: 8192, fileName: 's2e1.mp4' },
  ],
  messages: [
    {
      messageKey: 'ice-46',
      link: null,
      text: '破冰行动 第46集',
      postedAt: '2024-01-01T00:00:00.000Z',
      attachments: [
        {
          attachmentKey: 'ice-46-att',
          fileName: '46.mp4',
          sizeBytes: 4096,
          mimeType: 'video/mp4',
        },
        {
          attachmentKey: 'ice-46-sub',
          fileName: '46.ass',
          sizeBytes: null,
          mimeType: null,
        },
      ],
    },
    {
      messageKey: 'ice-s2e1',
      link: 'https://example.invalid/2/1',
      text: '破冰行动 第二季 第1集',
      postedAt: '2024-02-01T00:00:00.000Z',
      attachments: [
        {
          attachmentKey: 'ice-s2e1-att',
          fileName: 's2e1.mp4',
          sizeBytes: 8192,
          mimeType: 'video/mp4',
        },
      ],
    },
  ],
};

test('迁移 021：size_accept 回填 episodes/messages/attachments，args 与旧 JSON 深等', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-size-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCommand(db, 1, SIZE_ARGS);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));

    const command = row(db, 1);
    assert.equal(command.pending_kind, 'size_accept');
    assert.equal(command.pending_title, '破冰行动');
    assert.equal(command.pending_source_id, 1);
    assert.equal(command.pending_source_title, '测试频道');
    assert.equal(command.pending_size_floor_bytes, 1048576);
    assert.equal(command.pending_drama_id, null);
    assert.equal(command.pending_action, null);
    assert.equal(command.args_json, '{}');

    assert.deepEqual(
      (
        db
          .prepare(
            `SELECT sort_order, season, episode, quality, size_bytes, file_name
               FROM qq_command_size_episodes WHERE command_id = 1 ORDER BY sort_order ASC`,
          )
          .all() as Dict[]
      ).map((item) => ({ ...item })),
      [
        { sort_order: 0, season: 1, episode: 46, quality: null, size_bytes: 4096, file_name: '46.mp4' },
        { sort_order: 1, season: 2, episode: 1, quality: '1080p', size_bytes: 8192, file_name: 's2e1.mp4' },
      ],
    );
    assert.equal(count(db, 'qq_command_size_messages', 1), 2);
    assert.equal(count(db, 'qq_command_size_attachments', 1), 3);
    assert.deepEqual(
      (
        db
          .prepare(
            `SELECT message_order, sort_order, attachment_key, size_bytes, mime_type
               FROM qq_command_size_attachments WHERE command_id = 1
              ORDER BY message_order ASC, sort_order ASC`,
          )
          .all() as Dict[]
      ).map((item) => ({ ...item })),
      [
        {
          message_order: 0,
          sort_order: 0,
          attachment_key: 'ice-46-att',
          size_bytes: 4096,
          mime_type: 'video/mp4',
        },
        {
          message_order: 0,
          sort_order: 1,
          attachment_key: 'ice-46-sub',
          size_bytes: null,
          mime_type: null,
        },
        {
          message_order: 1,
          sort_order: 0,
          attachment_key: 'ice-s2e1-att',
          size_bytes: 8192,
          mime_type: 'video/mp4',
        },
      ],
      'message_order tracks the messages array index',
    );

    assert.deepEqual(argsOf(db, 1), legacyWire(SIZE_ARGS));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 021：accepted size_accept 回填 pending_action 与 subscription_id', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-accept-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    const accepted = {
      ...SIZE_ARGS,
      dramaId: 1,
      action: 'accept',
      subscriptionId: 1,
    };
    insertCommand(db, 1, accepted);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));

    const command = row(db, 1);
    assert.equal(command.pending_action, 'accept');
    assert.equal(command.subscription_id, 1, '$subscriptionId backfills the existing column');
    assert.equal(command.pending_drama_id, 1);
    assert.equal(command.args_json, '{}');
    assert.deepEqual(
      argsOf(db, 1),
      legacyWire(accepted),
      'action/subscriptionId only appear when answered',
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* reply facts and malformed rows stay audit-only                      */
/* ------------------------------------------------------------------ */

const FACTS = { source: 'testchannel', action: 'started', tasksCreated: 3 };

test('迁移 021：回复事实行原样保留在 args_json，pending 全空', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-facts-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCommand(db, 1, FACTS);
    insertCommand(db, 2, {
      sourceId: 1,
      sourceTitle: '测试频道',
      matchedEpisodes: 2,
      qualityFallback: false,
      autoPickedSource: true,
      consideredSources: 2,
    });
    insertCommand(db, 3, {});

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));

    assert.equal(row(db, 1).pending_kind, null);
    assert.deepEqual(JSON.parse(String(row(db, 1).args_json)), FACTS);
    assert.deepEqual(argsOf(db, 1), legacyWire(FACTS));
    assert.equal(row(db, 2).pending_kind, null);
    assert.equal((argsOf(db, 2) as Dict).autoPickedSource, true);
    assert.deepEqual(argsOf(db, 3), {});
    for (const table of [
      'qq_command_choices',
      'qq_command_size_episodes',
      'qq_command_size_messages',
      'qq_command_size_attachments',
    ]) {
      assert.equal(count(db, table, 1), 0, table);
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 021：坏 JSON / 非对象行不中止，pending 为空且 args_json 不动', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-bad-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCommand(db, 1, 'not-json');
    insertCommand(db, 2, '[]');
    insertCommand(db, 3, 'null');
    insertCommand(db, 4, JSON.stringify({ note: '没有 kind' }));

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));

    assert.equal(row(db, 1).args_json, 'not-json');
    assert.equal(row(db, 2).args_json, '[]');
    assert.equal(row(db, 3).args_json, 'null');
    assert.equal(row(db, 4).args_json, JSON.stringify({ note: '没有 kind' }));
    for (const id of [1, 2, 3, 4]) {
      assert.equal(row(db, id).pending_kind, null);
      assert.equal(count(db, 'qq_command_choices', id), 0);
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('迁移 021：删除命令级联清空四张待答子表', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-mig021-cascade-'));
  const db = openBaseDb(dir);
  try {
    seedCatalog(db);
    insertCommand(db, 1, SIZE_ARGS);
    insertCommand(db, 2, SOURCE_ARGS);

    db.exec(readFileSync(path.join(migrationsDir, MIGRATION_021), 'utf8'));
    assert.equal(count(db, 'qq_command_size_messages', 1), 2);
    assert.equal(count(db, 'qq_command_choices', 2), 2);

    db.prepare('DELETE FROM qq_commands WHERE id = 1').run();
    db.prepare('DELETE FROM qq_commands WHERE id = 2').run();

    for (const table of [
      'qq_command_choices',
      'qq_command_size_episodes',
      'qq_command_size_messages',
      'qq_command_size_attachments',
    ]) {
      assert.equal(count(db, table, 1), 0, `${table} cascade for command 1`);
      assert.equal(count(db, table, 2), 0, `${table} cascade for command 2`);
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* production sequence                                                 */
/* ------------------------------------------------------------------ */

test('生产迁移序列跑到 023：新列/新表存在，args_json 仍保留', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(schemaVersion(), MIGRATION_LATEST);
    const db = getDb();
    for (const column of [
      'pending_kind',
      'pending_action',
      'pending_title',
      'pending_source_id',
      'pending_source_title',
      'pending_size_floor_bytes',
      'pending_drama_id',
    ]) {
      assert.equal(tableColumns(db, 'qq_commands').includes(column), true, column);
    }
    for (const table of [
      'qq_command_choices',
      'qq_command_size_episodes',
      'qq_command_size_messages',
      'qq_command_size_attachments',
    ]) {
      assert.ok(tableColumns(db, table).length > 0, table);
    }
    // Facts still have a home: the audit column is retained (no 022 drop).
    assert.equal(tableColumns(db, 'qq_commands').includes('args_json'), true);
  } finally {
    await t.close();
  }
});

/**
 * ARCH-05 — pending-question codec (`services/qq/pending.ts`).
 *
 * One pending question is serialised by exactly one module now: the write side
 * (`savePendingQuestion`), the execution read side (`loadPendingQuestion`) and
 * the UI wire side (`pendingQuestionWire`). These tests pin that seam directly:
 *
 *  1. choice round-trip (`kind: 'drama' | 'source'`) + absent-key wire rule;
 *  2. size-floor round-trip (scalars, episodes, messages, attachments);
 *  3. clearing a pending question (scalars + stale child rows);
 *  4. child-table replacement (array order → `sort_order`, no duplicates);
 *  5. batched loader used by `/api/qq/messages` matches the single loader;
 *  6. atomicity: a failing caller transaction rolls the whole question back.
 *
 * Fixtures are built by calling `savePendingQuestion` itself — no raw SQL into
 * `qq_command_*` tables — so the tests exercise the real seam, not its schema.
 *
 * Run: node --test --test-concurrency=1 server/test/82-pending-codec.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run, transaction } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  loadPendingQuestion,
  loadPendingQuestions,
  pendingQuestionWire,
  savePendingQuestion,
  type ChoiceArgs,
  type PendingQuestion,
  type SizeAcceptArgs,
} from '../src/services/qq/pending.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

const PENDING_CHILD_TABLES = [
  'qq_command_choices',
  'qq_command_size_episodes',
  'qq_command_size_messages',
  'qq_command_size_attachments',
] as const;

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number(get<{ n: number }>(sql, ...params)?.n ?? 0);
}

function childCount(table: (typeof PENDING_CHILD_TABLES)[number], commandId: number): number {
  return count(`SELECT COUNT(*) AS n FROM ${table} WHERE command_id = ?`, commandId);
}

/** Only the base command row is raw SQL; every pending field goes through the codec. */
function createCommand(messageId: string): number {
  const stamp = nowIso();
  return run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, raw_text, command, state, created_at, updated_at)
     VALUES ('official', 'group-codec', ?, '测试', 'watch', 'received', ?, ?)`,
    messageId,
    stamp,
    stamp,
  ).lastInsertRowid;
}

function pendingScalars(commandId: number): Record<string, unknown> {
  // node:sqlite rows have a null prototype; copy so `deepEqual` compares values.
  return {
    ...(get<Record<string, unknown>>(
      `SELECT pending_kind, pending_action, pending_title, pending_source_id,
              pending_source_title, pending_size_floor_bytes, pending_drama_id
         FROM qq_commands WHERE id = ?`,
      commandId,
    ) ?? {}),
  };
}

function choiceFixture(): ChoiceArgs {
  return {
    kind: 'source',
    candidates: [
      {
        kind: 'source',
        sourceId: 7,
        title: '频道A',
        matchedEpisodes: 2,
        bestQuality: '2160p',
        qualityFallback: false,
      },
      // Bare candidate: every optional key must stay absent on the wire.
      { kind: 'source', sourceId: 8 },
    ],
  };
}

function sizeFixture(): SizeAcceptArgs {
  return {
    kind: 'size_accept',
    title: '破冰行动',
    sourceId: 3,
    sourceTitle: '小文件频道',
    sizeFloorBytes: 1024 * 1024,
    dramaId: null,
    episodes: [
      { season: 1, episode: 46, quality: '1080p', sizeBytes: 4096, fileName: '46.mp4' },
      { season: 1, episode: 47, quality: null, sizeBytes: 8192, fileName: '47.mp4' },
    ],
    messages: [
      {
        messageKey: 'ice-46',
        link: 'https://t.me/channel/46',
        text: '破冰行动 第46集',
        postedAt: '2024-05-01T00:00:00.000Z',
        attachments: [
          { attachmentKey: 'att-46', fileName: '46.mp4', sizeBytes: 4096, mimeType: 'video/mp4' },
        ],
      },
      {
        messageKey: 'ice-47',
        link: null,
        text: '破冰行动 第47集',
        postedAt: '2024-05-02T00:00:00.000Z',
        attachments: [
          { attachmentKey: 'att-47', fileName: '47.mp4', sizeBytes: 8192, mimeType: 'video/mp4' },
          { attachmentKey: 'att-47-poster', fileName: '47.jpg', sizeBytes: null, mimeType: null },
        ],
      },
    ],
  };
}

async function withApp(body: (app: TestApp) => void | Promise<void>): Promise<void> {
  const app = await createTestApp();
  try {
    await body(app);
  } finally {
    await app.close();
  }
}

/* ------------------------------------------------------------------ */
/* 1. choice round-trip + absent-key wire rule                         */
/* ------------------------------------------------------------------ */

test('choice: save → load → wire keeps order and absent keys absent', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-choice');
    const question = choiceFixture();
    savePendingQuestion(commandId, question);

    assert.equal(pendingScalars(commandId).pending_kind, 'source');
    assert.equal(childCount('qq_command_choices', commandId), 2);

    const loaded = loadPendingQuestion(commandId);
    assert.ok(loaded, 'saved question must load');
    const candidateCount = loaded.kind === 'size_accept' ? -1 : loaded.candidates.length;
    assert.equal(loaded.kind, 'source');
    assert.equal(candidateCount, 2);

    const wire = pendingQuestionWire(loaded);
    assert.deepEqual(wire, {
      kind: 'source',
      candidates: [
        {
          kind: 'source',
          sourceId: 7,
          title: '频道A',
          matchedEpisodes: 2,
          bestQuality: '2160p',
          qualityFallback: false,
        },
        { kind: 'source', sourceId: 8 },
      ],
    });
    const bare = (wire.candidates as Array<Record<string, unknown>>)[1]!;
    assert.equal('dramaId' in bare, false, 'absent key must not become null');
    assert.equal('title' in bare, false);
    assert.equal('matchedEpisodes' in bare, false);
    assert.equal('bestQuality' in bare, false);
    // `false` is a real value and must survive the rule.
    const first = (wire.candidates as Array<Record<string, unknown>>)[0]!;
    assert.equal(first.qualityFallback, false);
  });
});

test('choice: drama kind with zero candidates round-trips as an empty list', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-choice-empty');
    savePendingQuestion(commandId, { kind: 'drama', candidates: [] });

    assert.deepEqual(loadPendingQuestion(commandId), { kind: 'drama', candidates: [] });
    assert.deepEqual(pendingQuestionWire({ kind: 'drama', candidates: [] }), {
      kind: 'drama',
      candidates: [],
    });
  });
});

/* ------------------------------------------------------------------ */
/* 2. size-floor round-trip                                            */
/* ------------------------------------------------------------------ */

test('size_accept: scalars, episodes, messages and attachments round-trip', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-size');
    const question = sizeFixture();
    savePendingQuestion(commandId, question);

    assert.deepEqual(pendingScalars(commandId), {
      pending_kind: 'size_accept',
      pending_action: null,
      pending_title: '破冰行动',
      pending_source_id: 3,
      pending_source_title: '小文件频道',
      pending_size_floor_bytes: 1024 * 1024,
      pending_drama_id: null,
    });
    assert.equal(childCount('qq_command_size_episodes', commandId), 2);
    assert.equal(childCount('qq_command_size_messages', commandId), 2);
    assert.equal(count(
      'SELECT COUNT(*) AS n FROM qq_command_size_attachments WHERE command_id = ?',
      commandId,
    ), 3);

    const loaded = loadPendingQuestion(commandId);
    assert.deepEqual(loaded, question);
    assert.deepEqual(pendingQuestionWire(loaded!), {
      kind: 'size_accept',
      title: '破冰行动',
      sourceId: 3,
      sourceTitle: '小文件频道',
      sizeFloorBytes: 1024 * 1024,
      dramaId: null,
      episodes: [
        { season: 1, episode: 46, quality: '1080p', sizeBytes: 4096, fileName: '46.mp4' },
        { season: 1, episode: 47, quality: null, sizeBytes: 8192, fileName: '47.mp4' },
      ],
      messages: [
        {
          messageKey: 'ice-46',
          link: 'https://t.me/channel/46',
          text: '破冰行动 第46集',
          postedAt: '2024-05-01T00:00:00.000Z',
          attachments: [
            { attachmentKey: 'att-46', fileName: '46.mp4', sizeBytes: 4096, mimeType: 'video/mp4' },
          ],
        },
        {
          messageKey: 'ice-47',
          link: null,
          text: '破冰行动 第47集',
          postedAt: '2024-05-02T00:00:00.000Z',
          attachments: [
            { attachmentKey: 'att-47', fileName: '47.mp4', sizeBytes: 8192, mimeType: 'video/mp4' },
            { attachmentKey: 'att-47-poster', fileName: '47.jpg', sizeBytes: null, mimeType: null },
          ],
        },
      ],
    });
  });
});

test('size_accept: answer bookkeeping only appears on the wire once set', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-size-answer');
    savePendingQuestion(commandId, sizeFixture());
    const question = loadPendingQuestion(commandId) as SizeAcceptArgs;

    assert.equal('action' in pendingQuestionWire(question), false);
    assert.equal(pendingScalars(commandId).pending_action, null);

    // The same scalar column the workflow writes when the user accepts.
    savePendingQuestion(commandId, question, { action: 'accept' });
    assert.equal(pendingScalars(commandId).pending_action, 'accept');

    const answered = pendingQuestionWire(loadPendingQuestion(commandId) as SizeAcceptArgs, {
      action: 'accept',
      subscriptionId: 42,
    });
    assert.equal(answered.action, 'accept');
    assert.equal(answered.subscriptionId, 42);
  });
});

/* ------------------------------------------------------------------ */
/* 3. clearing                                                        */
/* ------------------------------------------------------------------ */

test('clearing: null resets scalars and removes every stale child row', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-clear');
    savePendingQuestion(commandId, sizeFixture());
    savePendingQuestion(commandId, choiceFixture());

    assert.equal(childCount('qq_command_size_episodes', commandId), 0, 'stale episodes cleared');
    assert.equal(childCount('qq_command_size_messages', commandId), 0, 'stale messages cleared');
    assert.equal(childCount('qq_command_size_attachments', commandId), 0);
    assert.equal(childCount('qq_command_choices', commandId), 2);
    assert.equal(pendingScalars(commandId).pending_kind, 'source');
    assert.equal(pendingScalars(commandId).pending_title, null, 'size scalars reset');

    savePendingQuestion(commandId, null);

    assert.deepEqual(pendingScalars(commandId), {
      pending_kind: null,
      pending_action: null,
      pending_title: null,
      pending_source_id: null,
      pending_source_title: null,
      pending_size_floor_bytes: null,
      pending_drama_id: null,
    });
    for (const table of PENDING_CHILD_TABLES) {
      assert.equal(childCount(table, commandId), 0, `${table} cleared`);
    }
    assert.equal(loadPendingQuestion(commandId), null);
    assert.equal(loadPendingQuestions([commandId]).has(commandId), false);
  });
});

/* ------------------------------------------------------------------ */
/* 4. child-table replacement                                         */
/* ------------------------------------------------------------------ */

test('replacement: re-saving rewrites order without duplicates', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-replace');
    const first = sizeFixture();
    savePendingQuestion(commandId, first);

    const second: SizeAcceptArgs = {
      ...first,
      episodes: [first.episodes[1]!],
      messages: [first.messages[1]!],
    };
    savePendingQuestion(commandId, second);

    assert.equal(childCount('qq_command_size_episodes', commandId), 1);
    assert.equal(childCount('qq_command_size_messages', commandId), 1);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM qq_command_size_attachments WHERE command_id = ?', commandId),
      2,
    );
    const orders = get<{ sort_order: number }>(
      'SELECT sort_order FROM qq_command_size_episodes WHERE command_id = ?',
      commandId,
    );
    assert.equal(orders?.sort_order, 0, 'array index becomes sort_order again');
    assert.deepEqual(loadPendingQuestion(commandId), second);
  });
});

/* ------------------------------------------------------------------ */
/* 5. batched loader (route page assembly)                            */
/* ------------------------------------------------------------------ */

test('batched load agrees with the single loader and skips non-pending rows', async () => {
  await withApp(() => {
    const choiceId = createCommand('codec-batch-choice');
    const sizeId = createCommand('codec-batch-size');
    const emptyId = createCommand('codec-batch-empty');
    savePendingQuestion(choiceId, choiceFixture());
    savePendingQuestion(sizeId, sizeFixture());

    const batch = loadPendingQuestions([choiceId, sizeId, emptyId]);
    assert.equal(batch.size, 2);
    assert.deepEqual(batch.get(choiceId), loadPendingQuestion(choiceId));
    assert.deepEqual(batch.get(sizeId), loadPendingQuestion(sizeId));
    assert.equal(batch.has(emptyId), false);
    assert.equal(loadPendingQuestions([]).size, 0);
  });
});

/* ------------------------------------------------------------------ */
/* 6. atomicity                                                       */
/* ------------------------------------------------------------------ */

test('atomicity: a failing caller transaction rolls the question back', async () => {
  await withApp(() => {
    const commandId = createCommand('codec-atomic');
    const before = choiceFixture();
    savePendingQuestion(commandId, before);

    assert.throws(() =>
      transaction(() => {
        savePendingQuestion(commandId, sizeFixture());
        throw new Error('caller failed');
      }),
    );

    assert.deepEqual(loadPendingQuestion(commandId), before, 'previous question restored');
    assert.equal(pendingScalars(commandId).pending_kind, 'source');
    assert.equal(childCount('qq_command_size_episodes', commandId), 0);
  });
});

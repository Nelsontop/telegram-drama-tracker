/**
 * Slice S8 — the QQ command state vocabulary is gated against its producer.
 *
 * `services/qq/command-lifecycle.ts` is the only writer of `qq_commands.state`:
 * its vocabulary tables (terminal reasons, processing steps, awaiting kinds) and
 * the `INSERT … 'received'` default name 20 values, and `shared/taxonomy.ts` is
 * the only declaration of those values on the consumer side. Before S8 nothing compared the two: the web log guessed 15
 * labels, 8 of which (`parsing`, `matching`, `binding`, `queued`, `running`,
 * `downloading`, `completed`, `failed`, `ignored`) the backend never writes,
 * while the real values were rendered as bare English tokens.
 *
 * This suite greps the producer (read-only — `services/qq/**` is not touched) and
 * fails when a write site stops agreeing with the taxonomy. Commands that derived
 * the pinned sets:
 *
 *   grep -rhoP "state: '\K[a-z_]+(?=')" \
 *     $(grep -rl "updateCommand" server/src/services/qq/*.ts) | sort -u
 *   grep -n "'received'" server/src/services/qq/command-lifecycle.ts  # INSERT default
 *   grep -rhoE "'(drama|source|size_accept)'" \
 *     server/src/services/qq/pending.ts | sort -u
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  QQ_COMMAND_FAILURE_STATES,
  QQ_COMMAND_IN_PROGRESS_STATES,
  QQ_COMMAND_LEGACY_STATES,
  QQ_COMMAND_STATE_META,
  QQ_COMMAND_STATES,
  QQ_COMMAND_TERMINAL_STATES,
  QQ_PENDING_KINDS,
  isQqCommandFailure,
  isQqCommandInProgress,
  isQqCommandState,
  qqCommandStateMeta,
} from '../../shared/taxonomy.ts';

const QQ_DIR = new URL('../src/services/qq/', import.meta.url);

interface QqSource {
  name: string;
  text: string;
}

function qqSources(): QqSource[] {
  return readdirSync(QQ_DIR)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ name, text: readFileSync(new URL(name, QQ_DIR), 'utf8') }));
}

function sourceNamed(name: string): QqSource {
  const found = qqSources().find((source) => source.name === name);
  assert.ok(found, `找不到 services/qq/${name}`);
  return found;
}

/**
 * Command states the producer writes: the file that writes command rows (it is
 * the one holding `updateCommand`) is the only writer of `qq_commands.state`, so
 * its `state: '<literal>'` strings are command states (the transport/connection
 * rows in `official.ts`, `runtime.ts` and `transport.ts` write different tables
 * and are excluded by that rule, not by a filename allowlist).
 *
 * The lifecycle module moved these literals out of `workflow.ts` into its three
 * vocabulary tables — the gate is unchanged in strength: every value the
 * producer can write is still re-derived here and compared with the taxonomy.
 */
function writtenCommandStates(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (state: string, file: string): void => {
    const files = found.get(state) ?? [];
    if (!files.includes(file)) files.push(file);
    found.set(state, files);
  };
  for (const source of qqSources()) {
    if (!source.text.includes('updateCommand')) continue;
    for (const match of source.text.matchAll(/state: '([a-z_]+)'/g)) add(match[1], source.name);
  }
  // The row is born `received` (INSERT default), so that value never appears as
  // a `state:` property.
  const insert = /INSERT INTO qq_commands[\s\S]{0,800}?ON CONFLICT/.exec(
    sourceNamed('command-lifecycle.ts').text,
  );
  assert.ok(insert, 'command-lifecycle.ts 里找不到 INSERT INTO qq_commands');
  const defaults = [...insert[0].matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
  assert.ok(defaults.includes('received'), 'INSERT 默认值应为 received');
  add('received', 'command-lifecycle.ts');
  return found;
}

/** `kind:` literals of the pending-question codec (both union members and writes). */
function writtenPendingKinds(): Set<string> {
  const kinds = new Set<string>();
  for (const line of sourceNamed('pending.ts').text.split('\n')) {
    if (!line.includes('kind:')) continue;
    for (const match of line.matchAll(/'([a-z_]+)'/g)) kinds.add(match[1]);
  }
  return kinds;
}

test('生产端写出的 qq command state 全部在 taxonomy 里', () => {
  const written = writtenCommandStates();
  const unknown = [...written.keys()].filter((state) => !isQqCommandState(state)).sort();
  assert.deepEqual(
    unknown,
    [],
    `services/qq/** 写出了 taxonomy 不知道的状态：${unknown.join(', ')}`,
  );
});

test('taxonomy 的写入值就是 grep 出来的写入值（不多不少）', () => {
  const written = writtenCommandStates();
  const legacy = new Set<string>(QQ_COMMAND_LEGACY_STATES);
  const declared = QQ_COMMAND_STATES.filter((state) => !legacy.has(state));
  assert.deepEqual([...declared].sort(), [...written.keys()].sort());
  // Every written value must also be a legal value of the list.
  for (const state of written.keys()) assert.ok(isQqCommandState(state), state);
});

test('旧值只读：只在生命周期 module 的读路径出现，没有写入点', () => {
  const written = writtenCommandStates();
  const lifecycle = sourceNamed('command-lifecycle.ts').text;
  for (const state of QQ_COMMAND_LEGACY_STATES) {
    assert.equal(written.has(state), false, `${state} 不应再有写入点`);
    assert.ok(
      lifecycle.includes(`'${state}'`),
      `${state} 仍被读，必须留在 command-lifecycle.ts 的读路径`,
    );
  }
});

test('pending_kind 字面量与 taxonomy 的 qq pending 词表一致', () => {
  const kinds = writtenPendingKinds();
  assert.deepEqual([...kinds].sort(), [...QQ_PENDING_KINDS].sort());
  const unknown = [...kinds].filter((kind) => !(QQ_PENDING_KINDS as readonly string[]).includes(kind));
  assert.deepEqual(unknown, [], `pending.ts 写出了未知 pending_kind：${unknown.join(', ')}`);
});

test('分组：in-progress / terminal 互补且覆盖全部值', () => {
  const inProgress = new Set<string>(QQ_COMMAND_IN_PROGRESS_STATES);
  const terminal = new Set<string>(QQ_COMMAND_TERMINAL_STATES);
  assert.equal(inProgress.size + terminal.size, QQ_COMMAND_STATES.length);
  for (const state of QQ_COMMAND_STATES) {
    assert.equal(inProgress.has(state), !terminal.has(state), `${state} 必须二选一`);
    assert.equal(
      isQqCommandInProgress(state),
      inProgress.has(state),
      `${state} in-progress 判定`,
    );
  }
  // A pending question is not terminal: the user still owes an answer.
  for (const state of ['awaiting_choice', 'awaiting_size_accept', 'awaiting_source_choice']) {
    assert.ok(inProgress.has(state), `${state} 仍在等用户回答`);
  }
});

test('分类：失败但用户看到正常回复的值单独成组', () => {
  const failure = new Set<string>(QQ_COMMAND_FAILURE_STATES);
  for (const state of failure) assert.ok(isQqCommandState(state), `${state} 不是合法状态`);
  for (const state of QQ_COMMAND_STATES) {
    assert.equal(isQqCommandFailure(state), failure.has(state), `${state} 失败分类`);
  }
  // The audit row must not read a failure as success just because a reply went out.
  for (const state of ['no_match', 'scan_failed', 'error', 'no_source', 'rate_limited']) {
    assert.ok(failure.has(state), `${state} 必须计入失败组`);
  }
  for (const state of ['done', 'chosen', 'received', 'processing']) {
    assert.equal(failure.has(state), false, `${state} 不是失败`);
  }
});

test('文案：每个值都有中文标签，未知值也有中文兜底（不显示裸 token）', () => {
  assert.deepEqual(Object.keys(QQ_COMMAND_STATE_META).sort(), [...QQ_COMMAND_STATES].sort());
  for (const state of QQ_COMMAND_STATES) {
    const meta = qqCommandStateMeta(state);
    assert.ok(meta.label.length > 0, `${state} 缺文案`);
    assert.notEqual(meta.label, state, `${state} 不能显示裸英文 token`);
    assert.ok(/[\u4e00-\u9fa5]/.test(meta.label), `${state} 必须有中文文案`);
  }
  assert.deepEqual(qqCommandStateMeta(null), { label: '未知', tone: 'gray' });
  assert.deepEqual(qqCommandStateMeta(''), { label: '未知', tone: 'gray' });

  // The eight ghost values the old web table invented must fall back, not render.
  for (const ghost of [
    'parsing',
    'matching',
    'binding',
    'queued',
    'running',
    'downloading',
    'completed',
    'failed',
    'ignored',
  ]) {
    const meta = qqCommandStateMeta(ghost);
    assert.equal(isQqCommandState(ghost), false, `${ghost} 后端从不写`);
    assert.equal(meta.label, '未识别状态', `${ghost} 必须走兜底文案`);
    assert.notEqual(meta.label, ghost);
  }
});

test('wire 收窄：未识别的历史 state 兜底为合法值，原始 token 留在 rawState', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);
    const stamp = nowIso();
    run(
      `INSERT INTO qq_groups (group_openid, title, allowed, default_source_id, first_seen_at, last_seen_at)
       VALUES ('legacy-group', '历史群', 1, NULL, ?, ?)`,
      stamp,
      stamp,
    );
    // A token no build writes any more (`parsing` was one of the eight ghost
    // values the old web table invented). The column is TEXT, so it can exist.
    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, reply_count, created_at, updated_at)
       VALUES ('official', 'legacy-group', 'legacy-msg-1', 'member-1', 'member', '旧指令', 'want',
               '{}', 'parsing', NULL, NULL, 0, ?, ?)`,
      stamp,
      stamp,
    );
    const row = get<{ id: number }>(
      "SELECT id FROM qq_commands WHERE message_id = 'legacy-msg-1'",
    );
    assert.ok(row, '插入的历史行必须存在');

    const response = await app.client.get('/api/qq/messages?limit=5');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as {
      commands: { state: string; rawState: string; messageId: string }[];
    };
    const command = body.commands.find((item) => item.messageId === 'legacy-msg-1');
    assert.ok(command, '历史行必须出现在列表里');
    // `state` is always a legal member of the vocabulary…
    assert.equal(isQqCommandState(command.state), true, 'state 必须是合法值');
    assert.equal(command.state, 'received', '未识别值兜底为 received');
    // …and the stored token is not lost, so the log can still say 未识别状态.
    assert.equal(command.rawState, 'parsing');
    assert.notEqual(command.rawState, command.state);
  } finally {
    await app.close();
  }
});

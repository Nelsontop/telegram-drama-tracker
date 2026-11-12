import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  attemptToDto,
  createTask,
  getTaskRow,
  startAttempt,
  taskToDto,
} from '../src/services/task-queue.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { createDrama, type DramaDTO } from '../src/services/catalog.ts';
import { computeCoverage, type CoverageDTO } from '../src/services/coverage.ts';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  appendQuestions,
  createJob,
  getJob,
  listEvents,
  listQuestions,
} from '../src/services/dev/jobs.ts';
import { getSettings } from '../src/services/settings.ts';
import {
  QQ_LLM_DEFAULT_BASE_URL,
  QQ_LLM_DEFAULT_MODEL,
  QQ_LLM_DEFAULT_TIMEOUT_MS,
} from '../../shared/defaults.ts';
import {
  WIRE_COVERAGE_KEYS,
  WIRE_DEV_JOB_EVENT_KEYS,
  WIRE_DEV_JOB_KEYS,
  WIRE_DEV_JOB_QUESTION_KEYS,
  WIRE_DRAMA_KEYS,
  WIRE_QQ_COMMAND_KEYS,
  WIRE_TASK_KEYS,
  WIRE_TASK_ATTEMPT_KEYS,
} from '../../shared/wire.ts';
import type {
  WireCoverage,
  WireDevJob,
  WireDevJobEvent,
  WireDevJobQuestion,
  WireDrama,
  WireQqCommand,
  WireTask,
  WireTaskAttempt,
} from '../../shared/wire.ts';
import type {
  CoverageDTO as WebCoverageDTO,
  DevJobDTO as WebDevJobDTO,
  DevJobEventDTO as WebDevJobEventDTO,
  DevJobQuestionDTO as WebDevJobQuestionDTO,
  DramaDTO as WebDramaDTO,
  QqCommandDTO as WebQqCommandDTO,
  TaskAttemptDTO as WebTaskAttemptDTO,
  TaskDTO as WebTaskDTO,
} from '../../web/src/types.ts';

/**
 * The task shape is declared once in `shared/wire.ts`; the server builders and
 * the web DTO both bind to it. This test pins the *runtime* JSON keys to the
 * frozen key lists and (via `tsc`) proves the two trees still agree.
 */

test('wire contract: task DTO keys match WIRE_TASK_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const created = createTask({
      idempotencyKey: 'wire-contract-task',
      kind: 'download',
      targetPath: 'media/wire/S01E01.mp4',
    });
    const row = getTaskRow(created.task.id);
    assert.ok(row, 'created task row must exist');

    const dto = taskToDto(row);
    assert.deepEqual(
      Object.keys(dto).sort(),
      [...WIRE_TASK_KEYS].sort(),
      'taskToDto keys drifted from the shared wire contract',
    );

    // Type-level: server builder output, the shared shape and the web DTO all
    // name the same fields (compiled by `tsc -p tsconfig.json --noEmit`).
    const serverSide: WireTask = dto;
    const webSide: WebTaskDTO = serverSide;
    const backToWire: WireTask = webSide;
    assert.equal(backToWire.id, dto.id);
  } finally {
    await app.close();
  }
});

test('wire contract: attempt DTO keys match WIRE_TASK_ATTEMPT_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const created = createTask({
      idempotencyKey: 'wire-contract-attempt-task',
      kind: 'download',
      targetPath: 'media/wire/S01E02.mp4',
    });
    const row = startAttempt(created.task.id, 1, 'media/wire/staging/payload.tmp');
    const dto = attemptToDto(row);

    assert.deepEqual(
      Object.keys(dto).sort(),
      [...WIRE_TASK_ATTEMPT_KEYS].sort(),
      'attemptToDto keys drifted from the shared wire contract',
    );

    const serverSide: WireTaskAttempt = dto;
    const webSide: WebTaskAttemptDTO = serverSide;
    const backToWire: WireTaskAttempt = webSide;
    assert.equal(backToWire.id, dto.id);
  } finally {
    await app.close();
  }
});

function createWireDrama(): DramaDTO {
  return createDrama({
    title: 'Wire Contract Drama',
    aliases: ['线格式'],
    year: 2026,
    totalEpisodes: 12,
    status: 'watching',
    posterUrl: null,
    notes: null,
  });
}

test('wire contract: drama DTO keys match WIRE_DRAMA_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const drama = createWireDrama();

    assert.deepEqual(
      Object.keys(drama).sort(),
      [...WIRE_DRAMA_KEYS].sort(),
      'toDramaDto keys drifted from the shared wire contract',
    );

    // Type-level: server builder output, shared shape and web DTO all name the
    // same fields (compiled by `tsc -p tsconfig.json --noEmit`).
    const serverSide: WireDrama = drama;
    const webSide: WebDramaDTO = serverSide;
    const backToWire: WireDrama = webSide;
    assert.equal(backToWire.id, drama.id);
    assert.equal(backToWire.aliases.length, 1);
  } finally {
    await app.close();
  }
});

test('wire contract: coverage payload keys match WIRE_COVERAGE_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const drama = createWireDrama();
    const coverage = computeCoverage({ dramaId: drama.id, totalEpisodes: 12, startEpisode: 1 });

    assert.deepEqual(
      Object.keys(coverage).sort(),
      [...WIRE_COVERAGE_KEYS].sort(),
      'computeCoverage keys drifted from the shared wire contract',
    );

    // Web re-uses every key; the three episode lists additionally keep the
    // legacy `number | ref` tolerance, so the reverse assignment pins the
    // remaining fields.
    const serverSide: WireCoverage = coverage;
    const webSide: WebCoverageDTO = serverSide;
    const backToWire: Omit<WireCoverage, 'missing' | 'downloadableMissing' | 'upcoming'> = webSide;
    assert.equal(backToWire.total, coverage.total);
    assert.equal(backToWire.mode, coverage.mode);
  } finally {
    await app.close();
  }
});

test('wire contract: dev job DTO keys match WIRE_DEV_JOB_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const created = createJob({
      groupOpenId: 'wire-group',
      requesterOpenid: 'wire-owner',
      requesterRole: 'owner',
      sourceMessageId: `wire-dev-${Math.random().toString(36).slice(2)}`,
      title: '线格式开发任务',
      requestText: '验证开发任务 DTO',
      brief: {
        goal: '目标',
        current: '现状',
        expected: '期望行为',
        acceptance: '验收标准',
        outOfScope: '范围外',
        risk: '低',
      },
      status: 'queued',
    });
    const job = getJob(created.job.id);
    assert.ok(job, 'created dev job must be readable');

    assert.deepEqual(
      Object.keys(job).sort(),
      [...WIRE_DEV_JOB_KEYS].sort(),
      'dev/jobs.ts mapRow keys drifted from the shared wire contract',
    );

    // Type-level: `mapRow` names `DevJob`, which is the shared wire shape, and
    // the web DTO re-uses it.
    const serverSide: WireDevJob = job;
    const webSide: WebDevJobDTO = serverSide;
    const backToWire: WireDevJob = webSide;
    assert.equal(backToWire.id, job.id);
    assert.equal(backToWire.status, 'queued');

    appendQuestions(job.id, ['先确认目标？']);
    const question = listQuestions(job.id)[0];
    assert.ok(question, 'appended question must be readable');
    assert.deepEqual(
      Object.keys(question).sort(),
      [...WIRE_DEV_JOB_QUESTION_KEYS].sort(),
      'dev job question keys drifted from the shared wire contract',
    );
    const questionWire: WireDevJobQuestion = question;
    const questionWeb: WebDevJobQuestionDTO = questionWire;
    assert.equal(questionWeb.question, question.question);

    const event = listEvents(job.id)[0];
    assert.ok(event, 'createJob must record a created event');
    assert.deepEqual(
      Object.keys(event).sort(),
      [...WIRE_DEV_JOB_EVENT_KEYS].sort(),
      'dev job event keys drifted from the shared wire contract',
    );
    const eventWire: WireDevJobEvent = event;
    const eventWeb: WebDevJobEventDTO = eventWire;
    assert.equal(eventWeb.jobId, job.id);
  } finally {
    await app.close();
  }
});

test('wire contract: QQ command DTO keys match WIRE_QQ_COMMAND_KEYS', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const login = await app.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const stamp = nowIso();
    run(
      `INSERT INTO qq_groups (group_openid, title, allowed, default_source_id, first_seen_at, last_seen_at)
       VALUES ('wire-group', '线格式群', 1, NULL, ?, ?)`,
      stamp,
      stamp,
    );
    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, reply_count, created_at, updated_at)
       VALUES ('official', 'wire-group', 'wire-msg-1', 'member-1', 'member', '想看 线格式', 'want',
               ?, 'received', NULL, NULL, 1, ?, ?)`,
      JSON.stringify({ title: '线格式' }),
      stamp,
      stamp,
    );
    const commandRow = get<{ id: number }>(
      "SELECT id FROM qq_commands WHERE message_id = 'wire-msg-1'",
    );
    assert.ok(commandRow, 'inserted command must exist');
    run(
      `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
       VALUES (?, 1, 'passive', '已收到', 1, NULL, ?)`,
      commandRow.id,
      stamp,
    );

    const response = await app.client.get('/api/qq/messages?limit=5');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { commands: Record<string, unknown>[] };
    const command = body.commands.find((item) => item.messageId === 'wire-msg-1');
    assert.ok(command, 'inserted command must be listed');

    assert.deepEqual(
      Object.keys(command).sort(),
      [...WIRE_QQ_COMMAND_KEYS].sort(),
      'routes/qq.ts commandDto keys drifted from the shared wire contract',
    );

    // `commandDto` is typed as `WireQqCommand` at the producer (tsc); this
    // assignment pins the web DTO to the same declaration.
    const wireCommand = command as unknown as WireQqCommand;
    const webSide: WebQqCommandDTO = wireCommand;
    assert.equal(webSide.messageId, 'wire-msg-1');
    assert.deepEqual(webSide.args, { title: '线格式' });
    assert.equal(webSide.replies.length, 1);
    assert.equal(webSide.finalReply.sent, false);
  } finally {
    await app.close();
  }
});

const REPO_ROOT = new URL('../../', import.meta.url);

/** Every module that used to restate the QQ LLM defaults. */
const DEFAULTS_CONSUMERS: ReadonlyArray<{ file: string; specifier: string }> = [
  { file: 'server/src/services/settings.ts', specifier: '../../../shared/defaults.ts' },
  { file: 'server/src/services/qq/llm.ts', specifier: '../../../../shared/defaults.ts' },
  {
    file: 'web/src/pages/settings/SettingsForm.tsx',
    specifier: '../../../../shared/defaults.ts',
  },
  { file: 'web/src/api.ts', specifier: '../../shared/defaults.ts' },
];

test('wire contract: QQ LLM defaults are one shared binding', async () => {
  assert.equal(QQ_LLM_DEFAULT_BASE_URL, 'https://api.deepseek.com/v1');
  assert.equal(QQ_LLM_DEFAULT_MODEL, 'deepseek-chat');
  assert.equal(QQ_LLM_DEFAULT_TIMEOUT_MS, 6000);

  // The server's effective defaults must be the shared values (env overrides
  // are the only legal way to differ).
  const app = await createTestApp({ initialized: true });
  try {
    const settings = getSettings();
    if (!process.env.QQ_LLM_BASE_URL) {
      assert.equal(settings.qqLlmBaseUrl, QQ_LLM_DEFAULT_BASE_URL);
    }
    if (!process.env.QQ_LLM_MODEL) {
      assert.equal(settings.qqLlmModel, QQ_LLM_DEFAULT_MODEL);
    }
    if (!process.env.QQ_LLM_TIMEOUT_MS) {
      assert.equal(settings.qqLlmTimeoutMs, QQ_LLM_DEFAULT_TIMEOUT_MS);
    }
  } finally {
    await app.close();
  }

  // The web placeholder path and both server modules must import that single
  // binding; a re-declared local copy fails here.
  for (const { file, specifier } of DEFAULTS_CONSUMERS) {
    const source = readFileSync(new URL(file, REPO_ROOT), 'utf8');
    assert.ok(
      source.includes(`from '${specifier}'`),
      `${file} must import the shared QQ LLM defaults from ${specifier}`,
    );
    assert.doesNotMatch(
      source,
      /\bconst\s+(QQ_LLM_DEFAULT_\w+|DEFAULT_QQ_LLM_\w+)\s*=/,
      `${file} must not re-declare the shared QQ LLM defaults`,
    );
    assert.doesNotMatch(
      source,
      /\bconst\s+DEFAULT_(BASE_URL|MODEL|TIMEOUT_MS)\s*=/,
      `${file} must not re-declare an unnamed local copy of the QQ LLM defaults`,
    );
  }
});

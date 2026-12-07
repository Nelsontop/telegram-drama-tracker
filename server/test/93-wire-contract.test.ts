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
import { createDrama, saveSubscription, type DramaDTO } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { listSizeBlockedResources, type SizeBlockedResource } from '../src/services/size-blocked.ts';
import { updateSettings } from '../src/services/settings.ts';
import { computeCoverage } from '../src/services/coverage.ts';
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
  WIRE_CANDIDATE_KEYS,
  WIRE_COVERAGE_KEYS,
  WIRE_DEV_JOB_EVENT_KEYS,
  WIRE_DEV_JOB_KEYS,
  WIRE_DEV_JOB_QUESTION_KEYS,
  WIRE_DRAMA_KEYS,
  WIRE_HOME_SUMMARY_KEYS,
  WIRE_LIBRARY_EPISODE_KEYS,
  WIRE_LIBRARY_GROUP_KEYS,
  WIRE_MEDIA_FILE_KEYS,
  WIRE_QQ_COMMAND_KEYS,
  WIRE_QQ_CONFIG_KEYS,
  WIRE_QQ_GROUP_KEYS,
  WIRE_QQ_STATUS_KEYS,
  WIRE_QQ_STATUS_PAYLOAD_KEYS,
  WIRE_SIZE_BLOCKED_KEYS,
  WIRE_SOURCE_KEYS,
  WIRE_SUBSCRIPTION_KEYS,
  WIRE_TASK_ATTEMPT_KEYS,
  WIRE_TASK_DETAIL_EPISODE_KEYS,
  WIRE_TASK_DETAIL_KEYS,
  WIRE_TASK_ITEM_KEYS,
  WIRE_TASK_KEYS,
  WIRE_TASK_PAGE_KEYS,
} from '../../shared/wire.ts';
import type {
  WireCandidate,
  WireCoverage,
  WireDevJob,
  WireDevJobEvent,
  WireDevJobQuestion,
  WireDrama,
  WireHomeSummary,
  WireLibraryEpisode,
  WireLibraryGroup,
  WireMediaFile,
  WireQqCommand,
  WireQqConfig,
  WireQqDelivery,
  WireQqModules,
  WireQqStatus,
  WireQqStatusPayload,
  WireSizeBlockedResource,
  WireSource,
  WireSubscription,
  WireTask,
  WireTaskAttempt,
  WireEpisode,
  WireTaskDetail,
  WireTaskDetailEpisode,
  WireTaskListItem,
  WireTaskPage,
} from '../../shared/wire.ts';
import type {
  CandidateDTO as WebCandidateDTO,
  CoverageDTO as WebCoverageDTO,
  DevJobDTO as WebDevJobDTO,
  DevJobEventDTO as WebDevJobEventDTO,
  DevJobQuestionDTO as WebDevJobQuestionDTO,
  DramaDTO as WebDramaDTO,
  HomeSummary as WebHomeSummary,
  LibraryEpisodeDTO as WebLibraryEpisodeDTO,
  LibraryGroupDTO as WebLibraryGroupDTO,
  MediaFileDTO as WebMediaFileDTO,
  QqCommandDTO as WebQqCommandDTO,
  QqConfigDTO as WebQqConfigDTO,
  QqDeliveryDTO as WebQqDeliveryDTO,
  QqGroupDTO as WebQqGroupDTO,
  QqModulesDTO as WebQqModulesDTO,
  QqStatusDTO as WebQqStatusDTO,
  QqStatusResponse as WebQqStatusResponse,
  SizeBlockedResource as WebSizeBlockedResource,
  SourceDTO as WebSourceDTO,
  SubscriptionDTO as WebSubscriptionDTO,
  TaskAttemptDTO as WebTaskAttemptDTO,
  TaskDTO as WebTaskDTO,
  TaskDetailDTO as WebTaskDetailDTO,
  TaskPageDTO as WebTaskPageDTO,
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

/**
 * Every module that needs the shared QQ LLM defaults — the modules that used to
 * restate them.
 *
 * The web half moved with the code (c5): the defaults fill fields an *absent*
 * wire field left empty, so the payload decoder is their real consumer.
 * `web/src/api.ts` keeps only transport and the endpoint table, so listing it
 * here would assert an import it must not need.
 */
const DEFAULTS_CONSUMERS: ReadonlyArray<{ file: string; specifier: string }> = [
  { file: 'server/src/services/settings.ts', specifier: '../../../shared/defaults.ts' },
  { file: 'server/src/services/qq/llm.ts', specifier: '../../../../shared/defaults.ts' },
  {
    file: 'web/src/pages/settings/SettingsForm.tsx',
    specifier: '../../../../shared/defaults.ts',
  },
  { file: 'web/src/decode.ts', specifier: '../../shared/defaults.ts' },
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

/* ------------------------------------------------------------------ */
/* §4–§5 shapes: the same declaration on both sides                    */
/* ------------------------------------------------------------------ */

/**
 * Type-level equality: a field added/renamed on one side (or a key the other
 * side does not declare) fails `tsc`, not just the runtime assertion below.
 *
 * The assertions are `void (0 as unknown as Assert<…>)` statements, not
 * `type _x = Assert<…>` aliases: aliases become unused locals under
 * `noUnusedLocals` (TS6196), statements keep the check and emit a no-op.
 */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;

void (0 as unknown as Assert<Equal<keyof WebCandidateDTO, keyof WireCandidate>>);
void (0 as unknown as Assert<Extends<WireCandidate, WebCandidateDTO>>);
void (0 as unknown as Assert<Equal<keyof WebSubscriptionDTO, keyof WireSubscription>>);
void (0 as unknown as Assert<Extends<WireSubscription, WebSubscriptionDTO>>);
void (0 as unknown as Assert<Equal<keyof WebMediaFileDTO, keyof WireMediaFile>>);
void (0 as unknown as Assert<Extends<WireMediaFile, WebMediaFileDTO>>);
void (0 as unknown as Assert<Equal<keyof WebLibraryEpisodeDTO, keyof WireLibraryEpisode>>);
void (0 as unknown as Assert<Extends<WireLibraryEpisode, WebLibraryEpisodeDTO>>);
void (0 as unknown as Assert<Equal<keyof WebLibraryGroupDTO, keyof WireLibraryGroup>>);
void (0 as unknown as Assert<Extends<WireLibraryGroup, WebLibraryGroupDTO>>);
void (0 as unknown as Assert<Equal<keyof WebTaskPageDTO, keyof WireTaskPage>>);
void (0 as unknown as Assert<Equal<keyof WebSourceDTO, keyof WireSource>>);
void (0 as unknown as Assert<Extends<WireSource, WebSourceDTO>>);
void (0 as unknown as Assert<Equal<keyof WebHomeSummary, keyof WireHomeSummary>>);
void (0 as unknown as Assert<Extends<WireHomeSummary, WebHomeSummary>>);
void (0 as unknown as Assert<Equal<keyof WebSizeBlockedResource, keyof WireSizeBlockedResource>>);
void (0 as unknown as Assert<Equal<keyof WebTaskDetailDTO, keyof WireTaskDetail>>);
void (0 as unknown as Assert<
  Equal<keyof WireTaskDetailEpisode, (typeof WIRE_TASK_DETAIL_EPISODE_KEYS)[number]>
>);
/** The task-detail episode is the shared episode identity plus its drama. */
void (0 as unknown as Assert<Extends<WireTaskDetailEpisode, WireEpisode>>);
/** The size-blocked producer and the wire declaration are the same shape. */
void (0 as unknown as Assert<Extends<SizeBlockedResource, WireSizeBlockedResource>>);
void (0 as unknown as Assert<Extends<WireSizeBlockedResource, SizeBlockedResource>>);

/* QQ status payloads: the web types are aliases of the wire declarations, and
 * `web/src/api.ts`' `normaliseQq*` produce exactly these key sets. */
void (0 as unknown as Assert<
  Equal<keyof WebQqStatusDTO, (typeof WIRE_QQ_STATUS_KEYS)[number]>
>);
void (0 as unknown as Assert<
  Equal<keyof WebQqConfigDTO, (typeof WIRE_QQ_CONFIG_KEYS)[number]>
>);
void (0 as unknown as Assert<Equal<keyof WebQqGroupDTO, (typeof WIRE_QQ_GROUP_KEYS)[number]>>);
void (0 as unknown as Assert<
  Equal<keyof WebQqStatusResponse, (typeof WIRE_QQ_STATUS_PAYLOAD_KEYS)[number]>
>);
void (0 as unknown as Assert<Equal<keyof WebQqModulesDTO, keyof WireQqModules>>);
void (0 as unknown as Assert<Equal<keyof WebQqDeliveryDTO, keyof WireQqDelivery>>);
void (0 as unknown as Assert<Extends<WireQqStatus, WebQqStatusDTO>>);
void (0 as unknown as Assert<Extends<WireQqConfig, WebQqConfigDTO>>);
void (0 as unknown as Assert<Extends<WireQqStatusPayload, WebQqStatusResponse>>);

interface WireFixture {
  dramaId: number;
  sourceId: number;
  subscriptionId: number;
  episodeId: number;
  candidateId: number;
  taskId: number;
  mediaFileId: number;
}

/**
 * One drama with everything the §4–§5 payloads need: a channel source, a
 * subscription, one matched-but-below-floor candidate, an episode, a task and
 * one archived media file. The size floor is set so the candidate also shows up
 * as a `sizeBlocked` resource.
 */
function seedWireFixture(): WireFixture {
  const stamp = nowIso();
  const sourceId = run(
    `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
     VALUES ('wire-contract-src', '线格式频道', NULL, 'healthy', NULL, ?, ?)`,
    stamp,
    stamp,
  ).lastInsertRowid;
  const dramaId = createDrama({
    title: 'Wire Shapes Drama',
    aliases: ['线格式剧'],
    year: 2026,
    totalEpisodes: 12,
    status: 'watching',
    posterUrl: null,
    notes: null,
  }).id;
  const subscription = saveSubscription(dramaId, {
    sourceId,
    include: ['线格式剧'],
    exclude: [],
    qualityPref: '1080p',
    startEpisode: null,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
  });
  const episodeId = ensureEpisode(dramaId, 1, 1, null).id;
  const candidateId = run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        parsed_season, parsed_episode, parsed_range_from, parsed_range_to, parsed_quality,
        parsed_collection, quality, size_bytes, attachment_key, attachment_name, verdict,
        reason, review_state, season_number, episode_number, air_date, part, segment_index,
        first_seen_at, updated_at)
     VALUES (?, ?, ?, 'wire-candidate-1', NULL, '线格式剧 第1集', 1, 1, NULL, NULL, '1080p', 0,
             '1080p', 1024, 'wire-att-1', 'wire.mp4', 'matched', '测试候选', 'auto',
             1, 1, NULL, NULL, NULL, ?, ?)`,
    subscription.id,
    sourceId,
    dramaId,
    stamp,
    stamp,
  ).lastInsertRowid;
  const taskId = createTask({
    idempotencyKey: 'wire-contract-shapes-task',
    kind: 'download',
    candidateId,
    episodeId,
    dramaId,
    targetPath: `wire-shapes/S01E01.mp4`,
    targetQuality: '1080p',
  }).task.id;
  const mediaFileId = run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
        segment_index, merged_at, merged_segment_count, archived_at, created_at)
     VALUES (?, ?, ?, '1080p', 'wire-shapes/S01E01.mp4', 1024, 'wire-sha', 'verified',
             NULL, NULL, NULL, ?, ?)`,
    dramaId,
    episodeId,
    taskId,
    stamp,
    stamp,
  ).lastInsertRowid;
  return { dramaId, sourceId, subscriptionId: subscription.id, episodeId, candidateId, taskId, mediaFileId };
}

function sortedKeys(value: unknown): string[] {
  return Object.keys(value as Record<string, unknown>).sort();
}

test('wire contract: drama detail is one copy, candidate/subscription use the wire shapes', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const fix = seedWireFixture();
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    // `?include=candidates`: the list is opt-in since the detail stopped embedding
    // the whole subscription history; this case pins the candidate wire shape.
    const detail = await app.client.get(`/api/dramas/${fix.dramaId}?include=candidates`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const body = detail.body as Record<string, unknown> & {
      candidates: WireCandidate[];
      subscription: WireSubscription;
    };
    // The detail used to repeat the whole drama under a nested `drama` key.
    assert.equal('drama' in body, false, 'GET /api/dramas/:id must send one copy');
    for (const key of WIRE_DRAMA_KEYS) {
      assert.ok(key in body, `detail must keep the drama key ${key}`);
    }
    assert.deepEqual(sortedKeys(body.candidates[0]), [...WIRE_CANDIDATE_KEYS].sort());
    assert.deepEqual(sortedKeys(body.subscription), [...WIRE_SUBSCRIPTION_KEYS].sort());

    const wireCandidate: WireCandidate = body.candidates[0] as WireCandidate;
    const webCandidate: WebCandidateDTO = wireCandidate;
    assert.equal(webCandidate.seasonNumber, 1);
    assert.equal(webCandidate.episodeNumber, 1);
    const wireSubscription: WireSubscription = body.subscription;
    const webSubscription: WebSubscriptionDTO = wireSubscription;
    assert.equal(webSubscription.sourceId, fix.sourceId);
    assert.equal(webSubscription.allowSmallFiles, false);
  } finally {
    await app.close();
  }
});

test('wire contract: the candidate has one shape on every endpoint', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const fix = seedWireFixture();
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    // `?include=candidates`: the detail endpoint no longer embeds the full list by
    // default, and this case compares the candidate *shape* it renders.
    const detail = await app.client.get(`/api/dramas/${fix.dramaId}?include=candidates`);
    const detailBody = detail.body as { candidates: Record<string, unknown>[] };
    const listed = await app.client.get(`/api/dramas/${fix.dramaId}/candidates`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const listBody = listed.body as { candidates: Record<string, unknown>[] };
    const taskDetail = await app.client.get(`/api/tasks/${fix.taskId}`);
    assert.equal(taskDetail.status, 200, JSON.stringify(taskDetail.body));
    const taskBody = taskDetail.body as { candidate: Record<string, unknown> | null };
    assert.ok(taskBody.candidate, 'task detail must carry its candidate');

    const shapes = {
      'GET /api/dramas/:id': sortedKeys(detailBody.candidates[0]),
      'GET /api/dramas/:id/candidates': sortedKeys(listBody.candidates[0]),
      'GET /api/tasks/:id': sortedKeys(taskBody.candidate),
    };
    for (const [endpoint, keys] of Object.entries(shapes)) {
      assert.deepEqual(
        keys,
        [...WIRE_CANDIDATE_KEYS].sort(),
        `${endpoint} serialises a different candidate shape`,
      );
    }
    // The task routes used to send a 19-field row without season/episode/airDate/part.
    for (const key of ['season', 'episode', 'seasonNumber', 'episodeNumber', 'airDate', 'part']) {
      assert.ok(key in (taskBody.candidate as Record<string, unknown>), `task candidate must keep ${key}`);
    }
  } finally {
    await app.close();
  }
});

test('wire contract: task page / task detail / library / home / source keys', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const fix = seedWireFixture();
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    const page = await app.client.get('/api/tasks?limit=10');
    assert.equal(page.status, 200, JSON.stringify(page.body));
    const pageBody = page.body as Record<string, unknown> & { tasks: Record<string, unknown>[] };
    assert.deepEqual(sortedKeys(pageBody), [...WIRE_TASK_PAGE_KEYS].sort());
    const item = pageBody.tasks.find((task) => task.id === fix.taskId);
    assert.ok(item, 'seeded task must be listed');
    assert.deepEqual(sortedKeys(item), [...WIRE_TASK_ITEM_KEYS].sort());
    const wirePage: WireTaskPage = { tasks: [item as unknown as WireTaskListItem], total: 1, counts: {} };
    const webPage: WebTaskPageDTO = wirePage;
    assert.equal(webPage.tasks[0]?.id, fix.taskId);

    const detail = await app.client.get(`/api/tasks/${fix.taskId}`);
    const detailBody = detail.body as Record<string, unknown> & {
      attempts: Record<string, unknown>[];
      mediaFile: Record<string, unknown> | null;
    };
    assert.deepEqual(sortedKeys(detailBody), [...WIRE_TASK_DETAIL_KEYS].sort());
    assert.ok(detailBody.mediaFile, 'task detail must carry the archived file');
    assert.deepEqual(sortedKeys(detailBody.mediaFile), [...WIRE_MEDIA_FILE_KEYS].sort());
    const wireDetail: WireTaskDetail = detail.body as unknown as WireTaskDetail;
    const webDetail: WebTaskDetailDTO = wireDetail;
    assert.equal(webDetail.task.id, fix.taskId);

    const library = await app.client.get('/api/library');
    assert.equal(library.status, 200, JSON.stringify(library.body));
    const groups = (library.body as { groups: Record<string, unknown>[] }).groups;
    const group = groups.find((item) => item.dramaId === fix.dramaId);
    assert.ok(group, 'library must list the seeded drama');
    assert.deepEqual(sortedKeys(group), [...WIRE_LIBRARY_GROUP_KEYS].sort());
    const season = (group.seasons as Record<string, unknown>[])[0];
    const episode = (season?.episodes as Record<string, unknown>[])[0];
    assert.ok(episode, 'library must list the archived episode');
    assert.deepEqual(sortedKeys(episode), [...WIRE_LIBRARY_EPISODE_KEYS].sort());
    // `title` is a wire key the web never declared (it showed the drama title only).
    assert.ok('title' in episode, 'library episodes keep the episode title');
    assert.deepEqual(sortedKeys((episode.mediaFiles as unknown[])[0]), [...WIRE_MEDIA_FILE_KEYS].sort());
    const wireGroup: WireLibraryGroup = group as unknown as WireLibraryGroup;
    const webGroup: WebLibraryGroupDTO = wireGroup;
    assert.equal(webGroup.seasons[0]?.episodes[0]?.episodeNumber, 1);

    const libraryDrama = await app.client.get(`/api/library/dramas/${fix.dramaId}`);
    assert.deepEqual(sortedKeys(libraryDrama.body), [...WIRE_LIBRARY_GROUP_KEYS].sort());

    const home = await app.client.get('/api/home/summary');
    assert.equal(home.status, 200, JSON.stringify(home.body));
    assert.deepEqual(sortedKeys(home.body), [...WIRE_HOME_SUMMARY_KEYS].sort());
    const wireHome: WireHomeSummary = home.body as WireHomeSummary;
    const webHome: WebHomeSummary = wireHome;
    assert.equal(webHome.tracking, 1);

    const sources = await app.client.get('/api/sources');
    assert.equal(sources.status, 200, JSON.stringify(sources.body));
    const source = (sources.body as { sources: Record<string, unknown>[] }).sources[0];
    assert.ok(source, 'seeded source must be listed');
    assert.deepEqual(sortedKeys(source), [...WIRE_SOURCE_KEYS].sort());
    const wireSource: WireSource = source as unknown as WireSource;
    const webSource: WebSourceDTO = wireSource;
    assert.equal(webSource.channelKey, 'wire-contract-src');
  } finally {
    await app.close();
  }
});

/** A matched candidate that only the size floor holds back (no media, no task). */
function seedBelowFloorCandidate(fix: WireFixture, episode: number): number {
  const stamp = nowIso();
  return run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        parsed_season, parsed_episode, parsed_range_from, parsed_range_to, parsed_quality,
        parsed_collection, quality, size_bytes, attachment_key, attachment_name, verdict,
        reason, review_state, season_number, episode_number, air_date, part, segment_index,
        first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 1, ?, NULL, NULL, '1080p', 0, '1080p', 1024, ?, ?,
             'matched', '低于最小体积', 'auto', 1, ?, NULL, NULL, NULL, ?, ?)`,
    fix.subscriptionId,
    fix.sourceId,
    fix.dramaId,
    `wire-candidate-${episode}`,
    `线格式剧 第${episode}集`,
    episode,
    `wire-att-${episode}`,
    `wire-${episode}.mp4`,
    episode,
    stamp,
    stamp,
  ).lastInsertRowid;
}

test('wire contract: size-blocked resource uses the wire shape', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const fix = seedWireFixture();
    // Episode 1 already has media and a live task, so only episode 2 (below the
    // floor, nothing archived) may surface as a rescue resource.
    const blockedCandidateId = seedBelowFloorCandidate(fix, 2);
    updateSettings({ minDownloadSizeMb: 1 });
    const blocked = listSizeBlockedResources({
      dramaId: fix.dramaId,
      subscriptionId: fix.subscriptionId,
      airedBoundary: 2,
      boundarySource: 'manual',
    });
    assert.equal(blocked.length, 1, JSON.stringify(blocked));
    assert.deepEqual(sortedKeys(blocked[0]), [...WIRE_SIZE_BLOCKED_KEYS].sort());
    const wireResource: WireSizeBlockedResource = blocked[0] as WireSizeBlockedResource;
    const webResource: WebSizeBlockedResource = wireResource;
    assert.equal(webResource.candidateId, blockedCandidateId);
    assert.equal(webResource.episode, 2);
  } finally {
    await app.close();
  }
});

test('wire contract: QQ status payload keys match the wire declarations', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);
    const status = await app.client.get('/api/qq/status');
    assert.equal(status.status, 200, JSON.stringify(status.body));
    const body = status.body as {
      status: Record<string, unknown>;
      config: Record<string, unknown>;
      groups: Record<string, unknown>[];
    };
    assert.deepEqual(sortedKeys(body), [...WIRE_QQ_STATUS_PAYLOAD_KEYS].sort());
    assert.deepEqual(sortedKeys(body.status), [...WIRE_QQ_STATUS_KEYS].sort());
    assert.deepEqual(sortedKeys(body.config), [...WIRE_QQ_CONFIG_KEYS].sort());
    for (const group of body.groups) {
      assert.deepEqual(sortedKeys(group), [...WIRE_QQ_GROUP_KEYS].sort());
    }
  } finally {
    await app.close();
  }
});

/**
 * The QQ web types are aliases of the wire declarations, and `web/src/api.ts`'
 * `normaliseQq*` must produce the full shape — a partial normaliser would leave
 * the UI reading `undefined` (that is exactly how the second, looser web
 * declaration survived). The literals below are typed by the *web* aliases, so
 * `tsc` fails if a key is missing or extra, and the runtime comparison pins the
 * same fact against the frozen key lists.
 */
test('wire contract: QQ status/config/group/payload web types keep the wire key sets', async () => {
  const status: WebQqStatusDTO = {
    enabled: false,
    provider: 'official',
    state: 'disabled',
    running: false,
    startedAt: null,
    connectedAt: null,
    lastEventAt: null,
    lastError: null,
    appIdMasked: null,
    realNetworkVerified: false,
    note: '',
  };
  const config: WebQqConfigDTO = {
    appIdMasked: null,
    appSecretMasked: null,
    appSecretConfigured: false,
    allowlist: [],
    defaultSourceId: null,
    defaultQuality: '2160p',
    notifyEnabled: false,
    rateLimitPerUserPerMinute: 5,
    rateLimitPerGroupPerMinute: 20,
    provider: 'official',
    credentialsUpdatedAt: null,
    llmEnabled: false,
    llmBaseUrl: QQ_LLM_DEFAULT_BASE_URL,
    llmModel: QQ_LLM_DEFAULT_MODEL,
    llmTimeoutMs: QQ_LLM_DEFAULT_TIMEOUT_MS,
    llmApiKeyConfigured: false,
    llmApiKeyMasked: null,
  };
  const group: WebQqGroupDTO = {
    groupOpenId: 'wire-group-openid',
    title: null,
    allowed: false,
    defaultSourceId: null,
    firstSeenAt: '',
    lastSeenAt: '',
  };
  const modules: WebQqModulesDTO = { workflow: false, progress: false };
  const delivery: WebQqDeliveryDTO = {
    pending: 0,
    sending: 0,
    failed: 0,
    sent: 0,
    skipped: 0,
    oldestPendingAt: null,
  };
  const payload: WebQqStatusResponse = {
    status,
    config,
    groups: [group],
    modules,
    groupCount: 1,
    delivery,
    checkedAt: '',
  };

  assert.deepEqual(sortedKeys(status), [...WIRE_QQ_STATUS_KEYS].sort());
  assert.deepEqual(sortedKeys(config), [...WIRE_QQ_CONFIG_KEYS].sort());
  assert.deepEqual(sortedKeys(group), [...WIRE_QQ_GROUP_KEYS].sort());
  assert.deepEqual(sortedKeys(payload), [...WIRE_QQ_STATUS_PAYLOAD_KEYS].sort());

  // The same four key sets as they come off the real endpoint (server side), so
  // a field added on one side without the other fails in both directions.
  const app = await createTestApp({ initialized: true });
  try {
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);
    const response = await app.client.get('/api/qq/status');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as Record<string, unknown> & {
      status: Record<string, unknown>;
      config: Record<string, unknown>;
      groups: Record<string, unknown>[];
    };
    assert.deepEqual(sortedKeys(body), sortedKeys(payload));
    assert.deepEqual(sortedKeys(body.status), sortedKeys(status));
    assert.deepEqual(sortedKeys(body.config), sortedKeys(config));
    for (const item of body.groups) {
      assert.deepEqual(sortedKeys(item), sortedKeys(group));
    }
  } finally {
    await app.close();
  }
});

/**
 * S6.5: one spelling for an episode's identity. `GET /api/tasks/:id` used to
 * send `seasonNumber`/`episodeNumber` while `GET /api/dramas/:id/episodes` and
 * the download bodies send `season`/`episode`; the detail now speaks the same
 * language as everything else.
 */
test('wire contract: task detail episode is the shared season/episode shape', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    const fix = seedWireFixture();
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    const detail = await app.client.get(`/api/tasks/${fix.taskId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    const body = detail.body as { episode: Record<string, unknown> | null };
    assert.ok(body.episode, 'the seeded task must carry its episode');

    assert.deepEqual(
      sortedKeys(body.episode),
      [...WIRE_TASK_DETAIL_EPISODE_KEYS].sort(),
      'task detail episode keys drifted from WIRE_TASK_DETAIL_EPISODE_KEYS',
    );
    // The renamed keys are gone, the new ones carry the numbers.
    assert.equal('seasonNumber' in body.episode, false, 'seasonNumber is not part of the wire');
    assert.equal('episodeNumber' in body.episode, false, 'episodeNumber is not part of the wire');
    assert.equal(body.episode.season, 1);
    assert.equal(body.episode.episode, 1);
    assert.equal(typeof body.episode.season, 'number');
    assert.equal(typeof body.episode.episode, 'number');
    assert.equal(body.episode.dramaId, fix.dramaId);

    // Same identity spelling as the drama detail's `episodes[]`.
    const dramaDetail = await app.client.get(`/api/dramas/${fix.dramaId}`);
    assert.equal(dramaDetail.status, 200, JSON.stringify(dramaDetail.body));
    const episodes = (dramaDetail.body as { episodes: Record<string, unknown>[] }).episodes;
    const dramaEpisode = episodes.find((item) => item.id === body.episode?.id);
    assert.ok(dramaEpisode, 'the same episode must be listed on the drama detail');
    for (const key of ['id', 'season', 'episode', 'title']) {
      assert.ok(key in dramaEpisode, `drama episode must keep ${key}`);
      assert.ok(key in (body.episode as Record<string, unknown>), `task episode must keep ${key}`);
    }
    assert.equal(dramaEpisode.season, body.episode.season);
    assert.equal(dramaEpisode.episode, body.episode.episode);
    assert.equal('seasonNumber' in dramaEpisode, false);
    assert.equal('episodeNumber' in dramaEpisode, false);

    // Type-level: the detail's episode is the shared identity (+ dramaId), and
    // the web alias names the same keys.
    const wireEpisode: WireTaskDetailEpisode = body.episode as unknown as WireTaskDetailEpisode;
    const shared: WireEpisode = wireEpisode;
    assert.equal(shared.season, 1);
    assert.equal(shared.episode, 1);
  } finally {
    await app.close();
  }
});

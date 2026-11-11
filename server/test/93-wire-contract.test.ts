import assert from 'node:assert/strict';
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
import {
  WIRE_COVERAGE_KEYS,
  WIRE_DRAMA_KEYS,
  WIRE_TASK_KEYS,
  WIRE_TASK_ATTEMPT_KEYS,
} from '../../shared/wire.ts';
import type {
  WireCoverage,
  WireDrama,
  WireTask,
  WireTaskAttempt,
} from '../../shared/wire.ts';
import type {
  CoverageDTO as WebCoverageDTO,
  DramaDTO as WebDramaDTO,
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

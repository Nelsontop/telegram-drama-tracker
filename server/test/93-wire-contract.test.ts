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
import { WIRE_TASK_KEYS, WIRE_TASK_ATTEMPT_KEYS } from '../../shared/wire.ts';
import type { WireTask, WireTaskAttempt } from '../../shared/wire.ts';
import type {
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

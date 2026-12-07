/**
 * 91 — the ingest / event write paths pay **one** transaction per batch.
 *
 * Before this slice every row committed on its own: `ingestCandidateMessages`
 * ran N `INSERT`s without a transaction (N WAL commits + fsyncs for one scanned
 * page), `recordEvent` did the same per event, and the scheduler tick committed
 * a failure's `next_run_at` and its warning separately. These tests pin the new
 * shape and, more importantly, that it did not change what lands in the DB:
 *
 *  1. the batch path produces the **same snapshot** as the pre-change
 *     implementation (kept below as `legacyIngest`, verbatim, no transaction);
 *  2. one batch = exactly one `BEGIN`/`COMMIT` (counted on the connection, so
 *     the assertion is deterministic instead of a wall-clock measurement);
 *  3. a throw in the middle rolls the whole batch back — the legacy path left
 *     half a page behind, which is the semantic change this slice accepts;
 *  4. `recordEvents` joins a caller transaction (no nested `BEGIN`), opens one
 *     when there is none, and writes exactly the rows `recordEvent` would;
 *  5. `recordEvent` itself is unchanged: no explicit transaction, same event
 *     value, same SSE emission.
 *
 * Run: node --test --test-concurrency=1 server/test/91-ingest-perf.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import type { AttachmentInfo, WebMessage } from '../src/adapters/types.ts';
import { get, getDb, transaction } from '../src/db/index.ts';
import {
  recordEvent,
  recordEvents,
  subscribeEvents,
  type AppEvent,
  type RecordEventInput,
} from '../src/events.ts';
import { nowIso } from '../src/lib/util.ts';
import type { DramaRow, SourceRow } from '../src/services/download.ts';
import { matchContextFor } from '../src/services/match-context.ts';
import { matchMessage } from '../src/services/matcher.ts';
import { mediaMetaOf, type MediaMeta } from '../src/services/resolution.ts';
import { ingestCandidateMessages } from '../src/services/scan-run.ts';
import type { SubscriptionRow } from '../src/services/subscriptions.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';

/* ----------------------------------------------------------------- helpers */

const TITLE = '批量剧';
const MIB = 1024 * 1024;

interface Scene {
  app: TestApp;
  source: SourceRow;
  drama: DramaRow;
  subscription: SubscriptionRow;
  close(): Promise<void>;
}

function insertSource(channelKey: string): SourceRow {
  const at = nowIso();
  const id = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, created_at, updated_at)
       VALUES (?, ?, ?, 'healthy', ?, ?)`,
    )
    .run(channelKey, `来源 ${channelKey}`, `@${channelKey}`, at, at).lastInsertRowid;
  return get<SourceRow>('SELECT * FROM sources WHERE id = ?', Number(id))!;
}

function insertDrama(title: string, mediaType: 'tv' | 'variety'): DramaRow {
  const at = nowIso();
  const id = getDb()
    .prepare(
      `INSERT INTO dramas (title, media_type, status, created_at, updated_at)
       VALUES (?, ?, 'watching', ?, ?)`,
    )
    .run(title, mediaType, at, at).lastInsertRowid;
  return get<DramaRow>('SELECT * FROM dramas WHERE id = ?', Number(id))!;
}

async function makeScene(title: string, mediaType: 'tv' | 'variety'): Promise<Scene> {
  const app = await createTestApp({});
  const source = insertSource(`channel-${title}-${mediaType}-${Math.random().toString(36).slice(2, 8)}`);
  const drama = insertDrama(title, mediaType);
  const subscriptionId = seedSubscription({ dramaId: drama.id, sourceId: source.id });
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  )!;
  return { app, source, drama, subscription, close: () => app.close() };
}

function attachment(
  attachmentKey: string,
  fileName: string,
  sizeBytes: number,
  media: Partial<MediaMeta> = {},
): AttachmentInfo {
  return {
    attachmentKey,
    fileName,
    sizeBytes,
    mimeType: 'video/mp4',
    width: media.width ?? null,
    height: media.height ?? null,
    durationSeconds: media.durationSeconds ?? null,
    videoCodec: media.videoCodec ?? null,
  };
}

function message(
  messageKey: string,
  text: string,
  attachments: AttachmentInfo[],
): WebMessage {
  return {
    messageKey,
    link: `https://t.me/batch/${messageKey}`,
    text,
    postedAt: '2026-12-01T00:00:00.000Z',
    attachments,
  };
}

/** Mixed batch: matched, excluded, size-floor, collection, duplicate, empty. */
function tvBatch(): WebMessage[] {
  return [
    message('9101', `${TITLE} 第1集 1080p 内嵌中字`, [
      attachment('a-9101', `${TITLE}.E01.1080p.mp4`, 512 * MIB, {
        width: 1920,
        height: 1080,
        durationSeconds: 2700,
        videoCodec: 'h264',
      }),
    ]),
    message('9102', `${TITLE} 第2集 4K`, [
      attachment('a-9102', `${TITLE}.E02.2160p.mp4`, 4 * 1024 * MIB, {
        width: 3840,
        height: 2160,
        videoCodec: 'hevc',
      }),
    ]),
    message('9103', '周末随手拍的一段花絮', [attachment('a-9103', 'clip.mp4', 8 * MIB)]),
    message('9104', `${TITLE} 第3集 1080p`, [
      attachment('a-9104', `${TITLE}.E03.1080p.mp4`, 1 * MIB),
    ]),
    message('9105', `${TITLE} 第1-3集 合集 1080p`, [
      attachment('a-9105', `${TITLE}.E01-03.1080p.mp4`, 900 * MIB),
    ]),
    // The same pair again in the same batch: the upsert must be a no-op.
    message('9101', `${TITLE} 第1集 1080p 内嵌中字`, [
      attachment('a-9101', `${TITLE}.E01.1080p.mp4`, 512 * MIB, {
        width: 1920,
        height: 1080,
        durationSeconds: 2700,
        videoCodec: 'h264',
      }),
    ]),
    message('9106', `${TITLE} 第4集`, []),
  ];
}

interface CandidateSnapshot {
  message_key: string;
  attachment_key: string;
  source_id: number;
  verdict: string;
  reason: string;
  review_state: string;
  quality: string | null;
  size_bytes: number | null;
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  video_codec: string | null;
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number;
  season_number: number | null;
  episode_number: number | null;
  air_date: string | null;
  part: number | null;
  segment_index: number | null;
  segment_base: string | null;
  first_seen_at: string;
  updated_at: string;
}

/** Everything a candidate row carries except its own id and its owners' ids. */
function candidateSnapshot(dramaId: number): CandidateSnapshot[] {
  return getDb()
    .prepare(
      `SELECT message_key, attachment_key, source_id, verdict, reason, review_state, quality,
              size_bytes, width, height, duration_seconds, video_codec, parsed_season,
              parsed_episode, parsed_range_from, parsed_range_to, parsed_quality,
              parsed_collection, season_number, episode_number, air_date, part,
              segment_index, segment_base, first_seen_at, updated_at
         FROM candidates
        WHERE drama_id = ?
        ORDER BY message_key ASC, attachment_key ASC`,
    )
    .all(dramaId) as unknown as CandidateSnapshot[];
}

function rowOf(dramaId: number, messageKey: string, attachmentKey: string): CandidateSnapshot {
  const row = candidateSnapshot(dramaId).find(
    (entry) => entry.message_key === messageKey && entry.attachment_key === attachmentKey,
  );
  assert.ok(row, `候选 ${messageKey}/${attachmentKey} 不存在`);
  return row;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Run `fn` with `DatabaseSync.exec` instrumented on this connection.
 *
 * `db/index.transaction()` is the only `BEGIN`/`COMMIT` in the process, so the
 * count is exactly "how many explicit transactions did this unit of work ask
 * for" — the deterministic counterpart of a wall-clock measurement.
 */
function countTransactions<T>(
  db: DatabaseSync,
  fn: () => T,
): { begins: number; commits: number; rollbacks: number; value: T } {
  const original = db.exec.bind(db);
  let begins = 0;
  let commits = 0;
  let rollbacks = 0;
  db.exec = (sql: string): void => {
    const head = sql.trim().slice(0, 8).toUpperCase();
    if (head.startsWith('BEGIN')) begins += 1;
    else if (head.startsWith('COMMIT')) commits += 1;
    else if (head.startsWith('ROLLBACK')) rollbacks += 1;
    original(sql);
  };
  try {
    // Order matters: `fn()` has to run before the counters are read into the
    // result object (a shorthand-property snapshot would always read 0).
    const value = fn();
    return { begins, commits, rollbacks, value };
  } finally {
    Reflect.deleteProperty(db, 'exec');
  }
}

/** Projection of one `events` row (the columns a reader can observe). */
function eventProjection(limit: number): Record<string, unknown>[] {
  return getDb()
    .prepare(
      `SELECT severity, category, ref_type, ref_id, message, data_json
         FROM events ORDER BY id DESC LIMIT ?`,
    )
    .all(limit) as Record<string, unknown>[];
}

/* --------------------------------------------- the pre-change implementation */

/**
 * **Golden**: the pre-slice `ingestCandidateMessages`, copied verbatim from
 * `git show HEAD:server/src/services/scan-run.ts` with exactly one edit — the
 * batch is *not* wrapped in a transaction, and `associateSegmentContinuations`
 * (module-private) is not called, so this copy covers the tv path. It exists to
 * prove the batch path lands the same rows; it is meant to fail if the
 * production SQL drifts, and then to be re-synced deliberately.
 */
function legacyIngest(
  subscription: SubscriptionRow,
  source: SourceRow,
  drama: DramaRow,
  messages: WebMessage[],
  now: Date = new Date(),
): number {
  const matchContext = matchContextFor({ drama, subscription });
  const isVariety = drama.media_type === 'variety';

  interface PreparedCandidate {
    message: WebMessage;
    attachment: WebMessage['attachments'][number];
    decision: ReturnType<typeof matchMessage>;
    segmentBase: string | null;
    media: MediaMeta;
  }

  // First pass: match everything (no segment association in this golden copy).
  const prepared: PreparedCandidate[] = [];
  for (const entry of messages) {
    for (const file of entry.attachments) {
      const decision = matchMessage(matchContext, entry, {
        attachmentKey: file.attachmentKey,
        fileName: file.fileName,
        sizeBytes: file.sizeBytes ?? null,
      });
      prepared.push({
        message: entry,
        attachment: file,
        decision,
        // `associateSegmentContinuations` is the one piece this copy cannot
        // import (module-private): the golden covers the tv path, where the
        // original passes `null` here anyway.
        segmentBase: null,
        media: mediaMetaOf(file),
      });
    }
  }

  assert.equal(isVariety, false, 'golden copy covers the tv path only');
  let varietyFormat: string | null = null;
  let ingested = 0;
  for (const entry of prepared) {
    const { message, attachment, decision } = entry;
    // tv: no date identity, so `units.identify` never runs and the decision's
    // own season/episode are what the original stores.
    const dateIdentity = false;
    const seasonNumber = decision.seasonNumber;
    const episodeNumber = decision.episodeNumber;
    const reviewState = decision.verdict === 'needs_review' ? 'needs_review' : 'auto';
    const segmentIndex = isVariety ? decision.segment : null;
    const segmentBase = isVariety ? entry.segmentBase : null;
    const media = entry.media;
    const inserted = getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
            parsed_quality, parsed_collection,
            quality, size_bytes, width, height, duration_seconds, video_codec,
            attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, air_date, part, segment_index, segment_base,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, message_key, attachment_key) DO UPDATE SET
           verdict = excluded.verdict,
           reason = excluded.reason,
           quality = excluded.quality,
           parsed_season = excluded.parsed_season,
           parsed_episode = excluded.parsed_episode,
           parsed_range_from = excluded.parsed_range_from,
           parsed_range_to = excluded.parsed_range_to,
           parsed_quality = excluded.parsed_quality,
           parsed_collection = excluded.parsed_collection,
           season_number = excluded.season_number,
           episode_number = excluded.episode_number,
           air_date = excluded.air_date,
           part = excluded.part,
           segment_index = excluded.segment_index,
           segment_base = excluded.segment_base,
           width = COALESCE(excluded.width, candidates.width),
           height = COALESCE(excluded.height, candidates.height),
           duration_seconds = COALESCE(excluded.duration_seconds, candidates.duration_seconds),
           video_codec = COALESCE(excluded.video_codec, candidates.video_codec),
           updated_at = excluded.updated_at
         WHERE candidates.review_state = 'auto'
           AND (candidates.verdict <> excluded.verdict
                OR candidates.quality IS NOT excluded.quality
                OR candidates.season_number IS NOT excluded.season_number
                OR candidates.episode_number IS NOT excluded.episode_number
                OR candidates.air_date IS NOT excluded.air_date
                OR candidates.part IS NOT excluded.part
                OR candidates.segment_index IS NOT excluded.segment_index
                OR candidates.segment_base IS NOT excluded.segment_base
                OR (excluded.width IS NOT NULL AND candidates.width IS NOT excluded.width)
                OR (excluded.height IS NOT NULL AND candidates.height IS NOT excluded.height)
                OR (excluded.duration_seconds IS NOT NULL
                    AND candidates.duration_seconds IS NOT excluded.duration_seconds)
                OR (excluded.video_codec IS NOT NULL AND candidates.video_codec IS NOT excluded.video_codec))`,
      )
      .run(
        subscription.id,
        source.id,
        drama.id,
        message.messageKey,
        message.link ?? null,
        message.text,
        decision.parsed.season,
        dateIdentity ? null : decision.parsed.episode,
        decision.parsed.episodeRange?.from ?? null,
        decision.parsed.episodeRange?.to ?? null,
        decision.parsed.quality,
        decision.parsed.collection ? 1 : 0,
        decision.quality,
        attachment.sizeBytes ?? null,
        media.width,
        media.height,
        media.durationSeconds,
        media.videoCodec,
        attachment.attachmentKey,
        attachment.fileName,
        decision.verdict,
        decision.reason,
        reviewState,
        seasonNumber,
        episodeNumber,
        isVariety ? decision.airDate : null,
        isVariety ? decision.part : null,
        segmentIndex,
        segmentBase,
        now.toISOString(),
        now.toISOString(),
      );
    if (Number(inserted.changes) > 0) ingested += 1;
    if (isVariety && varietyFormat === null && decision.verdict === 'matched') {
      varietyFormat = decision.airDate !== null ? 'date' : 'episode';
      getDb()
        .prepare(
          `UPDATE dramas SET variety_format = ?, updated_at = ?
            WHERE id = ? AND variety_format IS NULL`,
        )
        .run(varietyFormat, now.toISOString(), drama.id);
    }
  }

  return ingested;
}

/* ------------------------------------------------------------------- tests */

test('91: 批量 ingest 与旧逐条实现产出同一份候选快照，且只开一个事务', async () => {
  const now = new Date('2026-12-08T00:00:00.000Z');
  const batch = tvBatch();

  // Two independent apps: the legacy path and the batch path must not share a
  // database (or the second run would just upsert the first one's rows).
  const legacyScene = await makeScene(TITLE, 'tv');
  let legacy: { ingested: number; rows: CandidateSnapshot[] };
  try {
    const ingested = legacyIngest(
      legacyScene.subscription,
      legacyScene.source,
      legacyScene.drama,
      batch,
      now,
    );
    legacy = { ingested, rows: candidateSnapshot(legacyScene.drama.id) };
  } finally {
    await legacyScene.close();
  }
  assert.ok(legacy.ingested >= 5, `旧实现应写入 5 条以上，实际 ${legacy.ingested}`);

  const batchScene = await makeScene(TITLE, 'tv');
  try {
    const db = getDb();
    const measured = countTransactions(db, () =>
      ingestCandidateMessages(batchScene.subscription, batchScene.source, batchScene.drama, batch, now),
    );

    assert.equal(measured.begins, 1, '整批只开一个事务');
    assert.equal(measured.commits, 1, '整批只提交一次');
    assert.equal(measured.rollbacks, 0);
    assert.equal(measured.value, legacy.ingested, 'ingested 计数与旧实现一致');
    assert.equal(measured.value, legacy.rows.length, 'ingested 等于落库行数');
    assert.deepEqual(candidateSnapshot(batchScene.drama.id), legacy.rows, '候选快照逐列一致');
    // The batch is not all-excluded: the comparison would be too easy to pass.
    assert.ok(
      candidateSnapshot(batchScene.drama.id).some((row) => row.verdict === 'matched'),
      '样例里必须有 matched 行',
    );
  } finally {
    await batchScene.close();
  }
});

test('91: 批中途失败整批回滚（旧实现留下半批）', async () => {
  const now = new Date('2026-12-08T00:00:00.000Z');
  const batch = [
    message('9201', `${TITLE} 第1集 1080p`, [attachment('a-9201', `${TITLE}.E01.1080p.mp4`, 512 * MIB)]),
    message('9202', `${TITLE} 第2集 1080p`, [attachment('a-9202', `${TITLE}.E02.1080p.mp4`, 512 * MIB)]),
    // 9213 makes the INSERT abort (trigger below): everything after it is lost too.
    message('9213', `${TITLE} 第3集 1080p`, [attachment('a-9213', `${TITLE}.E03.1080p.mp4`, 512 * MIB)]),
    message('9204', `${TITLE} 第4集 1080p`, [attachment('a-9204', `${TITLE}.E04.1080p.mp4`, 512 * MIB)]),
  ];
  const boom = `CREATE TRIGGER ingest_boom BEFORE INSERT ON candidates
    WHEN NEW.message_key = '9213' BEGIN SELECT RAISE(ABORT, 'boom'); END;`;

  const batchScene = await makeScene(TITLE, 'tv');
  try {
    const db = getDb();
    db.exec(boom);
    const measured = countTransactions(db, () => {
      assert.throws(
        () => ingestCandidateMessages(batchScene.subscription, batchScene.source, batchScene.drama, batch, now),
        /boom/,
      );
    });
    assert.equal(measured.begins, 1);
    assert.equal(measured.rollbacks, 1, '异常必须回滚，不能吞掉');
    assert.equal(measured.commits, 0);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', batchScene.drama.id),
      0,
      '整批回滚：没有半批候选',
    );
  } finally {
    await batchScene.close();
  }

  const legacyScene = await makeScene(TITLE, 'tv');
  try {
    getDb().exec(boom);
    assert.throws(
      () => legacyIngest(legacyScene.subscription, legacyScene.source, legacyScene.drama, batch, now),
      /boom/,
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', legacyScene.drama.id),
      2,
      '旧实现把前两条留在了库里（这就是本次接受的语义变化）',
    );
  } finally {
    await legacyScene.close();
  }
});

test('91: 综艺 ingest 的分段续传与 CAS 写在同一事务里', async () => {
  const now = new Date('2026-12-08T00:00:00.000Z');
  const variety = '后会友期';
  const scene = await makeScene(variety, 'variety');
  try {
    // A segment continuation stored before multi-segment support: no identity,
    // no segment columns, `excluded` + `auto`. The historical relink has to
    // adopt it — inside the same transaction as the scan's own rows.
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            attachment_key, attachment_name, verdict, reason, review_state,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, 'legacy-seg2', NULL, '', 'a-legacy-seg2',
                 '后2026_11_05_第4期（上）_4K_00_00_00_000_00_24_52_808_seg2.mp4',
                 'excluded', '文件名没有剧名', 'auto', ?, ?)`,
      )
      .run(scene.subscription.id, scene.source.id, scene.drama.id, now.toISOString(), now.toISOString());

    const batch = [
      message('9301', `《${variety}》20261105期上 #4K`, [
        attachment('a-9301', '后2026_11_05_第4期（上）_4K_seg1.mp4', 900 * MIB),
      ]),
      message('9302', '', [attachment('a-9302', '后2026_11_05_第4期（上）_4K_seg2.mp4', 900 * MIB)]),
    ];

    const measured = countTransactions(getDb(), () =>
      ingestCandidateMessages(scene.subscription, scene.source, scene.drama, batch, now),
    );
    assert.equal(measured.begins, 1, 'ingest + relink 共用一个事务');
    assert.equal(measured.commits, 1);

    const anchor = rowOf(scene.drama.id, '9301', 'a-9301');
    assert.equal(anchor.verdict, 'matched');
    assert.equal(anchor.air_date, '2026-11-05');
    assert.equal(anchor.part, 1);
    assert.equal(anchor.season_number, 1);
    assert.equal(anchor.segment_index, 1);

    const continuation = rowOf(scene.drama.id, '9302', 'a-9302');
    assert.equal(continuation.verdict, 'matched', '空文本 seg2 随主消息并入');
    assert.equal(continuation.segment_index, 2);
    assert.equal(continuation.episode_number, anchor.episode_number);
    assert.equal(continuation.air_date, anchor.air_date);

    const legacy = rowOf(scene.drama.id, 'legacy-seg2', 'a-legacy-seg2');
    assert.equal(legacy.verdict, 'matched', '历史 excluded 续传被 relink 修好');
    assert.equal(legacy.segment_index, 2);
    assert.equal(legacy.episode_number, anchor.episode_number);

    assert.equal(
      get<{ variety_format: string | null }>('SELECT variety_format FROM dramas WHERE id = ?', scene.drama.id)
        ?.variety_format,
      'date',
      'CAS 命名写仍发生',
    );
  } finally {
    await scene.close();
  }
});

test('91: recordEvents 复用调用方事务，绝不嵌套 BEGIN', async () => {
  const app = await createTestApp({});
  try {
    const delivered: AppEvent[] = [];
    const off = subscribeEvents((event) => delivered.push(event));
    try {
      assert.throws(
        () =>
          transaction(() => {
            recordEvents([
              { category: 'unit', message: '批量事件 1' },
              { category: 'unit', message: '批量事件 2' },
            ]);
            throw new Error('caller rollback');
          }),
        /caller rollback/,
        '嵌套 BEGIN 会抛 "cannot start a transaction within a transaction"，走到 caller 的错才说明它加入而不是新开',
      );
    } finally {
      off();
    }
    assert.equal(count("SELECT COUNT(*) AS n FROM events WHERE category = 'unit'"), 0, '随调用方回滚');
    // Documented window: emissions happen when the rows are written, i.e. before
    // the caller's COMMIT, so a rolled-back caller transaction can leave two
    // delivered SSE events. `recordEvent` has always had that shape.
    assert.equal(delivered.length, 2);
  } finally {
    await app.close();
  }
});

test('91: recordEvents 自成事务，行内容与逐条 recordEvent 完全一致', async () => {
  const app = await createTestApp({});
  try {
    const db = getDb();
    const inputs: RecordEventInput[] = [
      { severity: 'warning', category: 'unit.batch', refType: 'task', refId: 42, message: '批量 A', data: { n: 1 } },
      { category: 'unit.batch', refType: 'subscription', refId: '7', message: '批量 B' },
      { category: 'unit.batch', message: '批量 C', data: { nested: { ok: true } } },
    ];

    assert.deepEqual(recordEvents([]), [], '空批次不写也不开事务');

    const single = inputs.map((input) => recordEvent(input));
    const singleRows = eventProjection(inputs.length);

    const batches = countTransactions(db, () => recordEvents(inputs));
    assert.equal(batches.begins, 1, '未在事务中调用时整批一个事务');
    assert.equal(batches.commits, 1);
    assert.equal(batches.rollbacks, 0);
    assert.deepEqual(
      eventProjection(inputs.length),
      singleRows,
      '批量行与逐条行的可观察列一致（含 data_json）',
    );
    for (const [index, event] of batches.value.entries()) {
      assert.equal(event.message, inputs[index]!.message);
      assert.ok(event.id > 0, '持久事件 id 来自 lastInsertRowid');
      assert.equal(event.data, inputs[index]!.data ?? null);
      assert.equal(event.refId, inputs[index]!.refId == null ? null : String(inputs[index]!.refId));
    }
    assert.ok(
      batches.value[0]!.id > single[single.length - 1]!.id,
      'id 单调递增',
    );

    // The single path is unchanged: it opens no explicit transaction at all.
    const singles = countTransactions(db, () => recordEvent({ category: 'unit.single', message: '单条' }));
    assert.deepEqual({ begins: singles.begins, commits: singles.commits }, { begins: 0, commits: 0 });
    const last = eventProjection(1)[0]!;
    assert.equal(last.message, '单条');
    assert.equal(last.data_json, null, 'data 未给 = NULL（与旧实现一致）');
  } finally {
    await app.close();
  }
});

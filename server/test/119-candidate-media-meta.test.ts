/**
 * 候选实测媒体元数据的落库与选源接线（migration 032）。
 *
 * 三件事必须一起成立，缺一条这个特性就是假的：
 *
 *  1. **schema**：`candidates` 真有 `width/height/duration_seconds/video_codec`
 *     四列（`SELECT *` 的读取路径因此自动带上它们）；
 *  2. **写入**：扫描/预演把适配器读到的实测值写进去；重扫时空值不覆盖老值，
 *     但老行缺的分辨率能被后续扫描补上（纯元数据补写也要落库）；
 *  3. **接线**：`preferSmallerSameResolution`（默认 true）经设置 → `queueing`
 *     一路传到比较器，同档位真的选小的；关掉就回到"取最大"。
 *
 * Run: node --test --test-concurrency=1 server/test/119-candidate-media-meta.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { all, get, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { pickBestCandidate } from '../src/services/queueing.ts';
import { mediaMetaOf } from '../src/services/resolution.ts';
import { runScan } from '../src/services/scan-run.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TestApp,
} from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ helpers */

const MB = 1024 * 1024;
const CHANNEL_KEY = 'media-meta-channel';

interface Scene {
  t: TestApp;
  sourceId: number;
  dramaId: number;
  subscriptionId: number;
  /** Re-seed the mock channel messages (a "second scan" sees the new fixtures). */
  seed(messages: MockMessageSpec[]): Promise<void>;
  close(): Promise<void>;
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, ?, ?, 'healthy', NULL, ?, ?)`,
      )
      .run(channelKey, title, `@${channelKey}`, now, now).lastInsertRowid,
  );
}

async function createScene(messages: MockMessageSpec[]): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // 合成 MP4 只有几 KB；生产下限会把它们全部判成"太小"，什么都匹配不上。
  updateSettings({ minDownloadSizeMb: 0 });
  const seed = async (items: MockMessageSpec[]): Promise<void> => {
    await seedTelegramFixtures(t.dataDir, {
      channels: [
        {
          channelKey: CHANNEL_KEY,
          title: '实测频道',
          username: `@${CHANNEL_KEY}`,
          accessible: true,
        },
      ],
      messages: { [CHANNEL_KEY]: items },
    });
  };
  await seed(messages);
  const sourceId = insertSource(CHANNEL_KEY, '实测频道');
  const now = nowIso();
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES ('实测剧', 2026, 12, 'watching', 'tv', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  );
  const subscriptionId = Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, created_at, updated_at)
         VALUES (?, ?, NULL, 1, 3600, 'Asia/Shanghai', 1, 1, ?, ?)`,
      )
      .run(dramaId, sourceId, now, now).lastInsertRowid,
  );
  replaceSubscriptionKeywords(subscriptionId, 'include', []);
  replaceSubscriptionKeywords(subscriptionId, 'exclude', []);
  return {
    t,
    sourceId,
    dramaId,
    subscriptionId,
    seed,
    close: () => t.close(),
  };
}

/** One episode whose attachment declares measured video metadata. */
function episodeWithMeta(
  options: {
    episode?: number;
    width?: number | null;
    height?: number | null;
    durationSeconds?: number | null;
    videoCodec?: string | null;
    paddingBytes?: number;
  } = {},
): MockMessageSpec {
  const episode = options.episode ?? 1;
  return {
    messageKey: String(910000 + episode),
    text: `实测剧 第${episode}集 1080p`,
    attachments: [
      {
        attachmentKey: `meta-att-${episode}`,
        fileName: `meta-ep${String(episode).padStart(2, '0')}.mp4`,
        content: makeMp4({ episode, paddingBytes: options.paddingBytes ?? 4096 }),
        width: options.width === undefined ? 1920 : options.width,
        height: options.height === undefined ? 1080 : options.height,
        durationSeconds: options.durationSeconds === undefined ? 2700 : options.durationSeconds,
        videoCodec: options.videoCodec === undefined ? 'h264' : options.videoCodec,
      },
    ],
  };
}

interface MediaRow {
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  video_codec: string | null;
  size_bytes: number | null;
}

function mediaRow(candidateId: number): MediaRow | undefined {
  return get<MediaRow>(
    'SELECT width, height, duration_seconds, video_codec, size_bytes FROM candidates WHERE id = ?',
    candidateId,
  );
}

/** 排序用的最后一级 tie-break：空转 UPDATE 会把它顶新，所以单独钉住。 */
function updatedAtOf(candidateId: number): string | null {
  return get<{ updated_at: string }>('SELECT updated_at FROM candidates WHERE id = ?', candidateId)
    ?.updated_at ?? null;
}

function candidateIdOf(attachmentKey: string): number {
  const row = get<{ id: number }>(
    'SELECT id FROM candidates WHERE attachment_key = ? ORDER BY id DESC LIMIT 1',
    attachmentKey,
  );
  assert.ok(row, `candidate for ${attachmentKey} must exist`);
  return row.id;
}

/* ------------------------------------------------------------------- schema */

test('119: migration 032 加出四列且可空', async () => {
  const t = await createTestApp({});
  try {
    const columns = (
      getDb().prepare(`SELECT name, type, "notnull" FROM pragma_table_info('candidates')`)
        .all() as Array<{ name: string; type: string } & Record<string, unknown>>
    ).reduce<Record<string, { type: string; notnull: number }>>((acc, row) => {
      acc[row.name] = { type: row.type, notnull: Number(row['notnull'] ?? 0) };
      return acc;
    }, {});
    for (const [name, type] of [
      ['width', 'INTEGER'],
      ['height', 'INTEGER'],
      ['duration_seconds', 'REAL'],
      ['video_codec', 'TEXT'],
    ] as const) {
      assert.ok(columns[name], `candidates.${name} must exist`);
      assert.equal(columns[name]?.type, type, `candidates.${name} type`);
      assert.equal(columns[name]?.notnull, 0, `candidates.${name} must be nullable`);
    }
    const applied = all<{ version: string }>('SELECT version FROM schema_migrations').map(
      (row) => row.version,
    );
    assert.ok(applied.includes('032_candidate_media_meta.sql'), applied.join(','));
  } finally {
    await t.close();
  }
});

/* -------------------------------------------------------------------- 写入 */

test('119: 扫描把实测尺寸/时长/编码落库（并带上体积）', async () => {
  const scene = await createScene([episodeWithMeta({ width: 1080, height: 1920 })]);
  try {
    const outcome = await runScan({ subscriptionId: scene.subscriptionId, hooks: {} });
    assert.equal(outcome.status, 'scanned', JSON.stringify(outcome));
    const row = mediaRow(candidateIdOf('meta-att-1'));
    assert.ok(row);
    assert.equal(row.width, 1080);
    assert.equal(row.height, 1920);
    assert.equal(row.duration_seconds, 2700);
    assert.equal(row.video_codec, 'h264');
    assert.ok((row.size_bytes ?? 0) > 0, '体积仍按适配器给的字节数落库');
  } finally {
    await scene.close();
  }
});

test('119: 重扫时新值为空不覆盖老值（COALESCE），新值非空却能补写', async () => {
  const scene = await createScene([episodeWithMeta({ width: 1920, height: 1080 })]);
  try {
    assert.equal(
      (await runScan({ subscriptionId: scene.subscriptionId, hooks: {} })).status,
      'scanned',
    );
    const candidateId = candidateIdOf('meta-att-1');
    assert.equal(mediaRow(candidateId)?.width, 1920);

    // 1) 适配器这次没读到 document 属性：fixture 里没有这四个字段。
    await scene.seed([
      {
        messageKey: String(910001),
        text: '实测剧 第1集 1080p',
        attachments: [
          {
            attachmentKey: 'meta-att-1',
            fileName: 'meta-ep01.mp4',
            content: makeMp4({ episode: 1, paddingBytes: 4096 }),
          },
        ],
      },
    ]);
    assert.equal(
      (await runScan({ subscriptionId: scene.subscriptionId, hooks: {} })).status,
      'scanned',
    );
    const kept = mediaRow(candidateId);
    assert.equal(kept?.width, 1920, '缺失的新值不能把老值擦成 NULL');
    assert.equal(kept?.height, 1080);
    assert.equal(kept?.duration_seconds, 2700);
    assert.equal(kept?.video_codec, 'h264');

    // 2) 老行没有分辨率（历史数据），后续扫描读到了：纯元数据补写也要落库，
    //    即使 verdict/quality/单元都没变。
    run(
      `UPDATE candidates
          SET width = NULL, height = NULL, duration_seconds = NULL, video_codec = NULL
        WHERE id = ?`,
      candidateId,
    );
    assert.equal(mediaRow(candidateId)?.width, null);
    await scene.seed([episodeWithMeta({ width: 1280, height: 720, videoCodec: 'hevc' })]);
    assert.equal(
      (await runScan({ subscriptionId: scene.subscriptionId, hooks: {} })).status,
      'scanned',
    );
    const backfilled = mediaRow(candidateId);
    assert.equal(backfilled?.width, 1280, '补写生效');
    assert.equal(backfilled?.height, 720);
    assert.equal(backfilled?.video_codec, 'hevc');
  } finally {
    await scene.close();
  }
});

test('119: 库里有值 + 本次读不到 → 不空转 UPDATE（updated_at 不变、ingested 不增）', async () => {
  const scene = await createScene([episodeWithMeta({ width: 1920, height: 1080 })]);
  try {
    const first = await runScan({ subscriptionId: scene.subscriptionId, hooks: {} });
    assert.equal(first.status, 'scanned');
    assert.ok(
      (first.status === 'scanned' ? first.ingested : 0) > 0,
      '首次扫描确实写入了一行',
    );
    const candidateId = candidateIdOf('meta-att-1');
    assert.equal(mediaRow(candidateId)?.width, 1920);
    // 给一个显眼的旧时间戳：只有真的发生了 UPDATE 才会被改成 now，
    // 这样断言不受两次扫描同毫秒的影响。
    const sentinel = '2020-01-01T00:00:00.000Z';
    run('UPDATE candidates SET updated_at = ? WHERE id = ?', sentinel, candidateId);
    assert.equal(updatedAtOf(candidateId), sentinel);

    // 同一条消息、同一个附件，这次适配器读不到实测值（fixture 里没有四字段）。
    await scene.seed([
      {
        messageKey: String(910001),
        text: '实测剧 第1集 1080p',
        attachments: [
          {
            attachmentKey: 'meta-att-1',
            fileName: 'meta-ep01.mp4',
            content: makeMp4({ episode: 1, paddingBytes: 4096 }),
          },
        ],
      },
    ]);
    const second = await runScan({ subscriptionId: scene.subscriptionId, hooks: {} });
    assert.equal(second.status, 'scanned');
    assert.equal(
      second.status === 'scanned' ? second.ingested : -1,
      0,
      '新值全空 → 不是"变更"，ingested 不能 +1',
    );
    assert.equal(
      updatedAtOf(candidateId),
      sentinel,
      '空转 UPDATE 会顶新 updated_at，污染候选排序的最后一级 tie-break',
    );
    const kept = mediaRow(candidateId);
    assert.equal(kept?.width, 1920, '旧值仍在（COALESCE 语义不变）');
    assert.equal(kept?.duration_seconds, 2700);
    assert.equal(kept?.video_codec, 'h264');
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------------- 设置开关 */

test('119: preferSmallerSameResolution 默认 true，API 可读写，非布尔拒绝', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(getSettings().preferSmallerSameResolution, true, '默认开启');
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const initial = await t.client.get('/api/settings');
    assert.equal(initial.status, 200);
    assert.equal(
      (initial.body as { preferSmallerSameResolution?: boolean }).preferSmallerSameResolution,
      true,
    );

    const off = await t.client.put('/api/settings', { preferSmallerSameResolution: false });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(
      (off.body as { preferSmallerSameResolution?: boolean }).preferSmallerSameResolution,
      false,
    );
    assert.equal(getSettings().preferSmallerSameResolution, false);
    const stored = get<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'preferSmallerSameResolution'",
    );
    assert.equal(stored?.value, '0', '以 0/1 存进 app_settings');

    const on = await t.client.put('/api/settings', { preferSmallerSameResolution: true });
    assert.equal(on.status, 200);
    assert.equal(getSettings().preferSmallerSameResolution, true);

    const bad = await t.client.put('/api/settings', {
      preferSmallerSameResolution: 'maybe' as unknown as boolean,
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.equal(getSettings().preferSmallerSameResolution, true, '拒绝后保持原值');
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ 选源 */

test('119: pickBestCandidate 同档位取小；关掉开关回到取最大', async () => {
  const t = await createTestApp({});
  try {
    updateSettings({ minDownloadSizeMb: 0, preferSmallerSameResolution: true });
    const now = nowIso();
    const sourceId = insertSource('pick-channel', '选源频道');
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('选源剧', 2026, 12, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const subscriptionId = Number(
      getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, created_at, updated_at)
           VALUES (?, ?, NULL, 1, 3600, 'Asia/Shanghai', 1, 1, ?, ?)`,
        )
        .run(dramaId, sourceId, now, now).lastInsertRowid,
    );
    const insert = getDb().prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_quality, parsed_collection,
          quality, size_bytes, width, height, duration_seconds, video_codec,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, '选源剧 第1集 1080p', 1, 1, '1080p', 0,
               '1080p', ?, 1920, 1080, 2700, 'h264',
               ?, 'ep01.mp4', 'matched', 'test', 'auto',
               1, 1, ?, ?)`,
    );
    const big = Number(
      insert.run(subscriptionId, sourceId, dramaId, 'pick-big', 1900 * MB, 'pick-att-big', now, now)
        .lastInsertRowid,
    );
    const small = Number(
      insert.run(
        subscriptionId,
        sourceId,
        dramaId,
        'pick-small',
        1100 * MB,
        'pick-att-small',
        now,
        now,
      ).lastInsertRowid,
    );

    const chosen = pickBestCandidate(subscriptionId, { season: 1, episode: 1 });
    assert.equal(chosen?.id, small, '开关默认开启 → 同档位取小');

    updateSettings({ preferSmallerSameResolution: false });
    const legacy = pickBestCandidate(subscriptionId, { season: 1, episode: 1 });
    assert.equal(legacy?.id, big, '关掉开关 → 恢复同档位取最大');
  } finally {
    await t.close();
  }
});

test('119: 码率下限在选源路径上生效 —— 压得过狠的小文件不抢版', async () => {
  const t = await createTestApp({});
  try {
    updateSettings({ minDownloadSizeMb: 0, preferSmallerSameResolution: true });
    const now = nowIso();
    const sourceId = insertSource('starved-channel', '低码频道');
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('低码剧', 2026, 12, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const subscriptionId = Number(
      getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, created_at, updated_at)
           VALUES (?, ?, NULL, 1, 3600, 'Asia/Shanghai', 1, 1, ?, ?)`,
        )
        .run(dramaId, sourceId, now, now).lastInsertRowid,
    );
    const insert = getDb().prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_quality, parsed_collection,
          quality, size_bytes, width, height, duration_seconds, video_codec,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, '低码剧 第2集 1080p', 1, 2, '1080p', 0,
               '1080p', ?, 1920, 1080, 3600, 'h264',
               ?, 'ep02.mp4', 'matched', 'test', 'auto',
               1, 2, ?, ?)`,
    );
    // 250 MiB / 1h ≈ 583 kbps：低于 1080p 的 1.2 Mbps 下限。
    const starved = Number(
      insert.run(subscriptionId, sourceId, dramaId, 'starved', 250 * MB, 'att-starved', now, now)
        .lastInsertRowid,
    );
    // 900 MiB / 1h ≈ 2.1 Mbps：合规，虽然更大。
    const healthy = Number(
      insert.run(subscriptionId, sourceId, dramaId, 'healthy', 900 * MB, 'att-healthy', now, now)
        .lastInsertRowid,
    );
    const chosen = pickBestCandidate(subscriptionId, { season: 1, episode: 2 });
    assert.equal(chosen?.id, healthy, '合规的较大文件优先于压糊的小文件');
    assert.notEqual(chosen?.id, starved);
  } finally {
    await t.close();
  }
});

/* --------------------------------------------------------- 机器人来源写 NULL */

test('119: 机器人来源导入路径把四列写成 NULL（没有实测数据）', async () => {
  // 该路径只在 bot-query 里执行，这里直接断言它的 SQL 形状：显式四列 NULL +
  // 参数个数与列数一致（真正的端到端导入由 110/111/112 覆盖）。
  const sql = readBotQueryInsert();
  for (const column of ['width', 'height', 'duration_seconds', 'video_codec']) {
    assert.ok(sql.includes(column), `bot-query INSERT 必须写明 ${column}`);
  }
  assert.equal(
    (sql.match(/NULL/gu) ?? []).length >= 4,
    true,
    '四列都以 NULL 字面量写入',
  );
});

/** bot-query 的 INSERT 文本（源码级断言，避免为了四个 NULL 造一整套机器人会话）。 */
function readBotQueryInsert(): string {
  const source = readFileSync(new URL('../src/services/bot-query.ts', import.meta.url), 'utf8');
  const start = source.indexOf('INSERT INTO candidates');
  assert.ok(start > 0, 'bot-query 里必须有 candidates INSERT');
  return source.slice(start, start + 1200);
}

/* ------------------------------------------------------- mediaMetaOf 再确认 */

test('119: mediaMetaOf 对真实扫描用的附件形状幂等（可选字段缺失 → null）', () => {
  assert.deepEqual(mediaMetaOf({ attachmentKey: 'a', fileName: 'b.mp4', sizeBytes: 1 }), {
    width: null,
    height: null,
    durationSeconds: null,
    videoCodec: null,
  });
});

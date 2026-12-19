/**
 * 143 — 媒体库存盘点（切片 9）。
 *
 * Why: `reconcile` only checks the target path of an *archive operation*, so a
 * file copied in by hand, renamed outside the app, or deleted by the user was
 * never noticed again (`media_files.id=80` in the live library:
 * `verify_state='missing'`, 3.9 GB, and no repair entry since). This slice adds
 * the audit that answers "does every record still describe a file?" and nothing
 * else — no deletion, no automatic re-download.
 *
 * Pinned here:
 *  1. the four outcomes (`ok` / `missing` / `size_mismatch` / `hash_mismatch`)
 *     over one window of real files on the temp media root;
 *  2. `verify_state` write-back: `missing` for absent files, `conflict` for the
 *     two mismatch kinds, `verified` + `restored` when a file comes back;
 *  3. `hash:false` really does not read contents (a same-size wrong-hash row
 *     answers `ok`), and a `hash:true` window is clamped to the hash budget;
 *  4. `limit` out of range is a 400 on both endpoints; both answer 401 without a
 *     session (the global guard, not a per-route check);
 *  5. `GET /api/library/problems` pages without repeats or gaps and reports exact
 *     per-kind `counts`/`total`;
 *  6. the summary event carries counts only — never a path.
 *
 * Run: node --test server/test/143-media-inventory.test.ts
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTestApp, makeMp4, writeMediaFile, type TestApp } from '../src/testing/harness.ts';
import { get, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { computeDramaCoverage } from '../src/services/catalog.ts';
import { alreadyHave, unitState, usableMediaSql } from '../src/services/units.ts';
import {
  UNUSABLE_VERIFY_STATES,
  auditMediaFile,
  classifyFlaggedMediaFile,
  classifyMediaFile,
  markMediaFileMissing,
  markMediaFileMissingByPath,
  unusableVerifyStatesSql,
  type MediaFileRow,
} from '../src/services/media-files.ts';
import { progressOf } from '../src/services/drama-progress.ts';
import type { WireInventoryScanResult, WireMediaProblem, WireMediaProblemType } from '../../shared/wire.ts';

const DRAMA_TITLE = '库存盘点测试剧';

interface ProblemPage {
  problems: WireMediaProblem[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  counts: Record<WireMediaProblemType, number>;
}

interface SceneFile {
  id: number;
  path: string;
}

interface Scene {
  t: TestApp;
  dramaId: number;
  files: SceneFile[];
  close(): Promise<void>;
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function fileIdOf(scene: Scene, name: string): number {
  const hit = scene.files.find((file) => file.path.endsWith(name));
  assert.ok(hit, `${name} 必须在场景里`);
  return hit.id;
}

function insertMediaFile(input: {
  dramaId: number;
  episodeId: number;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  verifyState?: string;
}): number {
  const now = nowIso();
  return Number(
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
          archived_at, created_at)
       VALUES (?, ?, NULL, '1080p', ?, ?, ?, ?, ?, ?)`,
      input.dramaId,
      input.episodeId,
      input.relativePath,
      input.sizeBytes,
      input.sha256,
      input.verifyState ?? 'verified',
      now,
      now,
    ).lastInsertRowid,
  );
}

/**
 * 一部剧的五条媒体记录，磁盘状态各不相同：
 *
 *  - `ok.mp4`      —— 文件在，大小与 sha256 都对；
 *  - `gone.mp4`    —— 记录在，磁盘上没有；
 *  - `shrunk.mp4`  —— 记录说「完整」，文件被截断（大小不符）；
 *  - `swapped.mp4` —— 同体积但内容不同（只有哈希能发现）；
 *  - `restore.mp4` —— 先缺失，测试中途放回文件（restored 计数）。
 */
async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const created = await t.client.post('/api/dramas', {
    title: DRAMA_TITLE,
    totalEpisodes: 12,
    status: 'watching',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dramaId = (created.body as { drama: { id: number } }).drama.id;

  const good = makeMp4({ episode: 1, paddingBytes: 1024 });
  const storedSwapped = makeMp4({ episode: 4, paddingBytes: 1024 });
  // 同长度、不同内容：改一个字节，大小完全一致而 sha256 不同。
  const actualSwapped = Buffer.from(storedSwapped);
  actualSwapped[actualSwapped.length - 1] = actualSwapped[actualSwapped.length - 1]! ^ 0xff;

  const files: SceneFile[] = [];
  const specs: { name: string; content: Buffer | null; record: { sizeBytes: number; sha256: string } }[] = [
    { name: 'ok.mp4', content: good, record: { sizeBytes: good.length, sha256: sha256(good) } },
    { name: 'gone.mp4', content: null, record: { sizeBytes: 4096, sha256: 'c'.repeat(64) } },
    {
      // 记录留着「完整文件」的重量，磁盘上却是截断版。
      name: 'shrunk.mp4',
      content: good.subarray(0, good.length - 512),
      record: { sizeBytes: good.length, sha256: sha256(good) },
    },
    {
      name: 'swapped.mp4',
      content: actualSwapped,
      record: { sizeBytes: actualSwapped.length, sha256: sha256(storedSwapped) },
    },
    { name: 'restore.mp4', content: null, record: { sizeBytes: 4096, sha256: 'd'.repeat(64) } },
  ];

  for (const [index, spec] of specs.entries()) {
    const relativePath = `inventory/${spec.name}`;
    if (spec.content) await writeMediaFile(t.mediaDir, relativePath, spec.content);
    const episode = ensureEpisode(dramaId, 1, index + 1);
    const id = insertMediaFile({
      dramaId,
      episodeId: episode.id,
      relativePath,
      sizeBytes: spec.record.sizeBytes,
      sha256: spec.record.sha256,
    });
    files.push({ id, path: relativePath });
  }
  return {
    t,
    dramaId,
    files,
    async close() {
      await t.close();
    },
  };
}

function verifyStateOf(mediaFileId: number): string | null {
  return (
    get<{ verify_state: string }>('SELECT verify_state FROM media_files WHERE id = ?', mediaFileId)
      ?.verify_state ?? null
  );
}

async function scan(t: TestApp, body: Record<string, unknown>): Promise<WireInventoryScanResult> {
  const response = await t.client.post('/api/library/verify', body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as WireInventoryScanResult;
}

async function problems(t: TestApp, query: string): Promise<{ status: number; body: ProblemPage }> {
  const response = await t.client.get(`/api/library/problems${query}`);
  return { status: response.status, body: response.body as ProblemPage };
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('四类结论：文件在 / 缺失 / 大小不符 / 哈希不符，并写回 verify_state', async () => {
  const scene = await createScene();
  try {
    // 默认不读内容：`swapped.mp4` 体积一致，所以这一轮只能是 ok。
    const statOnly = await scan(scene.t, { limit: 100 });
    assert.equal(statOnly.checked, 5);
    assert.equal(statOnly.ok, 2, JSON.stringify(statOnly));
    assert.equal(statOnly.missing, 2);
    assert.equal(statOnly.sizeMismatch, 1);
    assert.equal(statOnly.hashMismatch, 0);
    assert.equal(statOnly.hash, false);
    assert.equal(verifyStateOf(fileIdOf(scene, 'ok.mp4')), 'verified');
    assert.equal(verifyStateOf(fileIdOf(scene, 'gone.mp4')), 'missing');
    assert.equal(verifyStateOf(fileIdOf(scene, 'shrunk.mp4')), 'conflict');
    assert.equal(verifyStateOf(fileIdOf(scene, 'restore.mp4')), 'missing');

    // 哈希校验才看得见「同体积不同内容」。
    const hashed = await scan(scene.t, { limit: 100, hash: true });
    assert.equal(hashed.hash, true);
    assert.equal(hashed.limit, 20, 'hash 窗口被夹到 std::min(limit, INVENTORY_HASH_BUDGET)');
    assert.equal(hashed.checked, 5);
    assert.equal(hashed.hashMismatch, 1, JSON.stringify(hashed));
    assert.equal(verifyStateOf(fileIdOf(scene, 'swapped.mp4')), 'conflict');

    // 明细：只列问题行，带相对路径/剧/集，不带绝对路径。
    assert.equal(hashed.samples.length, 4, '四条问题行（2 缺失 + 1 大小 + 1 哈希）');
    assert.ok(hashed.samples.every((sample) => sample.relativePath.startsWith('inventory/')));
    assert.ok(hashed.samples.every((sample) => sample.dramaId === scene.dramaId));
    assert.ok(hashed.samples.every((sample) => sample.season === 1));
    assert.ok(hashed.samples.every((sample) => !('absolutePath' in sample)));
    const byName = new Map(
      hashed.samples.map((sample) => [sample.relativePath.split('/').pop(), sample.outcome]),
    );
    assert.equal(byName.get('gone.mp4'), 'missing');
    assert.equal(byName.get('restore.mp4'), 'missing');
    assert.equal(byName.get('shrunk.mp4'), 'size_mismatch');
    assert.equal(byName.get('swapped.mp4'), 'hash_mismatch');
  } finally {
    await scene.close();
  }
});

test('写回与 restored：缺失的文件放回后恢复 verified，且不重复计数', async () => {
  const scene = await createScene();
  try {
    const restoreId = fileIdOf(scene, 'restore.mp4');
    const first = await scan(scene.t, { limit: 100 });
    assert.equal(first.missing, 2);
    assert.equal(first.restored, 0);
    assert.equal(verifyStateOf(restoreId), 'missing');

    // 外部拷入的正是当初那份文件：大小与 sha256 都改回记录的期望值。
    const restored = Buffer.from('restored-episode-5');
    await writeMediaFile(scene.t.mediaDir, 'inventory/restore.mp4', restored);
    run(
      'UPDATE media_files SET size_bytes = ?, sha256 = ? WHERE id = ?',
      restored.length,
      sha256(restored),
      restoreId,
    );

    const second = await scan(scene.t, { limit: 100 });
    assert.equal(second.restored, 1, JSON.stringify(second));
    assert.equal(verifyStateOf(restoreId), 'verified');
    assert.equal(verifyStateOf(fileIdOf(scene, 'gone.mp4')), 'missing');

    // 再扫一遍：已经是 verified，不再计入 restored。
    const third = await scan(scene.t, { limit: 100 });
    assert.equal(third.restored, 0);
    assert.equal(third.ok, 3);
  } finally {
    await scene.close();
  }
});

test('hash=false 不读内容；hash=true 的每批窗口有上限，按 checked 推进 offset', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const created = await t.client.post('/api/dramas', {
      title: `${DRAMA_TITLE}（哈希）`,
      totalEpisodes: 30,
      status: 'watching',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: { id: number } }).drama.id;

    const content = makeMp4({ episode: 1, paddingBytes: 256 });
    // 30 条：文件都在、大小一致，但记录的 sha256 全是错的。
    for (let episode = 1; episode <= 30; episode += 1) {
      const relativePath = `hashonly/${episode}.mp4`;
      await writeMediaFile(t.mediaDir, relativePath, content);
      const row = ensureEpisode(dramaId, 1, episode);
      insertMediaFile({
        dramaId,
        episodeId: row.id,
        relativePath,
        sizeBytes: content.length,
        sha256: 'b'.repeat(64),
      });
    }

    const statOnly = await scan(t, { limit: 100 });
    assert.equal(statOnly.checked, 30);
    assert.equal(statOnly.ok, 30, '不看内容就不该有哈希结论');
    assert.equal(statOnly.hashMismatch, 0);

    const hashed = await scan(t, { limit: 100, hash: true });
    assert.equal(hashed.limit, 20, 'hash 窗口必须被夹到每批上限');
    assert.equal(hashed.checked, 20);
    assert.equal(hashed.hashMismatch, 20);

    // 客户端按 `checked` 推进 offset，即可接着扫下一批。
    const nextPage = await scan(t, { limit: 100, offset: hashed.checked, hash: true });
    assert.equal(nextPage.checked, 10);
    assert.equal(nextPage.hashMismatch, 10);
  } finally {
    await t.close();
  }
});

test('参数越界 400；未登录 401（两个接口都要求管理员会话）', async () => {
  const scene = await createScene();
  try {
    const zero = await scene.t.client.post('/api/library/verify', { limit: 0 });
    assert.equal(zero.status, 400, JSON.stringify(zero.body));
    const tooBig = await scene.t.client.post('/api/library/verify', { limit: 1001 });
    assert.equal(tooBig.status, 400);
    const badProblemsLimit = await scene.t.client.get('/api/library/problems?limit=0');
    assert.equal(badProblemsLimit.status, 400);
    const badType = await scene.t.client.get('/api/library/problems?type=rejected');
    assert.equal(badType.status, 400);
  } finally {
    await scene.close();
  }

  // 未初始化的实例：没有会话，两个接口都由全局守卫挡成 401。
  const anon = await createTestApp();
  try {
    const unauthorizedPost = await anon.client.post('/api/library/verify', { limit: 10 });
    assert.equal(unauthorizedPost.status, 401);
    const unauthorizedGet = await anon.client.get('/api/library/problems?type=missing');
    assert.equal(unauthorizedGet.status, 401);
  } finally {
    await anon.close();
  }
});

test('问题列表：按类型分页不重不漏，counts 与 total 精确', async () => {
  const scene = await createScene();
  try {
    // 一次盘点把 2 条标成 missing、1 条标成 conflict（大小不符）。
    await scan(scene.t, { limit: 100 });

    const first = await problems(scene.t, '?type=missing&limit=1&offset=0');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.counts.missing, 2);
    assert.equal(first.body.counts.size_mismatch, 1);
    assert.equal(first.body.counts.hash_mismatch, 0);
    assert.equal(first.body.total, 2);
    assert.equal(first.body.problems.length, 1);
    assert.equal(first.body.truncated, true);
    assert.equal(first.body.problems[0]?.outcome, 'missing');
    assert.equal(first.body.problems[0]?.verifyState, 'missing');
    assert.equal(first.body.problems[0]?.dramaTitle, DRAMA_TITLE);

    // 逐页走完：不重复、不遗漏、顺序即 id 升序。
    const walked: number[] = [];
    for (let offset = 0; ; offset += 1) {
      const page = await problems(scene.t, `?type=missing&limit=1&offset=${offset}`);
      assert.equal(page.status, 200);
      walked.push(...page.body.problems.map((problem) => problem.mediaFileId));
      if (!page.body.truncated) break;
      assert.ok(offset < 10, '翻页必须收敛');
    }
    assert.equal(new Set(walked).size, walked.length, '翻页不得重复');
    assert.equal(walked.length, first.body.total, '翻页不得漏行');
    assert.deepEqual(
      [...walked].sort((a, b) => a - b),
      walked,
      '翻页顺序必须是 id 升序',
    );

    const sizes = await problems(scene.t, '?type=size_mismatch&limit=10');
    assert.equal(sizes.body.total, 1);
    assert.equal(sizes.body.problems[0]?.outcome, 'size_mismatch');
    assert.equal(sizes.body.problems[0]?.verifyState, 'conflict');
    assert.equal(sizes.body.problems[0]?.relativePath, 'inventory/shrunk.mp4');
    assert.equal(sizes.body.problems[0]?.season, 1);
    assert.equal(sizes.body.problems[0]?.episode, 3);
    assert.equal(sizes.body.problems[0]?.dramaId, scene.dramaId);

    // 没做过哈希校验之前不该有哈希不符。
    const hashes = await problems(scene.t, '?type=hash_mismatch&limit=10');
    assert.equal(hashes.body.total, 0);
    // 哈希校验之后，`swapped.mp4` 归到哈希不符（体积一致，只能靠内容判断）。
    await scan(scene.t, { limit: 100, hash: true });
    const afterHash = await problems(scene.t, '?type=hash_mismatch&limit=10');
    assert.equal(afterHash.body.total, 1);
    assert.equal(afterHash.body.problems[0]?.relativePath, 'inventory/swapped.mp4');
    assert.equal(afterHash.body.problems[0]?.verifyState, 'conflict');
  } finally {
    await scene.close();
  }
});

test('汇总事件只记计数，不含路径明文', async () => {
  const scene = await createScene();
  try {
    await scan(scene.t, { limit: 100 });
    const rows = getDb()
      .prepare(
        "SELECT message, data_json FROM events WHERE category = 'storage' AND message LIKE '媒体库盘点%'",
      )
      .all() as { message: string; data_json: string }[];
    assert.ok(rows.length >= 1, '每次扫描写一条汇总事件');
    const latest = rows[rows.length - 1]!;
    assert.match(latest.message, /检查 5 个文件/);
    assert.match(latest.message, /缺失 2/);
    assert.ok(!latest.message.includes('inventory/'), '事件文案不得含路径');
    assert.ok(!latest.data_json.includes('inventory/'), '事件 data 不得含路径');
    assert.ok(latest.data_json.includes('"missing":2'), 'data 只带计数');
  } finally {
    await scene.close();
  }
});

/**
 * `conflict` 不是「可用」：盘点发现文件被截断/替换后，这个 unit 必须和 `missing`
 * 一样算作缺口 —— 否则坏文件仍会被算成「已入库/已收齐/已完结」。
 *
 * 判据的单一 owner 是 `units.usableMediaSql()`（`NOT IN ('missing','conflict')`），
 * 这里从四个对外面验证它：覆盖率、是否收齐、可下载判定、首页进度计数。
 */
test('conflict 与 missing 在可用性判据上等价；verified 不受影响', async () => {
  const scene = await createScene();
  try {
    await scan(scene.t, { limit: 100 });

    const verifiedId = fileIdOf(scene, 'ok.mp4');
    const missingId = fileIdOf(scene, 'gone.mp4');
    const conflictId = fileIdOf(scene, 'shrunk.mp4');
    assert.equal(verifyStateOf(verifiedId), 'verified');
    assert.equal(verifyStateOf(missingId), 'missing');
    assert.equal(verifyStateOf(conflictId), 'conflict', '大小不符必须落成 conflict');

    // 1) 覆盖率：stat 盘点后 `conflict` 的 shrunk.mp4 已不可用，只剩两条 verified
    //    （ok.mp4 + swapped.mp4 —— 后者要哈希校验才会变成 conflict）。
    const statCoverage = computeDramaCoverage(scene.dramaId);
    assert.equal(statCoverage.have, 2, JSON.stringify(statCoverage));
    assert.equal(statCoverage.completedAutoDetected, false, '有缺集时不能算完结');
    assert.deepEqual(
      statCoverage.missingEpisodes?.map((item) => item.episode),
      [2, 3, 5],
      'missing(2/5) 与 conflict(3) 都必须是缺口',
    );

    // 2) 是否收齐 / 3) 可下载判定（`alreadyHave` 就是两者共用的那一个事实）。
    const have = (episode: number): boolean =>
      alreadyHave({ dramaId: scene.dramaId, mediaType: 'tv', season: 1, episode });
    assert.equal(have(1), true, 'verified 行不受影响');
    assert.equal(have(2), false, 'missing 行不算有');
    assert.equal(have(3), false, 'conflict 行必须和 missing 一样不算有');

    // unit 视图同样把 conflict 段当作缺失段。
    const conflictUnit = unitState({ dramaId: scene.dramaId, season: 1, episode: 3 });
    const missingUnit = unitState({ dramaId: scene.dramaId, season: 1, episode: 2 });
    assert.deepEqual(conflictUnit.archived, []);
    assert.deepEqual(conflictUnit.missing, [1]);
    assert.deepEqual(conflictUnit.archived, missingUnit.archived);
    assert.deepEqual(conflictUnit.missing, missingUnit.missing);
    assert.equal(conflictUnit.owner, missingUnit.owner, '两者对「谁还要干活」的回答必须一致');

    // 4) 首页/进度计数：usable 口径只数到 2（`'all'` 才数 5，那是有意的历史口径）。
    const usable = progressOf([scene.dramaId]);
    assert.equal(usable.get(scene.dramaId)?.have, 2);
    const all = progressOf([scene.dramaId], { availability: 'all' });
    assert.equal(all.get(scene.dramaId)?.have, 5);

    // 5) 哈希校验后 swapped.mp4 也变成 conflict：覆盖率与判定同步下降，
    //    证明本条判据对「同体积不同内容」同样生效。
    await scan(scene.t, { limit: 100, hash: true });
    assert.equal(verifyStateOf(fileIdOf(scene, 'swapped.mp4')), 'conflict');
    const hashedCoverage = computeDramaCoverage(scene.dramaId);
    assert.equal(hashedCoverage.have, 1, JSON.stringify(hashedCoverage));
    assert.equal(have(4), false, 'hash_mismatch 的行同样不算有');
    const hashedProgress = progressOf([scene.dramaId]);
    assert.equal(hashedProgress.get(scene.dramaId)?.have, 1);

    // 状态本身不被降级：问题列表仍能凭 `conflict` 列出它。
    assert.equal(verifyStateOf(conflictId), 'conflict');
    const sizeProblems = await problems(scene.t, '?type=size_mismatch&limit=10');
    assert.equal(sizeProblems.body.total, 1);
  } finally {
    await scene.close();
  }
});

/**
 * `media-files.ts` is the single owner of the row × disk ladder, the
 * verify_state transitions and the vocabulary. These cases drive it through its
 * interface (not through the route) and pin the module boundary.
 */
test('media-files 接口：分类 ladder、审计迁移、flagged 分类与具名迁移', async () => {
  const scene = await createScene();
  try {
    const fresh = (name: string): MediaFileRow => {
      const row = get<MediaFileRow>('SELECT * FROM media_files WHERE id = ?', fileIdOf(scene, name));
      assert.ok(row, `${name} 的行必须在`);
      return row;
    };

    // 单一 ladder：存在 → 大小 → hash。
    assert.equal(await classifyMediaFile(fresh('ok.mp4'), { hash: false }), 'ok');
    assert.equal(await classifyMediaFile(fresh('gone.mp4')), 'missing');
    assert.equal(await classifyMediaFile(fresh('shrunk.mp4')), 'size_mismatch');
    assert.equal(await classifyMediaFile(fresh('swapped.mp4')), 'ok');
    assert.equal(await classifyMediaFile(fresh('swapped.mp4'), { hash: true }), 'hash_mismatch');

    // 审计迁移：missing → missing，verified 的健康行不动。
    const gone = await auditMediaFile(fresh('gone.mp4'));
    assert.deepEqual(
      {
        outcome: gone.outcome,
        verifyState: gone.verifyState,
        changed: gone.changed,
        restored: gone.restored,
      },
      { outcome: 'missing', verifyState: 'missing', changed: true, restored: false },
    );
    assert.equal(verifyStateOf(fileIdOf(scene, 'gone.mp4')), 'missing');
    assert.equal((await auditMediaFile(fresh('gone.mp4'))).changed, false, '同一结论不重复写');

    const healthy = await auditMediaFile(fresh('ok.mp4'));
    assert.equal(healthy.outcome, 'ok');
    assert.equal(healthy.verifyState, 'verified');
    assert.equal(healthy.changed, false);
    assert.equal(healthy.restored, false);

    // 大小不符 → conflict；同体积的 swapped 只有哈希审计才落 conflict。
    const shrunk = await auditMediaFile(fresh('shrunk.mp4'));
    assert.equal(shrunk.outcome, 'size_mismatch');
    assert.equal(shrunk.verifyState, 'conflict');
    assert.equal(shrunk.changed, true);
    assert.equal((await auditMediaFile(fresh('shrunk.mp4'))).changed, false);

    const swapped = await auditMediaFile(fresh('swapped.mp4'), { hash: true });
    assert.equal(swapped.outcome, 'hash_mismatch');
    assert.equal(swapped.verifyState, 'conflict');
    assert.equal(verifyStateOf(fileIdOf(scene, 'swapped.mp4')), 'conflict');

    // 文件放回记录一致 → verified + restored。
    const restoreId = fileIdOf(scene, 'restore.mp4');
    assert.equal((await auditMediaFile(fresh('restore.mp4'))).verifyState, 'missing');
    const restoredContent = Buffer.from('restored-episode-5');
    await writeMediaFile(scene.t.mediaDir, 'inventory/restore.mp4', restoredContent);
    run(
      'UPDATE media_files SET size_bytes = ?, sha256 = ? WHERE id = ?',
      restoredContent.length,
      sha256(restoredContent),
      restoreId,
    );
    const restored = await auditMediaFile(fresh('restore.mp4'));
    assert.equal(restored.outcome, 'ok');
    assert.equal(restored.verifyState, 'verified');
    assert.equal(restored.changed, true);
    assert.equal(restored.restored, true);
    assert.equal(verifyStateOf(restoreId), 'verified');

    // flagged 读取：flag 只是陈旧线索，结论来自磁盘。
    assert.deepEqual(await classifyFlaggedMediaFile(fresh('shrunk.mp4')), {
      outcome: 'size_mismatch',
      verifyState: 'conflict',
    });
    assert.deepEqual(await classifyFlaggedMediaFile(fresh('swapped.mp4')), {
      outcome: 'hash_mismatch',
      verifyState: 'conflict',
    });
    assert.deepEqual(await classifyFlaggedMediaFile(fresh('gone.mp4')), {
      outcome: 'missing',
      verifyState: 'missing',
    });
    // verified 的健康行（以及标记 missing 但文件大小已一致的陈旧行）不是问题。
    assert.equal(await classifyFlaggedMediaFile(fresh('ok.mp4')), null);
    assert.equal(markMediaFileMissing(restoreId), true);
    assert.equal(verifyStateOf(restoreId), 'missing');
    assert.equal(
      await classifyFlaggedMediaFile(fresh('restore.mp4')),
      null,
      '文件已在且大小一致，陈旧 missing 丢弃',
    );

    // 具名状态迁移。
    const goodId = fileIdOf(scene, 'ok.mp4');
    assert.equal(markMediaFileMissing(goodId), true);
    assert.equal(verifyStateOf(goodId), 'missing');
    assert.equal(markMediaFileMissingByPath('inventory/shrunk.mp4'), true);
    assert.equal(verifyStateOf(fileIdOf(scene, 'shrunk.mp4')), 'missing');
    assert.equal(markMediaFileMissingByPath('inventory/not-there.mp4'), false);

    // 词表只在 media-files：units 与问题查询都引用同一集合。
    assert.deepEqual([...UNUSABLE_VERIFY_STATES], ['missing', 'conflict']);
    assert.equal(unusableVerifyStatesSql('m'), "m.verify_state IN ('missing', 'conflict')");
    assert.equal(usableMediaSql('m'), "m.verify_state NOT IN ('missing', 'conflict')");
  } finally {
    await scene.close();
  }
});

test('结构守卫：inventory / reconcile 不再各自 stat 或写 verify_state 字面量', () => {
  const source = (name: string): string =>
    readFileSync(new URL(`../src/services/${name}`, import.meta.url), 'utf8');
  const inventory = source('inventory.ts');
  const reconcile = source('reconcile.ts');
  const mediaFiles = source('media-files.ts');
  assert.ok(!inventory.includes('node:fs/promises'), 'inventory 不再直接读磁盘');
  assert.ok(!inventory.includes('verify_state IN ('), 'inventory 不再复制不可用集合字面量');
  assert.ok(!inventory.includes('verify_state NOT IN ('), 'inventory 不再复制可用性字面量');
  assert.ok(!reconcile.includes("verify_state = '"), 'reconcile 的 verify_state 写走具名迁移');
  assert.ok(mediaFiles.includes("missing: 'missing'"), 'media-files 是 verify_state 词表 owner');
});

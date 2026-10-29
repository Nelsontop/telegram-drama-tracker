/**
 * task-16: "画质选项增加 4K".
 *
 * Contract: `4K` is an *input alias* only — the canonical stored value stays
 * `2160p`, so matcher / QQ / scheduler keep one vocabulary and no data migration
 * or matching fork is needed. This test covers:
 * - matcher.normalizeQuality accepts `4K`/`4k`/`2160p` (and full-width forms),
 * - subscription `qualityPref: '4K'` is stored/echoed as `2160p`,
 * - settings `qqDefaultQuality: '4K'` is stored/echoed as `2160p`,
 * - invalid values (`8k`, `4k2160`) are still rejected with 400.
 *
 * Run: node --test server/test/18-quality-4k.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  QUALITIES,
  matchMessage,
  normalizeQuality,
  parseQualities,
  parseQuality,
  type MatchContext,
  type Quality,
} from '../src/services/matcher.ts';
import type { DramaDTO, SubscriptionDTO } from '../src/services/catalog.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

function insertSource(channelKey = 'quality-channel'): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    channelKey,
    '画质测试频道',
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

async function createDrama(t: TestApp): Promise<DramaDTO> {
  const response = await t.client.post('/api/dramas', { title: '画质测试剧' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO }).drama;
}

async function saveQualityPref(
  t: TestApp,
  dramaId: number,
  sourceId: number,
  qualityPref: unknown,
): Promise<{ status: number; body: unknown }> {
  return t.client.put(`/api/dramas/${dramaId}/subscription`, {
    sourceId,
    include: [],
    exclude: [],
    qualityPref,
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: false,
  });
}

function storedQualityPref(dramaId: number): string | null {
  const row = get<{ quality_pref: string | null }>(
    'SELECT quality_pref FROM subscriptions WHERE drama_id = ?',
    dramaId,
  );
  return row?.quality_pref ?? null;
}

function storedQqDefaultQuality(): string | null {
  const row = get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = 'app'");
  if (!row) return null;
  const parsed = JSON.parse(row.value_json) as { qqDefaultQuality?: string };
  return parsed.qqDefaultQuality ?? null;
}

/* ------------------------------------------------------------------ */
/* matcher normalization                                              */
/* ------------------------------------------------------------------ */

test('matcher.normalizeQuality：4K/4k/2160p 统一为 2160p，非法值返回 null', () => {
  const accepted: [unknown, Quality][] = [
    ['4K', '2160p'],
    ['4k', '2160p'],
    ['2160p', '2160p'],
    [' 4k ', '2160p'],
    ['４Ｋ', '2160p'],
    ['4K ', '2160p'],
    ['1080p', '1080p'],
    ['720p', '720p'],
    ['480p', '480p'],
    ['１０８０Ｐ', '1080p'],
  ];
  for (const [input, expected] of accepted) {
    assert.equal(normalizeQuality(input), expected, `normalizeQuality(${String(input)})`);
  }

  const rejected: unknown[] = ['8k', '4k2160', '2160', '4Kp', '', '   ', null, 1080, {}];
  for (const input of rejected) {
    assert.equal(normalizeQuality(input), null, `normalizeQuality(${String(input)})`);
  }

  // 规范值集合不引入 '4k'，避免 matcher/QQ/调度分叉。
  assert.deepEqual(QUALITIES, ['2160p', '1080p', '720p', '480p']);
  assert.equal((QUALITIES as readonly string[]).includes('4k'), false);

  // 消息文本解析同样归一（既有行为，加锁防回归）。
  assert.deepEqual(parseQualities('画质 4K 原盘'), ['2160p']);
  assert.deepEqual(parseQualities('画质 ４Ｋ'), ['2160p']);
  assert.deepEqual(parseQualities('画质 2160p'), ['2160p']);
});

/* ------------------------------------------------------------------ */
/* subscription qualityPref                                           */
/* ------------------------------------------------------------------ */

test('订阅 qualityPref 接受 4K 别名并以 2160p 入库/回显', async () => {
  const t = await createAuthedApp();
  try {
    const sourceId = insertSource();
    const drama = await createDrama(t);

    for (const alias of ['4K', '4k', '2160p']) {
      const response = await saveQualityPref(t, drama.id, sourceId, alias);
      assert.equal(response.status, 200, `${alias}: ${JSON.stringify(response.body)}`);
      const subscription = (response.body as { subscription: SubscriptionDTO }).subscription;
      assert.equal(subscription.qualityPref, '2160p', `${alias} 必须回显规范值`);
      assert.equal(storedQualityPref(drama.id), '2160p', `${alias} 必须落库规范值`);
    }

    // 非法值 400，且不覆盖已有的规范值。
    for (const invalid of ['8k', '4k2160', '2160']) {
      const response = await saveQualityPref(t, drama.id, sourceId, invalid);
      assert.equal(response.status, 400, `${invalid} 应被拒绝`);
      assert.equal(storedQualityPref(drama.id), '2160p');
    }

    // 显式 null 表示清除画质偏好（仍然合法）。
    const cleared = await saveQualityPref(t, drama.id, sourceId, null);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body as { subscription: SubscriptionDTO }).subscription.qualityPref, null);
    assert.equal(storedQualityPref(drama.id), null);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* settings qqDefaultQuality                                          */
/* ------------------------------------------------------------------ */

test('设置 qqDefaultQuality 接受 4K 别名并以 2160p 入库/回显', async () => {
  const t = await createAuthedApp();
  try {
    for (const alias of ['4K', '4k']) {
      const response = await t.client.put('/api/settings', { qqDefaultQuality: alias });
      assert.equal(response.status, 200, `${alias}: ${JSON.stringify(response.body)}`);
      const body = response.body as { qqDefaultQuality?: string };
      assert.equal(body.qqDefaultQuality, '2160p', `${alias} 必须回显规范值`);
      assert.equal(storedQqDefaultQuality(), '2160p', `${alias} 必须落库规范值`);
    }

    // `defaultQuality` 是 /api/qq/config 的同义字段，这里同样接受别名。
    const aliasResponse = await t.client.put('/api/settings', { defaultQuality: '4K' });
    assert.equal(aliasResponse.status, 200, JSON.stringify(aliasResponse.body));
    assert.equal(storedQqDefaultQuality(), '2160p');

    // GET 也返回规范值。
    const settings = await t.client.get('/api/settings');
    assert.equal(settings.status, 200);
    assert.equal((settings.body as { qqDefaultQuality?: string }).qqDefaultQuality, '2160p');

    // 非法值 400，且不清空/污染已有设置。
    for (const invalid of ['8k', '4k2160']) {
      const response = await t.client.put('/api/settings', { qqDefaultQuality: invalid });
      assert.equal(response.status, 400, `${invalid} 应被拒绝`);
      assert.equal(storedQqDefaultQuality(), '2160p');
    }
    const nullResponse = await t.client.put('/api/settings', { qqDefaultQuality: null });
    assert.equal(nullResponse.status, 400, '显式 null 不是合法画质');
    assert.equal(storedQqDefaultQuality(), '2160p');
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 裸 #画质标签（无 p 后缀）                                          */
/* ------------------------------------------------------------------ */

test('matcher.parseQuality：识别 #1080/#720/#480/#2160 话题标签，且不误吃连续数字', () => {
  // 线上真实样本：source 1 的正文只带 `#1080`。
  const liveText = '《恋爱博士》第二集02 #1080 #恋爱博士 #韩剧';
  assert.equal(parseQuality(liveText), '1080p');
  assert.deepEqual(parseQualities(liveText), ['1080p']);

  assert.equal(parseQuality('第03集 #720'), '720p');
  assert.equal(parseQuality('第03集 #480'), '480p');
  assert.equal(parseQuality('第03集 #2160'), '2160p');
  assert.equal(parseQuality('第03集 #4K'), '2160p');

  // 只有带 `#` 的才当画质；裸数字（集号等）和更长的数字串都不是。
  assert.equal(parseQuality('第1080集'), null);
  assert.deepEqual(parseQualities('第1080集'), []);
  assert.equal(parseQuality('第01集 #10801'), null);
  assert.equal(parseQuality('第1080集 #1080'), '1080p');
});

test('matcher.matchMessage：#1080 低于 2160p 偏好时按降级规则 matched，而非 needs_review', () => {
  const context: MatchContext = {
    dramaTitle: '恋爱博士',
    aliases: [],
    rules: {
      include: [],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      totalEpisodes: null,
    },
    knownSeasons: [1],
    otherDramaTitles: [],
  };
  const message = {
    messageKey: 'live-1080',
    link: null,
    text: '《恋爱博士》第二集02 #1080 #恋爱博士 #韩剧',
    attachments: [],
  };
  const attachment = {
    attachmentKey: 'live-1080-a1',
    fileName: '恋爱博士-02.mp4',
    sizeBytes: 200 * 1024 * 1024,
  };

  const decision = matchMessage(context, message, attachment);
  assert.equal(decision.verdict, 'matched', JSON.stringify(decision));
  assert.equal(decision.quality, '1080p');
  assert.equal(decision.episodeNumber, 2);
  assert.match(decision.reason, /低于偏好 2160p，按降级顺序选用/);
  assert.doesNotMatch(decision.reason, /未标注画质/);
});

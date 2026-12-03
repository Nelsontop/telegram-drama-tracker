/**
 * QQ 出站文本日期中文化（`2026-11-26` → `2026年11月26日`）。
 *
 * 背景：QQ 客户端会把 ISO 日期识别成可点击的日期/链接。中文化放在 QQ 出站
 * 的唯一收口（`official.ts` 的 `reply` / `sendActive`），一次覆盖完成卡片、
 * 提示、日报以及 LLM 改写后的文本；`coverage.formatAirDateLabel` 与 wire DTO
 * 保持 ISO 形态（前端 `splitDateCellLabel` 依赖反解析）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { formatAirDateUnitLabel, humanizeDatesForClient } from '../src/lib/dates.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  processProgressEventForTests,
  resetProgressNotifierForTests,
} from '../src/services/qq/progress.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { dateEpisodeKey } from '../src/services/units.ts';
import {
  QQ_TOKEN_URL,
  createOfficialQqTransport,
  type QqFetch,
  type QqHttpResponse,
} from '../src/services/qq/official.ts';

/* ------------------------------------------------------------ pure function */

test('出站日期中文化：ISO 日期与「上/下」标签', () => {
  assert.equal(humanizeDatesForClient('2026-11-26'), '2026年11月26日');
  assert.equal(humanizeDatesForClient('2026-11-26 上'), '2026年11月26日 上');
  assert.equal(humanizeDatesForClient('2026-11-26 下'), '2026年11月26日 下');
  assert.equal(
    humanizeDatesForClient('📺 已入库 2026-11-26 上、2026-11-27'),
    '📺 已入库 2026年11月26日 上、2026年11月27日',
  );
  // 同一句里多期日期全部改写。
  assert.equal(
    humanizeDatesForClient('已经开始下载 2026-11-26 上 这 2 期'),
    '已经开始下载 2026年11月26日 上 这 2 期',
  );
  // 月/日去前导零。
  assert.equal(humanizeDatesForClient('2026-01-05'), '2026年1月5日');
  assert.equal(humanizeDatesForClient('2026-12-31'), '2026年12月31日');
  // 紧贴中文/数字边界的日期也能命中（lookbehind 只拒绝数字粘接）。
  assert.equal(humanizeDatesForClient('日期2026-11-26截止'), '日期2026年11月26日截止');
  assert.equal(humanizeDatesForClient('(2026-11-26)'), '(2026年11月26日)');
});

test('出站日期中文化：URL 片段原样保留', () => {
  assert.equal(
    humanizeDatesForClient('https://example.com/2026-11-26'),
    'https://example.com/2026-11-26',
  );
  assert.equal(
    humanizeDatesForClient('详情 http://nas.local:8080/d/2026-11-26?part=1 已入库 2026-11-26'),
    '详情 http://nas.local:8080/d/2026-11-26?part=1 已入库 2026年11月26日',
  );
  // 两个 URL 都要保护，中间的日期照常改写。
  assert.equal(
    humanizeDatesForClient('https://a.test/2026-11-26 2026-11-26 https://b.test/2026-11-27'),
    'https://a.test/2026-11-26 2026年11月26日 https://b.test/2026-11-27',
  );
  // URL 分支不得吞掉紧跟在中文标点后面的日期（曾把 `)。2026-11-27` 一起吞掉）。
  assert.equal(
    humanizeDatesForClient('链接：http://x/2026-11-26)。2026-11-27'),
    '链接：http://x/2026-11-26)。2026年11月27日',
  );
  assert.equal(
    humanizeDatesForClient('（详见 https://nas.local/d/2026-11-26）之后 2026-11-27 入库'),
    '（详见 https://nas.local/d/2026-11-26）之后 2026年11月27日 入库',
  );
  assert.equal(
    humanizeDatesForClient('见「https://nas.local/d/2026-11-26」，再补 2026-11-27、2026-11-28'),
    '见「https://nas.local/d/2026-11-26」，再补 2026年11月27日、2026年11月28日',
  );
  assert.equal(
    humanizeDatesForClient('<https://nas.local/d/2026-11-26> 2026-11-27'),
    '<https://nas.local/d/2026-11-26> 2026年11月27日',
  );
});

test('出站日期中文化：ISO datetime 保留时钟、丢掉 T/毫秒/Z', () => {
  assert.equal(humanizeDatesForClient('2026-11-26T10:00'), '2026年11月26日 10:00');
  assert.equal(humanizeDatesForClient('2026-11-26T10:00:05'), '2026年11月26日 10:00:05');
  assert.equal(humanizeDatesForClient('2026-11-26T10:00Z'), '2026年11月26日 10:00');
  assert.equal(humanizeDatesForClient('2026-12-03T02:01:05.123Z'), '2026年12月3日 02:01:05');
  // 空格分隔的写法同样处理。
  assert.equal(humanizeDatesForClient('2026-11-26 10:00'), '2026年11月26日 10:00');
  assert.equal(humanizeDatesForClient('2026-11-26 10:00:05.123Z'), '2026年11月26日 10:00:05');
  // 嵌在一句话里（`routes/qq.ts` 的默认测试消息形态）。
  assert.equal(
    humanizeDatesForClient('🤖 QQ 已连接，默认测试消息 2026-12-03T02:01:05.123Z 已发送'),
    '🤖 QQ 已连接，默认测试消息 2026年12月3日 02:01:05 已发送',
  );
  // 纯日期 + 上/下 的行为不变。
  assert.equal(humanizeDatesForClient('2026-11-26 上'), '2026年11月26日 上');
  assert.equal(humanizeDatesForClient('2026-11-26 下 已入库'), '2026年11月26日 下 已入库');
  // 非法月/日仍原样返回，即使带着时钟。
  assert.equal(humanizeDatesForClient('2026-13-01T10:00'), '2026-13-01T10:00');
  assert.equal(humanizeDatesForClient('2026-11-32T10:00Z'), '2026-11-32T10:00Z');
  // URL 里的 datetime 不被动。
  assert.equal(
    humanizeDatesForClient('https://a.test/e/2026-12-03T02:01:05.123Z'),
    'https://a.test/e/2026-12-03T02:01:05.123Z',
  );
});

test('出站日期中文化：非法月/日原样返回', () => {
  assert.equal(humanizeDatesForClient('2026-13-01'), '2026-13-01');
  assert.equal(humanizeDatesForClient('2026-00-10'), '2026-00-10');
  assert.equal(humanizeDatesForClient('2026-11-00'), '2026-11-00');
  assert.equal(humanizeDatesForClient('2026-11-32'), '2026-11-32');
  // 一段文本里只有非法日期时不改写任何东西。
  assert.equal(humanizeDatesForClient('2026-13-01 与 2026-11-26'), '2026-13-01 与 2026年11月26日');
});

test('出站日期中文化：不误伤集数/分辨率/裸数字串', () => {
  for (const untouched of [
    'S01E02',
    '1080p',
    '2160p HEVC',
    '20261126',
    '2026-11-2',
    '1-2',
    '1920x1080',
    '第 2026-11 期',
    'QA-2026 集',
    '92026-11-26',
  ]) {
    assert.equal(humanizeDatesForClient(untouched), untouched, `不应改写：${untouched}`);
  }
});

test('出站日期中文化：幂等且无连字符快速返回', () => {
  const once = humanizeDatesForClient('2026-11-26 上');
  assert.equal(once, '2026年11月26日 上');
  assert.equal(humanizeDatesForClient(once), once);
  // datetime 中文化之后再跑一遍仍逐字节不变（输出里已含空格，不能再被拆开）。
  for (const raw of [
    '2026-11-26T10:00',
    '2026-12-03T02:01:05.123Z',
    '链接：http://x/2026-11-26)。2026-11-27',
    '已经开始下载 2026-11-26 上 这 N 期',
  ]) {
    const humanized = humanizeDatesForClient(raw);
    assert.equal(humanizeDatesForClient(humanized), humanized, `二次中文化必须稳定：${raw}`);
    assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(humanized), `不得残留 ISO datetime：${humanized}`);
  }
  // 已经是中文日期（无连字符）时逐字节不变。
  for (const already of [
    '2026年11月26日',
    '2026年11月26日 上',
    '2026年12月3日 02:01:05',
    '',
    '没有任何日期',
    'S01E01 已入库',
  ]) {
    assert.equal(humanizeDatesForClient(already), already);
  }
});

/* ------------------------------------------------- date-unit (期) labels */

/**
 * date 模式综艺的期号是合成 key（`202612032` = `2026-12-03` 下半期），QQ 客户端
 * 还会把它识别成可点击链接。期标签必须走 `formatAirDateUnitLabel`，绝不外泄 key。
 */
test('期标签：日期 + 上/下，非法输入返回 null', () => {
  assert.equal(formatAirDateUnitLabel('2026-12-03', 2), '2026年12月3日（下）');
  assert.equal(formatAirDateUnitLabel('2026-12-03', 1), '2026年12月3日（上）');
  // 无 part（整期）只留日期；非 1/2 的 part 同样按整期处理。
  assert.equal(formatAirDateUnitLabel('2026-12-03', null), '2026年12月3日');
  assert.equal(formatAirDateUnitLabel('2026-12-03', undefined), '2026年12月3日');
  assert.equal(formatAirDateUnitLabel('2026-12-03', 0), '2026年12月3日');
  assert.equal(formatAirDateUnitLabel('2026-12-03', 3), '2026年12月3日');
  // 去前导零与首尾空白。
  assert.equal(formatAirDateUnitLabel(' 2026-01-05 ', 1), '2026年1月5日（上）');
  // 空值 / 非法日期 / 不完整的 YYYY-MM-DD 都不产出标签。
  for (const bad of [null, undefined, '', '   ', '2026-12', '2026/12/03', '20261203', 'abc']) {
    assert.equal(formatAirDateUnitLabel(bad, 1), null, `应返回 null：${String(bad)}`);
  }
  assert.equal(formatAirDateUnitLabel('2026-13-01', 1), null);
  assert.equal(formatAirDateUnitLabel('2026-02-30', 1), null);
  assert.equal(formatAirDateUnitLabel('2026-12-03T02:01:05Z', 2), null);
  // 结果已中文化，出站层再跑一遍 humanize 不得改变它（幂等）。
  for (const part of [1, 2, null]) {
    const label = formatAirDateUnitLabel('2026-12-03', part) as string;
    assert.equal(humanizeDatesForClient(label), label);
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(label), `不得残留 ISO 日期：${label}`);
  }
});

/* ------------------------------------------------------- transport choke point */

function jsonResponse(status: number, payload: unknown): QqHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

interface FakeApi {
  fetchImpl: QqFetch;
  sends: { url: string; body: Record<string, unknown> }[];
}

/** 只 mock fetch：token 与群消息都由内存响应，绝不触达真实 QQ 网络。 */
function createFakeApi(): FakeApi {
  const sends: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: QqFetch = async (url, init) => {
    if (url === QQ_TOKEN_URL) {
      return jsonResponse(200, { access_token: 'access-1', expires_in: 7200 });
    }
    const body =
      init?.body && init.body !== ''
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    sends.push({ url, body });
    return jsonResponse(200, { id: `sent-${sends.length}` });
  };
  return { fetchImpl, sends };
}

test('transport：reply 与 sendActive 的实际请求体日期已中文化', async () => {
  const api = createFakeApi();
  const transport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: api.fetchImpl,
    autoReconnect: false,
  });

  const passive = await transport.reply(
    { groupOpenId: 'group-1', messageId: 'msg-1' },
    '📺 已入库 2026-11-26 上',
  );
  assert.equal(passive.ok, true);
  assert.equal(passive.passive, true);

  const active = await transport.sendActive('group-1', '已经开始下载 2026-11-26 上 这 N 期');
  assert.equal(active.ok, true);
  assert.equal(active.passive, false);

  // routes/qq.ts 的默认测试消息就是 nowIso() 完整时间戳，必须整段中文化。
  const smoke = await transport.sendActive('group-1', '默认测试消息 2026-12-03T02:01:05.123Z');
  assert.equal(smoke.ok, true);

  assert.equal(api.sends.length, 3);

  const passiveBody = api.sends[0]?.body ?? {};
  assert.equal(passiveBody.content, '📺 已入库 2026年11月26日 上');
  assert.equal(passiveBody.msg_type, 0);
  assert.equal(passiveBody.msg_id, 'msg-1');
  assert.equal(passiveBody.msg_seq, 1);

  const activeBody = api.sends[1]?.body ?? {};
  assert.equal(activeBody.content, '已经开始下载 2026年11月26日 上 这 N 期');
  assert.deepEqual(activeBody, {
    content: '已经开始下载 2026年11月26日 上 这 N 期',
    msg_type: 0,
  });

  const smokeBody = api.sends[2]?.body ?? {};
  assert.equal(smokeBody.content, '默认测试消息 2026年12月3日 02:01:05');

  for (const send of api.sends) {
    const content = String(send.body.content ?? '');
    assert.ok(!content.includes('2026-11-26'), `请求体不得残留 ISO 日期：${content}`);
    assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(content), `请求体不得残留 ISO datetime：${content}`);
    assert.ok(!content.includes('2026年11月26日T'), `不得出现半截中文化：${content}`);
  }
  assert.match(String(api.sends[0]?.body.content ?? ''), /2026年11月26日/);
  assert.match(String(api.sends[2]?.body.content ?? ''), /2026年12月3日 02:01:05$/);
  // 出站路径不会向 URL 里塞消息内容。
  for (const send of api.sends) {
    assert.match(send.url, /\/v2\/groups\/group-1\/messages$/);
  }

  await transport.stop();
});

test('transport：先中文化再截断（长度上限作用于中文化后的文本）', async () => {
  const api = createFakeApi();
  const transport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'super-secret-value',
    fetchImpl: api.fetchImpl,
    autoReconnect: false,
    maxTextLength: 11,
  });

  const result = await transport.sendActive('group-1', '2026-11-26 上');
  assert.equal(result.ok, true);

  const content = String(api.sends[0]?.body.content ?? '');
  // 若先截断后中文化，会得到 12 字的 `2026年11月26日…`（超出上限）。
  assert.equal(content, '2026年11月26…');
  assert.ok(content.length <= 11, `截断必须发生在中文化之后，实际长度 ${content.length}`);
  assert.ok(!content.includes('-'));

  await transport.stop();
});

/* -------------------------------------------- progress milestone (期 / 集) */

interface ActiveSent {
  groupOpenId: string;
  text: string;
}

/** 脚本化 transport：里程碑只落内存，绝不触达真实 QQ 网络。 */
function createMilestoneTransport(): QqTransport & { sent: ActiveSent[] } {
  const sent: ActiveSent[] = [];
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    async start() {
      /* fake */
    },
    async stop() {
      /* fake */
    },
    status() {
      return status;
    },
    onMessage() {
      return () => undefined;
    },
    async reply(): Promise<QqSendResult> {
      return { ok: true, messageId: 'fake-passive', passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface MilestoneCase {
  title: string;
  mediaType: string;
  varietyFormat: string | null;
  episodeNumber: number;
  airDate: string | null;
  part: number | null;
}

/**
 * 跑一次 completed 里程碑，返回实际推送文本。
 *
 * `total_episodes` 固定写 24：`variety_format` 为 NULL 时 coverage 会退回「集」模式，
 * 合成键 `202612032` 会把已播边界推到 2 亿，缺集区间循环会失控（既有缺口，见回报）。
 * 有了总集数，边界被 `min(total, aired)` 夹住，路径与线上报障时一致。
 */
async function milestoneTextFor(input: MilestoneCase): Promise<string> {
  const scene = await createTestApp({ initialized: true });
  updateSettings({ qqNotifyEnabled: true });
  const fake = createMilestoneTransport();
  resetProgressNotifierForTests();
  setQqTransportForTests(fake);
  try {
    const stamp = nowIso();
    run(
      `INSERT INTO dramas (title, status, media_type, variety_format, total_episodes,
                          created_at, updated_at)
       VALUES (?, 'watching', ?, ?, 24, ?, ?)`,
      input.title,
      input.mediaType,
      input.varietyFormat,
      stamp,
      stamp,
    );
    const drama = get<{ id: number }>('SELECT id FROM dramas ORDER BY id DESC LIMIT 1');
    assert.ok(drama, 'drama row must exist');
    const episode = ensureEpisode(drama.id, 1, input.episodeNumber, input.airDate, input.part);

    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
       VALUES ('official', 'group-milestone', ?, 'member-1', 'member', ?, 'want', '{}', 'done',
               ?, NULL, NULL, 0, ?, ?)`,
      `msg-${input.title}`,
      `想看 ${input.title}`,
      drama.id,
      stamp,
      stamp,
    );
    const taskId = run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, episode_id, target_path, state, attempts,
          max_attempts, created_at, updated_at)
       VALUES (?, 'download', ?, ?, 'media/milestone.mp4', 'completed', 0, 3, ?, ?)`,
      `key-${input.title}`,
      drama.id,
      episode.id,
      stamp,
      stamp,
    ).lastInsertRowid;

    await processProgressEventForTests({
      id: 0,
      createdAt: stamp,
      severity: 'info',
      category: 'task',
      refType: 'task',
      refId: String(taskId),
      message: `task ${taskId} -> completed`,
      data: { from: 'downloading', to: 'completed' },
    });

    assert.equal(fake.sent.length, 1, JSON.stringify(fake.sent));
    assert.equal(fake.sent[0]?.groupOpenId, 'group-milestone');
    const text = fake.sent[0]?.text ?? '';
    const audit = get<{ text: string; ok: number }>(
      "SELECT text, ok FROM qq_replies WHERE kind = 'active' ORDER BY id DESC LIMIT 1",
    );
    assert.equal(audit?.text, text, '审计文本与发送文本一致');
    assert.equal(audit?.ok, 1);
    return text;
  } finally {
    resetProgressNotifierForTests();
    resetQqTransportForTests();
    await scene.close();
  }
}

/**
 * 线上问题：date 模式综艺入库推送成了 `✅ 《后会友期》第 202612032 集已入库` ——
 * 期号是合成 key、还带「集」字，QQ 客户端把它识别成可点击链接。这里锁住进度
 * 里程碑的文案：只有 `2026年12月3日（下）`，没有 key、没有「集」。
 */
test('progress 里程碑：date 模式综艺报「日期（下）」，不泄漏合成集号', async () => {
  const syntheticKey = dateEpisodeKey('2026-12-03', 2);
  assert.equal(syntheticKey, 202612032);
  const text = await milestoneTextFor({
    title: '后会友期',
    mediaType: 'variety',
    varietyFormat: 'date',
    episodeNumber: syntheticKey,
    airDate: '2026-12-03',
    part: 2,
  });
  assert.equal(text, '✅ 《后会友期》2026年12月3日（下）已入库');
  assert.ok(!text.includes('202612032'), `不得出现合成集号：${text}`);
  assert.ok(!text.includes('集'), `date 模式综艺按「期」称呼：${text}`);
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), `不得出现 ISO 日期：${text}`);
});

/**
 * 残风险 D：网页确认日期候选时 `confirmCandidate` 只判 `media_type`，不写
 * `variety_format`；`scan-run` 也只在首个 matched 候选时 CAS 写它。于是
 * `variety_format` 为 NULL 的综艺仍带合成键 —— 门控必须落在数值本身。
 */
test('progress 里程碑：variety_format 为 NULL 的综艺仍按日期报期号', async () => {
  const syntheticKey = dateEpisodeKey('2026-12-03', 2);
  const text = await milestoneTextFor({
    title: 'D未判定综艺',
    mediaType: 'variety',
    varietyFormat: null,
    episodeNumber: syntheticKey,
    airDate: '2026-12-03',
    part: 2,
  });
  assert.equal(text, '✅ 《D未判定综艺》2026年12月3日（下）已入库');
  assert.ok(!text.includes('202612032'), `不得出现合成集号：${text}`);
  assert.ok(!text.includes('集'), `综艺期不适合用「集」：${text}`);
});

test('progress 里程碑：合成键没有 air_date → 「该期」兜底，仍不泄漏 key', async () => {
  const syntheticKey = dateEpisodeKey('2026-12-03', 2);
  const text = await milestoneTextFor({
    title: '无日期综艺',
    mediaType: 'variety',
    varietyFormat: null,
    episodeNumber: syntheticKey,
    airDate: null,
    part: null,
  });
  assert.equal(text, '✅ 《无日期综艺》该期已入库');
  assert.ok(!text.includes('202612032'), `不得出现合成集号：${text}`);
});

test('progress 里程碑：真实 tv 集号仍是「第 N 集」（放宽不误伤）', async () => {
  const text = await milestoneTextFor({
    title: '普通剧',
    mediaType: 'tv',
    varietyFormat: null,
    episodeNumber: 3,
    airDate: null,
    part: null,
  });
  assert.equal(text, '✅ 《普通剧》第 3 集已入库');
});

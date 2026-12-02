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
import { humanizeDatesForClient } from '../src/lib/dates.ts';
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

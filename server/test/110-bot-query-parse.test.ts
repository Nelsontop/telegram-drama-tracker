/**
 * feat-12-05-bot-query S2 — 回复解析与错误映射（纯单元测试）。
 *
 * 文案 fixture 全部取自真实探针记录
 * `artifacts/feasibility/youxiu-bot/20261205T031401Z/`：
 *   - 第 2 页文本逐字来自 `14-reply-detail.json`（401 字符、21 个
 *     `messageEntityTextUrl`，其中第 1 个是广告），实体 offset 用它算出的
 *     24/42/60…，第一个结果实体 offset=24 是对记录的回归断言；
 *   - 第 1 页按 `20-query-search.json` 的实录行（12 条 Doctor X 结果）拼装；
 *   - 资源正文逐字来自 `21-token-result.json`。
 *
 * 这里只测纯函数，不碰浏览器/数据库。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdapterError,
  type BotButton,
  type BotEntity,
  type BotMessage,
} from '../src/adapters/types.ts';
import {
  DEFAULT_BOT_TITLE_BLACKLIST,
  botStartToken,
  isBotResourceToken,
  parseBotCaption,
  parseBotResultLine,
  parseBotResults,
  toBotQueryError,
} from '../src/services/bot-query.ts';

/* ------------------------------------------------------------------ fixtures */

/** `14-reply-detail.json` 的 `text` 逐字拷贝（第 2/50 页）。 */
const PAGE2_TEXT = `[广告]💎8GCOM新人注册送38U

21 尚公主 21 2026 中国
22 尚公主 22 2026 中国
23 尚公主 23 2026 中国
24 尚公主 24 2026 中国
25 尚公主 25 2026 中国
26 尚公主 26 2026 中国
27 尚公主 27 2026 中国
28 尚公主 28 2026 中国
29 尚公主 29 2026 中国
30 尚公主 30 2026 中国
31 尚公主 31 2026 中国
32 尚公主 32 2026 中国
33 尚公主 33 2026 中国
34 尚公主 34 2026 中国
35 尚公主 35 2026 中国
36 尚公主 36 2026 中国
37 尚公主 37 2026 中国
38 尚公主 38 2026 中国
39 尚公主 39 2026 中国
40 尚公主 40 2026 中国

第 2/50 页·影片 1000+ 部`;

/** `20-query-search.json` 的实录行（第 1/21 页·影片 404 部，12 条命中）。 */
const PAGE1_LINES = Array.from({ length: 12 }, (_, index) => {
  const no = String(index + 1).padStart(2, '0');
  return `${no} Doctor X：白色黑手党时代 ${no} 2026 韩国`;
});
const PAGE1_TEXT = `[广告]G7com🏆放心赢6

${PAGE1_LINES.join('\n')}

第 1/21 页·影片 404 部`;

/** `21-token-result.json` 的正文逐字拷贝（含 `【导演: 李正林】` 与话题尾巴）。 */
const RESOURCE_CAPTION = `片名：Doctor X：白色黑手党时代 01
又名：닥터X: 하얀 마피아의 시대 / Doctor X: Age of the White Mafia / 医生X：白色黑手党时代 / X医生：外科医生大门未知子(韩版) / DoctorX:하얀 마피아의 시대
地区：韩国
首映：2026-10-09(韩国)
主演：金智媛 / 李姃垠 / 孙贤周 / 金宇锡 / 李真熙 / 金永敏 【导演: 李正林】
类型：剧情
简介：在一间充斥着自负与腐败的医院里，一名神秘却医术高超的外科医生现身。她不顾重重阻挠，接手一个又一个看似无解的病例。该剧改编自日本电视剧《X医生：外科医生大门未知子》。
#DoctorX #白色黑手党时代 #医生X #X医生 #电视剧 #韩剧 #金智媛
🔍站内搜索： @movies_metamm`;

const BUTTONS: BotButton[] = [
  { text: '上一页', type: 'keyboardInlineButton', url: null, data: null },
  { text: '下一页', type: 'keyboardInlineButton', url: null, data: null },
  { text: '💎8GCOM新人注册送38U', type: 'keyboardInlineButton', url: null, data: null },
];

function entityAt(text: string, anchor: string, url: string): BotEntity {
  const offset = text.indexOf(anchor);
  assert.ok(offset >= 0, `fixture anchor not found: ${anchor}`);
  return { kind: 'messageEntityTextUrl', offset, length: anchor.length, url };
}

function token(seed: number): string {
  return `tok${String(seed).padStart(5, '0')}${'x'.repeat(24)}`;
}

function startUrl(seed: number): string {
  return `https://t.me/Youxiu_bot?start=${token(seed)}`;
}

function message(text: string, entities: BotEntity[], buttons: BotButton[] = []): BotMessage {
  return { mid: 2472, date: 1796443233, out: false, text, entities, buttons, media: null };
}

/** 第 2 页实体：广告（offset 4/长度 15，实录）+ 20 条结果。 */
function page2Entities(): BotEntity[] {
  const entities: BotEntity[] = [
    { kind: 'messageEntityTextUrl', offset: 4, length: 15, url: 'https://8gtg.vip/p9o8' },
  ];
  for (let episode = 21; episode <= 40; episode += 1) {
    entities.push(entityAt(PAGE2_TEXT, `尚公主 ${episode}`, startUrl(episode)));
  }
  return entities;
}

/* -------------------------------------------------------------- 解析：分页 */

test('解析第 2/50 页（真实文本逐字）：20 条、页码/页脚、首末条字段', () => {
  const parsed = parseBotResults(message(PAGE2_TEXT, page2Entities(), BUTTONS));
  assert.equal(parsed.page, 2);
  assert.equal(parsed.totalPages, 50);
  assert.equal(parsed.totalCount, 1000, '`1000+` 取数字部分');
  assert.equal(parsed.results.length, 20, '广告实体不计入结果');
  assert.deepEqual(parsed.results[0], {
    index: 21,
    title: '尚公主',
    episode: 21,
    year: 2026,
    region: '中国',
    token: token(21),
  });
  assert.deepEqual(parsed.results[19], {
    index: 40,
    title: '尚公主',
    episode: 40,
    year: 2026,
    region: '中国',
    token: token(40),
  });
  // 实录 offset 回归：第一个结果实体的可见锚点从 24 开始、长 6（`尚公主 21`）。
  const firstResultEntity = page2Entities()[1]!;
  assert.equal(firstResultEntity.offset, 24);
  assert.equal(firstResultEntity.length, 6);
  assert.equal(PAGE2_TEXT.slice(24, 30), '尚公主 21');
  assert.equal(PAGE2_TEXT.length, 401);
});

test('解析第 1/21 页（12 条命中）：广告首行与广告实体被丢弃', () => {
  const entities: BotEntity[] = [
    { kind: 'messageEntityTextUrl', offset: 4, length: 17, url: 'https://www.6g603.com/?cid=1' },
    ...PAGE1_LINES.map((_, index) =>
      entityAt(
        PAGE1_TEXT,
        `Doctor X：白色黑手党时代 ${String(index + 1).padStart(2, '0')}`,
        startUrl(100 + index),
      ),
    ),
  ];
  const parsed = parseBotResults(message(PAGE1_TEXT, entities));
  assert.equal(parsed.page, 1);
  assert.equal(parsed.totalPages, 21);
  assert.equal(parsed.totalCount, 404);
  assert.equal(parsed.results.length, 12);
  assert.deepEqual(
    parsed.results.map((entry) => entry.index),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  );
  assert.equal(parsed.results[0]!.title, 'Doctor X：白色黑手党时代');
  assert.equal(parsed.results[0]!.episode, 1);
  assert.equal(parsed.results[0]!.region, '韩国');
  assert.ok(
    parsed.results.every((entry) => entry.token.startsWith('tok')),
    '每个条目一个独立 token',
  );
});

test('无页脚时退化为 1 页 / 结果为总数，不抛错', () => {
  const text = '01 尚公主 01 2026 中国';
  const parsed = parseBotResults(message(text, [entityAt(text, '尚公主 01', startUrl(1))]));
  assert.equal(parsed.page, 1);
  assert.equal(parsed.totalPages, 1);
  assert.equal(parsed.totalCount, 1);
  assert.equal(parsed.results.length, 1);
});

/* ------------------------------------------------------------ 解析：行格式 */

test('末三段解析：语种位置不是数字时并入片名、集数为 null', () => {
  const entry = parseBotResultLine('42 崖上的波妞 日语 2020 日本', 'abcdefgh');
  assert.deepEqual(entry, {
    index: 42,
    title: '崖上的波妞 日语',
    episode: null,
    year: 2020,
    region: '日本',
    token: 'abcdefgh',
  });
  // `53 大巴上的女孩 01 字幕组 2024 美国` —— 倒数第三段是「字幕组」，同样并回标题。
  assert.deepEqual(parseBotResultLine('53 大巴上的女孩 01 字幕组 2024 美国', 'abcdefgh'), {
    index: 53,
    title: '大巴上的女孩 01 字幕组',
    episode: null,
    year: 2024,
    region: '美国',
    token: 'abcdefgh',
  });
});

test('无法解析的行一律丢弃：缺年份 / 缺序号 / 空标题', () => {
  assert.equal(parseBotResultLine('尚公主 01 2026 中国', 'abcdefgh'), null);
  assert.equal(parseBotResultLine('01 尚公主 01 26 中国', 'abcdefgh'), null);
  assert.equal(parseBotResultLine('01 01 2026 中国', 'abcdefgh'), null);
  assert.equal(parseBotResultLine('', 'abcdefgh'), null);
});

/* ---------------------------------------------------------------- 黑名单 */

test('成人条目命中默认黑名单被丢弃（实体本身带有效 token）', () => {
  const text = `[广告]🦄白马庄园大额无忧10

41 【JAV 日本】禁断の果実 2024 日本
42 尚公主 42 2026 中国

第 3/50 页·影片 1000+ 部`;
  const entities = [
    entityAt(text, '【JAV 日本】禁断の果実', startUrl(41)),
    entityAt(text, '尚公主 42', startUrl(42)),
  ];
  const parsed = parseBotResults(message(text, entities));
  assert.deepEqual(
    parsed.results.map((entry) => entry.index),
    [42],
    '成人条目即使有合法 token 也不能进结果',
  );
  assert.ok(DEFAULT_BOT_TITLE_BLACKLIST.includes('JAV'));
});

test('黑名单可配置：自定义词命中即丢弃', () => {
  const text = '01 尚公主 01 2026 中国';
  const entities = [entityAt(text, '尚公主 01', startUrl(1))];
  assert.equal(parseBotResults(message(text, entities)).results.length, 1);
  assert.equal(
    parseBotResults(message(text, entities), { blacklist: ['尚公主'] }).results.length,
    0,
  );
});

/* ------------------------------------------------------------ 白名单实体 */

test('只认 t.me/<bot>?start= 实体：外链、频道链接、无 start 一律忽略', () => {
  const text = '01 尚公主 01 2026 中国';
  const entities: BotEntity[] = [
    { kind: 'messageEntityTextUrl', offset: 0, length: 2, url: 'https://8gtg.vip/p9o8' },
    { kind: 'messageEntityTextUrl', offset: 0, length: 2, url: 'https://t.me/Macau_movie' },
    { kind: 'messageEntityTextUrl', offset: 0, length: 2, url: 'https://t.me/Youxiu_bot' },
    { kind: 'messageEntityTextUrl', offset: 0, length: 2, url: 'https://t.me/Other_bot?start=abcdefgh' },
    { kind: 'messageEntityMention', offset: 3, length: 3, url: null },
    {
      kind: 'messageEntityTextUrl',
      offset: 3,
      length: 3,
      url: 'https://t.me/Youxiu_bot?start=abcdefgh',
    },
  ];
  const parsed = parseBotResults(message(text, entities));
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.results[0]!.token, 'abcdefgh');
});

test('botStartToken：域名/路径/token 形状严格校验', () => {
  assert.equal(botStartToken('https://t.me/Youxiu_bot?start=abcd1234'), 'abcd1234');
  assert.equal(botStartToken('https://telegram.me/youxiu_bot?start=abcd-1234'), 'abcd-1234');
  assert.equal(botStartToken('https://t.me/Youxiu_bot?start=ab'), null, 'token 太短');
  assert.equal(botStartToken('https://t.me/Youxiu_bot?start=abcd1234', 'Other_bot'), null);
  assert.equal(botStartToken('https://t.me/Youxiu_bot?ref=abcd1234'), null);
  assert.equal(botStartToken('https://evil.example/Youxiu_bot?start=abcd1234'), null);
  assert.equal(botStartToken('not a url'), null);
  assert.equal(botStartToken(null), null);
});

test('isBotResourceToken：token 形状的唯一校验入口（首尾空白归一、4–128 位）', () => {
  assert.equal(isBotResourceToken('abcd1234'), true);
  assert.equal(isBotResourceToken('abcd-1234'), true);
  assert.equal(isBotResourceToken('ab_cd'), true);
  assert.equal(isBotResourceToken('a'.repeat(128)), true);
  assert.equal(isBotResourceToken('abcdefgh'.padEnd(129, 'a')), false, '超过 128 位');
  assert.equal(isBotResourceToken('abc'), false, '不足 4 位');
  assert.equal(isBotResourceToken('ab cd'), false, '空格不属于 token 字符集');
  assert.equal(isBotResourceToken('abcd/efg'), false, '斜杠不属于 token 字符集');
  assert.equal(isBotResourceToken('  abcd1234  '), true, '调用方传入原始值时忽略首尾空白');
  assert.equal(isBotResourceToken(''), false);
  assert.equal(isBotResourceToken(null), false);
  assert.equal(isBotResourceToken(42), false, '非字符串一律不合法');
});

/* ---------------------------------------------------------------- 正文解析 */

test('资源正文逐字解析：片名去集数、又名/地区/首映/主演/导演/类型/简介', () => {
  const parsed = parseBotCaption(RESOURCE_CAPTION);
  assert.equal(parsed.rawTitle, 'Doctor X：白色黑手党时代 01');
  assert.equal(parsed.title, 'Doctor X：白色黑手党时代');
  assert.equal(parsed.episode, 1);
  assert.equal(parsed.year, 2026);
  assert.equal(parsed.region, '韩国');
  assert.equal(parsed.premiere, '2026-10-09(韩国)');
  assert.equal(parsed.director, '李正林');
  assert.equal(parsed.genre, '剧情');
  assert.equal(
    parsed.cast,
    '金智媛 / 李姃垠 / 孙贤周 / 金宇锡 / 李真熙 / 金永敏',
    '主演行里的【导演: …】被摘掉',
  );
  assert.equal(parsed.aliases.length, 5);
  assert.ok(parsed.aliases.includes('医生X：白色黑手党时代'));
  assert.ok(parsed.aliases.includes('X医生：外科医生大门未知子(韩版)'));
  assert.ok(parsed.synopsis?.startsWith('在一间充斥着自负与腐败的医院里'));
  assert.ok(parsed.synopsis?.endsWith('大门未知子》。'));
});

test('正文解析：简介跨行并入、独立导演行优先、话题尾巴丢弃', () => {
  const caption = `片名：某剧 07
导演：张三
简介：第一行
第二行续写
#话题 #某剧
🔍站内搜索： @movies_metamm`;
  const parsed = parseBotCaption(caption);
  assert.equal(parsed.title, '某剧');
  assert.equal(parsed.episode, 7);
  assert.equal(parsed.director, '张三');
  assert.equal(parsed.synopsis, '第一行\n第二行续写');
  assert.equal(parsed.aliases.length, 0);
  assert.equal(parsed.year, null);
});

/* -------------------------------------------------------------- 错误映射 */

test('错误映射：bot_chat_busy→503 adapter_busy、未连接→409 not_connected、AppError 原样', () => {
  const busy = toBotQueryError(new AdapterError('bot_chat_busy', '浏览器会话正被机器人查询占用，请稍后重试'));
  assert.equal(busy.statusCode, 503);
  assert.equal(busy.code, 'adapter_busy');

  // S5/E2+E3：同一个中文文案挂在 `unsupported` 上**不再**算 busy——判定只认码。
  const legacyText = toBotQueryError(
    new AdapterError('unsupported', '浏览器会话正被机器人查询占用，请稍后重试'),
  );
  assert.equal(legacyText.statusCode, 503);
  assert.equal(legacyText.code, 'unsupported');

  // 输入类的两个新码保持既有的对外形状（503 unsupported + 同一句固定文案），
  // 路由输出/用户可见文案逐字不变（E7/E8）。
  for (const error of [
    new AdapterError('invalid_request', '发送内容不能为空'),
    new AdapterError('invalid_cursor', '无效的扫描游标：abc'),
  ]) {
    const mapped = toBotQueryError(error);
    assert.equal(mapped.statusCode, 503);
    assert.equal(mapped.code, 'unsupported');
    assert.equal(mapped.message, '当前适配器不支持该操作');
  }

  const unsupported = toBotQueryError(new AdapterError('unsupported', '机器人标识为空或格式无法识别'));
  assert.equal(unsupported.statusCode, 503);
  assert.equal(unsupported.code, 'unsupported');

  const offline = toBotQueryError(new AdapterError('not_connected', 'Telegram 尚未授权'));
  assert.equal(offline.statusCode, 409);
  assert.equal(offline.code, 'not_connected');

  // 会话打不开是页面问题：503 web_changed 且保留具体原因，绝不能变成
  // 409 reauth_required（那会把用户引去重新扫码）。
  const chatClosed = toBotQueryError(
    new AdapterError('web_changed', '向机器人发送消息（打开会话）失败：无法打开会话 7487350635'),
  );
  assert.equal(chatClosed.statusCode, 503);
  assert.equal(chatClosed.code, 'web_changed');
  assert.match(chatClosed.message, /无法打开会话/);

  // 只有适配器真的报 unauthorized（页面回到扫码/口令态）才是 reauth_required。
  const reauth = toBotQueryError(new AdapterError('unauthorized', '登录状态已失效'));
  assert.equal(reauth.statusCode, 409);
  assert.equal(reauth.code, 'reauth_required');
});

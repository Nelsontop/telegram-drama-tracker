/**
 * feat-media-type-inference — 机器人资源（QQ 兜底导入）的媒体类型推断。
 *
 * 产品决策：不用「没有集号就当电影」这种本地兜底，而是复用 bind 现场那套
 * tv → variety → movie 规则阶梯（`server/src/services/qq/bind.ts` 的 unknown 分支），
 * 由 VS03 matcher 逐档判定；三档都不 matched ⇒ `null`，调用方保持 `dramas.media_type = 'unknown'`。
 *
 * 覆盖：
 *  1. 明确集号（caption 尾部数字 + 文件名 S01E03）→ tv；
 *  2. 综艺形态（日期身份 / 第N期）→ variety；
 *  3. 电影形态（标题+画质，无集号）→ movie；
 *  4. 判不出（无证据 / 只有无关词）→ null；
 *  5. 阶梯顺序：同一输入 movie 规则也能接受时，结果是 tv（证明不是 movie 优先）；
 *  6. 边界：中文 `第3集` → tv；`2017` 只作为年份出现时不会被当成集号（tv），
 *     也不会在没有标题命中的情况下被判成 movie；
 *  + 电影档的集号守卫：tv 档 needs_review（正文/文件名集号冲突）的资源不会被
 *    放宽的电影规则吞成 movie（对齐 bind.ts 的 `looksLikeTvEpisode` 计数守卫）；
 *  + 真实式 caption（9–14）：结构化字段块只把身份字段（片名/又名/别名/中文名）
 *    送进 matcher —— `首映：2017-05-17` 不再被当成播出日期（否则 variety 抢在
 *    movie 前面），`简介：…第5集…` 不再被当成集号（否则电影读成 tv）；无标签
 *    纯文本 caption 退回第一行。
 *
 * 纯函数测试：不建 app、不触库、不触网。
 *
 * Run: node --test --test-concurrency=1 server/test/125-media-type-inference.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  inferMediaTypeFromResource,
  type MediaTypeEvidence,
} from '../src/services/media-type-inference.ts';
import { matchMessage, type MatchContext } from '../src/services/matcher.ts';

/** Caption 形态参照 `parseBotCaption` 的 `片名：…` 行。 */
function evidence(overrides: Partial<MediaTypeEvidence> & { caption: string }): MediaTypeEvidence {
  return { title: null, ...overrides };
}

/**
 * 与模块内部同一个 `MatchContext` 形状（bind `buildContext`），只用于证明
 * 「movie 规则单独跑也能接受这条资源」这个前提，不对模块结论下判断。
 */
function contextFor(mediaType: 'tv' | 'variety' | 'movie', title: string): MatchContext {
  return {
    dramaTitle: title,
    aliases: [],
    rules: {
      include: [title],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      totalEpisodes: null,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType,
  };
}

/** 用 matcher 直接判一条资源，取原始 verdict（阶梯前提证明用）。 */
function rawVerdict(
  mediaType: 'tv' | 'variety' | 'movie',
  title: string,
  caption: string,
  fileName: string,
): string {
  const attachment = { attachmentKey: 'a0', fileName, sizeBytes: null };
  return matchMessage(
    contextFor(mediaType, title),
    { messageKey: 'm0', link: null, text: caption, attachments: [attachment] },
    attachment,
  ).verdict;
}

/* ------------------------------------------------------------------ */
/* 1) 明确集号 → tv                                                    */
/* ------------------------------------------------------------------ */

test('1. caption 尾部集号 + 文件名 S01E03 → tv', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：不汗党 03',
      fileName: '不汗党.S01E03.1080p.mkv',
      title: '不汗党',
    }),
    'tv',
  );
});

test('1b. 只有文件名带集号（caption 为空）也能判 tv：bind 同样把文件名当证据', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '',
      fileName: '不汗党.S01E03.1080p.mkv',
      title: '不汗党',
    }),
    'tv',
  );
});

/* ------------------------------------------------------------------ */
/* 2) 综艺形态 → variety                                               */
/* ------------------------------------------------------------------ */

test('2a. 日期形态（2026-11-26 上）→ variety', () => {
  const input = evidence({ caption: '片名：某综艺 2026-11-26 上', fileName: null, title: '某综艺' });
  assert.equal(inferMediaTypeFromResource(input), 'variety');
  // 前提：日期在 tv 档不参与集号判定，所以 tv 档必须落到 excluded；
  // variety 档把「日期（+上/下）」当集期身份。
  assert.equal(rawVerdict('tv', '某综艺', input.caption, ''), 'excluded');
  assert.equal(rawVerdict('variety', '某综艺', input.caption, ''), 'matched');
});

test('2b. 期号形态（第12期）→ variety', () => {
  const input = evidence({
    caption: '片名：某综艺 第12期',
    fileName: '某综艺.第12期.1080p.mp4',
    title: '某综艺',
  });
  assert.equal(inferMediaTypeFromResource(input), 'variety');
  assert.equal(rawVerdict('tv', '某综艺', input.caption, '某综艺.第12期.1080p.mp4'), 'excluded');
  assert.equal(rawVerdict('variety', '某综艺', input.caption, '某综艺.第12期.1080p.mp4'), 'matched');
});

test('2c. 文件名里的完整日期（2026.11.26）→ variety', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：某综艺',
      fileName: '某综艺.2026.11.26.1080p.mp4',
      title: '某综艺',
    }),
    'variety',
  );
});

/* ------------------------------------------------------------------ */
/* 3) 电影形态 → movie                                                 */
/* ------------------------------------------------------------------ */

test('3. 无集号的电影资源（蓝光/年份在文件名）→ movie', () => {
  const input: MediaTypeEvidence = {
    caption: '片名：不汗党 蓝光 2026 韩国',
    fileName: '不汗党.2017.1080p.BluRay.mkv',
    title: '不汗党',
    year: 2017,
  };
  assert.equal(inferMediaTypeFromResource(input), 'movie');
  // 电影档的「放宽」发生在 matcher 内部：标题命中 + 画质即可 matched，
  // 不要求集号（tv 档同一输入必然 excluded）。
  assert.equal(
    rawVerdict('tv', '不汗党', input.caption, '不汗党.2017.1080p.BluRay.mkv'),
    'excluded',
  );
});

test('3b. 电影合集包（全N集）→ 三档都不接 → null', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：不汗党 全12集',
      fileName: '不汗党.全12集.mkv',
      title: '不汗党',
    }),
    null,
  );
});

/* ------------------------------------------------------------------ */
/* 4) 判不出 → null                                                    */
/* ------------------------------------------------------------------ */

test('4a. 没有任何证据（caption 为空、无文件名）→ null', () => {
  assert.equal(inferMediaTypeFromResource({ caption: '', fileName: null, title: '不汗党' }), null);
});

test('4b. caption 只有一个无关词 → null', () => {
  assert.equal(
    inferMediaTypeFromResource({ caption: '无关词', fileName: 'x.txt', title: '不汗党' }),
    null,
  );
});

test('4c. 没有标题（解析不出片名）→ null：标题是 bind 规则的第一道闸门', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：不汗党 03',
      fileName: '不汗党.S01E03.1080p.mkv',
      title: null,
    }),
    null,
  );
});

/* ------------------------------------------------------------------ */
/* 5) 阶梯顺序：tv 优先于 movie                                        */
/* ------------------------------------------------------------------ */

test('5. 同一输入 movie 规则也接受时，结果是 tv（阶梯从 tv 开始）', () => {
  const caption = '片名：不汗党 03';
  const fileName = '不汗党.S01E03.1080p.mkv';
  // 前提：movie 规则单独跑也是 matched（无集数区间、无「合集」词），
  // 所以「结果是 tv」只能来自阶梯顺序 tv → variety → movie。
  assert.equal(rawVerdict('movie', '不汗党', caption, fileName), 'matched');
  assert.equal(
    inferMediaTypeFromResource({ caption, fileName, title: '不汗党' }),
    'tv',
  );
});

/* ------------------------------------------------------------------ */
/* 6) 边界：中文集号 / 只有年份                                        */
/* ------------------------------------------------------------------ */

test('6a. caption 里的中文集号「第3集」→ tv', () => {
  assert.equal(
    inferMediaTypeFromResource({ caption: '片名：不汗党 第3集', fileName: null, title: '不汗党' }),
    'tv',
  );
});

test('6b. 年份只作为年份出现时不会被判成 tv，也不会在没有标题命中时判成 movie（只有年份 → null）', () => {
  const input: MediaTypeEvidence = {
    caption: '2017',
    fileName: '2017.mkv',
    title: '不汗党',
    year: 2017,
  };
  assert.equal(inferMediaTypeFromResource(input), null);
  // 理由：matcher 刻意不把裸年份读成集号（BARE_FILE_EPISODE 只接受 1–3 位，
  // 所以 `2017.mkv` 不是第 2017 集）或播出日期（日期需要年月日三组），
  // 而 movie 档要求标题命中；这条资源连标题都没命中，三档只能是 excluded。
  assert.equal(rawVerdict('tv', '不汗党', '2017', '2017.mkv'), 'excluded');
  assert.equal(rawVerdict('variety', '不汗党', '2017', '2017.mkv'), 'excluded');
  assert.equal(rawVerdict('movie', '不汗党', '2017', '2017.mkv'), 'excluded');
});

test('6c. 真实行为记录：标题命中 + 只有年份 → movie（bind 电影档语义）', () => {
  // 这不是「没有集号就当电影」的本地兜底：`movie` 是 bind 自己的第三档规则
  // （标题命中 + 无集号/季号/日期标记 + 无合集词 ⇒ matched），阶梯只是照搬。
  // 因此「只有年份」的边界必须表述为「年份本身不携带类型证据」：
  // 它既不会把资源判成 tv，也不能在没有标题命中时把资源判成 movie。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：不汗党',
      fileName: '2017.mkv',
      title: '不汗党',
      year: 2017,
    }),
    'movie',
  );
});

/* ------------------------------------------------------------------ */
/* + 电影档的集号守卫                                                  */
/* ------------------------------------------------------------------ */

test('7. tv 档 needs_review（正文/文件名集号冲突）的资源不会被电影档吞掉 → null', () => {
  const caption = '片名：不汗党 第5集';
  const fileName = '不汗党.S01E03.1080p.mkv';
  assert.equal(rawVerdict('tv', '不汗党', caption, fileName), 'needs_review');
  // 放宽后的 movie 规则本身会 matched——bind 的 `looksLikeTvEpisode` 守卫
  // 就是为了拦住它（带集号的文件不是电影），模块照搬了这个守卫。
  assert.equal(rawVerdict('movie', '不汗党', caption, fileName), 'matched');
  assert.equal(inferMediaTypeFromResource({ caption, fileName, title: '不汗党' }), null);
});

test('8. 别名参与标题闸门（`又名` 里的名字和片名等价）', () => {
  // 片名解析失败、只剩别名：别名自己就是标题。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：不汗党 03',
      fileName: '不汗党.S01E03.1080p.mkv',
      title: null,
      aliases: ['不汗党'],
    }),
    'tv',
  );
  // 片名没命中、别名命中：消息只用了别名。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：Undercover 第3集',
      fileName: 'Undercover.S01E03.1080p.mkv',
      title: '不汗党',
      aliases: ['Undercover'],
      year: 2017,
    }),
    'tv',
  );
});

/* ------------------------------------------------------------------ */
/* 9) 真实式 caption：结构化字段块只取身份字段                         */
/* ------------------------------------------------------------------ */

/** 机器人真实 caption 形态：片名 + 又名 + 首映 + 地区。 */
const MOVIE_CAPTION = [
  '片名：不汗党',
  '又名：Undercover',
  '首映：2017-05-17',
  '地区：韩国',
].join('\n');

const MOVIE_FILE = '[youxiu]不汗党 蓝光.mp4';

test('9. 真实式电影 caption（含首映日期）→ movie：首映不参与判定', () => {
  // 修复前的行为：整段 caption 进 matcher，`首映：2017-05-17` 被读成播出日期，
  // variety 档先于 movie 命中 —— 这条资源被判成 variety。
  assert.equal(rawVerdict('variety', '不汗党', MOVIE_CAPTION, MOVIE_FILE), 'matched');
  assert.equal(
    inferMediaTypeFromResource({
      caption: MOVIE_CAPTION,
      fileName: MOVIE_FILE,
      title: '不汗党',
      aliases: ['Undercover'],
      year: 2017,
    }),
    'movie',
  );
});

test('10. 追加「简介：…第5集…」仍判 movie：正文不会腐蚀判定', () => {
  const withSynopsis = `${MOVIE_CAPTION}\n简介：本片讲述地下世界的争斗，第5集式悬念贯穿全片。`;
  // 修复前的行为：简介里的「第5集」被读成集号，tv 档直接命中 —— 电影读成 tv。
  assert.equal(rawVerdict('tv', '不汗党', withSynopsis, MOVIE_FILE), 'matched');
  assert.equal(
    inferMediaTypeFromResource({
      caption: withSynopsis,
      fileName: MOVIE_FILE,
      title: '不汗党',
      aliases: ['Undercover'],
      year: 2017,
    }),
    'movie',
  );
});

test('11. tv caption（片名带第5集）+ 首映日期 → 仍然 tv', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：某剧 第5集\n首映：2026-11-26',
      fileName: '某剧.S01E05.1080p.mkv',
      title: '某剧',
    }),
    'tv',
  );
});

test('12. variety caption（片名自带日期）+ 其它字段块 → 仍然 variety', () => {
  // 日期在「片名」值里是身份证据；同一个日期出现在「首映」字段里就不是。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：某综艺 2026-11-26 上\n地区：韩国\n简介：第5集回顾。',
      fileName: null,
      title: '某综艺',
    }),
    'variety',
  );
});

test('13. 无标签纯文本 caption → 走兜底（第一行）判 movie', () => {
  assert.equal(
    inferMediaTypeFromResource({ caption: '不汗党 蓝光', fileName: null, title: '不汗党' }),
    'movie',
  );
});

test('14. 只有元数据字段（无身份字段）→ 身份文本为空，靠文件名仍判 movie', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '首映：2017-05-17\n地区：韩国',
      fileName: MOVIE_FILE,
      title: '不汗党',
    }),
    'movie',
  );
  // 噪声行（`#标签`/`🔍`/链接）在兜底之前就被丢弃。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '#youxiu\n🔍\n不汗党 蓝光',
      fileName: null,
      title: '不汗党',
    }),
    'movie',
  );
});

/* ------------------------------------------------------------------ */
/* 15–16) 身份字段表补充 `英文名` / `原名`                             */
/* ------------------------------------------------------------------ */

test('15. `英文名` 的值进入标题闸门：片名中文 + 英文名英文 + 英文名文件名 → movie', () => {
  // 用户确认的形态：`title` 只传中文片名，英文名只能通过 caption 里的 `英文名` 字段进来。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：某中文名\n英文名：Undercover',
      fileName: 'Undercover.2017.1080p.mkv',
      title: '某中文名',
    }),
    'movie',
  );
  // 判别性对照：这条 caption 里没有中文片名、文件名也不带名字，只有 `英文名` 一个身份字段。
  // `英文名` 被当成未知标签丢弃时结果是 null（未收录前的实测行为），收录后才判得出 movie。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '英文名：Undercover',
      fileName: 'x.mkv',
      title: null,
      aliases: ['Undercover'],
    }),
    'movie',
  );
  // 非身份字段仍被丢弃：同一份证据只换成 `地区` 就判不出任何档（不能靠元数据凑命中）。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '地区：韩国',
      fileName: 'x.mkv',
      title: null,
      aliases: ['Undercover'],
    }),
    null,
  );
});

test('16. `原名`（韩语原名）同样进标题闸门：片名中文 + 原名 + 原名文件名 → movie', () => {
  assert.equal(
    inferMediaTypeFromResource({
      caption: '片名：某中文名\n原名：어떤 이름',
      fileName: '어떤 이름.2017.1080p.mkv',
      title: '某中文名',
    }),
    'movie',
  );
  // 判别性对照：只有 `原名` 一个身份字段时，未收录前是 null，收录后判 movie。
  assert.equal(
    inferMediaTypeFromResource({
      caption: '原名：어떤 이름',
      fileName: 'x.mkv',
      title: null,
      aliases: ['어떤 이름'],
    }),
    'movie',
  );
});

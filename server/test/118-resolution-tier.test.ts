/**
 * 实测分辨率档位与"同档位优先取小"比较器（migration 032）。
 *
 * 这里钉的是两件纯函数事实，不碰 DB：
 *
 *  1. `resolutionTier` 把 `documentAttributeVideo` 的实测 `w/h` 换算成四档枚举。
 *     契约里的示例表逐条断言 —— 包括最容易搞错的两个：16:9 的 1280x720 必须还是
 *     720p（不能因为长边 1280 ≥ 950 就跳到 1080p），竖屏 1080x1920 也必须是 1080p。
 *     遮幅/超宽（r ≥ 1.6）改用长边，但阈值是按**高度**定的，所以长边要先折算成
 *     16:9 等效高度：1920x800 → 1080（1080p）、3840x1600 → 2160（2160p）。
 *     若直接把 1900/950/650 套在长边上，上面这两种最普通的片源都会被判高一档。
 *  2. `compareCandidatesByPreference(..., { preferSmallerSameResolution: true })`
 *     只翻转"同档位内的体积方向"，档位偏好链不变，且带码率下限守卫；开关为
 *     false 时逐字保持"同档位取最大"的历史行为。
 *
 * Run: node --test --test-concurrency=1 server/test/118-resolution-tier.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bitrateBps,
  bitrateFloorBps,
  isBelowBitrateFloor,
  mediaMetaOf,
  resolutionTier,
  type ResolutionTier,
} from '../src/services/resolution.ts';
import {
  compareCandidatesByPreference,
  type RankableCandidate,
  type Quality,
} from '../src/services/matcher.ts';

/* ------------------------------------------------------------ resolutionTier */

test('118: 契约示例表 —— 竖屏 / 遮幅 / 4K / 16:9 / 720p / 480p / 4:3', () => {
  const cases: Array<[number, number, ResolutionTier, string]> = [
    [1080, 1920, '1080p', '竖屏 1080p（r=1.78，长边 1920 折 1080）'],
    [1920, 800, '1080p', '遮幅 1080p（r=2.4，长边 1920 折 1080）'],
    [3840, 1600, '2160p', '4K 遮幅（r=2.4，长边 3840 折 2160）'],
    [3840, 2160, '2160p', '16:9 4K'],
    [1280, 720, '720p', '16:9 720p（长边 1280 折 720，不能跳到 1080p）'],
    [854, 480, '480p', '16:9 480p（长边 854 折 480）'],
    [1440, 1080, '1080p', '4:3（r=1.33 → 按短边 1080）'],
  ];
  for (const [width, height, expected, label] of cases) {
    assert.equal(resolutionTier(width, height), expected, `${width}x${height} ${label}`);
  }
});

test('118: 1440p / 竖屏小尺寸 / DCI 4K 归入既有四档', () => {
  // 2560x1440（1440p）刻意归 1080p：枚举里没有 1440 这一档。
  assert.equal(resolutionTier(2560, 1440), '1080p', '1440p → 1080p');
  assert.equal(resolutionTier(720, 1280), '720p', '竖屏 720p');
  assert.equal(resolutionTier(4096, 1716), '2160p', 'DCI 4K 遮幅');
  assert.equal(resolutionTier(640, 360), '480p', '低码小尺寸');
  assert.equal(resolutionTier(1080, 1080), '1080p', '方形 1080（r=1 → 短边）');
  // 1.4 < r < 1.6 的中间地带按短边：1440x960（3:2）短边 960 → 1080p。
  assert.equal(resolutionTier(1440, 960), '1080p', '3:2 按短边');
});

test('118: 宽高缺失 / 非正 / 非有限 → null', () => {
  const invalid = [null, undefined, 0, -1, -1080, Number.NaN, Number.POSITIVE_INFINITY];
  for (const value of invalid) {
    assert.equal(resolutionTier(value, 1080), null, `width=${String(value)}`);
    assert.equal(resolutionTier(1920, value), null, `height=${String(value)}`);
  }
  assert.equal(resolutionTier(null, null), null);
});

/* ---------------------------------------------------------------- 码率守卫 */

test('118: bitrateBps = 体积×8 ÷ 时长；任一无效 → null', () => {
  assert.equal(bitrateBps(300 * 1024 * 1024, 3600), (300 * 1024 * 1024 * 8) / 3600);
  assert.equal(bitrateBps(1_500_000, 1.5), 8_000_000);
  assert.equal(bitrateBps(null, 3600), null);
  assert.equal(bitrateBps(1024, null), null);
  assert.equal(bitrateBps(1024, 0), null, '时长 0 → 判不出来');
  assert.equal(bitrateBps(0, 3600), null);
  assert.equal(bitrateBps(-1024, 3600), null);
  assert.equal(bitrateBps(Number.NaN, 3600), null);
  assert.equal(bitrateBps(1024, Number.POSITIVE_INFINITY), null);
});

test('118: 码率下限常量与判定（bps 为空 → 不拦）', () => {
  assert.equal(bitrateFloorBps('2160p'), 3_000_000);
  assert.equal(bitrateFloorBps('1080p'), 1_200_000);
  assert.equal(bitrateFloorBps('720p'), 800_000);
  assert.equal(bitrateFloorBps('480p'), 400_000);

  assert.equal(isBelowBitrateFloor('1080p', 1_199_999), true);
  assert.equal(isBelowBitrateFloor('1080p', 1_200_000), false, '等于下限不算低于');
  assert.equal(isBelowBitrateFloor('1080p', 4_000_000), false);
  assert.equal(isBelowBitrateFloor('1080p', null), false, '判不出来不拦');
  assert.equal(isBelowBitrateFloor('1080p', undefined), false);
  assert.equal(isBelowBitrateFloor('1080p', 0), false, '0 不是"低于"，是"没有数据"');
  assert.equal(isBelowBitrateFloor(null, 1), false, '没有档位就不判');
});

/* ---------------------------------------------------------------- mediaMetaOf */

test('118: mediaMetaOf 读实测字段，非法值收敛成 null', () => {
  assert.deepEqual(
    mediaMetaOf({ width: 1920, height: 1080, durationSeconds: 2700.5, videoCodec: 'h264' }),
    { width: 1920, height: 1080, durationSeconds: 2700.5, videoCodec: 'h264' },
  );
  // Telegram 原始属性名（`duration`/`codec`）也认，避免上游命名不一致就丢数据。
  assert.deepEqual(
    mediaMetaOf({ width: 1280, height: 720, duration: 60, codec: 'hevc' }),
    { width: 1280, height: 720, durationSeconds: 60, videoCodec: 'hevc' },
  );
  assert.deepEqual(mediaMetaOf({}), {
    width: null,
    height: null,
    durationSeconds: null,
    videoCodec: null,
  });
  assert.deepEqual(mediaMetaOf(null), {
    width: null,
    height: null,
    durationSeconds: null,
    videoCodec: null,
  });
  assert.deepEqual(
    mediaMetaOf({ width: 0, height: -5, durationSeconds: -1, videoCodec: '   ' }),
    { width: null, height: null, durationSeconds: null, videoCodec: null },
  );
  assert.equal(mediaMetaOf({ width: 1920.9, height: 1080.4 }).width, 1920, '像素取整');
});

/* ------------------------------------------------------------------ 比较器 */

const MB = 1024 * 1024;
const HOUR = 3600;

/** 一个 1080p 候选：默认 2 小时、体积合规（码率远高于下限）。 */
function candidate(overrides: Partial<RankableCandidate> = {}): RankableCandidate {
  return {
    quality: '1080p',
    sizeBytes: 1200 * MB,
    updatedAt: '2026-11-01T00:00:00.000Z',
    width: 1920,
    height: 1080,
    durationSeconds: 2 * HOUR,
    ...overrides,
  };
}

function order(
  rows: RankableCandidate[],
  pref: Quality | null,
  preferSmallerSameResolution: boolean,
): number[] {
  // 用下标代替行做断言，避免深比较对象。
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) =>
      compareCandidatesByPreference(left.row, right.row, pref, { preferSmallerSameResolution }),
    )
    .map((entry) => entry.index);
}

test('118: 同档位 —— 大 vs 小 → 小优先（开关打开）', () => {
  const big = candidate({ sizeBytes: 1900 * MB });
  const small = candidate({ sizeBytes: 1200 * MB });
  assert.deepEqual(order([big, small], null, true), [1, 0], '小的排前面');
  assert.deepEqual(order([small, big], null, true), [0, 1]);
});

test('118: 档位优先于体积 —— 2160p 大文件仍然赢过 1080p 小文件', () => {
  const uhd = candidate({
    quality: '2160p',
    width: 3840,
    height: 2160,
    sizeBytes: 4000 * MB,
    durationSeconds: 2 * HOUR,
  });
  const hd = candidate({ sizeBytes: 700 * MB });
  assert.deepEqual(order([hd, uhd], null, true), [1, 0], '2160p 在前');
  assert.deepEqual(order([uhd, hd], null, true), [0, 1]);
});

test('118: 码率下限守卫 —— 压得过狠的小文件排在合规的大文件后面', () => {
  // 250 MiB / 3600s ≈ 583 kbps < 1080p 下限 1.2 Mbps。
  const starved = candidate({ sizeBytes: 250 * MB, durationSeconds: HOUR });
  // 900 MiB / 3600s ≈ 2.1 Mbps，合规。
  const healthy = candidate({ sizeBytes: 900 * MB, durationSeconds: HOUR });
  assert.equal(isBelowBitrateFloor('1080p', bitrateBps(250 * MB, HOUR)), true);
  assert.equal(isBelowBitrateFloor('1080p', bitrateBps(900 * MB, HOUR)), false);
  assert.deepEqual(order([starved, healthy], null, true), [1, 0], '合规者优先，哪怕更大');
  assert.deepEqual(order([healthy, starved], null, true), [0, 1]);
});

test('118: 开关 false → 恢复"同档位取最大"的历史行为', () => {
  const big = candidate({ sizeBytes: 1900 * MB });
  const small = candidate({ sizeBytes: 1200 * MB });
  assert.deepEqual(order([big, small], null, false), [0, 1], '大的排前面');
  assert.deepEqual(order([small, big], null, false), [1, 0]);
  // 未传 opts 时同样是旧语义（默认 false）。
  const sorted = [small, big].sort((left, right) =>
    compareCandidatesByPreference(left, right, null),
  );
  assert.equal(sorted[0], big);
});

test('118: 没有实测尺寸时退回 quality 标签，档位判定与旧语义一致', () => {
  const labelled2160 = { quality: '2160p', sizeBytes: 3000 * MB, updatedAt: null };
  const labelled1080 = { quality: '1080p', sizeBytes: 500 * MB, updatedAt: null };
  assert.deepEqual(order([labelled1080, labelled2160], null, true), [1, 0]);
  // 同标签、无尺寸、无时长：无法判定码率 → 按体积升序（都不违规）。
  const unknownA = { quality: '1080p', sizeBytes: null, updatedAt: null };
  const unknownB = { quality: '1080p', sizeBytes: 800 * MB, updatedAt: null };
  assert.deepEqual(order([unknownA, unknownB], null, true), [1, 0], '未知体积排最后');
});

test('118: 偏好链不因开关改变 —— pref=1080p 时 1080p 压过 2160p', () => {
  const uhd = candidate({ quality: '2160p', width: 3840, height: 2160, sizeBytes: 4000 * MB });
  const hd = candidate({ sizeBytes: 700 * MB });
  assert.deepEqual(order([uhd, hd], '1080p', true), [1, 0], '首选画质优先');
  assert.deepEqual(order([uhd, hd], '1080p', false), [1, 0], '开关不改变偏好链');
  // 没有实测尺寸时同理。
  const labelled = { quality: '2160p', sizeBytes: 4000 * MB, updatedAt: null };
  assert.deepEqual(order([labelled, hd], '1080p', true), [1, 0]);
});

test('118: 同体积再按 updatedAt 降序（与历史 tie-break 一致）', () => {
  const older = candidate({ sizeBytes: 1000 * MB, updatedAt: '2026-10-01T00:00:00.000Z' });
  const newer = candidate({ sizeBytes: 1000 * MB, updatedAt: '2026-11-01T00:00:00.000Z' });
  assert.deepEqual(order([older, newer], null, true), [1, 0], '新的在前');
  assert.deepEqual(order([older, newer], null, false), [1, 0]);
});

test('118: 实测档位压过标签 —— 标 2160p 但实测 1080x1920 落到 1080p 档', () => {
  // 1100 MiB / 2h ≈ 1.28 Mbps：高于 1080p 下限，只是比 1200 MiB 那条小。
  const mislabelled = candidate({
    quality: '2160p',
    width: 1080,
    height: 1920,
    sizeBytes: 1100 * MB,
    durationSeconds: 2 * HOUR,
  });
  const honest1080 = candidate({ sizeBytes: 1200 * MB });
  // 实测档位同为 1080p → 小者优先；标签 2160p 不再让它升档。
  assert.deepEqual(order([honest1080, mislabelled], null, true), [1, 0]);
  // 与真正的 2160p 相比，实测 1080p 仍然让位。
  const realUhd = candidate({
    quality: '2160p',
    width: 3840,
    height: 2160,
    sizeBytes: 4000 * MB,
    durationSeconds: 2 * HOUR,
  });
  assert.deepEqual(order([mislabelled, realUhd], null, true), [1, 0]);
});

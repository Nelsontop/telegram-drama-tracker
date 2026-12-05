/**
 * 分辨率档位 / 码率的纯函数（叶子模块）。
 *
 * 为什么要单独一层：适配器拿到的 `documentAttributeVideo` 有实测 `w/h/duration`，
 * 但消息文本里的 `1080p` 只是发布者手写的标签。选源时两者都要能用同一种语言比较，
 * 所以这里把"实测像素 → 四档枚举"和"体积+时长 → 码率"抽成无副作用的函数：
 * 适配器写入时用它落库（`width/height/duration_seconds`），比较器用它算档位键，
 * 队列用它判断"小文件是不是压得太狠"。
 *
 * 依赖约束（有意为之）：本文件只允许 `import type`，且只能引 `./matcher.ts` 的类型。
 * `matcher.ts` 反过来 import 本文件的函数值；`import type` 在 Node 的 strip-only
 * TS 下会被整句删除，所以运行时不存在环形依赖，也不需要 db/adapter 参与。
 */

import type { Quality } from './matcher.ts';

/**
 * 可比较的分辨率档位。和 `Quality` 是同一个集合：候选的 `quality` 列存的是发布
 * 标签，实测尺寸换算出来的档位必须能直接和它放在一起排序。
 *
 * 1440p **刻意**归入 `1080p`：枚举里没有 1440 这一档，而 2560x1440 的实测尺寸在
 * 「1080p 档」里比单独开一档更符合现有偏好链（2160p → 1080p → 720p → 480p）。
 */
export type ResolutionTier = Quality;

/** 判档阈值（基准边高度）：`>= min` 即落入该档，低于 650 一律 480p。 */
const TIER_MIN_BASELINE: ReadonlyArray<{ tier: ResolutionTier; min: number }> = [
  { tier: '2160p', min: 1900 },
  { tier: '1080p', min: 950 },
  { tier: '720p', min: 650 },
];

/** 码率下限（bits/s）：低于它的候选视为"压得太狠"，只在同档位内部排后面。 */
const BITRATE_FLOOR_BPS: Readonly<Record<ResolutionTier, number>> = {
  '2160p': 3_000_000,
  '1080p': 1_200_000,
  '720p': 800_000,
  '480p': 400_000,
};

/**
 * 16:9 等效高度系数。
 *
 * 阈值表是按**高度**定的（2160 / 1080 / 720 / 480 的行数），所以"按长边判档"
 * 时必须先把长边折算成 16:9 下同宽画面应有的高度，否则 16:9 的 1280x720
 * （r=1.78）会被长边判成 1080p、竖屏 1080x1920 会被判成 2160p —— 两者都是错的。
 * 折算后：1920x800 遮幅 → 1080（1080p）、3840x1600 → 2160（2160p）。
 */
const SIXTEEN_BY_NINE_HEIGHT_FACTOR = 9 / 16;

/** 超宽判定线：`r >= 1.6` 时短边已被裁切（遮幅/超宽），改用长边判档。 */
const WIDE_ASPECT_RATIO = 1.6;

function positiveFinite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 实测像素 → 档位；宽高任一缺失/非正/非有限 → `null`（"判不出来"，调用方退回
 * 到发布标签 `quality`）。
 *
 * 规则（`L = max(w,h)`、`S = min(w,h)`、`r = L/S`）：
 * - `r <= 1.4`（方形/4:3/16:10 等）：按 S 判档；
 * - `r >= 1.6`（遮幅/超宽/竖屏 16:9）：按 L 折算成 16:9 等效高度后判档
 *   （见 `SIXTEEN_BY_NINE_HEIGHT_FACTOR`）；
 * - `1.4 < r < 1.6`（接近 3:2 的中间地带）：按 S 判档。
 */
export function resolutionTier(
  width: number | null | undefined,
  height: number | null | undefined,
): ResolutionTier | null {
  const w = positiveFinite(width);
  const h = positiveFinite(height);
  if (w === null || h === null) return null;
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const ratio = longEdge / shortEdge;
  const baseline =
    ratio >= WIDE_ASPECT_RATIO ? longEdge * SIXTEEN_BY_NINE_HEIGHT_FACTOR : shortEdge;
  for (const step of TIER_MIN_BASELINE) {
    if (baseline >= step.min) return step.tier;
  }
  return '480p';
}

/**
 * 体积 + 时长 → 平均码率（bits/s）。任一无效（缺失/0/负数/非有限）→ `null`：
 * 没有时长就没有码率，宁可"判不出来"也不要拿 0 去和下限比较。
 */
export function bitrateBps(
  sizeBytes: number | null | undefined,
  durationSeconds: number | null | undefined,
): number | null {
  const size = positiveFinite(sizeBytes);
  const duration = positiveFinite(durationSeconds);
  if (size === null || duration === null) return null;
  return (size * 8) / duration;
}

/** 档位对应的码率下限（bits/s）。阈值常量只在这里维护。 */
export function bitrateFloorBps(tier: ResolutionTier): number {
  return BITRATE_FLOOR_BPS[tier];
}

/**
 * 是否低于该档位的码率下限。`bps` 为 `null`（或缺时长/体积）时返回 `false`：
 * 判不出来就不拦，只把**确证**压得过狠的候选排后面。
 */
export function isBelowBitrateFloor(
  tier: ResolutionTier | null | undefined,
  bps: number | null | undefined,
): boolean {
  const rate = positiveFinite(bps);
  if (rate === null) return false;
  const floor = tier === null || tier === undefined ? undefined : BITRATE_FLOOR_BPS[tier];
  if (floor === undefined) return false;
  return rate < floor;
}

/** 实测媒体元数据（列名与 migration 032 一致）。 */
export interface MediaMeta {
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  videoCodec: string | null;
}

function positiveIntOrNull(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  const positive = positiveFinite(value);
  return positive === null ? null : Math.trunc(positive);
}

/**
 * 从适配器附件里取分辨率/时长/编码，非法值一律收敛成 `null`。
 *
 * 形参是 `unknown` 而不是 `AttachmentInfo`：这些字段由**上游切片**加到
 * `adapters/types.ts` 的 `AttachmentInfo` 上，本切片不碰那个文件。字段已经存在
 * 时这里读到真实值，还不存在时读到 `undefined` → `null`，两种状态都不会抛、
 * 也不需要改这里。上游合入后本函数不需要再动（届时可以把形参收紧为
 * `AttachmentInfo`，行为不变）。
 */
export function mediaMetaOf(attachment: unknown): MediaMeta {
  if (attachment === null || typeof attachment !== 'object') {
    return { width: null, height: null, durationSeconds: null, videoCodec: null };
  }
  const source = attachment as {
    width?: unknown;
    height?: unknown;
    durationSeconds?: unknown;
    /** 上游若把字段命名为 `duration`（Telegram 原始属性名）也认。 */
    duration?: unknown;
    videoCodec?: unknown;
    /** 同上：`codec` 作为 `videoCodec` 的别名。 */
    codec?: unknown;
  };
  const rawCodec =
    typeof source.videoCodec === 'string'
      ? source.videoCodec.trim()
      : typeof source.codec === 'string'
        ? source.codec.trim()
        : '';
  const rawDuration = source.durationSeconds ?? source.duration;
  return {
    width: positiveIntOrNull(source.width),
    height: positiveIntOrNull(source.height),
    durationSeconds: typeof rawDuration === 'number' ? positiveFinite(rawDuration) : null,
    videoCodec: rawCodec === '' ? null : rawCodec,
  };
}

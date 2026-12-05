#!/usr/bin/env node
/*
 * resolution-audit — 只读对账工具：不下载任何字节，用库里已有数据回答
 * 「新选源规则（实测档位优先 + 同档取小 + 码率守卫）会选谁、比旧规则省多少」。
 *
 * 用法
 *   node tools/resolution-audit.mjs                 # 人类可读表格，全部单元
 *   node tools/resolution-audit.mjs --limit 10      # 只看前 10 个单元
 *   node tools/resolution-audit.mjs --json          # 机器可读
 *   node tools/resolution-audit.mjs --db /path/app.db
 *   node tools/resolution-audit.mjs --quality 1080p # 覆盖每单元的 quality 偏好
 *
 * 契约
 *   - 只读：`new DatabaseSync(path, { readOnly: true })`；只有 SELECT 与
 *     `PRAGMA table_info`（读结构）。不写任何行、不 VACUUM/ANALYZE、不改 PRAGMA。
 *   - 零依赖：只用 `node:*` 内建模块；`.ts` 纯函数由 Node 的类型剥离直接 import
 *     （Node >= 22.18 / 24 默认开启 strip-only；若自己的运行时已关掉，用
 *     `node --experimental-strip-types tools/resolution-audit.mjs`）。
 *   - 选源规则复用生产实现 `compareCandidatesByPreference`，避免工具与线上语义
 *     漂移：旧 = 不传 `preferSmallerSameResolution`（历史上「同档取最大」），
 *     新 = 传 `true`（同档取最小 + 码率下限守卫）。
 *
 * 口径（与 `server/src/services/candidates.ts` 的 gate 一致）
 *   verdict = 'matched' OR review_state = 'confirmed'，且 `episode_number IS NOT NULL`
 *   （电影/未编号锚点不是可互换候选），且 `segment_index IS NULL`（综艺分段不可互换，
 *   单独计数）。
 *
 * 有意不套用的东西：每订阅的 `min_download_size` / `allow_small_files` 体积地板。
 * 那是「下载准入」而不是「选源排序」，混进来会把「规则会选谁」变成「谁被准入挡住」。
 *
 * 实测列（width/height/duration_seconds/video_codec，migration 032）可能还不存在：
 * 那种情况下本工具不崩、不伪造，全部按 NULL 处理并在输出里明确提示
 * 「需先跑一轮扫描才能得到实测分辨率，当前按声明标签回退」。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

import {
  bitrateBps,
  bitrateFloorBps,
  isBelowBitrateFloor,
  resolutionTier,
} from '../server/src/services/resolution.ts';
import { compareCandidatesByPreference } from '../server/src/services/matcher.ts';

const USABLE_PREDICATE = "(c.verdict = 'matched' OR c.review_state = 'confirmed')";
const MEDIA_COLUMNS = ['width', 'height', 'duration_seconds', 'video_codec'];
const DEGRADED_HINT =
  '需先跑一轮扫描才能得到实测分辨率，当前按声明标签回退（实测列全为 NULL）';
const QUALITY_VALUES = ['2160p', '1080p', '720p', '480p'];

/* ------------------------------------------------------------------ args */

function usage() {
  return [
    '用法: node tools/resolution-audit.mjs [选项]',
    '',
    '  --db <path>         SQLite 文件（默认 <repo>/data/app.db）',
    '  --limit <n>         只对账前 n 个单元（按 drama/季/集升序）',
    '  --quality <档位>     覆盖每单元的 quality 偏好（2160p|1080p|720p|480p）',
    '  --json              输出机器可读 JSON',
    '  --self-check        只跑分组自检（跨剧同集/key 漂移必须报错），不读库',
    '  --help              显示本帮助',
    '',
    '只读打开数据库；不做任何写操作。',
  ].join('\n');
}

function parseArgs(argv) {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const options = {
    db: path.join(repoRoot, 'data', 'app.db'),
    limit: null,
    quality: null,
    json: false,
    selfCheck: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`选项 ${arg} 缺少取值`);
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case '--db':
        options.db = path.resolve(next());
        break;
      case '--limit': {
        const raw = Number(next());
        if (!Number.isFinite(raw) || raw < 1) throw new Error('--limit 需要正整数');
        options.limit = Math.trunc(raw);
        break;
      }
      case '--quality': {
        const value = next();
        if (!QUALITY_VALUES.includes(value)) {
          throw new Error(`--quality 只接受 ${QUALITY_VALUES.join(' / ')}`);
        }
        options.quality = value;
        break;
      }
      case '--json':
        options.json = true;
        break;
      case '--self-check':
        options.selfCheck = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`未知选项：${arg}`);
    }
  }
  return options;
}

/* ------------------------------------------------------------ formatting */

const integerFormat = new Intl.NumberFormat('en-US');

function formatInt(value) {
  return value === null || value === undefined ? '—' : integerFormat.format(Math.trunc(value));
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${formatInt(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(2)} ${units[unit]}`;
}

function formatKbps(bps) {
  if (bps === null || bps === undefined) return '—';
  return `${integerFormat.format(Math.round(bps / 1000))} kbps`;
}

function formatPixel(candidate) {
  const { width, height } = candidate;
  if (width === null || height === null) return '—';
  return `${width}x${height}`;
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/* ---------------------------------------------------------------- sqlite */

function openReadOnly(file) {
  if (!existsSync(file)) {
    throw new Error(`数据库不存在：${file}（用 --db 指定正确的库）`);
  }
  // 唯一一次打开：只读标志交给 SQLite 驱动，任何写语句会拿到 SQLITE_READONLY。
  return new DatabaseSync(file, { readOnly: true });
}

function candidateColumns(db) {
  const rows = db.prepare('PRAGMA table_info(candidates)').all();
  return new Set(rows.map((row) => String(row.name)));
}

function countRows(db, whereClause) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM candidates c WHERE ${whereClause}`).get();
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------------ rows */

function selectCandidateRows(db, hasMediaColumns) {
  const mediaSelect = hasMediaColumns
    ? MEDIA_COLUMNS.map((column) => `c.${column} AS ${column}`).join(', ')
    : MEDIA_COLUMNS.map((column) => `NULL AS ${column}`).join(', ');
  const sql = `
    SELECT
      c.id AS id,
      c.drama_id AS drama_id,
      d.title AS drama_title,
      COALESCE(c.season_number, 1) AS season_number,
      c.episode_number AS episode_number,
      c.quality AS quality,
      c.size_bytes AS size_bytes,
      c.subscription_id AS subscription_id,
      s.quality_pref AS quality_pref,
      c.updated_at AS updated_at,
      ${mediaSelect}
    FROM candidates c
    JOIN dramas d ON d.id = c.drama_id
    LEFT JOIN subscriptions s ON s.id = c.subscription_id
    WHERE ${USABLE_PREDICATE}
      AND c.episode_number IS NOT NULL
      AND c.segment_index IS NULL
    ORDER BY c.drama_id ASC, season_number ASC, c.episode_number ASC, c.id ASC
  `;
  return db.prepare(sql).all();
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveIntOrNull(value) {
  const number = numberOrNull(value);
  if (number === null || number <= 0) return null;
  const truncated = Math.trunc(number);
  return truncated > 0 ? truncated : null;
}

function toCandidate(row) {
  const width = positiveIntOrNull(row.width);
  const height = positiveIntOrNull(row.height);
  const durationSeconds = numberOrNull(row.duration_seconds);
  const sizeBytes = positiveIntOrNull(row.size_bytes);
  const tier = resolutionTier(width, height);
  const bps = bitrateBps(sizeBytes, durationSeconds);
  return {
    id: Number(row.id),
    dramaId: Number(row.drama_id),
    dramaTitle: row.drama_title === null ? '' : String(row.drama_title),
    season: Number(row.season_number),
    episode: Number(row.episode_number),
    subscriptionId: numberOrNull(row.subscription_id),
    qualityPref: row.quality_pref === null ? null : String(row.quality_pref),
    quality: row.quality === null ? null : String(row.quality),
    width,
    height,
    durationSeconds,
    videoCodec: row.video_codec === null ? null : String(row.video_codec),
    sizeBytes,
    updatedAt: row.updated_at === null ? null : String(row.updated_at),
    tier,
    bitrateBps: bps,
    /**
     * 码率守卫是否生效：档位来自**实测**才算「确证」，靠声明标签的档位也按生产
     * 实现参与判断（`compareSmallerFirst` 用的是 effectiveTierKey），这里如实反映。
     */
    belowFloor: isBelowBitrateFloor(tier, bps),
    floorBps: tier === null ? null : bitrateFloorBps(tier),
    tierSource: tier === null ? 'label' : 'measured',
  };
}

/* ------------------------------------------------------------------ units */

/**
 * 分组键：`(drama_id, season_number, episode_number)`（季已在 SQL 里 `COALESCE` 成 1）。
 *
 * 注意这些是 **node:sqlite 的原始行**，字段名就是列名（`snake_case`）；写成
 * `row.dramaId` 会拿到 `undefined`，于是「不同剧的同一集」被并成一个单元 —— 汇总数字
 * 看起来还挺像样，结论却是错的。这一行曾经真的写错过，所以下面 `assertUnitIntegrity`
 * 会对它做结构自检。
 */
function unitKeyOf(row) {
  return `${row.drama_id}:${row.season_number}:${row.episode_number}`;
}

function groupUnits(rows) {
  const units = new Map();
  for (const row of rows) {
    const key = unitKeyOf(row);
    let unit = units.get(key);
    if (!unit) {
      unit = {
        key,
        dramaId: Number(row.drama_id),
        dramaTitle: row.drama_title === null ? '' : String(row.drama_title),
        season: Number(row.season_number),
        episode: Number(row.episode_number),
        rows: [],
      };
      units.set(key, unit);
    }
    unit.rows.push(row);
  }
  return [...units.values()];
}

/**
 * 分组自检：一个单元里的每一行必须同属 `(drama_id, 季, 集)`，且 key 必须正好由这三段
 * 拼出来。任何不一致都直接抛错（`buildReport` 里调用，人类可读表格与 `--json` 两条
 * 输出路径都过这一关），不允许「把跨剧候选混算成省流量」这种错误结论被静默输出。
 *
 * 三类不一致分别对应三种真实写错法：
 *  - 同一单元多个 `drama_id`：分组 key 里漏/错用了剧 id（`row.dramaId` 恒 undefined）；
 *  - 同一单元多组季集：key 里漏/错用了季或集；
 *  - key 与字段不一致：key 拼串与 unit 字段不是同一来源。
 */
function assertUnitIntegrity(units) {
  const problems = [];
  for (const unit of units) {
    const dramaIds = new Set(unit.rows.map((row) => row.drama_id));
    if (dramaIds.size > 1) {
      problems.push(
        `单元 ${unit.key} 混入了 ${dramaIds.size} 个 drama_id（${[...dramaIds].join(', ')}）`,
      );
      continue;
    }
    const triples = new Set(unit.rows.map((row) => unitKeyOf(row)));
    if (triples.size !== 1) {
      problems.push(`单元 ${unit.key} 混入了 ${triples.size} 组 (drama_id:季:集)`);
      continue;
    }
    const expected = `${unit.dramaId}:${unit.season}:${unit.episode}`;
    if (unit.key !== expected || triples.has(expected) === false) {
      problems.push(`单元 key ${unit.key} 与自身字段 ${expected} 不一致`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      '单元分组自检失败：分组 key 与行字段不一致（核对 drama_id / season_number / ' +
        `episode_number 的命名与 COALESCE）：${problems.slice(0, 5).join('；')}` +
        (problems.length > 5 ? `；…共 ${problems.length} 处` : ''),
    );
  }
}

/**
 * `--self-check`：用合成行证明分组/自检本身没有退化。
 *
 * 这里刻意把**曾经真实发生过的 key 写错**（`row.dramaId` → 跨剧同集并成一个单元）
 * 做成一条必须抛错的用例：只要有人再把 key 改坏，这条自检就会红。
 */
function runSelfCheck() {
  const row = (dramaId, season, episode) => ({
    drama_id: dramaId,
    season_number: season,
    episode_number: episode,
  });
  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const cases = [];

  const grouped = groupUnits([row(1, 1, 9), row(1, 1, 9), row(1, 1, 10)]);
  assertUnitIntegrity(grouped);
  cases.push({
    name: '同剧同季同集归为一个单元',
    ok: grouped.length === 2 && grouped[0].rows.length === 2,
  });

  // 历史 bug 的根因就在这一行：key 里把 `row.drama_id` 写成 `row.dramaId`（恒
  // undefined），两个剧的同一集就会拼出同一个 key。这里直接钉住 key 的区分能力。
  cases.push({
    name: 'unitKeyOf 区分不同剧的同一集（历史 bug：跨剧同集被并成一格）',
    ok: unitKeyOf(row(1, 1, 9)) !== unitKeyOf(row(2, 1, 9)),
  });

  const splitByDrama = groupUnits([row(1, 1, 9), row(2, 1, 9)]);
  assertUnitIntegrity(splitByDrama);
  cases.push({
    name: '跨剧同季同集分成两个单元且自检通过',
    ok: splitByDrama.length === 2,
  });

  cases.push({
    name: '跨剧同集若被并进同一单元（key 退化的后果）必须报错',
    ok: throws(() =>
      assertUnitIntegrity([
        { key: 'undefined:1:9', dramaId: 1, season: 1, episode: 9, rows: [row(1, 1, 9), row(2, 1, 9)] },
      ]),
    ),
  });

  cases.push({
    name: '同剧不同集塞进一个单元必须报错',
    ok: throws(() =>
      assertUnitIntegrity([
        { key: '1:1:9', dramaId: 1, season: 1, episode: 9, rows: [row(1, 1, 9), row(1, 1, 10)] },
      ]),
    ),
  });

  cases.push({
    name: 'key 与单元字段漂移必须报错',
    ok: throws(() =>
      assertUnitIntegrity([
        { key: 'undefined:1:9', dramaId: 1, season: 1, episode: 9, rows: [row(1, 1, 9)] },
      ]),
    ),
  });

  const failed = cases.filter((item) => item.ok !== true);
  if (failed.length > 0) {
    throw new Error(`分组自检用例失败：${failed.map((item) => item.name).join('；')}`);
  }
  return cases;
}

/**
 * 每单元的 quality 偏好：`queueing.rankCandidates` 用的是**订阅**的 `quality_pref`。
 * 一个单元里候选来自多个订阅且偏好不一致时，没有唯一答案 —— 退回绝对排序并标记
 * `prefConflict`，让读表的人自己判断，而不是偷偷挑一个。
 */
function unitPreference(candidates, override) {
  if (override !== null) return { pref: override, source: 'cli', conflict: false };
  const values = new Set();
  for (const candidate of candidates) {
    if (candidate.qualityPref !== null) values.add(candidate.qualityPref);
  }
  if (values.size === 0) return { pref: null, source: 'none', conflict: false };
  if (values.size > 1) return { pref: null, source: 'conflict', conflict: true };
  const [value] = [...values];
  return { pref: value, source: 'subscription', conflict: false };
}

function auditUnit(unit, override) {
  const candidates = unit.rows.map(toCandidate);
  const { pref, source, conflict } = unitPreference(candidates, override);
  const rankable = (candidate) => ({
    quality: candidate.quality,
    sizeBytes: candidate.sizeBytes,
    updatedAt: candidate.updatedAt,
    width: candidate.width,
    height: candidate.height,
    durationSeconds: candidate.durationSeconds,
  });
  const oldOrder = candidates
    .slice()
    .sort((left, right) => compareCandidatesByPreference(rankable(left), rankable(right), pref));
  const newOrder = candidates.slice().sort((left, right) =>
    compareCandidatesByPreference(rankable(left), rankable(right), pref, {
      preferSmallerSameResolution: true,
    }),
  );
  const oldPick = oldOrder[0];
  const newPick = newOrder[0];
  const sizeKnown =
    oldPick !== undefined &&
    newPick !== undefined &&
    oldPick.sizeBytes !== null &&
    newPick.sizeBytes !== null;
  const savingBytes = sizeKnown ? oldPick.sizeBytes - newPick.sizeBytes : null;
  return {
    dramaId: unit.dramaId,
    dramaTitle: unit.dramaTitle,
    season: unit.season,
    episode: unit.episode,
    preference: pref,
    preferenceSource: source,
    preferenceConflict: conflict,
    candidateCount: candidates.length,
    candidates,
    oldPickId: oldPick?.id ?? null,
    newPickId: newPick?.id ?? null,
    samePick: oldPick !== undefined && newPick !== undefined && oldPick.id === newPick.id,
    oldSizeBytes: oldPick?.sizeBytes ?? null,
    newSizeBytes: newPick?.sizeBytes ?? null,
    savingBytes,
    oldCandidate: oldPick ?? null,
    newCandidate: newPick ?? null,
  };
}

/* ---------------------------------------------------------------- render */

function unitLabel(unit) {
  return `drama#${unit.dramaId} 《${unit.dramaTitle}》 S${unit.season}E${unit.episode}`;
}

function tierLabel(candidate) {
  if (candidate.tier !== null) return candidate.tier;
  return `标签:${candidate.quality ?? '无'}`;
}

function renderCandidateLine(candidate, unit) {
  const picked = [];
  if (candidate.id === unit.oldPickId) picked.push('old');
  if (candidate.id === unit.newPickId) picked.push('new');
  return [
    pad(`id=${candidate.id}`, 10),
    pad(`声明=${candidate.quality ?? '—'}`, 12),
    pad(`实测=${formatPixel(candidate)}`, 20),
    pad(`档位=${tierLabel(candidate)}${candidate.tierSource === 'measured' ? '' : '*'}`, 18),
    pad(`体积=${formatBytes(candidate.sizeBytes)}`, 18),
    pad(`码率=${formatKbps(candidate.bitrateBps)}`, 16),
    pad(`below=${candidate.belowFloor ? 'yes' : 'no'}`, 12),
    picked.length === 0 ? '' : `→ ${picked.join('/')}`,
  ].join('');
}

function renderReport(report) {
  const lines = [];
  lines.push('resolution-audit · 只读对账（不下载、不写库）');
  lines.push(`db: ${report.db}`);
  lines.push(
    "口径: verdict='matched' OR review_state='confirmed'；排除 segment_index NOT NULL 与 episode_number NULL",
  );
  lines.push('旧规则: 声明 quality 优先 + 同档取最大（compareCandidatesByPreference 默认）');
  lines.push('新规则: 实测档位优先 + 同档取最小 + 码率下限守卫（preferSmallerSameResolution）');
  lines.push('档位标记: * = 实测不足，按声明标签回退（标签同样参与新旧两列排序）');
  lines.push('精确数值（size_bytes / bitrateBps / floorBps）见 --json；表格里是人类可读换算');
  if (report.mediaColumnsPresent) {
    lines.push('实测列: width/height/duration_seconds/video_codec 存在');
  } else {
    lines.push('实测列: candidates 缺少 width/height/duration_seconds/video_codec（migration 032 未迁移）');
  }
  if (report.degraded) lines.push(`提示: ${report.degradedHint}`);
  if (report.settings.preferSmallerSameResolution !== undefined) {
    lines.push(
      `线上开关 preferSmallerSameResolution = ${report.settings.preferSmallerSameResolution}` +
        (report.settings.preferSmallerSameResolution === false
          ? '（关闭时线上仍是旧规则，本工具的新规则列只是预演）'
          : ''),
    );
  }
  lines.push('');

  for (const [index, unit] of report.units.entries()) {
    const prefNote =
      unit.preference === null
        ? unit.preferenceConflict
          ? ' · pref=冲突(多订阅不一致，按绝对排序)'
          : ' · pref=无(绝对排序)'
        : ` · pref=${unit.preference}`;
    lines.push(
      `[${index + 1}/${report.units.length}] ${unitLabel(unit)} · 候选 ${unit.candidateCount}${prefNote}`,
    );
    for (const candidate of unit.candidates) lines.push(`  ${renderCandidateLine(candidate, unit)}`);
    const oldPick = unit.oldCandidate;
    const newPick = unit.newCandidate;
    lines.push(
      `  旧选中: ${oldPick === null ? '—' : `#${oldPick.id} 声明 ${oldPick.quality ?? '—'} / 档位 ${tierLabel(oldPick)} / ${formatBytes(oldPick.sizeBytes)}`}`,
    );
    lines.push(
      `  新选中: ${newPick === null ? '—' : `#${newPick.id} 声明 ${newPick.quality ?? '—'} / 档位 ${tierLabel(newPick)} / ${formatBytes(newPick.sizeBytes)}`}`,
    );
    lines.push(
      `  节省: ${
        unit.savingBytes === null
          ? '不可算（体积缺失）'
          : unit.savingBytes < 0
            ? `增加 ${formatInt(-unit.savingBytes)} B（${formatBytes(-unit.savingBytes)}）`
            : `${formatInt(unit.savingBytes)} B（${formatBytes(unit.savingBytes)}）`
      }`,
    );
    lines.push('');
  }

  const summary = report.summary;
  lines.push('汇总');
  lines.push(
    `  单元总数: ${summary.unitCount}${summary.limited ? `（--limit 截断，全库 ${summary.totalUnitCount} 个单元）` : ''}`,
  );
  lines.push(`  ≥2 候选的单元: ${summary.multiCandidateUnits}`);
  lines.push(`  旧规则总选中体积: ${formatInt(summary.oldTotalBytes)} B（${formatBytes(summary.oldTotalBytes)}）`);
  lines.push(`  新规则总选中体积: ${formatInt(summary.newTotalBytes)} B（${formatBytes(summary.newTotalBytes)}）`);
  lines.push(
    `  净可省: ${formatInt(summary.savingBytes)} B（${formatBytes(summary.savingBytes)}，${summary.savingPercent.toFixed(2)}%）`,
  );
  lines.push(
    `  单单元最大节省: ${formatInt(summary.largestSavingBytes)} B（${formatBytes(summary.largestSavingBytes)}${summary.largestSavingUnit === null ? '' : `，${summary.largestSavingUnit}`}）`,
  );
  if (summary.regressedUnits > 0) {
    lines.push(
      `  反而变大的单元: ${summary.regressedUnits}（新规则按实测档位/码率守卫挑了更大但更可信的候选，通常意味着旧选中的声明标签虚标）`,
    );
  }
  if (summary.unknownSizeUnits > 0) {
    lines.push(`  体积缺失、节省不可算的单元: ${summary.unknownSizeUnits}`);
  }
  lines.push(
    `  width/height 为 NULL 的行: ${summary.nullDimensionRows}/${summary.candidateRows}（${summary.nullDimensionPercent.toFixed(2)}%）`,
  );
  if (report.degraded) {
    lines.push(`  ${report.degradedHint}`);
    lines.push('  说明: 因实测列全空，两列选中的个体只会因声明标签/体积差异而不同；');
    lines.push('  跑过一轮扫描（并把 migration 032 落库）后本表才会按真实像素分档。');
  }
  lines.push(
    `  已排除: 综艺分段行 ${summary.segmentRowsExcluded} 行、无集号的锚点行 ${summary.anchorRowsExcluded} 行`,
  );
  return lines.join('\n');
}

/* ------------------------------------------------------------------ main */

function buildReport(options) {
  const db = openReadOnly(options.db);
  try {
    const columns = candidateColumns(db);
    const mediaColumnsPresent = MEDIA_COLUMNS.every((column) => columns.has(column));
    const rows = selectCandidateRows(db, mediaColumnsPresent);
    const segmentRowsExcluded = countRows(db, `${USABLE_PREDICATE} AND c.segment_index IS NOT NULL`);
    const anchorRowsExcluded = countRows(
      db,
      `${USABLE_PREDICATE} AND c.episode_number IS NULL AND c.segment_index IS NULL`,
    );
    const allUnits = groupUnits(rows);
    // 分组自检先于任何统计/渲染：KEY 写错时必须失败，不能给出一份"看起来合理"的
    // 省流量结论。人类可读与 --json 两条路径都走这里。
    assertUnitIntegrity(allUnits);
    const limited = options.limit === null ? allUnits : allUnits.slice(0, options.limit);
    const units = limited.map((unit) => auditUnit(unit, options.quality));

    let oldTotalBytes = 0;
    let newTotalBytes = 0;
    let savingBytes = 0;
    let largestSavingBytes = 0;
    let largestSavingUnit = null;
    let regressedUnits = 0;
    let unknownSizeUnits = 0;
    for (const unit of units) {
      if (unit.oldSizeBytes === null || unit.newSizeBytes === null) {
        unknownSizeUnits += 1;
        continue;
      }
      oldTotalBytes += unit.oldSizeBytes;
      newTotalBytes += unit.newSizeBytes;
      const saving = unit.savingBytes ?? 0;
      savingBytes += saving;
      if (saving < 0) regressedUnits += 1;
      if (saving > largestSavingBytes) {
        largestSavingBytes = saving;
        largestSavingUnit = unitLabel(unit);
      }
    }

    let nullDimensionRows = 0;
    let candidateRows = 0;
    for (const unit of units) {
      for (const candidate of unit.candidates) {
        candidateRows += 1;
        if (candidate.width === null || candidate.height === null) nullDimensionRows += 1;
      }
    }

    const degraded = !mediaColumnsPresent || (candidateRows > 0 && nullDimensionRows === candidateRows);
    const settings = readSettings(db);
    return {
      generatedAt: new Date().toISOString(),
      db: options.db,
      mediaColumnsPresent,
      degraded,
      degradedHint: degraded ? DEGRADED_HINT : null,
      qualityOverride: options.quality,
      settings,
      summary: {
        unitCount: units.length,
        totalUnitCount: allUnits.length,
        limited: options.limit !== null && allUnits.length > units.length,
        multiCandidateUnits: units.filter((unit) => unit.candidateCount >= 2).length,
        candidateRows,
        nullDimensionRows,
        nullDimensionPercent: candidateRows === 0 ? 0 : (nullDimensionRows / candidateRows) * 100,
        oldTotalBytes,
        newTotalBytes,
        savingBytes,
        savingPercent: oldTotalBytes === 0 ? 0 : (savingBytes / oldTotalBytes) * 100,
        largestSavingBytes,
        largestSavingUnit,
        regressedUnits,
        unknownSizeUnits,
        segmentRowsExcluded,
        anchorRowsExcluded,
      },
      units,
    };
  } finally {
    db.close();
  }
}

/**
 * 线上开关只读一次，用来解释「新规则列是不是已经在跑」。表可能不存在（老库/裁剪库）
 * 或键缺失（用默认值），两种情况都只影响展示。
 */
function readSettings(db) {
  const settings = {};
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")
      .all();
    if (tables.length === 0) return settings;
    const row = db
      .prepare("SELECT value FROM app_settings WHERE key = 'preferSmallerSameResolution'")
      .get();
    if (row && row.value !== null && row.value !== undefined) {
      const raw = String(row.value).trim();
      settings.preferSmallerSameResolution = raw === '1' || raw === 'true';
    }
  } catch {
    /* settings 只用于展示；读不到就当作未知 */
  }
  return settings;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.selfCheck) {
    // 自检不碰数据库：合成行直接过 groupUnits + assertUnitIntegrity。
    try {
      const cases = runSelfCheck();
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ selfCheck: 'ok', cases }, null, 2)}\n`);
      } else {
        process.stdout.write(`分组自检通过：${cases.length}/${cases.length} 用例\n`);
        for (const item of cases) process.stdout.write(`  ok  ${item.name}\n`);
      }
    } catch (error) {
      process.stderr.write(
        `自检失败: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
    return;
  }
  let report;
  try {
    report = buildReport(options);
  } catch (error) {
    process.stderr.write(`对账失败: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderReport(report)}\n`);
  }
}

// 直接执行时跑 main；被 import（自检/验收脚本）时只导出纯函数，不碰数据库。
if (import.meta.main) main();

export { groupUnits, assertUnitIntegrity, runSelfCheck, buildReport, unitKeyOf };

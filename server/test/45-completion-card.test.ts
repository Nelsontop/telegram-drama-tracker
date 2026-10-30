import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCompletionCard } from '../src/services/qq/progress.ts';
import type { CoverageDTO } from '../src/services/coverage.ts';

/**
 * QQ completion card (pure function).
 *
 * `嫁金钗` production case: total 33, start 20, only 20-23 aired+archived. The
 * old card said "已全部完成 / 共 4 集已入库" because the observed aired boundary
 * (23) was treated as the end of the series. The card must instead say "已追平
 * 更新" and name the archived episodes.
 */

type CardCoverage = Pick<
  CoverageDTO,
  'have' | 'total' | 'totalKnown' | 'missingTotal' | 'knownAiredEpisode' | 'season'
>;

function coverage(overrides: Partial<CardCoverage> = {}): CardCoverage {
  return {
    have: 0,
    total: 0,
    totalKnown: true,
    missingTotal: 0,
    knownAiredEpisode: 0,
    season: 1,
    ...overrides,
  };
}

test('完成卡: 33 集剧追平到第 23 集 → 已追平更新并列出 20-23 集', () => {
  const text = buildCompletionCard({
    dramaTitle: '嫁金钗',
    coverage: coverage({ have: 4, total: 33, missingTotal: 0, knownAiredEpisode: 23 }),
    archivedEpisodes: [20, 21, 22, 23],
    liveTasks: 0,
  });
  assert.equal(text, '✅ 《嫁金钗》已追平更新\n\n📺 第 20-23 集已入库（共 4 集）');
});

test('完成卡: 全剧完结（have >= total）→ 已全部完成', () => {
  const text = buildCompletionCard({
    dramaTitle: '测试剧',
    coverage: coverage({ have: 2, total: 2, knownAiredEpisode: 2 }),
    archivedEpisodes: [1, 2],
    liveTasks: 0,
  });
  assert.equal(text, '✅ 《测试剧》已全部完成\n\n📺 第 1-2 集已入库（共 2 集）');
});

test('完成卡: 缺集不连续时压缩成 20、22-23', () => {
  const text = buildCompletionCard({
    dramaTitle: '嫁金钗',
    coverage: coverage({ have: 3, total: 33, knownAiredEpisode: 23 }),
    archivedEpisodes: [20, 22, 23],
    liveTasks: 0,
  });
  assert.equal(text, '✅ 《嫁金钗》已追平更新\n\n📺 第 20、22-23 集已入库（共 3 集）');
});

test('完成卡: 未追平（还有缺集 / 仍有在跑任务 / 总集数未知）→ null', () => {
  const base = {
    dramaTitle: '嫁金钗',
    archivedEpisodes: [20, 21, 22, 23],
  };
  assert.equal(
    buildCompletionCard({
      ...base,
      coverage: coverage({ have: 4, total: 33, missingTotal: 1, knownAiredEpisode: 23 }),
      liveTasks: 0,
    }),
    null,
    'missingTotal > 0 must not emit a completion card',
  );
  assert.equal(
    buildCompletionCard({
      ...base,
      coverage: coverage({ have: 4, total: 33, missingTotal: 0, knownAiredEpisode: 23 }),
      liveTasks: 1,
    }),
    null,
    'live tasks must not emit a completion card',
  );
  assert.equal(
    buildCompletionCard({
      ...base,
      coverage: coverage({
        have: 4,
        total: 4,
        totalKnown: false,
        missingTotal: 0,
        knownAiredEpisode: 23,
      }),
      liveTasks: 0,
    }),
    null,
    'unknown total must not claim completion',
  );
});

test('完成卡: 无法解析集号时回退到计数文案（措辞仍区分追平/完结）', () => {
  assert.equal(
    buildCompletionCard({
      dramaTitle: '嫁金钗',
      coverage: coverage({ have: 4, total: 33, knownAiredEpisode: 23 }),
      archivedEpisodes: [],
      liveTasks: 0,
    }),
    '✅ 《嫁金钗》已追平更新\n\n📺 共 4 集已入库',
  );
  assert.equal(
    buildCompletionCard({
      dramaTitle: '测试剧',
      coverage: coverage({ have: 2, total: 2, knownAiredEpisode: 2 }),
      archivedEpisodes: [],
      liveTasks: 0,
    }),
    '✅ 《测试剧》已全部完成\n\n📺 共 2 集已入库',
  );
});

test('完成卡: 纯文本、无 SxxEyy、长度不超过 900', () => {
  const text = buildCompletionCard({
    dramaTitle: '嫁金钗',
    coverage: coverage({ have: 4, total: 33, knownAiredEpisode: 23 }),
    archivedEpisodes: [20, 21, 22, 23],
    liveTasks: 0,
  });
  assert.ok(text);
  assert.doesNotMatch(text, /\*\*|```|【P/);
  assert.doesNotMatch(text, /S\d\dE\d\d/);
  assert.ok(text.length <= 900);
});

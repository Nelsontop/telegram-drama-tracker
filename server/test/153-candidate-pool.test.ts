/**
 * 153 — Candidate pool owner (D2).
 *
 * `services/candidates.ts` owns the row shape, the one download gate
 * (`verdict='matched' OR review_state='confirmed'`), the subscription size
 * floor, the blocked-reason answers and every candidate write intent/CAS.
 * This suite drives that interface directly and pins the two allowed changes:
 * watch-plan counts confirmed candidates as usable units, and pinned small-file
 * answers use the subscription floor.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';
import {
  backfillCandidateSegmentMetadata,
  candidateGateBlock,
  candidateStatsForSubscription,
  confirmCandidateIdentity,
  deleteMachineCandidates,
  dropSubscriptionCandidates,
  explicitCandidateBlock,
  findCandidate,
  findCandidateIdByAttachment,
  insertReusedCandidate,
  isAutoCandidate,
  isBelowSizeFloor,
  isExcludedAutoCandidate,
  isRetiredCandidate,
  isSizeFloorExcludedCandidate,
  isUsable,
  rejectCandidateRow,
  relinkExcludedContinuation,
  retireAutoCandidate,
  sizeFloorBytesForSubscription,
  updateCandidateQuality,
  upsertBotCandidate,
  upsertIngestedCandidate,
  upsertPreviewCandidate,
  type CandidateRow,
} from '../src/services/candidates.ts';
import { readWatchFacts, decideWatchStep } from '../src/services/qq/watch-plan.ts';

interface Scene {
  t: TestApp;
  addDrama(input?: { title?: string; allowSmallFiles?: boolean }): {
    dramaId: number;
    subscriptionId: number;
    sourceId: number;
  };
  addCandidate(input: {
    subscriptionId: number;
    sourceId: number;
    dramaId: number;
    episode?: number | null;
    sizeBytes?: number | null;
    verdict?: string;
    reason?: string;
    reviewState?: string;
    quality?: string | null;
  }): number;
  close(): Promise<void>;
}

let seq = 0;

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({ minDownloadSizeMb: 0 });
  seq += 1;
  const tag = `pool-${seq}`;
  const addDrama: Scene['addDrama'] = (input = {}) => {
    const stamp = nowIso();
    const sourceId = Number(
      run(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '候选池频道', NULL, 'healthy', NULL, ?, ?)`,
        `${tag}-src-${Math.random()}`,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const dramaId = Number(
      run(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES (?, 2026, 12, 'watching', 'tv', ?, ?)`,
        input.title ?? '候选池测试剧',
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const subscriptionId = seedSubscription({
      dramaId,
      sourceId,
      allowSmallFiles: input.allowSmallFiles === true,
      at: stamp,
    });
    return { dramaId, subscriptionId, sourceId };
  };

  const addCandidate: Scene['addCandidate'] = (input) => {
    const stamp = nowIso();
    const key = `${tag}-${Math.random()}`;
    return Number(
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '候选池', ?, ?, ?, 'ep.mp4', ?, ?, ?, 1, ?, ?, ?)`,
        input.subscriptionId,
        input.sourceId,
        input.dramaId,
        key,
        `https://t.me/pool/${key}`,
        input.quality === undefined ? '1080p' : input.quality,
        input.sizeBytes === undefined ? 4096 : input.sizeBytes,
        `att-${key}`,
        input.verdict ?? 'matched',
        input.reason ?? '测试候选',
        input.reviewState ?? 'auto',
        input.episode === undefined ? 1 : input.episode,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
  };

  return { t, addDrama, addCandidate, close: () => t.close() };
}

function rowOf(id: number): CandidateRow {
  const row = findCandidate(id);
  assert.ok(row, `candidate ${id} must exist`);
  return row;
}

test('gate / 阻塞原因 / size floor：单一 owner 的完整矩阵', async () => {
  const scene = await createScene();
  try {
    const base = scene.addDrama();
    const make = (verdict: string, reviewState: string, sizeBytes: number | null = 4096): CandidateRow =>
      rowOf(
        scene.addCandidate({
          ...base,
          verdict,
          reviewState,
          sizeBytes,
        }),
      );
    const matched = make('matched', 'auto');
    const confirmed = make('needs_review', 'confirmed');
    const excluded = make('excluded', 'auto');
    const pending = make('needs_review', 'auto');
    const rejected = make('matched', 'rejected');

    assert.equal(isUsable(matched), true);
    assert.equal(isUsable(confirmed), true, '人工确认优先于 verdict');
    assert.equal(isUsable(excluded), false);
    assert.equal(isUsable(pending), false);
    assert.equal(isUsable(rejected), true, 'verdict=matched 仍满足 gate（旧行为）');

    assert.equal(isRetiredCandidate(excluded), true);
    assert.equal(isRetiredCandidate(rejected), true);
    assert.equal(isRetiredCandidate(matched), false);
    assert.equal(explicitCandidateBlock(excluded), 'candidate_excluded');
    assert.equal(explicitCandidateBlock(pending), 'candidate_needs_confirmation');
    assert.equal(explicitCandidateBlock(confirmed), null);

    const mode = { mode: 'scheduled' as const, subscriptionId: base.subscriptionId };
    assert.equal(candidateGateBlock(matched, mode), null);
    assert.equal(candidateGateBlock(excluded, mode), 'rejected_candidate');
    assert.equal(candidateGateBlock(rejected, mode), 'rejected_candidate');
    const manual = { mode: 'manual' as const, subscriptionId: base.subscriptionId };
    assert.equal(candidateGateBlock(excluded, manual), 'candidate_excluded');
    assert.equal(candidateGateBlock(pending, manual), 'candidate_needs_confirmation');
    assert.equal(candidateGateBlock(confirmed, manual), null);
    assert.equal(candidateGateBlock(matched, { mode: 'forced', subscriptionId: base.subscriptionId }), null);

    // 订阅 floor：0 = 关闭/豁免；allow_small_files=1 返回 0。
    updateSettings({ minDownloadSizeMb: 1 });
    assert.equal(sizeFloorBytesForSubscription(base.subscriptionId), 1024 * 1024);
    assert.equal(sizeFloorBytesForSubscription(999_999), 0);
    const small = make('matched', 'auto', 4096);
    assert.equal(isBelowSizeFloor(small, 1024 * 1024), true);
    assert.equal(candidateGateBlock(small, manual), 'size_floor');
    assert.equal(isBelowSizeFloor({ size_bytes: 0 }, 1024 * 1024), false);
    assert.equal(isBelowSizeFloor({ size_bytes: null }, 1024 * 1024), false);
    assert.equal(isBelowSizeFloor(small, 0), false);
    assert.equal(isSizeFloorExcludedCandidate(excluded), false);
    assert.equal(isSizeFloorExcludedCandidate({ ...excluded, reason: '最小下载限制 1 MiB' }), true);

    const bypass = scene.addDrama({ allowSmallFiles: true });
    assert.equal(sizeFloorBytesForSubscription(bypass.subscriptionId), 0);
    const bypassSmall = rowOf(
      scene.addCandidate({ ...bypass, verdict: 'matched', reviewState: 'auto', sizeBytes: 4096 }),
    );
    assert.equal(
      candidateGateBlock(bypassSmall, { mode: 'manual', subscriptionId: bypass.subscriptionId }),
      null,
      'allow_small_files=1 时订阅 floor 为 0',
    );
  } finally {
    await scene.close();
  }
});

test('watch-plan candidateStats：confirmed 候选按可用 gate 计入（允许变化 1）', async () => {
  const scene = await createScene();
  try {
    const base = scene.addDrama();
    scene.addCandidate({ ...base, verdict: 'matched', reviewState: 'auto', episode: 1 });
    scene.addCandidate({ ...base, verdict: 'needs_review', reviewState: 'confirmed', episode: 2 });
    scene.addCandidate({ ...base, verdict: 'needs_review', reviewState: 'confirmed', episode: 2 });
    scene.addCandidate({ ...base, verdict: 'needs_review', reviewState: 'auto', episode: 3 });
    scene.addCandidate({ ...base, verdict: 'needs_review', reviewState: 'auto', episode: 4 });
    const stats = candidateStatsForSubscription(base.subscriptionId);
    assert.equal(stats.matched, 2, 'matched ep1 + confirmed ep2（同单元去重）');
    assert.equal(stats.needsReview, 4, 'needs_review 计数保持原口径');

    // 仅 confirmed（无 verdict=matched）也必须被 watch-plan 视为已有可用候选，
    // 不再误触 rescan-without-quality。
    const confirmedOnly = scene.addDrama();
    scene.addCandidate({
      ...confirmedOnly,
      verdict: 'needs_review',
      reviewState: 'confirmed',
      episode: 1,
    });
    const facts = readWatchFacts().snapshot({
      dramaId: confirmedOnly.dramaId,
      subscriptionId: confirmedOnly.subscriptionId,
    });
    assert.equal(facts.candidateStats.matched, 1);
    const decision = decideWatchStep({
      phase: 'subscribe-after-scan',
      facts,
      qualityFallback: false,
      scanError: null,
    });
    assert.deepEqual(decision, { kind: 'stay' });
  } finally {
    await scene.close();
  }
});

test('写入意图与人工决定守卫：ingest/preview/confirm/reject/quality/retire/relink/bot', async () => {
  const scene = await createScene();
  try {
    const base = scene.addDrama();
    // 1) preview upsert：auto 行跟随 matcher；确认后 review_state/季集保持人工值。
    upsertPreviewCandidate(base.subscriptionId, base.sourceId, base.dramaId, {
      messageKey: 'm-preview',
      messageLink: null,
      rawText: '预览',
      parsed: { season: 1, episode: 1, episodeRange: null, quality: '1080p', collection: false },
      quality: '1080p',
      sizeBytes: 4096,
      media: { width: null, height: null, durationSeconds: null, videoCodec: null },
      attachmentKey: 'a1',
      attachmentName: 'ep1.mp4',
      verdict: 'needs_review',
      reason: '待确认',
      reviewState: 'needs_review',
      seasonNumber: 1,
      episodeNumber: 1,
    });
    const previewId = findCandidateIdByAttachment(base.subscriptionId, 'm-preview', 'a1');
    assert.ok(previewId !== null);
    let row = rowOf(previewId);
    assert.equal(row.verdict, 'needs_review');
    assert.equal(row.review_state, 'needs_review');
    confirmCandidateIdentity({
      candidateId: previewId,
      seasonNumber: 1,
      episodeNumber: 5,
      airDate: null,
      part: null,
      at: '2030-01-01T00:00:00.000Z',
    });
    upsertPreviewCandidate(base.subscriptionId, base.sourceId, base.dramaId, {
      messageKey: 'm-preview',
      messageLink: null,
      rawText: '预览再次',
      parsed: { season: 2, episode: 2, episodeRange: null, quality: '720p', collection: false },
      quality: '720p',
      sizeBytes: 8192,
      media: { width: 1920, height: 1080, durationSeconds: 60, videoCodec: 'h264' },
      attachmentKey: 'a1',
      attachmentName: 'ep1-720.mp4',
      verdict: 'excluded',
      reason: '规则更新',
      reviewState: 'needs_review',
      seasonNumber: 2,
      episodeNumber: 2,
    });
    row = rowOf(previewId);
    assert.equal(row.review_state, 'confirmed', '人工确认不被预览覆盖');
    assert.equal(row.season_number, 1, 'confirmed 行的季保持');
    assert.equal(row.episode_number, 5, 'confirmed 行的集保持');
    assert.equal(row.verdict, 'excluded', 'verdict 仍由 matcher 刷新（旧 CASE 行为）');
    assert.equal(row.quality, '720p');

    // 2) scan ingest upsert：auto 行可刷新；confirmed 行保持不变。
    const ingestInput = (verdict: string, reviewState: string, reason: string) => ({
      subscriptionId: base.subscriptionId,
      sourceId: base.sourceId,
      dramaId: base.dramaId,
      messageKey: 'm-ingest',
      messageLink: null,
      rawText: '扫描',
      parsedSeason: 1,
      parsedEpisode: 1,
      parsedRangeFrom: null,
      parsedRangeTo: null,
      parsedQuality: '1080p',
      parsedCollection: false,
      quality: '1080p',
      sizeBytes: 4096,
      media: { width: null, height: null, durationSeconds: null, videoCodec: null },
      attachmentKey: 'a-ingest',
      attachmentName: 'ingest.mp4',
      verdict,
      reason,
      reviewState,
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: null,
      part: null,
      segmentIndex: null,
      segmentBase: null,
      at: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(upsertIngestedCandidate(ingestInput('matched', 'auto', '初扫')), true);
    assert.equal(upsertIngestedCandidate(ingestInput('matched', 'auto', '初扫')), false, '无变化时不写');
    const ingestId = findCandidateIdByAttachment(base.subscriptionId, 'm-ingest', 'a-ingest');
    assert.ok(ingestId !== null);
    assert.equal(upsertIngestedCandidate(ingestInput('excluded', 'auto', '规则变化')), true);
    assert.equal(rowOf(ingestId).reason, '规则变化');
    confirmCandidateIdentity({
      candidateId: ingestId,
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: null,
      part: null,
      at: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(
      upsertIngestedCandidate(ingestInput('matched', 'auto', '再扫')),
      false,
      'confirm 后扫描不得覆盖',
    );
    assert.equal(rowOf(ingestId).verdict, 'excluded');
    assert.equal(rowOf(ingestId).review_state, 'confirmed');

    // 3) reject / quality / retire CAS / relink / bot import.
    rejectCandidateRow(ingestId, '人工排除：画质差', '2030-01-01T00:00:00.000Z');
    assert.equal(rowOf(ingestId).review_state, 'rejected');
    assert.equal(rowOf(ingestId).reason, '人工排除：画质差');
    updateCandidateQuality(ingestId, '2160p', '2030-01-01T00:00:00.000Z');
    assert.equal(rowOf(ingestId).quality, '2160p');

    const autoRetire = scene.addCandidate({ ...base, verdict: 'matched', reviewState: 'auto' });
    assert.equal(isAutoCandidate(rowOf(autoRetire)), true);
    assert.equal(retireAutoCandidate(autoRetire, '自动重试失败', '2030-01-01T00:00:00.000Z'), true);
    assert.equal(rowOf(autoRetire).verdict, 'excluded');
    assert.equal(rowOf(autoRetire).review_state, 'rejected');
    const confirmedRetire = scene.addCandidate({
      ...base,
      verdict: 'needs_review',
      reviewState: 'confirmed',
    });
    assert.equal(isAutoCandidate(rowOf(confirmedRetire)), false);
    assert.equal(retireAutoCandidate(confirmedRetire, '不应写入', '2030-01-01T00:00:00.000Z'), false);
    assert.equal(rowOf(confirmedRetire).review_state, 'confirmed');

    const relink = rowOf(
      scene.addCandidate({ ...base, verdict: 'excluded', reviewState: 'auto', episode: 2 }),
    );
    assert.equal(isExcludedAutoCandidate(relink), true);
    backfillCandidateSegmentMetadata(relink.id, 2, 'group-1');
    assert.equal(rowOf(relink.id).segment_index, 2);
    assert.equal(rowOf(relink.id).segment_base, 'group-1');
    assert.equal(
      relinkExcludedContinuation({
        candidateId: relink.id,
        seasonNumber: 1,
        episodeNumber: 2,
        airDate: null,
        part: null,
        segmentIndex: 2,
        segmentBase: 'group-1',
        reason: '分段续传（seg2）',
        at: '2030-01-01T00:00:00.000Z',
      }),
      true,
    );
    assert.equal(rowOf(relink.id).verdict, 'matched');
    const humanExcluded = rowOf(
      scene.addCandidate({ ...base, verdict: 'excluded', reviewState: 'rejected' }),
    );
    assert.equal(isExcludedAutoCandidate(humanExcluded), false);
    assert.equal(
      relinkExcludedContinuation({
        candidateId: humanExcluded.id,
        seasonNumber: 1,
        episodeNumber: 2,
        airDate: null,
        part: null,
        segmentIndex: 2,
        segmentBase: 'group-1',
        reason: '不应覆盖',
        at: '2030-01-01T00:00:00.000Z',
      }),
      false,
    );

    const botExisting = scene.addCandidate({
      ...base,
      verdict: 'needs_review',
      reviewState: 'auto',
    });
    const botId = upsertBotCandidate({
      existingId: botExisting,
      subscriptionId: base.subscriptionId,
      sourceId: base.sourceId,
      dramaId: base.dramaId,
      messageKey: 'm-bot',
      messageLink: 'https://t.me/bot?start=1',
      rawText: '机器人',
      sizeBytes: 1234,
      attachmentKey: 'a-bot',
      attachmentName: 'bot.mp4',
      episodeNumber: 7,
      at: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(botId, botExisting);
    assert.equal(rowOf(botId).verdict, 'matched');
    assert.equal(rowOf(botId).review_state, 'confirmed');
    assert.equal(rowOf(botId).episode_number, 7);
    const botNewId = upsertBotCandidate({
      existingId: null,
      subscriptionId: base.subscriptionId,
      sourceId: base.sourceId,
      dramaId: base.dramaId,
      messageKey: 'm-bot-2',
      messageLink: 'https://t.me/bot?start=2',
      rawText: '机器人2',
      sizeBytes: 1234,
      attachmentKey: 'a-bot-2',
      attachmentName: 'bot2.mp4',
      episodeNumber: 8,
      at: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(rowOf(botNewId).review_state, 'confirmed');

    // 4) 批量删除入口：机器 verdict / 整订阅清空。
    const drop = scene.addDrama();
    const keepHuman = scene.addCandidate({ ...drop, verdict: 'needs_review', reviewState: 'confirmed' });
    scene.addCandidate({ ...drop, verdict: 'matched', reviewState: 'auto' });
    scene.addCandidate({ ...drop, verdict: 'needs_review', reviewState: 'needs_review' });
    deleteMachineCandidates(drop.subscriptionId);
    assert.equal(findCandidate(keepHuman)?.review_state, 'confirmed');
    assert.equal(
      get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?',
        drop.subscriptionId,
      )?.n,
      1,
    );
    dropSubscriptionCandidates(drop.subscriptionId);
    assert.equal(
      get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?',
        drop.subscriptionId,
      )?.n,
      0,
    );
  } finally {
    await scene.close();
  }
});

test('insertReusedCandidate：已存在的冲突键不覆盖；新行 matched/auto', async () => {
  const scene = await createScene();
  try {
    const base = scene.addDrama();
    const input = {
      subscriptionId: base.subscriptionId,
      sourceId: base.sourceId,
      dramaId: base.dramaId,
      messageKey: 'm-reuse',
      messageLink: null,
      rawText: '复用',
      parsedSeason: 1,
      parsedEpisode: 1,
      parsedRangeFrom: null,
      parsedRangeTo: null,
      parsedQuality: '1080p',
      parsedCollection: false,
      quality: '1080p',
      sizeBytes: 4096,
      media: { width: null, height: null, durationSeconds: null, videoCodec: null },
      attachmentKey: 'a-reuse',
      attachmentName: 'reuse.mp4',
      reason: '跨来源复用',
      seasonNumber: 1,
      episodeNumber: 1,
      at: '2030-01-01T00:00:00.000Z',
    };
    assert.equal(insertReusedCandidate(input), true);
    const id = findCandidateIdByAttachment(base.subscriptionId, 'm-reuse', 'a-reuse');
    assert.ok(id !== null);
    assert.equal(rowOf(id).verdict, 'matched');
    assert.equal(rowOf(id).review_state, 'auto');
    assert.equal(insertReusedCandidate({ ...input, reason: '再次复用' }), false);
    assert.equal(rowOf(id).reason, '跨来源复用', 'ON CONFLICT DO NOTHING 不改旧行');
  } finally {
    await scene.close();
  }
});

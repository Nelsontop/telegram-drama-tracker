/**
 * Candidate `?verdict=` filter (size-blocked candidates surfacing).
 *
 * Covers `listCandidates(dramaId, reviewState?, verdict?)` and
 * `GET /api/dramas/:id/candidates?verdict=...`:
 * - verdict alone narrows to one matcher outcome;
 * - verdict + reviewState combine with AND;
 * - absent verdict keeps the previous "all candidates" behaviour;
 * - unknown verdict is a 400 client error.
 *
 * Run: node --test server/test/57-candidate-verdict-filter.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestApp,
  seedSubscription,
  type TestApp,
} from '../src/testing/harness.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { listCandidates, type CandidateDTO } from '../src/services/catalog.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

const CHANNEL_KEY = 'verdictchannel';
const DRAMA_TITLE = '体积门槛测试剧';

interface ErrorBody {
  error: { code: string; message: string };
}

interface CandidateSpec {
  messageKey: string;
  verdict: string;
  reviewState: string;
  episode: number;
  sizeBytes: number | null;
  reason: string;
}

/**
 * One candidate per matcher outcome, plus a second excluded row to prove AND and a
 * matched-then-human-rejected row (`verdict` is what the matcher decided;
 * `catalog.rejectCandidate` only moves `review_state`, so a rejected row keeps the
 * matcher's verdict — a `?verdict=` filter therefore still lists it).
 */
const CANDIDATE_SPECS: CandidateSpec[] = [
  {
    messageKey: 'vm001',
    verdict: 'matched',
    reviewState: 'auto',
    episode: 1,
    sizeBytes: 2_500_000_000,
    reason: '命中剧名与集号',
  },
  {
    messageKey: 'vm002',
    verdict: 'needs_review',
    reviewState: 'auto',
    episode: 2,
    sizeBytes: 2_600_000_000,
    reason: '命中剧名但未识别集号',
  },
  {
    messageKey: 'vm003',
    verdict: 'excluded',
    reviewState: 'auto',
    episode: 3,
    sizeBytes: 590_000_000,
    reason: '文件体积 563 MiB 小于最小下载限制 800 MiB，已跳过',
  },
  {
    messageKey: 'vm004',
    verdict: 'matched',
    reviewState: 'rejected',
    episode: 4,
    sizeBytes: 2_700_000_000,
    reason: '人工排除：与已有资源重复',
  },
  {
    messageKey: 'vm005',
    verdict: 'excluded',
    reviewState: 'confirmed',
    episode: 5,
    sizeBytes: 600_000_000,
    reason: '文件体积 572 MiB 小于最小下载限制 800 MiB，已跳过',
  },
];

function insertSource(channelKey: string): number {
  const now = nowIso();
  return Number(
    run(
      'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      channelKey,
      '测试追剧频道',
      'healthy',
      now,
      now,
    ).lastInsertRowid,
  );
}

function insertSubscription(dramaId: number, sourceId: number): number {
  return seedSubscription({ dramaId, sourceId, enabled: false, at: nowIso() });
}

function insertCandidate(
  spec: CandidateSpec,
  ids: { dramaId: number; sourceId: number; subscriptionId: number },
): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ids.subscriptionId,
        ids.sourceId,
        ids.dramaId,
        spec.messageKey,
        `https://t.me/${CHANNEL_KEY}/${spec.messageKey}`,
        `${DRAMA_TITLE} 第${spec.episode}集 2160p`,
        '2160p',
        spec.sizeBytes,
        `${spec.messageKey}-attachment`,
        `${spec.messageKey}.mp4`,
        spec.verdict,
        spec.reason,
        spec.reviewState,
        1,
        spec.episode,
        now,
        now,
      ).lastInsertRowid,
  );
}

interface VerdictHarness {
  t: TestApp;
  dramaId: number;
}

async function setupVerdictHarness(): Promise<VerdictHarness> {
  const t = await createTestApp({ initialized: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  try {
    const created = await t.client.post('/api/dramas', {
      title: DRAMA_TITLE,
      totalEpisodes: 12,
      status: 'watching',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: { id: number } }).drama.id;
    const sourceId = insertSource(CHANNEL_KEY);
    const subscriptionId = insertSubscription(dramaId, sourceId);
    for (const spec of CANDIDATE_SPECS) {
      insertCandidate(spec, { dramaId, sourceId, subscriptionId });
    }
    return { t, dramaId };
  } catch (error) {
    await t.close();
    throw error;
  }
}

async function fetchCandidates(
  harness: VerdictHarness,
  query = '',
): Promise<{ status: number; body: unknown }> {
  const response = await harness.t.client.get(
    `/api/dramas/${harness.dramaId}/candidates${query}`,
  );
  return { status: response.status, body: response.body };
}

function candidateKeys(candidates: CandidateDTO[]): string[] {
  return candidates.map((candidate) => candidate.messageKey).sort();
}

function keysOf(specs: CandidateSpec[]): string[] {
  return specs.map((spec) => spec.messageKey).sort();
}

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

test('?verdict=excluded returns only excluded candidates', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=excluded');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.equal(candidates.length, 2);
    assert.ok(candidates.every((candidate) => candidate.verdict === 'excluded'));
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'excluded')),
    );
    // Reason is carried through so the UI can show why the row was skipped.
    assert.ok(candidates.every((candidate) => candidate.reason.includes('最小下载限制')));
  } finally {
    await harness.t.close();
  }
});

test('?verdict=matched returns only matched candidates', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=matched');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'matched')),
    );
  } finally {
    await harness.t.close();
  }
});

test('?verdict & ?reviewState combine with AND', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=excluded&reviewState=auto');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(
      candidateKeys(candidates),
      keysOf(
        CANDIDATE_SPECS.filter(
          (spec) => spec.verdict === 'excluded' && spec.reviewState === 'auto',
        ),
      ),
    );

    // reviewState alone still works exactly as before.
    const reviewOnly = await fetchCandidates(harness, '?reviewState=confirmed');
    assert.equal(reviewOnly.status, 200, JSON.stringify(reviewOnly.body));
    assert.deepEqual(
      candidateKeys((reviewOnly.body as { candidates: CandidateDTO[] }).candidates),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.reviewState === 'confirmed')),
    );
  } finally {
    await harness.t.close();
  }
});

test('absent verdict keeps the previous all-candidates behaviour', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const candidates = (response.body as { candidates: CandidateDTO[] }).candidates;
    assert.deepEqual(candidateKeys(candidates), keysOf(CANDIDATE_SPECS));
  } finally {
    await harness.t.close();
  }
});

test('unknown verdict is a 400 client error', async () => {
  const harness = await setupVerdictHarness();
  try {
    const response = await fetchCandidates(harness, '?verdict=bogus');
    assert.equal(response.status, 400, JSON.stringify(response.body));
    const body = response.body as ErrorBody;
    assert.equal(body.error.code, 'bad_request');
    assert.match(body.error.message, /判定结果/);
    assert.match(body.error.message, /excluded/);

    // `rejected` used to be accepted here although no writer stores it (the reject
    // action moves `review_state`; `task-queue` writes `excluded`). The filter now
    // accepts exactly `CANDIDATE_VERDICTS`, so the stale token is a client error
    // rather than a filter that can only ever return an empty list.
    const stale = await fetchCandidates(harness, '?verdict=rejected');
    assert.equal(stale.status, 400, JSON.stringify(stale.body));
    assert.equal((stale.body as ErrorBody).error.code, 'bad_request');
    assert.match((stale.body as ErrorBody).error.message, /判定结果/);
  } finally {
    await harness.t.close();
  }
});

test('listCandidates() applies verdict and reviewState, and stays full without them', async () => {
  const harness = await setupVerdictHarness();
  try {
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, null, 'excluded')),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.verdict === 'excluded')),
    );
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, 'confirmed', 'excluded')),
      keysOf(
        CANDIDATE_SPECS.filter(
          (spec) => spec.verdict === 'excluded' && spec.reviewState === 'confirmed',
        ),
      ),
    );
    assert.deepEqual(candidateKeys(listCandidates(harness.dramaId)), keysOf(CANDIDATE_SPECS));
    assert.deepEqual(
      candidateKeys(listCandidates(harness.dramaId, 'auto')),
      keysOf(CANDIDATE_SPECS.filter((spec) => spec.reviewState === 'auto')),
    );
  } finally {
    await harness.t.close();
  }
});

/**
 * Slice 3 — search-first source discovery in `bindSourceForDrama`.
 *
 * Every test injects a fake `WebAdapter` (`setAdapterForTests`) and calls the
 * bind function directly, so query order, paging policy, translation matching
 * and the history fallback can be asserted exactly. No Telegram/LLM network
 * access: the LLM transport (when used) is an injected fake fetch.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  AdapterError,
  type ScanPage,
  type ScanRequest,
  type SearchRequest,
  type WebAdapter,
  type WebMessage,
} from '../src/adapters/types.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
} from '../src/services/qq/llm.ts';
import { resetTitleTranslationCacheForTests } from '../src/services/qq/translate.ts';
import { bindSourceForDrama, type BindInput } from '../src/services/qq/bind.ts';
import { updateSettings } from '../src/services/settings.ts';
import { setAdapterForTests } from '../src/runtime.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

// Tests control the LLM config; environment defaults would leak in.
for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

/* --------------------------------------------------------------- fixtures */

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', ?, NULL, ?, ?)`,
    )
    .run(channelKey, title, JSON.stringify(null), now, now);
  return Number(result.lastInsertRowid);
}

function message(
  messageKey: string,
  text: string,
  fileName: string,
  sizeBytes = 4096,
): WebMessage {
  return {
    messageKey,
    link: `https://t.me/channel-a/${messageKey}`,
    text,
    postedAt: '2026-10-20T12:00:00.000Z',
    attachments: [
      {
        attachmentKey: `${messageKey}-att`,
        fileName,
        sizeBytes,
        mimeType: 'video/mp4',
      },
    ],
  };
}

function page(
  messages: WebMessage[],
  options: { end?: boolean; nextCursor?: string | null } = {},
): ScanPage {
  return {
    messages,
    nextCursor: options.nextCursor ?? null,
    end: options.end ?? true,
    buildFingerprint: null,
  };
}

interface FakeAdapterHooks {
  search?: (request: SearchRequest) => Promise<ScanPage> | ScanPage;
  scan?: (request: ScanRequest) => Promise<ScanPage> | ScanPage;
}

interface FakeAdapter extends WebAdapter {
  searches: SearchRequest[];
  scans: ScanRequest[];
}

function createFakeAdapter(hooks: FakeAdapterHooks = {}): FakeAdapter {
  const searches: SearchRequest[] = [];
  const scans: ScanRequest[] = [];
  const unused = (): never => {
    throw new Error('not used');
  };
  return {
    mode: 'mock',
    searches,
    scans,
    async connect() {
      return unused();
    },
    async disconnect() {
      return unused();
    },
    async status() {
      return unused();
    },
    async getQr() {
      return unused();
    },
    async submitPassword() {
      return unused();
    },
    async listChannels() {
      return unused();
    },
    async resolveChannel() {
      return unused();
    },
    async search(request: SearchRequest) {
      searches.push(request);
      if (!hooks.search) throw new Error('search not used');
      return hooks.search(request);
    },
    async scan(request: ScanRequest) {
      scans.push(request);
      if (!hooks.scan) throw new Error('scan not used');
      return hooks.scan(request);
    },
    async download() {
      return unused();
    },
    async probe() {
      return unused();
    },
    async shutdown() {
      unused();
    },
  };
}

/* ------------------------------------------------------------------ scenes */

interface Scene {
  t: TestApp;
  sourceId: number;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    minDownloadSizeMb: 0,
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqLlmEnabled: false,
  });
  const sourceId = insertSource('channel-a', '测试频道A');
  return {
    t,
    sourceId,
    async close() {
      resetQqLlmForTests();
      resetTitleTranslationCacheForTests();
      await t.close();
    },
  };
}

function bindInput(overrides: Partial<BindInput> = {}): BindInput {
  return {
    dramaTitle: '老剧',
    aliases: [],
    totalEpisodes: null,
    defaultSourceId: null,
    preferredQuality: '2160p',
    otherDramaTitles: [],
    mediaType: 'tv',
    ...overrides,
  };
}

function fakeLlm(content: string): () => Promise<{ ok: boolean; status: number; text(): Promise<string> }> {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  });
}

/* ------------------------------------------------------------ query policy */

test('search order: tagged query first; plain query still runs until the target is reached', async () => {
  const scene = await createScene();
  try {
    const hit = message('m-1', '老剧 第1集 2160p', 'old-01.mp4');

    // Target 20 (totalEpisodes unknown): one tagged hit is not enough, so the
    // plain form of the same keyword must still be tried.
    const loose = createFakeAdapter({
      search: (request) => page(request.query === '#老剧' ? [hit] : []),
    });
    setAdapterForTests(loose);
    const looseResult = await bindSourceForDrama(bindInput({ totalEpisodes: null }));

    assert.equal(looseResult.status, 'bound');
    assert.deepEqual(
      looseResult.search.map((entry) => [entry.query, entry.kind, entry.matched]),
      [
        ['#老剧', 'tagged', 1],
        ['老剧', 'plain', 0],
      ],
      'exactly one tagged hit is below the 20-episode target, so plain is tried',
    );
    assert.deepEqual(
      loose.searches.map((request) => request.query),
      ['#老剧', '老剧'],
    );
    assert.equal(loose.scans.length, 0, 'matches found → no history fallback');
    assert.equal(looseResult.usedFallbackScan, false);

    // Target 1 (single-episode drama): the tagged hit ends the search.
    const tight = createFakeAdapter({
      search: (request) => page(request.query === '#老剧' ? [hit] : []),
    });
    setAdapterForTests(tight);
    const tightResult = await bindSourceForDrama(bindInput({ totalEpisodes: 1 }));
    assert.equal(tightResult.status, 'bound');
    assert.deepEqual(
      tight.searches.map((request) => request.query),
      ['#老剧'],
      'target reached → plain form is skipped',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ search-first hits */

test('search hit binds the source and returns seed messages/keywords without scanning history', async () => {
  const scene = await createScene();
  try {
    const hits = [1, 2, 3].map((episode) =>
      message(`ep-${episode}`, `老剧 第${episode}集 2160p`, `old-${episode}.mp4`),
    );
    const adapter = createFakeAdapter({
      search: (request) => page(request.query === '老剧' ? hits : []),
    });
    setAdapterForTests(adapter);

    const result = await bindSourceForDrama(bindInput({ totalEpisodes: 3 }));
    assert.equal(result.status, 'bound');
    assert.equal(result.sourceId, scene.sourceId);
    assert.equal(result.matchedEpisodes, 3);
    assert.equal(result.matchedMessages.length, 3);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey).sort(),
      ['ep-1', 'ep-2', 'ep-3'],
    );
    assert.deepEqual(result.matchedKeywords, ['老剧']);
    assert.equal(result.usedFallbackScan, false);
    assert.equal(adapter.scans.length, 0, 'no history scan when search matched');
    assert.equal(result.search.length, 2, 'tagged + plain only');
    assert.equal(result.search[0]?.messages, 0);
    assert.equal(result.search[1]?.messages, 3);
    assert.equal(result.search[1]?.matched, 3);
    assert.equal(result.search[1]?.pages, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- history fallback */

test('all queries empty → legacy 2-page history scan runs and can still bind', async () => {
  const scene = await createScene();
  try {
    const fallbackHit = message('deep-1', '老剧 第1集 2160p', 'old-01.mp4');
    const adapter = createFakeAdapter({
      search: () => page([]),
      scan: (request) => page(request.cursor === null ? [fallbackHit] : [], { end: true }),
    });
    setAdapterForTests(adapter);

    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.usedFallbackScan, true);
    assert.ok(adapter.scans.length > 0, 'fallback scan must be called');
    assert.equal(adapter.scans[0]?.limit, 50);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey),
      ['deep-1'],
    );
    assert.deepEqual(result.matchedKeywords, [], 'fallback scan has no query keyword');
    assert.deepEqual(
      result.search.map((entry) => entry.query),
      ['#老剧', '老剧'],
    );
  } finally {
    await scene.close();
  }
});

/* ----------------------------------------------------------- translation */

test('translation keyword is searched and accepted even without the Chinese title', async () => {
  const scene = await createScene();
  try {
    updateSettings({
      qqLlmEnabled: true,
      qqLlmBaseUrl: 'https://api.deepseek.com/v1',
      qqLlmModel: 'deepseek-chat',
      qqLlmTimeoutMs: 6000,
    });
    saveQqLlmApiKey('test-key');
    setQqLlmFetchForTests(fakeLlm('{"keywords":["Old Drama"]}'));
    resetTitleTranslationCacheForTests();

    const translatedHit = message('translated-1', 'Old Drama 第1集 1080p', 'old-drama-01.mp4');
    const adapter = createFakeAdapter({
      search: (request) => page(request.query === 'Old Drama' ? [translatedHit] : []),
    });
    setAdapterForTests(adapter);

    const result = await bindSourceForDrama(bindInput({ totalEpisodes: 1 }));
    assert.equal(result.status, 'bound');
    assert.equal(result.usedFallbackScan, false);
    assert.deepEqual(result.translation, {
      keywords: ['Old Drama'],
      source: 'llm',
      error: null,
    });
    assert.deepEqual(
      adapter.searches.map((request) => request.query),
      ['#老剧', '老剧', '#OldDrama', 'Old Drama'],
    );
    assert.equal(result.search[3]?.kind, 'translation-plain');
    assert.equal(result.search[3]?.matched, 1);
    assert.deepEqual(result.matchedKeywords, ['Old Drama']);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey),
      ['translated-1'],
    );
    assert.equal(result.matchedEpisodes, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------ translation budget reservation */

test('many aliases cannot starve the translation query (reserved budget)', async () => {
  const scene = await createScene();
  try {
    updateSettings({
      qqLlmEnabled: true,
      qqLlmBaseUrl: 'https://api.deepseek.com/v1',
      qqLlmModel: 'deepseek-chat',
      qqLlmTimeoutMs: 6000,
    });
    saveQqLlmApiKey('test-key');
    setQqLlmFetchForTests(fakeLlm('{"keywords":["Old Drama"]}'));
    resetTitleTranslationCacheForTests();

    const translatedHit = message(
      'translated-budget',
      'Old Drama 第1集 1080p',
      'old-drama-01.mp4',
    );
    const adapter = createFakeAdapter({
      search: (request) => page(request.query === 'Old Drama' ? [translatedHit] : []),
    });
    setAdapterForTests(adapter);

    // title + 5 aliases = 6 primary keywords → 12 primary queries (> the
    // primary-call cap), followed by the translation queries.
    const result = await bindSourceForDrama(
      bindInput({
        aliases: ['别名一', '别名二', '别名三', '别名四', '别名五'],
        totalEpisodes: 1,
      }),
    );

    assert.equal(result.status, 'bound');
    assert.equal(result.usedFallbackScan, false);
    assert.deepEqual(result.translation, {
      keywords: ['Old Drama'],
      source: 'llm',
      error: null,
    });
    assert.deepEqual(result.matchedKeywords, ['Old Drama']);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey),
      ['translated-budget'],
    );

    // Only executed queries are audited: 8 primary calls, then the translations.
    assert.deepEqual(
      result.search.map((entry) => entry.query),
      [
        '#老剧',
        '老剧',
        '#别名一',
        '别名一',
        '#别名二',
        '别名二',
        '#别名三',
        '别名三',
        '#OldDrama',
        'Old Drama',
      ],
    );
    assert.deepEqual(
      adapter.searches.map((request) => request.query),
      result.search.map((entry) => entry.query),
    );
    assert.equal(
      adapter.searches.filter((request) => /别名[四五]/.test(request.query)).length,
      0,
      'primary queries beyond the primary budget are skipped, not executed',
    );
    const last = result.search[result.search.length - 1];
    assert.equal(last?.kind, 'translation-plain');
    assert.equal(last?.matched, 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------- primary message budget reservation */

test('primary message budget reserves room for translation search', async () => {
  const scene = await createScene();
  try {
    updateSettings({
      qqLlmEnabled: true,
      qqLlmBaseUrl: 'https://api.deepseek.com/v1',
      qqLlmModel: 'deepseek-chat',
      qqLlmTimeoutMs: 6000,
    });
    saveQqLlmApiKey('test-key');
    setQqLlmFetchForTests(fakeLlm('{"keywords":["Old Drama"]}'));
    resetTitleTranslationCacheForTests();

    // Each primary query returns a full 50-message page that matches nothing.
    const chatter = Array.from({ length: 50 }, (_, index) =>
      message(`noise-${index}`, `日常闲聊 ${index}`, `noise-${index}.mp4`),
    );
    const translatedHit = message(
      'translated-msg-budget',
      'Old Drama 第1集 1080p',
      'old-drama-01.mp4',
    );
    const adapter = createFakeAdapter({
      search: (request) => {
        if (request.query === 'Old Drama') return page([translatedHit]);
        if (request.query === '#OldDrama') return page([]);
        return page(chatter);
      },
    });
    setAdapterForTests(adapter);

    // 12 primary queries (title + 5 aliases) all yield 50 non-matching messages.
    const result = await bindSourceForDrama(
      bindInput({
        aliases: ['别名一', '别名二', '别名三', '别名四', '别名五'],
        totalEpisodes: 1,
      }),
    );

    assert.equal(result.status, 'bound');
    assert.equal(result.usedFallbackScan, false);
    assert.deepEqual(result.matchedKeywords, ['Old Drama']);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey),
      ['translated-msg-budget'],
    );

    const primaryEntries = result.search.filter(
      (entry) => entry.kind === 'tagged' || entry.kind === 'plain',
    );
    assert.equal(primaryEntries.length, 8, 'primary phase stops at its call cap');
    assert.equal(
      primaryEntries.reduce((sum, entry) => sum + entry.messages, 0),
      400,
      'primary phase stops at the reserved 400-message cap',
    );
    assert.equal(
      adapter.searches.filter((request) => /别名[四五]/.test(request.query)).length,
      0,
      'primary queries beyond the message budget are skipped, not executed',
    );

    // 8 primary + translation-tagged + translation-plain, all actually executed.
    assert.deepEqual(
      result.search.map((entry) => entry.query),
      [
        '#老剧',
        '老剧',
        '#别名一',
        '别名一',
        '#别名二',
        '别名二',
        '#别名三',
        '别名三',
        '#OldDrama',
        'Old Drama',
      ],
    );
    assert.deepEqual(
      adapter.searches.map((request) => request.query),
      result.search.map((entry) => entry.query),
    );
    const last = result.search[result.search.length - 1];
    assert.equal(last?.kind, 'translation-plain');
    assert.equal(last?.matched, 1);
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------------- flood */

test('search flood is recorded in the audit, stops that source and never crashes', async () => {
  const scene = await createScene();
  try {
    const adapter = createFakeAdapter({
      search: () => {
        throw new AdapterError('flood_wait', 'Telegram 请求过于频繁', 30);
      },
    });
    setAdapterForTests(adapter);

    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'no_match');
    // Top-level seed fields stay empty for no_match; the audit lives on the candidate.
    assert.deepEqual(result.search, []);
    assert.deepEqual(result.matchedMessages, []);
    const candidate = result.candidates[0];
    assert.ok(candidate);
    assert.equal(candidate.search.length, 1, 'flood stops the query loop');
    assert.equal(candidate.search[0]?.query, '#老剧');
    assert.equal(candidate.search[0]?.error, 'flood_wait');
    assert.equal(candidate.search[0]?.pages, 0);
    assert.equal(candidate.usedFallbackScan, false, 'no history scan after a flood stop');
    assert.deepEqual(candidate.matchedMessages, []);
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------------- no match */

test('zero-match source → no_match with no seeded messages or keywords', async () => {
  const scene = await createScene();
  try {
    const adapter = createFakeAdapter({
      search: () => page([]),
      scan: () => page([]),
    });
    setAdapterForTests(adapter);

    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'no_match');
    // Top-level seed fields stay empty for no_match; per-source detail is on the candidate.
    assert.deepEqual(result.matchedMessages, []);
    assert.deepEqual(result.matchedKeywords, []);
    assert.deepEqual(result.search, []);
    assert.equal(result.usedFallbackScan, false);
    assert.equal(result.candidates.length, 1);
    const candidate = result.candidates[0];
    assert.ok(candidate);
    assert.equal(candidate.matchedEpisodes, 0);
    assert.equal(candidate.usedFallbackScan, true);
    assert.equal(candidate.matchedMessages.length, 0);
    assert.equal(result.translation.source, 'none');
    assert.deepEqual(
      candidate.search.map((entry) => entry.query),
      ['#老剧', '老剧'],
    );
    assert.ok(adapter.scans.length > 0, 'fallback still confirms the empty result');
  } finally {
    await scene.close();
  }
});

/**
 * Slice 2 — search-query planner, title translation and `#` input normalization.
 *
 * All tests are offline: the LLM transport is always replaced with an injected
 * fake fetch (`setQqLlmFetchForTests`); no QQ/Telegram/LLM network calls.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDrama } from '../src/services/catalog.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFetch,
} from '../src/services/qq/llm.ts';
import { parseQqCommand } from '../src/services/qq/commands.ts';
import {
  cleanDisplayTitle,
  normalizeDramaTitle,
  resolveDramaTitle,
} from '../src/services/qq/resolve.ts';
import { buildSearchQueries, compactHashtag } from '../src/services/qq/search-plan.ts';
import {
  resetTitleTranslationCacheForTests,
  translateTitlesForSearch,
} from '../src/services/qq/translate.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';

// Tests must control the LLM config; environment defaults would leak in.
for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

const LLM_KEY = 'sk-search-plan-test-secret';
const BASE_URL = 'https://api.deepseek.com/v1';
const MODEL = 'deepseek-chat';

/* ------------------------------------------------------------- fake LLM fetch */

interface FakeCall {
  url: string;
  headers: Record<string, string>;
  body: string;
  payload: Record<string, unknown>;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

type FakeHandler = (call: FakeCall) => FakeResponse | Promise<FakeResponse>;

interface FakeLlm {
  calls: FakeCall[];
  fetchImpl: QqLlmFetch;
}

function createFakeLlm(handler: FakeHandler): FakeLlm {
  const calls: FakeCall[] = [];
  const fetchImpl: QqLlmFetch = async (url, init) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const call: FakeCall = { url, headers: { ...init.headers }, body: init.body, payload };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

function jsonResponse(content: string): FakeResponse {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  };
}

function enableLlm(): void {
  updateSettings({
    qqLlmEnabled: true,
    qqLlmBaseUrl: BASE_URL,
    qqLlmModel: MODEL,
    qqLlmTimeoutMs: 6000,
  });
  saveQqLlmApiKey(LLM_KEY);
}

function messagesOf(call: FakeCall): { role: string; content: string }[] {
  return (call.payload.messages as { role: string; content: string }[] | undefined) ?? [];
}

/* ======================================================== compactHashtag */

test('compactHashtag: Chinese, Latin spaces, punctuation, invalid input', () => {
  assert.equal(compactHashtag('繁花'), '繁花');
  assert.equal(compactHashtag('#繁花'), '繁花');
  assert.equal(compactHashtag('  # 繁花  '), '繁花');
  assert.equal(compactHashtag('＃繁花'), '繁花');
  assert.equal(compactHashtag('The Last of Us'), 'TheLastofUs');
  assert.equal(compactHashtag('Ｆｒｉｅｎｄｓ'), 'Friends');
  assert.equal(compactHashtag('Show_2024'), 'Show_2024');

  // Punctuation and symbols are removed, letters/numbers/underscore kept.
  assert.equal(compactHashtag('《繁花》「特别版」'), '繁花特别版');
  assert.equal(compactHashtag('人生-若如初见'), '人生若如初见');
  assert.equal(compactHashtag('“Quoted” (Title)!'), 'QuotedTitle');
  assert.equal(compactHashtag('a/b\\c+d=e~f·g…h'), 'abcdefgh');

  // Empty / non-word-only keywords cannot form a hashtag.
  assert.equal(compactHashtag(''), null);
  assert.equal(compactHashtag('   '), null);
  assert.equal(compactHashtag('#'), null);
  assert.equal(compactHashtag('《》「」——'), null);
  assert.equal(compactHashtag('🎬🎬'), null);

  // Length limit is 64 characters.
  assert.equal(compactHashtag('a'.repeat(64)), 'a'.repeat(64));
  assert.equal(compactHashtag('a'.repeat(65)), null);
});

/* ======================================================= query order / kinds */

test('buildSearchQueries: title tagged/plain -> aliases -> translations, in order', () => {
  const plan = buildSearchQueries({
    title: '#繁花',
    aliases: ['Blossoms Shanghai', '花'],
    translations: ['Blossoms'],
  });
  assert.deepEqual(
    plan.map((query) => query.text),
    [
      '#繁花',
      '繁花',
      '#BlossomsShanghai',
      'Blossoms Shanghai',
      '#花',
      '花',
      '#Blossoms',
      'Blossoms',
    ],
  );
  assert.deepEqual(
    plan.map((query) => query.kind),
    [
      'tagged',
      'plain',
      'tagged',
      'plain',
      'tagged',
      'plain',
      'translation-tagged',
      'translation-plain',
    ],
  );
  assert.deepEqual(
    plan.map((query) => query.keyword),
    [
      '繁花',
      '繁花',
      'Blossoms Shanghai',
      'Blossoms Shanghai',
      '花',
      '花',
      'Blossoms',
      'Blossoms',
    ],
  );
});

test('buildSearchQueries: title/alias cap 6 keywords, translations cap 3', () => {
  const aliases = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
  const plan = buildSearchQueries({
    title: '标题',
    aliases,
    translations: ['t1', 't2', 't3', 't4'],
  });
  const keywords = new Set(plan.map((query) => query.keyword));
  assert.equal(keywords.size, 9, '6 primary + 3 translations');
  assert.ok(keywords.has('a5'), 'title + first five aliases fit');
  assert.ok(!keywords.has('a6'), 'sixth alias is beyond the 6-keyword cap');
  assert.ok(!keywords.has('a7'));
  assert.ok(keywords.has('t3'));
  assert.ok(!keywords.has('t4'), 'fourth translation is dropped');
  assert.equal(plan.length, 18, 'each keyword yields tagged + plain');
});

test('buildSearchQueries: dedups title/alias by normalizeDramaTitle and query text', () => {
  const sameTitle = buildSearchQueries({
    title: '繁花',
    aliases: ['#繁花', ' 繁花 ', '《繁花》'],
  });
  assert.deepEqual(
    sameTitle.map((query) => query.text),
    ['#繁花', '繁花'],
  );

  // Distinct keywords can still produce the same tagged query text.
  const sameTag = buildSearchQueries({
    title: 'A#B',
    aliases: ['AB', 'The Last of Us', 'the last of us'],
  });
  assert.deepEqual(
    sameTag.map((query) => query.text),
    ['#AB', 'A#B', 'AB', '#TheLastofUs', 'The Last of Us'],
  );

  // A translation equal to the title is not repeated.
  const translationDup = buildSearchQueries({
    title: '繁花',
    aliases: [],
    translations: ['#繁花'],
  });
  assert.deepEqual(
    translationDup.map((query) => query.kind),
    ['tagged', 'plain'],
  );

  // Full-width hashtag markers are stripped like ASCII ones.
  const fullWidth = buildSearchQueries({ title: '＃繁花', aliases: [] });
  assert.deepEqual(
    fullWidth.map((query) => query.text),
    ['#繁花', '繁花'],
  );
});

test('buildSearchQueries: keywords that cannot form a hashtag still get plain queries', () => {
  const plan = buildSearchQueries({ title: '🎬', aliases: ['繁花'] });
  assert.deepEqual(
    plan.map((query) => query.text),
    ['🎬', '#繁花', '繁花'],
  );
  assert.deepEqual(
    plan.map((query) => query.kind),
    ['plain', 'tagged', 'plain'],
  );
});

/* ============================================ # input + resolve normalization */

test('# input: 想看 #繁花 parses as title 繁花', () => {
  for (const text of ['想看 #繁花', '想看 ＃繁花', '想看 # 繁花', '想看《#繁花》']) {
    const parsed = parseQqCommand(text);
    assert.equal(parsed.kind, 'watch', text);
    assert.equal(parsed.dramaTitle, '繁花', text);
  }
  assert.equal(parseQqCommand('状态 #繁花').dramaTitle, '繁花');
  assert.equal(normalizeDramaTitle('#繁花'), normalizeDramaTitle('繁花'));
  assert.equal(normalizeDramaTitle('《#繁花》 第二季'), '繁花');
  assert.equal(cleanDisplayTitle('#繁花'), '繁花');
  assert.equal(cleanDisplayTitle('《#繁花》'), '繁花');
});

test('# input: resolveDramaTitle("#繁花") matches the existing 繁花 drama', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const drama = createDrama({
      title: '繁花',
      aliases: ['Blossoms Shanghai'],
      year: 2023,
      totalEpisodes: 30,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });

    const withHash = resolveDramaTitle('#繁花');
    assert.equal(withHash.kind, 'matched');
    assert.equal(withHash.kind === 'matched' ? withHash.drama.id : -1, drama.id);

    const plain = resolveDramaTitle('繁花');
    assert.equal(plain.kind, 'matched');
    assert.equal(plain.kind === 'matched' ? plain.drama.id : -1, drama.id);
  } finally {
    await t.close();
  }
});

/* ========================================================== title translation */

test('translate: disabled config returns none without any fetch', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeLlm(() => jsonResponse('{"keywords":["x"]}'));
  setQqLlmFetchForTests(fake.fetchImpl);
  resetTitleTranslationCacheForTests();
  try {
    updateSettings({ qqLlmEnabled: false });
    const result = await translateTitlesForSearch({ title: '繁花', aliases: [] });
    assert.deepEqual(result, { keywords: [], source: 'none', error: null });
    assert.equal(fake.calls.length, 0, 'disabled LLM must not call fetch');
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

test('translate: enabled without an API key returns none without any fetch', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeLlm(() => jsonResponse('{"keywords":["x"]}'));
  setQqLlmFetchForTests(fake.fetchImpl);
  resetTitleTranslationCacheForTests();
  try {
    updateSettings({ qqLlmEnabled: true });
    const result = await translateTitlesForSearch({ title: '繁花', aliases: [] });
    assert.deepEqual(result, { keywords: [], source: 'none', error: null });
    assert.equal(fake.calls.length, 0, 'missing key must not call fetch');
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

test('translate: enabled + fake LLM returns validated keywords and sends only title/aliases', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeLlm(() =>
    jsonResponse(JSON.stringify({ keywords: ['Blossoms Shanghai', '#繁花', '繁花'] })),
  );
  setQqLlmFetchForTests(fake.fetchImpl);
  resetTitleTranslationCacheForTests();
  try {
    enableLlm();
    const result = await translateTitlesForSearch({
      title: '#繁花',
      aliases: ['Blossoms Shanghai'],
    });
    assert.deepEqual(result, {
      keywords: ['Blossoms Shanghai', '繁花'],
      source: 'llm',
      error: null,
    });
    assert.equal(fake.calls.length, 1, 'one chat-completions request');

    const call = fake.calls[0];
    assert.ok(call);
    assert.equal(call.url, `${BASE_URL}/chat/completions`);
    assert.equal(call.headers.Authorization, `Bearer ${LLM_KEY}`);
    assert.ok(!call.body.includes(LLM_KEY), 'API key must never appear in the body');
    assert.equal(call.payload.model, MODEL);
    assert.equal(call.payload.temperature, 0);
    assert.equal(call.payload.max_tokens, 200);
    assert.equal(call.payload.stream, false);

    const messages = messagesOf(call);
    assert.equal(messages[0]?.role, 'system');
    assert.match(messages[0]?.content ?? '', /JSON/);
    assert.match(messages[0]?.content ?? '', /keywords/);
    assert.equal(messages[1]?.role, 'user');
    assert.match(messages[1]?.content ?? '', /剧名：繁花/);
    assert.match(messages[1]?.content ?? '', /别名：Blossoms Shanghai/);
    // Only public title/alias data is sent.
    assert.ok(!(messages[1]?.content ?? '').includes(LLM_KEY));
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

test('translate: invalid JSON / empty keywords / HTTP error / abort are graceful none', async () => {
  const t = await createTestApp({ initialized: true });
  resetTitleTranslationCacheForTests();
  try {
    enableLlm();

    const invalid = createFakeLlm(() => jsonResponse('抱歉，我不知道这部剧'));
    setQqLlmFetchForTests(invalid.fetchImpl);
    const invalidResult = await translateTitlesForSearch({ title: '剧一', aliases: [] });
    assert.equal(invalidResult.source, 'none');
    assert.deepEqual(invalidResult.keywords, []);
    assert.ok(invalidResult.error && invalidResult.error.length > 0);
    assert.ok(!String(invalidResult.error).includes('我不知道'), 'raw model output is not echoed');

    const empty = createFakeLlm(() => jsonResponse('{"keywords":[]}'));
    setQqLlmFetchForTests(empty.fetchImpl);
    const emptyResult = await translateTitlesForSearch({ title: '剧二', aliases: [] });
    assert.equal(emptyResult.source, 'none');
    assert.deepEqual(emptyResult.keywords, []);
    assert.ok(emptyResult.error);

    const http = createFakeLlm(() => ({ ok: false, status: 500, text: async () => 'boom' }));
    setQqLlmFetchForTests(http.fetchImpl);
    const httpResult = await translateTitlesForSearch({ title: '剧三', aliases: [] });
    assert.equal(httpResult.source, 'none');
    assert.equal(httpResult.error, 'HTTP 500');

    const aborted = createFakeLlm(() => {
      throw new Error('The operation was aborted');
    });
    setQqLlmFetchForTests(aborted.fetchImpl);
    const abortedResult = await translateTitlesForSearch({ title: '剧四', aliases: [] });
    assert.equal(abortedResult.source, 'none');
    assert.equal(abortedResult.error, '请求超时');
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

test('translate: successful result is cached by normalized title for 24h', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeLlm(() => jsonResponse('{"keywords":["Blossoms"]}'));
  setQqLlmFetchForTests(fake.fetchImpl);
  resetTitleTranslationCacheForTests();
  try {
    enableLlm();

    const first = await translateTitlesForSearch({ title: '繁花', aliases: [] });
    assert.equal(first.source, 'llm');
    assert.deepEqual(first.keywords, ['Blossoms']);
    assert.equal(fake.calls.length, 1);

    // Same normalized title (hash/whitespace variants) hits the cache.
    const cached = await translateTitlesForSearch({ title: '# 繁花 ', aliases: ['Ignored'] });
    assert.equal(cached.source, 'cache');
    assert.deepEqual(cached.keywords, ['Blossoms']);
    assert.equal(fake.calls.length, 1, 'cache hit must not call fetch');

    const other = await translateTitlesForSearch({ title: '庆余年', aliases: [] });
    assert.equal(other.source, 'llm');
    assert.equal(fake.calls.length, 2, 'different title bypasses the cache');

    resetTitleTranslationCacheForTests();
    const afterReset = await translateTitlesForSearch({ title: '繁花', aliases: [] });
    assert.equal(afterReset.source, 'llm');
    assert.equal(fake.calls.length, 3, 'test reset clears the cache');
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

test('translate: keywords feed the ordered search plan as translation queries', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeLlm(() => jsonResponse('{"keywords":["Blossoms Shanghai"]}'));
  setQqLlmFetchForTests(fake.fetchImpl);
  resetTitleTranslationCacheForTests();
  try {
    enableLlm();
    const translation = await translateTitlesForSearch({ title: '繁花', aliases: [] });
    const plan = buildSearchQueries({
      title: '繁花',
      aliases: [],
      translations: translation.keywords,
    });
    assert.deepEqual(
      plan.map((query) => query.text),
      ['#繁花', '繁花', '#BlossomsShanghai', 'Blossoms Shanghai'],
    );
    assert.equal(plan[2]?.kind, 'translation-tagged');
    assert.equal(plan[3]?.kind, 'translation-plain');
  } finally {
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});

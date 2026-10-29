/**
 * Search-query planning for the search-first drama discovery flow.
 *
 * Pure functions only: no database, no network, no settings. Given a title and
 * its aliases/translations, produce the ordered list of Telegram search strings
 * the caller should try. Telegram hashtag search only matches compact tags, so
 * every keyword gets an optional `#…` form followed by its plain form.
 */

import { normalizeDramaTitle } from './resolve.ts';

export type SearchQueryKind = 'tagged' | 'plain' | 'translation-tagged' | 'translation-plain';

export interface SearchQuery {
  /** Exact string sent to Telegram. */
  text: string;
  kind: SearchQueryKind;
  /** The keyword this query was generated from (without leading #). */
  keyword: string;
}

export interface SearchPlanInput {
  title: string;
  aliases: string[];
  translations?: string[];
}

/** Telegram/search limits (hashtags longer than this are rejected by clients). */
const MAX_HASHTAG_LENGTH = 64;
/** Title + aliases cap: one title plus five aliases. */
const MAX_PRIMARY_KEYWORDS = 6;
/** Translations cap. */
const MAX_TRANSLATION_KEYWORDS = 3;

function stripLeadingHash(value: string): string {
  return String(value ?? '')
    .replace(/^[#＃]+\s*/, '')
    .trim();
}

/** Telegram-safe hashtag body, or null when the keyword cannot form one. */
export function compactHashtag(keyword: string): string | null {
  const normalized = stripLeadingHash(keyword).normalize('NFKC');
  // Keep Unicode letters/numbers/underscore; drop whitespace, punctuation and
  // symbols (《》「」“”-—_…, spaces, slashes, plus signs, emoji, …).
  const compact = normalized.replace(/[^\p{L}\p{N}_]/gu, '');
  if (compact === '') return null;
  if (Array.from(compact).length > MAX_HASHTAG_LENGTH) return null;
  return compact;
}

function collectKeywords(
  values: readonly string[],
  seen: Set<string>,
  max: number,
): string[] {
  const result: string[] = [];
  for (const value of values) {
    const keyword = stripLeadingHash(value);
    if (keyword === '') continue;
    const key = normalizeDramaTitle(keyword);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(keyword);
    if (result.length >= max) break;
  }
  return result;
}

/** Ordered query plan: title tagged/plain -> aliases tagged/plain -> translations tagged/plain. */
export function buildSearchQueries(input: SearchPlanInput): SearchQuery[] {
  const queries: SearchQuery[] = [];
  const seenKeywords = new Set<string>();
  const seenTexts = new Set<string>();

  const push = (keyword: string, kind: SearchQueryKind): void => {
    const tagged = kind === 'tagged' || kind === 'translation-tagged';
    let text = keyword;
    if (tagged) {
      const hashtag = compactHashtag(keyword);
      if (hashtag === null) return;
      text = `#${hashtag}`;
    }
    const dedupeKey = text.toLowerCase();
    if (seenTexts.has(dedupeKey)) return;
    seenTexts.add(dedupeKey);
    queries.push({ text, kind, keyword });
  };

  const title = stripLeadingHash(input?.title ?? '');
  const aliases = Array.isArray(input?.aliases) ? input.aliases : [];
  const primary = collectKeywords([title, ...aliases], seenKeywords, MAX_PRIMARY_KEYWORDS);
  for (const keyword of primary) {
    push(keyword, 'tagged');
    push(keyword, 'plain');
  }

  const translations = Array.isArray(input?.translations) ? input.translations : [];
  const translated = collectKeywords(translations, seenKeywords, MAX_TRANSLATION_KEYWORDS);
  for (const keyword of translated) {
    push(keyword, 'translation-tagged');
    push(keyword, 'translation-plain');
  }

  return queries;
}

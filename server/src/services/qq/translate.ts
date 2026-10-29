/**
 * Title translation for search-first discovery.
 *
 * Reuses the QQ LLM configuration/transport (llm.ts) to ask for 1–3 search
 * keywords in the most likely original/English/Chinese form. The model only
 * sees the public title/aliases; on any failure this module returns an empty,
 * non-throwing result so the caller can continue with the deterministic plan.
 */

import { loadQqLlmConfig, requestQqChatCompletion, sanitizeQqLlmAuditText } from './llm.ts';
import { normalizeDramaTitle } from './resolve.ts';

export interface TitleTranslation {
  keywords: string[];
  source: 'llm' | 'cache' | 'none';
  error: string | null;
}

const TRANSLATION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TRANSLATION_TIMEOUT_CAP_MS = 6000;
const MAX_TRANSLATION_KEYWORDS = 3;
const MAX_KEYWORD_LENGTH = 80;
const MAX_TITLE_INPUT_LENGTH = 120;
const MAX_ALIAS_INPUTS = 10;
const MAX_ERROR_LENGTH = 80;
const MAX_TOKENS = 200;

export const TITLE_TRANSLATION_SYSTEM_PROMPT = [
  '你是影视剧片名检索助手：把给定的剧名和别名转换成最适合在资源频道里搜索的关键词。',
  '',
  '只允许输出一个 JSON 对象，禁止代码块、解释或任何额外文字：',
  '{"keywords":["关键词1","关键词2"]}',
  '',
  '规则：',
  '1. 给出 1–3 个关键词，按可能性从高到低排序；',
  '2. 优先采用这部剧最可能的原名、英文名或中文名，不要加「电视剧/全集/下载/在线」等词；',
  '3. 不要输出 #、标点、URL 或任何解释；',
  '4. 无法判断时输出 {"keywords":[]}。',
].join('\n');

interface CacheEntry {
  keywords: string[];
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Test hook: clear the in-memory 24h translation cache. */
export function resetTitleTranslationCacheForTests(): void {
  cache.clear();
}

function stripLeadingHash(value: string): string {
  return String(value ?? '')
    .replace(/^[#＃]+\s*/, '')
    .trim();
}

function cacheKeyFor(title: string): string {
  const normalized = normalizeDramaTitle(title);
  return normalized !== '' ? normalized : title.trim().toLowerCase();
}

function sanitizeError(raw: string, apiKey: string): string {
  return sanitizeQqLlmAuditText(raw, MAX_ERROR_LENGTH, [apiKey]) ?? '翻译失败';
}

function buildUserMessage(title: string, aliases: string[]): string {
  const cleanTitle = stripLeadingHash(title).slice(0, MAX_TITLE_INPUT_LENGTH);
  const cleanAliases = aliases
    .map((alias) => stripLeadingHash(alias).slice(0, MAX_TITLE_INPUT_LENGTH))
    .filter((alias) => alias !== '')
    .slice(0, MAX_ALIAS_INPUTS);
  return [
    `剧名：${cleanTitle === '' ? '（未提供）' : cleanTitle}`,
    `别名：${cleanAliases.length > 0 ? cleanAliases.join('、') : '无'}`,
    '请输出 JSON。',
  ].join('\n');
}

function extractJsonObject(raw: string): unknown {
  let text = String(raw ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced && typeof fenced[1] === 'string' && fenced[1].trim() !== '') {
    text = fenced[1].trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

/** Strict keyword validation: 1–3 non-empty, deduped, `#`-free strings. */
function parseTranslationKeywords(content: string): string[] | null {
  const payload = extractJsonObject(content);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const rawKeywords = (payload as { keywords?: unknown }).keywords;
  if (!Array.isArray(rawKeywords)) return null;
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const raw of rawKeywords) {
    if (typeof raw !== 'string') continue;
    const keyword = stripLeadingHash(raw.replace(/\s+/g, ' ')).slice(0, MAX_KEYWORD_LENGTH).trim();
    if (keyword === '') continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keywords.push(keyword);
    if (keywords.length >= MAX_TRANSLATION_KEYWORDS) break;
  }
  return keywords.length > 0 ? keywords : null;
}

function none(error: string | null): TitleTranslation {
  return { keywords: [], source: 'none', error };
}

export async function translateTitlesForSearch(input: {
  title: string;
  aliases: string[];
}): Promise<TitleTranslation> {
  try {
    const title = stripLeadingHash(input?.title ?? '');
    const aliases = Array.isArray(input?.aliases) ? input.aliases.map(String) : [];
    if (title === '' && aliases.every((alias) => stripLeadingHash(alias) === '')) {
      return none(null);
    }

    const cacheKey = cacheKeyFor(title !== '' ? title : stripLeadingHash(aliases[0] ?? ''));
    const cached = cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return { keywords: [...cached.keywords], source: 'cache', error: null };
      }
      cache.delete(cacheKey);
    }

    const config = loadQqLlmConfig();
    if (config.enabled !== true || config.apiKey === '') return none(null);

    const result = await requestQqChatCompletion({
      system: TITLE_TRANSLATION_SYSTEM_PROMPT,
      user: buildUserMessage(title, aliases),
      maxTokens: MAX_TOKENS,
      timeoutMs: Math.min(config.timeoutMs, TRANSLATION_TIMEOUT_CAP_MS),
    });
    if (!result.ok) return none(sanitizeError(result.error, config.apiKey));

    const keywords = parseTranslationKeywords(result.content);
    if (!keywords) return none('输出不是合法关键词');

    cache.set(cacheKey, {
      keywords: [...keywords],
      expiresAt: Date.now() + TRANSLATION_CACHE_TTL_MS,
    });
    return { keywords, source: 'llm', error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : '翻译失败';
    const apiKey = loadQqLlmConfig().apiKey;
    return none(sanitizeQqLlmAuditText(message, MAX_ERROR_LENGTH, [apiKey]) ?? '翻译失败');
  }
}

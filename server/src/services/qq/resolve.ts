/**
 * Drama title normalization / reuse / creation (QQ02, research §3.4 steps 1–2).
 *
 * Users type titles loosely (`繁花`, `繁花 电视剧`, `《繁花》`). We normalize both
 * the query and the library's `title` + `aliases` to a canonical form and only
 * reuse a unique best match; ties are surfaced to the user instead of guessing.
 */

import {
  createDrama,
  getDramaOrThrow,
  listDramas,
  type DramaDTO,
} from '../catalog.ts';

export const MAX_TITLE_LENGTH = 80;
const ALIAS_LIMIT = 20;

const LEADING_SUFFIX = /^(?:电视剧|剧集|动漫|动画|番剧|美剧|韩剧|日剧|国产剧)/;
const TRAILING_SEASON =
  /(?:第\s*[0-9一二三四五六七八九十]{1,2}\s*季|season\s*\d{1,2}|s\d{1,2}|全\s*\d{1,3}\s*集)$/i;
const QUOTE_OR_PUNCT = /[《》「」『』“”"'‘’【】\[\]()（）<>，,。.！!？?、:：;；\-—_~·…]/g;

function toHalfWidth(text: string): string {
  return text.replace(/[\uff01-\uff5e]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0),
  );
}

/** Canonical comparison key: case/space/punctuation-insensitive, season suffix removed. */
export function normalizeDramaTitle(raw: string): string {
  let value = toHalfWidth(String(raw ?? '')).toLowerCase();
  value = value.replace(/[\s\u3000]+/g, '');
  value = value.replace(QUOTE_OR_PUNCT, '');
  // `#繁花` and `繁花` are the same drama (hashtag search input).
  value = value.replace(/^#+/, '');
  value = value.replace(LEADING_SUFFIX, '');
  value = value.replace(TRAILING_SEASON, '');
  return value;
}

/** Human-facing title: keep the user's words, only trim quotes/spaces. */
export function cleanDisplayTitle(raw: string): string {
  let value = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  // Strip the hashtag marker whether it is typed directly or inside quotes.
  value = value.replace(/^#+\s*/, '');
  value = value.replace(/^[《「『“"'【\[]+|[》」』”"'】\]]+$/g, '');
  value = value.replace(QUOTE_OR_PUNCT, ' ').replace(/\s+/g, ' ').trim();
  value = value.replace(/^#+\s*/, '');
  if (value === '') value = String(raw ?? '').trim().replace(/^#+\s*/, '');
  return value.slice(0, MAX_TITLE_LENGTH).trim();
}

function titleKeys(drama: DramaDTO): string[] {
  const keys = [normalizeDramaTitle(drama.title), ...drama.aliases.map(normalizeDramaTitle)];
  return [...new Set(keys.filter((key) => key !== ''))];
}

function scoreDrama(drama: DramaDTO, canonical: string): number {
  if (canonical === '') return 0;
  let best = 0;
  for (const key of titleKeys(drama)) {
    if (key === canonical) {
      best = Math.max(best, 100);
    } else if (canonical.length >= 2 && key.includes(canonical)) {
      best = Math.max(best, 70);
    } else if (key.length >= 2 && canonical.includes(key)) {
      best = Math.max(best, 60);
    }
  }
  return best;
}

export interface DramaMatch {
  drama: DramaDTO;
  score: number;
}

export type ResolveDramaResult =
  | { kind: 'matched'; drama: DramaDTO }
  | { kind: 'ambiguous'; candidates: DramaDTO[] }
  | { kind: 'new'; title: string };

/**
 * Match a user-typed title against the drama library.
 * - unique best score → reuse;
 * - tied best scores (same-name different dramas) → ambiguous, wait for `选 N`;
 * - nothing plausible → caller creates a new drama.
 */
export function resolveDramaTitle(rawTitle: string): ResolveDramaResult {
  const canonical = normalizeDramaTitle(rawTitle);
  const display = cleanDisplayTitle(rawTitle);
  if (canonical === '') return { kind: 'new', title: display };
  const matches: DramaMatch[] = [];
  for (const drama of listDramas()) {
    const score = scoreDrama(drama, canonical);
    if (score > 0) matches.push({ drama, score });
  }
  matches.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.drama.id - right.drama.id;
  });
  if (matches.length === 0) return { kind: 'new', title: display };
  const best = matches[0] as DramaMatch;
  const second = matches[1];
  if (second && second.score === best.score) {
    return {
      kind: 'ambiguous',
      candidates: matches
        .filter((item) => item.score === best.score)
        .slice(0, 5)
        .map((item) => item.drama),
    };
  }
  return { kind: 'matched', drama: best.drama };
}

export function getDramaById(dramaId: number): DramaDTO {
  return getDramaOrThrow(dramaId);
}

/** Create a drama from a free-form QQ title; user's words are kept as an alias. */
export function createDramaForTitle(rawTitle: string, createdBy = 'QQ'): DramaDTO {
  const display = cleanDisplayTitle(rawTitle);
  const title = display === '' ? '未命名剧集' : display;
  const aliases = [...new Set([String(rawTitle ?? '').trim().slice(0, MAX_TITLE_LENGTH), title])]
    .filter((alias) => alias !== '')
    .slice(0, ALIAS_LIMIT);
  return createDrama({
    title,
    aliases,
    year: null,
    totalEpisodes: null,
    status: 'watching',
    posterUrl: null,
    notes: `由 ${createdBy} 群指令自动创建`,
  });
}

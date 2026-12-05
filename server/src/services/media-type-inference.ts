/**
 * Media-type inference for resources that arrive *outside* the channel bind path
 * (the QQ bot fallback import creates a drama from a bot caption + file name).
 *
 * The product decision: do not invent a local heuristic such as "no episode
 * number ⇒ movie". Reuse the exact ladder the bind path runs for a drama whose
 * `dramas.media_type` is still `unknown` — tv → variety → movie — and let the
 * VS03 matcher (`matchMessage`) decide each tier. Nothing matched ⇒ `null`, and
 * the caller keeps `unknown`.
 *
 * The ladder mirrors `server/src/services/qq/bind.ts`:
 *  - `buildContext` (bind.ts:244-279): include = title + aliases (≤6), empty
 *    exclude, `startEpisode: 1`, `knownSeasons: []`, `otherDramaTitles: []`;
 *  - `primaryRuleMediaType` (bind.ts:230-234) + the unknown path of
 *    `bindSourceForDramaWithPlan` (bind.ts:906-930): tv first, then variety,
 *    then movie, each pass re-running the same context with its own `mediaType`;
 *  - `buildQueryContext` (bind.ts:282-297): the query keyword is *also* an alias,
 *    because the matcher's title gate only accepts `dramaTitle`/`aliases`. Here
 *    the evidence already is the resource itself, so title + aliases are enough;
 *  - `collectMatches` (bind.ts:367-448) movie branch: a matched movie decision
 *    only counts when it carries no episode/season/air-date identity
 *    (`looksLikeTvEpisode`, bind.ts:314-333). Mirrored in `carriesEpisodeIdentity`
 *    below — importing it would mean exporting a private helper from bind.ts,
 *    which this slice deliberately does not touch.
 *
 * Caption evidence is reduced to its identity fields (`identityTextOf`) before the
 * matcher sees it. A bot caption is a metadata block, not a description of the
 * episode: `首映：2017-05-17` would otherwise parse as an air date and hand the
 * resource to the variety tier, and a `简介` line mentioning 第 N 集 would make a
 * movie look like a tv episode.
 *
 * Leaf module on purpose: only `matcher.ts` (pure functions, no I/O). No db, no
 * adapter, no other service — so bot-query/bind can import it without a cycle.
 */

import {
  matchMessage,
  type MatchContext,
  type MatchDecision,
  type MatchRules,
  type MatchMessageInput,
} from './matcher.ts';

export type InferredMediaType = 'tv' | 'variety' | 'movie';

export interface MediaTypeEvidence {
  /** The bot resource caption (the multi-line `片名：…` text). */
  caption: string;
  /** Attachment file name; may carry `.S01E03.` / `.2017.` style markers. */
  fileName?: string | null;
  /**
   * Title parsed from the caption by the caller (`null` when unknown: this
   * module never parses titles itself).
   */
  title?: string | null;
  aliases?: string[];
  /**
   * Parsed year, accepted for call-site symmetry only. It deliberately does not
   * take part in the verdict: the matcher treats a bare year as neither an
   * episode number nor an air date, and injecting it into the match text would
   * fabricate evidence the resource never carried.
   */
  year?: number | null;
}

/** Same cap bind applies to `rules.include`/title+aliases (`baseKeywords`). */
const MAX_TITLES = 6;

/**
 * The ladder order is the contract: tv rules are the strictest (episode number
 * required), variety adds 期号/日期 identity, movie is the relaxed fallback. The
 * first tier whose decision is `matched` wins.
 */
const LADDER: readonly InferredMediaType[] = ['tv', 'variety', 'movie'];

/** Placeholder keys: the matcher only ever uses them for audit text/dedupe. */
const MESSAGE_KEY = 'bot-resource';
const ATTACHMENT_KEY = 'bot-resource:0';

/**
 * Identity fields of a bot caption: the ones that name the resource. Everything
 * else a caption carries (`首映/上映/发行/年份/地区/类型/集数/格式/大小/简介/标签/…`)
 * describes the resource, it does not identify it — feeding it to the matcher
 * corrupts the verdict: `首映：2017-05-17` becomes an air date (⇒ variety wins
 * over movie), and `简介：…第5集…` becomes an episode number (⇒ a movie is read
 * as tv).
 *
 * `原名`/`英文名` are the same kind of evidence as `又名`/`别名`: another name for
 * the same work, used by the title gate. They carry no date or episode structure,
 * so keeping them cannot leak identity-like numbers into the matcher.
 */
const IDENTITY_LABELS: ReadonlySet<string> = new Set([
  '片名',
  '又名',
  '别名',
  '中文名',
  '原名',
  '英文名',
]);

/**
 * `标签：值` line, label ≤12 chars without whitespace. Deliberately *not* a copy
 * of bot-query's caption parser (`bot-query.ts` drags db/adapters in and would
 * break this module's leaf constraint) and deliberately not limited to a known
 * label list: an unknown metadata field must still be dropped rather than leak
 * its value into the match text.
 */
const LABEL_LINE = /^([^\s：:]{1,12})\s*[：:]\s*(.*)$/u;

/** Caption noise: `#标签`, the `🔍` search marker, bare links. */
const NOISE_LINE = /^[#🔍]|^https?:\/\//u;

/**
 * Reduce a caption to identity evidence: the values of the identity fields only
 * (a repeated label keeps appending, like bot-query), all other labelled fields
 * and noise lines dropped. A caption with no label line at all falls back to its
 * first content line, so plain-text captions keep working.
 */
function identityTextOf(caption: string): string {
  const values: string[] = [];
  let currentIsIdentity = false;
  let sawLabel = false;
  let firstContent = '';
  for (const rawLine of caption.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      // A blank line ends the field, exactly like bot-query's parser.
      currentIsIdentity = false;
      continue;
    }
    if (NOISE_LINE.test(line)) continue;
    if (firstContent === '') firstContent = line;
    const label = LABEL_LINE.exec(line);
    if (label) {
      sawLabel = true;
      currentIsIdentity = IDENTITY_LABELS.has((label[1] ?? '').trim());
      if (currentIsIdentity) values.push((label[2] ?? '').trim());
      continue;
    }
    // Continuation line: keeps the current field's value (identity fields only).
    if (currentIsIdentity) values.push(line);
  }
  if (sawLabel) return values.filter((value) => value !== '').join('\n');
  return firstContent;
}

/**
 * Title + aliases, trimmed/deduped/capped — the matcher's title gate needs the
 * resource to hit at least one of them (`matchMessage` step 3).
 */
function titlesOf(input: MediaTypeEvidence): string[] {
  const raw = [input.title ?? '', ...(input.aliases ?? [])];
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const candidate of raw) {
    const value = candidate.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    titles.push(value);
    if (titles.length === MAX_TITLES) break;
  }
  return titles;
}

/**
 * Rule shape copied from bind's `buildContext`. `qualityPref` is `null` on
 * purpose: this module answers "which kind of resource is this", not "does it
 * satisfy a quality preference". A preference would flip an otherwise
 * conclusive resource to `needs_review` (matcher `qualityIssue`, e.g. an
 * unlabelled-quality movie against a 4K preference) and hide the type.
 * File size stays unknown for the same reason — the bot shows a size, not a
 * scanned attachment — so the size floor is not applied (`minFileSizeBytes`
 * unset).
 */
function contextFor(titles: readonly string[], mediaType: InferredMediaType): MatchContext {
  const rules: MatchRules = {
    include: [...titles],
    exclude: [],
    qualityPref: null,
    startEpisode: 1,
    totalEpisodes: null,
  };
  return {
    dramaTitle: titles[0] as string,
    aliases: titles.slice(1),
    rules,
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType,
  };
}

/**
 * Mirror of bind's `looksLikeTvEpisode` (bind.ts:314-333): a file that carries an
 * episode/season marker — or a date stamp, which is a variety episode identity —
 * is an episodic resource, never a movie. Without this guard a resource whose
 * tv decision is only `needs_review` (e.g. text/file episode mismatch) would be
 * collected as a movie by the relaxed movie rules.
 */
function carriesEpisodeIdentity(decision: MatchDecision): boolean {
  return (
    decision.parsed.episode !== null ||
    decision.parsed.episodeRange !== null ||
    decision.parsed.season !== null ||
    decision.parsed.airDate != null
  );
}

/**
 * Judge a bot resource with the bind ladder (tv → variety → movie) and report
 * the tier that accepted it. Returns `null` when no tier matched — the caller
 * must keep `media_type = 'unknown'` (there is no "default to movie").
 */
export function inferMediaTypeFromResource(
  input: MediaTypeEvidence,
): InferredMediaType | null {
  const titles = titlesOf(input);
  // No title identity: every tier would be excluded by the matcher's title gate,
  // so there is nothing to judge (and no point building contexts).
  if (titles.length === 0) return null;

  const message: MatchMessageInput = {
    messageKey: MESSAGE_KEY,
    link: null,
    // bind passes the channel text as `message.text`: here that text is the
    // caption's identity fields only (see `identityTextOf`), never the whole
    // field block. `matchMessage` combines text + file name itself.
    text: identityTextOf(typeof input.caption === 'string' ? input.caption : ''),
    attachments: [
      {
        attachmentKey: ATTACHMENT_KEY,
        fileName: (input.fileName ?? '').trim(),
        sizeBytes: null,
      },
    ],
  };
  const attachment = message.attachments[0] as MatchMessageInput['attachments'][0];

  for (const mediaType of LADDER) {
    const decision = matchMessage(contextFor(titles, mediaType), message, attachment);
    if (decision.verdict !== 'matched') continue;
    if (mediaType === 'movie' && carriesEpisodeIdentity(decision)) continue;
    return mediaType;
  }
  return null;
}

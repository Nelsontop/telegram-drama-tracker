/**
 * match-context — the one place a stored (drama, subscription) pair becomes a
 * `MatchContext`.
 *
 * Before this module there were two builders with different rules: the scan
 * passed `mediaType` and the global size floor and read `knownSeasons` from
 * `episodes`, while the preview read `seasons` and passed neither. The same
 * attachment could therefore be `matched` in the preview and `excluded` (or
 * needs_review) in the scan that actually runs. Nothing else about matching
 * changes here: the rules below are the scan's, verbatim, because the scan is
 * the verdict that has consequences.
 *
 * Not every caller has rows: `qq/bind.ts` builds a context from a discovered
 * post before any drama/subscription exists, so it keeps its own builder. That
 * is a real second adapter (different inputs), not a second rule set.
 */
import { all } from '../db/index.ts';
import type { DramaRow } from './download.ts';
import type { MatchContext, MatchRules, Quality } from './matcher.ts';
import { dramaAliases } from './catalog.ts';
// The include/exclude rows belong to the subscription module (S2c).
import { subscriptionKeywords } from './subscriptions.ts';
import { minDownloadSizeBytes } from './settings.ts';
import type { SubscriptionRow } from './scheduler.ts';

export interface MatchContextInput {
  drama: DramaRow;
  /** The primary subscription whose rules decide the verdict. */
  subscription: SubscriptionRow;
  /**
   * Apply the global download floor (default `true`): tiny attachments are
   * skipped exactly as the scan skips them. A caller that answers "would this
   * rule match?" rather than "would this be downloaded?" may pass `false`;
   * nothing does today — preview must agree with the scan.
   */
  applySizeFloor?: boolean;
}

/**
 * Build the matcher context for one subscription. Candidate parsing is reused
 * from `services/matcher.ts` instead of duplicating rule semantics here.
 */
export function matchContextFor(input: MatchContextInput): MatchContext {
  const { drama, subscription, applySizeFloor = true } = input;
  const include = subscriptionKeywords(subscription.id, 'include');
  const exclude = subscriptionKeywords(subscription.id, 'exclude');
  const aliases = dramaAliases(drama.id);
  // Seasons are derived from recorded episodes: a `seasons` row only exists
  // once an episode was confirmed, while `episodes` is the live truth the
  // matcher reasons about (an empty list means the single-season model).
  const knownSeasons = all<{ season_number: number }>(
    'SELECT DISTINCT season_number FROM episodes WHERE drama_id = ? ORDER BY season_number ASC',
    drama.id,
  ).map((row) => row.season_number);
  const otherDramaTitles = all<{ title: string }>(
    'SELECT title FROM dramas WHERE id != ?',
    drama.id,
  ).map((row) => row.title);
  const rules: MatchRules = {
    include,
    exclude,
    qualityPref: (subscription.quality_pref as Quality | null) ?? null,
    startEpisode: subscription.start_episode,
    totalEpisodes: drama.total_episodes,
  };
  return {
    dramaTitle: drama.title,
    aliases,
    rules,
    knownSeasons,
    otherDramaTitles,
    // task-36: movie mode ignores episode/season semantics in the matcher.
    // task-variety: variety is episodic — pass the kind through so the matcher
    // also accepts 「第N期」 (tv keeps the 集-only vocabulary).
    mediaType:
      drama.media_type === 'movie'
        ? 'movie'
        : drama.media_type === 'variety'
          ? 'variety'
          : 'tv',
    // Global size floor: tiny attachments are skipped for tv and movie alike.
    // A QQ size-floor acceptance bypasses it for this subscription until the
    // initial catch-up has queued its batch (migration 020).
    minFileSizeBytes: !applySizeFloor
      ? 0
      : subscription.allow_small_files === 1
        ? 0
        : minDownloadSizeBytes(),
  };
}

/**
 * subscriptions — the single owner of a `subscriptions` row.
 *
 * Before this module the row was written from five places with five different
 * column lists (the primary INSERT never named `kind`, the fallback INSERT did;
 * `last_scan_at` / `next_run_at` were spelled out in four shapes), and four
 * semantics lived wherever the write happened:
 *
 *  1. **kind** — `'primary'` (schema default, migration 015) / `'fallback'` /
 *     `'bot'`; a fallback is a per-episode helper, a bot row is candidate
 *     ownership only (never scanned).
 *  2. **allow_small_files** — the temporary bypass of the global size floor
 *     (migration 020 / ADR-0006 follow-up). Only a scan may clear it.
 *  3. **rule_version** — +1 *only* when the match rules (keywords + quality
 *     pref + start episode) changed (W3). Every other write must leave it.
 *  4. **auto_switch_\*** — the automatic source-switch ledger (migrations
 *     023/024). A source change resets it; only the switch itself appends to
 *     its history.
 *
 * The interface is intent, not SQL: "save this drama's primary rule", "give
 * this drama a fallback on source X", "a scan finished", "the automatic switch
 * moved an observation", "give me the row the queueing seam needs". Callers no
 * longer know the column list or which of the four groups they are touching.
 *
 * Not owned here (deliberately):
 *  - cursor rows (`scan-plan.ts`, ADR-0001) — a source change drops them, but
 *    that write stays with the cursor owner;
 *  - the keyword / fallback-episode *readers* and the rule revision snapshots
 *    (`catalog.ts`): the revision row is appended by the caller inside the
 *    transaction this module partakes in, so the snapshot and the version that
 *    names it stay atomic;
 *  - candidate/task rows hanging off a subscription (other modules own those).
 *
 * This module imports neither `queueing` nor `scheduler` (no cycle). It owns the
 * row *and* its three child tables (`subscription_include`/`_exclude`/
 * `_fallback_episodes`); `catalog.ts` keeps forwarders because `scheduler` and
 * `queueing` still import the readers from there.
 */

import { all, get, getDb, run, transaction } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { nowIso } from '../lib/util.ts';

/* --------------------------------------------------------------- vocabulary */

/** The three roles a subscription row plays (`kind`, migration 015 / 029). */
export type SubscriptionKind = 'primary' | 'fallback' | 'bot';

/** One target episode of a fallback subscription. */
export interface EpisodeTarget {
  season: number;
  episode: number;
}

/**
 * The facts `queueing` needs from a row — a structural twin of
 * `queueing.QueueSubscription` (this module must not import that one).
 */
export interface QueueSubscriptionFacts {
  id: number;
  drama_id: number;
  kind: string;
  start_episode: number | null;
  allow_small_files: number;
}

/**
 * One `subscriptions` row (`SELECT *`).
 *
 * This is the canonical shape, declared next to the module that owns the row's
 * writes and child tables. It used to live in `scheduler.ts` (the orchestration
 * layer), so `match-context` / `scan-run` / `reconcile` / `catalog` had to import
 * a row shape *from the thing that schedules it* — one of them kept a copy.
 *
 * `auto_switch_*` (migrations 023/024) is the automatic source-switch ledger; it
 * is part of the row because a scan writes it and a source change resets it
 * (both here), not because the scheduler invented it.
 */
export interface SubscriptionRow {
  id: number;
  drama_id: number;
  source_id: number;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  enabled: number;
  rule_version: number;
  last_scan_at: string | null;
  next_run_at: string | null;
  /** 'primary' (drama rule) or 'fallback' (per-episode helper, migration 015). */
  kind: string;
  /** Temporary bypass of the global minimum download size floor (migration 020). */
  allow_small_files: number;
  /** Last automatic source-switch probe, ISO (migration 023; cooldown anchor). */
  auto_switch_probe_at: string | null;
  /** Highest episode the current source was ever seen at (migration 023, monotonic). */
  auto_switch_seen_max: number;
  /**
   * How the last probe ended (migration 024): `null` (never probed / manual
   * source change reset), `'no_better_source'`, `'flood_wait'` or `'switched'`.
   * Drives the cooldown length.
   */
  auto_switch_probe_outcome: string | null;
  /** Last successful automatic switch, ISO (migration 023, history only). */
  auto_switch_at: string | null;
  /** Successful automatic switches (migration 023, history only). */
  auto_switch_count: number;
  created_at: string;
  updated_at: string;
}

/** Every column the write intents read back before deciding. */
interface SubscriptionFacts extends QueueSubscriptionFacts {
  source_id: number;
  quality_pref: string | null;
  schedule_interval_seconds: number;
  timezone: string;
  enabled: number;
  rule_version: number;
}

/** The rule half of a subscription (`subscription_include`/`_exclude` + scalars). */
export interface SubscriptionRules {
  include: string[];
  exclude: string[];
  qualityPref: string | null;
  startEpisode: number | null;
}

/** Which keyword list of a subscription (`subscription_include`/`_exclude`). */
export type SubscriptionKeywordKind = 'include' | 'exclude';

type KeywordTable = 'subscription_include' | 'subscription_exclude';

/** The child table each keyword list lives in (one map, no per-site literals). */
const KEYWORD_TABLES: Record<SubscriptionKeywordKind, KeywordTable> = {
  include: 'subscription_include',
  exclude: 'subscription_exclude',
};

const FACTS_COLUMNS = `id, drama_id, source_id, kind, start_episode, allow_small_files,
  quality_pref, schedule_interval_seconds, timezone, enabled, rule_version`;

const PRIMARY_OF_DRAMA_SQL = `SELECT ${FACTS_COLUMNS} FROM subscriptions
  WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1`;

const ROW_OF_DRAMA_AND_SOURCE_SQL = `SELECT ${FACTS_COLUMNS} FROM subscriptions
  WHERE drama_id = ? AND source_id = ?`;

/* ------------------------------------------------------------------ helpers */

/** Reuse the caller's transaction when there is one (node:sqlite has no nesting). */
function atomically<T>(fn: () => T): T {
  return getDb().isTransaction ? fn() : transaction(fn);
}

function factsById(subscriptionId: number): SubscriptionFacts | undefined {
  return get<SubscriptionFacts>(`SELECT ${FACTS_COLUMNS} FROM subscriptions WHERE id = ?`, subscriptionId);
}

/** Ordered, de-duplicated, trimmed keywords (mirrors migration 016's backfill). */
function uniqueStrings(values: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values ?? []) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function uniqueTargets(values: readonly EpisodeTarget[] | null | undefined): EpisodeTarget[] {
  const seen = new Set<string>();
  const result: EpisodeTarget[] = [];
  for (const raw of values ?? []) {
    const season = Math.trunc(Number(raw?.season));
    const episode = Math.trunc(Number(raw?.episode));
    if (!Number.isFinite(season) || !Number.isFinite(episode)) continue;
    const key = `${season}:${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ season, episode });
  }
  return result;
}

function readKeywords(kind: KeywordTable, subscriptionId: number): string[] {
  return all<{ keyword: string }>(
    `SELECT keyword FROM ${kind} WHERE subscription_id = ? ORDER BY sort_order ASC, keyword ASC`,
    subscriptionId,
  ).map((row) => row.keyword);
}

function writeKeywords(
  kind: KeywordTable,
  subscriptionId: number,
  keywords: readonly string[],
): void {
  const values = uniqueStrings(keywords);
  atomically(() => {
    run(`DELETE FROM ${kind} WHERE subscription_id = ?`, subscriptionId);
    values.forEach((keyword, index) => {
      run(
        `INSERT INTO ${kind} (subscription_id, keyword, sort_order) VALUES (?, ?, ?)`,
        subscriptionId,
        keyword,
        index,
      );
    });
  });
}

function writeFallbackTargets(subscriptionId: number, targets: readonly EpisodeTarget[]): void {
  const values = uniqueTargets(targets);
  atomically(() => {
    run('DELETE FROM subscription_fallback_episodes WHERE subscription_id = ?', subscriptionId);
    for (const target of values) {
      run(
        `INSERT INTO subscription_fallback_episodes (subscription_id, season, episode)
         VALUES (?, ?, ?)`,
        subscriptionId,
        target.season,
        target.episode,
      );
    }
  });
}

/* ------------------------------------------- the child tables (read/write) */

/**
 * Include/exclude keywords of one subscription: read, or replace.
 *
 * The three child tables of a subscription (`subscription_include`,
 * `subscription_exclude`, `subscription_fallback_episodes`) belong to this
 * module for exactly the same reason the row does: `rule_version` is the
 * identity of *this* rule set, so `storedRulesKey()` must read the same rows the
 * save wrote, and nothing outside may re-spell the trim/dedupe/`sort_order`
 * contract. `catalog.ts` keeps thin forwarders for its frozen callers
 * (`scheduler`, `queueing`) and for the fixture API; the SQL lives here.
 *
 * Read order is the stored order (`sort_order`, then keyword) — not the caller's
 * — so a rule round-trip is comparable with `rulesKey()`.
 */
export function subscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
): string[];
/** Replace both reasons' rows for one kind (trim, de-duplicate, `sort_order` = index). */
export function subscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
  keywords: readonly string[],
): void;
export function subscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
  keywords?: readonly string[],
): string[] | void {
  if (keywords === undefined) return readKeywords(KEYWORD_TABLES[kind], subscriptionId);
  writeKeywords(KEYWORD_TABLES[kind], subscriptionId, keywords);
}

/**
 * Target episodes of a per-episode fallback subscription: read, or replace.
 *
 * Reading answers `[]` for a row that tracks no target (a primary row, or a
 * retired fallback: retirement drops the targets, it does not delete the row).
 */
export function fallbackTargets(subscriptionId: number): EpisodeTarget[];
/** Replace the whole target set (de-duplicated; the row's `kind` is not touched). */
export function fallbackTargets(
  subscriptionId: number,
  targets: readonly EpisodeTarget[],
): void;
export function fallbackTargets(
  subscriptionId: number,
  targets?: readonly EpisodeTarget[],
): EpisodeTarget[] | void {
  if (targets !== undefined) {
    writeFallbackTargets(subscriptionId, targets);
    return;
  }
  return all<{ season: number; episode: number }>(
    `SELECT season, episode FROM subscription_fallback_episodes
      WHERE subscription_id = ? ORDER BY season ASC, episode ASC`,
    subscriptionId,
  ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) }));
}

/**
 * The identity of a rule set: what the user sees as "the same rule". Compared
 * before/after a save so `rule_version` only moves when it really changed (W3).
 * Keywords are compared exactly as stored/offered — no normalisation, so a
 * re-save of the same list is a no-op while a reordered list is a new version.
 */
function rulesKey(rules: SubscriptionRules): string {
  return JSON.stringify({
    include: rules.include,
    exclude: rules.exclude,
    qualityPref: rules.qualityPref,
    startEpisode: rules.startEpisode,
  });
}

function storedRulesKey(subscription: SubscriptionFacts): string {
  return rulesKey({
    include: readKeywords('subscription_include', subscription.id),
    exclude: readKeywords('subscription_exclude', subscription.id),
    qualityPref: subscription.quality_pref,
    startEpisode: subscription.start_episode,
  });
}

/* ------------------------------------------- intent 1: the primary (catalog) */

export interface SavePrimarySubscriptionInput extends SubscriptionRules {
  dramaId: number;
  sourceId: number;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  /** `undefined` keeps the stored value on update and the schema default on insert. */
  allowSmallFiles?: boolean;
  /** Timestamp for `updated_at` / a created row (`nowIso()` of the caller). */
  at: string;
}

export interface SavedPrimarySubscription {
  subscriptionId: number;
  /** The version the row now carries (bumped only when the rules changed). */
  ruleVersion: number;
  /** The match rules changed, or the row was created → append a revision. */
  rulesChanged: boolean;
  /** A source change was resolved by trading roles with a fallback row. */
  swapped: boolean;
}

/**
 * Saves the single primary subscription of a drama (the catalog rule draft).
 *
 * Three shapes hide behind one intent, because a caller must not have to know
 * which one it is:
 *  - **create** — a new primary row with `rule_version = 1` and the schema
 *    default `kind` (never spelled out, so the DB stays the owner of "primary");
 *  - **update** — rules, schedule, `enabled` and (optionally) the size-floor
 *    bypass; `rule_version` moves only when the rules changed;
 *  - **role swap** — a source change onto a channel that already holds a
 *    per-episode fallback row. `UNIQUE(drama_id, source_id)` forbids rewriting
 *    `source_id` there, so the two rows trade roles: the old primary becomes a
 *    disabled fallback (targets cleared) and the fallback is promoted with the
 *    new rules, a reset switch ledger and a fresh `rule_version`.
 */
export function savePrimarySubscription(
  input: SavePrimarySubscriptionInput,
): SavedPrimarySubscription {
  const requested = rulesKey(input);
  const existing = get<SubscriptionFacts>(PRIMARY_OF_DRAMA_SQL, input.dramaId);

  if (existing && existing.source_id !== input.sourceId) {
    const promoted = atomically<SavedPrimarySubscription | null>(() => {
      // Re-read inside the transaction so a concurrent save cannot corrupt the
      // pair (the loser sees a row that is no longer primary/fallback).
      const currentPrimary = factsById(existing.id);
      const target = get<SubscriptionFacts>(
        ROW_OF_DRAMA_AND_SOURCE_SQL,
        input.dramaId,
        input.sourceId,
      );
      if (
        !currentPrimary ||
        currentPrimary.kind !== 'primary' ||
        !target ||
        target.kind !== 'fallback'
      ) {
        return null;
      }
      const rulesChanged = storedRulesKey(target) !== requested;
      const ruleVersion = target.rule_version + (rulesChanged ? 1 : 0);
      run(
        `UPDATE subscriptions
            SET kind = 'fallback', enabled = 0, updated_at = ?
          WHERE id = ? AND kind = 'primary'`,
        input.at,
        currentPrimary.id,
      );
      writeFallbackTargets(currentPrimary.id, []);
      const result = run(
        `UPDATE subscriptions
            SET kind = 'primary', source_id = ?,
                quality_pref = ?, start_episode = ?, schedule_interval_seconds = ?,
                timezone = ?, enabled = ?, rule_version = ?, allow_small_files = ?,
                auto_switch_probe_at = NULL, auto_switch_seen_max = 0,
                auto_switch_probe_outcome = NULL,
                updated_at = ?
          WHERE id = ? AND kind = 'fallback'`,
        input.sourceId,
        input.qualityPref,
        input.startEpisode,
        input.scheduleIntervalSeconds,
        input.timezone,
        input.enabled ? 1 : 0,
        ruleVersion,
        input.allowSmallFiles === undefined
          ? target.allow_small_files
          : input.allowSmallFiles
            ? 1
            : 0,
        input.at,
        target.id,
      );
      if (result.changes !== 1) throw errors.internal('切换主订阅失败，请重试');
      writeKeywords('subscription_include', target.id, input.include);
      writeKeywords('subscription_exclude', target.id, input.exclude);
      return { subscriptionId: target.id, ruleVersion, rulesChanged, swapped: true };
    });
    if (promoted) return promoted;
    // No fallback row to swap with: fall through to the regular source change.
  }

  if (existing) {
    const rulesChanged = storedRulesKey(existing) !== requested;
    const ruleVersion = existing.rule_version + (rulesChanged ? 1 : 0);
    run(
      `UPDATE subscriptions
          SET source_id = ?, quality_pref = ?, start_episode = ?,
              schedule_interval_seconds = ?, timezone = ?, enabled = ?,
              rule_version = ?, allow_small_files = ?, updated_at = ?
        WHERE id = ?`,
      input.sourceId,
      input.qualityPref,
      input.startEpisode,
      input.scheduleIntervalSeconds,
      input.timezone,
      input.enabled ? 1 : 0,
      ruleVersion,
      input.allowSmallFiles === undefined
        ? existing.allow_small_files
        : input.allowSmallFiles
          ? 1
          : 0,
      input.at,
      existing.id,
    );
    writeKeywords('subscription_include', existing.id, input.include);
    writeKeywords('subscription_exclude', existing.id, input.exclude);
    return { subscriptionId: existing.id, ruleVersion, rulesChanged, swapped: false };
  }

  // No `kind`: the schema default (`'primary'`) is the owner of that word.
  const inserted = run(
    `INSERT INTO subscriptions (
       drama_id, source_id, quality_pref, start_episode,
       schedule_interval_seconds, timezone, enabled, rule_version,
       allow_small_files, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    input.dramaId,
    input.sourceId,
    input.qualityPref,
    input.startEpisode,
    input.scheduleIntervalSeconds,
    input.timezone,
    input.enabled ? 1 : 0,
    input.allowSmallFiles === true ? 1 : 0,
    input.at,
    input.at,
  );
  const subscriptionId = inserted.lastInsertRowid;
  writeKeywords('subscription_include', subscriptionId, input.include);
  writeKeywords('subscription_exclude', subscriptionId, input.exclude);
  return { subscriptionId, ruleVersion: 1, rulesChanged: true, swapped: false };
}

/* ------------------------------------------ intent 2: the fallback lifecycle */

export type FallbackSubscriptionChange =
  | {
      action: 'ensure';
      dramaId: number;
      sourceId: number;
      /** The primary's scalars: a fallback copies the rule it is standing in for. */
      copyFrom: {
        qualityPref: string | null;
        startEpisode: number | null;
        scheduleIntervalSeconds: number;
        timezone: string;
      };
      include: string[];
      exclude: string[];
      /** The complete target set the subscription should track after this call. */
      targets: EpisodeTarget[];
      at: string;
    }
  | {
      action: 'retire';
      subscriptionId: number;
      at: string;
    };

export interface FallbackSubscriptionResult {
  subscriptionId: number;
  /** `ensure`: the row did not exist and was created. */
  created: boolean;
  /** `retire`: a `kind='fallback'` row was actually switched off. */
  retired: boolean;
}

/**
 * The two states of a per-episode fallback (ADR-0008 / episode-fallback plan):
 *
 *  - **ensure** — this source must track these target episodes now. An existing
 *    row for (drama, source) is re-armed in place (`kind='fallback'`,
 *    `enabled=1`, rules copied from the primary, `next_run_at` cleared) so the
 *    next tick scans it immediately; otherwise the row is created. Keywords and
 *    targets are written in the same transaction as the row: a fallback without
 *    its targets would scan the whole drama, and its keywords come from the
 *    primary it complements.
 *  - **retire** — the fallback is done (targets filled, or it failed and must
 *    never be revived for this episode). `enabled` goes to 0 and the targets are
 *    dropped, both in one transaction, so the next retirement cannot re-arm it.
 */
export function applyFallbackSubscription(
  change: FallbackSubscriptionChange,
): FallbackSubscriptionResult {
  return atomically(() => {
    if (change.action === 'retire') {
      const result = run(
        `UPDATE subscriptions
            SET enabled = 0, updated_at = ?
          WHERE id = ? AND kind = 'fallback'`,
        change.at,
        change.subscriptionId,
      );
      const retired = result.changes === 1;
      if (retired) writeFallbackTargets(change.subscriptionId, []);
      return { subscriptionId: change.subscriptionId, created: false, retired };
    }

    const { copyFrom } = change;
    const existing = get<SubscriptionFacts>(
      ROW_OF_DRAMA_AND_SOURCE_SQL,
      change.dramaId,
      change.sourceId,
    );
    let subscriptionId: number;
    let created = false;
    if (existing) {
      run(
        `UPDATE subscriptions
            SET kind = 'fallback', enabled = 1,
                quality_pref = ?, start_episode = ?,
                schedule_interval_seconds = ?, timezone = ?, next_run_at = NULL, updated_at = ?
          WHERE id = ?`,
        copyFrom.qualityPref,
        copyFrom.startEpisode,
        copyFrom.scheduleIntervalSeconds,
        copyFrom.timezone,
        change.at,
        existing.id,
      );
      subscriptionId = existing.id;
    } else {
      subscriptionId = run(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at,
            next_run_at, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, NULL, NULL, 'fallback', ?, ?)`,
        change.dramaId,
        change.sourceId,
        copyFrom.qualityPref,
        copyFrom.startEpisode,
        copyFrom.scheduleIntervalSeconds,
        copyFrom.timezone,
        change.at,
        change.at,
      ).lastInsertRowid;
      created = true;
    }
    writeKeywords('subscription_include', subscriptionId, change.include);
    writeKeywords('subscription_exclude', subscriptionId, change.exclude);
    writeFallbackTargets(subscriptionId, change.targets);
    return { subscriptionId, created, retired: false };
  });
}

/* ----------------------------------------------- intent 3: the bot ownership */

export interface BotSubscriptionInput {
  dramaId: number;
  sourceId: number;
  /** `timezone` of a bot row (never scanned; carried for shape only). */
  timezone: string;
  at?: string;
}

/**
 * Ensures the drama's bot subscription on that source: `kind='bot'`,
 * `enabled=0` (the scheduler must never scan it — it exists so a bot-imported
 * candidate has a subscription to belong to: size floor + idempotency key), and
 * rewrites a row that another path already made (`UNIQUE(drama_id, source_id)`
 * keeps it idempotent). `rule_version` stays 1: a bot row has no rules.
 */
export function ensureBotSubscription(input: BotSubscriptionInput): number {
  const at = input.at ?? nowIso();
  return atomically(() => {
    const existing = get<{ id: number; kind: string; enabled: number }>(
      'SELECT id, kind, enabled FROM subscriptions WHERE drama_id = ? AND source_id = ?',
      input.dramaId,
      input.sourceId,
    );
    if (existing) {
      if (existing.kind !== 'bot' || Number(existing.enabled) !== 0) {
        run(
          `UPDATE subscriptions
              SET kind = 'bot', enabled = 0, updated_at = ?
            WHERE id = ?`,
          at,
          existing.id,
        );
      }
      return Number(existing.id);
    }
    // No keyword/target child rows: a bot row carries no rules.
    return run(
      `INSERT INTO subscriptions
         (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
          timezone, enabled, rule_version, allow_small_files, created_at, updated_at, kind)
       VALUES (?, ?, NULL, NULL, 3600, ?, 0, 1, 0, ?, ?, 'bot')`,
      input.dramaId,
      input.sourceId,
      input.timezone,
      at,
      at,
    ).lastInsertRowid;
  });
}

/* ---------------------------------------------------- intent 4: scan results */

export interface ScanResultRecord {
  /** Moment the scan finished (`last_scan_at`); absent = leave it alone. */
  lastScanAt?: string;
  /** When the subscription is due next (`next_run_at`). */
  nextRunAt?: string;
  /** The temporary size-floor bypass has served its purpose (`allow_small_files = 0`). */
  clearAllowSmallFiles?: boolean;
}

/**
 * Records how a scan ended — the only writer of `last_scan_at` / `next_run_at`
 * and the only place that may clear `allow_small_files` (the bypass is granted
 * by a manual accept and expires after the scan it was granted for; the global
 * floor is the normal state). `rule_version`, `kind` and the switch ledger are
 * never touched here.
 */
export function recordScanResult(subscriptionId: number, record: ScanResultRecord): void {
  const assignments: string[] = [];
  const params: (string | number | null)[] = [];
  if (record.lastScanAt !== undefined) {
    assignments.push('last_scan_at = ?');
    params.push(record.lastScanAt);
  }
  if (record.nextRunAt !== undefined) {
    assignments.push('next_run_at = ?');
    params.push(record.nextRunAt);
  }
  if (record.clearAllowSmallFiles === true) {
    assignments.push('allow_small_files = 0');
  }
  if (assignments.length === 0) return;
  assignments.push('updated_at = ?');
  params.push(nowIso(), subscriptionId);
  run(`UPDATE subscriptions SET ${assignments.join(', ')} WHERE id = ?`, ...params);
}

/* ------------------------------------------- intent 5: the switch ledger */

/** Outcome codes of a probe that did not switch (migration 024). */
export type AutoSwitchProbeOutcomeCode = 'no_better_source' | 'flood_wait' | 'switched';

export type AutoSwitchChange =
  | {
      /**
       * A source change invalidated the ledger: the new channel is a fresh
       * baseline. The probes' verdict therefore restarts at "never probed",
       * while `auto_switch_at` / `auto_switch_count` stay as history.
       */
      action: 'reset';
      at?: string;
    }
  | {
      /** Monotonic observation: the source was seen at least at this episode. */
      action: 'observe';
      maxEpisode: number;
    }
  | {
      /** The probe ran but did not switch (its outcome selects the cooldown). */
      action: 'probe';
      at: string;
      outcome: AutoSwitchProbeOutcomeCode;
    }
  | {
      /**
       * The probe won: move the subscription to another source and append to the
       * history. Optimistically locked on the old source, so a concurrent manual
       * switch wins instead of being overwritten.
       */
      action: 'switch';
      sourceId: number;
      fromSourceId: number;
      at: string;
      /** Post-switch baseline (the episode the new source was seen at). */
      seenMax: number;
    };

/**
 * The `auto_switch_*` ledger (migrations 023/024) — the scheduler's memory of
 * how far a source got and what the last probe concluded.
 *
 * `reset` is the source-change arm: it is what a manual source change and the
 * primary↔fallback role swap call (the cursor half of that reset stays in
 * `scan-plan.ts`, ADR-0001). Returns whether a `switch` won its optimistic lock;
 * every other arm is unconditional and returns `false`.
 */
export function recordAutoSwitchChange(
  subscriptionId: number,
  change: AutoSwitchChange,
): boolean {
  switch (change.action) {
    case 'reset':
      run(
        `UPDATE subscriptions
            SET auto_switch_probe_at = NULL, auto_switch_seen_max = 0,
                auto_switch_probe_outcome = NULL, updated_at = ?
          WHERE id = ?`,
        change.at ?? nowIso(),
        subscriptionId,
      );
      return false;
    case 'observe':
      run(
        'UPDATE subscriptions SET auto_switch_seen_max = MAX(auto_switch_seen_max, ?) WHERE id = ?',
        change.maxEpisode,
        subscriptionId,
      );
      return false;
    case 'probe':
      run(
        `UPDATE subscriptions
            SET auto_switch_probe_at = ?, auto_switch_probe_outcome = ?
          WHERE id = ?`,
        change.at,
        change.outcome,
        subscriptionId,
      );
      return false;
    case 'switch': {
      const result = run(
        `UPDATE subscriptions
            SET source_id = ?, auto_switch_at = ?, auto_switch_probe_at = ?,
                auto_switch_probe_outcome = 'switched',
                auto_switch_seen_max = ?, auto_switch_count = auto_switch_count + 1,
                updated_at = ?
          WHERE id = ? AND source_id = ?`,
        change.sourceId,
        change.at,
        change.at,
        change.seenMax,
        nowIso(),
        subscriptionId,
        change.fromSourceId,
      );
      return result.changes === 1;
    }
  }
}

/* ------------------------------------------------------ intent 6: the reader */

/**
 * The row the queueing seam needs (`routes/tasks.ts` no longer runs
 * `SELECT *`): identity, role, the start episode and the size-floor bypass.
 * A projection, not a row dump — the column list stays here.
 */
export function subscriptionForQueue(subscriptionId: number): QueueSubscriptionFacts | undefined {
  return get<QueueSubscriptionFacts>(
    `SELECT id, drama_id, kind, start_episode, allow_small_files
       FROM subscriptions WHERE id = ?`,
    subscriptionId,
  );
}

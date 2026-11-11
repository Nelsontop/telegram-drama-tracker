/**
 * QQ audience (ADR-0005): the groups that interacted with the bot recently.
 *
 * Alerts deliver to this audience and the progress notifier falls back to it for
 * dramas created on the web UI, so the 7-day window and the `qq_commands` query
 * live in one place instead of being imported out of the alert module.
 *
 * Rows are ordered newest-first; a group appears once, attached to its newest
 * command so `qq_replies` audit rows still point at a real command.
 */

import { all } from '../../db/index.ts';

/** Recent-interaction window shared by every active-message sender. */
export const QQ_AUDIENCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecentGroupCommand {
  /** Newest command row of the group inside the window. */
  id: number;
  groupOpenId: string;
}

interface AudienceRow {
  id: number;
  group_openid: string;
}

function audienceRows(now: Date, windowMs: number): AudienceRow[] {
  const since = new Date(now.getTime() - windowMs).toISOString();
  const rows = all<AudienceRow>(
    `SELECT id, group_openid FROM qq_commands
      WHERE created_at >= ? AND group_openid <> ''
      ORDER BY id DESC`,
    since,
  );
  // Newest-first order means the first row per group is the newest one.
  const seen = new Set<string>();
  const unique: AudienceRow[] = [];
  for (const row of rows) {
    if (seen.has(row.group_openid)) continue;
    seen.add(row.group_openid);
    unique.push(row);
  }
  return unique;
}

/** Groups with any command interaction inside the window (stable ascending order). */
export function recentGroups(now: Date = new Date(), windowMs = QQ_AUDIENCE_WINDOW_MS): string[] {
  return audienceRows(now, windowMs)
    .map((row) => row.group_openid)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** Same audience, keeping the newest command id per group (audit attachment). */
export function recentGroupCommands(
  now: Date = new Date(),
  windowMs = QQ_AUDIENCE_WINDOW_MS,
): RecentGroupCommand[] {
  return audienceRows(now, windowMs).map((row) => ({
    id: Number(row.id),
    groupOpenId: row.group_openid,
  }));
}

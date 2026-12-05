/**
 * Listening progress and stats.
 *
 * Progress sync rules (shared by the web player and Aura's offline queue):
 * - The newest report wins, by the device clock (clientUpdatedAt). A phone
 *   that was offline for a day can't overwrite what you listened to since on
 *   the web, and the web can't overwrite a newer phone report.
 * - Device clocks more than 5 minutes in the future are clamped to server
 *   time, so one bad clock can't freeze a book's progress forever.
 * - Listening time is counted once per reportId: retried reports (Aura
 *   resends its queue after a dropped connection) don't inflate stats.
 */
import type { PutProgress, Stats } from "../../shared/schemas";
import { addDays, dayRange, localDay } from "../lib/time";
import { type ProgressRow, coverUrl, toProgress } from "./catalog-read";

/** Device clocks may run ahead of the server by at most this much. */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Seconds of listening that make a day count toward a streak. */
export const STREAK_MIN_SECONDS = 60;
/** Within this many seconds of the end, a book counts as finished. */
export const FINISH_THRESHOLD_SECONDS = 15;

/** Who is reporting, and where "today" is for them. */
export interface ProgressContext {
  userId: string;
  deviceId: string | null;
  timeZone: string;
  now: number;
}

/**
 * Apply one progress report.
 * @returns the stored progress after the report (which may be a newer one
 *          from another device, if this report was stale) and whether it won
 */
export async function putProgress(
  db: D1Database,
  ctx: ProgressContext,
  itemId: string,
  episodeId: string,
  body: PutProgress,
): Promise<{ progress: ReturnType<typeof toProgress>; applied: boolean; counted: boolean }> {
  const clientUpdatedAt = Math.min(body.clientUpdatedAt, ctx.now + MAX_CLOCK_SKEW_MS);
  const duration = body.duration;
  const position = duration > 0 ? Math.min(body.position, duration) : body.position;
  const isFinished = body.isFinished ?? (duration > 0 && position >= duration - FINISH_THRESHOLD_SECONDS);
  const fraction = isFinished ? 1 : duration > 0 ? Math.min(1, position / duration) : 0;

  // Count listening time once per report id.
  let counted = false;
  if (body.listenedSeconds && body.listenedSeconds > 0) {
    if (body.reportId) {
      const inserted = await db
        .prepare(
          "INSERT INTO progress_reports (id, user_id, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
        )
        .bind(`${ctx.userId}:${body.reportId}`, ctx.userId, ctx.now)
        .first();
      counted = inserted !== null;
    } else {
      counted = true;
    }
  }

  const statements: D1PreparedStatement[] = [];
  if (counted) {
    statements.push(
      db
        .prepare(
          `INSERT INTO listening_daily (user_id, day, item_id, episode_id, seconds) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (user_id, day, item_id, episode_id) DO UPDATE SET seconds = seconds + excluded.seconds`,
        )
        .bind(ctx.userId, reportDay(body.localDate, ctx), itemId, episodeId, body.listenedSeconds),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO media_progress (user_id, item_id, episode_id, position, duration, progress, is_finished,
           started_at, finished_at, client_updated_at, updated_at, device_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?8, ?11)
         ON CONFLICT (user_id, item_id, episode_id) DO UPDATE SET
           position = excluded.position, duration = excluded.duration, progress = excluded.progress,
           is_finished = excluded.is_finished,
           finished_at = CASE WHEN excluded.is_finished = 1
                              THEN COALESCE(media_progress.finished_at, excluded.finished_at) ELSE NULL END,
           client_updated_at = excluded.client_updated_at, updated_at = excluded.updated_at,
           device_id = excluded.device_id
         WHERE excluded.client_updated_at >= media_progress.client_updated_at
         RETURNING *`,
      )
      .bind(
        ctx.userId,
        itemId,
        episodeId,
        position,
        duration,
        fraction,
        isFinished ? 1 : 0,
        ctx.now,
        isFinished ? ctx.now : null,
        clientUpdatedAt,
        ctx.deviceId,
      ),
  );
  const results = await db.batch<ProgressRow>(statements);
  const written = results[results.length - 1]!.results[0];
  if (written) return { progress: toProgress(written), applied: true, counted };

  // Stale report: a newer position is already stored. Return it so the
  // device can jump to where the listener actually is.
  const current = await db
    .prepare("SELECT * FROM media_progress WHERE user_id = ? AND item_id = ? AND episode_id = ?")
    .bind(ctx.userId, itemId, episodeId)
    .first<ProgressRow>();
  return { progress: toProgress(current!), applied: false, counted };
}

/**
 * The day a report's listening time belongs to: the device's local date when
 * it's plausible (within a day of now in the listener's zone — devices may be
 * travelling), else today in the listener's time zone.
 */
function reportDay(localDate: string | undefined, ctx: ProgressContext): string {
  const today = localDay(ctx.now, ctx.timeZone);
  if (localDate && localDate >= addDays(today, -2) && localDate <= addDays(today, 1)) return localDate;
  return today;
}

/** Progress rows changed after `since` (server clock), for incremental sync. */
export async function progressSince(db: D1Database, userId: string, since: number) {
  const result = await db
    .prepare("SELECT * FROM media_progress WHERE user_id = ? AND updated_at > ? ORDER BY updated_at")
    .bind(userId, since)
    .all<ProgressRow>();
  return result.results.map(toProgress);
}

/**
 * Forget progress for an item or episode ("mark as not started"). Listening
 * stats are kept: the time was really spent.
 */
export async function deleteProgress(
  db: D1Database,
  userId: string,
  itemId: string,
  episodeId: string,
): Promise<boolean> {
  const result = await db
    .prepare("DELETE FROM media_progress WHERE user_id = ? AND item_id = ? AND episode_id = ?")
    .bind(userId, itemId, episodeId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ─── Stats ───────────────────────────────────────────────────────────────────

/** Current and longest streak from the set of days with enough listening. */
export function streaks(activeDays: Set<string>, today: string): { current: number; longest: number } {
  // Current streak: consecutive days ending today, or ending yesterday when
  // today has no listening yet (the streak isn't broken until today ends).
  let current = 0;
  let day = activeDays.has(today) ? today : addDays(today, -1);
  while (activeDays.has(day)) {
    current++;
    day = addDays(day, -1);
  }
  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const d of [...activeDays].sort()) {
    run = previous !== null && addDays(previous, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = d;
  }
  return { current, longest };
}

/** Listening stats for one user, with days in their time zone. */
export async function getStats(db: D1Database, userId: string, timeZone: string, now: number): Promise<Stats> {
  const today = localDay(now, timeZone);
  const [daysRes, finishedRes, topItemsRes, topAuthorsRes] = await db.batch([
    db
      .prepare("SELECT day, SUM(seconds) AS seconds FROM listening_daily WHERE user_id = ? GROUP BY day ORDER BY day")
      .bind(userId),
    db
      .prepare(
        `SELECT SUM(episode_id = '') AS books, SUM(episode_id != '') AS episodes
         FROM media_progress WHERE user_id = ? AND is_finished = 1`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT d.item_id, i.title, i.cover_key, i.cover_etag, SUM(d.seconds) AS seconds
         FROM listening_daily d JOIN items i ON i.id = d.item_id
         WHERE d.user_id = ? GROUP BY d.item_id ORDER BY seconds DESC LIMIT 5`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT p.id, p.name, SUM(d.seconds) AS seconds
         FROM listening_daily d
         JOIN item_people ip ON ip.item_id = d.item_id AND ip.role = 'author'
         JOIN people p ON p.id = ip.person_id
         WHERE d.user_id = ? GROUP BY p.id ORDER BY seconds DESC LIMIT 5`,
      )
      .bind(userId),
  ]);

  const perDay = new Map(
    ((daysRes?.results ?? []) as Array<{ day: string; seconds: number }>).map((r) => [r.day, r.seconds]),
  );
  const sumDays = (days: string[]) => days.reduce((s, d) => s + (perDay.get(d) ?? 0), 0);
  const active = new Set([...perDay].filter(([, s]) => s >= STREAK_MIN_SECONDS).map(([d]) => d));
  const { current, longest } = streaks(active, today);
  const finished = finishedRes?.results[0] as { books: number | null; episodes: number | null } | undefined;

  return {
    todaySeconds: perDay.get(today) ?? 0,
    weekSeconds: sumDays(dayRange(today, 7)),
    allTimeSeconds: [...perDay.values()].reduce((s, v) => s + v, 0),
    currentStreakDays: current,
    longestStreakDays: longest,
    days: dayRange(today, 14).map((date) => ({ date, seconds: perDay.get(date) ?? 0 })),
    booksFinished: finished?.books ?? 0,
    episodesFinished: finished?.episodes ?? 0,
    topItems: (
      (topItemsRes?.results ?? []) as Array<{
        item_id: string;
        title: string;
        cover_key: string | null;
        cover_etag: string | null;
        seconds: number;
      }>
    ).map((r) => ({
      itemId: r.item_id,
      title: r.title,
      coverUrl: coverUrl(r.item_id, r.cover_etag, r.cover_key),
      seconds: r.seconds,
    })),
    topAuthors: (topAuthorsRes?.results ?? []) as Array<{ id: string; name: string; seconds: number }>,
    timezone: timeZone,
  };
}

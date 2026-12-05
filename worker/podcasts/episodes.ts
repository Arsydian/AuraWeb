/**
 * Podcast episodes in D1: merge a parsed feed into a show's episode rows,
 * queue downloads, and trim old downloads ("keep the latest N").
 *
 * An episode row can come from the feed, from a file in the show folder, or
 * both. Feed episodes are keyed by guid. Files that were in the folder before
 * the show was subscribed (copied from Audiobookshelf, say) have no guid; the
 * first sync matches them to feed episodes by title so they aren't downloaded
 * a second time.
 */
import type { Env } from "../env";
import { recordFolderActivity } from "../ingest/events";
import { stableId } from "../lib/ids";
import { type FeedEpisode, type ParsedFeed, titleKey } from "./feed";

/** D1 batches are split so no single request grows too large. */
const BATCH_SIZE = 50;

/** Run statements in batches of BATCH_SIZE. */
async function runBatches(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += BATCH_SIZE) await db.batch(statements.slice(i, i + BATCH_SIZE));
}

/** Stable id of a feed episode (same id on every check, and after re-subscribing). */
export function feedEpisodeId(itemId: string, guid: string): Promise<string> {
  return stableId("episode", `${itemId}\n${guid}`);
}

// ─── Sync ───────────────────────────────────────────────────────────────────

interface ExistingRow {
  id: string;
  guid: string | null;
  title: string;
  pub_date: number | null;
}

export interface SyncResult {
  /** Feed episodes new to the show, newest first. */
  added: Array<{ id: string; pubDate: number | null }>;
  /** Files already in the folder that were matched to feed episodes. */
  matched: number;
}

/** Same calendar day (UTC). */
function sameDay(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && Math.floor(a / 86_400_000) === Math.floor(b / 86_400_000);
}

/**
 * Find the unmatched file for a feed episode: the same title, or failing
 * that, the same day with one title containing the other ("Ep. 12: Lore" vs
 * "Lore"). Matched files are taken out of `pool`.
 */
function takeFileMatch(pool: ExistingRow[], ep: FeedEpisode): ExistingRow | null {
  const key = titleKey(ep.title);
  if (!key) return null;
  let index = pool.findIndex((row) => titleKey(row.title) === key);
  if (index === -1) {
    index = pool.findIndex((row) => {
      const other = titleKey(row.title);
      return other.length >= 4 && sameDay(row.pub_date, ep.pubDate) && (other.includes(key) || key.includes(other));
    });
  }
  return index === -1 ? null : pool.splice(index, 1)[0]!;
}

/** The feed fields an episode row stores, in the order the statements below bind them. */
function feedValues(ep: FeedEpisode) {
  return [
    ep.title,
    ep.description,
    ep.pubDate,
    ep.season,
    ep.episode,
    ep.episodeType,
    ep.explicit ? 1 : 0,
    ep.enclosureUrl,
    ep.enclosureType,
    ep.enclosureLength,
  ] as const;
}

/**
 * Merge a feed's episodes into the show's rows.
 *   - known guid: refresh the feed fields (only rows that changed are written)
 *   - new guid matching a file already here: attach the guid to that file
 *   - otherwise: a new "available" episode, ready to download
 * Episodes that left the feed are kept: downloaded copies stay playable.
 */
export async function syncEpisodes(db: D1Database, itemId: string, feed: ParsedFeed, now: number): Promise<SyncResult> {
  const { results } = await db
    .prepare("SELECT id, guid, title, pub_date FROM episodes WHERE item_id = ?")
    .bind(itemId)
    .all<ExistingRow>();
  const byGuid = new Map(results.filter((r) => r.guid !== null).map((r) => [r.guid!, r]));
  const filePool = results.filter((r) => r.guid === null);

  const statements: D1PreparedStatement[] = [];
  const result: SyncResult = { added: [], matched: 0 };
  for (const ep of feed.episodes) {
    const known = byGuid.get(ep.guid);
    if (known) {
      // IS NOT compares NULLs too; unchanged rows match nothing and cost no write.
      statements.push(
        db
          .prepare(
            `UPDATE episodes SET title = ?1, description = ?2, pub_date = COALESCE(?3, pub_date), season = ?4,
               episode = ?5, episode_type = ?6, explicit = ?7, enclosure_url = ?8, enclosure_type = ?9,
               enclosure_length = ?10, duration = CASE WHEN r2_key IS NULL THEN ?11 ELSE duration END
             WHERE id = ?12 AND (title IS NOT ?1 OR description IS NOT ?2 OR (?3 IS NOT NULL AND pub_date IS NOT ?3)
               OR season IS NOT ?4 OR episode IS NOT ?5 OR episode_type IS NOT ?6 OR explicit IS NOT ?7
               OR enclosure_url IS NOT ?8 OR enclosure_type IS NOT ?9 OR enclosure_length IS NOT ?10
               OR (r2_key IS NULL AND duration IS NOT ?11))`,
          )
          .bind(...feedValues(ep), ep.duration, known.id),
      );
      continue;
    }
    const file = takeFileMatch(filePool, ep);
    if (file) {
      // The file keeps its audio, length and chapters; the feed supplies the rest.
      result.matched++;
      statements.push(
        db
          .prepare(
            `UPDATE episodes SET guid = ?, title = ?, description = ?, pub_date = COALESCE(?, pub_date), season = ?,
               episode = ?, episode_type = ?, explicit = ?, enclosure_url = ?, enclosure_type = ?, enclosure_length = ?
             WHERE id = ?`,
          )
          .bind(ep.guid, ...feedValues(ep), file.id),
      );
      continue;
    }
    const id = await feedEpisodeId(itemId, ep.guid);
    result.added.push({ id, pubDate: ep.pubDate });
    statements.push(
      db
        .prepare(
          `INSERT INTO episodes (id, item_id, guid, title, description, pub_date, season, episode, episode_type,
             explicit, enclosure_url, enclosure_type, enclosure_length, duration, status, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?)
           ON CONFLICT DO NOTHING`,
        )
        .bind(id, itemId, ep.guid, ...feedValues(ep), ep.duration, now),
    );
  }
  await runBatches(db, statements);
  return result;
}

// ─── Downloads ──────────────────────────────────────────────────────────────

/**
 * Mark episodes queued and send a download job for each. Episodes already
 * downloaded are skipped.
 * @returns how many were queued
 */
export async function queueDownloads(env: Env, episodeIds: string[]): Promise<number> {
  if (episodeIds.length === 0) return 0;
  const queued = await env.DB.prepare(
    `UPDATE episodes SET status = 'queued', error = NULL
     WHERE id IN (SELECT value FROM json_each(?)) AND r2_key IS NULL
     RETURNING id`,
  )
    .bind(JSON.stringify(episodeIds))
    .all<{ id: string }>();
  const jobs = queued.results.map((r) => ({ body: { type: "download-episode" as const, episodeId: r.id } }));
  for (let i = 0; i < jobs.length; i += 100) await env.JOBS.sendBatch(jobs.slice(i, i + 100));
  return jobs.length;
}

// ─── Keep latest ────────────────────────────────────────────────────────────

/**
 * Objects under `folder` that an episode download wrote, by key → episode id
 * (downloads tag their objects with customMetadata.episodeId). One list call
 * per 1,000 objects rather than a HEAD per episode.
 */
async function downloadedObjects(bucket: R2Bucket, folder: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: folder, cursor, include: ["customMetadata"] });
    for (const obj of page.objects) {
      const id = obj.customMetadata?.episodeId;
      if (id) found.set(obj.key, id);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return found;
}

interface DownloadedRow {
  id: string;
  r2_key: string;
  in_progress: number;
}

/**
 * Apply a show's "keep the latest N downloads" setting: delete the audio of
 * older episodes that AuraWeb downloaded (they can be downloaded again from
 * the feed). Never deleted automatically: episodes someone is part-way
 * through, and files that were put in the folder some other way (uploaded or
 * migrated, matched to the feed or not). Those may be the only copy, and a
 * feed often drops old episodes. Every episode with audio still counts
 * toward N, so "keep 3" with a big back catalog keeps only the 3 newest
 * downloads on top of it.
 * @returns how many downloads were removed
 */
export async function pruneDownloads(env: Env, itemId: string, now = Date.now()): Promise<number> {
  const db = env.DB;
  const feed = await db
    .prepare("SELECT f.keep_latest, i.folder FROM podcast_feeds f JOIN items i ON i.id = f.item_id WHERE f.item_id = ?")
    .bind(itemId)
    .first<{ keep_latest: number | null; folder: string }>();
  if (!feed?.keep_latest) return 0;

  const { results } = await db
    .prepare(
      `SELECT e.id, e.r2_key,
         EXISTS (SELECT 1 FROM media_progress mp WHERE mp.item_id = e.item_id AND mp.episode_id = e.id
                 AND mp.is_finished = 0 AND mp.position > 0) AS in_progress
       FROM episodes e
       WHERE e.item_id = ? AND e.guid IS NOT NULL AND e.r2_key IS NOT NULL
       ORDER BY e.pub_date DESC NULLS LAST, e.added_at DESC`,
    )
    .bind(itemId)
    .all<DownloadedRow>();
  const candidates = results.slice(feed.keep_latest).filter((r) => r.in_progress === 0);
  if (candidates.length === 0) return 0;
  const ours = await downloadedObjects(env.LIBRARY, feed.folder);
  const old = candidates.filter((r) => ours.get(r.r2_key) === r.id);
  if (old.length === 0) return 0;

  await env.LIBRARY.delete(old.map((r) => r.r2_key));
  await db
    .prepare(
      `UPDATE episodes SET r2_key = NULL, mime = NULL, size = NULL, etag = NULL, status = 'available', error = NULL
       WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(old.map((r) => r.id)))
    .run();
  // Rescan so the show's total length and size follow.
  await recordFolderActivity(env, [feed.folder], now);
  console.log(JSON.stringify({ event: "podcast_pruned", itemId, removed: old.length }));
  return old.length;
}

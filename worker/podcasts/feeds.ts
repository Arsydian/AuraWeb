/**
 * Podcast subscriptions: subscribe to a feed, check it for new episodes,
 * and unsubscribe.
 *
 * A subscribed show is an ordinary item in the podcasts library, backed by
 * the folder `podcasts/<Show>/`. Subscribing writes the show's
 * metadata.json and cover into that folder (so the files describe the show
 * on their own, as in Audiobookshelf), stores the feed in podcast_feeds, and
 * merges the feed's episodes. Downloads land in the same folder and the
 * normal folder scan reads their length and chapters.
 */
import type { Env } from "../env";
import { writePodcast } from "../db/catalog-write";
import { recordFolderActivity } from "../ingest/events";
import { mergeItemMeta } from "../ingest/merge";
import { audioMimeFor } from "../ingest/probe/probe";
import { itemIdFor, listItemFolder, removeItemAndCover } from "../ingest/scan-folder";
import { storeCover } from "../metadata/edit";
import { conflict } from "../lib/errors";
import { cleanSegment } from "../../shared/upload-rules";
import { NotAFeedError, type ParsedFeed, parseFeed, titleKey } from "./feed";
import { type FetchFn, FeedError, checkFeedUrl, defaultFetch, fetchFeed, fetchImage } from "./fetch";
import { pruneDownloads, queueDownloads, syncEpisodes } from "./episodes";

/** New episodes are downloaded automatically only if published this recently before subscribing. */
const AUTO_DOWNLOAD_WINDOW_MS = 7 * 86_400_000;

/** At most this many automatic downloads per check (a feed re-publishing its back catalog shouldn't flood R2). */
const MAX_AUTO_DOWNLOADS = 5;

/**
 * Fetch and parse a feed, turning parse problems into FeedErrors.
 * @returns the feed, plus the validators to send on the next check
 */
export async function loadFeed(
  url: string,
  fetchFn: FetchFn = defaultFetch,
): Promise<{ feed: ParsedFeed; etag: string | null; lastModified: string | null }> {
  const fetched = await fetchFeed(url, null, fetchFn);
  if (fetched === "not-modified") throw new FeedError("The feed answered without content.", true);
  try {
    return { feed: parseFeed(fetched.xml), etag: fetched.etag, lastModified: fetched.lastModified };
  } catch (err) {
    if (err instanceof NotAFeedError) throw new FeedError(err.message);
    throw err;
  }
}

// ─── Show folder ────────────────────────────────────────────────────────────

/**
 * The folder for a feed's show: an existing podcast with the same folder name
 * or title (files copied in before subscribing), else a new folder named
 * after the show.
 */
export async function showFolderFor(db: D1Database, title: string): Promise<string> {
  const name = cleanSegment(title) || "Podcast";
  const { results } = await db
    .prepare("SELECT folder, title FROM items WHERE library_id = 'podcasts'")
    .all<{ folder: string; title: string }>();
  const wanted = titleKey(title);
  const existing =
    results.find((r) => r.folder.toLowerCase() === `podcasts/${name}/`.toLowerCase()) ??
    results.find((r) => titleKey(r.title) === wanted);
  return existing?.folder ?? `podcasts/${name}/`;
}

/** Largest existing metadata.json read back before merging. */
const MAX_METADATA_BYTES = 1024 * 1024;

/**
 * Write the show's metadata.json in Audiobookshelf's podcast format. Values
 * already in the file win (someone may have edited them); the feed fills the
 * gaps and the feed URL is always current.
 */
async function writeShowMetadata(bucket: R2Bucket, folder: string, feed: ParsedFeed, feedUrl: string): Promise<void> {
  const key = `${folder}metadata.json`;
  let existing: Record<string, unknown> = {};
  const head = await bucket.head(key);
  if (head && head.size <= MAX_METADATA_BYTES) {
    try {
      const parsed: unknown = JSON.parse((await (await bucket.get(key))?.text())?.replace(/^\uFEFF/, "") ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // Not valid JSON: replace it.
    }
  }
  const fresh: Record<string, unknown> = {
    title: feed.title,
    author: feed.author,
    authors: feed.author ? [feed.author] : [],
    description: feed.description,
    genres: feed.genres,
    language: feed.language,
    explicit: feed.explicit,
    imageUrl: feed.imageUrl,
    type: "episodic",
  };
  const kept = Object.fromEntries(
    Object.entries(existing).filter(([, v]) => v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)),
  );
  const merged = { ...fresh, ...kept, feedUrl };
  await bucket.put(key, JSON.stringify(merged, null, 2) + "\n", {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

/** Save the feed's artwork as the folder cover, unless the folder already has an image. */
async function writeShowCover(env: Env, folder: string, feed: ParsedFeed, fetchFn: FetchFn): Promise<void> {
  if (!feed.imageUrl) return;
  const listing = await env.LIBRARY.list({ prefix: folder, delimiter: "/" });
  if (listing.objects.some((o) => /\.(jpe?g|png|webp)$/i.test(o.key))) return;
  const image = await fetchImage(feed.imageUrl, fetchFn);
  if (image) await storeCover(env.LIBRARY, folder, image.data, image.type, image.ext);
}

/**
 * Create the show's catalog row if the folder hasn't been scanned yet (a new
 * subscription has no audio, so there's nothing for a scan to find). The
 * forced rescan after subscribing fills in the cover.
 */
async function ensureShowItem(
  db: D1Database,
  itemId: string,
  folder: string,
  feed: ParsedFeed,
  userId: string | null,
  now: number,
): Promise<void> {
  if (await db.prepare("SELECT 1 FROM items WHERE id = ?").bind(itemId).first()) return;
  const showName = folder.slice("podcasts/".length, -1);
  const meta = mergeItemMeta({
    path: { library: "podcasts", people: [], title: showName },
    metadataJson: {
      title: feed.title,
      authors: feed.author ? [feed.author] : undefined,
      description: feed.description ?? undefined,
      genres: feed.genres,
      language: feed.language ?? undefined,
      explicit: feed.explicit,
    },
    multiFile: true,
    fallbackTitle: showName,
  });
  meta.series = [];
  await writePodcast(
    db,
    {
      id: itemId,
      libraryId: "podcasts",
      mediaType: "podcast",
      folder,
      meta,
      duration: 0,
      size: 0,
      trackCount: 0,
      coverKey: null,
      coverEtag: null,
      statusDetail: null,
      now,
      addedBy: userId,
    },
    [],
    [],
    [],
  );
}

// ─── Subscribe ──────────────────────────────────────────────────────────────

export interface SubscribeOptions {
  feedUrl: string;
  autoDownload: boolean;
  /** Download this many of the newest episodes now (ones already in the folder count). */
  downloadLatest: number;
}

export interface SubscribeResult {
  itemId: string;
  title: string;
  episodes: number;
  matchedFiles: number;
  queuedDownloads: number;
}

/**
 * Subscribe to a feed.
 * @throws FeedError when the feed can't be read; ApiError 409 when already subscribed
 */
export async function subscribe(
  env: Env,
  options: SubscribeOptions,
  userId: string | null,
  now = Date.now(),
  fetchFn: FetchFn = defaultFetch,
): Promise<SubscribeResult> {
  const db = env.DB;
  const url = checkFeedUrl(options.feedUrl);
  if (await db.prepare("SELECT 1 FROM podcast_feeds WHERE feed_url = ?").bind(url).first()) {
    throw conflict("You're already subscribed to this feed.");
  }
  const { feed, etag, lastModified } = await loadFeed(url, fetchFn);
  const folder = await showFolderFor(db, feed.title);
  const itemId = await itemIdFor(folder);
  if (await db.prepare("SELECT 1 FROM podcast_feeds WHERE item_id = ?").bind(itemId).first()) {
    throw conflict(`"${feed.title}" is already subscribed with a different feed address.`);
  }

  await writeShowMetadata(env.LIBRARY, folder, feed, url);
  await writeShowCover(env, folder, feed, fetchFn);
  await ensureShowItem(db, itemId, folder, feed, userId, now);
  await db
    .prepare(
      `INSERT INTO podcast_feeds (item_id, feed_url, auto_download, etag, last_modified, last_checked_at,
         subscribed_by, subscribed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    // The validators let the first hourly check get a cheap "304 Not Modified".
    .bind(itemId, url, options.autoDownload ? 1 : 0, etag, lastModified, now, userId, now)
    .run();
  const sync = await syncEpisodes(db, itemId, feed, now);

  // The newest N feed episodes, minus any already in the folder.
  let queuedDownloads = 0;
  if (options.downloadLatest > 0) {
    const { results } = await db
      .prepare(
        `SELECT id FROM episodes WHERE item_id = ?1 AND r2_key IS NULL
           AND id IN (SELECT id FROM episodes WHERE item_id = ?1 AND guid IS NOT NULL
                      ORDER BY pub_date DESC NULLS LAST LIMIT ?2)`,
      )
      .bind(itemId, options.downloadLatest)
      .all<{ id: string }>();
    queuedDownloads = await queueDownloads(
      env,
      results.map((r) => r.id),
    );
  }

  // Pick up the cover and metadata.json now rather than after the quiet period.
  await recordFolderActivity(env, [folder], now, true);
  console.log(JSON.stringify({ event: "podcast_subscribed", itemId, episodes: feed.episodes.length, ...sync }));
  return {
    itemId,
    title: feed.title,
    episodes: feed.episodes.length,
    matchedFiles: sync.matched,
    queuedDownloads,
  };
}

// ─── Check ──────────────────────────────────────────────────────────────────

interface FeedRow {
  item_id: string;
  feed_url: string;
  auto_download: number;
  etag: string | null;
  last_modified: string | null;
  subscribed_at: number;
}

export interface CheckResult {
  newEpisodes: number;
  queuedDownloads: number;
  /** Set when the feed couldn't be read (also stored as the feed's last_error). */
  error: string | null;
}

/**
 * Check one feed for new episodes. Problems are recorded on the feed (shown
 * on the show's page) rather than thrown: the next hourly check tries again.
 * @returns null when the show has no feed
 */
export async function checkFeed(
  env: Env,
  itemId: string,
  now = Date.now(),
  fetchFn: FetchFn = defaultFetch,
): Promise<CheckResult | null> {
  const db = env.DB;
  const row = await db
    .prepare(
      "SELECT item_id, feed_url, auto_download, etag, last_modified, subscribed_at FROM podcast_feeds WHERE item_id = ?",
    )
    .bind(itemId)
    .first<FeedRow>();
  if (!row) return null;

  const fail = async (message: string): Promise<CheckResult> => {
    await db
      .prepare("UPDATE podcast_feeds SET last_checked_at = ?, last_error = ? WHERE item_id = ?")
      .bind(now, message, itemId)
      .run();
    console.warn(JSON.stringify({ event: "feed_check_failed", itemId, error: message }));
    return { newEpisodes: 0, queuedDownloads: 0, error: message };
  };

  let feed: ParsedFeed;
  let validators: { etag: string | null; lastModified: string | null };
  try {
    const fetched = await fetchFeed(row.feed_url, { etag: row.etag, lastModified: row.last_modified }, fetchFn);
    if (fetched === "not-modified") {
      await db
        .prepare("UPDATE podcast_feeds SET last_checked_at = ?, last_error = NULL WHERE item_id = ?")
        .bind(now, itemId)
        .run();
      return { newEpisodes: 0, queuedDownloads: 0, error: null };
    }
    feed = parseFeed(fetched.xml);
    validators = fetched;
  } catch (err) {
    if (err instanceof FeedError || err instanceof NotAFeedError) return fail(err.message);
    throw err;
  }

  const sync = await syncEpisodes(db, itemId, feed, now);

  // The publisher moved the feed: follow it, unless another show already uses that address.
  let feedUrl = row.feed_url;
  if (feed.newFeedUrl) {
    try {
      const moved = checkFeedUrl(feed.newFeedUrl);
      const taken = await db.prepare("SELECT 1 FROM podcast_feeds WHERE feed_url = ?").bind(moved).first();
      if (moved !== row.feed_url && !taken) feedUrl = moved;
    } catch {
      // Not a usable address: keep the old one.
    }
  }
  const moved = feedUrl !== row.feed_url;
  await db
    .prepare(
      `UPDATE podcast_feeds SET feed_url = ?, etag = ?, last_modified = ?, last_checked_at = ?, last_error = NULL
       WHERE item_id = ?`,
    )
    // A moved feed starts without validators: they belonged to the old address.
    .bind(feedUrl, moved ? null : validators.etag, moved ? null : validators.lastModified, now, itemId)
    .run();

  let queuedDownloads = 0;
  if (row.auto_download === 1 && sync.added.length > 0) {
    // Recent episodes only; anything older is back catalog the feed just exposed.
    const since = row.subscribed_at - AUTO_DOWNLOAD_WINDOW_MS;
    const recent = sync.added.filter((e) => e.pubDate === null || e.pubDate >= since);
    recent.sort((a, b) => (b.pubDate ?? now) - (a.pubDate ?? now));
    queuedDownloads = await queueDownloads(
      env,
      recent.slice(0, MAX_AUTO_DOWNLOADS).map((e) => e.id),
    );
  }
  if (sync.added.length > 0) {
    console.log(JSON.stringify({ event: "feed_new_episodes", itemId, added: sync.added.length, queuedDownloads }));
  }
  return { newEpisodes: sync.added.length, queuedDownloads, error: null };
}

/**
 * Queue a check of every feed not checked in the last ~hour (the hourly cron).
 * Checks are spread a few seconds apart so they don't all start at once.
 * @returns how many were queued
 */
export async function queueDueFeedChecks(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT item_id FROM podcast_feeds WHERE last_checked_at IS NULL OR last_checked_at < ? ORDER BY last_checked_at",
  )
    // 50 minutes, so a check that ran a little late last hour is still due now.
    .bind(now - 50 * 60_000)
    .all<{ item_id: string }>();
  const jobs = results.map((r, i) => ({
    body: { type: "check-feed" as const, itemId: r.item_id },
    delaySeconds: Math.min(600, i * 3),
  }));
  for (let i = 0; i < jobs.length; i += 100) await env.JOBS.sendBatch(jobs.slice(i, i + 100));
  return jobs.length;
}

// ─── Settings and unsubscribe ───────────────────────────────────────────────

/**
 * Change a show's download settings. Lowering "keep latest" trims old
 * downloads right away.
 * @returns false when the show has no feed
 */
export async function updateFeedSettings(
  env: Env,
  itemId: string,
  settings: { autoDownload?: boolean; keepLatest?: number | null },
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE podcast_feeds SET
       auto_download = COALESCE(?, auto_download),
       keep_latest = CASE WHEN ? THEN ? ELSE keep_latest END
     WHERE item_id = ?`,
  )
    .bind(
      settings.autoDownload === undefined ? null : settings.autoDownload ? 1 : 0,
      settings.keepLatest !== undefined ? 1 : 0,
      settings.keepLatest ?? null,
      itemId,
    )
    .run();
  if (res.meta.changes === 0) return false;
  if (settings.keepLatest) await pruneDownloads(env, itemId);
  return true;
}

/**
 * Stop following a feed. Downloaded episodes stay as ordinary files; feed
 * episodes that were never downloaded disappear. A show left with no audio at
 * all is removed, along with its folder.
 * @returns whether the show itself was removed, or null when it has no feed
 */
export async function unsubscribe(
  env: Env,
  itemId: string,
  now = Date.now(),
): Promise<{ removedShow: boolean } | null> {
  const db = env.DB;
  const item = await db
    .prepare("SELECT i.folder FROM items i JOIN podcast_feeds f ON f.item_id = i.id WHERE i.id = ?")
    .bind(itemId)
    .first<{ folder: string }>();
  if (!item) return null;
  await db.batch([
    db.prepare("DELETE FROM episodes WHERE item_id = ? AND r2_key IS NULL").bind(itemId),
    db
      .prepare(
        `UPDATE episodes SET guid = NULL, enclosure_url = NULL, enclosure_type = NULL, enclosure_length = NULL
         WHERE item_id = ?`,
      )
      .bind(itemId),
    db.prepare("DELETE FROM podcast_feeds WHERE item_id = ?").bind(itemId),
  ]);
  // Decide from R2, not D1: audio that arrived but isn't scanned yet must survive.
  const objects = await listItemFolder(env.LIBRARY, item.folder);
  if (!objects.some((o) => audioMimeFor(o.key))) {
    // Only metadata.json and the cover are left: remove the folder too.
    for (let i = 0; i < objects.length; i += 1000) {
      await env.LIBRARY.delete(objects.slice(i, i + 1000).map((o) => o.key));
    }
    await removeItemAndCover(env, itemId);
    console.log(JSON.stringify({ event: "podcast_unsubscribed", itemId, removedShow: true }));
    return { removedShow: true };
  }
  await recordFolderActivity(env, [item.folder], now, true);
  console.log(JSON.stringify({ event: "podcast_unsubscribed", itemId, removedShow: false }));
  return { removedShow: false };
}

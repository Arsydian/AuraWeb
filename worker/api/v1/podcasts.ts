/**
 * Podcast subscriptions and episode downloads.
 *
 *   GET    /podcasts/search?term=     search Apple's podcast directory
 *   GET    /podcasts/preview?url=     read a feed before subscribing
 *   POST   /podcasts                  subscribe to a feed
 *   PATCH  /podcasts/{id}/feed        auto-download and "keep latest" settings
 *   POST   /podcasts/{id}/check       look for new episodes now
 *   DELETE /podcasts/{id}/feed        unsubscribe (admins)
 *   POST   /episodes/{id}/download    download one episode from the feed
 *   DELETE /episodes/{id}/audio       delete a downloaded episode's file (admins)
 *
 * Contributors subscribe and download; only admins unsubscribe or delete
 * (see auth/permissions.ts). The work itself lives in worker/podcasts/.
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ErrorSchema,
  FeedCheckSchema,
  FeedInfoSchema,
  FeedPreviewQuerySchema,
  FeedPreviewSchema,
  FeedSettingsSchema,
  IdParamSchema,
  OkSchema,
  PodcastSearchQuerySchema,
  PodcastSearchResultSchema,
  QueuedSchema,
  SubscribeResultSchema,
  SubscribeSchema,
  type FeedInfo,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { requirePermission } from "../../auth/permissions";
import { enforceRateLimit } from "../../auth/rate-limit";
import { recordFolderActivity } from "../../ingest/events";
import { itemIdFor } from "../../ingest/scan-folder";
import { ApiError, badRequest, conflict, notFound } from "../../lib/errors";
import { queueDownloads } from "../../podcasts/episodes";
import { FeedError, checkFeedUrl, searchDirectory } from "../../podcasts/fetch";
import { checkFeed, loadFeed, showFolderFor, subscribe, unsubscribe, updateFeedSettings } from "../../podcasts/feeds";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";

const TAGS = ["Podcasts"];

/** Upstream (feed or directory) failures, documented on the routes that call out. */
const upstreamFailed = { 502: jsonResponse(ErrorSchema, "The feed or directory couldn't be read") };

const searchRoute = createRoute({
  method: "get",
  path: "/podcasts/search",
  tags: TAGS,
  summary: "Search Apple's podcast directory",
  middleware: requirePermission("podcast.subscribe"),
  request: { query: PodcastSearchQuerySchema },
  responses: {
    200: jsonResponse(PodcastSearchResultSchema, "Shows with a public feed"),
    ...errorResponses,
    ...upstreamFailed,
  },
});

const previewRoute = createRoute({
  method: "get",
  path: "/podcasts/preview",
  tags: TAGS,
  summary: "Read a feed before subscribing",
  middleware: requirePermission("podcast.subscribe"),
  request: { query: FeedPreviewQuerySchema },
  responses: {
    200: jsonResponse(FeedPreviewSchema, "The show the feed describes"),
    ...errorResponses,
    ...upstreamFailed,
  },
});

const subscribeRoute = createRoute({
  method: "post",
  path: "/podcasts",
  tags: TAGS,
  summary: "Subscribe to a podcast feed",
  description:
    "Creates the show (or attaches the feed to a show whose files are already in the library: those files " +
    "are matched to feed episodes by title and not downloaded again), then queues downloads of the newest " +
    "`downloadLatest` episodes.",
  middleware: requirePermission("podcast.subscribe"),
  request: { body: jsonBody(SubscribeSchema) },
  responses: {
    200: jsonResponse(SubscribeResultSchema, "Subscribed"),
    409: jsonResponse(ErrorSchema, "Already subscribed"),
    ...errorResponses,
    ...upstreamFailed,
  },
});

const settingsRoute = createRoute({
  method: "patch",
  path: "/podcasts/{id}/feed",
  tags: TAGS,
  summary: "Change a show's download settings",
  description: "Lowering keepLatest deletes older downloads right away (they can be downloaded again).",
  middleware: requirePermission("podcast.subscribe"),
  request: { params: IdParamSchema, body: jsonBody(FeedSettingsSchema) },
  responses: { 200: jsonResponse(FeedInfoSchema, "Updated settings"), ...errorResponses },
});

const checkRoute = createRoute({
  method: "post",
  path: "/podcasts/{id}/check",
  tags: TAGS,
  summary: "Check a show's feed for new episodes now",
  middleware: requirePermission("podcast.subscribe"),
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(FeedCheckSchema, "What was found"), ...errorResponses, ...upstreamFailed },
});

const unsubscribeRoute = createRoute({
  method: "delete",
  path: "/podcasts/{id}/feed",
  tags: TAGS,
  summary: "Unsubscribe from a show's feed",
  description:
    "Downloaded episodes stay as ordinary files; episodes that were never downloaded disappear. A show with " +
    "no downloads left is removed.",
  middleware: requirePermission("podcast.unsubscribe"),
  request: { params: IdParamSchema },
  responses: {
    200: jsonResponse(z.object({ ok: z.literal(true), removedShow: z.boolean() }), "Unsubscribed"),
    ...errorResponses,
  },
});

const downloadRoute = createRoute({
  method: "post",
  path: "/episodes/{id}/download",
  tags: TAGS,
  summary: "Download an episode from the show's feed",
  middleware: requirePermission("podcast.download"),
  request: { params: IdParamSchema },
  responses: {
    200: jsonResponse(QueuedSchema, "Download queued"),
    409: jsonResponse(ErrorSchema, "Already downloaded, or not in a feed"),
    ...errorResponses,
  },
});

const deleteAudioRoute = createRoute({
  method: "delete",
  path: "/episodes/{id}/audio",
  tags: TAGS,
  summary: "Delete a downloaded episode's file",
  description:
    "Feed episodes go back to 'available' and can be downloaded again; files the feed doesn't list are gone.",
  middleware: requirePermission("delete"),
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(OkSchema, "Deleted"), ...errorResponses },
});

/** FeedError → 400 (wrong address, not a feed) or 502 (the server's trouble). */
function feedFailure(err: unknown): never {
  if (err instanceof FeedError) {
    throw err.transient ? new ApiError(502, "unavailable", err.message) : badRequest(err.message);
  }
  throw err;
}

/** A show's feed settings in API shape, or null when it isn't subscribed. */
async function feedInfo(db: D1Database, itemId: string): Promise<FeedInfo | null> {
  const row = await db
    .prepare(
      "SELECT feed_url, auto_download, keep_latest, last_checked_at, last_error FROM podcast_feeds WHERE item_id = ?",
    )
    .bind(itemId)
    .first<{
      feed_url: string;
      auto_download: number;
      keep_latest: number | null;
      last_checked_at: number | null;
      last_error: string | null;
    }>();
  return row
    ? {
        feedUrl: row.feed_url,
        autoDownload: row.auto_download === 1,
        keepLatest: row.keep_latest,
        lastCheckedAt: row.last_checked_at,
        lastError: row.last_error,
      }
    : null;
}

/** Normalized form for comparing feed addresses (http vs https, trailing junk). */
function sameFeedKey(url: string): string {
  try {
    return checkFeedUrl(url).replace(/^http:/, "https:");
  } catch {
    return url;
  }
}

export function registerPodcastRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(searchRoute, async (c) => {
    await enforceRateLimit(c.env.RL_LOOKUP, `podcast-search:${c.var.auth.user.id}`);
    const shows = await searchDirectory(c.req.valid("query").term).catch(feedFailure);
    // Mark shows already subscribed, matching addresses loosely (directories list http:// feeds too).
    const { results } = await c.env.DB.prepare("SELECT item_id, feed_url FROM podcast_feeds").all<{
      item_id: string;
      feed_url: string;
    }>();
    const subscribed = new Map(results.map((r) => [sameFeedKey(r.feed_url), r.item_id]));
    return c.json(
      { results: shows.map((s) => ({ ...s, subscribedItemId: subscribed.get(sameFeedKey(s.feedUrl)) ?? null })) },
      200,
    );
  });

  app.openapi(previewRoute, async (c) => {
    await enforceRateLimit(c.env.RL_LOOKUP, `podcast-preview:${c.var.auth.user.id}`);
    const db = c.env.DB;
    let url: string;
    try {
      url = checkFeedUrl(c.req.valid("query").url);
    } catch (err) {
      feedFailure(err);
    }
    const { feed } = await loadFeed(url).catch(feedFailure);
    const subscribed = await db
      .prepare("SELECT item_id FROM podcast_feeds WHERE feed_url = ?")
      .bind(url)
      .first<{ item_id: string }>();
    // A show of the same name already in the library: its files will be matched, not downloaded again.
    const existingId = await itemIdFor(await showFolderFor(db, feed.title));
    const existing = await db
      .prepare("SELECT 1 FROM items i WHERE i.id = ? AND EXISTS (SELECT 1 FROM episodes e WHERE e.item_id = i.id)")
      .bind(existingId)
      .first();
    return c.json(
      {
        feedUrl: url,
        title: feed.title,
        author: feed.author,
        description: feed.description,
        coverUrl: feed.imageUrl,
        episodeCount: feed.episodes.length,
        latestEpisodes: feed.episodes
          .slice(0, 3)
          .map((e) => ({ title: e.title, pubDate: e.pubDate, duration: e.duration })),
        subscribedItemId: subscribed?.item_id ?? null,
        existingShowItemId: existing && !subscribed ? existingId : null,
      },
      200,
    );
  });

  app.openapi(subscribeRoute, async (c) => {
    await enforceRateLimit(c.env.RL_WRITE, `subscribe:${c.var.auth.user.id}`);
    const body = c.req.valid("json");
    const result = await subscribe(c.env, body, c.var.auth.user.id).catch(feedFailure);
    return c.json(result, 200);
  });

  app.openapi(settingsRoute, async (c) => {
    const { id } = c.req.valid("param");
    if (!(await updateFeedSettings(c.env, id, c.req.valid("json"))))
      throw notFound("This show isn't subscribed to a feed");
    return c.json((await feedInfo(c.env.DB, id))!, 200);
  });

  app.openapi(checkRoute, async (c) => {
    await enforceRateLimit(c.env.RL_WRITE, `feed-check:${c.var.auth.user.id}`);
    const result = await checkFeed(c.env, c.req.valid("param").id);
    if (!result) throw notFound("This show isn't subscribed to a feed");
    if (result.error) throw new ApiError(502, "unavailable", result.error);
    return c.json({ newEpisodes: result.newEpisodes, queuedDownloads: result.queuedDownloads }, 200);
  });

  app.openapi(unsubscribeRoute, async (c) => {
    const result = await unsubscribe(c.env, c.req.valid("param").id);
    if (!result) throw notFound("This show isn't subscribed to a feed");
    return c.json({ ok: true as const, removedShow: result.removedShow }, 200);
  });

  app.openapi(downloadRoute, async (c) => {
    const { id } = c.req.valid("param");
    const ep = await c.env.DB.prepare("SELECT r2_key, enclosure_url FROM episodes WHERE id = ?")
      .bind(id)
      .first<{ r2_key: string | null; enclosure_url: string | null }>();
    if (!ep) throw notFound("No such episode");
    if (ep.r2_key) throw conflict("This episode is already downloaded");
    if (!ep.enclosure_url) throw conflict("This episode isn't in a feed, so there's nothing to download");
    return c.json({ queued: await queueDownloads(c.env, [id]) }, 200);
  });

  app.openapi(deleteAudioRoute, async (c) => {
    const { id } = c.req.valid("param");
    const db = c.env.DB;
    const ep = await db
      .prepare("SELECT e.r2_key, e.guid, i.folder FROM episodes e JOIN items i ON i.id = e.item_id WHERE e.id = ?")
      .bind(id)
      .first<{ r2_key: string | null; guid: string | null; folder: string }>();
    if (!ep?.r2_key) throw notFound("This episode has no downloaded file");
    await c.env.LIBRARY.delete(ep.r2_key);
    await db
      .prepare(
        ep.guid
          ? "UPDATE episodes SET r2_key = NULL, mime = NULL, size = NULL, etag = NULL, status = 'available' WHERE id = ?"
          : "DELETE FROM episodes WHERE id = ?",
      )
      .bind(id)
      .run();
    // Rescan so the show's total length and size follow.
    await recordFolderActivity(c.env, [ep.folder], Date.now());
    return c.json({ ok: true as const }, 200);
  });
}

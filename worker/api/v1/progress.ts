/**
 * Listening progress and stats.
 *
 *   GET    /progress?since=                        everything changed after `since` (server ms)
 *   PUT    /progress/:itemId                       report a book position (newest wins)
 *   PUT    /progress/:itemId/episodes/:episodeId   report an episode position
 *   DELETE /progress/:itemId[/episodes/:episodeId] mark as not started
 *   GET    /me/stats                               listening stats in the caller's time zone
 *
 * Sync model for Aura: keep `serverTime` from each GET and pass it back as
 * `since`; queue PUTs while offline and send them later with their original
 * clientUpdatedAt and a reportId. See worker/db/progress.ts for the rules.
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  OkSchema,
  ProgressListSchema,
  ProgressSchema,
  PutProgressSchema,
  StatsSchema,
  type PutProgress,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { deleteProgress, getStats, progressSince, putProgress } from "../../db/progress";
import { notFound } from "../../lib/errors";
import { userTimeZone } from "../../lib/time";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";

/**
 * `since` overlap: rows written by requests still in flight when a GET ran
 * can carry slightly earlier timestamps, so serverTime is set a few seconds
 * back. Clients may see a row twice, never miss one.
 */
const SINCE_OVERLAP_MS = 5000;

const pathParam = (name: string) =>
  z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name, in: "path" } });
const ItemParam = z.object({ itemId: pathParam("itemId") });
const EpisodeParam = z.object({ itemId: pathParam("itemId"), episodeId: pathParam("episodeId") });

const listRoute = createRoute({
  method: "get",
  path: "/progress",
  tags: ["Progress"],
  summary: "My progress, optionally only what changed since a previous sync",
  request: { query: z.object({ since: z.coerce.number().int().min(0).default(0) }) },
  responses: { 200: jsonResponse(ProgressListSchema, "Progress records"), ...errorResponses },
});

const putBookRoute = createRoute({
  method: "put",
  path: "/progress/{itemId}",
  tags: ["Progress"],
  summary: "Report position in a book",
  request: { params: ItemParam, body: jsonBody(PutProgressSchema) },
  responses: {
    200: jsonResponse(ProgressSchema, "Stored progress (a newer one from another device wins)"),
    ...errorResponses,
  },
});

const putEpisodeRoute = createRoute({
  method: "put",
  path: "/progress/{itemId}/episodes/{episodeId}",
  tags: ["Progress"],
  summary: "Report position in a podcast episode",
  request: { params: EpisodeParam, body: jsonBody(PutProgressSchema) },
  responses: { 200: jsonResponse(ProgressSchema, "Stored progress"), ...errorResponses },
});

const deleteBookRoute = createRoute({
  method: "delete",
  path: "/progress/{itemId}",
  tags: ["Progress"],
  summary: "Mark a book as not started",
  request: { params: ItemParam },
  responses: { 200: jsonResponse(OkSchema, "Cleared"), ...errorResponses },
});

const deleteEpisodeRoute = createRoute({
  method: "delete",
  path: "/progress/{itemId}/episodes/{episodeId}",
  tags: ["Progress"],
  summary: "Mark an episode as not played",
  request: { params: EpisodeParam },
  responses: { 200: jsonResponse(OkSchema, "Cleared"), ...errorResponses },
});

const statsRoute = createRoute({
  method: "get",
  path: "/me/stats",
  tags: ["Progress"],
  summary: "My listening stats",
  responses: { 200: jsonResponse(StatsSchema, "Stats"), ...errorResponses },
});

/** 404 unless the item exists (and, for episodes, the episode belongs to it). */
async function assertTarget(db: D1Database, itemId: string, episodeId: string): Promise<void> {
  const found = episodeId
    ? await db.prepare("SELECT 1 FROM episodes WHERE id = ? AND item_id = ?").bind(episodeId, itemId).first()
    : await db.prepare("SELECT 1 FROM items WHERE id = ? AND media_type = 'book'").bind(itemId).first();
  if (!found) throw notFound(episodeId ? "Episode" : "Book");
}

export function registerProgressRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(listRoute, async (c) => {
    const now = Date.now();
    const progress = await progressSince(c.env.DB, c.var.auth.user.id, c.req.valid("query").since);
    return c.json({ progress, serverTime: now - SINCE_OVERLAP_MS }, 200);
  });

  /** Shared PUT logic for books (episodeId "") and episodes. */
  const put = async (
    db: D1Database,
    auth: AppEnv["Variables"]["auth"],
    itemId: string,
    episodeId: string,
    body: PutProgress,
  ) => {
    await assertTarget(db, itemId, episodeId);
    const context = {
      userId: auth.user.id,
      deviceId: auth.deviceId,
      timeZone: userTimeZone(auth.user.timezone),
      now: Date.now(),
    };
    return (await putProgress(db, context, itemId, episodeId, body)).progress;
  };

  app.openapi(putBookRoute, async (c) =>
    c.json(await put(c.env.DB, c.var.auth, c.req.valid("param").itemId, "", c.req.valid("json")), 200),
  );
  app.openapi(putEpisodeRoute, async (c) => {
    const { itemId, episodeId } = c.req.valid("param");
    return c.json(await put(c.env.DB, c.var.auth, itemId, episodeId, c.req.valid("json")), 200);
  });

  app.openapi(deleteBookRoute, async (c) => {
    await deleteProgress(c.env.DB, c.var.auth.user.id, c.req.valid("param").itemId, "");
    return c.json({ ok: true as const }, 200);
  });
  app.openapi(deleteEpisodeRoute, async (c) => {
    const { itemId, episodeId } = c.req.valid("param");
    await deleteProgress(c.env.DB, c.var.auth.user.id, itemId, episodeId);
    return c.json({ ok: true as const }, 200);
  });

  app.openapi(statsRoute, async (c) => {
    const { user } = c.var.auth;
    return c.json(await getStats(c.env.DB, user.id, userTimeZone(user.timezone), Date.now()), 200);
  });
}

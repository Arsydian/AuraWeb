/**
 * Library administration: ingest status, rescans and bulk metadata matching.
 *
 *   GET  /library/ingest        every folder in R2 and how it was read (Settings → Ingest)
 *   POST /library/rescan        rescan one folder, or every folder
 *   POST /library/scan          "Scan library": find folders the event pipeline missed
 *   POST /library/quick-match   fill missing descriptions and covers from Audible / Google Books
 *
 * Contributors and admins only (see auth/permissions.ts).
 */
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  IngestListQuerySchema,
  IngestListSchema,
  LibraryScanSchema,
  QueuedSchema,
  QuickMatchRequestSchema,
  RescanRequestSchema,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { requirePermission } from "../../auth/permissions";
import { enforceRateLimit } from "../../auth/rate-limit";
import { isItemFolder, knownFolders, listIngestFolders, scanLibrary } from "../../db/ingest";
import { recordFolderActivity } from "../../ingest/events";
import { queueQuickMatch } from "../../metadata/quick-match";
import { badRequest } from "../../lib/errors";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";

const ingestRoute = createRoute({
  method: "get",
  path: "/library/ingest",
  tags: ["Library admin"],
  summary: "Ingest status of every folder",
  middleware: requirePermission("library.ingest.view"),
  request: { query: IngestListQuerySchema },
  responses: { 200: jsonResponse(IngestListSchema, "Folders, problems first"), ...errorResponses },
});

const rescanRoute = createRoute({
  method: "post",
  path: "/library/rescan",
  tags: ["Library admin"],
  summary: "Rescan one folder, or all of them",
  description: "Re-reads the folder's files now, without waiting for upload events. Unchanged audio isn't re-read.",
  middleware: requirePermission("library.scan"),
  request: { body: jsonBody(RescanRequestSchema) },
  responses: { 200: jsonResponse(QueuedSchema, "Scans queued"), ...errorResponses },
});

const scanRoute = createRoute({
  method: "post",
  path: "/library/scan",
  tags: ["Library admin"],
  summary: "Find new, changed and removed folders in R2",
  description:
    "Lists the bucket and queues scans for folders that differ from the index, e.g. files copied in before " +
    "event notifications were set up. Files replaced under the same name need a Rescan instead.",
  middleware: requirePermission("library.scan"),
  responses: { 200: jsonResponse(LibraryScanSchema, "What was found"), ...errorResponses },
});

const quickMatchRoute = createRoute({
  method: "post",
  path: "/library/quick-match",
  tags: ["Library admin"],
  summary: "Fill missing details from metadata providers",
  description:
    "Looks each book up on Audible (then Google Books) and fills only empty fields: description, cover, " +
    "genres, publisher, year and so on. Nothing that already has a value is replaced.",
  middleware: requirePermission("metadata.edit"),
  request: { body: jsonBody(QuickMatchRequestSchema) },
  responses: { 200: jsonResponse(QueuedSchema, "Lookups queued"), ...errorResponses },
});

export function registerLibraryRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(ingestRoute, async (c) => c.json(await listIngestFolders(c.env.DB, c.req.valid("query")), 200));

  app.openapi(rescanRoute, async (c) => {
    const { folder, all } = c.req.valid("json");
    let folders: string[];
    if (all) {
      folders = await knownFolders(c.env.DB);
    } else if (folder && isItemFolder(folder)) {
      folders = [folder];
    } else {
      throw badRequest("Give a library folder (e.g. audiobooks/Author/Title/) or all: true");
    }
    // Forced: run now, skipping the quiet period that protects in-progress uploads.
    for (let i = 0; i < folders.length; i += 100) {
      await recordFolderActivity(c.env, folders.slice(i, i + 100), Date.now(), true);
    }
    return c.json({ queued: folders.length }, 200);
  });

  app.openapi(scanRoute, async (c) => {
    await enforceRateLimit(c.env.RL_WRITE, `scan:${c.var.auth.user.id}`);
    return c.json(await scanLibrary(c.env), 200);
  });

  app.openapi(quickMatchRoute, async (c) => {
    await enforceRateLimit(c.env.RL_WRITE, `quick-match:${c.var.auth.user.id}`);
    const { itemIds } = c.req.valid("json");
    const queued = await queueQuickMatch(c.env, itemIds ?? null, c.var.auth.user.id);
    return c.json({ queued }, 200);
  });
}

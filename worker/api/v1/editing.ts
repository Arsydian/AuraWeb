/**
 * Changing the library: metadata edits, provider matches, covers, edit
 * history with undo, and deleting.
 *
 *   PATCH  /items/{id}                         edit details (fields given are changed and locked)
 *   PUT    /items/{id}/cover                   upload a cover image (raw JPEG/PNG/WebP body)
 *   GET    /items/{id}/match?provider=…        search a metadata provider
 *   POST   /items/{id}/match                   copy chosen fields from a provider result
 *   GET    /items/{id}/edits                   edit history
 *   POST   /items/{id}/edits/{editId}/revert   undo one change (admins)
 *   DELETE /items/{id}                         delete a book or show and its files (admins)
 *
 * Contributors may edit and match; undo and delete are admin-only.
 */
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ApplyMatchSchema,
  EditListSchema,
  ErrorSchema,
  EditParamsSchema,
  IdParamSchema,
  ItemDetailSchema,
  MatchListSchema,
  MatchQuerySchema,
  MetadataPatchSchema,
  OkSchema,
  RevertResultSchema,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { requirePermission } from "../../auth/permissions";
import { enforceRateLimit } from "../../auth/rate-limit";
import { getItemDetail } from "../../db/catalog-read";
import { deleteItemWithFiles } from "../../ingest/delete";
import { ApiError, badRequest, notFound } from "../../lib/errors";
import {
  type EditRow,
  applyEdit,
  loadEditable,
  publicValues,
  revertEdit,
  sniffImageType,
  storeCover,
} from "../../metadata/edit";
import { applyMatch } from "../../metadata/match";
import { ProviderError } from "../../metadata/providers/common";
import { COVER_TYPES, MAX_COVER_BYTES, PROVIDERS, providerContext } from "../../metadata/providers";
import { authSecurity, errorResponses, jsonBody, jsonResponse } from "./helpers";

const canEdit = requirePermission("metadata.edit");

const patchRoute = createRoute({
  method: "patch",
  path: "/items/{id}",
  tags: ["Editing"],
  summary: "Edit a book's or show's details",
  description:
    "Only the fields in the body change. Changed fields are locked so rescans keep them, and everything is " +
    "written back to the folder's metadata.json.",
  middleware: canEdit,
  request: { params: IdParamSchema, body: jsonBody(MetadataPatchSchema) },
  responses: { 200: jsonResponse(ItemDetailSchema, "The updated item"), ...errorResponses },
});

const searchRoute = createRoute({
  method: "get",
  path: "/items/{id}/match",
  tags: ["Editing"],
  summary: "Search a metadata provider for this item",
  description: "Without title, author, asin or isbn, searches for the item's own title and first author.",
  middleware: canEdit,
  request: { params: IdParamSchema, query: MatchQuerySchema },
  responses: {
    200: jsonResponse(MatchListSchema, "Candidates, best first"),
    ...errorResponses,
    502: jsonResponse(ErrorSchema, "The provider failed"),
  },
});

const applyRoute = createRoute({
  method: "post",
  path: "/items/{id}/match",
  tags: ["Editing"],
  summary: "Copy chosen fields from a provider result",
  middleware: canEdit,
  request: { params: IdParamSchema, body: jsonBody(ApplyMatchSchema) },
  responses: {
    200: jsonResponse(ItemDetailSchema, "The updated item"),
    ...errorResponses,
    502: jsonResponse(ErrorSchema, "The provider failed"),
  },
});

const editsRoute = createRoute({
  method: "get",
  path: "/items/{id}/edits",
  tags: ["Editing"],
  summary: "Edit history (newest first, last 100)",
  middleware: canEdit,
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(EditListSchema, "Edits"), ...errorResponses },
});

const revertRoute = createRoute({
  method: "post",
  path: "/items/{id}/edits/{editId}/revert",
  tags: ["Editing"],
  summary: "Undo one change",
  description:
    "Restores the values the change replaced, except in fields that were edited again since (listed in skipped).",
  middleware: requirePermission("edits.revert"),
  request: { params: EditParamsSchema },
  responses: {
    200: jsonResponse(RevertResultSchema, "Undone"),
    ...errorResponses,
    409: jsonResponse(ErrorSchema, "Already undone, or nothing left to undo"),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/items/{id}",
  tags: ["Editing"],
  summary: "Delete a book or show, with its files in R2",
  description: "Listening progress and stats are kept: uploading the same folder again brings them back.",
  middleware: requirePermission("delete"),
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(OkSchema, "Deleted"), ...errorResponses },
});

/** Provider failures become 502 with the provider's message. */
function providerFailure(err: unknown): never {
  if (err instanceof ProviderError) throw new ApiError(502, "unavailable", err.message);
  throw err;
}

export function registerEditingRoutes(app: OpenAPIHono<AppEnv>) {
  /** Load the item or 404. */
  const editable = async (db: D1Database, id: string) => {
    const item = await loadEditable(db, id);
    if (!item) throw notFound("Item");
    return item;
  };
  /** The item as the API returns it, after a change. */
  const detail = async (db: D1Database, userId: string, id: string) => (await getItemDetail(db, userId, id))!;

  app.openapi(patchRoute, async (c) => {
    const { id } = c.req.valid("param");
    const item = await editable(c.env.DB, id);
    await applyEdit(c.env, item, {
      source: "edit",
      userId: c.var.auth.user.id,
      patch: c.req.valid("json"),
      lock: true,
      now: Date.now(),
    });
    return c.json(await detail(c.env.DB, c.var.auth.user.id, id), 200);
  });

  app.openapi(searchRoute, async (c) => {
    const { id } = c.req.valid("param");
    const q = c.req.valid("query");
    await enforceRateLimit(c.env.RL_LOOKUP, `lookup:${c.var.auth.user.id}`);
    const item = await editable(c.env.DB, id);
    const explicit = q.title || q.author || q.asin || q.isbn;
    const query = explicit
      ? { title: q.title, author: q.author, asin: q.asin, isbn: q.isbn }
      : {
          title: item.meta.title,
          author: item.meta.authors[0],
          asin: item.meta.asin ?? undefined,
          isbn: item.meta.isbn ?? undefined,
        };
    const candidates = await PROVIDERS[q.provider].search(query, providerContext(c.env)).catch(providerFailure);
    return c.json({ candidates }, 200);
  });

  app.openapi(applyRoute, async (c) => {
    const { id } = c.req.valid("param");
    await enforceRateLimit(c.env.RL_LOOKUP, `lookup:${c.var.auth.user.id}`);
    const item = await editable(c.env.DB, id);
    await applyMatch(c.env, item, c.req.valid("json"), c.var.auth.user.id, providerContext(c.env)).catch(
      providerFailure,
    );
    return c.json(await detail(c.env.DB, c.var.auth.user.id, id), 200);
  });

  app.openapi(editsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { results } = await c.env.DB.prepare(
      `SELECT e.*, u.email FROM item_edits e LEFT JOIN users u ON u.id = e.user_id
       WHERE e.item_id = ? ORDER BY e.at DESC, e.id DESC LIMIT 100`,
    )
      .bind(id)
      .all<EditRow & { user_id: string | null; at: number; email: string | null }>();
    return c.json(
      {
        edits: results.map((r) => ({
          id: r.id,
          itemId: r.item_id,
          userId: r.user_id,
          userEmail: r.email,
          at: r.at,
          source: r.source,
          before: publicValues(r.before_json),
          after: publicValues(r.after_json),
          revertedAt: r.reverted_at,
        })),
      },
      200,
    );
  });

  app.openapi(revertRoute, async (c) => {
    const { id, editId } = c.req.valid("param");
    const edit = await c.env.DB.prepare("SELECT * FROM item_edits WHERE id = ? AND item_id = ?")
      .bind(editId, id)
      .first<EditRow>();
    if (!edit) throw notFound("No such change");
    const item = await editable(c.env.DB, id);
    const { skipped } = await revertEdit(c.env, item, edit, c.var.auth.user.id, Date.now());
    return c.json({ item: await detail(c.env.DB, c.var.auth.user.id, id), skipped }, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    if (!(await deleteItemWithFiles(c.env, c.req.valid("param").id))) throw notFound("Item");
    return c.json({ ok: true as const }, 200);
  });

  // ── Cover upload: a raw image body, so a plain route (documented by hand) ──
  app.put("/items/:id/cover", canEdit, async (c) => {
    const declared = Number(c.req.header("Content-Length") ?? "0");
    if (declared > MAX_COVER_BYTES) throw new ApiError(413, "payload_too_large", "Covers can be at most 10 MB");
    const data = new Uint8Array(await c.req.arrayBuffer());
    if (data.byteLength === 0) throw badRequest("Send the image as the request body");
    if (data.byteLength > MAX_COVER_BYTES) throw new ApiError(413, "payload_too_large", "Covers can be at most 10 MB");
    const type = sniffImageType(data);
    if (!type) throw badRequest("Covers must be JPEG, PNG or WebP images");

    const item = await editable(c.env.DB, c.req.param("id"));
    const cover = await storeCover(c.env.LIBRARY, item.folder, data, type, COVER_TYPES[type]!);
    await applyEdit(c.env, item, {
      source: "cover",
      userId: c.var.auth.user.id,
      patch: {},
      lock: false,
      cover,
      now: Date.now(),
    });
    return c.json(await detail(c.env.DB, c.var.auth.user.id, item.id), 200);
  });
  app.openAPIRegistry.registerPath({
    method: "put",
    path: "/items/{id}/cover",
    tags: ["Editing"],
    summary: "Replace the cover image",
    description: "Body: the image itself (JPEG, PNG or WebP, at most 10 MB). Saved as cover.<ext> in the folder.",
    security: authSecurity,
    request: {
      params: IdParamSchema,
      body: {
        content: { "image/*": { schema: { type: "string", format: "binary" } } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(ItemDetailSchema, "The updated item"), ...errorResponses },
  });
}

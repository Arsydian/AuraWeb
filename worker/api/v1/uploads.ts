/**
 * Browser uploads into R2, in 50 MiB parts (R2 multipart uploads).
 *
 *   GET    /uploads/check?library=&folder=   what's already in a folder
 *   POST   /uploads                          start one file → upload id, part size and count
 *   PUT    /uploads/{id}/parts/{n}           send part n (raw bytes, exact length)
 *   POST   /uploads/{id}/complete            finish the file (list of part ETags)
 *   DELETE /uploads/{id}                     cancel
 *
 * Parts stream straight through the Worker into R2 (no buffering), so a 2 GB
 * .m4b uses no more Worker memory than a 2 MB one, and a dropped connection
 * only repeats the part in flight. The upload page sends three parts at once.
 *
 * Contributors can add files but never replace one; admins can replace with
 * `replace: true`. Finishing a file records activity on its folder, which is
 * scanned once uploads there have been quiet for a minute (ingest/events.ts).
 * Production R2 also sends its own event; recording twice is harmless.
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CompleteUploadSchema,
  CreateUploadSchema,
  ErrorSchema,
  OkSchema,
  PathCheckSchema,
  UploadCheckQuerySchema,
  UploadCompleteSchema,
  UploadSessionSchema,
  UploadedPartSchema,
} from "../../../shared/schemas";
import {
  MAX_FILE_BYTES,
  PART_SIZE,
  UPLOAD_TYPES,
  checkUploadPath,
  extension,
  partCount,
  partLength,
} from "../../../shared/upload-rules";
import type { AppEnv } from "../../app";
import { can, requirePermission } from "../../auth/permissions";
import { recordFolderActivity } from "../../ingest/events";
import { LIBRARY_PREFIXES, itemFolderOf } from "../../ingest/path-rules";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { randomId } from "../../lib/ids";
import type { UploadRow } from "../../db/uploads";
import { authSecurity, errorResponses, jsonBody, jsonResponse } from "./helpers";

const canUpload = requirePermission("upload");

/** Upload id path parameter. */
const UploadParam = z.object({
  id: z
    .string()
    .regex(/^[0-9a-z]{16}$/)
    .openapi({ param: { name: "id", in: "path" } }),
});

const checkRoute = createRoute({
  method: "get",
  path: "/uploads/check",
  tags: ["Uploads"],
  summary: "List what's already in a folder",
  middleware: canUpload,
  request: { query: UploadCheckQuerySchema },
  responses: { 200: jsonResponse(PathCheckSchema, "Existing files"), ...errorResponses },
});

const createUploadRoute = createRoute({
  method: "post",
  path: "/uploads",
  tags: ["Uploads"],
  summary: "Start uploading one file",
  middleware: canUpload,
  request: { body: jsonBody(CreateUploadSchema) },
  responses: {
    200: jsonResponse(UploadSessionSchema, "Send the parts next"),
    ...errorResponses,
    409: jsonResponse(ErrorSchema, "The file already exists"),
  },
});

const completeRoute = createRoute({
  method: "post",
  path: "/uploads/{id}/complete",
  tags: ["Uploads"],
  summary: "Finish a file",
  middleware: canUpload,
  request: { params: UploadParam, body: jsonBody(CompleteUploadSchema) },
  responses: { 200: jsonResponse(UploadCompleteSchema, "Stored"), ...errorResponses },
});

const abortRoute = createRoute({
  method: "delete",
  path: "/uploads/{id}",
  tags: ["Uploads"],
  summary: "Cancel an upload",
  middleware: canUpload,
  request: { params: UploadParam },
  responses: { 200: jsonResponse(OkSchema, "Cancelled"), ...errorResponses },
});

/** Load the caller's own open upload, or 404. */
async function openUpload(db: D1Database, id: string, userId: string): Promise<UploadRow> {
  const row = await db
    .prepare("SELECT * FROM uploads WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<UploadRow>();
  if (!row) throw notFound("No such upload");
  if (row.completed_at) throw conflict("This upload is already finished");
  if (row.aborted_at) throw conflict("This upload was cancelled");
  return row;
}

export function registerUploadRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(checkRoute, async (c) => {
    const { library, folder } = c.req.valid("query");
    if (!folder.endsWith("/") || checkUploadPath(library, `${folder}x.mp3`) !== null) {
      throw badRequest("Not a valid folder");
    }
    const prefix = `${LIBRARY_PREFIXES[library]}${folder}`;
    const files: Array<{ path: string; size: number }> = [];
    let cursor: string | undefined;
    do {
      const page = await c.env.LIBRARY.list({ prefix, cursor, limit: 1000 });
      for (const o of page.objects) files.push({ path: o.key.slice(prefix.length), size: o.size });
      cursor = page.truncated && files.length < 5000 ? page.cursor : undefined;
    } while (cursor);
    return c.json({ exists: files.length > 0, files }, 200);
  });

  app.openapi(createUploadRoute, async (c) => {
    const { library, path, size, replace } = c.req.valid("json");
    const problem = checkUploadPath(library, path);
    if (problem) throw badRequest(problem);
    if (size > MAX_FILE_BYTES) throw badRequest("Files can be at most 20 GB");

    const user = c.var.auth.user;
    const key = `${LIBRARY_PREFIXES[library]}${path}`;
    if (await c.env.LIBRARY.head(key)) {
      if (!can(user.role, "delete")) {
        throw conflict("This file is already in the library. Only an admin can replace it.");
      }
      if (!replace) throw conflict("This file is already in the library");
    }

    const upload = await c.env.LIBRARY.createMultipartUpload(key, {
      httpMetadata: { contentType: UPLOAD_TYPES[extension(path)] ?? "application/octet-stream" },
      customMetadata: { uploadedBy: user.id },
    });
    const id = randomId();
    await c.env.DB.prepare(
      `INSERT INTO uploads (id, user_id, r2_key, upload_id, size, part_size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, user.id, key, upload.uploadId, size, PART_SIZE, Date.now())
      .run();
    return c.json({ uploadId: id, key, partSize: PART_SIZE, partCount: partCount(size) }, 200);
  });

  // Parts carry raw bytes, so this is a plain route (documented by hand below).
  app.put("/uploads/:id/parts/:n", canUpload, async (c) => {
    const id = c.req.param("id");
    const n = Number(c.req.param("n"));
    if (!/^[0-9a-z]{16}$/.test(id) || !Number.isInteger(n) || n < 1) throw badRequest("Bad part");
    const row = await openUpload(c.env.DB, id, c.var.auth.user.id);
    const count = partCount(row.size, row.part_size);
    if (n > count) throw badRequest(`This file has ${count} parts`);
    // R2 needs every part but the last to be exactly the same size.
    const expected = partLength(row.size, n, row.part_size);
    const declared = Number(c.req.header("Content-Length") ?? "-1");
    if (declared !== expected) throw badRequest(`Part ${n} must be exactly ${expected} bytes`);

    const body = c.req.raw.body;
    const part = await c.env.LIBRARY.resumeMultipartUpload(row.r2_key, row.upload_id).uploadPart(
      n,
      body ?? new Uint8Array(0),
    );
    return c.json({ partNumber: part.partNumber, etag: part.etag }, 200);
  });
  app.openAPIRegistry.registerPath({
    method: "put",
    path: "/uploads/{id}/parts/{n}",
    tags: ["Uploads"],
    summary: "Send one part",
    description: "Body: the part's bytes. Every part is partSize bytes except the last. Retry a failed part as is.",
    security: authSecurity,
    request: {
      params: z.object({
        id: z.string().openapi({ param: { name: "id", in: "path" } }),
        n: z
          .number()
          .int()
          .openapi({ param: { name: "n", in: "path" } }),
      }),
      body: { content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
    },
    responses: { 200: jsonResponse(UploadedPartSchema, "Part stored"), ...errorResponses },
  });

  app.openapi(completeRoute, async (c) => {
    const { id } = c.req.valid("param");
    const row = await openUpload(c.env.DB, id, c.var.auth.user.id);
    const parts = [...c.req.valid("json").parts].sort((a, b) => a.partNumber - b.partNumber);
    const count = partCount(row.size, row.part_size);
    if (parts.length !== count || parts.some((p, i) => p.partNumber !== i + 1)) {
      throw badRequest(`Send all ${count} parts, numbered 1 to ${count}`);
    }
    // Check again: the file may have arrived since this upload started (a
    // second upload of the same file, or someone else's). Only admins replace
    // files, so anyone else's upload is cancelled rather than overwriting it.
    if (!can(c.var.auth.user.role, "delete") && (await c.env.LIBRARY.head(row.r2_key))) {
      try {
        await c.env.LIBRARY.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
      } catch {
        // Already gone on R2's side.
      }
      await c.env.DB.prepare("UPDATE uploads SET aborted_at = ? WHERE id = ?").bind(Date.now(), id).run();
      throw conflict("This file arrived in the library while you were uploading it. Only an admin can replace it.");
    }
    try {
      await c.env.LIBRARY.resumeMultipartUpload(row.r2_key, row.upload_id).complete(parts);
    } catch (err) {
      // Wrong ETags or a part R2 never got: the client should resend parts.
      throw badRequest(`R2 couldn't assemble the file: ${(err as Error).message}`);
    }
    const now = Date.now();
    await c.env.DB.prepare("UPDATE uploads SET completed_at = ? WHERE id = ?").bind(now, id).run();
    const folder = itemFolderOf(row.r2_key);
    // Local R2 sends no events; production also gets R2's own. Not forced: the
    // rest of the book may still be uploading, so the quiet period applies.
    if (folder) await recordFolderActivity(c.env, [folder], now);
    return c.json({ key: row.r2_key, folder }, 200);
  });

  app.openapi(abortRoute, async (c) => {
    const { id } = c.req.valid("param");
    const row = await openUpload(c.env.DB, id, c.var.auth.user.id);
    try {
      await c.env.LIBRARY.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
    } catch {
      // Already gone on R2's side; just record it.
    }
    await c.env.DB.prepare("UPDATE uploads SET aborted_at = ? WHERE id = ?").bind(Date.now(), id).run();
    return c.json({ ok: true as const }, 200);
  });
}

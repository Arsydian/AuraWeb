/**
 * Audio streaming and cover images, straight from R2.
 *
 *   GET|HEAD /tracks/:id/audio     one audio file of a book (HTTP Range → 206)
 *   GET|HEAD /episodes/:id/audio   a downloaded podcast episode (HTTP Range → 206)
 *   GET      /items/:id/cover      cover image (ETag / If-None-Match → 304)
 *
 * Bytes flow R2 → Worker → client without buffering: the R2 body stream is
 * handed to the Response, so a 1 GB book costs the Worker almost no CPU or
 * memory, and R2 → Worker traffic has no egress fee. Players scrub by asking
 * for new ranges, which R2 serves directly.
 *
 * These are plain Hono routes (binary responses don't fit the JSON route
 * helpers); their OpenAPI entries are registered by hand below.
 */
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../../app";
import { notFound } from "../../lib/errors";
import { parseRange } from "../../lib/range";
import { IdParamSchema } from "../../../shared/schemas";
import { authSecurity } from "./helpers";

/**
 * Audio may be cached by the browser for a while (scrubbing back re-reads
 * ranges) but never by shared caches: it's private to signed-in users.
 */
const AUDIO_CACHE = "private, max-age=86400";

/** Quote an R2 etag for HTTP if it isn't already. */
function httpEtag(etag: string): string {
  return etag.startsWith('"') || etag.startsWith('W/"') ? etag : `"${etag}"`;
}

/**
 * Stream an R2 object honoring Range and If-Range.
 *
 * Ranges are checked against the object's real size (from R2), not the size
 * recorded in D1: after a file is replaced and before the rescan, the two
 * differ, and a range built from the old size would cut the file short or
 * return the wrong bytes for a suffix range.
 */
async function streamObject(c: Context<AppEnv>, key: string, mime: string): Promise<Response> {
  const bucket = c.env.LIBRARY;
  const headers = new Headers({
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": AUDIO_CACHE,
  });

  if (c.req.method === "HEAD") {
    const head = await bucket.head(key);
    if (!head) throw notFound("File");
    headers.set("Content-Length", String(head.size));
    headers.set("ETag", head.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = c.req.header("Range") ?? null;
  // One HEAD for ranged requests: the real size, and the ETag for If-Range.
  const current = rangeHeader ? await bucket.head(key) : null;
  if (rangeHeader && !current) throw notFound("File");
  const size = current?.size ?? 0;
  let range = parseRange(rangeHeader, size);
  // If-Range: only honour the range if the client's copy is still current.
  const ifRange = c.req.header("If-Range");
  if (ifRange && typeof range === "object" && httpEtag(current!.etag) !== ifRange) range = "none";
  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(
      key,
      typeof range === "object" ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined,
    );
  } catch {
    // The file changed between the HEAD and this read, and the range no longer fits.
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  if (!object) throw notFound("File");
  headers.set("ETag", object.httpEtag);

  if (typeof range === "object") {
    const end = Math.min(range.end, object.size - 1);
    headers.set("Content-Range", `bytes ${range.start}-${end}/${object.size}`);
    headers.set("Content-Length", String(end - range.start + 1));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}

/** Content type for a cover, from R2 metadata or the file extension. */
function imageType(key: string, stored: string | undefined): string {
  if (stored) return stored;
  if (/\.png$/i.test(key)) return "image/png";
  if (/\.webp$/i.test(key)) return "image/webp";
  return "image/jpeg";
}

export function registerStreamRoutes(app: OpenAPIHono<AppEnv>) {
  app.on(["GET", "HEAD"], "/tracks/:id/audio", async (c) => {
    const track = await c.env.DB.prepare("SELECT r2_key, mime FROM tracks WHERE id = ?")
      .bind(c.req.param("id"))
      .first<{ r2_key: string; mime: string }>();
    if (!track) throw notFound("Track");
    return streamObject(c, track.r2_key, track.mime);
  });

  app.on(["GET", "HEAD"], "/episodes/:id/audio", async (c) => {
    const episode = await c.env.DB.prepare("SELECT r2_key, mime FROM episodes WHERE id = ?")
      .bind(c.req.param("id"))
      .first<{ r2_key: string | null; mime: string | null }>();
    if (!episode?.r2_key) throw notFound("Episode audio");
    return streamObject(c, episode.r2_key, episode.mime ?? "audio/mpeg");
  });

  app.get("/items/:id/cover", async (c) => {
    const item = await c.env.DB.prepare("SELECT cover_key, cover_etag FROM items WHERE id = ?")
      .bind(c.req.param("id"))
      .first<{ cover_key: string | null; cover_etag: string | null }>();
    if (!item?.cover_key) throw notFound("Cover");

    // Cover URLs carry ?v=<etag prefix>; a matching version can be cached
    // "forever" because a new cover gets a new URL.
    const version = c.req.query("v");
    const current = (item.cover_etag ?? "").replace(/"/g, "");
    const cacheControl =
      version && current.startsWith(version) ? "private, max-age=31536000, immutable" : "private, max-age=300";

    const etag = httpEtag(current || "0");
    if (c.req.header("If-None-Match") === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cacheControl } });
    }
    const object = await c.env.LIBRARY.get(item.cover_key);
    if (!object) throw notFound("Cover");
    return new Response(object.body, {
      headers: {
        "Content-Type": imageType(item.cover_key, object.httpMetadata?.contentType),
        "Content-Length": String(object.size),
        ETag: httpEtag(object.etag),
        "Cache-Control": cacheControl,
      },
    });
  });

  // ── OpenAPI documentation for the binary routes ──
  const audioDoc = (path: string, summary: string) =>
    app.openAPIRegistry.registerPath({
      method: "get",
      path,
      tags: ["Streaming"],
      summary,
      description:
        "Supports Range requests (206 Partial Content), If-Range and HEAD. Send the same authentication as API calls.",
      security: authSecurity,
      request: {
        params: IdParamSchema,
      },
      responses: {
        200: { description: "Whole file", content: { "audio/*": { schema: { type: "string", format: "binary" } } } },
        206: {
          description: "Requested byte range",
          content: { "audio/*": { schema: { type: "string", format: "binary" } } },
        },
        404: { description: "Not found" },
        416: { description: "Range not satisfiable" },
      },
    });
  audioDoc("/tracks/{id}/audio", "Stream one audio file of a book");
  audioDoc("/episodes/{id}/audio", "Stream a downloaded podcast episode");
  app.openAPIRegistry.registerPath({
    method: "get",
    path: "/items/{id}/cover",
    tags: ["Streaming"],
    summary: "Cover image",
    security: authSecurity,
    responses: {
      200: { description: "Image", content: { "image/*": { schema: { type: "string", format: "binary" } } } },
      304: { description: "Not modified" },
      404: { description: "No cover" },
    },
  });
}

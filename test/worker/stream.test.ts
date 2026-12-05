/**
 * Audio streaming with HTTP Range, and cover images with ETags.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parseRange } from "../../worker/lib/range";
import { TINY_PNG, makeMp3 } from "../fixtures/audio";
import { anon, call, callJson, makeUser, pairDevice, asDevice, type Caller } from "./helpers/client";
import { seedFolder, tag } from "./helpers/library";

describe("parseRange", () => {
  it("handles open, closed, suffix and invalid ranges", () => {
    expect(parseRange(null, 100)).toBe("none");
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=20-10", 100)).toBe("none");
    expect(parseRange("bytes=0-1,5-6", 100)).toBe("none");
    expect(parseRange("items=0-1", 100)).toBe("none");
  });
});

describe("streaming", () => {
  let listener: Caller;
  let trackUrl: string;
  let coverUrl: string;
  let bytes: Uint8Array;

  beforeAll(async () => {
    listener = (await makeUser("listener")).caller;
    bytes = makeMp3({ album: "Stream Test", frames: 300 });
    const itemId = await seedFolder(`audiobooks/Streamer/Stream Test ${tag()}/`, {
      "part.mp3": bytes,
      "cover.png": TINY_PNG,
    });
    const detail = await callJson(listener, `/api/v1/items/${itemId}`);
    trackUrl = detail.tracks[0].url;
    coverUrl = detail.coverUrl;
  });

  it("requires sign-in", async () => {
    expect((await call(anon, trackUrl)).status).toBe(401);
  });

  it("serves the whole file with Accept-Ranges", async () => {
    const res = await call(listener, trackUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(res.headers.get("Content-Length")).toBe(String(bytes.length));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("serves byte ranges as 206 Partial Content", async () => {
    const res = await call(listener, trackUrl, { headers: { Range: "bytes=1000-1999" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 1000-1999/${bytes.length}`);
    expect(res.headers.get("Content-Length")).toBe("1000");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.subarray(1000, 2000));

    const tail = await call(listener, trackUrl, { headers: { Range: "bytes=-100" } });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.subarray(bytes.length - 100));
  });

  it("answers 416 for ranges past the end", async () => {
    const res = await call(listener, trackUrl, { headers: { Range: `bytes=${bytes.length}-` } });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe(`bytes */${bytes.length}`);
  });

  it("uses the file's real size when it was replaced and not yet rescanned", async () => {
    const t = tag();
    const original = makeMp3({ album: `Replaced ${t}`, frames: 100 });
    const folder = `audiobooks/Streamer/Replaced ${t}/`;
    const itemId = await seedFolder(folder, { "part.mp3": original });
    const url = (await callJson(listener, `/api/v1/items/${itemId}`)).tracks[0].url;
    // A bigger file lands in R2; D1 still has the old size until the rescan.
    const bigger = makeMp3({ album: `Replaced ${t}`, frames: 300 });
    await env.LIBRARY.put(`${folder}part.mp3`, bigger);

    const tail = await call(listener, url, { headers: { Range: "bytes=-100" } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe(
      `bytes ${bigger.length - 100}-${bigger.length - 1}/${bigger.length}`,
    );
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bigger.subarray(bigger.length - 100));

    // Past the old end is still inside the new file.
    const past = await call(listener, url, { headers: { Range: `bytes=${original.length}-` } });
    expect(past.status).toBe(206);
    expect(new Uint8Array(await past.arrayBuffer())).toEqual(bigger.subarray(original.length));
  });

  it("ignores the range when If-Range doesn't match the current file", async () => {
    const full = await call(listener, trackUrl);
    const etag = full.headers.get("ETag")!;
    await full.arrayBuffer();
    const fresh = await call(listener, trackUrl, { headers: { Range: "bytes=0-9", "If-Range": etag } });
    expect(fresh.status).toBe(206);
    await fresh.arrayBuffer();
    const stale = await call(listener, trackUrl, { headers: { Range: "bytes=0-9", "If-Range": '"old"' } });
    expect(stale.status).toBe(200);
    await stale.arrayBuffer();
  });

  it("answers HEAD without a body", async () => {
    const res = await call(listener, trackUrl, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe(String(bytes.length));
    expect(await res.text()).toBe("");
  });

  it("works for a paired Aura device", async () => {
    const tokens = await pairDevice(listener);
    const res = await call(asDevice(tokens.accessToken), trackUrl, { headers: { Range: "bytes=0-99" } });
    expect(res.status).toBe(206);
    await res.arrayBuffer();
  });

  it("serves covers with long caching for versioned URLs and 304 on revalidation", async () => {
    const res = await call(listener, coverUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toContain("immutable");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(TINY_PNG);

    const etag = res.headers.get("ETag")!;
    const again = await call(listener, coverUrl, { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);

    const unversioned = await call(listener, coverUrl.split("?")[0]!);
    expect(unversioned.headers.get("Cache-Control")).toBe("private, max-age=300");
    await unversioned.arrayBuffer();
  });

  it("404s for unknown tracks and items without covers", async () => {
    expect((await call(listener, "/api/v1/tracks/nope/audio")).status).toBe(404);
    expect((await call(listener, "/api/v1/items/nope/cover")).status).toBe(404);
  });

  it("documents the binary routes in OpenAPI", async () => {
    const doc = await callJson(listener, "/api/v1/openapi.json");
    expect(doc.paths["/tracks/{id}/audio"].get.responses["206"]).toBeDefined();
    // Sanity: the catalog routes are documented too.
    expect(doc.paths["/items"].get).toBeDefined();
    expect(doc.paths["/progress/{itemId}"].put).toBeDefined();
  });
});

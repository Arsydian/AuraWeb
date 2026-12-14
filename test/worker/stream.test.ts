/**
 * Audio streaming with HTTP Range, and cover images with ETags.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { contentDisposition } from "../../worker/api/v1/stream";
import { parseRange } from "../../worker/lib/range";
import { crc32Update, sanitizeZipPath, uniqueZipNames, zipStream } from "../../worker/lib/zip";
import { TINY_PNG, makeMp3 } from "../fixtures/audio";
import { anon, call, callJson, makeUser, pairDevice, asDevice, type Caller } from "./helpers/client";
import { seedFolder, tag } from "./helpers/library";

/** Read a whole ReadableStream into one Uint8Array. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Parse a standard (non-ZIP64) STORE ZIP archive and verify LFHs, data descriptors, CRCs, CD, and EOCD. */
function parseZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();

  // Locate EOCD at the end (no archive comment).
  const eocdOffset = bytes.byteLength - 22;
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const files = new Map<string, Uint8Array>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(view.getUint32(pos, true)).toBe(0x02014b50);
    expect(view.getUint16(pos + 4, true)).toBe(20); // MS-DOS versionMadeBy
    expect(view.getUint16(pos + 8, true)).toBe(0x0808); // data descriptor + UTF-8
    expect(view.getUint16(pos + 10, true)).toBe(0); // STORE
    expect(view.getUint32(pos + 38, true)).toBe(0); // externalAttr
    const crc = view.getUint32(pos + 16, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const lfhOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    // Verify Local File Header, payload, CRC, and Data Descriptor.
    expect(view.getUint32(lfhOffset, true)).toBe(0x04034b50);
    expect(view.getUint16(lfhOffset + 6, true)).toBe(0x0808);
    expect(view.getUint16(lfhOffset + 8, true)).toBe(0);
    const lfhNameLen = view.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = bytes.subarray(dataStart, dataStart + uncompSize);
    expect(compSize).toBe(uncompSize);
    expect(crc32Update(0, data)).toBe(crc);

    const ddOffset = dataStart + uncompSize;
    expect(view.getUint32(ddOffset, true)).toBe(0x08074b50);
    expect(view.getUint32(ddOffset + 4, true)).toBe(crc);
    expect(view.getUint32(ddOffset + 8, true)).toBe(compSize);
    expect(view.getUint32(ddOffset + 12, true)).toBe(uncompSize);

    files.set(name, data);
  }
  expect(pos).toBe(eocdOffset);
  return files;
}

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

describe("zip helper and contentDisposition", () => {
  it("computes standard IEEE 802.3 CRC-32 across chunks", () => {
    const enc = new TextEncoder();
    expect(crc32Update(0, enc.encode("123456789"))).toBe(0xcbf43926);
    const partial = crc32Update(0, enc.encode("1234"));
    expect(crc32Update(partial, enc.encode("56789"))).toBe(0xcbf43926);
  });

  it("sanitizes paths and deduplicates names case-insensitively", () => {
    expect(sanitizeZipPath("\\CD 1\\..\\01.mp3")).toBe("CD 1/01.mp3");
    expect(sanitizeZipPath("/.././")).toBe("file");
    expect(uniqueZipNames(["Track.mp3", "track.mp3", "TRACK.mp3", "CD 1/01.mp3", "cd 1/01.mp3"])).toEqual([
      "Track.mp3",
      "track (2).mp3",
      "TRACK (3).mp3",
      "CD 1/01.mp3",
      "cd 1/01 (2).mp3",
    ]);
  });

  it("builds valid uncompressed ZIP archives with UTF-8 names", async () => {
    const a = new TextEncoder().encode("first file content");
    const b = new Uint8Array([0, 1, 2, 3, 4, 255]);
    const zipBytes = await readAll(
      zipStream([
        {
          name: "CD 1/01 — Café.mp3",
          size: a.byteLength,
          open: async () =>
            new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(a.subarray(0, 5));
                ctrl.enqueue(new Uint8Array(0));
                ctrl.enqueue(a.subarray(5));
                ctrl.close();
              },
            }),
        },
        {
          name: "CD 1/01 — Café.mp3",
          size: b.byteLength,
          open: async () => new Response(b).body!,
        },
      ]),
    );
    const parsed = parseZip(zipBytes);
    expect([...parsed.keys()]).toEqual(["CD 1/01 — Café.mp3", "CD 1/01 — Café (2).mp3"]);
    expect(parsed.get("CD 1/01 — Café.mp3")).toEqual(a);
    expect(parsed.get("CD 1/01 — Café (2).mp3")).toEqual(b);
  });

  it("invokes onCancel before reading and cancels active entry streams mid-read", async () => {
    let earlyCleaned = false;
    const unused = zipStream([{ name: "a.mp3", open: async () => new Response("abc").body! }], () => {
      earlyCleaned = true;
    });
    await unused.cancel();
    expect(earlyCleaned).toBe(true);

    let streamCancelled = false;
    const midStream = zipStream([
      {
        name: "a.mp3",
        open: async () =>
          new ReadableStream<Uint8Array>({
            pull(ctrl) {
              ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
            },
            cancel() {
              streamCancelled = true;
            },
          }),
      },
    ]);
    const reader = midStream.getReader();
    await reader.read(); // LFH
    await reader.read(); // first chunk from entry stream
    await reader.cancel();
    expect(streamCancelled).toBe(true);
  });

  it("formats safe Content-Disposition headers with UTF-8 filename*", () => {
    expect(contentDisposition("Book.m4b")).toBe("attachment; filename=\"Book.m4b\"; filename*=UTF-8''Book.m4b");
    expect(contentDisposition("L'Étranger — 日本語.zip")).toBe(
      "attachment; filename=\"L'_tranger _ ___.zip\"; filename*=UTF-8''L%27%C3%89tranger%20%E2%80%94%20%E6%97%A5%E6%9C%AC%E8%AA%9E.zip",
    );
    expect(contentDisposition('bad"name\\../\r\n.mp3')).toBe(
      "attachment; filename=\"bad name .. .mp3\"; filename*=UTF-8''bad%20name%20..%20.mp3",
    );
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
    expect(doc.paths["/items/{id}/download"].get.responses["200"]).toBeDefined();
    expect(doc.paths["/tracks/{id}/download"].get.responses["200"]).toBeDefined();
    expect(doc.components.schemas.Role.enum).toContain("power_user");
    expect(doc.components.schemas.Permission.enum).toContain("book.download");
    // Sanity: the catalog routes are documented too.
    expect(doc.paths["/items"].get).toBeDefined();
    expect(doc.paths["/progress/{itemId}"].put).toBeDefined();
  });
});

describe("book downloads", () => {
  let listener: Caller;
  let powerUser: Caller;
  let contributor: Caller;
  let admin: Caller;
  let singleBookId: string;
  let singleTrackId: string;
  let singleBytes: Uint8Array;
  let multiBookId: string;
  let disc1Bytes: Uint8Array;
  let disc2Bytes: Uint8Array;
  let podcastId: string;

  beforeAll(async () => {
    listener = (await makeUser("listener")).caller;
    powerUser = (await makeUser("power_user")).caller;
    contributor = (await makeUser("contributor")).caller;
    admin = (await makeUser("admin")).caller;

    const t1 = tag();
    singleBytes = makeMp3({ album: `Single Download ${t1}`, frames: 80 });
    singleBookId = await seedFolder(`audiobooks/Downloader/Single Download ${t1}/`, {
      "chapter.mp3": singleBytes,
    });
    const singleDetail = await callJson(powerUser, `/api/v1/items/${singleBookId}`);
    singleTrackId = singleDetail.tracks[0].id;

    const t2 = tag();
    disc1Bytes = makeMp3({ album: `Multi Download ${t2}`, title: "Part 1", track: "1", frames: 60 });
    disc2Bytes = makeMp3({ album: `Multi Download ${t2}`, title: "Part 2", track: "2", frames: 70 });
    multiBookId = await seedFolder(`audiobooks/Downloader/Multi Download ${t2}/`, {
      "CD 1/01.mp3": disc1Bytes,
      "CD 2/01.mp3": disc2Bytes,
    });

    const t3 = tag();
    podcastId = await seedFolder(`podcasts/Show ${t3}/`, {
      "ep1.mp3": makeMp3({ album: `Show ${t3}`, title: "Ep 1", frames: 40 }),
    });
  });

  it("requires authentication and book.download permission while keeping streaming open to listeners", async () => {
    expect((await call(anon, `/api/v1/items/${singleBookId}/download`)).status).toBe(401);
    expect((await call(anon, `/api/v1/tracks/${singleTrackId}/download`)).status).toBe(401);

    expect((await call(listener, `/api/v1/items/${singleBookId}/download`)).status).toBe(403);
    expect((await call(listener, `/api/v1/tracks/${singleTrackId}/download`)).status).toBe(403);

    // Listeners can still stream tracks for playback.
    const stream = await call(listener, `/api/v1/tracks/${singleTrackId}/audio`);
    expect(stream.status).toBe(200);
    await stream.arrayBuffer();
  });

  it("downloads a single-track book directly for power_user, contributor, and admin", async () => {
    for (const caller of [powerUser, contributor, admin]) {
      const res = await call(caller, `/api/v1/items/${singleBookId}/download`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(res.headers.get("Content-Length")).toBe(String(singleBytes.byteLength));
      expect(res.headers.get("Content-Disposition")).toContain('filename="chapter.mp3"');
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(singleBytes);
    }
  });

  it("downloads a single track via /tracks/:id/download", async () => {
    const res = await call(powerUser, `/api/v1/tracks/${singleTrackId}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(res.headers.get("Content-Length")).toBe(String(singleBytes.byteLength));
    expect(res.headers.get("Content-Disposition")).toContain('filename="chapter.mp3"');
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(singleBytes);
  });

  it("streams a valid uncompressed ZIP preserving relative folder paths for multi-track books", async () => {
    const res = await call(powerUser, `/api/v1/items/${multiBookId}/download`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="Multi Download .+\.zip"/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const zipBytes = new Uint8Array(await res.arrayBuffer());
    const files = parseZip(zipBytes);
    expect([...files.keys()]).toEqual(["CD 1/01.mp3", "CD 2/01.mp3"]);
    expect(files.get("CD 1/01.mp3")).toEqual(disc1Bytes);
    expect(files.get("CD 2/01.mp3")).toEqual(disc2Bytes);
  });

  it("returns 400 for podcasts and 404 for missing items, tracks, or R2 objects", async () => {
    expect((await call(powerUser, `/api/v1/items/${podcastId}/download`)).status).toBe(400);
    expect((await call(powerUser, "/api/v1/items/missing/download")).status).toBe(404);
    expect((await call(powerUser, "/api/v1/tracks/missing/download")).status).toBe(404);

    // Missing R2 object.
    const t = tag();
    const folder = `audiobooks/Downloader/Missing File ${t}/`;
    const goneId = await seedFolder(folder, { "gone.mp3": makeMp3({ album: "Gone", frames: 40 }) });
    const goneDetail = await callJson(powerUser, `/api/v1/items/${goneId}`);
    const goneTrackId = goneDetail.tracks[0].id;
    await env.LIBRARY.delete(`${folder}gone.mp3`);
    expect((await call(powerUser, `/api/v1/items/${goneId}/download`)).status).toBe(404);
    expect((await call(powerUser, `/api/v1/tracks/${goneTrackId}/download`)).status).toBe(404);
  });
});

/**
 * Browser uploads: R2 multipart sessions through the API, the path and
 * overwrite rules, scan scheduling on completion, and the hourly cleanup of
 * abandoned uploads.
 *
 * Files here are small, so each is a single part; part-size checks for
 * multi-part files are tested without sending 50 MB. A real multi-part upload
 * is covered by the manual browser check.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { PART_SIZE } from "../../shared/upload-rules";
import { abortStaleUploads } from "../../worker/db/uploads";
import { scanFolder, itemIdFor } from "../../worker/ingest/scan-folder";
import { makeM4b } from "../fixtures/audio";
import { type Caller, call, callJson, makeUser } from "./helpers/client";
import { tag } from "./helpers/library";
import { recordingQueue } from "./helpers/queue";

let admin: { id: string; caller: Caller };
let contributor: { id: string; caller: Caller };
let listener: { id: string; caller: Caller };

beforeAll(async () => {
  admin = await makeUser("admin");
  contributor = await makeUser("contributor");
  listener = await makeUser("listener");
});

/** Start an upload; returns the parsed session or the raw response for errors. */
const start = (caller: Caller, json: object, expect = 200) => callJson(caller, "/api/v1/uploads", { json, expect });

/** Send one part with an explicit Content-Length (the browser sets it for us). */
const putPart = (
  caller: Caller,
  uploadId: string,
  n: number,
  bytes: Uint8Array<ArrayBuffer>,
  length = bytes.byteLength,
) =>
  call(caller, `/api/v1/uploads/${uploadId}/parts/${n}`, {
    method: "PUT",
    body: bytes,
    headers: { "Content-Length": String(length), "Content-Type": "application/octet-stream" },
  });

/** Upload a whole small file through the API (start, one part, complete). */
async function uploadFile(caller: Caller, library: "books" | "podcasts", path: string, bytes: Uint8Array<ArrayBuffer>) {
  const jobs = recordingQueue();
  const session = await start(caller, { library, path, size: bytes.byteLength });
  expect(session.partCount).toBe(1);
  const res = await putPart(caller, session.uploadId, 1, bytes);
  expect(res.status).toBe(200);
  const part = (await res.json()) as { partNumber: number; etag: string };
  const done = await callJson(caller, `/api/v1/uploads/${session.uploadId}/complete`, {
    json: { parts: [part] },
    env: { JOBS: jobs.queue },
  });
  return { session, done, sent: jobs.sent };
}

describe("uploading a book", () => {
  it("stores the file, queues a debounced scan, and the scan indexes it", async () => {
    const t = tag();
    const audio = makeM4b({ album: `Uploaded ${t}`, artist: "Ada Upload", duration: 600 }).slice();
    const before = await callJson(
      contributor.caller,
      `/api/v1/uploads/check?library=books&folder=${encodeURIComponent(`Ada Upload/Uploaded ${t}/`)}`,
    );
    expect(before).toEqual({ exists: false, files: [] });

    const { session, done, sent } = await uploadFile(
      contributor.caller,
      "books",
      `Ada Upload/Uploaded ${t}/book.m4b`,
      audio,
    );
    const folder = `audiobooks/Ada Upload/Uploaded ${t}/`;
    expect(session.key).toBe(`${folder}book.m4b`);
    expect(done).toEqual({ key: `${folder}book.m4b`, folder });

    const stored = await env.LIBRARY.head(`${folder}book.m4b`);
    expect(stored?.size).toBe(audio.byteLength);
    expect(stored?.httpMetadata?.contentType).toBe("audio/mp4");
    expect(stored?.customMetadata?.uploadedBy).toBe(contributor.id);

    // Not forced: the rest of the book may still be on its way.
    expect(sent).toEqual([{ body: { type: "scan-folder", folder }, delaySeconds: expect.any(Number) }]);
    expect(sent[0]!.delaySeconds).toBeGreaterThan(0);
    const row = await env.DB.prepare("SELECT state FROM ingest_folders WHERE folder = ?").bind(folder).first();
    expect(row).toEqual({ state: "pending" });

    await scanFolder(env, folder);
    const item = await callJson(contributor.caller, `/api/v1/items/${await itemIdFor(folder)}`);
    expect(item.title).toBe(`Uploaded ${t}`);

    const after = await callJson(
      contributor.caller,
      `/api/v1/uploads/check?library=books&folder=${encodeURIComponent(`Ada Upload/Uploaded ${t}/`)}`,
    );
    expect(after).toEqual({ exists: true, files: [{ path: "book.m4b", size: audio.byteLength }] });
  });

  it("only lets admins replace a file, and only when asked", async () => {
    const path = `Ada Upload/Twice ${tag()}/cover.jpg`;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await uploadFile(contributor.caller, "books", path, bytes);

    await start(contributor.caller, { library: "books", path, size: 7 }, 409);
    await start(contributor.caller, { library: "books", path, size: 7, replace: true }, 409);
    await start(admin.caller, { library: "books", path, size: 7 }, 409);
    const replaced = await start(admin.caller, { library: "books", path, size: 7, replace: true });
    expect(replaced.partCount).toBe(1);
  });

  it("won't let a second upload of the same new file overwrite the first", async () => {
    const path = `Ada Upload/Race ${tag()}/cover.jpg`;
    const first = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    // Two uploads start while the file doesn't exist yet: both are allowed to begin.
    const late = await start(contributor.caller, { library: "books", path, size: 7 });
    await uploadFile(contributor.caller, "books", path, first);

    const res = await putPart(contributor.caller, late.uploadId, 1, new Uint8Array([9, 9, 9, 9, 9, 9, 9]));
    const part = await res.json();
    await callJson(contributor.caller, `/api/v1/uploads/${late.uploadId}/complete`, {
      json: { parts: [part] },
      expect: 409,
    });
    const stored = await env.LIBRARY.get(`audiobooks/${path}`);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(first);
    const row = await env.DB.prepare("SELECT aborted_at FROM uploads WHERE id = ?")
      .bind(late.uploadId)
      .first<{ aborted_at: number | null }>();
    expect(row?.aborted_at).not.toBeNull();
  });

  it("refuses paths that don't fit the library layout", async () => {
    const bad = [
      { library: "books", path: "Just A Title/book.m4b" }, // no author folder
      { library: "books", path: "Author/Title/book.aaxc" }, // encrypted
      { library: "books", path: "Author/Title/B0ABC.license.json" }, // Audible keys
      { library: "books", path: "Author/Title/setup.exe" },
      { library: "books", path: "Author/../Title/book.m4b" },
      { library: "podcasts", path: "episode.mp3" }, // no show folder
    ];
    for (const b of bad) await start(contributor.caller, { ...b, size: 10 }, 400);
    await start(contributor.caller, { library: "books", path: "Author/Title/book.m4b", size: 21 * 1024 ** 3 }, 400);
    await start(listener.caller, { library: "books", path: "Author/Title/book.m4b", size: 10 }, 403);
    await callJson(contributor.caller, "/api/v1/uploads/check?library=books&folder=NoSlash", { expect: 400 });
  });
});

describe("parts", () => {
  it("checks part numbers and sizes before sending anything to R2", async () => {
    const size = PART_SIZE + 10;
    const session = await start(contributor.caller, {
      library: "podcasts",
      path: `Part Show ${tag()}/long.mp3`,
      size,
    });
    expect(session.partCount).toBe(2);
    const tiny = new Uint8Array(10);
    expect((await putPart(contributor.caller, session.uploadId, 3, tiny)).status).toBe(400);
    // Part 1 must be a full part; part 2 is the 10-byte remainder.
    expect((await putPart(contributor.caller, session.uploadId, 1, tiny)).status).toBe(400);
    const last = await putPart(contributor.caller, session.uploadId, 2, tiny);
    expect(last.status).toBe(200);
    const { etag } = (await last.json()) as { etag: string };

    // Completing needs every part.
    await callJson(contributor.caller, `/api/v1/uploads/${session.uploadId}/complete`, {
      json: { parts: [{ partNumber: 2, etag }] },
      expect: 400,
    });

    // Someone else's upload doesn't exist as far as you're concerned.
    expect((await putPart(admin.caller, session.uploadId, 2, tiny)).status).toBe(404);

    await callJson(contributor.caller, `/api/v1/uploads/${session.uploadId}`, { method: "DELETE" });
    expect((await putPart(contributor.caller, session.uploadId, 2, tiny)).status).toBe(409);
  });
});

describe("cleanup", () => {
  it("cancels uploads left unfinished for a day", async () => {
    const session = await start(contributor.caller, {
      library: "books",
      path: `Ada Upload/Abandoned ${tag()}/book.mp3`,
      size: 100,
    });
    const now = Date.now();
    expect(await abortStaleUploads(env, now)).toBe(0);
    await env.DB.prepare("UPDATE uploads SET created_at = ? WHERE id = ?")
      .bind(now - 25 * 60 * 60 * 1000, session.uploadId)
      .run();
    expect(await abortStaleUploads(env, now)).toBe(1);
    const row = await env.DB.prepare("SELECT aborted_at FROM uploads WHERE id = ?").bind(session.uploadId).first();
    expect(row).toEqual({ aborted_at: now });
    expect((await putPart(contributor.caller, session.uploadId, 1, new Uint8Array(100))).status).toBe(409);
  });
});

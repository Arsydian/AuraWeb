/**
 * End-to-end ingest: files land in (local) R2, R2 event notifications reach
 * the events consumer, the debounced scan job runs, and the catalog in D1
 * reflects the folder. Uses synthetic audio from test/fixtures/audio.ts.
 *
 * The JOBS queue is replaced by a recorder so tests decide when scans run.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../worker/env";
import type { R2EventMessage } from "../../worker/ingest/messages";
import { SCAN_DELAY_SECONDS, handleEventBatch, recordFolderActivity } from "../../worker/ingest/events";
import { runScanJob } from "../../worker/ingest/jobs";
import { handleDeadLetters } from "../../worker/ingest/dead-letters";
import { derivedCoverKey, itemIdFor } from "../../worker/ingest/scan-folder";
import { ftsQuery } from "../../worker/db/fts";
import { TINY_PNG, makeM4b, makeMp3, mp3Seconds } from "../fixtures/audio";
import { recordingQueue } from "./helpers/queue";

// ─── Harness ─────────────────────────────────────────────────────────────────

/** Wrap the R2 binding to count object reads (GETs), e.g. to prove cache hits. */
function countingBucket(bucket: R2Bucket) {
  const counter = { gets: 0 };
  const proxy = new Proxy(bucket, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (prop === "get") {
        return (...args: Parameters<R2Bucket["get"]>) => {
          counter.gets++;
          return target.get(...args);
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { bucket: proxy, counter };
}

/** Test env with a recording queue (and optionally a wrapped bucket). */
function testEnv(overrides: Partial<Env> = {}) {
  const jobs = recordingQueue();
  return { env: { ...env, JOBS: jobs.queue, ...overrides } as Env, sent: jobs.sent };
}

/** A fake MessageBatch around message bodies. */
function batch<T>(queue: string, bodies: T[]): MessageBatch<T> {
  return {
    queue,
    messages: bodies.map((body, i) => ({
      id: `m${i}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    })),
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<T>;
}

/** The R2 notification Cloudflare would send for a key. */
function r2Event(key: string, action: R2EventMessage["action"] = "PutObject"): R2EventMessage {
  return { account: "acct", bucket: "auraweb-library", object: { key }, action, eventTime: new Date().toISOString() };
}

/** Upload files to R2 and deliver their events. */
async function upload(e: Env, files: Record<string, Uint8Array | string>, now: number) {
  for (const [key, body] of Object.entries(files)) await env.LIBRARY.put(key, body);
  await handleEventBatch(
    batch(
      "auraweb-events",
      Object.keys(files).map((k) => r2Event(k)),
    ),
    e,
    now,
  );
}

/** Run the scan as the delayed job would, after the quiet period. */
function scanAfterQuiet(e: Env, folder: string, now: number) {
  return runScanJob(e, folder, false, now + SCAN_DELAY_SECONDS * 1000 + 1);
}

/** Unique folder per test (storage may be shared across tests in a file). */
let n = 0;
const unique = (name: string) => `${name} ${++n}-${Math.random().toString(36).slice(2, 7)}`;

/** Read back an item with its people, series, tracks and chapters. */
async function loadItem(itemId: string) {
  const db = env.DB;
  const item = await db.prepare("SELECT * FROM items WHERE id = ?").bind(itemId).first<Record<string, unknown>>();
  const people = await db
    .prepare(
      "SELECT p.name, ip.role, ip.label FROM item_people ip JOIN people p ON p.id = ip.person_id WHERE item_id = ? ORDER BY role, position",
    )
    .bind(itemId)
    .all<{ name: string; role: string; label: string | null }>();
  const series = await db
    .prepare("SELECT s.name, i.sequence FROM item_series i JOIN series s ON s.id = i.series_id WHERE item_id = ?")
    .bind(itemId)
    .all<{ name: string; sequence: string | null }>();
  const tracks = await db
    .prepare("SELECT filename, title, idx, duration, start_offset FROM tracks WHERE item_id = ? ORDER BY idx")
    .bind(itemId)
    .all<{ filename: string; title: string; idx: number; duration: number; start_offset: number }>();
  const chapters = await db
    .prepare("SELECT start, end, title FROM chapters WHERE item_id = ? ORDER BY idx")
    .bind(itemId)
    .all<{ start: number; end: number; title: string }>();
  return { item, people: people.results, series: series.results, tracks: tracks.results, chapters: chapters.results };
}

/** ingest_folders row. */
function folderRow(folder: string) {
  return env.DB.prepare("SELECT * FROM ingest_folders WHERE folder = ?").bind(folder).first<Record<string, unknown>>();
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("ingest: single-file m4b", () => {
  it("indexes tags, chapters, people, series and the embedded cover", async () => {
    const { env: e, sent } = testEnv();
    const folder = `audiobooks/Andy Weir/Bobiverse/[02] ${unique("Hail Mary")}/`;
    const now = Date.now();
    await upload(
      e,
      {
        [`${folder}book.m4b`]: makeM4b({
          album: "Project Hail Mary (Unabridged)",
          artist: "Andy Weir",
          composer: "Ray Porter",
          genre: "Science Fiction",
          year: "2021",
          description: "A lone astronaut must save the earth from disaster.",
          duration: 3600,
          chapters: [
            { start: 0, title: "Opening Credits" },
            { start: 30, title: "Chapter 1" },
            { start: 1800, title: "Chapter 2" },
          ],
          cover: TINY_PNG,
        }),
      },
      now,
    );

    // The event recorded the folder and queued one delayed scan.
    expect((await folderRow(folder))?.state).toBe("pending");
    expect(sent).toEqual([{ body: { type: "scan-folder", folder }, delaySeconds: SCAN_DELAY_SECONDS }]);

    const outcome = await scanAfterQuiet(e, folder, now);
    expect(outcome?.state).toBe("indexed");
    const itemId = await itemIdFor(folder);
    const { item, people, series, tracks, chapters } = await loadItem(itemId);

    expect(item?.title).toBe("Project Hail Mary");
    expect(item?.sort_title).toBe("project hail mary");
    expect(item?.published_year).toBe("2021");
    expect(item?.description).toBe("A lone astronaut must save the earth from disaster.");
    expect(JSON.parse(item?.genres as string)).toEqual(["Science Fiction"]);
    expect(item?.duration).toBeCloseTo(3600, 0);
    expect(people).toEqual([
      { name: "Andy Weir", role: "author", label: null },
      { name: "Ray Porter", role: "narrator", label: null },
    ]);
    expect(series).toEqual([{ name: "Bobiverse", sequence: "2" }]);
    expect(tracks).toHaveLength(1);
    expect(chapters.map((c) => c.title)).toEqual(["Opening Credits", "Chapter 1", "Chapter 2"]);
    expect(chapters[2]!.end).toBeCloseTo(3600, 0);

    // Embedded art was copied to _derived/covers/.
    expect(item?.cover_key).toBe(derivedCoverKey(itemId));
    const cover = await env.LIBRARY.get(derivedCoverKey(itemId));
    expect(cover?.httpMetadata?.contentType).toBe("image/png");
    expect(new Uint8Array(await cover!.arrayBuffer())).toEqual(TINY_PNG);

    // Full-text search finds it by narrator and by title prefix.
    const hits = await env.DB.prepare("SELECT item_id FROM items_fts WHERE items_fts MATCH ?")
      .bind(ftsQuery("porter hail"))
      .all<{ item_id: string }>();
    expect(hits.results.map((r) => r.item_id)).toContain(itemId);

    const row = await folderRow(folder);
    expect(row).toMatchObject({ state: "indexed", item_id: itemId, attempts: 0, file_count: 1 });
  });
});

describe("ingest: multi-file mp3 with sidecars", () => {
  it("orders by playlist, uses the .txt and the cover image", async () => {
    const { env: e } = testEnv();
    const title = unique("The Time of Contempt");
    const folder = `audiobooks/Andrzej Sapkowski/The Witcher/[02] ${title}/`;
    const author = "Andrzej Sapkowski; David French - Translator";
    const part = (name: string) => `${name} - ${title} - ${author}.mp3`;
    const now = Date.now();
    await upload(
      e,
      {
        [`${folder}${part("Chapter One")}`]: makeMp3({ title: title, album: title, frames: 300 }),
        [`${folder}${part("Opening Credits")}`]: makeMp3({ title: title, album: title, frames: 100 }),
        [`${folder}${part("Chapter Two")}`]: makeMp3({ title: title, album: title, frames: 200 }),
        [`${folder}${author} - ${title}.m3u`]: [
          "﻿#EXTM3U",
          `#EXTINF:2, Opening Credits - ${title}`,
          part("Opening Credits"),
          `#EXTINF:7, Chapter One - ${title}`,
          part("Chapter One"),
          `#EXTINF:5, Chapter Two - ${title}`,
          part("Chapter Two"),
        ].join("\r\n"),
        [`${folder}${author} - ${title}.txt`]: [
          `Author: ${author}`,
          `Title: ${title}`,
          "Narrator: Peter Kenny",
          "Genre: Audiobook",
          "Publishing year: 2015",
          "Publisher: Hachette Audio",
          "",
          "Geralt sends Ciri to train\\nwith Yennefer.",
        ].join("\r\n"),
        [`${folder}${author} - ${title}.jpg`]: TINY_PNG,
      },
      now,
    );
    await scanAfterQuiet(e, folder, now);

    const { item, people, series, tracks, chapters } = await loadItem(await itemIdFor(folder));
    expect(item?.title).toBe(title);
    expect(item?.publisher).toBe("Hachette Audio");
    expect(item?.description).toBe("Geralt sends Ciri to train\nwith Yennefer.");
    expect(item?.cover_key).toBe(`${folder}${author} - ${title}.jpg`);
    expect(people.map((p) => `${p.role}:${p.name}`)).toEqual([
      "author:Andrzej Sapkowski",
      "narrator:Peter Kenny",
      "translator:David French",
    ]);
    expect(series).toEqual([{ name: "The Witcher", sequence: "2" }]);
    expect(tracks.map((t) => t.title)).toEqual(["Opening Credits", "Chapter One", "Chapter Two"]);
    expect(tracks[1]!.start_offset).toBeCloseTo(mp3Seconds(100), 1);
    expect(chapters.map((c) => c.title)).toEqual(["Opening Credits", "Chapter One", "Chapter Two"]);
    expect(item?.duration).toBeCloseTo(mp3Seconds(600), 0);
  });
});

describe("ingest: debounce", () => {
  it("queues one scan per folder and waits for the folder to go quiet", async () => {
    const { env: e, sent } = testEnv();
    const folder = `audiobooks/A/${unique("Slow Upload")}/`;
    const t0 = Date.now();
    await upload(e, { [`${folder}1.mp3`]: makeMp3({ album: "Slow", frames: 20 }) }, t0);
    // More files 30 s later: activity recorded, but no second job.
    await upload(e, { [`${folder}2.mp3`]: makeMp3({ album: "Slow", frames: 20 }) }, t0 + 30_000);
    expect(sent).toHaveLength(1);

    // The first job fires at t0+60 s: the folder was busy at t0+30 s, so the
    // scan is pushed back by the remaining ~30 s instead of running.
    const early = await runScanJob(e, folder, false, t0 + 60_000);
    expect(early).toBeNull();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.delaySeconds).toBe(30);
    expect((await folderRow(folder))?.state).toBe("pending");

    const done = await runScanJob(e, folder, false, t0 + 91_000);
    expect(done?.state).toBe("indexed");
  });

  it("a manual rescan is forced and immediate", async () => {
    const { env: e, sent } = testEnv();
    const folder = `audiobooks/A/${unique("Manual")}/`;
    await recordFolderActivity(e, [folder], Date.now(), true);
    expect(sent).toEqual([{ body: { type: "scan-folder", folder, force: true }, delaySeconds: 0 }]);
  });

  it("ignores AuraWeb's own derived files and keys outside the libraries", async () => {
    const { env: e, sent } = testEnv();
    await handleEventBatch(batch("auraweb-events", [r2Event("_derived/covers/x"), r2Event("elsewhere/a.mp3")]), e);
    expect(sent).toHaveLength(0);
  });
});

describe("ingest: rescans", () => {
  it("reuses cached probes for unchanged files", async () => {
    const counting = countingBucket(env.LIBRARY);
    const { env: e } = testEnv({ LIBRARY: counting.bucket });
    const folder = `audiobooks/B/${unique("Cached")}/`;
    const now = Date.now();
    const files: Record<string, Uint8Array> = {};
    for (let i = 1; i <= 5; i++) files[`${folder}Part ${i}.mp3`] = makeMp3({ album: "Cached", frames: 50 });
    await upload(e, files, now);
    await scanAfterQuiet(e, folder, now);
    const firstScanReads = counting.counter.gets;

    counting.counter.gets = 0;
    const again = await runScanJob(e, folder, true, now + 120_000);
    expect(again?.state).toBe("indexed");
    // No audio re-probed: only the (absent) sidecars and cover lookups remain.
    expect(counting.counter.gets).toBeLessThan(firstScanReads);
    expect(counting.counter.gets).toBe(0);
  });

  it("keeps locked fields through a rescan", async () => {
    const { env: e } = testEnv();
    const folder = `audiobooks/C/${unique("Locked")}/`;
    const now = Date.now();
    await upload(e, { [`${folder}a.m4b`]: makeM4b({ album: "Tag Title", artist: "Tag Author", duration: 60 }) }, now);
    await scanAfterQuiet(e, folder, now);
    const itemId = await itemIdFor(folder);
    await env.DB.prepare("UPDATE items SET title = 'Hand Title', locked_fields = '[\"title\"]' WHERE id = ?")
      .bind(itemId)
      .run();

    await runScanJob(e, folder, true, now + 120_000);
    const { item, people } = await loadItem(itemId);
    expect(item?.title).toBe("Hand Title");
    expect(people[0]?.name).toBe("Tag Author");
  });

  it("removes the item when its files are deleted, keeping listening progress", async () => {
    const { env: e } = testEnv();
    const folder = `audiobooks/D/${unique("Gone")}/`;
    const key = `${folder}a.m4b`;
    const now = Date.now();
    await upload(
      e,
      { [key]: makeM4b({ album: "Gone", artist: "Someone Unique", duration: 60, cover: TINY_PNG }) },
      now,
    );
    await scanAfterQuiet(e, folder, now);
    const itemId = await itemIdFor(folder);
    await env.DB.prepare(
      `INSERT INTO users (id, email, role, created_at) VALUES ('u-gone', 'gone@example.com', 'listener', 0)
       ON CONFLICT DO NOTHING`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO media_progress (user_id, item_id, position, started_at, client_updated_at, updated_at)
       VALUES ('u-gone', ?, 30, 0, 0, 0)`,
    )
      .bind(itemId)
      .run();

    await env.LIBRARY.delete(key);
    await handleEventBatch(batch("auraweb-events", [r2Event(key, "DeleteObject")]), e, now + 200_000);
    const outcome = await scanAfterQuiet(e, folder, now + 200_000);
    expect(outcome?.state).toBe("empty");

    const { item } = await loadItem(itemId);
    expect(item).toBeNull();
    expect(await env.LIBRARY.head(derivedCoverKey(itemId))).toBeNull();
    // Orphaned person cleaned up; progress kept for a future re-upload.
    const person = await env.DB.prepare("SELECT 1 FROM people WHERE name = 'Someone Unique'").first();
    expect(person).toBeNull();
    const progress = await env.DB.prepare("SELECT position FROM media_progress WHERE item_id = ?").bind(itemId).first();
    expect(progress).toEqual({ position: 30 });
  });
});

describe("ingest: problem folders", () => {
  it("marks folders with only encrypted Audible files as unsupported", async () => {
    const { env: e } = testEnv();
    const folder = `audiobooks/E/${unique("Drm")}/`;
    const now = Date.now();
    await upload(e, { [`${folder}book.aaxc`]: new Uint8Array(100), [`${folder}book.voucher`]: "{}" }, now);
    const outcome = await scanAfterQuiet(e, folder, now);
    expect(outcome).toMatchObject({ state: "unsupported", itemId: null });
    expect((await folderRow(folder))?.error).toMatch(/aax/);
  });

  it("fails (without retrying) when no audio file can be read", async () => {
    const { env: e } = testEnv();
    const folder = `audiobooks/E/${unique("Corrupt")}/`;
    const now = Date.now();
    await upload(e, { [`${folder}broken.m4b`]: new Uint8Array(64) }, now);
    const outcome = await scanAfterQuiet(e, folder, now);
    expect(outcome?.state).toBe("failed");
    expect((await folderRow(folder))?.state).toBe("failed");
  });

  it("records dead-lettered jobs as failed folders", async () => {
    const folder = `audiobooks/F/${unique("Dead")}/`;
    await handleDeadLetters(batch("auraweb-dlq", [{ type: "scan-folder", folder }]), env);
    expect(await folderRow(folder)).toMatchObject({ state: "failed", error: "Gave up after repeated failures." });
  });
});

describe("ingest: podcasts", () => {
  it("indexes a show folder's files as episodes and removes deleted ones", async () => {
    const { env: e } = testEnv();
    const show = unique("Lore");
    const folder = `podcasts/${show}/`;
    const now = Date.now();
    await upload(
      e,
      {
        [`${folder}Episode 1.mp3`]: makeMp3({
          title: "They Made a Tonic",
          album: show,
          year: "2015-03-01",
          frames: 100,
        }),
        [`${folder}Episode 2.mp3`]: makeMp3({ title: "Unboxed", album: show, year: "2015-03-15", frames: 120 }),
        [`${folder}cover.png`]: TINY_PNG,
      },
      now,
    );
    await scanAfterQuiet(e, folder, now);
    const itemId = await itemIdFor(folder);
    const { item } = await loadItem(itemId);
    expect(item).toMatchObject({ media_type: "podcast", library_id: "podcasts", title: show, track_count: 2 });
    expect(item?.cover_key).toBe(`${folder}cover.png`);

    const episodes = await env.DB.prepare(
      "SELECT title, status, pub_date FROM episodes WHERE item_id = ? ORDER BY pub_date",
    )
      .bind(itemId)
      .all<{ title: string; status: string; pub_date: number }>();
    expect(episodes.results.map((r) => r.title)).toEqual(["They Made a Tonic", "Unboxed"]);
    expect(episodes.results.every((r) => r.status === "downloaded")).toBe(true);
    expect(new Date(episodes.results[0]!.pub_date).getUTCFullYear()).toBe(2015);

    await env.LIBRARY.delete(`${folder}Episode 1.mp3`);
    await runScanJob(e, folder, true, now + 200_000);
    const left = await env.DB.prepare("SELECT title FROM episodes WHERE item_id = ?")
      .bind(itemId)
      .all<{ title: string }>();
    expect(left.results.map((r) => r.title)).toEqual(["Unboxed"]);
  });
});

/**
 * Library administration API: the ingest status list, Rescan, "Scan library"
 * (finding folders the event pipeline missed) and queuing quick-match.
 * The JOBS queue is a recorder, so nothing runs unless the test runs it.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { recordFolderActivity } from "../../worker/ingest/events";
import type { Env } from "../../worker/env";
import { type Caller, callJson, makeUser } from "./helpers/client";
import { seedBook, seedFolder, tag } from "./helpers/library";
import { recordingQueue } from "./helpers/queue";
import { makeMp3 } from "../fixtures/audio";

let admin: { id: string; caller: Caller };
let contributor: { id: string; caller: Caller };
let listener: { id: string; caller: Caller };

beforeAll(async () => {
  admin = await makeUser("admin");
  contributor = await makeUser("contributor");
  listener = await makeUser("listener");
});

describe("ingest status", () => {
  it("lists folders with counts, filters and pages", async () => {
    const t = tag();
    const folders = ["A", "B", "C"].map((x) => `audiobooks/Ingest ${t}/Book ${x}/`);
    await recordFolderActivity({ ...env, JOBS: recordingQueue().queue } as Env, folders, Date.now());

    const first = await callJson(
      contributor.caller,
      `/api/v1/library/ingest?q=${encodeURIComponent(`Ingest ${t}`)}&limit=2`,
    );
    expect(first.folders).toHaveLength(2);
    expect(first.folders[0]).toMatchObject({ libraryId: "books", state: "pending", itemId: null });
    expect(first.counts.pending).toBeGreaterThanOrEqual(3);
    expect(first.nextCursor).toBeTruthy();

    const second = await callJson(
      contributor.caller,
      `/api/v1/library/ingest?q=${encodeURIComponent(`Ingest ${t}`)}&limit=2&cursor=${first.nextCursor}`,
    );
    expect(second.folders).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const seen = [...first.folders, ...second.folders].map((f: { folder: string }) => f.folder).sort();
    expect(seen).toEqual(folders);

    const none = await callJson(contributor.caller, `/api/v1/library/ingest?q=${t}&state=failed`);
    expect(none.folders).toEqual([]);
    await callJson(listener.caller, "/api/v1/library/ingest", { expect: 403 });
  });
});

describe("rescan", () => {
  it("queues one folder now, or every known folder", async () => {
    const id = await seedBook({ author: "Rescan Author", title: `Rescan ${tag()}` });
    const item = await callJson(admin.caller, `/api/v1/items/${id}`);
    const jobs = recordingQueue();
    const one = await callJson(contributor.caller, "/api/v1/library/rescan", {
      json: { folder: item.folder },
      env: { JOBS: jobs.queue },
    });
    expect(one).toEqual({ queued: 1 });
    // Forced: no quiet period.
    expect(jobs.sent).toEqual([{ body: { type: "scan-folder", folder: item.folder, force: true }, delaySeconds: 0 }]);

    const all = recordingQueue();
    const everything = await callJson(admin.caller, "/api/v1/library/rescan", {
      json: { all: true },
      env: { JOBS: all.queue },
    });
    expect(everything.queued).toBeGreaterThanOrEqual(1);
    expect(all.sent.map((s) => (s.body as { folder: string }).folder)).toContain(item.folder);

    for (const bad of [{}, { folder: "audiobooks/" }, { folder: "elsewhere/A/B/" }]) {
      await callJson(admin.caller, "/api/v1/library/rescan", { json: bad, expect: 400 });
    }
    await callJson(listener.caller, "/api/v1/library/rescan", { json: { all: true }, expect: 403 });
  });
});

describe("scan library", () => {
  it("finds folders added, changed or emptied without events", async () => {
    const t = tag();
    // Copied in with no event: never seen.
    const added = `podcasts/Quiet Show ${t}/`;
    await env.LIBRARY.put(`${added}ep1.mp3`, makeMp3({ title: "One", frames: 20 }));
    // Indexed, then a file appears.
    const changed = `audiobooks/Scan ${t}/Grown/`;
    await seedFolder(changed, { "01.mp3": makeMp3({ title: "One", frames: 20 }) });
    await env.LIBRARY.put(`${changed}02.mp3`, makeMp3({ title: "Two", frames: 20 }));
    // Indexed, then every file deleted.
    const removed = `audiobooks/Scan ${t}/Gone/`;
    await seedFolder(removed, { "01.mp3": makeMp3({ title: "One", frames: 20 }) });
    await env.LIBRARY.delete(`${removed}01.mp3`);

    const jobs = recordingQueue();
    const result = await callJson(admin.caller, "/api/v1/library/scan", { method: "POST", env: { JOBS: jobs.queue } });
    expect(result.added).toBeGreaterThanOrEqual(1);
    expect(result.changed).toBeGreaterThanOrEqual(1);
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(result.queued).toBe(result.added + result.changed + result.removed);

    const queued = jobs.sent.map((s) => s.body);
    for (const folder of [added, changed, removed]) {
      expect(queued).toContainEqual({ type: "scan-folder", folder, force: true });
    }

    // A second scan right away finds nothing new for these (they're pending now).
    const again = recordingQueue();
    await callJson(admin.caller, "/api/v1/library/scan", { method: "POST", env: { JOBS: again.queue } });
    const folders = again.sent.map((s) => (s.body as { folder: string }).folder);
    expect(folders).not.toContain(changed);
    expect(folders).not.toContain(added);
    expect(folders).not.toContain(removed);
  });
});

describe("quick match queue", () => {
  it("queues the chosen books a few seconds apart", async () => {
    const a = await seedBook({ author: "Queue Author", title: `Queue A ${tag()}` });
    const b = await seedBook({ author: "Queue Author", title: `Queue B ${tag()}` });
    const jobs = recordingQueue();
    const res = await callJson(contributor.caller, "/api/v1/library/quick-match", {
      json: { itemIds: [a, b, "missing"] },
      env: { JOBS: jobs.queue },
    });
    expect(res).toEqual({ queued: 2 });
    expect(jobs.sent.map((s) => s.body)).toEqual(
      expect.arrayContaining([
        { type: "quick-match", itemId: a, userId: contributor.id },
        { type: "quick-match", itemId: b, userId: contributor.id },
      ]),
    );
    expect(jobs.sent.map((s) => s.delaySeconds).sort()).toEqual([0, 3]);
    await callJson(listener.caller, "/api/v1/library/quick-match", { json: {}, expect: 403 });
  });
});

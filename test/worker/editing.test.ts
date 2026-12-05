/**
 * Editing the library through the API: hand edits and locks, metadata.json
 * write-back, edit history with undo, cover uploads, provider matches,
 * quick-match, and deleting. Providers are mocked (test/fixtures/providers.ts).
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scanFolder } from "../../worker/ingest/scan-folder";
import { runQuickMatch } from "../../worker/metadata/quick-match";
import { TINY_PNG, makeM4b } from "../fixtures/audio";
import { COVER_JPEG, VAULT_ASIN, mockProviders } from "../fixtures/providers";
import { type Caller, call, callJson, makeUser } from "./helpers/client";
import { seedFolder, seedShow, tag } from "./helpers/library";

let admin: { id: string; caller: Caller };
let contributor: { id: string; caller: Caller };
let listener: { id: string; caller: Caller };

beforeAll(async () => {
  admin = await makeUser("admin");
  contributor = await makeUser("contributor");
  listener = await makeUser("listener");
});

afterEach(() => vi.restoreAllMocks());

/** "The Lantern Vault" as a one-file m4b in its own folder; returns id and folder. */
async function seedVault(options: { duration?: number; description?: string; metadataJson?: object } = {}) {
  const folder = `audiobooks/Mira Okonkwo/The Lantern Vault ${tag()}/`;
  const files: Record<string, Uint8Array | string> = {
    "book.m4b": makeM4b({
      album: "The Lantern Vault",
      artist: "Mira Okonkwo",
      description: options.description,
      duration: options.duration ?? 3600,
      chapters: [
        { start: 0, title: "Start" },
        { start: (options.duration ?? 3600) / 2, title: "Half" },
      ],
    }),
  };
  if (options.metadataJson) files["metadata.json"] = JSON.stringify(options.metadataJson);
  const id = await seedFolder(folder, files);
  return { id, folder };
}

/** Read and parse the folder's metadata.json. */
async function readMetadataJson(folder: string): Promise<Record<string, unknown>> {
  const obj = await env.LIBRARY.get(`${folder}metadata.json`);
  return JSON.parse(await obj!.text()) as Record<string, unknown>;
}

const patch = (caller: Caller, id: string, json: unknown, expect = 200) =>
  callJson(caller, `/api/v1/items/${id}`, { method: "PATCH", json, expect });

// ─── Hand edits ─────────────────────────────────────────────────────────────

describe("editing details", () => {
  it("changes and locks fields, and writes them back to metadata.json", async () => {
    const { id, folder } = await seedVault({
      metadataJson: { title: "The Lantern Vault", authors: ["Mira Okonkwo"], absOnlyKey: { keep: true } },
    });
    const item = await patch(contributor.caller, id, {
      title: "The Lantern Vault (Revised)",
      narrators: ["Theo Baines"],
      series: [{ name: "Ember Archive", sequence: "2" }],
      description: "Written by hand.",
    });
    expect(item.title).toBe("The Lantern Vault (Revised)");
    expect(item.narrators.map((p: { name: string }) => p.name)).toEqual(["Theo Baines"]);
    expect(item.series).toMatchObject([{ name: "Ember Archive", sequence: "2" }]);
    expect(item.lockedFields).toEqual(expect.arrayContaining(["title", "narrators", "series", "description"]));
    expect(item.lockedFields).not.toContain("genres");

    const json = await readMetadataJson(folder);
    expect(json).toMatchObject({
      title: "The Lantern Vault (Revised)",
      narrators: ["Theo Baines"],
      series: ["Ember Archive #2"],
      description: "Written by hand.",
      absOnlyKey: { keep: true }, // keys AuraWeb doesn't know survive
    });
    // Chapters aren't locked, so the file doesn't pin them.
    expect(json.chapters).toEqual([]);
  });

  it("keeps locked fields when the folder is rescanned with different metadata", async () => {
    const { id, folder } = await seedVault();
    await patch(admin.caller, id, { title: "Kept Title" });
    await env.LIBRARY.put(
      `${folder}metadata.json`,
      JSON.stringify({ title: "Someone Else's Title", genres: ["Horror"] }),
    );
    await scanFolder(env, folder);
    const item = await callJson(admin.caller, `/api/v1/items/${id}`);
    expect(item.title).toBe("Kept Title");
    expect(item.genres).toEqual(["Horror"]); // not locked: follows the file
  });

  it("validates and saves chapters", async () => {
    const { id, folder } = await seedVault();
    await patch(
      admin.caller,
      id,
      {
        chapters: [
          { start: 0, end: 10, title: "A" },
          { start: 4000, end: 4100, title: "Past the end" },
        ],
      },
      400,
    );
    const item = await patch(admin.caller, id, {
      chapters: [
        { start: 0, end: 1800, title: "Part One" },
        { start: 1800, end: 3600, title: "Part Two" },
      ],
    });
    expect(item.chapters.map((c: { title: string }) => c.title)).toEqual(["Part One", "Part Two"]);
    expect(item.lockedFields).toContain("chapters");
    const json = await readMetadataJson(folder);
    expect((json.chapters as unknown[]).length).toBe(2);

    const showId = await seedShow(`Edit Show ${tag()}`, { Pilot: "2024-01-01" });
    await patch(admin.caller, showId, { chapters: [{ start: 0, end: 10, title: "A" }] }, 400);
  });

  it("is for contributors and admins only", async () => {
    const { id } = await seedVault();
    await patch(listener.caller, id, { title: "Nope" }, 403);
    await patch(admin.caller, "no-such-item", { title: "Nope" }, 404);
    await patch(admin.caller, id, { title: "" }, 400);
  });
});

// ─── History and undo ───────────────────────────────────────────────────────

describe("edit history", () => {
  it("undoes a change field by field and restores locks", async () => {
    const { id } = await seedVault();
    await patch(contributor.caller, id, { title: "Second", publisher: "Small Press" });
    await patch(contributor.caller, id, { title: "Third" });

    let { edits } = await callJson(contributor.caller, `/api/v1/items/${id}/edits`);
    expect(edits).toHaveLength(2);
    const [newer, older] = edits;
    expect(older).toMatchObject({
      source: "edit",
      before: { title: "The Lantern Vault", publisher: null },
      after: { title: "Second", publisher: "Small Press" },
      revertedAt: null,
    });
    expect(older.before).not.toHaveProperty("__locked");
    expect(newer.after).toEqual({ title: "Third" });

    // Undo is for admins.
    await callJson(contributor.caller, `/api/v1/items/${id}/edits/${older.id}/revert`, { method: "POST", expect: 403 });

    // The title changed again since, so only the publisher goes back.
    const first = await callJson(admin.caller, `/api/v1/items/${id}/edits/${older.id}/revert`, { method: "POST" });
    expect(first.skipped).toEqual(["title"]);
    expect(first.item.title).toBe("Third");
    expect(first.item.publisher).toBeNull();
    expect(first.item.lockedFields).not.toContain("publisher");
    expect(first.item.lockedFields).toContain("title");

    await callJson(admin.caller, `/api/v1/items/${id}/edits/${older.id}/revert`, { method: "POST", expect: 409 });

    // Undoing the newer edit restores "Second", still locked (it was before).
    const second = await callJson(admin.caller, `/api/v1/items/${id}/edits/${newer.id}/revert`, { method: "POST" });
    expect(second.item.title).toBe("Second");
    expect(second.item.lockedFields).toContain("title");

    ({ edits } = await callJson(admin.caller, `/api/v1/items/${id}/edits`));
    expect(edits.map((e: { source: string }) => e.source)).toEqual(["revert", "revert", "edit", "edit"]);
    expect(edits.filter((e: { revertedAt: number | null }) => e.revertedAt !== null)).toHaveLength(2);
  });

  it("says when there's nothing left to undo", async () => {
    const { id } = await seedVault();
    await patch(admin.caller, id, { title: "First" });
    await patch(admin.caller, id, { title: "Again" });
    const { edits } = await callJson(admin.caller, `/api/v1/items/${id}/edits`);
    await callJson(admin.caller, `/api/v1/items/${id}/edits/${edits[1].id}/revert`, { method: "POST", expect: 409 });
    await callJson(admin.caller, `/api/v1/items/${id}/edits/999999/revert`, { method: "POST", expect: 404 });
  });
});

// ─── Covers ─────────────────────────────────────────────────────────────────

describe("covers", () => {
  const putCover = (id: string, body: Uint8Array<ArrayBuffer> | string, caller = contributor.caller) =>
    call(caller, `/api/v1/items/${id}/cover`, { method: "PUT", body, headers: { "Content-Type": "image/*" } });

  it("stores an uploaded image as the folder's cover", async () => {
    const { id, folder } = await seedVault();
    let res = await putCover(id, TINY_PNG);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { coverUrl: string | null }).coverUrl).toBeTruthy();
    expect(await env.LIBRARY.head(`${folder}cover.png`)).not.toBeNull();

    // A new cover replaces the old file instead of sitting beside it.
    res = await putCover(id, COVER_JPEG);
    expect(res.status).toBe(200);
    expect(await env.LIBRARY.head(`${folder}cover.jpg`)).not.toBeNull();
    expect(await env.LIBRARY.head(`${folder}cover.png`)).toBeNull();
    // …but the replaced one is kept (byte for byte) outside the library folders.
    const archived = await env.LIBRARY.list({ prefix: `_archive/${folder}` });
    expect(archived.objects.map((o) => o.key)).toEqual([expect.stringMatching(/cover-\d+\.png$/)]);
    const kept = await env.LIBRARY.get(archived.objects[0]!.key);
    expect(new Uint8Array(await kept!.arrayBuffer())).toEqual(TINY_PNG);

    const { edits } = await callJson(admin.caller, `/api/v1/items/${id}/edits`);
    expect(edits[0].source).toBe("cover");
    await callJson(admin.caller, `/api/v1/items/${id}/edits/${edits[0].id}/revert`, { method: "POST", expect: 400 });
  });

  it("refuses things that aren't images", async () => {
    const { id } = await seedVault();
    expect((await putCover(id, "not an image")).status).toBe(400);
    expect((await putCover(id, new Uint8Array())).status).toBe(400);
    expect((await putCover(id, TINY_PNG, listener.caller)).status).toBe(403);
  });
});

// ─── Matching ───────────────────────────────────────────────────────────────

describe("matching", () => {
  it("searches for the item's own title and author by default", async () => {
    const { id } = await seedVault();
    const spy = mockProviders();
    const { candidates } = await callJson(contributor.caller, `/api/v1/items/${id}/match`);
    expect(candidates.map((c: { id: string }) => c.id)).toEqual(["B0LANTERN9", VAULT_ASIN]);
    const url = new URL(String(spy.mock.calls[0]![0]));
    expect(url.searchParams.get("title")).toBe("The Lantern Vault");
    expect(url.searchParams.get("author")).toBe("Mira Okonkwo");

    const google = await callJson(contributor.caller, `/api/v1/items/${id}/match?provider=google&title=Vault`);
    expect(google.candidates[0].provider).toBe("google");
  });

  it("copies the chosen fields, cover and chapters, and locks them", async () => {
    const { id, folder } = await seedVault();
    mockProviders();
    const item = await callJson(contributor.caller, `/api/v1/items/${id}/match`, {
      json: {
        provider: "audible",
        id: VAULT_ASIN,
        fields: ["description", "series", "narrators", "asin", "cover", "chapters"],
      },
    });
    expect(item.title).toBe("The Lantern Vault"); // not chosen, not touched
    expect(item.description).toBe("A vault that remembers.\n\nSecond paragraph & more.");
    expect(item.series).toMatchObject([{ name: "Ember Archive", sequence: "2" }]);
    expect(item.asin).toBe(VAULT_ASIN);
    expect(item.chapters.map((c: { title: string }) => c.title)).toEqual(["Opening Credits", "The Door", "The Key"]);
    expect(item.coverUrl).toBeTruthy();
    expect(item.lockedFields).toEqual(expect.arrayContaining(["description", "series", "asin", "chapters"]));
    expect(await env.LIBRARY.head(`${folder}cover.jpg`)).not.toBeNull();

    const { edits } = await callJson(admin.caller, `/api/v1/items/${id}/edits`);
    expect(edits[0].source).toBe("match");
  });

  it("refuses chapters from a recording of a different length", async () => {
    const { id } = await seedVault({ duration: 1200 });
    mockProviders();
    const res = await call(contributor.caller, `/api/v1/items/${id}/match`, {
      json: { provider: "audible", id: VAULT_ASIN, fields: ["chapters"] },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/1h 0m recording/);
  });

  it("reports provider outages as 502", async () => {
    const { id } = await seedVault();
    mockProviders({ "api.audible.com": () => new Response("down", { status: 503 }) });
    const res = await call(contributor.caller, `/api/v1/items/${id}/match`);
    expect(res.status).toBe(502);
  });

  it("quick match fills only what's missing, without locking", async () => {
    const { id, folder } = await seedVault({ description: "Our own blurb." });
    mockProviders();
    const changed = await runQuickMatch(env, id, null, Date.now());
    expect(changed).toEqual(expect.arrayContaining(["publisher", "series", "narrators", "cover"]));
    expect(changed).not.toContain("description");

    const item = await callJson(admin.caller, `/api/v1/items/${id}`);
    expect(item.description).toBe("Our own blurb.");
    expect(item.title).toBe("The Lantern Vault");
    expect(item.publisher).toBe("Quiet Harbor Audio");
    expect(item.series).toMatchObject([{ name: "Ember Archive", sequence: "2" }]);
    expect(item.lockedFields).toEqual([]);
    expect(await env.LIBRARY.head(`${folder}cover.jpg`)).not.toBeNull();

    // Nothing confident → nothing changes.
    vi.restoreAllMocks();
    mockProviders({
      "api.audible.com": () => Response.json({ products: [] }),
      googleapis: () => new Response("{}", { status: 429 }),
    });
    const { id: other } = await seedVault();
    expect(await runQuickMatch(env, other, null, Date.now())).toEqual([]);
  });
});

// ─── Deleting ───────────────────────────────────────────────────────────────

describe("deleting", () => {
  it("removes the item and its files, for admins only", async () => {
    const { id, folder } = await seedVault();
    await callJson(contributor.caller, `/api/v1/items/${id}`, { method: "DELETE", expect: 403 });
    await callJson(admin.caller, `/api/v1/items/${id}`, { method: "DELETE" });

    await callJson(admin.caller, `/api/v1/items/${id}`, { expect: 404 });
    expect((await env.LIBRARY.list({ prefix: folder })).objects).toHaveLength(0);
    const row = await env.DB.prepare("SELECT 1 FROM ingest_folders WHERE folder = ?").bind(folder).first();
    expect(row).toBeNull();
    await callJson(admin.caller, `/api/v1/items/${id}`, { method: "DELETE", expect: 404 });
  });
});

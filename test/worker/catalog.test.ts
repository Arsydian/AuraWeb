/**
 * Browse, detail, people, series, genres, search and home — against books
 * seeded through the real ingest scan.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { type Caller, callJson, makeUser } from "./helpers/client";
import { seedBook, seedShow, tag } from "./helpers/library";

const t = tag();
const author = `Author ${t}`;
const series = `Saga ${t}`;
const genre = `Genre${t}`;
let me: Caller;
const ids: Record<string, string> = {};

beforeAll(async () => {
  me = (await makeUser("listener")).caller;
  for (const [n, title] of [
    ["1", `Dawn ${t}`],
    ["2", `Noon ${t}`],
    ["3", `Dusk ${t}`],
  ] as const) {
    ids[n] = await seedBook({
      author,
      title,
      series,
      sequence: n,
      narrator: `Narrator ${t}`,
      genre,
      description: `Book ${n} of the saga about zephyr${t}.`,
      duration: 1000 * Number(n),
    });
  }
  ids.other = await seedBook({ author: `Other ${t}`, title: `Another ${t}`, genre, duration: 500 });
});

/** List books in this test's genre. */
function list(query: string) {
  return callJson(me, `/api/v1/items?library=books&genre=${encodeURIComponent(genre)}&${query}`);
}

describe("browse", () => {
  it("filters, sorts and pages", async () => {
    const byTitle = await list("sort=title");
    expect(byTitle.total).toBe(4);
    expect(byTitle.items.map((i: { title: string }) => i.title)).toEqual([
      `Another ${t}`,
      `Dawn ${t}`,
      `Dusk ${t}`,
      `Noon ${t}`,
    ]);

    const byDuration = await list("sort=duration");
    expect(byDuration.items[0].id).toBe(ids["3"]);
    const shortest = await list("sort=duration&order=asc");
    expect(shortest.items[0].id).toBe(ids.other);

    const page1 = await list("sort=title&limit=3");
    expect(page1.items).toHaveLength(3);
    expect(page1.nextCursor).toBe("3");
    const page2 = await list(`sort=title&limit=3&cursor=${page1.nextCursor}`);
    expect(page2.items.map((i: { title: string }) => i.title)).toEqual([`Noon ${t}`]);
    expect(page2.nextCursor).toBeNull();
  });

  it("summaries carry people, series, genres and a cover URL", async () => {
    const { items } = await list("sort=title");
    const dawn = items.find((i: { id: string }) => i.id === ids["1"]);
    expect(dawn.authors.map((a: { name: string }) => a.name)).toEqual([author]);
    expect(dawn.narrators.map((a: { name: string }) => a.name)).toEqual([`Narrator ${t}`]);
    expect(dawn.series).toEqual([{ id: expect.any(String), name: series, sequence: "1" }]);
    expect(dawn.genres).toEqual([genre]);
    expect(dawn.progress).toBeNull();
    expect(dawn.mediaType).toBe("book");
  });

  it("filters by author and series", async () => {
    const detail = await callJson(me, `/api/v1/items/${ids["1"]}`);
    const byAuthor = await list(`author=${detail.authors[0].id}`);
    expect(byAuthor.total).toBe(3);
    const bySeries = await list(`series=${detail.series[0].id}`);
    expect(bySeries.total).toBe(3);
  });

  it("lists genres with counts", async () => {
    const { genres } = await callJson(me, "/api/v1/genres?library=books");
    expect(genres).toContainEqual({ name: genre, count: 4 });
  });

  it("rejects bad queries", async () => {
    await callJson(me, "/api/v1/items?sort=bogus", { expect: 400 });
    await callJson(me, "/api/v1/items?limit=1000", { expect: 400 });
  });
});

describe("detail, people and series", () => {
  it("returns tracks, chapters and metadata", async () => {
    const d = await callJson(me, `/api/v1/items/${ids["2"]}`);
    expect(d.title).toBe(`Noon ${t}`);
    expect(d.description).toBe(`Book 2 of the saga about zephyr${t}.`);
    expect(d.tracks).toHaveLength(1);
    expect(d.tracks[0].url).toBe(`/api/v1/tracks/${d.tracks[0].id}/audio`);
    expect(d.chapters.map((c: { title: string }) => c.title)).toEqual(["Opening", "Middle"]);
    expect(d.chapters[1].end).toBeCloseTo(2000, 0);
    expect(d.folder).toContain(`[2] Noon ${t}/`);
    expect(d.listenedSeconds).toBe(0);
    expect(d.episodes).toBeUndefined();
    await callJson(me, "/api/v1/items/does-not-exist", { expect: 404 });
  });

  it("shows a series in reading order and a person's books", async () => {
    const d = await callJson(me, `/api/v1/items/${ids["3"]}`);
    const s = await callJson(me, `/api/v1/series/${d.series[0].id}`);
    expect(s.name).toBe(series);
    expect(s.items.map((i: { id: string }) => i.id)).toEqual([ids["1"], ids["2"], ids["3"]]);

    const p = await callJson(me, `/api/v1/people/${d.authors[0].id}`);
    expect(p.name).toBe(author);
    expect(p.asAuthor).toHaveLength(3);
    expect(p.asNarrator).toHaveLength(0);
    const narrator = await callJson(me, `/api/v1/people/${d.narrators[0].id}`);
    expect(narrator.asNarrator).toHaveLength(3);
  });
});

describe("search", () => {
  it("finds items by description words, people and series by name", async () => {
    const r = await callJson(me, `/api/v1/search?q=${encodeURIComponent(`zephyr${t}`)}`);
    expect(r.items.map((i: { id: string }) => i.id).sort()).toEqual([ids["1"], ids["2"], ids["3"]].sort());

    const byPerson = await callJson(me, `/api/v1/search?q=${encodeURIComponent(`Narrator ${t}`)}`);
    expect(byPerson.people).toContainEqual({
      id: expect.any(String),
      name: `Narrator ${t}`,
      roles: ["narrator"],
      itemCount: 3,
    });
    expect(byPerson.items).toHaveLength(3);

    const bySeries = await callJson(me, `/api/v1/search?q=${encodeURIComponent(series)}`);
    expect(bySeries.series).toContainEqual({ id: expect.any(String), name: series, itemCount: 3 });
  });

  it("treats query syntax as plain text", async () => {
    const r = await callJson(me, `/api/v1/search?q=${encodeURIComponent('"AND OR NEAR( *')}`);
    expect(r.items).toEqual(expect.any(Array));
  });
});

describe("progress-aware browsing and home", () => {
  beforeAll(async () => {
    const now = Date.now();
    // Book 1 in progress, book 2 finished.
    await callJson(me, `/api/v1/progress/${ids["1"]}`, {
      method: "PUT",
      json: { position: 300, duration: 1000, clientUpdatedAt: now },
    });
    await callJson(me, `/api/v1/progress/${ids["2"]}`, {
      method: "PUT",
      json: { position: 2000, duration: 2000, isFinished: true, clientUpdatedAt: now },
    });
  });

  it("filters by listening status", async () => {
    const ids_ = async (status: string) =>
      (await list(`status=${status}`)).items.map((i: { id: string }) => i.id).sort();
    expect(await ids_("in-progress")).toEqual([ids["1"]]);
    expect(await ids_("finished")).toEqual([ids["2"]]);
    expect(await ids_("not-started")).toEqual([ids["3"], ids.other].sort());
  });

  it("builds home shelves: continue listening and next in series", async () => {
    const home = await callJson(me, "/api/v1/home");
    expect(home.continueListening.map((i: { id: string }) => i.id)).toEqual([ids["1"]]);
    expect(home.continueListening[0].progress.position).toBe(300);
    // Finished #2 → #3 is next (#1 is already started, so not suggested).
    expect(home.continueSeries.map((i: { id: string }) => i.id)).toEqual([ids["3"]]);
    expect(home.recentlyAdded.length).toBeGreaterThan(0);
  });

  it("keeps progress private to each user", async () => {
    const other = (await makeUser("listener")).caller;
    const home = await callJson(other, "/api/v1/home");
    expect(home.continueListening).toEqual([]);
  });
});

describe("podcasts", () => {
  it("shows episodes with audio URLs and counts", async () => {
    const show = `Show ${t}`;
    const showId = await seedShow(show, { First: "2024-01-01", Second: "2024-02-01" });
    const d = await callJson(me, `/api/v1/items/${showId}`);
    expect(d.mediaType).toBe("podcast");
    expect(d.episodeCount).toBe(2);
    expect(d.episodes.map((e: { title: string }) => e.title)).toEqual(["Second", "First"]);
    expect(d.episodes[0].audioUrl).toBe(`/api/v1/episodes/${d.episodes[0].id}/audio`);
    expect(d.feed).toBeNull();

    const home = await callJson(me, "/api/v1/home");
    expect(home.newEpisodes.some((e: { showTitle: string }) => e.showTitle === show)).toBe(true);

    const shows = await callJson(me, "/api/v1/items?library=podcasts&sort=recent");
    const listed = shows.items.find((i: { id: string }) => i.id === showId);
    expect(listed.latestEpisodeAt).toBe(Date.UTC(2024, 1, 1));
  });
});

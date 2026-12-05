/**
 * Audio probing against synthetic files (test/fixtures/audio.ts), through the
 * same block cache the Worker uses over R2.
 */
import { describe, expect, it } from "vitest";
import { BlockCachedSource, memoryReader } from "../../worker/ingest/probe/range-source";
import { audioMimeFor, probeAudio, splitNames, yearFrom } from "../../worker/ingest/probe/probe";
import { TINY_PNG, makeM4b, makeMp3, mp3Seconds } from "../fixtures/audio";

/** Probe bytes as if they were an R2 object. */
async function probe(bytes: Uint8Array, name: string, includeCover = false) {
  const source = new BlockCachedSource(memoryReader(bytes), bytes.length, 4096, 8);
  const result = await probeAudio(source, audioMimeFor(name)!, includeCover);
  return { result, stats: source.stats };
}

describe("probeAudio — m4b", () => {
  const file = makeM4b({
    title: "Project Hail Mary",
    album: "Project Hail Mary",
    artist: "Andy Weir",
    composer: "Ray Porter",
    genre: "Science Fiction",
    year: "2021",
    description: "A lone astronaut must save the earth.",
    duration: 3600,
    chapters: [
      { start: 0, title: "Opening Credits" },
      { start: 30, title: "Chapter 1" },
      { start: 1800.5, title: "Chapter 2" },
    ],
    cover: TINY_PNG,
  });

  it("reads duration, tags and Nero chapters", async () => {
    const { result } = await probe(file, "book.m4b");
    expect(result.duration).toBeCloseTo(3600, 0);
    expect(result.durationEstimated).toBe(false);
    expect(result.tags.title).toBe("Project Hail Mary");
    expect(result.tags.album).toBe("Project Hail Mary");
    expect(result.tags.artists).toEqual(["Andy Weir"]);
    expect(result.tags.composers).toEqual(["Ray Porter"]);
    expect(result.tags.genres).toEqual(["Science Fiction"]);
    expect(result.tags.year).toBe("2021");
    expect(result.tags.description).toBe("A lone astronaut must save the earth.");
    expect(result.chapters.map((c) => c.title)).toEqual(["Opening Credits", "Chapter 1", "Chapter 2"]);
    expect(result.chapters[2]!.start).toBeCloseTo(1800.5, 3);
    expect(result.cover).toBeNull();
  });

  it("extracts embedded cover art only when asked", async () => {
    const { result } = await probe(file, "book.m4b", true);
    expect(result.cover?.mime).toBe("image/png");
    expect(result.cover?.data).toEqual(TINY_PNG);
  });

  it("reads the explicit narrator tag", async () => {
    const { result } = await probe(makeM4b({ album: "X", narrator: "Kate Reading", duration: 10 }), "x.m4b");
    expect(result.tags.narrators).toEqual(["Kate Reading"]);
  });
});

describe("probeAudio — mp3", () => {
  it("reads ID3v2.4 tags, TXXX narrator and CHAP chapters", async () => {
    const file = makeMp3({
      title: "Part 1",
      album: "The Running Grave",
      artist: "Robert Galbraith",
      genre: "Mystery",
      year: "2023",
      track: "5/150",
      narrator: "Robert Glenister",
      chapters: [
        { start: 0, end: 2, title: "Intro" },
        { start: 2, end: 5, title: "Main" },
      ],
      frames: 200,
    });
    const { result } = await probe(file, "part.mp3");
    expect(result.tags.album).toBe("The Running Grave");
    expect(result.tags.trackNumber).toBe(5);
    expect(result.tags.trackTotal).toBe(150);
    expect(result.tags.narrators).toEqual(["Robert Glenister"]);
    expect(result.chapters.map((c) => c.title)).toEqual(["Intro", "Main"]);
    expect(result.duration).toBeGreaterThan(0);
    expect(Math.abs(result.duration - mp3Seconds(200))).toBeLessThan(1);
  });

  it("costs few reads thanks to the block cache", async () => {
    const file = makeMp3({ title: "x", frames: 2000 }); // ~830 KB
    const { stats } = await probe(file, "x.mp3");
    expect(stats.requests).toBeLessThanOrEqual(6);
    expect(stats.bytes).toBeLessThan(file.length);
  });
});

describe("tag helpers", () => {
  it("splitNames handles common separators", () => {
    expect(splitNames("A; B / C & D and E, F")).toEqual(["A", "B", "C", "D", "E", "F"]);
  });
  it("yearFrom finds a year in dates and RFC strings", () => {
    expect(yearFrom(undefined, "Tue, 12 Feb 2019 10:00:00 GMT")).toBe("2019");
    expect(yearFrom("2021-03-04")).toBe("2021");
    expect(yearFrom("no year here")).toBeUndefined();
  });
});

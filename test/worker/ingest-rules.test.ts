/**
 * Pure ingest rules: folder paths, sidecar files, metadata precedence, track
 * order and chapters. Inputs are modelled on real folders from the library.
 */
import { describe, expect, it } from "vitest";
import { itemFolderOf, parseAuthorFolder, parseItemFolder, parseTitleFolder } from "../../worker/ingest/path-rules";
import {
  parseInfoTxt,
  parseM3u,
  parseMetadataJson,
  parseSeriesString,
  toMetadataJson,
  unwrapDescription,
} from "../../worker/ingest/sidecars";
import { combineTextSidecars, mergeItemMeta, metaFromTags, parseGrouping } from "../../worker/ingest/merge";
import {
  type ProbedFile,
  buildChapters,
  layoutTracks,
  normalizeChapters,
  orderFiles,
  pickCoverImage,
  trackTitles,
} from "../../worker/ingest/assemble";
import type { ProbeTags } from "../../worker/ingest/probe/probe";
import { decodeEntities, sortName, sortTitle } from "../../worker/lib/text";
import { ftsQuery } from "../../worker/db/fts";

/** Empty tag set to build on. */
function tags(overrides: Partial<ProbeTags> = {}): ProbeTags {
  return { artists: [], albumArtists: [], composers: [], narrators: [], genres: [], ...overrides };
}

/** Minimal probed file. */
function file(key: string, duration: number, overrides: Partial<ProbedFile> = {}): ProbedFile {
  return {
    key,
    size: 1000,
    etag: "e",
    mime: "audio/mpeg",
    duration,
    durationEstimated: false,
    codec: null,
    bitrate: null,
    sampleRate: null,
    channels: null,
    tags: tags(),
    chapters: [],
    ...overrides,
  };
}

describe("path rules", () => {
  it("maps keys to item folders, folding disc folders into the book", () => {
    expect(itemFolderOf("audiobooks/Andy Weir/Project Hail Mary/book.m4b")).toBe(
      "audiobooks/Andy Weir/Project Hail Mary/",
    );
    expect(itemFolderOf("audiobooks/Author/Title/CD 2/01.mp3")).toBe("audiobooks/Author/Title/");
    expect(itemFolderOf("audiobooks/Author/Title/Disc 01/01.mp3")).toBe("audiobooks/Author/Title/");
    expect(itemFolderOf("podcasts/Lore/2024/episode.mp3")).toBe("podcasts/Lore/");
    expect(itemFolderOf("audiobooks/loose.mp3")).toBeNull();
    expect(itemFolderOf("_derived/covers/abc")).toBeNull();
    expect(itemFolderOf("other/x.mp3")).toBeNull();
  });

  it("parses people and roles from author folders", () => {
    expect(parseAuthorFolder("Andrzej Sapkowski; David French - Translator")).toEqual([
      { name: "Andrzej Sapkowski", role: "author" },
      { name: "David French", role: "translator" },
    ]);
    expect(parseAuthorFolder("Cary Elwes; Joe Layden; Rob Reiner - foreword")).toEqual([
      { name: "Cary Elwes", role: "author" },
      { name: "Joe Layden", role: "author" },
      { name: "Rob Reiner", role: "contributor", label: "foreword" },
    ]);
    expect(parseAuthorFolder("Eliezer Yudkowsky and Nate Soares").map((p) => p.name)).toEqual([
      "Eliezer Yudkowsky",
      "Nate Soares",
    ]);
  });

  it("splits series numbers off title folders", () => {
    expect(parseTitleFolder("[05] The Butcher's masquerade")).toEqual({
      sequence: "5",
      title: "The Butcher's masquerade",
    });
    expect(parseTitleFolder("07 The Running Grave")).toEqual({ sequence: "7", title: "The Running Grave" });
    expect(parseTitleFolder("Book 3 - The Lost")).toEqual({ sequence: "3", title: "The Lost" });
    expect(parseTitleFolder("1.5 - Novella")).toEqual({ sequence: "1.5", title: "Novella" });
    expect(parseTitleFolder("1984")).toEqual({ sequence: null, title: "1984" });
    expect(parseTitleFolder("Project Hail Mary")).toEqual({ sequence: null, title: "Project Hail Mary" });
  });

  it("reads Author/Series/[NN] Title folders", () => {
    expect(parseItemFolder("audiobooks/Andrzej Sapkowski/The Witcher/[02] The Time of Contempt/")).toEqual({
      library: "books",
      people: [{ name: "Andrzej Sapkowski", role: "author" }],
      series: { name: "The Witcher", sequence: "2" },
      title: "The Time of Contempt",
    });
    expect(parseItemFolder("audiobooks/Andy Weir/Project Hail Mary/").series).toBeUndefined();
  });
});

describe("sidecar files", () => {
  const txt = [
    "Author: Andrzej Sapkowski; David French - Translator",
    "Title: The Time of Contempt",
    "Duration: 11:55:04",
    "Narrator: Peter Kenny",
    "Genre: Audiobook",
    "Publishing year: 2015",
    "Publisher: Hachette Audio",
    "Sample Rate: 22050 Hz",
    "",
    "To protect his ward Ciri, Geralt of Rivia sends her to train with the sorceress",
    "Yennefer.\\nGeralt is a",
    "Witcher.\\nWitcher collections:\\n\\n\\nThe Last Wish",
  ].join("\r\n");

  it("parses the library's Author - Title.txt files", () => {
    const { meta, authorText } = parseInfoTxt(txt);
    expect(authorText).toBe("Andrzej Sapkowski; David French - Translator");
    expect(meta.title).toBe("The Time of Contempt");
    expect(meta.narrators).toEqual(["Peter Kenny"]);
    expect(meta.genres).toBeUndefined(); // "Audiobook" is dropped as meaningless
    expect(meta.publishedYear).toBe("2015");
    expect(meta.publisher).toBe("Hachette Audio");
    expect(meta.description).toBe(
      "To protect his ward Ciri, Geralt of Rivia sends her to train with the sorceress Yennefer.\nGeralt is a Witcher.\nWitcher collections:\n\nThe Last Wish",
    );
  });

  it("unwraps hard-wrapped descriptions", () => {
    expect(unwrapDescription("one\ntwo\\n\\nthree")).toBe("one two\n\nthree");
  });

  it("parses ABS and ReadFree metadata.json variants", () => {
    const abs = parseMetadataJson(
      JSON.stringify({
        title: "Dungeon Crawler Carl",
        authors: ["Matt Dinniman"],
        narrators: ["Jeff Hays"],
        series: ["Dungeon Crawler Carl #1"],
        genres: ["Audiobook", "LitRPG"],
        publishedYear: 2020,
        chapters: [{ id: 0, start: 0, end: 60, title: "One" }],
      }),
    );
    expect(abs.warning).toBeUndefined();
    expect(abs.meta.series).toEqual([{ name: "Dungeon Crawler Carl", sequence: "1" }]);
    expect(abs.meta.genres).toEqual(["LitRPG"]);
    expect(abs.meta.publishedYear).toBe("2020");
    expect(abs.meta.chapters).toEqual([{ start: 0, end: 60, title: "One" }]);

    const readFree = parseMetadataJson(
      JSON.stringify({ title: "T", series: [{ sequence: "2", name: "S" }], authors: [], narrators: null }),
    );
    expect(readFree.meta.series).toEqual([{ name: "S", sequence: "2" }]);
    expect(readFree.meta.authors).toEqual([]);

    expect(parseMetadataJson("{nope").warning).toMatch(/not valid JSON/);
  });

  it("round-trips metadata.json written by the editor", () => {
    const text = toMetadataJson({ title: "T", series: [{ name: "S", sequence: "1.5" }], authors: ["A"] });
    const back = parseMetadataJson(text).meta;
    expect(back.title).toBe("T");
    expect(back.series).toEqual([{ name: "S", sequence: "1.5" }]);
    expect(back.authors).toEqual(["A"]);
  });

  it("parses series strings", () => {
    expect(parseSeriesString("The Expanse #3")).toEqual({ name: "The Expanse", sequence: "3" });
    expect(parseSeriesString("Discworld")).toEqual({ name: "Discworld", sequence: null });
  });

  it("parses .m3u playlists with titles and a BOM", () => {
    const m3u = "﻿#EXTM3U\r\n#EXTINF:112, Opening Credits - Book\r\nOpening.m4b\r\nC:\\x\\Part%202.m4b\r\n";
    expect(parseM3u(m3u)).toEqual([{ file: "Opening.m4b", title: "Opening Credits - Book" }, { file: "Part 2.m4b" }]);
  });
});

describe("metadata merge", () => {
  const path = parseItemFolder("audiobooks/Matt Dinniman/Dungeon Crawler Carl/[08] Butcher's Masquerade/");

  it("reads audiobook tag conventions", () => {
    const meta = metaFromTags(
      tags({
        title: "Chapter 1",
        album: "Butcher&#39;s Masquerade (Unabridged)",
        artists: ["Matt Dinniman"],
        composers: ["Jeff Hays"],
        grouping: "Dungeon Crawler Carl #8",
        genres: ["Audiobook", "Fantasy"],
      }),
      true,
    );
    expect(meta.title).toBe("Butcher's Masquerade");
    expect(meta.narrators).toEqual(["Jeff Hays"]);
    expect(meta.series).toEqual([{ name: "Dungeon Crawler Carl", sequence: "8" }]);
    expect(meta.genres).toEqual(["Fantasy"]);
  });

  it("prefers metadata.json, then text, then tags, then the folder", () => {
    const merged = mergeItemMeta({
      path,
      metadataJson: { description: "from json" },
      sidecarText: { title: "From Txt", description: "from txt", narrators: ["Txt Narrator"] },
      tags: tags({ album: "From Tags", composers: ["Tag Narrator"], artists: ["Tag Author"] }),
      multiFile: false,
      fallbackTitle: "x",
    });
    expect(merged.title).toBe("From Txt");
    expect(merged.description).toBe("from json");
    expect(merged.narrators).toEqual(["Txt Narrator"]);
    expect(merged.authors).toEqual(["Tag Author"]);
    expect(merged.series).toEqual([{ name: "Dungeon Crawler Carl", sequence: "8" }]);
  });

  it("fills a missing series number from the folder", () => {
    const merged = mergeItemMeta({
      path,
      tags: tags({ series: "Dungeon Crawler Carl" }),
      multiFile: false,
      fallbackTitle: "x",
    });
    expect(merged.series).toEqual([{ name: "Dungeon Crawler Carl", sequence: "8" }]);
    expect(merged.title).toBe("Butcher's Masquerade");
    expect(merged.authors).toEqual(["Matt Dinniman"]);
  });

  it("keeps locked fields over every source", () => {
    const merged = mergeItemMeta({
      path,
      metadataJson: { title: "JSON title", authors: ["J"] },
      multiFile: false,
      locked: { title: "Hand-edited", description: null },
      fallbackTitle: "x",
    });
    expect(merged.title).toBe("Hand-edited");
    expect(merged.description).toBeNull();
    expect(merged.authors).toEqual(["J"]);
  });

  it("takes translators and contributors from the .txt Author line", () => {
    const merged = mergeItemMeta({
      path: parseItemFolder("audiobooks/Cary Elwes/As You Wish/"),
      sidecarAuthorText: "Cary Elwes; Joe Layden; Rob Reiner - foreword",
      multiFile: true,
      fallbackTitle: "x",
    });
    expect(merged.authors).toEqual(["Cary Elwes", "Joe Layden"]);
    expect(merged.contributors).toEqual([{ name: "Rob Reiner", label: "foreword" }]);
  });

  it("combines text sidecars with the .txt file winning", () => {
    expect(combineTextSidecars({ title: "A" }, { title: "B", description: "d" })).toEqual({
      title: "A",
      description: "d",
    });
  });

  it("parses grouping tags", () => {
    expect(parseGrouping("The Expanse, Book 3")).toEqual({ name: "The Expanse", sequence: "3" });
    expect(parseGrouping("Fantasy")).toBeNull();
  });
});

describe("track order, titles and chapters", () => {
  it("follows an .m3u playlist", () => {
    const files = [file("b/Chapter Two.m4b", 10), file("b/Opening.m4b", 5), file("b/Chapter One.m4b", 10)];
    const order = orderFiles(files, [
      { file: "Opening.m4b" },
      { file: "Chapter One.m4b" },
      { file: "Chapter Two.m4b" },
    ]);
    expect(order.map((f) => f.key)).toEqual(["b/Opening.m4b", "b/Chapter One.m4b", "b/Chapter Two.m4b"]);
  });

  it("uses disc/track tags, then natural sort", () => {
    const tagged = [
      file("b/z.mp3", 1, { tags: tags({ trackNumber: 2 }) }),
      file("b/a.mp3", 1, { tags: tags({ trackNumber: 1, discNumber: 2 }) }),
      file("b/m.mp3", 1, { tags: tags({ trackNumber: 1 }) }),
    ];
    expect(orderFiles(tagged).map((f) => f.key)).toEqual(["b/m.mp3", "b/z.mp3", "b/a.mp3"]);
    const plain = [file("b/Part 10.mp3", 1), file("b/Part 2.mp3", 1), file("b/CD 1/Part 1.mp3", 1)];
    expect(orderFiles(plain).map((f) => f.key)).toEqual(["b/CD 1/Part 1.mp3", "b/Part 2.mp3", "b/Part 10.mp3"]);
  });

  it("titles parts from the playlist or file names, minus the book title", () => {
    const files = [file("b/Chapter One - The Time of Contempt - Andrzej Sapkowski.m4b", 10)];
    expect(trackTitles(files, "The Time of Contempt")).toEqual(["Chapter One"]);
    expect(trackTitles(files, "X", [{ file: files[0]!.key.slice(2), title: "Opening" }])).toEqual(["Opening"]);
  });

  it("builds one chapter per file for multi-file books", () => {
    const tracks = layoutTracks([file("a", 100), file("b", 50)], ["One", "Two"]);
    expect(tracks[1]!.startOffset).toBe(100);
    expect(buildChapters(tracks)).toEqual([
      { start: 0, end: 100, title: "One" },
      { start: 100, end: 150, title: "Two" },
    ]);
  });

  it("uses embedded chapters for single files and metadata.json above all", () => {
    const single = layoutTracks(
      [
        file("a", 100, {
          chapters: [
            { start: 0, end: null, title: "A" },
            { start: 40, end: null, title: "B" },
          ],
        }),
      ],
      ["x"],
    );
    expect(buildChapters(single)).toEqual([
      { start: 0, end: 40, title: "A" },
      { start: 40, end: 100, title: "B" },
    ]);
    expect(buildChapters(single, { chapters: [{ start: 0, end: 100, title: "Whole" }] })).toEqual([
      { start: 0, end: 100, title: "Whole" },
    ]);
  });

  it("normalizes chapters: drops out-of-range and duplicate starts, names blanks", () => {
    expect(
      normalizeChapters(
        [
          { start: 50, end: null, title: "" },
          { start: 0, end: 10, title: "Start" },
          { start: 0, end: 5, title: "Dup" },
          { start: 500, end: null, title: "Past end" },
        ],
        100,
      ),
    ).toEqual([
      { start: 0, end: 50, title: "Start" },
      { start: 50, end: 100, title: "Chapter 2" },
    ]);
  });

  it("picks the cover image", () => {
    expect(
      pickCoverImage([
        { key: "b/back.jpg", size: 10 },
        { key: "b/cover.jpg", size: 1 },
      ]),
    ).toBe("b/cover.jpg");
    expect(
      pickCoverImage([
        { key: "b/small.jpg", size: 10 },
        { key: "b/Author - Title.jpg", size: 99 },
      ]),
    ).toBe("b/Author - Title.jpg");
    expect(pickCoverImage([])).toBeNull();
  });
});

describe("text helpers", () => {
  it("decodes entities and builds sort keys", () => {
    expect(decodeEntities("&#169; 2001 &amp; &#x2014; &bogus;")).toBe("© 2001 & — &bogus;");
    expect(sortTitle("The Hobbit")).toBe("hobbit");
    expect(sortName("Andrzej Sapkowski")).toBe("Sapkowski, Andrzej");
    expect(sortName("Martin Luther King Jr.")).toBe("King Jr., Martin Luther");
    expect(sortName("Full Cast")).toBe("Cast, Full");
    expect(sortName("Homer")).toBe("Homer");
  });

  it("makes FTS queries safe", () => {
    expect(ftsQuery('project "hail')).toBe('"project"* "hail"*');
    expect(ftsQuery("O'Brien")).toBe('"O"* "Brien"*');
    expect(ftsQuery("  ***  ")).toBeNull();
  });
});

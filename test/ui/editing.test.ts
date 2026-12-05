/**
 * The metadata editor's logic: which fields a save sends (only changed ones,
 * so nothing else gets locked), chapter rows → chapters, history text, and
 * which fields a provider match ticks by default.
 */
import { describe, expect, it } from "vitest";
import type { ItemDetail, MatchCandidate } from "../../shared/schemas";
import { candidateText, defaultFields, sameLength } from "../../web/components/match-sheet";
import { buildPatch, historyValue, initialValues, rowsToChapters } from "../../web/pages/edit-item";

/** A book as the API returns it, with sensible defaults. */
function book(fields: Partial<ItemDetail> = {}): ItemDetail {
  return {
    id: "b1",
    libraryId: "books",
    mediaType: "book",
    title: "The Lantern Vault",
    subtitle: null,
    authors: [{ id: "p1", name: "Mira Okonkwo" }],
    narrators: [],
    series: [{ id: "s1", name: "Ember Archive", sequence: "2" }],
    genres: ["Mystery, Thriller & Suspense"],
    duration: 3600,
    coverUrl: null,
    addedAt: 0,
    status: "ready",
    progress: null,
    description: "A vault.",
    translators: [],
    publisher: null,
    publishedYear: null,
    publishedDate: null,
    language: null,
    isbn: null,
    asin: null,
    explicit: false,
    abridged: false,
    tags: [],
    size: 1,
    updatedAt: 0,
    lockedFields: [],
    statusDetail: null,
    folder: "audiobooks/Mira Okonkwo/Ember Archive/[02] The Lantern Vault/",
    tracks: [],
    chapters: [{ index: 0, start: 0, end: 3600, title: "Chapter 1" }],
    listenedSeconds: 0,
    ...fields,
  };
}

/** A provider result with sensible defaults. */
function candidate(fields: Partial<MatchCandidate> = {}): MatchCandidate {
  return {
    provider: "audible",
    id: "B0LANTERN2",
    title: "The Lantern Vault",
    subtitle: null,
    authors: ["Mira Okonkwo"],
    narrators: ["Theo Baines"],
    series: [{ name: "Ember Archive", sequence: "2" }],
    description: "From Audible.",
    publisher: "Quiet Harbor Audio",
    publishedYear: "2023",
    publishedDate: "2023-09-12",
    language: "English",
    isbn: null,
    asin: "B0LANTERN2",
    genres: ["Fantasy"],
    coverUrl: "https://m.media-amazon.com/x.jpg",
    duration: 3630,
    hasChapters: true,
    ...fields,
  };
}

describe("saving details", () => {
  it("sends nothing when nothing changed, even for names with commas", () => {
    const item = book();
    expect(buildPatch(item, initialValues(item))).toEqual({});
  });

  it("sends only the fields that changed", () => {
    const item = book();
    const v = initialValues(item);
    expect(
      buildPatch(item, {
        ...v,
        title: "  The Lantern Vault (Revised) ",
        narrators: ["Theo Baines"],
        seriesSequence: "2.5",
        publisher: "  ",
        language: "English",
        explicit: true,
      }),
    ).toEqual({
      title: "The Lantern Vault (Revised)",
      narrators: ["Theo Baines"],
      series: [{ name: "Ember Archive", sequence: "2.5" }],
      language: "English",
      explicit: true,
    });
  });

  it("removes the series when its name is cleared, keeping any others", () => {
    const item = book({
      series: [
        { id: "s1", name: "Ember Archive", sequence: "2" },
        { id: "s2", name: "Collected Vaults", sequence: null },
      ],
    });
    expect(buildPatch(item, { ...initialValues(item), seriesName: "" })).toEqual({
      series: [{ name: "Collected Vaults", sequence: null }],
    });
  });
});

describe("chapter rows", () => {
  it("turns start times into chapters that end where the next begins", () => {
    expect(
      rowsToChapters(
        [
          { start: "0:00", title: "One" },
          { start: "20:00", title: " Two " },
          { start: "0:45:00", title: "Three" },
        ],
        3600,
      ),
    ).toEqual({
      chapters: [
        { start: 0, end: 1200, title: "One" },
        { start: 1200, end: 2700, title: "Two" },
        { start: 2700, end: 3600, title: "Three" },
      ],
    });
  });

  it("explains what's wrong", () => {
    const err = (rows: Array<{ start: string; title: string }>) => {
      const r = rowsToChapters(rows, 3600);
      return "error" in r ? r.error : null;
    };
    expect(err([])).toMatch(/at least one/);
    expect(err([{ start: "1:00", title: "A" }])).toMatch(/start at 0:00/);
    expect(
      err([
        { start: "0", title: "A" },
        { start: "soon", title: "B" },
      ]),
    ).toMatch(/isn't a time/);
    expect(
      err([
        { start: "0", title: "A" },
        { start: "0", title: "B" },
      ]),
    ).toMatch(/after chapter 1/);
    expect(
      err([
        { start: "0", title: "A" },
        { start: "2:00:00", title: "B" },
      ]),
    ).toMatch(/after the book ends/);
    expect(err([{ start: "0", title: " " }])).toMatch(/needs a title/);
  });
});

describe("history text", () => {
  it("summarises stored values", () => {
    expect(historyValue("title", null)).toBe("empty");
    expect(historyValue("genres", [])).toBe("empty");
    expect(historyValue("genres", ["Mystery, Thriller & Suspense", "Fantasy"])).toBe(
      "Mystery, Thriller & Suspense · Fantasy",
    );
    expect(
      historyValue("series", [
        { name: "Ember Archive", sequence: "2" },
        { name: "Other", sequence: null },
      ]),
    ).toBe("Ember Archive #2 · Other");
    expect(historyValue("chapters", [{}, {}, {}])).toBe("3 chapters");
    expect(historyValue("explicit", true)).toBe("yes");
    expect(historyValue("cover", "audiobooks/x/cover.jpg")).toBe("new image");
    expect(historyValue("description", "x".repeat(200))).toHaveLength(80);
  });
});

describe("match defaults", () => {
  it("ticks what the book is missing, and chapters only for the same recording", () => {
    const picked = defaultFields(book(), candidate());
    expect([...picked].sort()).toEqual(
      ["asin", "chapters", "cover", "language", "narrators", "publishedDate", "publishedYear", "publisher"].sort(),
    );
    // Different length: no chapters.
    expect(defaultFields(book(), candidate({ duration: 5000 })).has("chapters")).toBe(false);
    // Already has real chapters: not replaced by default.
    const chaptered = book({
      chapters: [
        { index: 0, start: 0, end: 1800, title: "A" },
        { index: 1, start: 1800, end: 3600, title: "B" },
      ],
    });
    expect(defaultFields(chaptered, candidate()).has("chapters")).toBe(false);
  });

  it("compares lengths like the Worker", () => {
    expect(sameLength(3630, 3600)).toBe(true); // within a minute
    expect(sameLength(3700, 3600)).toBe(false);
    expect(sameLength(36_500, 36_000)).toBe(true); // within 2% of 10 hours
    expect(candidateText(candidate({ hasChapters: false }), "chapters")).toBe("");
  });
});

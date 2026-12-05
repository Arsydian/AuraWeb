/**
 * Metadata providers: response mapping, query building, error handling, and
 * the quick-match rules for choosing a candidate. All against recorded-shape
 * fixtures (test/fixtures/providers.ts); no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { audible, audibleCandidate, audnexusChapters } from "../../worker/metadata/providers/audible";
import { google, googleCandidate } from "../../worker/metadata/providers/google";
import { openLibrary, openLibraryCandidate } from "../../worker/metadata/providers/openlibrary";
import { itunes, itunesCandidate } from "../../worker/metadata/providers/itunes";
import { ProviderError, datePair, languageName } from "../../worker/metadata/providers/common";
import { isAllowedCoverUrl, providerContext } from "../../worker/metadata/providers";
import { pickBest, samePerson, titleScore } from "../../worker/metadata/quick-match";
import { matchPatch } from "../../worker/metadata/match";
import { htmlToText } from "../../worker/lib/text";
import {
  VAULT_ASIN,
  audibleProduct,
  googleVolume,
  itunesResult,
  mockProviders,
  openLibraryDoc,
  openLibraryWork,
} from "../fixtures/providers";

const ctx = () => ({ fetch: globalThis.fetch.bind(globalThis) });

afterEach(() => vi.restoreAllMocks());

describe("mapping", () => {
  it("maps an Audible product", () => {
    const c = audibleCandidate(audibleProduct);
    expect(c).toMatchObject({
      provider: "audible",
      id: VAULT_ASIN,
      title: "The Lantern Vault",
      subtitle: "Ember Archive, Book 2",
      authors: ["Mira Okonkwo"],
      narrators: ["Theo Baines"],
      series: [{ name: "Ember Archive", sequence: "2" }],
      description: "A vault that remembers.\n\nSecond paragraph & more.",
      publisher: "Quiet Harbor Audio",
      publishedDate: "2023-09-12",
      publishedYear: "2023",
      language: "English",
      asin: VAULT_ASIN,
      coverUrl: "https://m.media-amazon.com/images/I/vault._SL1024_.jpg",
      duration: 3600,
      hasChapters: true,
    });
    // Top two levels of each genre ladder, de-duplicated.
    expect(c.genres).toEqual(["Science Fiction & Fantasy", "Fantasy", "Science Fiction"]);
  });

  it("maps a Google Books volume", () => {
    const c = googleCandidate(googleVolume);
    expect(c).toMatchObject({
      id: "vAuLtId123",
      authors: ["Mira Okonkwo"],
      description: "A vault that remembers.",
      publishedDate: "2023-09",
      publishedYear: "2023",
      language: "English",
      isbn: "9781234567897",
      genres: ["Fiction", "Fantasy", "Epic"],
      coverUrl: "https://books.google.com/books/content?id=vAuLtId123&zoom=1",
    });
  });

  it("maps Open Library search results and works", () => {
    const c = openLibraryCandidate(openLibraryDoc, openLibraryWork);
    expect(c).toMatchObject({
      id: "OL123456W",
      publishedYear: "2023",
      language: "English",
      isbn: "9781234567897",
      description: "A vault that remembers.\nSecond line.",
      coverUrl: "https://covers.openlibrary.org/b/id/4242-L.jpg",
    });
    // List tags like "nyt:…" aren't genres.
    expect(c.genres).toEqual(["Fantasy fiction", "Vaults"]);
  });

  it("maps an Apple Books result", () => {
    const c = itunesCandidate(itunesResult);
    expect(c).toMatchObject({
      id: "987654321",
      title: "The Lantern Vault",
      authors: ["Mira Okonkwo"],
      description: "A vault that remembers.\n\nSecond paragraph.",
      publisher: "Quiet Harbor Audio",
      publishedDate: "2023-09-12",
      genres: ["Sci-Fi & Fantasy"],
      coverUrl: "https://is1-ssl.mzstatic.com/image/thumb/x/rm_image.jpg/1000x1000bb.jpg",
    });
  });

  it("normalizes dates and languages", () => {
    expect(datePair("2021-05-04T07:00:00Z")).toEqual({ publishedDate: "2021-05-04", publishedYear: "2021" });
    expect(datePair("2021")).toEqual({ publishedDate: null, publishedYear: "2021" });
    expect(datePair("circa 1999")).toEqual({ publishedDate: null, publishedYear: "1999" });
    expect(languageName("en")).toBe("English");
    expect(languageName("ger")).toBe("German");
    expect(languageName("english")).toBe("English");
    expect(languageName(null)).toBeNull();
  });

  it("turns description HTML into paragraphs of plain text", () => {
    expect(htmlToText("<p>One <b>bold</b>\n line.</p><p>Two&nbsp;&amp; three.</p><ul><li>a</li><li>b</li></ul>")).toBe(
      "One bold line.\n\nTwo & three.\n\n• a\n\n• b",
    );
    expect(htmlToText("Line<br/>break<script>alert(1)</script>")).toBe("Line\nbreak");
  });
});

describe("requests", () => {
  it("searches Audible by title and author, or fetches an ASIN directly", async () => {
    const spy = mockProviders();
    const list = await audible.search({ title: "The Lantern Vault", author: "Mira Okonkwo" }, ctx());
    expect(list.map((c) => c.id)).toEqual(["B0LANTERN9", VAULT_ASIN]);
    const url = new URL(String(spy.mock.calls[0]![0]));
    expect(url.searchParams.get("title")).toBe("The Lantern Vault");
    expect(url.searchParams.get("author")).toBe("Mira Okonkwo");
    expect(url.searchParams.get("response_groups")).toContain("series");

    const byAsin = await audible.search({ asin: VAULT_ASIN.toLowerCase() }, ctx());
    expect(byAsin.map((c) => c.id)).toEqual([VAULT_ASIN]);
    expect(await audible.get("not-an-asin", ctx())).toBeNull();
  });

  it("reads Audnexus chapters in seconds", async () => {
    mockProviders();
    const found = await audnexusChapters(VAULT_ASIN, ctx());
    expect(found?.runtime).toBe(3600);
    expect(found?.chapters).toEqual([
      { start: 0, end: 600, title: "Opening Credits" },
      { start: 600, end: 2400, title: "The Door" },
      { start: 2400, end: 3600, title: "The Key" },
    ]);
  });

  it("builds Google, Open Library and iTunes queries", async () => {
    const spy = mockProviders();
    await google.search({ title: "Vault", author: "Okonkwo" }, { ...ctx(), googleApiKey: "k123" });
    const g = new URL(String(spy.mock.calls.at(-1)![0]));
    expect(g.searchParams.get("q")).toBe("intitle:Vault inauthor:Okonkwo");
    expect(g.searchParams.get("key")).toBe("k123");

    await google.search({ isbn: "978-1-2345-6789-7" }, ctx());
    expect(new URL(String(spy.mock.calls.at(-1)![0])).searchParams.get("q")).toBe("isbn:9781234567897");

    const ol = await openLibrary.get("OL123456W", ctx());
    expect(ol?.description).toContain("remembers");

    const it = await itunes.search({ title: "The Lantern Vault", author: "Mira Okonkwo" }, ctx());
    expect(it[0]?.title).toBe("The Lantern Vault");
    expect(new URL(String(spy.mock.calls.at(-1)![0])).searchParams.get("media")).toBe("audiobook");
  });

  it("explains rate limits and outages", async () => {
    mockProviders({ googleapis: () => new Response("{}", { status: 429 }) });
    await expect(google.search({ title: "x" }, ctx())).rejects.toThrow(/GOOGLE_BOOKS_API_KEY/);
    vi.restoreAllMocks();
    mockProviders({ "api.audible.com": () => new Response("oops", { status: 503 }) });
    const err = await audible.search({ title: "x" }, ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(503);
  });

  it("calls the real fetch the way workerd needs", async () => {
    // Storing the global fetch on an object and calling it as ctx.fetch()
    // throws "Illegal invocation" in workerd; mocks never notice. An aborted
    // signal ends each call before any network use, after that check.
    const attempt = (ctx: Pick<typeof globalThis, "fetch">) =>
      Promise.resolve()
        .then(() => ctx.fetch("https://example.com/", { signal: AbortSignal.abort() }))
        .then(
          () => "answered",
          (err: unknown) => String(err),
        );

    // The naive pattern fails here, so this test would catch it coming back.
    expect(await attempt({ fetch: globalThis.fetch })).toMatch(/Illegal invocation/);
    const outcome = await attempt(providerContext({}));
    expect(outcome).not.toMatch(/Illegal invocation/);
    expect(outcome).toMatch(/abort/i);
  });

  it("only downloads covers from provider image hosts", () => {
    expect(isAllowedCoverUrl("https://m.media-amazon.com/images/I/x.jpg")).toBe(true);
    expect(isAllowedCoverUrl("https://is4-ssl.mzstatic.com/image/x.jpg")).toBe(true);
    expect(isAllowedCoverUrl("http://m.media-amazon.com/images/I/x.jpg")).toBe(false);
    expect(isAllowedCoverUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isAllowedCoverUrl("https://m.media-amazon.com.evil.example/x.jpg")).toBe(false);
  });
});

describe("choosing a match", () => {
  const book = { title: "The Lantern Vault", authors: ["Mira Okonkwo"], duration: 3600, asin: null };

  it("scores titles and names", () => {
    expect(titleScore("The Lantern Vault", "Lantern Vault")).toBe(0.95);
    expect(titleScore("Dune", "Dune: Book One")).toBe(0.85);
    expect(titleScore("The Butcher's Masquerade", "The Butchers Masquerade (Unabridged)")).toBe(1);
    expect(titleScore("Dune", "Dune Messiah")).toBe(0.85);
    expect(titleScore("Dune", "Children of Dune")).toBe(0);
    expect(samePerson("J.R.R. Tolkien", "J. R. R. Tolkien")).toBe(true);
    expect(samePerson("Mira Okonkwo", "M. Okonkwo")).toBe(true);
    expect(samePerson("Mira Okonkwo", "Ada Okonkwo")).toBe(false);
  });

  it("prefers the edition whose runtime matches and skips other editions", () => {
    const candidates = [
      audibleCandidate({ ...audibleProduct, asin: "B0LANTERN9", runtime_length_min: 20 }),
      audibleCandidate(audibleProduct),
    ];
    expect(pickBest(book, candidates)?.id).toBe(VAULT_ASIN);
  });

  it("needs a matching author", () => {
    const other = audibleCandidate({ ...audibleProduct, authors: [{ name: "Someone Else" }] });
    expect(pickBest(book, [other])).toBeNull();
    // Books with no author on file only need the title.
    expect(pickBest({ ...book, authors: [] }, [other])?.id).toBe(VAULT_ASIN);
  });

  it("trusts a matching ASIN over everything else", () => {
    const renamed = audibleCandidate({ ...audibleProduct, title: "Completely Different" });
    expect(pickBest({ ...book, asin: VAULT_ASIN.toLowerCase() }, [renamed])?.id).toBe(VAULT_ASIN);
  });

  it("copies only chosen, non-empty fields from a match", () => {
    const c = { ...audibleCandidate(audibleProduct), publisher: null };
    expect(matchPatch(c, ["title", "publisher", "narrators", "cover", "chapters"])).toEqual({
      title: "The Lantern Vault",
      narrators: ["Theo Baines"],
    });
  });
});

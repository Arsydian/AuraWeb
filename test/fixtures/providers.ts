/**
 * Recorded-shape responses from the metadata providers, for an invented book
 * ("The Lantern Vault" by Mira Okonkwo). The structure mirrors what each API
 * really returns (checked against live responses); the content is made up.
 *
 * mockProviders() routes fetch() to these so tests never touch the network.
 */
import { vi } from "vitest";

/** A valid-looking ASIN: B0 + 8 letters or digits. */
export const VAULT_ASIN = "B0LANTERN2";

/** Audible catalog product (response_groups as in providers/audible.ts). */
export const audibleProduct = {
  asin: VAULT_ASIN,
  title: "The Lantern Vault",
  subtitle: "Ember Archive, Book 2",
  authors: [{ asin: "B000AUTH01", name: "Mira Okonkwo" }],
  narrators: [{ name: "Theo Baines" }],
  series: [{ asin: "B0SERIES01", sequence: "2", title: "Ember Archive", url: "/pd/x" }],
  publisher_name: "Quiet Harbor Audio",
  publisher_summary: "<p><b>A vault that remembers.</b></p> <p>Second paragraph &amp; more.</p>",
  release_date: "2023-09-12",
  language: "english",
  runtime_length_min: 60,
  format_type: "unabridged",
  product_images: {
    "500": "https://m.media-amazon.com/images/I/vault._SL500_.jpg",
    "1024": "https://m.media-amazon.com/images/I/vault._SL1024_.jpg",
  },
  category_ladders: [
    {
      root: "Genres",
      ladder: [
        { id: "1", name: "Science Fiction & Fantasy" },
        { id: "2", name: "Fantasy" },
        { id: "3", name: "Epic" },
      ],
    },
    {
      root: "Genres",
      ladder: [
        { id: "1", name: "Science Fiction & Fantasy" },
        { id: "4", name: "Science Fiction" },
      ],
    },
  ],
};

/** A second, different edition (dramatized, much shorter). */
export const audibleDramatized = {
  ...audibleProduct,
  asin: "B0LANTERN9",
  title: "The Lantern Vault (Dramatized Adaptation)",
  runtime_length_min: 20,
};

/** Audnexus chapters for VAULT_ASIN: a 60-minute book in three chapters. */
export const audnexusChapters = {
  asin: VAULT_ASIN,
  brandIntroDurationMs: 2000,
  brandOutroDurationMs: 3000,
  chapters: [
    { lengthMs: 600_000, startOffsetMs: 0, startOffsetSec: 0, title: "Opening Credits" },
    { lengthMs: 1_800_000, startOffsetMs: 600_000, startOffsetSec: 600, title: "The Door" },
    { lengthMs: 1_200_000, startOffsetMs: 2_400_000, startOffsetSec: 2400, title: "The Key" },
  ],
  isAccurate: true,
  region: "us",
  runtimeLengthMs: 3_600_000,
  runtimeLengthSec: 3600,
};

/** Google Books volume. */
export const googleVolume = {
  id: "vAuLtId123",
  volumeInfo: {
    title: "The Lantern Vault",
    authors: ["Mira Okonkwo"],
    publisher: "Quiet Harbor",
    publishedDate: "2023-09",
    description: "A vault that <i>remembers</i>.",
    industryIdentifiers: [
      { type: "ISBN_10", identifier: "1234567890" },
      { type: "ISBN_13", identifier: "9781234567897" },
    ],
    categories: ["Fiction / Fantasy / Epic"],
    imageLinks: { thumbnail: "http://books.google.com/books/content?id=vAuLtId123&zoom=1&edge=curl" },
    language: "en",
  },
};

/** Open Library search doc and work record. */
export const openLibraryDoc = {
  key: "/works/OL123456W",
  title: "The Lantern Vault",
  author_name: ["Mira Okonkwo"],
  first_publish_year: 2023,
  publisher: ["Quiet Harbor"],
  isbn: ["1234567890", "9781234567897"],
  cover_i: 4242,
  language: ["fre", "eng"],
  subject: ["Fantasy fiction", "nyt:hardcover-fiction=2023-10-01", "Vaults"],
};
export const openLibraryWork = {
  title: "The Lantern Vault",
  description: { type: "/type/text", value: "A vault that remembers.\r\nSecond line." },
  covers: [4242],
};

/** iTunes audiobook result. */
export const itunesResult = {
  wrapperType: "audiobook",
  collectionId: 987654321,
  collectionName: "The Lantern Vault (Unabridged)",
  artistName: "Mira Okonkwo",
  description: "A vault that remembers.<br /><br />Second paragraph.",
  primaryGenreName: "Sci-Fi & Fantasy",
  releaseDate: "2023-09-12T07:00:00Z",
  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/x/rm_image.jpg/100x100bb.jpg",
  copyright: "© 2023 Quiet Harbor Audio",
};

/** A JPEG big enough to pass the cover download's "not a placeholder" check. */
export const COVER_JPEG = (() => {
  const bytes = new Uint8Array(4096);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
})();

/** JSON response helper. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/**
 * Route fetch() to the fixtures. Returns the spy so tests can inspect calls;
 * unknown URLs answer 404. `overrides` lets a test change one answer.
 */
export function mockProviders(overrides: Record<string, () => Response> = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    for (const [needle, respond] of Object.entries(overrides)) if (url.includes(needle)) return respond();
    if (url.includes("api.audible.com/1.0/catalog/products/")) {
      return url.includes(VAULT_ASIN) ? json({ product: audibleProduct }) : json({ message: "not found" }, 404);
    }
    if (url.includes("api.audible.com/1.0/catalog/products")) {
      return json({ products: [audibleDramatized, audibleProduct], total_results: 2 });
    }
    if (url.includes("api.audnex.us/books/")) return json(audnexusChapters);
    if (url.includes("googleapis.com/books/v1/volumes/")) return json(googleVolume);
    if (url.includes("googleapis.com/books/v1/volumes")) return json({ items: [googleVolume] });
    if (url.includes("openlibrary.org/search.json")) return json({ docs: [openLibraryDoc] });
    if (url.includes("openlibrary.org/works/")) return json(openLibraryWork);
    if (url.includes("itunes.apple.com")) return json({ resultCount: 1, results: [itunesResult] });
    if (url.includes("m.media-amazon.com") || url.includes("mzstatic.com") || url.includes("covers.openlibrary")) {
      return new Response(COVER_JPEG, { headers: { "Content-Type": "image/jpeg" } });
    }
    return new Response("not found", { status: 404 });
  });
}

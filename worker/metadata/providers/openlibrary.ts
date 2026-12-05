/**
 * Open Library: free, keyless book data from the Internet Archive. Strongest
 * for older and public-domain books. Search results carry authors, years,
 * publishers, ISBNs and covers; the description lives on the work record, so
 * get() reads both.
 */
import type { MatchCandidate } from "../../../shared/schemas";
import {
  type Provider,
  type ProviderContext,
  type SearchQuery,
  cleanIsbn,
  emptyCandidate,
  fetchJson,
  languageName,
  text,
  uniqueNames,
} from "./common";

const FIELDS = "key,title,subtitle,author_name,first_publish_year,publisher,isbn,cover_i,language,subject";

/** One search.json result (the fields requested). */
export interface OpenLibraryDoc {
  key: string;
  title?: string;
  subtitle?: string;
  author_name?: string[];
  first_publish_year?: number;
  publisher?: string[];
  isbn?: string[];
  cover_i?: number;
  language?: string[];
  subject?: string[];
}

/** A work record (/works/OL…W.json), the fields used. */
export interface OpenLibraryWork {
  title?: string;
  description?: string | { value?: string };
  covers?: number[];
}

/** "OL21745884W" from "/works/OL21745884W". */
function workId(key: string): string {
  return key.replace(/^\/works\//, "");
}

/** Subjects that read like genres: no "nyt:…" list tags or long phrases. */
function genresOf(subjects: string[] | undefined): string[] {
  return uniqueNames((subjects ?? []).filter((s) => !s.includes(":") && s.length <= 40 && !/\d{4}/.test(s))).slice(
    0,
    6,
  );
}

/** Map a search result to a candidate. */
export function openLibraryCandidate(doc: OpenLibraryDoc, work?: OpenLibraryWork | null): MatchCandidate {
  const languages = doc.language ?? [];
  const isbns = (doc.isbn ?? []).map((i) => cleanIsbn(i)).filter((i): i is string => !!i);
  const coverId = doc.cover_i ?? work?.covers?.find((c) => c > 0);
  const description = typeof work?.description === "string" ? work.description : work?.description?.value;
  return {
    ...emptyCandidate("openlibrary", workId(doc.key), text(doc.title) ?? text(work?.title) ?? workId(doc.key)),
    subtitle: text(doc.subtitle),
    authors: uniqueNames(doc.author_name ?? []),
    description: text(description) ? description!.replace(/\r\n?/g, "\n").trim() : null,
    publisher: text(doc.publisher?.[0]),
    publishedYear: doc.first_publish_year ? String(doc.first_publish_year) : null,
    // English when the work has an English edition, else its first language.
    language: languageName(languages.includes("eng") ? "eng" : languages[0]),
    // Prefer ISBN-13.
    isbn: isbns.find((i) => i.length === 13) ?? isbns[0] ?? null,
    genres: genresOf(doc.subject),
    coverUrl: coverId ? `https://covers.openlibrary.org/b/id/${coverId}-L.jpg` : null,
  };
}

export const openLibrary: Provider = {
  id: "openlibrary",

  async search(query: SearchQuery, ctx: ProviderContext) {
    const params = new URLSearchParams({ limit: "10", fields: FIELDS });
    const isbn = cleanIsbn(query.isbn);
    if (isbn) params.set("isbn", isbn);
    else {
      if (!query.title && !query.author) return [];
      if (query.title) params.set("title", query.title);
      if (query.author) params.set("author", query.author);
    }
    const data = await fetchJson<{ docs?: OpenLibraryDoc[] }>(
      ctx,
      "openlibrary",
      `https://openlibrary.org/search.json?${params}`,
    );
    return (data?.docs ?? []).filter((d) => d.key && d.title).map((d) => openLibraryCandidate(d));
  },

  async get(id: string, ctx: ProviderContext) {
    if (!/^OL\d+W$/.test(id)) return null;
    const params = new URLSearchParams({ q: `key:/works/${id}`, limit: "1", fields: FIELDS });
    const [search, work] = await Promise.all([
      fetchJson<{ docs?: OpenLibraryDoc[] }>(ctx, "openlibrary", `https://openlibrary.org/search.json?${params}`),
      fetchJson<OpenLibraryWork>(ctx, "openlibrary", `https://openlibrary.org/works/${id}.json`),
    ]);
    const doc = search?.docs?.[0];
    if (!doc && !work) return null;
    return openLibraryCandidate(doc ?? { key: `/works/${id}`, title: work?.title }, work);
  },
};

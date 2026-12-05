/**
 * Google Books: good descriptions, ISBNs and publishers for print editions
 * (no narrators or runtimes). The keyless quota is shared by everyone calling
 * from Cloudflare's addresses and is often used up, so a GOOGLE_BOOKS_API_KEY
 * secret is recommended (free, docs/deployment.md).
 */
import type { MatchCandidate } from "../../../shared/schemas";
import { htmlToText } from "../../lib/text";
import {
  type Provider,
  type ProviderContext,
  type SearchQuery,
  cleanIsbn,
  datePair,
  emptyCandidate,
  fetchJson,
  languageName,
  text,
  uniqueNames,
} from "./common";

const API = "https://www.googleapis.com/books/v1/volumes";

/** The fields of a Google Books volume this provider reads. */
export interface GoogleVolume {
  id: string;
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
    description?: string;
    industryIdentifiers?: Array<{ type?: string; identifier?: string }>;
    categories?: string[];
    imageLinks?: Record<string, string>;
    language?: string;
  };
}

/** Largest cover Google offers, over https, without the page-curl effect. */
function coverOf(links: Record<string, string> | undefined): string | null {
  if (!links) return null;
  const url = links.extraLarge ?? links.large ?? links.medium ?? links.small ?? links.thumbnail;
  return url ? url.replace(/^http:/, "https:").replace(/&edge=curl/g, "") : null;
}

/** Map a volume to a candidate. */
export function googleCandidate(v: GoogleVolume): MatchCandidate {
  const info = v.volumeInfo ?? {};
  const ids = info.industryIdentifiers ?? [];
  const isbn =
    cleanIsbn(ids.find((i) => i.type === "ISBN_13")?.identifier) ??
    cleanIsbn(ids.find((i) => i.type === "ISBN_10")?.identifier);
  return {
    ...emptyCandidate("google", v.id, text(info.title) ?? v.id),
    subtitle: text(info.subtitle),
    authors: uniqueNames(info.authors ?? []),
    description: info.description ? htmlToText(info.description) || null : null,
    publisher: text(info.publisher),
    ...datePair(info.publishedDate),
    language: languageName(info.language),
    isbn,
    // "Fiction / Science Fiction / Space Opera" → each level is a genre.
    genres: uniqueNames((info.categories ?? []).flatMap((c) => c.split("/"))).slice(0, 6),
    coverUrl: coverOf(info.imageLinks),
  };
}

/** Append the API key when there is one. */
function withKey(url: string, ctx: ProviderContext): string {
  return ctx.googleApiKey ? `${url}${url.includes("?") ? "&" : "?"}key=${encodeURIComponent(ctx.googleApiKey)}` : url;
}

export const google: Provider = {
  id: "google",

  async search(query: SearchQuery, ctx: ProviderContext) {
    const isbn = cleanIsbn(query.isbn);
    const terms = isbn
      ? [`isbn:${isbn}`]
      : [query.title && `intitle:${query.title}`, query.author && `inauthor:${query.author}`].filter(Boolean);
    if (terms.length === 0) return [];
    const params = new URLSearchParams({ q: terms.join(" "), maxResults: "10", printType: "books" });
    const data = await fetchJson<{ items?: GoogleVolume[] }>(ctx, "google", withKey(`${API}?${params}`, ctx));
    return (data?.items ?? []).filter((v) => v.id && v.volumeInfo?.title).map(googleCandidate);
  },

  async get(id: string, ctx: ProviderContext) {
    if (!/^[\w-]{4,40}$/.test(id)) return null;
    const data = await fetchJson<GoogleVolume>(ctx, "google", withKey(`${API}/${encodeURIComponent(id)}`, ctx));
    return data?.volumeInfo?.title ? googleCandidate(data) : null;
  },
};

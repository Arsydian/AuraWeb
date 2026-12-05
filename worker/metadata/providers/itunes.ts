/**
 * Apple Books (the iTunes Search API): audiobook editions with good cover art
 * and descriptions. No narrators, series or runtimes.
 */
import type { MatchCandidate } from "../../../shared/schemas";
import { htmlToText } from "../../lib/text";
import {
  type Provider,
  type ProviderContext,
  type SearchQuery,
  datePair,
  emptyCandidate,
  fetchJson,
  stripEdition,
  text,
} from "./common";

/** One audiobook result (the fields used). */
export interface ItunesAudiobook {
  collectionId: number;
  collectionName?: string;
  artistName?: string;
  description?: string;
  primaryGenreName?: string;
  releaseDate?: string;
  artworkUrl100?: string;
  copyright?: string;
}

/** Map a result to a candidate. */
export function itunesCandidate(r: ItunesAudiobook): MatchCandidate {
  const title = stripEdition(text(r.collectionName) ?? String(r.collectionId));
  // "© 2021 Audible Studios" → "Audible Studios"
  const publisher = text(r.copyright?.replace(/^(©|\(c\)|℗)?\s*\d{4}\s*/i, ""));
  return {
    ...emptyCandidate("itunes", String(r.collectionId), title),
    authors: text(r.artistName) ? [text(r.artistName)!] : [],
    description: r.description ? htmlToText(r.description) || null : null,
    publisher,
    ...datePair(r.releaseDate),
    genres: text(r.primaryGenreName) ? [text(r.primaryGenreName)!] : [],
    // Artwork URLs end in "/100x100bb.jpg"; the same path serves larger sizes.
    coverUrl: r.artworkUrl100 ? r.artworkUrl100.replace(/\/\d+x\d+bb\./, "/1000x1000bb.") : null,
  };
}

export const itunes: Provider = {
  id: "itunes",

  async search(query: SearchQuery, ctx: ProviderContext) {
    const term = [query.title, query.author].filter(Boolean).join(" ").trim();
    if (!term) return [];
    const params = new URLSearchParams({ term, media: "audiobook", entity: "audiobook", limit: "10", country: "US" });
    const data = await fetchJson<{ results?: ItunesAudiobook[] }>(
      ctx,
      "itunes",
      `https://itunes.apple.com/search?${params}`,
    );
    return (data?.results ?? []).filter((r) => r.collectionId && r.collectionName).map(itunesCandidate);
  },

  async get(id: string, ctx: ProviderContext) {
    if (!/^\d{1,15}$/.test(id)) return null;
    const params = new URLSearchParams({ id, entity: "audiobook", country: "US" });
    const data = await fetchJson<{ results?: ItunesAudiobook[] }>(
      ctx,
      "itunes",
      `https://itunes.apple.com/lookup?${params}`,
    );
    const hit = (data?.results ?? []).find((r) => String(r.collectionId) === id && r.collectionName);
    return hit ? itunesCandidate(hit) : null;
  },
};

/**
 * Audible: the best source for audiobooks (narrators, series and runtime of
 * the audio edition), through Audible's public catalog API — the same API the
 * Audible website's search uses, so no account or key is needed. Chapter
 * timings come from Audnexus (api.audnex.us), a community service that
 * mirrors Audible's chapter data; Audiobookshelf uses it the same way.
 *
 * Region: audible.com (US store). Most English titles are there.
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
  isAsin,
  languageName,
  text,
  uniqueNames,
} from "./common";

const API = "https://api.audible.com/1.0/catalog/products";
const RESPONSE_GROUPS = "contributors,media,product_attrs,product_desc,product_extended_attrs,series,category_ladders";
const PARAMS = `response_groups=${RESPONSE_GROUPS}&image_sizes=500,1024`;

/** The fields of an Audible catalog product this provider reads. */
export interface AudibleProduct {
  asin: string;
  title?: string;
  subtitle?: string;
  authors?: Array<{ name?: string }>;
  narrators?: Array<{ name?: string }>;
  series?: Array<{ title?: string; sequence?: string }>;
  publisher_name?: string;
  publisher_summary?: string;
  merchandising_summary?: string;
  release_date?: string;
  issue_date?: string;
  language?: string;
  runtime_length_min?: number;
  product_images?: Record<string, string>;
  category_ladders?: Array<{ root?: string; ladder?: Array<{ name?: string }> }>;
}

/**
 * Genres from Audible's category ladders ("Science Fiction & Fantasy" →
 * "Science Fiction" → "Adventure"): the top two levels of each genre ladder,
 * which read like genres; deeper levels are too specific to browse by.
 */
function genresOf(p: AudibleProduct): string[] {
  const names: string[] = [];
  for (const ladder of p.category_ladders ?? []) {
    if (ladder.root && ladder.root !== "Genres") continue;
    for (const step of (ladder.ladder ?? []).slice(0, 2)) if (step.name) names.push(step.name);
  }
  return uniqueNames(names).slice(0, 6);
}

/** Map an Audible product to a candidate. */
export function audibleCandidate(p: AudibleProduct): MatchCandidate {
  const c = emptyCandidate("audible", p.asin, text(p.title) ?? p.asin);
  const summary = p.publisher_summary ?? p.merchandising_summary;
  return {
    ...c,
    subtitle: text(p.subtitle),
    authors: uniqueNames((p.authors ?? []).map((a) => a.name)),
    narrators: uniqueNames((p.narrators ?? []).map((n) => n.name)),
    series: (p.series ?? [])
      .filter((s) => text(s.title))
      .map((s) => ({ name: text(s.title)!, sequence: text(s.sequence) })),
    description: summary ? htmlToText(summary) || null : null,
    publisher: text(p.publisher_name),
    ...datePair(p.release_date ?? p.issue_date),
    language: languageName(p.language),
    asin: p.asin,
    genres: genresOf(p),
    coverUrl: p.product_images?.["1024"] ?? p.product_images?.["500"] ?? null,
    duration: typeof p.runtime_length_min === "number" ? p.runtime_length_min * 60 : null,
    // Audnexus has chapters for nearly every Audible title; the apply step
    // reports it if this one is missing.
    hasChapters: true,
  };
}

export const audible: Provider = {
  id: "audible",

  async search(query: SearchQuery, ctx: ProviderContext) {
    if (isAsin(query.asin)) {
      const one = await audible.get(query.asin.toUpperCase(), ctx);
      if (one) return [one];
    }
    if (!query.title && !query.author) return [];
    const params = new URLSearchParams({ num_results: "10", products_sort_by: "Relevance" });
    if (query.title) params.set("title", query.title);
    if (query.author) params.set("author", query.author);
    const data = await fetchJson<{ products?: AudibleProduct[] }>(ctx, "audible", `${API}?${params}&${PARAMS}`);
    return (data?.products ?? []).filter((p) => p.asin && p.title).map(audibleCandidate);
  },

  async get(id: string, ctx: ProviderContext) {
    if (!isAsin(id)) return null;
    const data = await fetchJson<{ product?: AudibleProduct }>(
      ctx,
      "audible",
      `${API}/${encodeURIComponent(id.toUpperCase())}?${PARAMS}`,
    );
    return data?.product?.title ? audibleCandidate(data.product) : null;
  },
};

/** Audnexus chapter response (the fields used). */
export interface AudnexusChapters {
  runtimeLengthSec?: number;
  isAccurate?: boolean;
  chapters?: Array<{ startOffsetMs?: number; lengthMs?: number; title?: string }>;
}

/**
 * Chapter timings for an ASIN from Audnexus, in seconds, or null when
 * Audnexus doesn't know the book.
 */
export async function audnexusChapters(
  asin: string,
  ctx: ProviderContext,
): Promise<{ runtime: number; chapters: Array<{ start: number; end: number; title: string }> } | null> {
  if (!isAsin(asin)) return null;
  const data = await fetchJson<AudnexusChapters>(
    ctx,
    "audible",
    `https://api.audnex.us/books/${encodeURIComponent(asin.toUpperCase())}/chapters`,
  );
  const list = (data?.chapters ?? []).filter((c) => typeof c.startOffsetMs === "number");
  if (!data || list.length === 0) return null;
  return {
    runtime: data.runtimeLengthSec ?? 0,
    chapters: list.map((c, i) => ({
      start: c.startOffsetMs! / 1000,
      end: (c.startOffsetMs! + (c.lengthMs ?? 0)) / 1000,
      title: text(c.title) ?? `Chapter ${i + 1}`,
    })),
  };
}

/**
 * Combine every metadata source for one book into the values the catalog
 * stores. Precedence, highest first:
 *
 *   1. locked fields   — values an editor set by hand (kept from D1)
 *   2. metadata.json   — ABS / ReadFree / AuraWeb's own write-back
 *   3. sidecar text    — "<Author> - <Title>.txt", desc.txt, reader.txt
 *   4. embedded tags   — from the audio files (see probe.ts)
 *   5. folder path     — Author/Series/[NN] Title (see path-rules.ts)
 *
 * Lists (authors, narrators, genres, series…) are taken whole from the highest
 * source that has any, never mixed, so a book can't end up with one author
 * from the tags and another from the folder name.
 */
import type { PathInfo, PathPerson } from "./path-rules";
import { parseAuthorFolder } from "./path-rules";
import type { ProbeTags } from "./probe/probe";
import { splitNames } from "./probe/probe";
import { type SidecarMeta, cleanGenres } from "./sidecars";
import { decodeEntities, squish } from "../lib/text";

/** Fields an editor can change and lock; matches MetadataPatch in shared/schemas.ts. */
export const EDITABLE_FIELDS = [
  "title",
  "subtitle",
  "description",
  "authors",
  "narrators",
  "translators",
  "series",
  "genres",
  "tags",
  "publisher",
  "publishedYear",
  "publishedDate",
  "language",
  "isbn",
  "asin",
  "explicit",
  "abridged",
  "chapters",
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

/** Final catalog metadata for an item (everything except tracks and chapters). */
export interface ItemMeta {
  title: string;
  subtitle: string | null;
  description: string | null;
  authors: string[];
  narrators: string[];
  translators: string[];
  /** Other credited people ("foreword", "introductions"), from folder names. */
  contributors: Array<{ name: string; label: string | null }>;
  series: Array<{ name: string; sequence: string | null }>;
  genres: string[];
  tags: string[];
  publisher: string | null;
  publishedYear: string | null;
  publishedDate: string | null;
  language: string | null;
  isbn: string | null;
  asin: string | null;
  explicit: boolean;
  abridged: boolean;
}

/** Everything the merge step can draw from. */
export interface MergeSources {
  path: PathInfo;
  metadataJson?: SidecarMeta;
  /** Parsed "<Author> - <Title>.txt" plus desc.txt / reader.txt, already combined. */
  sidecarText?: SidecarMeta;
  /** Raw "Author:" value from the .txt file (same syntax as author folders). */
  sidecarAuthorText?: string;
  /** Tags from the first audio file, plus album/total info. */
  tags?: ProbeTags;
  /** True when the book is several audio files (track titles aren't the book title). */
  multiFile: boolean;
  /** Current values of locked fields (from D1), keyed by field name. */
  locked?: Partial<ItemMeta>;
  /** Fallback title when nothing else names the book (usually the folder name). */
  fallbackTitle: string;
}

// ─── Tag interpretation ──────────────────────────────────────────────────────

/** Clean a tag value: decode entities, collapse whitespace. */
function clean(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const t = squish(decodeEntities(value));
  return t || undefined;
}

/** Clean every value of a list and drop empties and duplicates. */
function cleanList(values: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values ?? []) {
    const t = clean(v);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

/** "Title (Unabridged)" → "Title". Retail tags often carry this suffix. */
function stripEditionSuffix(title: string): string {
  return title.replace(/\s*[([](un)?abridged[)\]]\s*$/i, "").trim();
}

/**
 * Parse "Series #8", "Series, Book 8" or "Series 8" from a grouping tag.
 * Returns null for groupings that don't look like a series reference.
 */
export function parseGrouping(grouping: string): { name: string; sequence: string | null } | null {
  const g = clean(grouping);
  if (!g) return null;
  const m =
    /^(.*?)\s*(?:#|,\s*book\s+|\s+book\s+|,\s*vol(?:ume)?\.?\s*)([\d.]+)\s*$/i.exec(g) ?? /^(.*?)\s+([\d.]+)$/.exec(g);
  if (m && m[1]!.trim()) return { name: m[1]!.trim(), sequence: String(Number(m[2]!)) };
  return null;
}

/**
 * What the embedded tags say about the book, in SidecarMeta form so it can
 * take part in the same precedence chain as the other sources.
 *
 * Audiobook tagging conventions handled here:
 * - album is the book title; on multi-file books the title tag is the part
 *   title, so it's ignored.
 * - composer is the narrator on most retail m4b files, unless an explicit
 *   narrator tag exists.
 * - artist may hold a whole cast list on dramatized recordings; album artist
 *   is preferred.
 * - "Series #N" in the grouping tag stands in for missing series tags.
 */
export function metaFromTags(tags: ProbeTags, multiFile: boolean): SidecarMeta {
  const title = clean(tags.album) ?? (multiFile ? undefined : clean(tags.title));
  const authorsRaw = tags.albumArtists.length ? tags.albumArtists : tags.artists;
  const authors = cleanList(authorsRaw.flatMap((a) => splitNames(a)));
  const narrators = cleanList((tags.narrators.length ? tags.narrators : tags.composers).flatMap((n) => splitNames(n)));

  let series: SidecarMeta["series"];
  if (tags.series) {
    series = [{ name: clean(tags.series)!, sequence: clean(tags.seriesPart) ?? null }];
  } else if (tags.grouping) {
    const parsed = parseGrouping(tags.grouping);
    if (parsed) series = [parsed];
  }

  const description = clean(tags.description) ?? longComment(tags.comment);
  return {
    title: title ? stripEditionSuffix(title) : undefined,
    subtitle: clean(tags.subtitle),
    authors: authors.length ? authors : undefined,
    narrators: narrators.length ? narrators : undefined,
    series,
    genres: tags.genres.length ? cleanGenres(cleanList(tags.genres)) : undefined,
    publishedYear: tags.year,
    publishedDate: clean(tags.date),
    publisher: clean(tags.publisher),
    description,
    language: clean(tags.language),
    asin: clean(tags.asin),
    isbn: clean(tags.isbn),
  };
}

/** Comments are often junk ("Ripped by…"); only treat long ones as descriptions. */
function longComment(comment: string | undefined): string | undefined {
  const c = clean(comment);
  return c && c.length >= 80 ? c : undefined;
}

// ─── The merge ───────────────────────────────────────────────────────────────

/** First defined value. */
function pick<T>(...values: Array<T | undefined>): T | undefined {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

/** First non-empty list. */
function pickList<T>(...lists: Array<T[] | undefined>): T[] | undefined {
  for (const l of lists) if (l && l.length > 0) return l;
  return undefined;
}

/** People of one role from path-style person lists. */
function namesWithRole(people: PathPerson[], role: PathPerson["role"]): string[] | undefined {
  const names = people.filter((p) => p.role === role).map((p) => p.name);
  return names.length ? names : undefined;
}

/**
 * Merge all sources into final item metadata.
 * @returns merged values; never throws
 */
export function mergeItemMeta(src: MergeSources): ItemMeta {
  const json = src.metadataJson ?? {};
  const txt = src.sidecarText ?? {};
  const tagMeta = src.tags ? metaFromTags(src.tags, src.multiFile) : {};
  const locked = src.locked ?? {};
  // The .txt Author line uses folder syntax ("A; B - Translator").
  const txtPeople = src.sidecarAuthorText ? parseAuthorFolder(src.sidecarAuthorText) : [];
  const pathPeople = src.path.people;

  /** Scalar field: locked > json > txt > tags (> path where it has one). */
  const scalar = <K extends keyof SidecarMeta>(key: K): SidecarMeta[K] | undefined =>
    pick(json[key], txt[key], tagMeta[key]);

  const title = locked.title ?? pick(json.title, txt.title, tagMeta.title, src.path.title) ?? src.fallbackTitle;

  const authors =
    locked.authors ??
    pickList(json.authors, namesWithRole(txtPeople, "author"), tagMeta.authors, namesWithRole(pathPeople, "author")) ??
    [];
  const narrators =
    locked.narrators ??
    pickList(
      json.narrators,
      txt.narrators,
      namesWithRole(txtPeople, "narrator"),
      tagMeta.narrators,
      namesWithRole(pathPeople, "narrator"),
    ) ??
    [];
  const translators =
    locked.translators ??
    pickList(json.translators, namesWithRole(txtPeople, "translator"), namesWithRole(pathPeople, "translator")) ??
    [];
  const contributorSource = txtPeople.some((p) => p.role === "contributor") ? txtPeople : pathPeople;
  const contributors = contributorSource
    .filter((p) => p.role === "contributor")
    .map((p) => ({ name: p.name, label: p.label ?? null }));

  // Series: highest source wins, but a folder-derived sequence fills a gap
  // when the winning source names the same series without a number.
  let series =
    locked.series ??
    pickList(json.series, txt.series, tagMeta.series, src.path.series ? [src.path.series] : undefined) ??
    [];
  if (!locked.series && src.path.series?.sequence) {
    const pathSeries = src.path.series;
    series = series.map((s) =>
      !s.sequence && s.name.toLowerCase() === pathSeries.name.toLowerCase()
        ? { ...s, sequence: pathSeries.sequence }
        : s,
    );
  }

  const description = locked.description !== undefined ? locked.description : (scalar("description") ?? null);

  return {
    title: squish(title),
    subtitle: locked.subtitle !== undefined ? locked.subtitle : (scalar("subtitle") ?? null),
    description,
    authors: dedupe(authors),
    narrators: dedupe(narrators),
    translators: dedupe(translators),
    contributors,
    series: series.map((s) => ({ name: squish(s.name), sequence: s.sequence ?? null })),
    genres: locked.genres ?? pickList(json.genres, txt.genres, tagMeta.genres) ?? [],
    tags: locked.tags ?? pickList(json.tags, txt.tags) ?? [],
    publisher: locked.publisher !== undefined ? locked.publisher : (scalar("publisher") ?? null),
    publishedYear: locked.publishedYear !== undefined ? locked.publishedYear : (scalar("publishedYear") ?? null),
    publishedDate: locked.publishedDate !== undefined ? locked.publishedDate : (scalar("publishedDate") ?? null),
    language: locked.language !== undefined ? locked.language : (scalar("language") ?? null),
    isbn: locked.isbn !== undefined ? locked.isbn : (scalar("isbn") ?? null),
    asin: locked.asin !== undefined ? locked.asin : (scalar("asin") ?? null),
    explicit: locked.explicit ?? json.explicit ?? false,
    abridged: locked.abridged ?? json.abridged ?? false,
  };
}

/** Case-insensitive de-duplication, first spelling kept. */
function dedupe(names: string[]): string[] {
  const seen = new Set<string>();
  return names.filter((n) => {
    const key = n.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Combine the .txt file with desc.txt / reader.txt (the .txt file wins). */
export function combineTextSidecars(...metas: Array<SidecarMeta | undefined>): SidecarMeta | undefined {
  const present = metas.filter((m): m is SidecarMeta => !!m);
  if (present.length === 0) return undefined;
  const out: SidecarMeta = {};
  // Later arguments are lower priority: only fill what's still missing.
  for (const meta of present) {
    for (const [key, value] of Object.entries(meta) as Array<[keyof SidecarMeta, unknown]>) {
      if (value !== undefined && out[key] === undefined) (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

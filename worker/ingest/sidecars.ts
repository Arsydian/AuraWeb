/**
 * Parsers for the small text files that sit next to the audio in a book folder:
 *
 *   metadata.json        Audiobookshelf's format (also written by ReadFree and by
 *                        AuraWeb's own editor). Highest-priority source.
 *   <Author - Title>.txt The current library's format (from the tool that
 *                        built it): "Key: value" header lines, a blank line,
 *                        then the description hard-wrapped at ~80 columns with
 *                        literal "\n" marking paragraph breaks.
 *   desc.txt / reader.txt  ABS conventions: description / narrator.
 *   *.m3u                Playback order of multi-file books.
 *
 * Every parser is forgiving: a malformed file yields an empty result plus a
 * warning, never an exception, because one bad sidecar shouldn't keep a book
 * out of the library.
 */

/** Normalized metadata a sidecar can provide. All fields optional. */
export interface SidecarMeta {
  title?: string;
  subtitle?: string;
  authors?: string[];
  narrators?: string[];
  translators?: string[];
  series?: Array<{ name: string; sequence: string | null }>;
  genres?: string[];
  tags?: string[];
  publishedYear?: string;
  publishedDate?: string;
  publisher?: string;
  description?: string;
  isbn?: string;
  asin?: string;
  language?: string;
  explicit?: boolean;
  abridged?: boolean;
  chapters?: Array<{ start: number; end: number | null; title: string }>;
}

/**
 * Generic genre values that say nothing ("Audiobook" is written by both
 * ReadFree and the old library tool for every book). Dropped on import.
 */
const GENERIC_GENRES = new Set(["audiobook", "audiobooks", "audio book", "podcast", "podcasts", "speech", "other"]);

/** Remove generic genres; keep the rest in order. */
export function cleanGenres(genres: string[]): string[] {
  return genres.filter((g) => !GENERIC_GENRES.has(g.trim().toLowerCase()));
}

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Trimmed non-empty string, or undefined. Numbers are stringified (years). */
function str(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t ? t : undefined;
}

/** Array of trimmed non-empty strings from a string, array, or {name} objects. */
function strList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value : [value];
  const out = raw
    .map((v) => (v && typeof v === "object" && "name" in v ? (v as { name: unknown }).name : v))
    .map(str)
    .filter((v): v is string => v !== undefined);
  return out;
}

/**
 * Parse an ABS series string "Name #1.5" (or bare "Name") into name + sequence.
 * ABS writes series as strings; ReadFree writes {name, sequence} objects.
 */
export function parseSeriesString(value: string): { name: string; sequence: string | null } {
  const m = /^(.*?)\s*#\s*([\w.-]+)\s*$/.exec(value.trim());
  return m ? { name: m[1]!.trim(), sequence: m[2]! } : { name: value.trim(), sequence: null };
}

/** Remove a UTF-8 BOM (the library's .m3u files start with one). */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// ─── metadata.json ───────────────────────────────────────────────────────────

/**
 * Parse an Audiobookshelf-style metadata.json.
 * Accepts ABS 2.x (series as "Name #N" strings, authors as strings) and
 * ReadFree's variant (series as {name, sequence} objects).
 */
export function parseMetadataJson(text: string): { meta: SidecarMeta; warning?: string } {
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch (err) {
    return { meta: {}, warning: `metadata.json is not valid JSON: ${(err as Error).message}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { meta: {}, warning: "metadata.json is not a JSON object" };
  }
  const d = data as Record<string, unknown>;

  const series = Array.isArray(d.series)
    ? d.series
        .map((s): { name: string; sequence: string | null } | null => {
          if (typeof s === "string") return s.trim() ? parseSeriesString(s) : null;
          if (s && typeof s === "object") {
            const name = str((s as Record<string, unknown>).name);
            if (!name) return null;
            return { name, sequence: str((s as Record<string, unknown>).sequence) ?? null };
          }
          return null;
        })
        .filter((s): s is { name: string; sequence: string | null } => s !== null)
    : undefined;

  const chapters = Array.isArray(d.chapters)
    ? d.chapters
        .map((c) => {
          if (!c || typeof c !== "object") return null;
          const ch = c as Record<string, unknown>;
          const start = Number(ch.start);
          if (!Number.isFinite(start)) return null;
          const end = Number(ch.end);
          return { start, end: Number.isFinite(end) ? end : null, title: str(ch.title) ?? "" };
        })
        .filter((c): c is { start: number; end: number | null; title: string } => c !== null)
        .sort((a, b) => a.start - b.start)
    : undefined;

  const genres = strList(d.genres);
  const meta: SidecarMeta = {
    title: str(d.title),
    subtitle: str(d.subtitle),
    // Audiobookshelf writes podcasts with a single "author" string.
    authors: strList(d.authors) ?? (str(d.author) ? [str(d.author)!] : undefined),
    narrators: strList(d.narrators),
    translators: strList(d.translators),
    series,
    genres: genres && cleanGenres(genres),
    tags: strList(d.tags),
    publishedYear: str(d.publishedYear),
    publishedDate: str(d.publishedDate),
    publisher: str(d.publisher),
    description: str(d.description),
    isbn: str(d.isbn),
    asin: str(d.asin),
    language: str(d.language),
    explicit: typeof d.explicit === "boolean" ? d.explicit : undefined,
    abridged: typeof d.abridged === "boolean" ? d.abridged : undefined,
    chapters: chapters && chapters.length > 0 ? chapters : undefined,
  };
  return { meta: dropUndefined(meta) };
}

/** Shallow copy without undefined values (so spreads don't erase fields). */
function dropUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Serialize metadata back to ABS-compatible metadata.json (used when an admin
 * edits a book, so a catalog rebuild or a move back to ABS keeps the edits).
 * Series are written as ABS strings ("Name #N") for compatibility.
 */
export function toMetadataJson(meta: SidecarMeta): string {
  const out = {
    title: meta.title ?? null,
    subtitle: meta.subtitle ?? null,
    authors: meta.authors ?? [],
    narrators: meta.narrators ?? [],
    translators: meta.translators ?? [],
    series: (meta.series ?? []).map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)),
    genres: meta.genres ?? [],
    tags: meta.tags ?? [],
    publishedYear: meta.publishedYear ?? null,
    publishedDate: meta.publishedDate ?? null,
    publisher: meta.publisher ?? null,
    description: meta.description ?? null,
    isbn: meta.isbn ?? null,
    asin: meta.asin ?? null,
    language: meta.language ?? null,
    explicit: meta.explicit ?? false,
    abridged: meta.abridged ?? false,
    chapters: (meta.chapters ?? []).map((c, i) => ({ id: i, start: c.start, end: c.end, title: c.title })),
  };
  return JSON.stringify(out, null, 2) + "\n";
}

// ─── "Author - Title.txt" ────────────────────────────────────────────────────

/** Header keys in the .txt format, mapped to what they fill. */
const TXT_KEYS: Record<string, keyof SidecarMeta | "narrator" | "author" | "series"> = {
  author: "author",
  authors: "author",
  title: "title",
  subtitle: "subtitle",
  narrator: "narrator",
  narrators: "narrator",
  "read by": "narrator",
  genre: "genres",
  genres: "genres",
  "publishing year": "publishedYear",
  year: "publishedYear",
  "release date": "publishedDate",
  publisher: "publisher",
  series: "series",
  language: "language",
  asin: "asin",
  isbn: "isbn",
};

/**
 * Parse the library's "<Author> - <Title>.txt" description files.
 *
 * Header lines are "Key: value" until the first blank line. The rest is the
 * description, hard-wrapped with real newlines and with literal "\n" marking
 * paragraph breaks, so: unwrap the real newlines into spaces, then turn the
 * literal "\n" sequences into paragraph breaks.
 *
 * Author values use the same "Name; Other - Translator" convention as folder
 * names, so they're returned raw in `authorText` for path-rules to split.
 */
export function parseInfoTxt(text: string): { meta: SidecarMeta; authorText?: string } {
  const lines = stripBom(text).replace(/\r\n?/g, "\n").split("\n");
  const meta: SidecarMeta = {};
  let authorText: string | undefined;
  let i = 0;
  let sawHeader = false;

  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") {
      if (sawHeader) break; // blank line ends the header
      continue;
    }
    const m = /^([A-Za-z][A-Za-z ]{0,30}):\s*(.*)$/.exec(line);
    const key = m ? TXT_KEYS[m[1]!.trim().toLowerCase()] : undefined;
    if (!m) break; // not a header line: description starts without a blank line
    sawHeader = true;
    const value = m[2]!.trim();
    if (!key || !value) continue; // known-useless keys (Duration, Bit rate, …)
    switch (key) {
      case "author":
        authorText = value;
        break;
      case "narrator":
        meta.narrators = value.split(/\s*[;,]\s*|\s+&\s+|\s+and\s+/i).filter(Boolean);
        break;
      case "genres":
        meta.genres = cleanGenres(value.split(/\s*[;,/]\s*/).filter(Boolean));
        break;
      case "series":
        meta.series = [parseSeriesString(value)];
        break;
      case "publishedYear": {
        const year = /\b(1[5-9]\d\d|20\d\d)\b/.exec(value)?.[1];
        if (year) meta.publishedYear = year;
        break;
      }
      default:
        (meta as Record<string, unknown>)[key] = value;
    }
  }

  const body = lines.slice(i).join("\n").trim();
  if (body) meta.description = unwrapDescription(body);
  if (meta.genres?.length === 0) delete meta.genres;
  return { meta, authorText };
}

/**
 * Undo hard wrapping and decode literal "\n" paragraph markers.
 * Consecutive breaks collapse to one blank line.
 */
export function unwrapDescription(body: string): string {
  return body
    .split(/\n/)
    .map((l) => l.trim())
    .join(" ")
    .replace(/\s*\\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** desc.txt: the whole file is the description. */
export function parseDescTxt(text: string): SidecarMeta {
  const description = stripBom(text).trim();
  return description ? { description } : {};
}

/** reader.txt: one narrator per line (or separated by commas/semicolons). */
export function parseReaderTxt(text: string): SidecarMeta {
  const narrators = stripBom(text)
    .split(/\r?\n|;|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  return narrators.length ? { narrators } : {};
}

// ─── .m3u playlists ──────────────────────────────────────────────────────────

/** One playlist entry: the file name and the #EXTINF title before it, if any. */
export interface M3uEntry {
  file: string;
  title?: string;
}

/**
 * Entries of an .m3u playlist, in order. Paths are reduced to their final
 * component because the playlist sits in the same folder as the audio.
 * "#EXTINF:112, Opening Credits - Book" gives the next entry its title.
 */
export function parseM3u(text: string): M3uEntry[] {
  const entries: M3uEntry[] = [];
  let pendingTitle: string | undefined;
  for (const raw of stripBom(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const m = /^#EXTINF:[^,]*,\s*(.+)$/i.exec(line);
      if (m) pendingTitle = m[1]!.trim();
      continue;
    }
    const file = decodeURIComponentSafe(line.replace(/\\/g, "/").split("/").pop()!);
    entries.push(pendingTitle ? { file, title: pendingTitle } : { file });
    pendingTitle = undefined;
  }
  return entries;
}

/** decodeURIComponent that leaves malformed input unchanged. */
function decodeURIComponentSafe(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

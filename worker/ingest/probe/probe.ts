/**
 * Read an audio file's technical info, tags, chapters and (optionally) cover
 * art, using music-metadata over a random-access RangeSource.
 *
 * Supported: .m4b / .m4a / .mp4 (MP4 atoms, Nero `chpl` and QuickTime chapter
 * tracks), .mp3 (ID3v2 incl. CHAP frames, Xing/VBRI/CBR duration), and the
 * other formats music-metadata knows (.flac, .ogg/.opus) for completeness.
 *
 * Tags are normalized into one ProbeTags shape so the merge step
 * (ingest/merge.ts) doesn't care which container a value came from.
 */
import { parseBlob, type IAudioMetadata } from "music-metadata";
import { type RangeSource, asBlob } from "./range-source";

/** Container-independent tag values. Arrays are de-duplicated and trimmed. */
export interface ProbeTags {
  title?: string;
  subtitle?: string;
  album?: string;
  artists: string[];
  albumArtists: string[];
  composers: string[];
  /** From explicit narrator tags (e.g. TXXX:NARRATOR, ©nrt). */
  narrators: string[];
  genres: string[];
  year?: string;
  date?: string;
  description?: string;
  comment?: string;
  publisher?: string;
  copyright?: string;
  language?: string;
  asin?: string;
  isbn?: string;
  series?: string;
  seriesPart?: string;
  grouping?: string;
  trackNumber?: number;
  trackTotal?: number;
  discNumber?: number;
}

export interface ProbeChapter {
  start: number;
  end: number | null;
  title: string;
}

export interface ProbeResult {
  /** Seconds. */
  duration: number;
  /** True when duration had to be estimated from file size and bitrate. */
  durationEstimated: boolean;
  container: string | null;
  codec: string | null;
  bitrate: number | null;
  sampleRate: number | null;
  channels: number | null;
  tags: ProbeTags;
  chapters: ProbeChapter[];
  cover: { mime: string; data: Uint8Array } | null;
}

/** Audio file extensions the library accepts, with their MIME types. */
export const AUDIO_TYPES: Record<string, string> = {
  m4b: "audio/mp4",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  oga: "audio/ogg",
  wav: "audio/wav",
};

/** File extensions that are audio we can't play (shown as "unsupported" on the ingest page). */
export const UNSUPPORTED_AUDIO = new Set(["aax", "aaxc"]);

/** Lower-case extension of a key or filename, without the dot. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** MIME type for an audio filename, or null if it isn't a playable audio file. */
export function audioMimeFor(name: string): string | null {
  return AUDIO_TYPES[extensionOf(name)] ?? null;
}

// ─── Tag normalization helpers ───────────────────────────────────────────────

/** Trim, drop empties and duplicates (case-insensitive), keep first spelling. */
function uniq(values: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = v?.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** Split "A; B", "A / B", "A, B & C" and "A and B" style multi-value tags. */
export function splitNames(value: string | undefined): string[] {
  if (!value) return [];
  return uniq(value.split(/\s*(?:;|\s\/\s|\s&\s|\sand\s|,)\s*/i));
}

/** First plausible 4-digit year found in any of the values ("Tue, 12 Feb 2019" → "2019"). */
export function yearFrom(...values: Array<string | number | undefined | null>): string | undefined {
  for (const v of values) {
    const match = /\b(1[5-9]\d\d|20\d\d)\b/.exec(String(v ?? ""));
    if (match) return match[1];
  }
  return undefined;
}

/** Split genre tags that pack several values into one string ("A;B", "A / B", "A, B"). */
function splitGenres(values: string[]): string[] {
  return uniq(values.flatMap((g) => g.split(/\s*[;,/]\s*/)));
}

/** First non-empty trimmed string. */
function first(...values: Array<string | undefined | null>): string | undefined {
  for (const v of values) {
    const t = v?.trim();
    if (t) return t;
  }
  return undefined;
}

/**
 * Look up native (container-specific) tag values by id, matching ids
 * case-insensitively and ignoring iTunes "----:com.apple.iTunes:" style prefixes.
 */
function nativeValues(meta: IAudioMetadata, ...ids: string[]): string[] {
  const wanted = new Set(ids.map((i) => i.toLowerCase()));
  const out: string[] = [];
  for (const tags of Object.values(meta.native)) {
    for (const tag of tags) {
      const id = tag.id.toLowerCase();
      const bare = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : id;
      if (!wanted.has(id) && !wanted.has(bare)) continue;
      const v = tag.value as unknown;
      if (typeof v === "string") out.push(v);
      else if (typeof v === "number") out.push(String(v));
      else if (v && typeof v === "object" && "text" in v && typeof (v as { text: unknown }).text === "string") {
        out.push((v as { text: string }).text);
      }
    }
  }
  return uniq(out);
}

/** Map music-metadata output to our ProbeTags. */
export function normalizeTags(meta: IAudioMetadata): ProbeTags {
  const c = meta.common;
  const descriptions = [c.longDescription, ...(c.description ?? [])];
  const comments = (c.comments ?? []).map((x) => (typeof x === "string" ? x : x.text));
  return {
    title: first(c.title),
    subtitle: first(...(c.subtitles ?? [])),
    album: first(c.album),
    artists: uniq([...(c.artists ?? []), c.artist]),
    albumArtists: uniq([...(c.albumArtists ?? []), c.albumArtist]),
    composers: uniq(c.composers ?? []),
    narrators: nativeValues(meta, "narrator", "narrators", "©nrt", "TXXX:NARRATOR"),
    genres: splitGenres(c.genres ?? []),
    year: yearFrom(c.year, c.originalYear, c.releaseDate, c.date, c.originalDate),
    date: first(c.releaseDate, c.date, c.originalDate),
    description: first(...descriptions),
    comment: first(...comments),
    publisher: first(...(c.publishers ?? []), ...(c.labels ?? []), ...nativeValues(meta, "publisher", "©pub")),
    copyright: first(c.copyright),
    language: first(c.language),
    asin: first(c.asin, ...nativeValues(meta, "asin", "audible_asin", "cdek")),
    isbn: first(...nativeValues(meta, "isbn")),
    series: first(...nativeValues(meta, "series", "mvnm", "©mvn", "movementname", "TXXX:SERIES")),
    seriesPart: first(
      ...nativeValues(meta, "series-part", "seriespart", "mvin", "©mvi", "movement", "TXXX:SERIES-PART"),
    ),
    grouping: first(c.grouping),
    trackNumber: c.trackNumber,
    trackTotal: c.trackTotal,
    discNumber: c.discNumber,
  };
}

/** Convert music-metadata chapters (in their own time scale) to seconds. */
function normalizeChapters(meta: IAudioMetadata): ProbeChapter[] {
  const raw = meta.format.chapters ?? meta.common.chapters ?? [];
  return raw
    .map((ch) => {
      const scale = ch.timeScale ?? 1;
      return {
        start: ch.start / scale,
        end: typeof ch.end === "number" ? ch.end / scale : null,
        title: ch.title?.trim() ?? "",
      };
    })
    .filter((ch) => Number.isFinite(ch.start))
    .sort((a, b) => a.start - b.start);
}

/**
 * Probe one audio file.
 * @param source        random-access bytes of the file
 * @param mime          MIME type from the extension (helps pick the parser)
 * @param includeCover  also extract embedded cover art (costs a few more reads)
 */
export async function probeAudio(source: RangeSource, mime: string, includeCover: boolean): Promise<ProbeResult> {
  const meta = await parseBlob(asBlob(source, mime), {
    includeChapters: true,
    skipCovers: !includeCover,
    // Never scan the whole file for duration; estimate instead (see below).
    duration: false,
  });

  const f = meta.format;
  let duration = f.duration ?? f.containerDuration ?? 0;
  let durationEstimated = false;
  // VBR MP3 without a Xing/VBRI header: estimate from size and bitrate, the
  // same way ffprobe does, rather than downloading the entire file.
  if ((!duration || !Number.isFinite(duration)) && f.bitrate) {
    duration = (source.size * 8) / f.bitrate;
    durationEstimated = true;
  }
  // music-metadata is lenient: random bytes with an audio extension parse
  // "successfully" with no duration. Without one the file can't be placed on
  // a timeline or played, so treat it as unreadable.
  if (!duration || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("No playable audio found (unknown duration)");
  }

  const picture = includeCover ? meta.common.picture?.[0] : undefined;
  return {
    duration,
    durationEstimated,
    container: f.container ?? null,
    codec: f.codec ?? null,
    bitrate: f.bitrate ? Math.round(f.bitrate) : null,
    sampleRate: f.sampleRate ?? null,
    channels: f.numberOfChannels ?? null,
    tags: normalizeTags(meta),
    chapters: normalizeChapters(meta),
    cover: picture ? { mime: picture.format, data: picture.data } : null,
  };
}

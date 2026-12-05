/**
 * Turn a folder's probed audio files into a book: put the files in playback
 * order, lay them on one timeline, build the chapter list, and pick a cover.
 *
 * Pure functions over plain data, so they're unit-tested without R2 or D1.
 */
import type { ProbeChapter, ProbeTags } from "./probe/probe";
import type { M3uEntry, SidecarMeta } from "./sidecars";
import { basename, naturalCompare, stem } from "./path-rules";

/** A probed audio file of a book (before ordering). */
export interface ProbedFile {
  key: string;
  size: number;
  etag: string;
  mime: string;
  duration: number;
  durationEstimated: boolean;
  codec: string | null;
  bitrate: number | null;
  sampleRate: number | null;
  channels: number | null;
  tags: ProbeTags;
  chapters: ProbeChapter[];
}

/** A file placed on the book timeline. */
export interface OrderedTrack extends ProbedFile {
  index: number;
  startOffset: number;
  /** Display title for the file (from the playlist, tags or file name). */
  title: string;
}

/** A finished chapter on the book timeline. */
export interface BookChapter {
  start: number;
  end: number;
  title: string;
}

// ─── Track order ─────────────────────────────────────────────────────────────

/**
 * Order files for playback.
 *   1. An .m3u playlist in the folder, when it lists the files (unlisted files
 *      go after, in natural order).
 *   2. Disc and track number tags, when every file has a distinct pair.
 *   3. Natural sort of the path ("Part 2" before "Part 10"; disc folders sort
 *      first by folder).
 */
export function orderFiles(files: ProbedFile[], playlist?: M3uEntry[]): ProbedFile[] {
  const byPath = [...files].sort((a, b) => naturalCompare(a.key, b.key));

  if (playlist && playlist.length > 0) {
    const position = new Map<string, number>();
    playlist.forEach((e, i) => {
      const name = e.file.toLowerCase();
      if (!position.has(name)) position.set(name, i);
    });
    const listed = byPath.filter((f) => position.has(basename(f.key).toLowerCase()));
    // Only trust the playlist if it actually describes this folder.
    if (listed.length >= Math.ceil(files.length / 2)) {
      listed.sort(
        (a, b) => position.get(basename(a.key).toLowerCase())! - position.get(basename(b.key).toLowerCase())!,
      );
      const unlisted = byPath.filter((f) => !position.has(basename(f.key).toLowerCase()));
      return [...listed, ...unlisted];
    }
  }

  const numbered = files.every((f) => typeof f.tags.trackNumber === "number");
  if (numbered && files.length > 1) {
    const pairs = new Set(files.map((f) => `${f.tags.discNumber ?? 1}:${f.tags.trackNumber}`));
    if (pairs.size === files.length) {
      return [...files].sort(
        (a, b) =>
          (a.tags.discNumber ?? 1) - (b.tags.discNumber ?? 1) ||
          a.tags.trackNumber! - b.tags.trackNumber! ||
          naturalCompare(a.key, b.key),
      );
    }
  }
  return byPath;
}

/**
 * Display title for each file: the playlist's #EXTINF title, else the title
 * tag when the tags give each file its own title, else the file name. The
 * book title and author are trimmed off the end ("Chapter One - The Time of
 * Contempt - Andrzej Sapkowski" → "Chapter One").
 */
export function trackTitles(ordered: ProbedFile[], bookTitle: string, playlist?: M3uEntry[]): string[] {
  const playlistTitles = new Map<string, string>();
  for (const e of playlist ?? []) if (e.title) playlistTitles.set(e.file.toLowerCase(), e.title);
  const tagTitles = ordered.map((f) => f.tags.title?.trim() ?? "");
  const tagTitlesUseful = new Set(tagTitles.filter(Boolean)).size === ordered.length;

  return ordered.map((f, i) => {
    const raw =
      playlistTitles.get(basename(f.key).toLowerCase()) ?? (tagTitlesUseful ? tagTitles[i]! : stem(basename(f.key)));
    return trimBookTitle(raw, bookTitle) || `Part ${i + 1}`;
  });
}

/** Cut " - <book title> …" from the end of a part title. */
function trimBookTitle(title: string, bookTitle: string): string {
  const needle = ` - ${bookTitle.toLowerCase()}`;
  const at = title.toLowerCase().indexOf(needle);
  return (at > 0 ? title.slice(0, at) : title).trim();
}

/** Lay ordered files on one timeline. */
export function layoutTracks(ordered: ProbedFile[], titles: string[]): OrderedTrack[] {
  let offset = 0;
  return ordered.map((f, index) => {
    const track: OrderedTrack = { ...f, index, startOffset: offset, title: titles[index]! };
    offset += f.duration;
    return track;
  });
}

// ─── Chapters ────────────────────────────────────────────────────────────────

/**
 * Build the chapter list.
 *   1. metadata.json chapters (hand-edited or from ReadFree) win.
 *   2. Single file: its embedded chapters.
 *   3. Several files that each carry real chapter lists: those lists, shifted
 *      onto the book timeline.
 *   4. Otherwise one chapter per file, named after the file.
 * Chapters are clamped to the book length and given explicit ends.
 */
export function buildChapters(tracks: OrderedTrack[], metadataJson?: SidecarMeta): BookChapter[] {
  const total = tracks.reduce((sum, t) => sum + t.duration, 0);
  let raw: Array<{ start: number; end: number | null; title: string }>;

  if (metadataJson?.chapters && metadataJson.chapters.length > 0) {
    raw = metadataJson.chapters;
  } else if (tracks.length === 1) {
    raw = tracks[0]!.chapters;
  } else if (tracks.length > 1 && tracks.every((t) => t.chapters.length > 1)) {
    raw = tracks.flatMap((t) =>
      t.chapters.map((c) => ({
        start: c.start + t.startOffset,
        end: c.end === null ? null : c.end + t.startOffset,
        title: c.title,
      })),
    );
  } else {
    raw = tracks.map((t) => ({ start: t.startOffset, end: t.startOffset + t.duration, title: t.title }));
  }

  if (raw.length === 0) {
    return total > 0 ? [{ start: 0, end: total, title: tracks[0]?.title ?? "Chapter 1" }] : [];
  }
  return normalizeChapters(raw, total);
}

/**
 * Sort, drop chapters that start past the end, and make the list contiguous:
 * each chapter ends where the next begins and the last one runs to the end of
 * the book. (Players look chapters up by position; gaps would leave stretches
 * of audio in no chapter.) Untitled chapters get "Chapter N".
 */
export function normalizeChapters(
  raw: Array<{ start: number; end: number | null; title: string }>,
  total: number,
): BookChapter[] {
  const sorted = raw
    .filter((c) => Number.isFinite(c.start) && c.start >= 0 && (total <= 0 || c.start < total))
    .sort((a, b) => a.start - b.start)
    // Two chapters at the same instant: keep the first.
    .filter((c, i, all) => i === 0 || c.start > all[i - 1]!.start);
  return sorted.map((c, i) => {
    const next = sorted[i + 1]?.start;
    const end = next ?? (total > 0 ? total : Math.max(c.end ?? c.start, c.start));
    return { start: round3(c.start), end: round3(end), title: c.title.trim() || `Chapter ${i + 1}` };
  });
}

/** Millisecond precision is plenty and keeps JSON small. */
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ─── Cover ───────────────────────────────────────────────────────────────────

const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

/** True for image files that can serve as covers. */
export function isImage(key: string): boolean {
  return IMAGE_EXT.test(key);
}

/**
 * Pick the cover image among a folder's image files:
 * cover.* > folder.* > a name containing "cover" > the largest image.
 */
export function pickCoverImage(images: Array<{ key: string; size: number }>): string | null {
  if (images.length === 0) return null;
  const named = (re: RegExp) => images.find((i) => re.test(stem(basename(i.key))));
  const best =
    named(/^cover$/i) ?? named(/^folder$/i) ?? named(/cover/i) ?? [...images].sort((a, b) => b.size - a.size)[0]!;
  return best.key;
}

/**
 * One timeline for a whole book.
 *
 * A book can be one .m4b or a hundred .mp3 parts. The API gives every track
 * its `startOffset` on a single book timeline, and chapters are positions on
 * that same timeline. These pure helpers map between "book seconds" and
 * "which file, how far in".
 */
import type { Chapter, Episode, ItemDetail } from "../../shared/schemas";

/** One audio file placed on the book's timeline. */
export interface TimelineTrack {
  url: string;
  /** Seconds. */
  duration: number;
  /** Where this file starts on the book's timeline (seconds). */
  startOffset: number;
}

/** Everything the player needs to play a book or an episode. */
export interface Playable {
  /** Unique per book or episode: itemId, or itemId:episodeId. */
  key: string;
  itemId: string;
  episodeId: string | null;
  title: string;
  /** Authors for a book; the show for an episode. */
  subtitle: string;
  coverUrl: string | null;
  tracks: TimelineTrack[];
  chapters: Chapter[];
  /** Total seconds. */
  duration: number;
}

/** Find the track that plays at book position `position`, and the offset inside it. */
export function locate(tracks: TimelineTrack[], position: number): { index: number; offset: number } {
  if (tracks.length === 0) return { index: -1, offset: 0 };
  const p = Math.max(0, position);
  // Tracks are few (at most a few hundred), so a linear scan from the end is fine.
  for (let i = tracks.length - 1; i >= 0; i--) {
    const track = tracks[i]!;
    if (p >= track.startOffset) {
      return { index: i, offset: Math.min(p - track.startOffset, track.duration) };
    }
  }
  return { index: 0, offset: 0 };
}

/** Index of the chapter playing at `position` (-1 when there are no chapters). */
export function chapterIndexAt(chapters: Chapter[], position: number): number {
  if (chapters.length === 0) return -1;
  let low = 0;
  let high = chapters.length - 1;
  // Binary search: books with 100+ chapters are common.
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (chapters[mid]!.start <= position) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Where "previous chapter" goes: the start of the current chapter, unless
 * we're within the first 3 seconds of it, then the start of the one before.
 */
export function previousChapterStart(chapters: Chapter[], position: number): number {
  const index = chapterIndexAt(chapters, position);
  if (index < 0) return 0;
  const current = chapters[index]!;
  if (position - current.start > 3 || index === 0) return current.start;
  return chapters[index - 1]!.start;
}

/** Start of the next chapter, or null in the last chapter. */
export function nextChapterStart(chapters: Chapter[], position: number): number | null {
  const index = chapterIndexAt(chapters, position);
  return chapters[index + 1]?.start ?? null;
}

/** Make a Playable for a book. */
export function bookPlayable(item: ItemDetail): Playable {
  return {
    key: item.id,
    itemId: item.id,
    episodeId: null,
    title: item.title,
    subtitle: item.authors.map((a) => a.name).join(", "),
    coverUrl: item.coverUrl,
    tracks: item.tracks.map((t) => ({ url: t.url, duration: t.duration, startOffset: t.startOffset })),
    chapters: item.chapters,
    duration: item.duration,
  };
}

/** Make a Playable for a downloaded podcast episode (null if it isn't downloaded). */
export function episodePlayable(
  show: Pick<ItemDetail, "id" | "title" | "coverUrl">,
  episode: Episode,
): Playable | null {
  if (!episode.audioUrl) return null;
  return {
    key: `${show.id}:${episode.id}`,
    itemId: show.id,
    episodeId: episode.id,
    title: episode.title,
    subtitle: show.title,
    coverUrl: show.coverUrl,
    tracks: [{ url: episode.audioUrl, duration: episode.duration, startOffset: 0 }],
    chapters: episode.chapters,
    duration: episode.duration,
  };
}

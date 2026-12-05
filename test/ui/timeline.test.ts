/**
 * Book timeline helpers: mapping book seconds to files, and chapter navigation.
 */
import { describe, expect, it } from "vitest";
import type { Chapter, Episode, ItemDetail } from "../../shared/schemas";
import {
  type TimelineTrack,
  bookPlayable,
  chapterIndexAt,
  episodePlayable,
  locate,
  nextChapterStart,
  previousChapterStart,
} from "../../web/player/timeline";

/** Three files of 100, 200 and 50 seconds. */
const TRACKS: TimelineTrack[] = [
  { url: "/a.mp3", duration: 100, startOffset: 0 },
  { url: "/b.mp3", duration: 200, startOffset: 100 },
  { url: "/c.mp3", duration: 50, startOffset: 300 },
];

/** Chapters starting at 0, 60, 200 and 320. */
const CHAPTERS: Chapter[] = [0, 60, 200, 320].map((start, index, all) => ({
  index,
  start,
  end: all[index + 1] ?? 350,
  title: `Chapter ${index + 1}`,
}));

describe("locate", () => {
  it("finds the file and the offset inside it", () => {
    expect(locate(TRACKS, 0)).toEqual({ index: 0, offset: 0 });
    expect(locate(TRACKS, 99.5)).toEqual({ index: 0, offset: 99.5 });
    expect(locate(TRACKS, 100)).toEqual({ index: 1, offset: 0 });
    expect(locate(TRACKS, 250)).toEqual({ index: 1, offset: 150 });
    expect(locate(TRACKS, 310)).toEqual({ index: 2, offset: 10 });
  });

  it("clamps positions before the start and past the end", () => {
    expect(locate(TRACKS, -5)).toEqual({ index: 0, offset: 0 });
    expect(locate(TRACKS, 9999)).toEqual({ index: 2, offset: 50 });
  });

  it("returns -1 when there is nothing to play", () => {
    expect(locate([], 10)).toEqual({ index: -1, offset: 0 });
  });
});

describe("chapters", () => {
  it("finds the chapter at a position", () => {
    expect(chapterIndexAt(CHAPTERS, 0)).toBe(0);
    expect(chapterIndexAt(CHAPTERS, 59.9)).toBe(0);
    expect(chapterIndexAt(CHAPTERS, 60)).toBe(1);
    expect(chapterIndexAt(CHAPTERS, 330)).toBe(3);
    expect(chapterIndexAt([], 10)).toBe(-1);
  });

  it("previous goes to the chapter start, or the one before within 3 seconds", () => {
    expect(previousChapterStart(CHAPTERS, 100)).toBe(60);
    expect(previousChapterStart(CHAPTERS, 62)).toBe(0);
    expect(previousChapterStart(CHAPTERS, 1)).toBe(0);
    expect(previousChapterStart([], 100)).toBe(0);
  });

  it("next goes to the next chapter, or null in the last one", () => {
    expect(nextChapterStart(CHAPTERS, 10)).toBe(60);
    expect(nextChapterStart(CHAPTERS, 200)).toBe(320);
    expect(nextChapterStart(CHAPTERS, 330)).toBeNull();
  });
});

describe("playables", () => {
  it("builds a book playable with authors as the subtitle", () => {
    const item = {
      id: "b1",
      title: "Project Hail Mary",
      authors: [
        { id: "p1", name: "Andy Weir" },
        { id: "p2", name: "Someone Else" },
      ],
      coverUrl: "/cover",
      tracks: [{ url: "/t1", duration: 10, startOffset: 0 }],
      chapters: [],
      duration: 10,
    } as unknown as ItemDetail;
    const playable = bookPlayable(item);
    expect(playable.key).toBe("b1");
    expect(playable.episodeId).toBeNull();
    expect(playable.subtitle).toBe("Andy Weir, Someone Else");
    expect(playable.tracks).toEqual([{ url: "/t1", duration: 10, startOffset: 0 }]);
  });

  it("only plays downloaded episodes", () => {
    const show = { id: "s1", title: "The Show", coverUrl: null };
    const episode = { id: "e1", title: "Ep 1", audioUrl: "/ep", duration: 60, chapters: [] } as unknown as Episode;
    expect(episodePlayable(show, episode)?.key).toBe("s1:e1");
    expect(episodePlayable(show, { ...episode, audioUrl: null })).toBeNull();
  });
});

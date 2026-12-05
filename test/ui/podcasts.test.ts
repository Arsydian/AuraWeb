/**
 * Podcast page helpers: telling a pasted feed address from a search, the
 * messages after subscribing and checking, the episode filter, and which
 * episodes count as "downloading" (the show page polls while any do).
 */
import { describe, expect, it } from "vitest";
import type { Episode } from "../../shared/schemas";
import { isFetching } from "../../web/components/library";
import { checkMessage, filterEpisodes, KEEP_CHOICES, keepLabel } from "../../web/components/podcast";
import { feedUrlFrom, subscribeMessage } from "../../web/pages/add-podcast";

function episode(fields: Partial<Episode> = {}): Episode {
  return {
    id: "e1",
    itemId: "show",
    title: "Episode",
    description: null,
    pubDate: null,
    season: null,
    episode: null,
    duration: 0,
    status: "available",
    error: null,
    audioUrl: null,
    mime: null,
    size: null,
    chapters: [],
    progress: null,
    ...fields,
  };
}

describe("feed address or search", () => {
  it("takes addresses with a scheme as they are", () => {
    expect(feedUrlFrom("https://feeds.example.com/show.xml")).toBe("https://feeds.example.com/show.xml");
    expect(feedUrlFrom("  http://example.com/rss  ")).toBe("http://example.com/rss");
    expect(feedUrlFrom("feed://example.com/rss")).toBe("feed://example.com/rss");
    expect(feedUrlFrom("ITPC://example.com/rss")).toBe("ITPC://example.com/rss");
  });

  it("assumes https for a bare host and path", () => {
    expect(feedUrlFrom("feeds.megaphone.fm/ABC123")).toBe("https://feeds.megaphone.fm/ABC123");
  });

  it("treats names as searches", () => {
    expect(feedUrlFrom("Astonishing Legends")).toBeNull();
    expect(feedUrlFrom("example.com")).toBeNull(); // no path: probably a name like "Radiolab.com"
    expect(feedUrlFrom("")).toBeNull();
    expect(feedUrlFrom("https://example.com/a b")).toBeNull();
  });
});

describe("messages", () => {
  it("says what subscribing found", () => {
    const base = { itemId: "i", title: "The Show", episodes: 300, matchedFiles: 0, queuedDownloads: 0 };
    expect(subscribeMessage(base)).toBe("Subscribed to The Show");
    expect(subscribeMessage({ ...base, matchedFiles: 280, queuedDownloads: 1 })).toBe(
      "Subscribed to The Show · 280 episodes already here · downloading 1",
    );
    expect(subscribeMessage({ ...base, matchedFiles: 1 })).toBe("Subscribed to The Show · 1 episode already here");
  });

  it("says what a feed check found", () => {
    expect(checkMessage({ newEpisodes: 0, queuedDownloads: 0 })).toBe("No new episodes");
    expect(checkMessage({ newEpisodes: 1, queuedDownloads: 0 })).toBe("1 new episode");
    expect(checkMessage({ newEpisodes: 3, queuedDownloads: 2 })).toBe("3 new episodes, downloading 2");
  });

  it("labels every keep choice", () => {
    expect(KEEP_CHOICES.map(keepLabel)).toEqual([
      "Keep every download",
      "Keep the latest download",
      "Keep the latest 3 downloads",
      "Keep the latest 5 downloads",
      "Keep the latest 10 downloads",
      "Keep the latest 25 downloads",
      "Keep the latest 50 downloads",
      "Keep the latest 100 downloads",
    ]);
  });
});

describe("episode state", () => {
  it("counts queued and running downloads as fetching", () => {
    expect(isFetching(episode({ status: "queued" }))).toBe(true);
    expect(isFetching(episode({ status: "downloading" }))).toBe(true);
    expect(isFetching(episode({ status: "available" }))).toBe(false);
    expect(isFetching(episode({ status: "failed" }))).toBe(false);
    // Playable already (a re-download of something that's here): nothing to wait for.
    expect(isFetching(episode({ status: "queued", audioUrl: "/api/v1/x" }))).toBe(false);
  });

  it("filters to downloaded episodes", () => {
    const list = [episode({ id: "a", audioUrl: "/a" }), episode({ id: "b" }), episode({ id: "c", audioUrl: "/c" })];
    expect(filterEpisodes(list, "all")).toHaveLength(3);
    expect(filterEpisodes(list, "downloaded").map((e) => e.id)).toEqual(["a", "c"]);
  });
});

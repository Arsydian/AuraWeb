/**
 * Podcasts: the RSS parser, subscribing (new shows and shows whose files are
 * already in the library), episode downloads into R2, hourly feed checks,
 * "keep latest", unsubscribing, and the API's permissions.
 *
 * fetch() is answered by mockWeb (feeds, artwork, audio); the JOBS queue is a
 * recorder, so tests run the queued jobs themselves.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../../worker/env";
import { handleDeadLetters } from "../../worker/ingest/dead-letters";
import { runScanJob } from "../../worker/ingest/jobs";
import { itemIdFor } from "../../worker/ingest/scan-folder";
import { downloadEpisode, uploadInParts } from "../../worker/podcasts/download";
import { queueDueFeedChecks, checkFeed, subscribe } from "../../worker/podcasts/feeds";
import {
  NotAFeedError,
  audioExtension,
  episodeFileName,
  parseDuration,
  parseFeed,
  titleKey,
} from "../../worker/podcasts/feed";
import { FeedError, checkFeedUrl } from "../../worker/podcasts/fetch";
import { makeMp3, mp3Seconds } from "../fixtures/audio";
import { mockWeb, rssFeed, xmlResponse } from "../fixtures/feeds";
import { COVER_JPEG } from "../fixtures/providers";
import { type Caller, callJson, makeUser } from "./helpers/client";
import { seedFolder, tag } from "./helpers/library";
import { recordingQueue } from "./helpers/queue";

let admin: { id: string; caller: Caller };
let contributor: { id: string; caller: Caller };
let powerUser: { id: string; caller: Caller };
let listener: { id: string; caller: Caller };

beforeAll(async () => {
  admin = await makeUser("admin");
  contributor = await makeUser("contributor");
  powerUser = await makeUser("power_user");
  listener = await makeUser("listener");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const DAY = 86_400_000;

/** An Env whose JOBS queue records instead of delivering. */
function testEnv() {
  const jobs = recordingQueue();
  return { e: { ...env, JOBS: jobs.queue } as Env, sent: jobs.sent };
}

/** Hex SHA-256 of some bytes. */
async function sha256(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** An audio response, with or without a Content-Length. */
function audio(bytes: Uint8Array, withLength = true): Response {
  if (withLength) {
    return new Response(bytes.slice(), {
      headers: { "Content-Type": "audio/mpeg", "Content-Length": String(bytes.byteLength) },
    });
  }
  // A stream has no length, like a chunked response.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += 1024 * 1024) controller.enqueue(bytes.slice(i, i + 1024 * 1024));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "audio/mpeg" } });
}

interface EpisodeRow {
  id: string;
  guid: string | null;
  title: string;
  status: string;
  r2_key: string | null;
  duration: number;
  error: string | null;
  pub_date: number | null;
}

async function episodesOf(itemId: string): Promise<EpisodeRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, guid, title, status, r2_key, duration, error, pub_date FROM episodes WHERE item_id = ? ORDER BY pub_date DESC",
  )
    .bind(itemId)
    .all<EpisodeRow>();
  return results;
}

// ─── Parser ─────────────────────────────────────────────────────────────────

describe("feed parser", () => {
  it("reads the show and its episodes, newest first", () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Lore &amp;amp; Legend</title>
  <managingEditor>host@example.com (Aaron Mahnke)</managingEditor>
  <description><![CDATA[<p>Dark <b>history</b>.</p>]]></description>
  <itunes:image href="https://img.example/show.jpg"/>
  <itunes:explicit>yes</itunes:explicit>
  <itunes:category text="Society &amp; Culture"><itunes:category text="Documentary"/></itunes:category>
  <itunes:category text="History"/>
  <itunes:new-feed-url>https://new.example/feed</itunes:new-feed-url>
  <item>
    <title>Older</title><guid>g-1</guid><pubDate>Tue, 12 Feb 2019 08:00:00 +0000</pubDate>
    <enclosure url="https://cdn.example/1.mp3" type="audio/mpeg" length="123"/>
    <itunes:duration>62:03</itunes:duration>
  </item>
  <item>
    <title><![CDATA[Newer: <i>The Tonic</i>]]></title><pubDate>Wed, 13 Feb 2019 08:00:00 GMT</pubDate>
    <content:encoded>Long notes</content:encoded>
    <enclosure url="https://cdn.example/2.m4a?x=1&amp;y=2" type="audio/x-m4a"/>
    <itunes:duration>1:02:03</itunes:duration><itunes:season>2</itunes:season><itunes:episode>7</itunes:episode>
    <itunes:episodeType>Full</itunes:episodeType>
  </item>
  <item><title>Video trailer</title><guid>v</guid><enclosure url="https://cdn.example/t.mp4" type="video/mp4"/></item>
  <item><title>Text post</title><guid>t</guid></item>
  <item><title>Duplicate</title><guid>g-1</guid><enclosure url="https://cdn.example/dup.mp3" type="audio/mpeg"/></item>
</channel>
</rss>`;
    const feed = parseFeed(xml);
    expect(feed).toMatchObject({
      title: "Lore & Legend",
      author: "Aaron Mahnke",
      description: "Dark history.",
      imageUrl: "https://img.example/show.jpg",
      explicit: true,
      genres: ["Society & Culture", "Documentary", "History"],
      newFeedUrl: "https://new.example/feed",
    });
    expect(feed.episodes.map((e) => e.title)).toEqual(["Newer: <i>The Tonic</i>", "Older"]);
    expect(feed.episodes[0]).toMatchObject({
      // No guid: the audio URL stands in.
      guid: "https://cdn.example/2.m4a?x=1&y=2",
      description: "Long notes",
      duration: 3723,
      season: "2",
      episode: "7",
      episodeType: "full",
      enclosureLength: null,
    });
    expect(feed.episodes[1]).toMatchObject({ guid: "g-1", duration: 3723, enclosureLength: 123 });
  });

  it("refuses things that aren't RSS", () => {
    expect(() => parseFeed("<html><body>Hi</body></html>")).toThrow(NotAFeedError);
    expect(() => parseFeed("not xml at all <<<")).toThrow(NotAFeedError);
  });

  it("reads durations, picks extensions and names files", () => {
    expect([parseDuration("1:02:03"), parseDuration("62:03"), parseDuration("3723"), parseDuration("90.5")]).toEqual([
      3723, 3723, 3723, 90.5,
    ]);
    expect([parseDuration(""), parseDuration("about an hour"), parseDuration(null)]).toEqual([0, 0, 0]);
    expect(audioExtension("https://x/ep.M4A?dl=1", null)).toBe("m4a");
    expect(audioExtension("https://track.example/redirect/123", "audio/mpeg")).toBe("mp3");
    expect(audioExtension("https://x/stream", null)).toBe("mp3");
    expect(episodeFileName('Ep 3: "Who?" / Part 1', Date.UTC(2025, 2, 14), "mp3")).toBe(
      "2025-03-14 Ep 3 Who Part 1.mp3",
    );
    expect(episodeFileName("No date", null, "m4a")).toBe("No date.m4a");
    expect(titleKey("Café — The Tonic!")).toBe("cafe the tonic");
  });

  it("checks feed addresses", () => {
    expect(checkFeedUrl(" feed://example.com/rss#top ")).toBe("https://example.com/rss");
    for (const bad of [
      "example.com",
      "ftp://x/feed",
      "http://localhost/feed",
      "http://10.0.0.4/rss",
      "https://u:p@x.com/",
    ]) {
      expect(() => checkFeedUrl(bad), bad).toThrow(FeedError);
    }
  });
});

// ─── Subscribing ────────────────────────────────────────────────────────────

describe("subscribe", () => {
  it("creates a new show with its folder files, and queues the newest downloads", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/${t}.xml`;
    const now = Date.now();
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: `Night Lanterns ${t}`,
            author: "Mira Host",
            image: "https://img.example/art.jpg",
            categories: ["Fiction"],
            items: [
              { title: "One", date: "2025-01-01", url: "https://cdn.example/1.mp3", duration: "10:00" },
              { title: "Two", date: "2025-01-08", url: "https://cdn.example/2.mp3" },
              { title: "Three", date: "2025-01-15", url: "https://cdn.example/3.mp3" },
            ],
          }),
        ),
      "https://img.example/art.jpg": () => new Response(COVER_JPEG, { headers: { "Content-Type": "image/jpeg" } }),
    });
    const { e, sent } = testEnv();
    const result = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 2 }, contributor.id, now);

    const folder = `podcasts/Night Lanterns ${t}/`;
    expect(result).toEqual({
      itemId: await itemIdFor(folder),
      title: `Night Lanterns ${t}`,
      episodes: 3,
      matchedFiles: 0,
      queuedDownloads: 2,
    });
    const episodes = await episodesOf(result.itemId);
    expect(episodes.map((ep) => [ep.title, ep.status])).toEqual([
      ["Three", "queued"],
      ["Two", "queued"],
      ["One", "available"],
    ]);
    expect(episodes[2]!.duration).toBe(600);
    const downloads = sent.filter((j) => j.body.type === "download-episode");
    expect(downloads.map((j) => (j.body as { episodeId: string }).episodeId).sort()).toEqual(
      [episodes[0]!.id, episodes[1]!.id].sort(),
    );
    expect(sent).toContainEqual({ body: { type: "scan-folder", folder, force: true }, delaySeconds: 0 });

    // The folder describes the show on its own (Audiobookshelf's format).
    const meta = JSON.parse(await (await env.LIBRARY.get(`${folder}metadata.json`))!.text());
    expect(meta).toMatchObject({ title: `Night Lanterns ${t}`, author: "Mira Host", feedUrl, genres: ["Fiction"] });
    expect(await env.LIBRARY.head(`${folder}cover.jpg`)).not.toBeNull();

    // The queued rescan picks up the cover; the feed keeps the show alive with no audio.
    await runScanJob(e, folder, true, now);
    const item = await callJson(contributor.caller, `/api/v1/items/${result.itemId}`);
    expect(item).toMatchObject({ title: `Night Lanterns ${t}`, mediaType: "podcast" });
    expect(item.coverUrl).toBeTruthy();
    expect(item.authors.map((a: { name: string }) => a.name)).toEqual(["Mira Host"]);
    expect(item.feed).toMatchObject({ feedUrl, autoDownload: true, keepLatest: null, lastError: null });
    expect(item.episodes).toHaveLength(3);
  });

  it("matches files already in the folder instead of downloading them again", async () => {
    const show = `Old Lore ${tag()}`;
    const folder = `podcasts/${show}/`;
    await seedFolder(folder, {
      "a.mp3": makeMp3({ title: "They Made a Tonic", album: show, year: "2015-03-01", frames: 100 }),
      "b.mp3": makeMp3({ title: "Unboxed!", album: show, year: "2015-03-15", frames: 100 }),
      // Audiobookshelf writes podcasts with a single "author".
      "metadata.json": JSON.stringify({ title: show, author: "Original Host", description: "Kept as written." }),
    });
    const itemId = await itemIdFor(folder);
    const feedUrl = `https://feeds.example/${encodeURIComponent(show)}.xml`;
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: show,
            author: "Feed Host",
            items: [
              { title: "They Made a Tonic", date: "2015-03-01", url: "https://cdn.example/a.mp3" },
              { title: "Unboxed", date: "2015-03-15", url: "https://cdn.example/b.mp3" },
              { title: "Brand New", date: "2015-04-01", url: "https://cdn.example/c.mp3" },
            ],
          }),
        ),
    });
    const { e, sent } = testEnv();
    const result = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 2 }, contributor.id);
    expect(result).toMatchObject({ itemId, matchedFiles: 2, queuedDownloads: 1, episodes: 3 });

    const episodes = await episodesOf(itemId);
    expect(episodes.map((ep) => [ep.title, ep.status, ep.guid !== null, ep.r2_key !== null])).toEqual([
      ["Brand New", "queued", true, false],
      ["Unboxed", "downloaded", true, true],
      ["They Made a Tonic", "downloaded", true, true],
    ]);
    expect(sent.filter((j) => j.body.type === "download-episode")).toHaveLength(1);
    const meta = JSON.parse(await (await env.LIBRARY.get(`${folder}metadata.json`))!.text());
    expect(meta).toMatchObject({ author: "Original Host", description: "Kept as written.", feedUrl });

    // A rescan keeps the feed's titles on matched files.
    await runScanJob(e, folder, true, Date.now());
    expect((await episodesOf(itemId)).map((ep) => ep.title)).toContain("Unboxed");
  });

  it("refuses duplicates, bad addresses and non-feeds through the API", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/api-${t}.xml`;
    mockWeb({
      [feedUrl]: () => xmlResponse(rssFeed({ title: `API Show ${t}`, items: [] })),
      "https://feeds.example/broken": () => new Response("oops", { status: 503 }),
      "https://feeds.example/page": () => new Response("<html><body>Not a feed</body></html>"),
    });
    const jobs = recordingQueue();
    const opts = { env: { JOBS: jobs.queue } };
    await callJson(listener.caller, "/api/v1/podcasts", { json: { feedUrl }, expect: 403, ...opts });
    const ok = await callJson(contributor.caller, "/api/v1/podcasts", {
      json: { feedUrl, downloadLatest: 0 },
      ...opts,
    });
    expect(ok).toMatchObject({ title: `API Show ${t}`, episodes: 0, queuedDownloads: 0 });
    await callJson(contributor.caller, "/api/v1/podcasts", { json: { feedUrl }, expect: 409, ...opts });
    await callJson(contributor.caller, "/api/v1/podcasts", {
      json: { feedUrl: "https://feeds.example/broken" },
      expect: 502,
      ...opts,
    });
    const notFeed = await callJson(contributor.caller, "/api/v1/podcasts", {
      json: { feedUrl: "https://feeds.example/page" },
      expect: 400,
      ...opts,
    });
    expect(notFeed.error.message).toMatch(/isn't a podcast RSS feed/);
    await callJson(contributor.caller, "/api/v1/podcasts", {
      json: { feedUrl: "http://192.168.1.10/feed.xml" },
      expect: 400,
      ...opts,
    });
  });

  it("previews a feed and searches the directory", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/preview-${t}.xml`;
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: `Preview Show ${t}`,
            author: "Pat",
            items: [1, 2, 3, 4].map((n) => ({
              title: `Ep ${n}`,
              date: `2025-02-0${n}`,
              url: `https://cdn.example/${n}.mp3`,
            })),
          }),
        ),
      "https://itunes.apple.com/search": () =>
        Response.json({
          results: [
            {
              collectionName: `Preview Show ${t}`,
              artistName: "Pat",
              feedUrl: feedUrl.replace("https:", "http:"),
              trackCount: 4,
            },
            { collectionName: "Apple Exclusive", artistName: "Nobody" },
          ],
        }),
    });
    const preview = await callJson(contributor.caller, `/api/v1/podcasts/preview?url=${encodeURIComponent(feedUrl)}`);
    expect(preview).toMatchObject({
      title: `Preview Show ${t}`,
      author: "Pat",
      episodeCount: 4,
      subscribedItemId: null,
    });
    expect(preview.latestEpisodes.map((e: { title: string }) => e.title)).toEqual(["Ep 4", "Ep 3", "Ep 2"]);

    const { itemId } = await subscribe(testEnv().e, { feedUrl, autoDownload: false, downloadLatest: 0 }, admin.id);
    const search = await callJson(contributor.caller, `/api/v1/podcasts/search?term=preview`);
    // Shows without a public feed are left out; the http:// address still counts as subscribed.
    expect(search.results).toEqual([
      expect.objectContaining({ title: `Preview Show ${t}`, episodeCount: 4, subscribedItemId: itemId }),
    ]);
    await callJson(listener.caller, `/api/v1/podcasts/search?term=x`, { expect: 403 });
  });

  it("falls back to fyyd when Apple Podcasts rate-limits (429)", async () => {
    mockWeb({
      "https://itunes.apple.com/search": () => new Response("", { status: 429 }),
      "https://api.fyyd.de/0.2/search/podcast": () =>
        Response.json({
          data: [
            {
              title: "Fallback Show",
              author: "Host",
              xmlURL: "https://feeds.example/fallback.xml",
              imgURL: "https://img.example/cover.jpg",
              episode_count: 12,
            },
            { title: "No Feed" },
          ],
        }),
    });
    const search = await callJson(contributor.caller, `/api/v1/podcasts/search?term=fallback`);
    expect(search.results).toEqual([
      {
        title: "Fallback Show",
        author: "Host",
        feedUrl: "https://feeds.example/fallback.xml",
        coverUrl: "https://img.example/cover.jpg",
        genre: null,
        episodeCount: 12,
        subscribedItemId: null,
      },
    ]);
  });

  it("returns 502 when both podcast directories fail", async () => {
    mockWeb({
      "https://itunes.apple.com/search": () => new Response("", { status: 429 }),
      "https://api.fyyd.de/0.2/search/podcast": () => new Response("", { status: 500 }),
    });
    await callJson(contributor.caller, `/api/v1/podcasts/search?term=down`, { expect: 502 });
  });
});

// ─── Downloads ──────────────────────────────────────────────────────────────

describe("episode downloads", () => {
  /** Subscribe to a one-episode feed whose audio is served by `serve`. */
  async function oneEpisodeShow(serve: () => Response, extra: Record<string, () => Response> = {}) {
    const t = tag();
    const feedUrl = `https://feeds.example/dl-${t}.xml`;
    const audioUrl = `https://cdn.example/dl-${t}/episode.mp3`;
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: `Download Show ${t}`,
            items: [{ title: "The Feed Title", date: "2025-05-02", url: audioUrl, description: "From the feed" }],
          }),
        ),
      [audioUrl]: serve,
      ...extra,
    });
    const { e, sent } = testEnv();
    const result = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 1 }, contributor.id);
    const job = sent.find((j) => j.body.type === "download-episode")!.body as { episodeId: string };
    return { e, sent, ...result, episodeId: job.episodeId, folder: `podcasts/Download Show ${t}/` };
  }

  it("streams a file with a known length into the show folder, then the scan reads it", async () => {
    const mp3 = makeMp3({ title: "A tag title", album: "x", frames: 150 });
    const show = await oneEpisodeShow(() => audio(mp3));
    expect(await downloadEpisode(show.e, show.episodeId)).toBe("downloaded");

    const key = `${show.folder}2025-05-02 The Feed Title.mp3`;
    const [ep] = await episodesOf(show.itemId);
    expect(ep).toMatchObject({ status: "downloaded", r2_key: key, error: null });
    const stored = await env.LIBRARY.get(key);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(mp3);
    expect(stored!.httpMetadata?.contentType).toBe("audio/mpeg");

    await runScanJob(show.e, show.folder, true, Date.now());
    const [scanned] = await episodesOf(show.itemId);
    // The feed's title stays; the length now comes from the file.
    expect(scanned).toMatchObject({ title: "The Feed Title", status: "downloaded" });
    expect(scanned!.duration).toBeCloseTo(mp3Seconds(150), 1);
    expect(await downloadEpisode(show.e, show.episodeId)).toBe("already-here");
  });

  it("uploads in parts when the length is unknown", async () => {
    const MiB = 1024 * 1024;
    const bytes = new Uint8Array(11 * MiB).map((_, i) => i % 251);
    const show = await oneEpisodeShow(() => audio(bytes, false));
    expect(await downloadEpisode(show.e, show.episodeId, Date.now(), undefined, 5 * MiB)).toBe("downloaded");
    const [ep] = await episodesOf(show.itemId);
    const stored = await env.LIBRARY.get(ep!.r2_key!);
    expect(stored!.size).toBe(bytes.byteLength);
    // Compare digests: a failed toEqual on 11 MB would try to print the whole diff.
    expect(await sha256(await stored!.arrayBuffer())).toBe(await sha256(bytes));
  });

  it("aborts a multipart upload that fails part-way", async () => {
    const key = `podcasts/Abort ${tag()}/x.mp3`;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    await expect(uploadInParts(env.LIBRARY, key, failing, {}, 5 * 1024 * 1024)).rejects.toThrow("connection reset");
    expect(await env.LIBRARY.head(key)).toBeNull();
  });

  it("fails for good on 404 or a web page, and retries server errors", async () => {
    const gone = await oneEpisodeShow(() => new Response("missing", { status: 404 }));
    expect(await downloadEpisode(gone.e, gone.episodeId)).toBe("failed");
    expect((await episodesOf(gone.itemId))[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/404/) });

    const page = await oneEpisodeShow(
      () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    );
    expect(await downloadEpisode(page.e, page.episodeId)).toBe("failed");
    expect((await episodesOf(page.itemId))[0]!.error).toMatch(/web page/);

    const busy = await oneEpisodeShow(() => new Response("busy", { status: 503 }));
    await expect(downloadEpisode(busy.e, busy.episodeId)).rejects.toThrow(/503/);
    expect((await episodesOf(busy.itemId))[0]).toMatchObject({
      status: "queued",
      error: expect.stringMatching(/^Retrying: /),
    });

    // After the last retry the dead-letter queue keeps the reason.
    await handleDeadLetters(
      { messages: [{ body: { type: "download-episode", episodeId: busy.episodeId } }], ackAll() {} } as never,
      env,
    );
    expect((await episodesOf(busy.itemId))[0]).toMatchObject({
      status: "failed",
      error: "Gave up: The episode's server answered HTTP 503.",
    });
  });

  it("downloads and deletes single episodes through the API", async () => {
    const mp3 = makeMp3({ title: "x", album: "x", frames: 50 });
    const show = await oneEpisodeShow(() => audio(mp3));
    const jobs = recordingQueue();
    const opts = { env: { JOBS: jobs.queue } };
    await callJson(listener.caller, `/api/v1/episodes/${show.episodeId}/download`, {
      method: "POST",
      expect: 403,
      ...opts,
    });
    expect(
      await callJson(contributor.caller, `/api/v1/episodes/${show.episodeId}/download`, { method: "POST", ...opts }),
    ).toEqual({ queued: 1 });
    expect(jobs.sent).toEqual([{ body: { type: "download-episode", episodeId: show.episodeId } }]);

    await downloadEpisode(show.e, show.episodeId);
    await callJson(contributor.caller, `/api/v1/episodes/${show.episodeId}/download`, {
      method: "POST",
      expect: 409,
      ...opts,
    });
    const [ep] = await episodesOf(show.itemId);
    await callJson(contributor.caller, `/api/v1/episodes/${show.episodeId}/audio`, {
      method: "DELETE",
      expect: 403,
      ...opts,
    });
    await callJson(admin.caller, `/api/v1/episodes/${show.episodeId}/audio`, { method: "DELETE", ...opts });
    expect(await env.LIBRARY.head(ep!.r2_key!)).toBeNull();
    expect((await episodesOf(show.itemId))[0]).toMatchObject({ status: "available", r2_key: null });
  });
});

// ─── Feed checks ────────────────────────────────────────────────────────────

describe("feed checks", () => {
  it("asks only for changes, adds new episodes and downloads recent ones", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/check-${t}.xml`;
    const base = [{ title: "First", date: "2025-01-01", url: "https://cdn.example/c1.mp3" }];
    let version = 1;
    const recent = new Date(Date.now() - DAY).toISOString();
    const { requests } = mockWeb({
      [feedUrl]: (req) => {
        if (version === 1 && req.headers.get("If-None-Match") === '"v1"') return new Response(null, { status: 304 });
        if (version === 1) return xmlResponse(rssFeed({ title: `Check Show ${t}`, items: base }), '"v1"');
        if (version === 2) {
          return xmlResponse(
            rssFeed({
              title: `Check Show ${t}`,
              items: [
                ...base,
                { title: "Fresh", date: recent, url: "https://cdn.example/c2.mp3" },
                { title: "Back catalog", date: "2019-06-01", url: "https://cdn.example/c0.mp3" },
              ],
            }),
            '"v2"',
          );
        }
        return new Response("down", { status: 500 });
      },
    });
    const { e, sent } = testEnv();
    const { itemId } = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 0 }, contributor.id);

    expect(await checkFeed(e, itemId)).toEqual({ newEpisodes: 0, queuedDownloads: 0, error: null });
    expect(requests.at(-1)!.headers.get("If-None-Match")).toBe('"v1"');

    version = 2;
    expect(await checkFeed(e, itemId)).toEqual({ newEpisodes: 2, queuedDownloads: 1, error: null });
    const byTitle = Object.fromEntries((await episodesOf(itemId)).map((ep) => [ep.title, ep.status]));
    expect(byTitle).toEqual({ First: "available", Fresh: "queued", "Back catalog": "available" });
    expect(sent.filter((j) => j.body.type === "download-episode")).toHaveLength(1);

    // A broken feed is noted on the show, not thrown.
    version = 3;
    const failed = await checkFeed(e, itemId);
    expect(failed?.error).toMatch(/HTTP 500/);
    const item = await callJson(contributor.caller, `/api/v1/items/${itemId}`);
    expect(item.feed.lastError).toMatch(/HTTP 500/);
    await callJson(contributor.caller, `/api/v1/podcasts/${itemId}/check`, { method: "POST", expect: 502 });
  });

  it("queues a check for every feed that's due (the hourly cron)", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/cron-${t}.xml`;
    mockWeb({ [feedUrl]: () => xmlResponse(rssFeed({ title: `Cron Show ${t}`, items: [] })) });
    const { e, sent } = testEnv();
    const now = Date.now();
    const { itemId } = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 0 }, contributor.id, now);

    sent.length = 0;
    await queueDueFeedChecks(e, now + 10 * 60_000);
    expect(sent.some((j) => j.body.type === "check-feed" && j.body.itemId === itemId)).toBe(false);
    await queueDueFeedChecks(e, now + 2 * 3600_000);
    expect(sent.some((j) => j.body.type === "check-feed" && j.body.itemId === itemId)).toBe(true);
  });
});

// ─── Settings and unsubscribe ───────────────────────────────────────────────

describe("show settings", () => {
  it("keeps only the latest downloads, sparing library files and episodes someone is listening to", async () => {
    const show = `Keep Show ${tag()}`;
    const folder = `podcasts/${show}/`;
    const titles = ["Ep A", "Ep B", "Ep C", "Ep D"];
    const files: Record<string, Uint8Array> = {};
    titles.forEach((title, i) => {
      files[`${i}.mp3`] = makeMp3({ title, album: show, year: `2025-0${i + 1}-01`, frames: 50 });
    });
    await seedFolder(folder, files);
    const feedUrl = `https://feeds.example/keep-${tag()}.xml`;
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: show,
            items: titles.map((title, i) => ({
              title,
              date: `2025-0${i + 1}-01`,
              url: `https://cdn.example/k${i}.mp3`,
            })),
          }),
        ),
    });
    const { e } = testEnv();
    const { itemId } = await subscribe(e, { feedUrl, autoDownload: true, downloadLatest: 0 }, contributor.id);
    const before = await episodesOf(itemId);
    // All four files were matched to the feed. Make B, C and D look like
    // AuraWeb downloaded them (downloads tag objects with their episode id);
    // A stays a file that was already in the library.
    for (const title of ["Ep B", "Ep C", "Ep D"]) {
      const ep = before.find((x) => x.title === title)!;
      const obj = (await env.LIBRARY.get(ep.r2_key!))!;
      await env.LIBRARY.put(ep.r2_key!, await obj.arrayBuffer(), { customMetadata: { episodeId: ep.id } });
    }
    const epB = before.find((ep) => ep.title === "Ep B")!;
    // Someone is part-way through Ep B.
    await env.DB.prepare(
      `INSERT INTO media_progress (user_id, item_id, episode_id, position, duration, progress, is_finished,
         started_at, client_updated_at, updated_at) VALUES (?, ?, ?, 10, 20, 0.5, 0, 1, 1, 1)`,
    )
      .bind(listener.id, itemId, epB.id)
      .run();

    const jobs = recordingQueue();
    const info = await callJson(contributor.caller, `/api/v1/podcasts/${itemId}/feed`, {
      method: "PATCH",
      json: { keepLatest: 1, autoDownload: false },
      env: { JOBS: jobs.queue },
    });
    expect(info).toMatchObject({ feedUrl, autoDownload: false, keepLatest: 1 });
    const after = Object.fromEntries((await episodesOf(itemId)).map((ep) => [ep.title, ep.status]));
    // D is the newest; C is an older download (deleted); B is in progress; A was never downloaded by AuraWeb.
    expect(after).toEqual({ "Ep D": "downloaded", "Ep C": "available", "Ep B": "downloaded", "Ep A": "downloaded" });
    const byTitle = (t: string) => before.find((ep) => ep.title === t)!;
    expect(await env.LIBRARY.head(byTitle("Ep C").r2_key!)).toBeNull();
    expect(await env.LIBRARY.head(byTitle("Ep A").r2_key!)).not.toBeNull();
    await callJson(listener.caller, `/api/v1/podcasts/${itemId}/feed`, { method: "PATCH", json: {}, expect: 403 });
  });

  it("unsubscribes: downloads stay as files; a show with none is removed", async () => {
    // A show with one downloaded file and one feed-only episode.
    const show = `Unsub Show ${tag()}`;
    const folder = `podcasts/${show}/`;
    await seedFolder(folder, { "x.mp3": makeMp3({ title: "Kept", album: show, year: "2025-01-01", frames: 50 }) });
    const feedUrl = `https://feeds.example/unsub-${tag()}.xml`;
    const emptyUrl = `https://feeds.example/unsub-empty-${tag()}.xml`;
    const emptyTitle = `Never Downloaded ${tag()}`;
    mockWeb({
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: show,
            items: [
              { title: "Kept", date: "2025-01-01", url: "https://cdn.example/u1.mp3" },
              { title: "Feed only", date: "2025-02-01", url: "https://cdn.example/u2.mp3" },
            ],
          }),
        ),
      [emptyUrl]: () =>
        xmlResponse(rssFeed({ title: emptyTitle, items: [{ title: "Nope", url: "https://cdn.example/n.mp3" }] })),
    });
    const { e } = testEnv();
    const withFiles = await subscribe(e, { feedUrl, autoDownload: false, downloadLatest: 0 }, contributor.id);
    const empty = await subscribe(e, { feedUrl: emptyUrl, autoDownload: false, downloadLatest: 0 }, contributor.id);

    const jobs = recordingQueue();
    const opts = { method: "DELETE", env: { JOBS: jobs.queue } };
    await callJson(contributor.caller, `/api/v1/podcasts/${withFiles.itemId}/feed`, { ...opts, expect: 403 });
    expect(await callJson(admin.caller, `/api/v1/podcasts/${withFiles.itemId}/feed`, opts)).toEqual({
      ok: true,
      removedShow: false,
    });
    expect((await episodesOf(withFiles.itemId)).map((ep) => [ep.title, ep.guid])).toEqual([["Kept", null]]);

    expect(await callJson(admin.caller, `/api/v1/podcasts/${empty.itemId}/feed`, opts)).toEqual({
      ok: true,
      removedShow: true,
    });
    await callJson(admin.caller, `/api/v1/items/${empty.itemId}`, { expect: 404 });
    const left = await env.LIBRARY.list({ prefix: `podcasts/${emptyTitle}/` });
    expect(left.objects).toEqual([]);
    await callJson(admin.caller, `/api/v1/podcasts/${empty.itemId}/feed`, { ...opts, expect: 404 });
  });

  it("allows power_user to search, preview, subscribe, manage feed settings, check and download episodes", async () => {
    const t = tag();
    const feedUrl = `https://feeds.example/pu-${t}.xml`;
    const audioUrl = `https://cdn.example/pu-${t}/ep1.mp3`;
    const mp3 = makeMp3({ title: "PU Ep", album: "PU Show", frames: 50 });
    mockWeb({
      "https://itunes.apple.com/search": () =>
        Response.json({
          results: [{ collectionName: `PU Show ${t}`, artistName: "Host", feedUrl, trackCount: 1 }],
        }),
      [feedUrl]: () =>
        xmlResponse(
          rssFeed({
            title: `PU Show ${t}`,
            items: [{ title: "Ep 1", date: "2025-05-01", url: audioUrl }],
          }),
        ),
      [audioUrl]: () => audio(mp3),
    });

    const search = await callJson(powerUser.caller, `/api/v1/podcasts/search?term=pu`);
    expect(search.results).toHaveLength(1);
    const preview = await callJson(powerUser.caller, `/api/v1/podcasts/preview?url=${encodeURIComponent(feedUrl)}`);
    expect(preview.title).toBe(`PU Show ${t}`);

    const jobs = recordingQueue();
    const sub = await callJson(powerUser.caller, "/api/v1/podcasts", {
      json: { feedUrl, autoDownload: true, downloadLatest: 0 },
      env: { JOBS: jobs.queue },
    });
    expect(sub.itemId).toBeTruthy();

    const feed = await callJson(powerUser.caller, `/api/v1/podcasts/${sub.itemId}/feed`, {
      method: "PATCH",
      json: { keepLatest: 2, autoDownload: false },
      env: { JOBS: jobs.queue },
    });
    expect(feed.keepLatest).toBe(2);

    const check = await callJson(powerUser.caller, `/api/v1/podcasts/${sub.itemId}/check`, { method: "POST" });
    expect(check).toEqual({ newEpisodes: 0, queuedDownloads: 0 });

    const [ep] = await episodesOf(sub.itemId);
    const queued = await callJson(powerUser.caller, `/api/v1/episodes/${ep!.id}/download`, {
      method: "POST",
      env: { JOBS: jobs.queue },
    });
    expect(queued).toEqual({ queued: 1 });

    await downloadEpisode(testEnv().e, ep!.id);
    await callJson(powerUser.caller, `/api/v1/episodes/${ep!.id}/audio`, { method: "DELETE", expect: 403 });
    await callJson(powerUser.caller, `/api/v1/podcasts/${sub.itemId}/feed`, { method: "DELETE", expect: 403 });
  });
});

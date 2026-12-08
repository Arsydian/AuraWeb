/**
 * Network side of podcasts: fetch a feed (conditionally), fetch a show's
 * cover image, and search Apple's podcast directory.
 *
 * Feed URLs come from people (pasted or picked from search), so they're
 * checked before use: http(s) only, no credentials, no local addresses.
 * Everything here takes a `fetch` function so tests can answer with fixtures.
 */
import { COVER_TYPES } from "../metadata/providers";
import { USER_AGENT } from "../metadata/providers/common";
import { sniffImageType } from "../metadata/edit";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** The global fetch, looked up per call (workerd needs it unbound; tests spy on it). */
export const defaultFetch: FetchFn = (input, init) => globalThis.fetch(input, init);

/** Largest feed read (a 1,000-episode feed with long show notes is ~10 MB). */
export const MAX_FEED_BYTES = 25 * 1024 * 1024;

/** Largest show cover accepted. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * A problem with a feed, worded for people. `transient` problems (timeouts,
 * 5xx) are worth retrying later; the others need a different URL.
 */
export class FeedError extends Error {
  constructor(
    message: string,
    readonly transient = false,
  ) {
    super(message);
  }
}

// ─── URL checks ─────────────────────────────────────────────────────────────

/** Hostnames that point back at the machine or a private network. */
function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) return true; // IPv6 literals: feeds are published by name
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Check and normalize a feed URL typed or pasted by someone.
 * "feed://" and "itpc://" (old podcast-app links) become https.
 * @throws FeedError with a sentence to show
 */
export function checkFeedUrl(raw: string): string {
  const trimmed = raw.trim().replace(/^(feed|itpc|pcast):\/\//i, "https://");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new FeedError("That isn't a web address. Paste the show's RSS feed URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new FeedError("Feed addresses start with https://.");
  if (url.username || url.password)
    throw new FeedError("Feed addresses with a user name or password aren't supported.");
  if (isLocalHost(url.hostname)) throw new FeedError("That address points at a private network.");
  url.hash = "";
  return url.href;
}

// ─── Feeds ──────────────────────────────────────────────────────────────────

/** Validators from the last fetch, sent back so unchanged feeds answer 304. */
export interface FeedValidators {
  etag: string | null;
  lastModified: string | null;
}

export interface FetchedFeed extends FeedValidators {
  xml: string;
}

/**
 * Fetch a feed. With validators, an unchanged feed answers 304 and costs
 * almost nothing, which is what makes hourly checks of every show cheap.
 * @returns the XML and new validators, or "not-modified"
 * @throws FeedError
 */
export async function fetchFeed(
  url: string,
  validators: FeedValidators | null,
  fetchFn: FetchFn = defaultFetch,
): Promise<FetchedFeed | "not-modified"> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5",
  };
  if (validators?.etag) headers["If-None-Match"] = validators.etag;
  if (validators?.lastModified) headers["If-Modified-Since"] = validators.lastModified;

  let res: Response;
  try {
    res = await fetchFn(url, { headers, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    const timedOut = (err as Error).name === "TimeoutError";
    throw new FeedError(timedOut ? "The feed took too long to answer." : "Couldn't reach the feed.", true);
  }
  if (res.status === 304) return "not-modified";
  if (res.status === 404 || res.status === 410) {
    throw new FeedError(`The feed is gone (HTTP ${res.status}). The show may have moved.`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new FeedError(`The feed refused access (HTTP ${res.status}). Private feeds need their full URL.`);
  }
  if (!res.ok)
    throw new FeedError(`The feed server answered HTTP ${res.status}.`, res.status >= 500 || res.status === 429);

  const declared = Number(res.headers.get("Content-Length") ?? "0");
  if (declared > MAX_FEED_BYTES) throw new FeedError("The feed is too large to read.");
  const xml = await res.text();
  if (xml.length > MAX_FEED_BYTES) throw new FeedError("The feed is too large to read.");
  return { xml, etag: res.headers.get("ETag"), lastModified: res.headers.get("Last-Modified") };
}

// ─── Cover images ───────────────────────────────────────────────────────────

/**
 * Download a show's artwork for its folder.
 * @returns the bytes, type and extension, or null if it isn't a usable image
 */
export async function fetchImage(
  url: string,
  fetchFn: FetchFn = defaultFetch,
): Promise<{ data: Uint8Array; type: string; ext: string } | null> {
  try {
    checkFeedUrl(url);
    const res = await fetchFn(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok || Number(res.headers.get("Content-Length") ?? "0") > MAX_IMAGE_BYTES) return null;
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength < 100 || data.byteLength > MAX_IMAGE_BYTES) return null;
    // Trust the bytes, not the Content-Type header.
    const type = sniffImageType(data);
    return type ? { data, type, ext: COVER_TYPES[type]! } : null;
  } catch {
    return null;
  }
}

// ─── Apple Podcasts search ──────────────────────────────────────────────────

/** One show from Apple's directory. */
export interface DirectoryShow {
  title: string;
  author: string | null;
  feedUrl: string;
  coverUrl: string | null;
  genre: string | null;
  episodeCount: number | null;
}

interface ItunesPodcast {
  collectionName?: string;
  artistName?: string;
  feedUrl?: string;
  artworkUrl600?: string;
  artworkUrl100?: string;
  primaryGenreName?: string;
  trackCount?: number;
}

interface FyydPodcast {
  title?: string;
  author?: string;
  xmlURL?: string;
  imgURL?: string;
  layoutImageURL?: string;
  thumbImageURL?: string;
  episode_count?: number;
}

type DirectoryLookup = { ok: true; shows: DirectoryShow[] } | { ok: false; reason: string };

async function fetchDirectoryJson<T>(url: string, fetchFn: FetchFn): Promise<{ ok: true; data: T } | { ok: false; reason: string }> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  try {
    return { ok: true, data: (await res.json()) as T };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
}

async function searchAppleDirectory(term: string, fetchFn: FetchFn): Promise<DirectoryLookup> {
  const url = `https://itunes.apple.com/search?${new URLSearchParams({
    media: "podcast",
    entity: "podcast",
    limit: "25",
    term,
  })}`;
  const res = await fetchDirectoryJson<{ results?: ItunesPodcast[] }>(url, fetchFn);
  if (!res.ok) return res;
  const shows = (res.data.results ?? [])
    .filter((r): r is ItunesPodcast & { feedUrl: string; collectionName: string } => !!r.feedUrl && !!r.collectionName)
    .map((r) => ({
      title: r.collectionName,
      author: r.artistName ?? null,
      feedUrl: r.feedUrl,
      coverUrl: r.artworkUrl600 ?? r.artworkUrl100 ?? null,
      genre: r.primaryGenreName ?? null,
      episodeCount: typeof r.trackCount === "number" ? r.trackCount : null,
    }));
  return { ok: true, shows };
}

async function searchFyydDirectory(term: string, fetchFn: FetchFn): Promise<DirectoryLookup> {
  const url = `https://api.fyyd.de/0.2/search/podcast?${new URLSearchParams({
    term,
    count: "25",
  })}`;
  const res = await fetchDirectoryJson<{ data?: FyydPodcast[] }>(url, fetchFn);
  if (!res.ok) return res;
  const shows = (res.data.data ?? [])
    .filter((r): r is FyydPodcast & { xmlURL: string; title: string } => !!r.xmlURL && !!r.title)
    .map((r) => ({
      title: r.title,
      author: r.author || null,
      feedUrl: r.xmlURL,
      coverUrl: r.imgURL || r.layoutImageURL || r.thumbImageURL || null,
      genre: null,
      episodeCount: typeof r.episode_count === "number" ? r.episode_count : null,
    }));
  return { ok: true, shows };
}

/**
 * Search Apple's podcast directory (no key needed), falling back to fyyd when
 * Apple rate-limits or errors. Shows without a public feed are left out.
 * @throws FeedError when neither directory can be reached
 */
export async function searchDirectory(term: string, fetchFn: FetchFn = defaultFetch): Promise<DirectoryShow[]> {
  const apple = await searchAppleDirectory(term, fetchFn);
  if (apple.ok) return apple.shows;

  console.warn(JSON.stringify({ event: "podcast_search_fallback", provider: "apple", reason: apple.reason }));
  const fyyd = await searchFyydDirectory(term, fetchFn);
  if (fyyd.ok) return fyyd.shows;

  throw new FeedError("Podcast directory search is temporarily unavailable. Try again in a minute, or paste the feed URL.", true);
}

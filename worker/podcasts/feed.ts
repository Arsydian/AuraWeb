/**
 * Podcast RSS: parse a feed into a show and its episodes.
 *
 * Feeds in the wild are messy, so the parser is forgiving: titles may be
 * HTML-escaped twice, guids may be missing, durations come in four formats,
 * and some items have no audio (trailers as video, text-only posts). Items
 * without an audio enclosure are skipped; everything else is kept.
 *
 * Pure functions (no network), so tests feed it fixture XML directly.
 */
import { XMLParser } from "fast-xml-parser";
import { AUDIO_EXTENSIONS, cleanSegment, extension } from "../../shared/upload-rules";
import { decodeEntities, htmlToText, squish } from "../lib/text";

// ─── Types ──────────────────────────────────────────────────────────────────

/** One episode as the feed describes it. */
export interface FeedEpisode {
  /** The feed's guid, or the audio URL when the feed has none. Stable across checks. */
  guid: string;
  title: string;
  /** As published (often HTML); the web app shows it as plain text. */
  description: string | null;
  /** Epoch ms, or null when the date is missing or unreadable. */
  pubDate: number | null;
  season: string | null;
  episode: string | null;
  /** "full", "trailer" or "bonus" (itunes:episodeType). */
  episodeType: string | null;
  explicit: boolean;
  enclosureUrl: string;
  enclosureType: string | null;
  enclosureLength: number | null;
  /** Seconds from itunes:duration; 0 when unknown (the real length comes from the file). */
  duration: number;
}

/** A parsed feed: the show, then its episodes newest first. */
export interface ParsedFeed {
  title: string;
  author: string | null;
  /** Plain text. */
  description: string | null;
  imageUrl: string | null;
  link: string | null;
  language: string | null;
  explicit: boolean;
  genres: string[];
  /** itunes:new-feed-url: the publisher moved the feed here. */
  newFeedUrl: string | null;
  episodes: FeedEpisode[];
}

/** The text isn't a podcast feed at all. */
export class NotAFeedError extends Error {}

/** Longest description kept per episode (some feeds paste whole transcripts). */
const MAX_DESCRIPTION = 20_000;

// ─── Parsing ────────────────────────────────────────────────────────────────

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  // Keep every value as a string: "0042" episode numbers, "1.0" versions.
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  htmlEntities: true,
  // Elements that may repeat are always arrays, so one item reads like many.
  isArray: (name) => ["item", "enclosure", "itunes:category", "category"].includes(name),
});

/** Text content of a parsed node: a string, or an element with attributes ("#text"). */
function text(node: unknown): string | null {
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "string") return node.trim() || null;
  if (typeof node === "number") return String(node);
  if (node && typeof node === "object" && "#text" in node) return text((node as Record<string, unknown>)["#text"]);
  return null;
}

/** An attribute of a parsed element ("@_href"), or null. */
function attr(node: unknown, name: string): string | null {
  if (Array.isArray(node)) return attr(node[0], name);
  if (!node || typeof node !== "object") return null;
  const value = (node as Record<string, unknown>)[`@_${name}`];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A title or name: entities decoded (feeds often double-escape), spaces collapsed. */
function cleanText(value: string | null): string | null {
  if (!value) return null;
  // Decode twice: "&amp;amp;" shows up in real feeds.
  const out = squish(decodeEntities(decodeEntities(value)));
  return out || null;
}

/** "yes", "true", "explicit" mean explicit; anything else doesn't. */
function isExplicit(value: string | null): boolean {
  return value !== null && /^(yes|true|explicit)$/i.test(value);
}

/**
 * Parse itunes:duration: "1:02:03", "62:03", "3723" or "3723.5".
 * @returns seconds, or 0 when missing or unreadable
 */
export function parseDuration(value: string | null): number {
  if (!value) return 0;
  const parts = value.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return 0;
  return parts.reduce((total, p) => total * 60 + Number(p), 0);
}

/** RFC 822 dates ("Tue, 12 Feb 2019 08:00:00 +0000") and ISO dates; null if unreadable. */
function parseDate(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** "jane@example.com (Jane Doe)" → "Jane Doe"; plain names pass through. */
function personName(value: string | null): string | null {
  if (!value) return null;
  const inParens = /\(([^)]+)\)\s*$/.exec(value);
  if (inParens) return cleanText(inParens[1]!);
  return value.includes("@") ? null : cleanText(value);
}

/** Every itunes:category text, including nested sub-categories, without repeats. */
function categories(nodes: unknown): string[] {
  const out: string[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      const name = cleanText(attr(node, "text"));
      if (name && !out.includes(name)) out.push(name);
      if (node && typeof node === "object") walk((node as Record<string, unknown>)["itunes:category"]);
    }
  };
  walk(nodes);
  return out;
}

/** True when an enclosure is audio we can play (not video, not a PDF). */
function isAudioEnclosure(url: string, type: string | null): boolean {
  if (type) {
    const t = type.toLowerCase();
    if (t.startsWith("audio/")) return true;
    if (t.startsWith("video/") || t.startsWith("image/") || t.startsWith("text/") || t === "application/pdf") {
      return false;
    }
  }
  return AUDIO_EXTENSIONS.has(urlExtension(url));
}

/** Lower-case extension of a URL's path ("mp3"), ignoring the query string. */
export function urlExtension(url: string): string {
  try {
    return extension(new URL(url).pathname);
  } catch {
    return "";
  }
}

/** Parse one <item>; null when it has no playable audio. */
function parseItem(item: Record<string, unknown>): FeedEpisode | null {
  const enclosure = (item.enclosure as unknown[] | undefined)?.find((e) => {
    const url = attr(e, "url");
    return url !== null && isAudioEnclosure(url, attr(e, "type"));
  });
  const enclosureUrl = attr(enclosure, "url");
  if (!enclosureUrl) return null;

  const pubDate = parseDate(text(item.pubDate) ?? text(item["dc:date"]));
  const title = cleanText(text(item.title) ?? text(item["itunes:title"])) ?? "Untitled episode";
  const description = text(item.description) ?? text(item["itunes:summary"]) ?? text(item["content:encoded"]);
  const length = Number(attr(enclosure, "length"));
  return {
    // No guid: the audio URL is the next most stable identifier.
    guid: (text(item.guid) ?? enclosureUrl).slice(0, 500),
    title: title.slice(0, 500),
    description: description ? description.slice(0, MAX_DESCRIPTION) : null,
    pubDate,
    season: text(item["itunes:season"]),
    episode: text(item["itunes:episode"]),
    episodeType: text(item["itunes:episodeType"])?.toLowerCase() ?? null,
    explicit: isExplicit(text(item["itunes:explicit"])),
    enclosureUrl,
    enclosureType: attr(enclosure, "type"),
    enclosureLength: Number.isFinite(length) && length > 0 ? length : null,
    duration: parseDuration(text(item["itunes:duration"])),
  };
}

/**
 * Parse RSS feed XML.
 * @throws NotAFeedError when the text isn't RSS with a channel
 */
export function parseFeed(xml: string): ParsedFeed {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    throw new NotAFeedError("The feed isn't valid XML.");
  }
  const channel = (doc.rss as Record<string, unknown> | undefined)?.channel as Record<string, unknown> | undefined;
  if (!channel || typeof channel !== "object") {
    throw new NotAFeedError("That address isn't a podcast RSS feed.");
  }

  // Episodes: first occurrence of each guid wins; newest first, undated last.
  const seen = new Set<string>();
  const episodes: FeedEpisode[] = [];
  for (const raw of (channel.item as Array<Record<string, unknown>> | undefined) ?? []) {
    const ep = raw && typeof raw === "object" ? parseItem(raw) : null;
    if (!ep || seen.has(ep.guid)) continue;
    seen.add(ep.guid);
    episodes.push(ep);
  }
  episodes.sort((a, b) => (b.pubDate ?? -Infinity) - (a.pubDate ?? -Infinity));

  const description = text(channel.description) ?? text(channel["itunes:summary"]);
  const owner = channel["itunes:owner"] as Record<string, unknown> | undefined;
  return {
    title: cleanText(text(channel.title)) ?? "Untitled podcast",
    author:
      cleanText(text(channel["itunes:author"])) ??
      personName(text(channel.managingEditor)) ??
      cleanText(text(owner?.["itunes:name"])),
    description: description ? htmlToText(description) || null : null,
    imageUrl: attr(channel["itunes:image"], "href") ?? text((channel.image as Record<string, unknown>)?.url),
    link: text(channel.link),
    language: text(channel.language),
    explicit: isExplicit(text(channel["itunes:explicit"])),
    genres: categories(channel["itunes:category"]),
    newFeedUrl: text(channel["itunes:new-feed-url"]),
    episodes,
  };
}

// ─── Naming ─────────────────────────────────────────────────────────────────

/** Extensions for common podcast audio types. */
const TYPE_EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/x-mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/x-aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

/**
 * File extension for an episode's audio: from the URL when it names a known
 * audio type, else from the declared type, else "mp3" (by far the most common).
 */
export function audioExtension(url: string, type: string | null): string {
  const fromUrl = urlExtension(url);
  if (AUDIO_EXTENSIONS.has(fromUrl)) return fromUrl;
  const fromType = type ? TYPE_EXTENSIONS[type.split(";")[0]!.trim().toLowerCase()] : undefined;
  return fromType ?? "mp3";
}

/**
 * File name for a downloaded episode: "2025-03-14 Episode Title.mp3".
 * The date first keeps a show folder sorted in publishing order.
 */
export function episodeFileName(title: string, pubDate: number | null, ext: string): string {
  const date = pubDate === null ? "" : `${new Date(pubDate).toISOString().slice(0, 10)} `;
  const name = cleanSegment(`${date}${title}`).slice(0, 150).trim() || "Episode";
  return `${name}.${ext}`;
}

/**
 * Comparable form of an episode title, for matching files already in a show
 * folder to feed episodes: lower-case letters and digits only.
 */
export function titleKey(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

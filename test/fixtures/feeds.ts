/**
 * Podcast fixtures: an RSS feed builder and a fake web for fetch().
 *
 * Feeds are built as XML text so the real parser reads them, quirks included
 * (CDATA, double-escaped titles, items without audio).
 */
import { vi } from "vitest";

export interface FeedItem {
  title: string;
  /** ISO date; omitted → no pubDate. */
  date?: string;
  guid?: string | null;
  url?: string;
  type?: string;
  length?: number;
  duration?: string;
  description?: string;
  season?: string;
  episode?: string;
}

export interface FeedOptions {
  title: string;
  author?: string;
  description?: string;
  image?: string;
  categories?: string[];
  newFeedUrl?: string;
  items: FeedItem[];
}

/** XML-escape text for element content and attributes. */
function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Build RSS 2.0 XML with iTunes tags. */
export function rssFeed(o: FeedOptions): string {
  const items = o.items
    .map((it, i) => {
      const parts = [`<title>${esc(it.title)}</title>`];
      if (it.guid !== null) parts.push(`<guid isPermaLink="false">${esc(it.guid ?? `guid-${i}-${it.title}`)}</guid>`);
      if (it.date) parts.push(`<pubDate>${new Date(it.date).toUTCString()}</pubDate>`);
      if (it.description) parts.push(`<description><![CDATA[${it.description}]]></description>`);
      if (it.url) {
        parts.push(`<enclosure url="${esc(it.url)}" type="${it.type ?? "audio/mpeg"}" length="${it.length ?? 1000}"/>`);
      }
      if (it.duration) parts.push(`<itunes:duration>${it.duration}</itunes:duration>`);
      if (it.season) parts.push(`<itunes:season>${it.season}</itunes:season>`);
      if (it.episode) parts.push(`<itunes:episode>${it.episode}</itunes:episode>`);
      return `<item>${parts.join("")}</item>`;
    })
    .join("\n");
  const categories = (o.categories ?? []).map((c) => `<itunes:category text="${esc(c)}"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>${esc(o.title)}</title>
${o.author ? `<itunes:author>${esc(o.author)}</itunes:author>` : ""}
<description>${esc(o.description ?? `${o.title}, a show.`)}</description>
<language>en</language>
${o.image ? `<itunes:image href="${esc(o.image)}"/>` : ""}
${categories}
${o.newFeedUrl ? `<itunes:new-feed-url>${esc(o.newFeedUrl)}</itunes:new-feed-url>` : ""}
${items}
</channel>
</rss>`;
}

/** A handler for one URL: gets the request, returns the response. */
export type WebHandler = (request: Request) => Response | Promise<Response>;

/**
 * Answer fetch() from `routes` (matched by URL prefix, longest first) and
 * record each request. Unknown URLs answer 404. Returns the spy and the log.
 */
export function mockWeb(routes: Record<string, WebHandler>) {
  const requests: Request[] = [];
  const prefixes = Object.keys(routes).sort((a, b) => b.length - a.length);
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const prefix = prefixes.find((p) => request.url.startsWith(p));
    return prefix ? routes[prefix]!(request) : new Response("not found", { status: 404 });
  });
  return { spy, requests };
}

/** An XML response with an ETag. */
export function xmlResponse(xml: string, etag = '"v1"'): Response {
  return new Response(xml, { headers: { "Content-Type": "application/rss+xml", ETag: etag } });
}

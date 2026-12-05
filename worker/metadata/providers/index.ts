/**
 * The metadata providers by id, plus the cover download shared by "Match"
 * and quick-match.
 */
import type { MatchProvider } from "../../../shared/schemas";
import type { Env } from "../../env";
import { audible } from "./audible";
import { type Provider, type ProviderContext, USER_AGENT } from "./common";
import { google } from "./google";
import { itunes } from "./itunes";
import { openLibrary } from "./openlibrary";

export const PROVIDERS: Record<MatchProvider, Provider> = {
  audible,
  google,
  openlibrary: openLibrary,
  itunes,
};

/**
 * Provider context for the running Worker.
 *
 * The default fetch is wrapped rather than stored: calling the global fetch
 * as a method of another object (ctx.fetch(...)) throws "Illegal invocation"
 * in workerd. The wrapper also looks fetch up at call time, so tests that
 * spy on globalThis.fetch see the calls.
 */
export function providerContext(
  env: Pick<Env, "GOOGLE_BOOKS_API_KEY">,
  fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init),
): ProviderContext {
  return { fetch: fetchFn, googleApiKey: env.GOOGLE_BOOKS_API_KEY || undefined };
}

/**
 * Hosts covers may be downloaded from. Cover URLs come from provider
 * responses (never from the browser), and this list keeps a surprising
 * response from making the Worker fetch anything else.
 */
const COVER_HOSTS = [
  /^m\.media-amazon\.com$/,
  /^images-[a-z]{2}\.ssl-images-amazon\.com$/,
  /^books\.google\.com$/,
  /^books\.googleusercontent\.com$/,
  /^covers\.openlibrary\.org$/,
  /^is\d+-ssl\.mzstatic\.com$/,
];

/** Covers larger than this are refused (a 1024px JPEG is ~200 KB). */
export const MAX_COVER_BYTES = 10 * 1024 * 1024;

/** Image types accepted as covers, with the extension they're stored under. */
export const COVER_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

/** True when a cover URL points at a known provider image host over https. */
export function isAllowedCoverUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && COVER_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Download a provider's cover image.
 * @returns the bytes and type, or null if the URL isn't allowed or the image
 *   is missing, too large or not an image.
 */
export async function downloadCover(
  url: string,
  ctx: ProviderContext,
): Promise<{ data: ArrayBuffer; type: string } | null> {
  if (!isAllowedCoverUrl(url)) return null;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      signal: AbortSignal.timeout(15_000),
      redirect: "follow",
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const type = (res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!COVER_TYPES[type]) return null;
  const length = Number(res.headers.get("Content-Length") ?? "0");
  if (length > MAX_COVER_BYTES) return null;
  const data = await res.arrayBuffer();
  // Open Library answers a 1x1 GIF/JPEG for unknown ids; real covers are bigger.
  if (data.byteLength < 1000 || data.byteLength > MAX_COVER_BYTES) return null;
  return { data, type };
}

/**
 * Shared plumbing for the metadata providers (Audible, Google Books, Open
 * Library, iTunes): the provider interface, a JSON fetch with a timeout and a
 * neutral User-Agent, and small normalizers.
 *
 * Providers are plain functions over an injected fetch, so tests run them
 * against recorded responses without touching the network.
 */
import type { MatchCandidate, MatchProvider } from "../../../shared/schemas";

/** What to look for. Any field may be missing; providers use what they can. */
export interface SearchQuery {
  title?: string;
  author?: string;
  asin?: string;
  isbn?: string;
}

/** Things a provider needs from the outside world. */
export interface ProviderContext {
  fetch: typeof fetch;
  /** Optional Google Books API key (the keyless quota is shared and often used up). */
  googleApiKey?: string;
}

/** A metadata source. */
export interface Provider {
  id: MatchProvider;
  /** Up to 10 candidates, best first (the provider's own ranking). */
  search(query: SearchQuery, ctx: ProviderContext): Promise<MatchCandidate[]>;
  /** One candidate by the provider's id, or null when it doesn't exist. */
  get(id: string, ctx: ProviderContext): Promise<MatchCandidate | null>;
}

/** A provider answered with an error, or not at all. */
export class ProviderError extends Error {
  constructor(
    readonly provider: MatchProvider,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Generic client name. Some APIs ask automated clients to identify
 * themselves; this says what the software is without saying who runs it.
 */
export const USER_AGENT = "AuraWeb/1.0 (self-hosted audiobook library)";

/** Give up on a provider after this long. */
const TIMEOUT_MS = 10_000;

/**
 * GET a URL and parse JSON. 404 → null; other failures → ProviderError with a
 * message fit for the editor's error line.
 */
export async function fetchJson<T>(ctx: ProviderContext, provider: MatchProvider, url: string): Promise<T | null> {
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Timeouts and network failures; logged so a persistent cause can be found.
    console.warn(JSON.stringify({ event: "provider_fetch_failed", provider, error: String(err) }));
    throw new ProviderError(provider, 0, `${PROVIDER_NAMES[provider]} didn't answer. Try again in a moment.`);
  }
  if (res.status === 404) return null;
  if (res.status === 429) {
    const hint = provider === "google" ? " Add a GOOGLE_BOOKS_API_KEY secret to get a quota of your own." : "";
    throw new ProviderError(provider, 429, `${PROVIDER_NAMES[provider]} is limiting requests right now.${hint}`);
  }
  if (!res.ok) {
    throw new ProviderError(
      provider,
      res.status,
      `${PROVIDER_NAMES[provider]} answered with an error (${res.status}).`,
    );
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new ProviderError(provider, res.status, `${PROVIDER_NAMES[provider]} sent something that isn't JSON.`);
  }
}

/** Display names, for messages. */
export const PROVIDER_NAMES: Record<MatchProvider, string> = {
  audible: "Audible",
  google: "Google Books",
  openlibrary: "Open Library",
  itunes: "Apple Books",
};

// ─── Normalizers ─────────────────────────────────────────────────────────────

/** Trimmed non-empty string or null. */
export function text(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const t = String(value).replace(/\s+/g, " ").trim();
  return t ? t : null;
}

/** Unique, trimmed, non-empty strings (case-insensitive), in order. */
export function uniqueNames(values: Array<unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const t = text(v);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

/** "2021-05-04T07:00:00Z" / "2021-05" / "2021" → { date, year }. */
export function datePair(value: unknown): { publishedDate: string | null; publishedYear: string | null } {
  const t = text(value);
  if (!t) return { publishedDate: null, publishedYear: null };
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(t);
  if (!m) {
    const year = /\b(1[5-9]\d\d|20\d\d)\b/.exec(t)?.[1] ?? null;
    return { publishedDate: null, publishedYear: year };
  }
  return { publishedDate: m[3] ? `${m[1]}-${m[2]}-${m[3]}` : m[2] ? `${m[1]}-${m[2]}` : null, publishedYear: m[1]! };
}

/** ISO 639-2/B codes that differ from the /T codes Intl understands. */
const ISO639_B_TO_T: Record<string, string> = {
  alb: "sqi",
  arm: "hye",
  baq: "eus",
  bur: "mya",
  chi: "zho",
  cze: "ces",
  dut: "nld",
  fre: "fra",
  geo: "kat",
  ger: "deu",
  gre: "ell",
  ice: "isl",
  mac: "mkd",
  mao: "mri",
  may: "msa",
  per: "fas",
  rum: "ron",
  slo: "slk",
  tib: "bod",
  wel: "cym",
};

/** "en", "eng", "english" → "English". Unknown values are returned capitalized. */
export function languageName(value: unknown): string | null {
  const t = text(value);
  if (!t) return null;
  if (/^[a-z]{2,3}(-[A-Za-z]{2})?$/i.test(t)) {
    const code = ISO639_B_TO_T[t.toLowerCase()] ?? t;
    try {
      const name = new Intl.DisplayNames(["en"], { type: "language" }).of(code);
      if (name && name.toLowerCase() !== code.toLowerCase()) return name;
    } catch {
      // Not a code Intl knows: fall through.
    }
  }
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** "Title (Unabridged)" → "Title". */
export function stripEdition(title: string): string {
  return title.replace(/\s*[([](un)?abridged[)\]]\s*$/i, "").trim();
}

/** ASIN (Audible: B0…, or a 10-character ISBN-10 for some print editions). */
export function isAsin(value: string | undefined): value is string {
  return !!value && /^(B0[0-9A-Z]{8}|\d{9}[\dX])$/i.test(value.trim());
}

/** ISBN-10 or ISBN-13, ignoring hyphens and spaces. */
export function cleanIsbn(value: string | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/[\s-]/g, "").toUpperCase();
  return /^(\d{9}[\dX]|\d{13})$/.test(digits) ? digits : null;
}

/** A candidate with every field empty, for providers to fill. */
export function emptyCandidate(provider: MatchProvider, id: string, title: string): MatchCandidate {
  return {
    provider,
    id,
    title,
    subtitle: null,
    authors: [],
    narrators: [],
    series: [],
    description: null,
    publisher: null,
    publishedYear: null,
    publishedDate: null,
    language: null,
    isbn: null,
    asin: null,
    genres: [],
    coverUrl: null,
    duration: null,
    hasChapters: false,
  };
}

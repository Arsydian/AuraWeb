/**
 * Quick match: fill in what a book is missing (description, cover, genres,
 * series, publisher…) from Audible, falling back to Google Books — without
 * replacing anything that already has a value.
 *
 * Runs as one queue job per book ("quick-match" on auraweb-jobs), spaced a few
 * seconds apart so a library-wide run doesn't hammer the providers. Only a
 * confident match is used: the title must match and so must an author (or the
 * ASIN, when the book has one). Unsure books are left for a person to match
 * from the editor.
 */
import type { MatchCandidate, MetadataPatch } from "../../shared/schemas";
import type { Env } from "../env";
import type { EditableField } from "../ingest/merge";
import { placeholders } from "../db/sql";
import { type EditableItem, applyEdit, loadEditable, storeCover } from "./edit";
import { type ProviderContext } from "./providers/common";
import { COVER_TYPES, PROVIDERS, downloadCover, providerContext } from "./providers";

/** Seconds between queued lookups, to stay polite to the providers. */
const SPACING_SECONDS = 3;
/** Queue delays can't exceed 12 hours. */
const MAX_DELAY_SECONDS = 12 * 60 * 60;

/**
 * Queue quick-match jobs.
 * @param itemIds the books to match, or null for every book missing a description or a cover
 * @returns number of jobs queued
 */
export async function queueQuickMatch(env: Env, itemIds: string[] | null, userId: string | null): Promise<number> {
  const db = env.DB;
  const rows = itemIds
    ? itemIds.length === 0
      ? []
      : (
          await db
            .prepare(`SELECT id FROM items WHERE media_type = 'book' AND id IN (${placeholders(itemIds.length)})`)
            .bind(...itemIds)
            .all<{ id: string }>()
        ).results
    : (
        await db
          .prepare(
            `SELECT id FROM items WHERE media_type = 'book' AND status = 'ready'
               AND (description IS NULL OR description = '' OR cover_key IS NULL)
             ORDER BY added_at DESC`,
          )
          .all<{ id: string }>()
      ).results;

  const messages = rows.map((r, i) => ({
    body: { type: "quick-match" as const, itemId: r.id, userId },
    delaySeconds: Math.min(MAX_DELAY_SECONDS, i * SPACING_SECONDS),
  }));
  for (let i = 0; i < messages.length; i += 100) await env.JOBS.sendBatch(messages.slice(i, i + 100));
  return messages.length;
}

// ─── Choosing a candidate ───────────────────────────────────────────────────

/** Lower-case words only: "The Butcher's Masquerade (Unabridged)" → "the butchers masquerade". */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s*[([](un)?abridged[)\]]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** How well two titles agree: 1 equal, 0.85 one is the other plus a subtitle, else 0. */
export function titleScore(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  // "Dune" vs "Dune: Book One" — a prefix at a word boundary.
  if (x.startsWith(`${y} `) || y.startsWith(`${x} `)) return 0.85;
  const strip = (t: string) => t.replace(/^(the|a|an) /, "");
  return strip(x) === strip(y) ? 0.95 : 0;
}

/** Same person? Equal names, or equal surnames with matching first initials ("J.R.R. Tolkien" ~ "J. R. R. Tolkien"). */
export function samePerson(a: string, b: string): boolean {
  const x = normalizeTitle(a).split(" ");
  const y = normalizeTitle(b).split(" ");
  if (x.join(" ") === y.join(" ")) return true;
  if (x.at(-1) !== y.at(-1)) return false;
  return x[0]?.[0] === y[0]?.[0];
}

/**
 * The candidate a careful person would pick, or null when none is a clear
 * match. Matching ASINs win outright. Otherwise the title must match and an
 * author must too (books without authors only need the title); among those,
 * the one whose runtime is closest to the files wins.
 */
export function pickBest(
  item: { title: string; authors: string[]; duration: number; asin: string | null },
  candidates: MatchCandidate[],
): MatchCandidate | null {
  if (item.asin) {
    const exact = candidates.find((c) => c.asin?.toUpperCase() === item.asin!.toUpperCase());
    if (exact) return exact;
  }
  const scored = candidates
    .map((c) => {
      const title = Math.max(
        titleScore(item.title, c.title),
        c.subtitle ? titleScore(item.title, `${c.title} ${c.subtitle}`) : 0,
      );
      const author = item.authors.length === 0 || item.authors.some((a) => c.authors.some((b) => samePerson(a, b)));
      // Runtime agreement (when both are known): 0 = identical, 1 = 100% off.
      const off =
        c.duration && item.duration > 0 ? Math.abs(c.duration - item.duration) / Math.max(item.duration, 1) : null;
      return { c, title, author, off };
    })
    // A runtime more than 25% off is a different edition (abridged, dramatized…).
    .filter((s) => s.title >= 0.85 && s.author && (s.off === null || s.off <= 0.25));
  scored.sort((a, b) => b.title - a.title || (a.off ?? 0.5) - (b.off ?? 0.5));
  return scored[0]?.c ?? null;
}

// ─── Filling gaps ───────────────────────────────────────────────────────────

/** Fields quick-match may fill (never title or authors: those identify the book). */
const FILLABLE: EditableField[] = [
  "subtitle",
  "description",
  "narrators",
  "series",
  "genres",
  "publisher",
  "publishedYear",
  "publishedDate",
  "language",
  "isbn",
  "asin",
];

/** Empty: null, "", or an empty list. */
function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A patch with the candidate's values for every empty, unlocked field. */
export function fillMissing(item: EditableItem, c: MatchCandidate): MetadataPatch {
  const patch: Record<string, unknown> = {};
  for (const field of FILLABLE) {
    if (item.lockedFields.includes(field)) continue;
    const current = item.meta[field as keyof typeof item.meta];
    const offered = c[field as keyof MatchCandidate];
    if (isEmpty(current) && !isEmpty(offered)) patch[field] = offered;
  }
  return patch as MetadataPatch;
}

/**
 * Run quick-match for one book.
 * @returns the fields that were filled (empty when nothing matched or nothing was missing)
 */
export async function runQuickMatch(
  env: Env,
  itemId: string,
  userId: string | null,
  now = Date.now(),
  ctx: ProviderContext = providerContext(env),
): Promise<string[]> {
  const item = await loadEditable(env.DB, itemId);
  if (!item || item.mediaType !== "book") return [];
  const subject = {
    title: item.meta.title,
    authors: item.meta.authors,
    duration: item.duration,
    asin: item.meta.asin,
  };
  const query = { title: item.meta.title, author: item.meta.authors[0], asin: item.meta.asin ?? undefined };

  let best = pickBest(subject, await PROVIDERS.audible.search(query, ctx));
  if (!best) {
    // Google Books is only a fallback: often rate-limited without a key.
    try {
      best = pickBest(subject, await PROVIDERS.google.search(query, ctx));
    } catch {
      best = null;
    }
  }
  if (!best) {
    console.log(JSON.stringify({ event: "quick_match_none", itemId, title: item.meta.title }));
    return [];
  }

  let cover: { key: string; etag: string } | undefined;
  if (!item.coverKey && best.coverUrl) {
    const image = await downloadCover(best.coverUrl, ctx);
    if (image) cover = await storeCover(env.LIBRARY, item.folder, image.data, image.type, COVER_TYPES[image.type]!);
  }
  const { changed } = await applyEdit(env, item, {
    source: "match",
    userId,
    patch: fillMissing(item, best),
    lock: false,
    cover,
    now,
  });
  console.log(JSON.stringify({ event: "quick_match_done", itemId, provider: best.provider, id: best.id, changed }));
  return changed;
}

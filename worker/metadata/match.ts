/**
 * "Match" in the editor: search a provider, then copy the fields a person
 * picks from one result onto the item (including its cover and, from
 * Audible, its chapter timings).
 *
 * The chosen result is fetched again by id on the server rather than taken
 * from the browser, so what gets saved is exactly what the provider says.
 */
import type { ApplyMatch, MatchCandidate, MetadataPatch } from "../../shared/schemas";
import type { Env } from "../env";
import { badRequest, notFound } from "../lib/errors";
import { type EditableItem, applyEdit, storeCover } from "./edit";
import { audnexusChapters } from "./providers/audible";
import { type ProviderContext } from "./providers/common";
import { COVER_TYPES, PROVIDERS, downloadCover } from "./providers";

type MatchField = ApplyMatch["fields"][number];

/** Fields copied straight from candidate to patch (cover and chapters need work). */
const DIRECT: Array<Exclude<MatchField, "cover" | "chapters">> = [
  "title",
  "subtitle",
  "description",
  "authors",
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

/**
 * Patch with the chosen fields of a candidate. Empty values are skipped: a
 * provider not knowing the publisher shouldn't erase the one the book has.
 */
export function matchPatch(candidate: MatchCandidate, fields: MatchField[]): MetadataPatch {
  const patch: Record<string, unknown> = {};
  for (const field of DIRECT) {
    if (!fields.includes(field)) continue;
    const value = candidate[field];
    if (value === null || value === "" || (Array.isArray(value) && value.length === 0)) continue;
    patch[field] = value;
  }
  return patch as MetadataPatch;
}

/** "16h 10m" for messages. */
function hm(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Chapters from Audnexus for a candidate, checked against the files: chapter
 * times are only right for the same recording, so a runtime that differs by
 * more than a minute (or 2% on long books) is refused.
 */
export async function matchedChapters(
  candidate: MatchCandidate,
  duration: number,
  ctx: ProviderContext,
): Promise<Array<{ start: number; end: number; title: string }>> {
  if (candidate.provider !== "audible" || !candidate.asin) {
    throw badRequest("Chapter timings are only available from Audible matches");
  }
  const found = await audnexusChapters(candidate.asin, ctx);
  if (!found) throw badRequest("Audible has no chapter timings for this book");
  const tolerance = Math.max(60, duration * 0.02);
  if (found.runtime > 0 && Math.abs(found.runtime - duration) > tolerance) {
    throw badRequest(
      `Audible's chapters are for a ${hm(found.runtime)} recording, but these files are ${hm(duration)}, ` +
        "so they would land in the wrong places. Choose a result with a matching length, or leave chapters unticked.",
    );
  }
  return found.chapters.filter((c) => c.start < duration);
}

/**
 * Apply the chosen fields of a provider result to an item.
 * @returns the fields that changed
 */
export async function applyMatch(
  env: Env,
  item: EditableItem,
  request: ApplyMatch,
  userId: string | null,
  ctx: ProviderContext,
  now = Date.now(),
): Promise<string[]> {
  const candidate = await PROVIDERS[request.provider].get(request.id, ctx);
  if (!candidate) throw notFound("That result is no longer available from the provider");

  const patch = matchPatch(candidate, request.fields);
  if (request.fields.includes("chapters")) {
    if (item.mediaType !== "book") throw badRequest("Only books have chapters");
    patch.chapters = await matchedChapters(candidate, item.duration, ctx);
  }

  let cover: { key: string; etag: string } | undefined;
  if (request.fields.includes("cover") && candidate.coverUrl) {
    const image = await downloadCover(candidate.coverUrl, ctx);
    if (!image) throw badRequest("The cover image couldn't be downloaded");
    cover = await storeCover(env.LIBRARY, item.folder, image.data, image.type, COVER_TYPES[image.type]!);
  }

  const { changed } = await applyEdit(env, item, { source: "match", userId, patch, lock: true, cover, now });
  return changed;
}

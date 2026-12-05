/**
 * Changing an item's metadata: hand edits, provider matches, quick-match
 * fills, cover changes and undo all go through applyEdit().
 *
 * Every change:
 *   1. is diffed against the current values, so only real changes count;
 *   2. updates D1 in one batch, together with its edit-history row (before and
 *      after values of the changed fields, for review and undo);
 *   3. locks the changed fields (hand edits and chosen matches), so a rescan
 *      of the folder never overwrites them;
 *   4. is written back to the folder's metadata.json in R2, Audiobookshelf
 *      style, so the catalog can always be rebuilt from R2 and the library
 *      could move back to Audiobookshelf without losing edits.
 */
import type { MetadataPatch } from "../../shared/schemas";
import type { Env } from "../env";
import { type BookChapter, normalizeChapters } from "../ingest/assemble";
import { EDITABLE_FIELDS, type EditableField, type ItemMeta } from "../ingest/merge";
import { type SidecarMeta, toMetadataJson } from "../ingest/sidecars";
import { coverUpdateStatement, metadataUpdateStatements } from "../db/catalog-write";
import { jsonArray } from "../db/sql";
import { badRequest, conflict } from "../lib/errors";
import { squish } from "../lib/text";

/** Where an edit came from (matches item_edits.source). */
export type EditSource = "edit" | "match" | "revert" | "cover";

/** An item as the editor sees it. */
export interface EditableItem {
  id: string;
  folder: string;
  mediaType: "book" | "podcast";
  /** Seconds; chapters must fit inside. */
  duration: number;
  lockedFields: string[];
  meta: ItemMeta;
  chapters: BookChapter[];
  coverKey: string | null;
}

/** Load an item with everything the editor needs, or null when it doesn't exist. */
export async function loadEditable(db: D1Database, itemId: string): Promise<EditableItem | null> {
  const [itemRes, peopleRes, seriesRes, chaptersRes] = await db.batch([
    db.prepare("SELECT * FROM items WHERE id = ?").bind(itemId),
    db
      .prepare(
        `SELECT p.name, ip.role, ip.label FROM item_people ip JOIN people p ON p.id = ip.person_id
         WHERE ip.item_id = ? ORDER BY ip.role, ip.position`,
      )
      .bind(itemId),
    db
      .prepare(
        `SELECT s.name, i.sequence FROM item_series i JOIN series s ON s.id = i.series_id
         WHERE i.item_id = ? ORDER BY s.sort_name`,
      )
      .bind(itemId),
    db.prepare("SELECT start, end, title FROM chapters WHERE item_id = ? ORDER BY idx").bind(itemId),
  ]);
  const row = itemRes?.results[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const people = (peopleRes?.results ?? []) as Array<{ name: string; role: string; label: string | null }>;
  const byRole = (role: string) => people.filter((p) => p.role === role).map((p) => p.name);
  return {
    id: itemId,
    folder: row.folder as string,
    mediaType: row.media_type as "book" | "podcast",
    duration: row.duration as number,
    lockedFields: jsonArray(row.locked_fields),
    coverKey: (row.cover_key as string | null) ?? null,
    chapters: (chaptersRes?.results ?? []) as BookChapter[],
    meta: {
      title: row.title as string,
      subtitle: (row.subtitle as string | null) ?? null,
      description: (row.description as string | null) ?? null,
      authors: byRole("author"),
      narrators: byRole("narrator"),
      translators: byRole("translator"),
      contributors: people.filter((p) => p.role === "contributor").map((p) => ({ name: p.name, label: p.label })),
      series: ((seriesRes?.results ?? []) as Array<{ name: string; sequence: string | null }>).map((s) => ({
        name: s.name,
        sequence: s.sequence,
      })),
      genres: jsonArray(row.genres),
      tags: jsonArray(row.tags),
      publisher: (row.publisher as string | null) ?? null,
      publishedYear: (row.published_year as string | null) ?? null,
      publishedDate: (row.published_date as string | null) ?? null,
      language: (row.language as string | null) ?? null,
      isbn: (row.isbn as string | null) ?? null,
      asin: (row.asin as string | null) ?? null,
      explicit: row.explicit === 1,
      abridged: row.abridged === 1,
    },
  };
}

// ─── Values and patches ─────────────────────────────────────────────────────

/** A field's value in API form (what edit history stores and compares). */
export function fieldValue(item: Pick<EditableItem, "meta" | "chapters">, field: EditableField): unknown {
  if (field === "chapters") return item.chapters.map((c) => ({ start: c.start, end: c.end, title: c.title }));
  return item.meta[field];
}

/** Stable comparison of two field values. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Trim; empty → null. */
function nullable(value: string | null | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

/** Trim, collapse spaces, drop empties and case-insensitive duplicates. */
function cleanList(values: string[]): string[] {
  const seen = new Set<string>();
  return values
    .map((v) => squish(v))
    .filter((v) => {
      const key = v.toLowerCase();
      if (!v || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/**
 * The item's metadata and chapters with a patch applied (values cleaned up).
 * @returns chapters: the new list when the patch has chapters, else null
 */
export function mergePatch(
  item: EditableItem,
  patch: MetadataPatch,
): { meta: ItemMeta; chapters: BookChapter[] | null } {
  const m: ItemMeta = { ...item.meta };
  if (patch.title !== undefined) {
    const title = squish(patch.title);
    if (!title) throw badRequest("A title is required");
    m.title = title;
  }
  if (patch.subtitle !== undefined) m.subtitle = nullable(patch.subtitle);
  if (patch.description !== undefined) {
    m.description = nullable(patch.description?.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n"));
  }
  if (patch.authors !== undefined) m.authors = cleanList(patch.authors);
  if (patch.narrators !== undefined) m.narrators = cleanList(patch.narrators);
  if (patch.translators !== undefined) m.translators = cleanList(patch.translators);
  if (patch.series !== undefined) {
    const seen = new Set<string>();
    m.series = patch.series
      .map((s) => ({ name: squish(s.name), sequence: nullable(s.sequence) }))
      .filter((s) => s.name && !seen.has(s.name.toLowerCase()) && seen.add(s.name.toLowerCase()));
  }
  if (patch.genres !== undefined) m.genres = cleanList(patch.genres);
  if (patch.tags !== undefined) m.tags = cleanList(patch.tags);
  if (patch.publisher !== undefined) m.publisher = nullable(patch.publisher);
  if (patch.publishedYear !== undefined) m.publishedYear = nullable(patch.publishedYear);
  if (patch.publishedDate !== undefined) m.publishedDate = nullable(patch.publishedDate);
  if (patch.language !== undefined) m.language = nullable(patch.language);
  if (patch.isbn !== undefined) m.isbn = nullable(patch.isbn);
  if (patch.asin !== undefined) m.asin = nullable(patch.asin);
  if (patch.explicit !== undefined) m.explicit = patch.explicit;
  if (patch.abridged !== undefined) m.abridged = patch.abridged;

  let chapters: BookChapter[] | null = null;
  if (patch.chapters !== undefined) {
    if (item.mediaType !== "book") throw badRequest("Only books have chapters");
    if (patch.chapters.some((c) => c.start >= item.duration)) {
      throw badRequest("A chapter starts after the end of the book");
    }
    // Sorted, contiguous, ending at the end of the book (see assemble.ts).
    chapters = normalizeChapters(patch.chapters, item.duration);
    if (chapters.length === 0) throw badRequest("A book needs at least one chapter");
  }
  return { meta: m, chapters };
}

// ─── Applying an edit ───────────────────────────────────────────────────────

/** What to change and how to record it. */
export interface EditPlan {
  source: EditSource;
  userId: string | null;
  patch: MetadataPatch;
  /**
   * Lock the fields that change. True for hand edits and chosen matches;
   * false for quick-match fills, which a better metadata.json may replace.
   */
  lock: boolean;
  /** Undo only: the exact lock state to restore for each field it changes. */
  lockState?: Partial<Record<EditableField, boolean>>;
  /** A new cover, already stored in R2. */
  cover?: { key: string; etag: string };
  now: number;
}

/** Key in before_json holding the locked-field list before the edit (for undo). */
const LOCKED_KEY = "__locked";

/**
 * Apply an edit: D1 (with its history row) first, then metadata.json.
 * @returns the fields that actually changed ("cover" included) and the new
 *   history row's id (null when nothing changed)
 */
export async function applyEdit(
  env: Env,
  item: EditableItem,
  plan: EditPlan,
): Promise<{ changed: string[]; editId: number | null }> {
  const next = mergePatch(item, plan.patch);
  const nextItem = { meta: next.meta, chapters: next.chapters ?? item.chapters };
  const changed = (Object.keys(plan.patch) as EditableField[]).filter(
    (f) => EDITABLE_FIELDS.includes(f) && !same(fieldValue(item, f), fieldValue(nextItem, f)),
  );
  if (changed.length === 0 && !plan.cover) return { changed: [], editId: null };

  const locked = new Set(item.lockedFields);
  for (const field of changed) {
    const state = plan.lockState?.[field];
    if (state === true || (state === undefined && plan.lock)) locked.add(field);
    else if (state === false) locked.delete(field);
  }

  const before: Record<string, unknown> = { [LOCKED_KEY]: item.lockedFields };
  const after: Record<string, unknown> = {};
  for (const field of changed) {
    before[field] = fieldValue(item, field);
    after[field] = fieldValue(nextItem, field);
  }
  if (plan.cover) {
    before.cover = item.coverKey;
    after.cover = plan.cover.key;
  }

  const db = env.DB;
  const statements: D1PreparedStatement[] = [];
  if (changed.length > 0) {
    statements.push(
      ...(await metadataUpdateStatements(
        db,
        item.id,
        next.meta,
        EDITABLE_FIELDS.filter((f) => locked.has(f)),
        changed.includes("chapters") ? next.chapters : null,
        plan.now,
      )),
    );
  }
  if (plan.cover) statements.push(coverUpdateStatement(db, item.id, plan.cover, plan.now));
  statements.push(
    db
      .prepare(
        `INSERT INTO item_edits (item_id, user_id, at, source, before_json, after_json)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(item.id, plan.userId, plan.now, plan.source, JSON.stringify(before), JSON.stringify(after)),
  );
  const results = await db.batch<{ id: number }>(statements);
  const editId = results.at(-1)?.results[0]?.id ?? null;

  if (changed.length > 0) {
    await writeMetadataJson(env.LIBRARY, item.folder, next.meta, nextItem.chapters, locked.has("chapters"));
  }
  return { changed: plan.cover ? [...changed, "cover"] : changed, editId };
}

// ─── metadata.json write-back ───────────────────────────────────────────────

/** ItemMeta → the sidecar shape toMetadataJson() writes. */
function toSidecar(m: ItemMeta): SidecarMeta {
  return {
    title: m.title,
    subtitle: m.subtitle ?? undefined,
    authors: m.authors,
    narrators: m.narrators,
    translators: m.translators,
    series: m.series,
    genres: m.genres,
    tags: m.tags,
    publishedYear: m.publishedYear ?? undefined,
    publishedDate: m.publishedDate ?? undefined,
    publisher: m.publisher ?? undefined,
    description: m.description ?? undefined,
    isbn: m.isbn ?? undefined,
    asin: m.asin ?? undefined,
    language: m.language ?? undefined,
    explicit: m.explicit,
    abridged: m.abridged,
  };
}

/** Existing metadata.json files bigger than this aren't merged (they're tiny). */
const MAX_EXISTING_BYTES = 2 * 1024 * 1024;

/**
 * Write the item's metadata to `<folder>metadata.json`.
 *
 * Keys AuraWeb doesn't know (written by Audiobookshelf or ReadFree) are kept.
 * Chapters are written only when they're locked (hand-edited or matched):
 * otherwise the file keeps whatever chapters it had, so a re-upload with
 * different files still gets chapters from the audio itself.
 *
 * Writing the file raises an R2 event and a rescan a minute later; the rescan
 * reads back the same values, so nothing changes.
 */
export async function writeMetadataJson(
  bucket: R2Bucket,
  folder: string,
  meta: ItemMeta,
  chapters: BookChapter[],
  chaptersLocked: boolean,
): Promise<void> {
  const key = `${folder}metadata.json`;
  let existing: Record<string, unknown> = {};
  const head = await bucket.head(key);
  if (head && head.size <= MAX_EXISTING_BYTES) {
    try {
      const parsed: unknown = JSON.parse((await (await bucket.get(key))?.text())?.replace(/^\uFEFF/, "") ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch {
      // Not valid JSON: replace it.
    }
  }
  const fresh = JSON.parse(
    toMetadataJson({ ...toSidecar(meta), chapters: chaptersLocked ? chapters : undefined }),
  ) as Record<string, unknown>;
  const merged = { ...existing, ...fresh };
  if (!chaptersLocked) merged.chapters = Array.isArray(existing.chapters) ? existing.chapters : [];
  await bucket.put(key, JSON.stringify(merged, null, 2) + "\n", {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

// ─── Cover files ─────────────────────────────────────────────────────────────

/** Extensions a folder cover may have; the others are removed when one is written. */
const COVER_EXTENSIONS = ["jpg", "jpeg", "png", "webp"];

/** Where replaced covers are kept. Outside audiobooks/ and podcasts/, so nothing scans it. */
export const COVER_ARCHIVE_PREFIX = "_archive/";

/**
 * Store a new cover as `<folder>cover.<ext>` and remove other `cover.*` files,
 * so the scanner (which prefers files named "cover") keeps picking this one.
 *
 * Covers being replaced are copied to `_archive/<folder>cover-<time>.<ext>`
 * first. The original may be the only copy (it came with the upload), and
 * contributors can change covers, so a replaced cover is never simply lost:
 * an admin can download it from R2 and upload it again.
 */
export async function storeCover(
  bucket: R2Bucket,
  folder: string,
  data: ArrayBuffer | Uint8Array,
  type: string,
  ext: string,
  now = Date.now(),
): Promise<{ key: string; etag: string }> {
  const key = `${folder}cover.${ext}`;
  for (const e of COVER_EXTENSIONS) {
    const old = await bucket.get(`${folder}cover.${e}`);
    if (!old) continue;
    await bucket.put(`${COVER_ARCHIVE_PREFIX}${folder}cover-${now}.${e}`, await old.arrayBuffer(), {
      httpMetadata: old.httpMetadata,
    });
  }
  const put = await bucket.put(key, data, { httpMetadata: { contentType: type } });
  const others = COVER_EXTENSIONS.filter((e) => e !== ext).map((e) => `${folder}cover.${e}`);
  await bucket.delete(others);
  return { key, etag: put.etag };
}

/** Image type from the first bytes of a file (don't trust the declared type). */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

// ─── Undo ────────────────────────────────────────────────────────────────────

/** A stored history row. */
export interface EditRow {
  id: number;
  item_id: string;
  source: EditSource;
  before_json: string;
  after_json: string;
  reverted_at: number | null;
}

/**
 * Undo an edit: put back the "before" value of every field it changed — but
 * only where the field still has the value the edit gave it. Fields edited
 * again since are left alone and reported as skipped, so undoing an old edit
 * never wipes out newer work. Lock state is restored too.
 *
 * @throws 409 when already undone or nothing can be undone; 400 for cover-only edits
 */
export async function revertEdit(
  env: Env,
  item: EditableItem,
  edit: EditRow,
  userId: string | null,
  now: number,
): Promise<{ changed: string[]; skipped: string[] }> {
  if (edit.reverted_at !== null) throw conflict("This change was already undone");
  if (edit.source === "cover") {
    throw badRequest(
      `Cover changes can't be undone here. The previous cover is kept in R2 under ${COVER_ARCHIVE_PREFIX}${item.folder}; upload it again to bring it back.`,
    );
  }
  const before = JSON.parse(edit.before_json) as Record<string, unknown>;
  const after = JSON.parse(edit.after_json) as Record<string, unknown>;
  const lockedBefore = new Set(Array.isArray(before[LOCKED_KEY]) ? (before[LOCKED_KEY] as string[]) : []);

  const patch: Record<string, unknown> = {};
  const lockState: Partial<Record<EditableField, boolean>> = {};
  const skipped: string[] = [];
  for (const field of Object.keys(after)) {
    if (!EDITABLE_FIELDS.includes(field as EditableField)) {
      skipped.push(field); // "cover": the old image may be gone
      continue;
    }
    const f = field as EditableField;
    if (!same(fieldValue(item, f), after[f])) {
      skipped.push(f);
      continue;
    }
    patch[f] = before[f];
    lockState[f] = lockedBefore.has(f);
  }
  if (Object.keys(patch).length === 0) {
    throw conflict("Everything this change touched has been edited again since, so there's nothing to undo");
  }

  const result = await applyEdit(env, item, {
    source: "revert",
    userId,
    patch: patch as MetadataPatch,
    lock: false,
    lockState,
    now,
  });
  await env.DB.prepare("UPDATE item_edits SET reverted_at = ? WHERE id = ?").bind(now, edit.id).run();
  return { changed: result.changed, skipped };
}

/** Strip internal keys from a stored before/after object for the API. */
export function publicValues(json: string): Record<string, unknown> {
  const values = JSON.parse(json) as Record<string, unknown>;
  delete values[LOCKED_KEY];
  return values;
}

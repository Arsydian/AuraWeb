/**
 * Writes to the catalog tables (items, people, series, tracks, chapters,
 * episodes, FTS) for the ingest scanner and, later, the metadata editor.
 *
 * Each public function builds one D1 batch, so an item is always replaced
 * atomically: readers never see a book with new tracks but old chapters.
 */
import { stableId } from "../lib/ids";
import { sortName, sortTitle } from "../lib/text";
import type { ItemMeta } from "../ingest/merge";
import type { BookChapter, OrderedTrack } from "../ingest/assemble";
import { ftsDelete, ftsReplace } from "./fts";
import { insertRows, jsonArray, placeholders } from "./sql";

/** Values the scanner computed for an item, beyond its metadata. */
export interface ItemWrite {
  id: string;
  libraryId: "books" | "podcasts";
  mediaType: "book" | "podcast";
  folder: string;
  meta: ItemMeta;
  duration: number;
  size: number;
  trackCount: number;
  coverKey: string | null;
  coverEtag: string | null;
  statusDetail: string | null;
  now: number;
  /** User who uploaded the files (first insert only). */
  addedBy: string | null;
}

/** Stable id of a person (case-insensitive by name). */
export function personId(name: string): Promise<string> {
  return stableId("person", name.trim().toLowerCase());
}

/** Stable id of a series (case-insensitive by name). */
export function seriesId(name: string): Promise<string> {
  return stableId("series", name.trim().toLowerCase());
}

/**
 * Statements that upsert the item row and replace its people, series and FTS
 * entry. Shared by books and podcasts. `added_at`, `added_by` and
 * `locked_fields` are kept on update.
 */
async function itemStatements(db: D1Database, w: ItemWrite): Promise<D1PreparedStatement[]> {
  const m = w.meta;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO items (id, library_id, media_type, folder, title, sort_title, subtitle, description,
           publisher, published_year, published_date, language, isbn, asin, explicit, abridged, genres, tags,
           duration, size, track_count, cover_key, cover_etag, status, status_detail, added_at, updated_at, added_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           title = excluded.title, sort_title = excluded.sort_title, subtitle = excluded.subtitle,
           description = excluded.description, publisher = excluded.publisher,
           published_year = excluded.published_year, published_date = excluded.published_date,
           language = excluded.language, isbn = excluded.isbn, asin = excluded.asin,
           explicit = excluded.explicit, abridged = excluded.abridged, genres = excluded.genres,
           tags = excluded.tags, duration = excluded.duration, size = excluded.size,
           track_count = excluded.track_count, cover_key = excluded.cover_key,
           cover_etag = excluded.cover_etag, status = 'ready', status_detail = excluded.status_detail,
           updated_at = excluded.updated_at`,
      )
      .bind(
        w.id,
        w.libraryId,
        w.mediaType,
        w.folder,
        m.title,
        sortTitle(m.title),
        m.subtitle,
        m.description,
        m.publisher,
        m.publishedYear,
        m.publishedDate,
        m.language,
        m.isbn,
        m.asin,
        m.explicit ? 1 : 0,
        m.abridged ? 1 : 0,
        JSON.stringify(m.genres),
        JSON.stringify(m.tags),
        w.duration,
        w.size,
        w.trackCount,
        w.coverKey,
        w.coverEtag,
        w.statusDetail,
        w.now,
        w.now,
        w.addedBy,
      ),
  ];
  statements.push(...(await creditStatements(db, w.id, m)));
  return statements;
}

/**
 * Statements that replace an item's people and series links (creating any new
 * people and series) and its search-index entry.
 */
async function creditStatements(db: D1Database, itemId: string, m: ItemMeta): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  // People: every credited name, with role and display position.
  const credits: Array<{ name: string; role: string; label: string | null }> = [
    ...m.authors.map((name) => ({ name, role: "author", label: null })),
    ...m.narrators.map((name) => ({ name, role: "narrator", label: null })),
    ...m.translators.map((name) => ({ name, role: "translator", label: null })),
    ...m.contributors.map((c) => ({ name: c.name, role: "contributor", label: c.label })),
  ];
  const peopleRows: unknown[][] = [];
  const linkRows: unknown[][] = [];
  const positions = new Map<string, number>();
  for (const c of credits) {
    const id = await personId(c.name);
    peopleRows.push([id, c.name, sortName(c.name)]);
    const position = positions.get(c.role) ?? 0;
    positions.set(c.role, position + 1);
    linkRows.push([itemId, id, c.role, position, c.label]);
  }
  statements.push(db.prepare("DELETE FROM item_people WHERE item_id = ?").bind(itemId));
  statements.push(
    ...insertRows(db, "INSERT INTO people (id, name, sort_name)", 3, peopleRows, "ON CONFLICT DO NOTHING"),
  );
  statements.push(
    ...insertRows(db, "INSERT OR IGNORE INTO item_people (item_id, person_id, role, position, label)", 5, linkRows),
  );

  // Series.
  const seriesRows: unknown[][] = [];
  const seriesLinks: unknown[][] = [];
  for (const s of m.series) {
    const id = await seriesId(s.name);
    seriesRows.push([id, s.name, sortTitle(s.name)]);
    seriesLinks.push([itemId, id, s.sequence]);
  }
  statements.push(db.prepare("DELETE FROM item_series WHERE item_id = ?").bind(itemId));
  statements.push(
    ...insertRows(db, "INSERT INTO series (id, name, sort_name)", 3, seriesRows, "ON CONFLICT DO NOTHING"),
  );
  statements.push(
    ...insertRows(db, "INSERT OR IGNORE INTO item_series (item_id, series_id, sequence)", 3, seriesLinks),
  );

  statements.push(
    ...ftsReplace(db, itemId, {
      title: m.title,
      subtitle: m.subtitle,
      people: credits.map((c) => c.name),
      series: m.series.map((s) => s.name),
      description: m.description,
    }),
  );
  return statements;
}

/**
 * Statements that delete people and series no item refers to any more,
 * limited to the given candidates so a scan never scans whole tables.
 */
function orphanCleanup(db: D1Database, personIds: string[], seriesIds: string[]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  if (personIds.length) {
    out.push(
      db
        .prepare(
          `DELETE FROM people WHERE id IN (${placeholders(personIds.length)})
             AND NOT EXISTS (SELECT 1 FROM item_people ip WHERE ip.person_id = people.id)`,
        )
        .bind(...personIds),
    );
  }
  if (seriesIds.length) {
    out.push(
      db
        .prepare(
          `DELETE FROM series WHERE id IN (${placeholders(seriesIds.length)})
             AND NOT EXISTS (SELECT 1 FROM item_series s WHERE s.series_id = series.id)`,
        )
        .bind(...seriesIds),
    );
  }
  return out;
}

/** People and series currently linked to an item (orphan-cleanup candidates). */
async function currentLinks(db: D1Database, itemId: string): Promise<{ people: string[]; series: string[] }> {
  const [people, series] = await db.batch<{ id: string }>([
    db.prepare("SELECT person_id AS id FROM item_people WHERE item_id = ?").bind(itemId),
    db.prepare("SELECT series_id AS id FROM item_series WHERE item_id = ?").bind(itemId),
  ]);
  return {
    people: (people?.results ?? []).map((r) => r.id),
    series: (series?.results ?? []).map((r) => r.id),
  };
}

/** Cached probe data stored with each track (see tracks.probe_json). */
export interface TrackProbeCache {
  tags: OrderedTrack["tags"];
  chapters: OrderedTrack["chapters"];
  durationEstimated: boolean;
}

/**
 * Replace a book: item row, people, series, tracks, chapters and FTS entry,
 * in one atomic batch.
 */
export async function writeBook(
  db: D1Database,
  w: ItemWrite,
  tracks: OrderedTrack[],
  chapters: BookChapter[],
): Promise<void> {
  const before = await currentLinks(db, w.id);
  const statements = await itemStatements(db, w);

  // Tracks: replace all. INSERT OR REPLACE also takes over a file's row if
  // it previously belonged to another item (the file was moved).
  statements.push(db.prepare("DELETE FROM tracks WHERE item_id = ?").bind(w.id));
  const trackRows: unknown[][] = [];
  for (const t of tracks) {
    const cache: TrackProbeCache = { tags: t.tags, chapters: t.chapters, durationEstimated: t.durationEstimated };
    trackRows.push([
      await stableId("track", t.key),
      w.id,
      t.index,
      t.key,
      t.key.slice(t.key.lastIndexOf("/") + 1),
      t.title,
      t.mime,
      t.size,
      t.etag,
      t.duration,
      t.startOffset,
      t.codec,
      t.bitrate,
      t.sampleRate,
      t.channels,
      JSON.stringify(cache),
    ]);
  }
  statements.push(
    ...insertRows(
      db,
      `INSERT OR REPLACE INTO tracks (id, item_id, idx, r2_key, filename, title, mime, size, etag, duration,
         start_offset, codec, bitrate, sample_rate, channels, probe_json)`,
      16,
      trackRows,
    ),
  );

  statements.push(db.prepare("DELETE FROM chapters WHERE item_id = ?").bind(w.id));
  statements.push(
    ...insertRows(
      db,
      "INSERT INTO chapters (item_id, idx, start, end, title)",
      5,
      chapters.map((c, i) => [w.id, i, c.start, c.end, c.title]),
    ),
  );
  statements.push(...orphanCleanup(db, before.people, before.series));
  await db.batch(statements);
}

/** An episode row as the podcast scanner computed it. */
export interface EpisodeWrite {
  id: string;
  title: string;
  description: string | null;
  pubDate: number | null;
  r2Key: string;
  mime: string;
  size: number;
  etag: string;
  duration: number;
  chapters: BookChapter[];
}

/**
 * Replace a podcast show's item row and sync its file-backed episodes.
 * @param episodes        episodes that have a file in R2 now
 * @param goneFeedIds     feed episodes whose file disappeared (back to "available")
 * @param goneFileIds     file-only episodes whose file disappeared (deleted)
 */
export async function writePodcast(
  db: D1Database,
  w: ItemWrite,
  episodes: EpisodeWrite[],
  goneFeedIds: string[],
  goneFileIds: string[],
): Promise<void> {
  const before = await currentLinks(db, w.id);
  const statements = await itemStatements(db, w);
  for (const e of episodes) {
    statements.push(
      db
        .prepare(
          `INSERT INTO episodes (id, item_id, title, description, pub_date, r2_key, mime, size, etag, duration,
             chapters, status, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'downloaded', ?)
           ON CONFLICT (id) DO UPDATE SET
             title = CASE WHEN episodes.guid IS NULL THEN excluded.title ELSE episodes.title END,
             description = CASE WHEN episodes.guid IS NULL THEN excluded.description ELSE episodes.description END,
             pub_date = COALESCE(episodes.pub_date, excluded.pub_date),
             r2_key = excluded.r2_key, mime = excluded.mime, size = excluded.size, etag = excluded.etag,
             duration = excluded.duration, chapters = excluded.chapters, status = 'downloaded', error = NULL`,
        )
        .bind(
          e.id,
          w.id,
          e.title,
          e.description,
          e.pubDate,
          e.r2Key,
          e.mime,
          e.size,
          e.etag,
          e.duration,
          JSON.stringify(e.chapters),
          w.now,
        ),
    );
  }
  if (goneFeedIds.length) {
    statements.push(
      db
        .prepare(
          `UPDATE episodes SET r2_key = NULL, mime = NULL, size = NULL, etag = NULL, status = 'available'
           WHERE id IN (${placeholders(goneFeedIds.length)})`,
        )
        .bind(...goneFeedIds),
    );
  }
  if (goneFileIds.length) {
    statements.push(
      db.prepare(`DELETE FROM episodes WHERE id IN (${placeholders(goneFileIds.length)})`).bind(...goneFileIds),
    );
  }
  statements.push(...orphanCleanup(db, before.people, before.series));
  await db.batch(statements);
}

/**
 * Remove an item and everything hanging off it (tracks, chapters, episodes,
 * links cascade). Listening progress and stats are kept: they're keyed by the
 * folder-derived id, so re-uploading the book brings them back.
 */
export async function removeItem(db: D1Database, itemId: string): Promise<void> {
  const before = await currentLinks(db, itemId);
  await db.batch([
    db.prepare("DELETE FROM items WHERE id = ?").bind(itemId),
    ftsDelete(db, itemId),
    ...orphanCleanup(db, before.people, before.series),
  ]);
}

/**
 * Statements that store hand-edited metadata for an existing item: the item's
 * metadata columns and locks, its people, series, search entry and (when
 * given) chapters. Tracks, cover and sizes are left alone. Returned rather
 * than run, so the caller can add its edit-history row to the same batch.
 *
 * @param chapters new chapter list, or null to keep the current one
 */
export async function metadataUpdateStatements(
  db: D1Database,
  itemId: string,
  m: ItemMeta,
  lockedFields: string[],
  chapters: BookChapter[] | null,
  now: number,
): Promise<D1PreparedStatement[]> {
  const before = await currentLinks(db, itemId);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE items SET title = ?, sort_title = ?, subtitle = ?, description = ?, publisher = ?,
           published_year = ?, published_date = ?, language = ?, isbn = ?, asin = ?, explicit = ?, abridged = ?,
           genres = ?, tags = ?, locked_fields = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        m.title,
        sortTitle(m.title),
        m.subtitle,
        m.description,
        m.publisher,
        m.publishedYear,
        m.publishedDate,
        m.language,
        m.isbn,
        m.asin,
        m.explicit ? 1 : 0,
        m.abridged ? 1 : 0,
        JSON.stringify(m.genres),
        JSON.stringify(m.tags),
        JSON.stringify(lockedFields),
        now,
        itemId,
      ),
    ...(await creditStatements(db, itemId, m)),
  ];
  if (chapters) {
    statements.push(db.prepare("DELETE FROM chapters WHERE item_id = ?").bind(itemId));
    statements.push(
      ...insertRows(
        db,
        "INSERT INTO chapters (item_id, idx, start, end, title)",
        5,
        chapters.map((c, i) => [itemId, i, c.start, c.end, c.title]),
      ),
    );
  }
  statements.push(...orphanCleanup(db, before.people, before.series));
  return statements;
}

/** Statement that points an item at a new cover image. */
export function coverUpdateStatement(
  db: D1Database,
  itemId: string,
  cover: { key: string; etag: string },
  now: number,
): D1PreparedStatement {
  return db
    .prepare("UPDATE items SET cover_key = ?, cover_etag = ?, updated_at = ? WHERE id = ?")
    .bind(cover.key, cover.etag, now, itemId);
}

/** Row shape of the items columns the scanner reads back. */
export interface ExistingItem {
  id: string;
  locked_fields: string;
  cover_key: string | null;
  cover_etag: string | null;
}

/** Load the existing item row (if any) the scanner needs for locks and cover reuse. */
export async function getExistingItem(db: D1Database, itemId: string): Promise<ExistingItem | null> {
  return db
    .prepare("SELECT id, locked_fields, cover_key, cover_etag FROM items WHERE id = ?")
    .bind(itemId)
    .first<ExistingItem>();
}

/**
 * Current values of an item's locked fields, in ItemMeta form, so the merge
 * step can keep them. (Chapters are handled by the caller.)
 */
export async function loadLockedValues(
  db: D1Database,
  itemId: string,
  lockedFields: string[],
): Promise<Partial<ItemMeta>> {
  if (lockedFields.length === 0) return {};
  const [itemRes, peopleRes, seriesRes] = await db.batch([
    db.prepare("SELECT * FROM items WHERE id = ?").bind(itemId),
    db
      .prepare(
        `SELECT p.name, ip.role FROM item_people ip JOIN people p ON p.id = ip.person_id
         WHERE ip.item_id = ? ORDER BY ip.role, ip.position`,
      )
      .bind(itemId),
    db
      .prepare(`SELECT s.name, i.sequence FROM item_series i JOIN series s ON s.id = i.series_id WHERE i.item_id = ?`)
      .bind(itemId),
  ]);
  const row = itemRes?.results[0] as Record<string, unknown> | undefined;
  if (!row) return {};
  const people = (peopleRes?.results ?? []) as Array<{ name: string; role: string }>;
  const byRole = (role: string) => people.filter((p) => p.role === role).map((p) => p.name);
  const series = (seriesRes?.results ?? []) as Array<{ name: string; sequence: string | null }>;

  const all: Partial<ItemMeta> = {
    title: row.title as string,
    subtitle: (row.subtitle as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    authors: byRole("author"),
    narrators: byRole("narrator"),
    translators: byRole("translator"),
    series: series.map((s) => ({ name: s.name, sequence: s.sequence })),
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
  };
  const out: Partial<ItemMeta> = {};
  for (const field of lockedFields) {
    if (field in all) (out as Record<string, unknown>)[field] = (all as Record<string, unknown>)[field];
  }
  return out;
}

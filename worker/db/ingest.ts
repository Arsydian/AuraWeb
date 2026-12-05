/**
 * Ingest status: the ingest_folders table behind Settings → Ingest, and
 * "Scan library", which compares what R2 holds with what was indexed.
 *
 * Every folder that has (or had) files in R2 has a row, kept current by the
 * events consumer and the scan job (worker/ingest/). This module only reads
 * those rows and finds folders the event pipeline missed.
 */
import type { IngestFolder, IngestList, IngestListQuery, IngestState, LibraryScan } from "../../shared/schemas";
import type { Env } from "../env";
import { recordFolderActivity } from "../ingest/events";
import { DERIVED_PREFIX, LIBRARY_PREFIXES, itemFolderOf } from "../ingest/path-rules";
import { likePattern } from "./sql";

/** A row of ingest_folders joined with its item's title. */
interface IngestRow {
  folder: string;
  library_id: string;
  state: IngestState;
  item_id: string | null;
  title: string | null;
  last_event_at: number | null;
  scanned_at: number | null;
  attempts: number;
  error: string | null;
  file_count: number;
  updated_at: number;
}

const toFolder = (r: IngestRow): IngestFolder => ({
  folder: r.folder,
  libraryId: r.library_id,
  state: r.state,
  itemId: r.item_id,
  title: r.title,
  lastEventAt: r.last_event_at,
  scannedAt: r.scanned_at,
  attempts: r.attempts,
  error: r.error,
  fileCount: r.file_count,
  updatedAt: r.updated_at,
});

/**
 * One page of folders, problems first (failed, then in progress), then the
 * most recently changed. Counts per state ignore the state filter, so the
 * filter chips can show every number at once.
 */
export async function listIngestFolders(db: D1Database, q: IngestListQuery): Promise<IngestList> {
  const offset = q.cursor ? Number(q.cursor) : 0;
  const like = q.q ? likePattern(q.q) : null;
  const library = q.library ?? null;
  const [countsRes, rowsRes] = await db.batch([
    db
      .prepare(
        `SELECT state, COUNT(*) AS n FROM ingest_folders
         WHERE (?1 IS NULL OR library_id = ?1) AND (?2 IS NULL OR folder LIKE ?2 ESCAPE '\\')
         GROUP BY state`,
      )
      .bind(library, like),
    db
      .prepare(
        `SELECT f.*, i.title FROM ingest_folders f LEFT JOIN items i ON i.id = f.item_id
         WHERE (?1 IS NULL OR f.library_id = ?1) AND (?2 IS NULL OR f.folder LIKE ?2 ESCAPE '\\')
           AND (?3 IS NULL OR f.state = ?3)
         ORDER BY CASE f.state WHEN 'failed' THEN 0 WHEN 'scanning' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
           f.updated_at DESC, f.folder
         LIMIT ?4 OFFSET ?5`,
      )
      // One extra row tells us whether there's a next page.
      .bind(library, like, q.state ?? null, q.limit + 1, offset),
  ]);
  const rows = (rowsRes?.results ?? []) as IngestRow[];
  const counts: Record<string, number> = {};
  for (const r of (countsRes?.results ?? []) as Array<{ state: string; n: number }>) counts[r.state] = r.n;
  return {
    folders: rows.slice(0, q.limit).map(toFolder),
    counts,
    nextCursor: rows.length > q.limit ? String(offset + q.limit) : null,
  };
}

/** True when `folder` is exactly an item folder (what itemFolderOf returns for its files). */
export function isItemFolder(folder: string): boolean {
  return folder.endsWith("/") && itemFolderOf(`${folder}x`) === folder;
}

/** Every folder known to the catalog or the ingest table. */
export async function knownFolders(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT folder FROM ingest_folders UNION SELECT folder FROM items")
    .all<{ folder: string }>();
  return results.map((r) => r.folder);
}

/**
 * Count files per item folder across both libraries, straight from R2.
 * Listing costs one call per 1000 objects (a 120 GB library of ~20k files is
 * about 20 calls).
 */
export async function countR2Folders(bucket: R2Bucket): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const prefix of Object.values(LIBRARY_PREFIXES)) {
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, cursor, limit: 1000 });
      for (const obj of page.objects) {
        if (obj.key.startsWith(DERIVED_PREFIX)) continue;
        const folder = itemFolderOf(obj.key);
        if (folder) counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return counts;
}

/**
 * "Scan library": find folders whose R2 contents don't match the index and
 * queue a scan for each. Catches anything the event pipeline missed: files
 * copied in before event notifications were set up, local development (local
 * R2 sends no events), or a lost message.
 *
 *   added    in R2, never seen
 *   changed  file count differs from the last scan (new or deleted files)
 *   removed  indexed or pending, but no files left in R2
 *
 * Files replaced under the same name keep the count, so they aren't caught
 * here; "Rescan" on the folder (or "Rescan all") handles those.
 */
export async function scanLibrary(env: Env, now = Date.now()): Promise<LibraryScan> {
  const [inR2, { results }] = await Promise.all([
    countR2Folders(env.LIBRARY),
    env.DB.prepare(
      `SELECT f.folder, f.state, f.file_count FROM ingest_folders f
       UNION ALL
       -- Items without an ingest row (catalog rebuilt by hand, or seeded locally).
       SELECT i.folder, 'indexed', -1 FROM items i
       WHERE NOT EXISTS (SELECT 1 FROM ingest_folders f WHERE f.folder = i.folder)`,
    ).all<{ folder: string; state: IngestState; file_count: number }>(),
  ]);
  const known = new Map(results.map((r) => [r.folder, r]));

  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  // A folder with a scan already pending or running will be read soon anyway.
  const busy = (state: IngestState) => state === "pending" || state === "scanning";
  for (const [folder, count] of inR2) {
    const row = known.get(folder);
    if (!row) added.push(folder);
    else if (row.file_count !== count && !busy(row.state)) changed.push(folder);
  }
  for (const [folder, row] of known) {
    if (!inR2.has(folder) && row.state !== "empty" && !busy(row.state)) removed.push(folder);
  }

  const queue = [...added, ...changed, ...removed];
  // Forced: no quiet period, these folders aren't receiving files right now.
  for (let i = 0; i < queue.length; i += 100) await recordFolderActivity(env, queue.slice(i, i + 100), now, true);
  return {
    folders: inR2.size,
    added: added.length,
    changed: changed.length,
    removed: removed.length,
    queued: queue.length,
  };
}

/**
 * Consumer for R2 event notifications (the auraweb-events queue).
 *
 * Uploading a book creates many events: every audio file, the cover, the
 * metadata files, and for big files a multipart completion. Scanning on each
 * one would probe the same folder over and over, often while files are still
 * arriving. So events only *record* activity per folder, and a single delayed
 * scan job per folder does the work once the folder has been quiet for a
 * minute (see jobs.ts for the other half of the debounce).
 */
import type { Env } from "../env";
import { isR2Event } from "./messages";
import { DERIVED_PREFIX, itemFolderOf, libraryOf } from "./path-rules";

/** How long a folder must be quiet before it's scanned. */
export const SCAN_DELAY_SECONDS = 60;
/**
 * A pending scan older than this is assumed lost (e.g. its job message was
 * dropped) and a new one is queued.
 */
export const PENDING_STALE_MS = 15 * 60 * 1000;

/**
 * Record events per folder and queue a delayed scan for folders that don't
 * already have one pending.
 */
export async function handleEventBatch(batch: MessageBatch<unknown>, env: Env, now = Date.now()): Promise<void> {
  // Collapse the batch to one entry per folder.
  const folders = new Set<string>();
  for (const message of batch.messages) {
    const body = message.body;
    if (!isR2Event(body)) {
      console.warn(JSON.stringify({ event: "ingest_unknown_event", body }));
      continue;
    }
    const key = body.object.key;
    // Covers AuraWeb extracts itself live under _derived/ and never need a scan.
    if (key.startsWith(DERIVED_PREFIX)) continue;
    const folder = itemFolderOf(key);
    if (folder) folders.add(folder);
  }
  if (folders.size > 0) await recordFolderActivity(env, [...folders], now);
  // Failures above throw, and the whole batch is retried; that's safe because
  // recording activity is idempotent.
  batch.ackAll();
}

/**
 * Mark folders as having new activity and queue scans where needed.
 * Shared with "Rescan" in the admin API and the upload-complete endpoint.
 *
 * @param force  queue a scan even if one is pending (manual rescan); a forced
 *               scan also skips the quiet-period check.
 */
export async function recordFolderActivity(
  env: Env,
  folders: string[],
  now = Date.now(),
  force = false,
): Promise<void> {
  const db = env.DB;
  // One round trip: upsert every folder and read back whether a scan is
  // already pending (and recent) for it.
  const results = await db.batch<{ folder: string; needs_job: number }>(
    folders.map((folder) =>
      db
        .prepare(
          `INSERT INTO ingest_folders (folder, library_id, state, last_event_at, scan_requested_at, updated_at)
           VALUES (?1, ?2, 'pending', ?3, ?3, ?3)
           ON CONFLICT (folder) DO UPDATE SET
             last_event_at = ?3,
             updated_at = ?3,
             -- Keep the original request time while a fresh scan is pending, so
             -- the stale check below still works for a lost job.
             scan_requested_at = CASE
               WHEN ?4 = 0 AND ingest_folders.state = 'pending' AND ingest_folders.scan_requested_at > ?3 - ?5
               THEN ingest_folders.scan_requested_at ELSE ?3 END,
             state = 'pending'
           RETURNING folder, (scan_requested_at = ?3) AS needs_job`,
        )
        .bind(folder, libraryOf(folder), now, force ? 1 : 0, PENDING_STALE_MS),
    ),
  );

  const jobs = results
    .map((r) => r.results[0])
    .filter((row): row is { folder: string; needs_job: number } => !!row && row.needs_job === 1)
    .map((row) => ({
      body: { type: "scan-folder" as const, folder: row.folder, ...(force ? { force: true } : {}) },
      delaySeconds: force ? 0 : SCAN_DELAY_SECONDS,
    }));
  // sendBatch accepts at most 100 messages.
  for (let i = 0; i < jobs.length; i += 100) await env.JOBS.sendBatch(jobs.slice(i, i + 100));
}

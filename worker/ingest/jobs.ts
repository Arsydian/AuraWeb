/**
 * Consumer for the auraweb-jobs queue: work the Worker schedules for itself.
 *
 *   scan-folder       rebuild one item from its R2 folder (debounced)
 *   download-episode  fetch a podcast episode into R2        (podcasts/download.ts)
 *   check-feed        look for new podcast episodes          (podcasts/feeds.ts)
 *   quick-match       fill missing metadata from providers   (metadata/quick-match.ts)
 *
 * Error handling: permanent problems (ScanError) mark the folder failed and
 * are not retried; anything else is retried with exponential backoff, and
 * after the last retry the message lands in the DLQ (dead-letters.ts).
 */
import type { Env } from "../env";
import { type JobMessage, isJob } from "./messages";
import { SCAN_DELAY_SECONDS } from "./events";
import { type ScanOutcome, ScanError, scanFolder } from "./scan-folder";
import { runQuickMatch } from "../metadata/quick-match";
import { downloadEpisode } from "../podcasts/download";
import { checkFeed } from "../podcasts/feeds";

/** Seconds before retry n (1-based): 30 s, 60 s, 120 s … capped at 10 minutes. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(600, 30 * 2 ** Math.max(0, attempt - 1));
}

/** Process a batch (max_batch_size is 1, but any size works). */
export async function handleJobBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: ExecutionContext,
  now = () => Date.now(),
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!isJob(body)) {
      console.warn(JSON.stringify({ event: "job_unknown", body }));
      message.ack();
      continue;
    }
    try {
      await runJob(env, body, now());
      message.ack();
    } catch (err) {
      console.error(JSON.stringify({ event: "job_failed", job: body, attempt: message.attempts, error: String(err) }));
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** Dispatch one job by type. Throws to request a retry. */
async function runJob(env: Env, job: JobMessage, now: number): Promise<void> {
  switch (job.type) {
    case "scan-folder":
      await runScanJob(env, job.folder, job.force === true, now);
      return;
    case "quick-match":
      // Provider errors (rate limits, timeouts) throw and are retried later.
      await runQuickMatch(env, job.itemId, job.userId, now);
      return;
    case "download-episode":
      // Permanent failures are recorded on the episode; network trouble throws and is retried.
      await downloadEpisode(env, job.episodeId, now);
      return;
    case "check-feed":
      // Feed problems are recorded on the show, not retried: the next hourly check tries again.
      await checkFeed(env, job.itemId, now);
      return;
  }
}

/** Row of ingest_folders the scan job reads. */
interface FolderRow {
  state: string;
  last_event_at: number | null;
}

/**
 * Run a folder scan, unless the folder is still receiving files, in which
 * case push the scan back (the other half of the debounce in events.ts).
 */
export async function runScanJob(env: Env, folder: string, force: boolean, now: number): Promise<ScanOutcome | null> {
  const db = env.DB;
  const row = await db
    .prepare("SELECT state, last_event_at FROM ingest_folders WHERE folder = ?")
    .bind(folder)
    .first<FolderRow>();

  // Still busy: files arrived less than a quiet period ago. Re-queue for the
  // remaining time instead of scanning a half-uploaded book.
  const quietUntil = (row?.last_event_at ?? 0) + SCAN_DELAY_SECONDS * 1000;
  if (!force && quietUntil > now + 1000) {
    const wait = Math.max(5, Math.ceil((quietUntil - now) / 1000));
    await env.JOBS.send({ type: "scan-folder", folder }, { delaySeconds: wait });
    return null;
  }

  await db
    .prepare(
      `INSERT INTO ingest_folders (folder, library_id, state, attempts, updated_at)
       VALUES (?1, ?2, 'scanning', 1, ?3)
       ON CONFLICT (folder) DO UPDATE SET state = 'scanning', attempts = attempts + 1, updated_at = ?3`,
    )
    .bind(folder, folder.startsWith("podcasts/") ? "podcasts" : "books", now)
    .run();

  let outcome: ScanOutcome;
  try {
    outcome = await scanFolder(env, folder, now);
  } catch (err) {
    if (!(err instanceof ScanError)) {
      // Transient (R2/D1 hiccup): note it for the ingest page, then retry.
      await db
        .prepare("UPDATE ingest_folders SET state = 'pending', error = ?, updated_at = ? WHERE folder = ?")
        .bind(`Retrying after error: ${(err as Error).message}`, Date.now(), folder)
        .run();
      throw err;
    }
    outcome = { state: "failed", itemId: null, fileCount: 0, detail: err.message };
  }

  // If new files arrived while scanning, an event already queued another
  // scan; leave the folder "pending" rather than claiming it's up to date.
  await db
    .prepare(
      `UPDATE ingest_folders SET
         state = CASE WHEN last_event_at > ?1 THEN 'pending' ELSE ?2 END,
         item_id = ?3, scanned_at = ?4, error = ?5, file_count = ?6,
         attempts = CASE WHEN ?2 = 'failed' THEN attempts ELSE 0 END,
         updated_at = ?4
       WHERE folder = ?7`,
    )
    .bind(now, outcome.state, outcome.itemId, Date.now(), outcome.detail, outcome.fileCount, folder)
    .run();
  // A folder with no files at all is gone (deleted book, emptied folder):
  // drop its row so the ingest page doesn't fill up with empty entries.
  if (outcome.state === "empty" && outcome.fileCount === 0) {
    await db
      .prepare("DELETE FROM ingest_folders WHERE folder = ? AND state = 'empty' AND file_count = 0")
      .bind(folder)
      .run();
  }
  console.log(JSON.stringify({ event: "scan_done", folder, ...outcome }));
  return outcome;
}

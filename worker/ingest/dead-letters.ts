/**
 * Consumer for the dead-letter queue: messages that failed every retry.
 *
 * Nothing is retried from here. Each failure is recorded where an admin will
 * see it — the folder on the ingest status page, or the episode in its show —
 * with a Rescan / Retry button to try again by hand.
 */
import type { Env } from "../env";
import { isJob, isR2Event } from "./messages";
import { itemFolderOf, libraryOf } from "./path-rules";

const GAVE_UP = "Gave up after repeated failures.";

/** Record every dead-lettered message as a visible failure. */
export async function handleDeadLetters(batch: MessageBatch<unknown>, env: Env, now = Date.now()): Promise<void> {
  const db = env.DB;
  const statements: D1PreparedStatement[] = [];

  /** Upsert a folder into the failed state, keeping any earlier error text. */
  const failFolder = (folder: string) => {
    const library = libraryOf(folder);
    if (!library) return;
    statements.push(
      db
        .prepare(
          `INSERT INTO ingest_folders (folder, library_id, state, error, updated_at)
           VALUES (?1, ?2, 'failed', ?3, ?4)
           ON CONFLICT (folder) DO UPDATE SET state = 'failed',
             error = COALESCE(ingest_folders.error, ?3), updated_at = ?4`,
        )
        .bind(folder, library, GAVE_UP, now),
    );
  };

  for (const message of batch.messages) {
    const body = message.body;
    console.error(JSON.stringify({ event: "dead_letter", body }));
    if (isR2Event(body)) {
      const folder = itemFolderOf(body.object.key);
      if (folder) failFolder(folder);
    } else if (isJob(body)) {
      if (body.type === "scan-folder") failFolder(body.folder);
      else if (body.type === "download-episode") {
        statements.push(
          db
            // Keep the last error's reason: "Retrying: X" becomes "Gave up: X".
            .prepare(
              `UPDATE episodes SET status = 'failed',
                 error = CASE WHEN error LIKE 'Retrying: %' THEN 'Gave up: ' || substr(error, 11) ELSE COALESCE(error, ?) END
               WHERE id = ? AND r2_key IS NULL`,
            )
            .bind(GAVE_UP, body.episodeId),
        );
      }
      // quick-match and check-feed failures only matter in the logs (the next hourly check retries).
    }
  }
  if (statements.length > 0) await db.batch(statements);
  batch.ackAll();
}

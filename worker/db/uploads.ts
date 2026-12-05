/**
 * The uploads table: browser uploads in progress (R2 multipart uploads the
 * Worker started), and the hourly cleanup of abandoned ones.
 */
import type { Env } from "../env";

/** A row of the uploads table. */
export interface UploadRow {
  id: string;
  user_id: string;
  r2_key: string;
  upload_id: string;
  size: number;
  part_size: number;
  created_at: number;
  completed_at: number | null;
  aborted_at: number | null;
}

/** Uploads left unfinished this long are cancelled by the hourly cleanup. */
export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

/**
 * Cancel uploads nobody finished (closed tab, lost laptop), so their parts
 * don't sit in R2. R2 would drop them after 7 days anyway; this is sooner.
 * @returns how many were cancelled
 */
export async function abortStaleUploads(env: Pick<Env, "DB" | "LIBRARY">, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM uploads WHERE completed_at IS NULL AND aborted_at IS NULL AND created_at < ? LIMIT 200`,
  )
    .bind(now - STALE_UPLOAD_MS)
    .all<UploadRow>();
  for (const row of results) {
    try {
      await env.LIBRARY.resumeMultipartUpload(row.r2_key, row.upload_id).abort();
    } catch {
      // Already gone.
    }
  }
  if (results.length > 0) {
    await env.DB.batch(
      results.map((r) => env.DB.prepare("UPDATE uploads SET aborted_at = ? WHERE id = ?").bind(now, r.id)),
    );
  }
  return results.length;
}

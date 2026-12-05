/**
 * Message shapes for the three queues.
 *
 *   auraweb-events  ← R2 event notifications (shape defined by Cloudflare)
 *   auraweb-jobs    ← JobMessage, sent by this Worker (often with a delay)
 *   auraweb-dlq     ← either of the above, after every retry failed
 */

/** Body of an R2 event notification, as documented by Cloudflare. */
export interface R2EventMessage {
  account: string;
  bucket: string;
  object: { key: string; size?: number; eTag?: string };
  action: "PutObject" | "CopyObject" | "CompleteMultipartUpload" | "DeleteObject" | "LifecycleDeletion";
  eventTime: string;
  copySource?: { bucket: string; object: string };
}

/** Work items the Worker queues for itself. */
export type JobMessage =
  /** Rebuild one item from its R2 folder (debounced: see ingest/events.ts). */
  | { type: "scan-folder"; folder: string; force?: boolean }
  /** Fetch one podcast episode's audio into R2. */
  | { type: "download-episode"; episodeId: string }
  /** Check one podcast feed for new episodes (queued hourly by the cron). */
  | { type: "check-feed"; itemId: string }
  /** Fill missing description/cover for one item from the metadata providers. */
  | { type: "quick-match"; itemId: string; userId: string | null };

/** True when a queue message body looks like an R2 event notification. */
export function isR2Event(body: unknown): body is R2EventMessage {
  return (
    typeof body === "object" &&
    body !== null &&
    "action" in body &&
    "object" in body &&
    typeof (body as R2EventMessage).object?.key === "string"
  );
}

/** True when a queue message body is one of our own job messages. */
export function isJob(body: unknown): body is JobMessage {
  return typeof body === "object" && body !== null && typeof (body as JobMessage).type === "string";
}

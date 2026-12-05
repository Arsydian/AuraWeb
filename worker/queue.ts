/**
 * Queue consumer: one handler for all three queues, dispatched by queue name.
 *
 *   auraweb-events  R2 event notifications → record + schedule debounced folder scans
 *   auraweb-jobs    folder scans, quick-match, podcast episode downloads
 *   auraweb-dlq     anything that failed every retry → recorded as a failure
 */
import type { Env } from "./env";
import { handleEventBatch } from "./ingest/events";
import { handleDeadLetters } from "./ingest/dead-letters";
import { handleJobBatch } from "./ingest/jobs";

export async function handleQueue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
  // Queue names may carry an environment suffix; match on the stem.
  if (batch.queue.endsWith("-events")) return handleEventBatch(batch, env);
  if (batch.queue.endsWith("-jobs")) return handleJobBatch(batch, env, ctx);
  if (batch.queue.endsWith("-dlq")) return handleDeadLetters(batch, env);
  console.warn(JSON.stringify({ event: "unknown_queue", queue: batch.queue }));
  batch.ackAll();
}

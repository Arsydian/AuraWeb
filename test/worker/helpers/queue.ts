/**
 * A JOBS queue that records what was sent instead of delivering it, so tests
 * decide when (and whether) queued scans and lookups run.
 */
import type { JobMessage } from "../../../worker/ingest/messages";

export interface SentJob {
  body: JobMessage;
  delaySeconds?: number;
}

/** A recording stand-in for the JOBS binding. */
export function recordingQueue(): { sent: SentJob[]; queue: Queue<JobMessage> } {
  const sent: SentJob[] = [];
  const queue = {
    async send(body: JobMessage, options?: QueueSendOptions) {
      sent.push({ body, delaySeconds: options?.delaySeconds });
    },
    async sendBatch(messages: Iterable<MessageSendRequest<JobMessage>>) {
      for (const m of messages) sent.push({ body: m.body, delaySeconds: m.delaySeconds });
    },
  } as unknown as Queue<JobMessage>;
  return { sent, queue };
}

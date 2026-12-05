/**
 * Worker entry point.
 *
 *   fetch     — the JSON API under /api/v1 (static web-player files never reach
 *               this code; Cloudflare serves them directly from the assets store)
 *   queue     — R2 upload events, folder scans, podcast downloads, failures
 *   scheduled — hourly podcast feed checks and housekeeping
 */
import { registerV1 } from "./api/v1";
import { createApp } from "./app";
import type { Env } from "./env";
import { handleQueue } from "./queue";
import { handleScheduled } from "./scheduled";

const app = createApp(registerV1);

export default {
  fetch: app.fetch,
  queue: handleQueue,
  scheduled: handleScheduled,
} satisfies ExportedHandler<Env>;

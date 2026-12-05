/**
 * Hourly cron (wrangler.jsonc "triggers"): podcast feeds and housekeeping.
 *
 *   - queue a check of every podcast feed (each runs as its own job, so one
 *     slow publisher can't hold up the rest)
 *   - cancel browser uploads left unfinished for a day
 *
 * Each task runs on its own, so one failing doesn't stop the others.
 */
import type { Env } from "./env";
import { abortStaleUploads } from "./db/uploads";
import { queueDueFeedChecks } from "./podcasts/feeds";

export async function handleScheduled(_c: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  const tasks: Array<[string, () => Promise<unknown>]> = [
    ["queue_feed_checks", () => queueDueFeedChecks(env)],
    ["abort_stale_uploads", () => abortStaleUploads(env)],
  ];
  for (const [name, run] of tasks) {
    try {
      const result = await run();
      console.log(JSON.stringify({ event: "housekeeping", task: name, result }));
    } catch (err) {
      console.error(JSON.stringify({ event: "housekeeping_failed", task: name, error: String(err) }));
    }
  }
}

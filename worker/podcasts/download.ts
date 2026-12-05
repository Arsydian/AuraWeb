/**
 * The download-episode job: copy one episode's audio from the publisher into
 * the show's R2 folder.
 *
 * The audio streams straight through the Worker into R2, so a 200 MB episode
 * never sits in memory. R2 needs to know an upload's length up front: when
 * the publisher sends Content-Length the body is piped through a
 * FixedLengthStream; when it doesn't (chunked or compressed responses), the
 * audio goes up as a multipart upload in fixed-size parts instead.
 *
 * After the upload the episode is playable at once. The folder scan that
 * follows (debounced, like any upload) reads the file's real length and
 * chapters; the feed's title and description are kept.
 */
import type { Env } from "../env";
import { recordFolderActivity } from "../ingest/events";
import { audioMimeFor } from "../ingest/probe/probe";
import { USER_AGENT } from "../metadata/providers/common";
import { audioExtension, episodeFileName } from "./feed";
import { type FetchFn, defaultFetch } from "./fetch";
import { pruneDownloads } from "./episodes";

/** Size of each part when the length is unknown (R2 needs equal parts of at least 5 MiB). */
export const DOWNLOAD_PART_SIZE = 10 * 1024 * 1024;

/** Largest episode accepted (a single R2 upload tops out at 5 GB). */
const MAX_EPISODE_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * A download problem. `permanent` ones (404, a web page instead of audio)
 * fail the episode at once; the rest are retried by the queue.
 */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

interface EpisodeToFetch {
  id: string;
  item_id: string;
  title: string;
  pub_date: number | null;
  enclosure_url: string | null;
  enclosure_type: string | null;
  r2_key: string | null;
  folder: string;
}

export type DownloadOutcome = "downloaded" | "already-here" | "gone" | "failed";

/**
 * Run one download job.
 * @returns what happened; throws (after noting the error) when a retry may help
 */
export async function downloadEpisode(
  env: Env,
  episodeId: string,
  now = Date.now(),
  fetchFn: FetchFn = defaultFetch,
  partSize = DOWNLOAD_PART_SIZE,
): Promise<DownloadOutcome> {
  const db = env.DB;
  const ep = await db
    .prepare(
      `SELECT e.id, e.item_id, e.title, e.pub_date, e.enclosure_url, e.enclosure_type, e.r2_key, i.folder
       FROM episodes e JOIN items i ON i.id = e.item_id WHERE e.id = ?`,
    )
    .bind(episodeId)
    .first<EpisodeToFetch>();
  // Unsubscribed or deleted since the job was queued.
  if (!ep) return "gone";
  if (ep.r2_key) return "already-here";

  const setStatus = (status: string, error: string | null) =>
    db
      .prepare("UPDATE episodes SET status = ?, error = ? WHERE id = ? AND r2_key IS NULL")
      .bind(status, error, ep.id)
      .run();

  if (!ep.enclosure_url) {
    await setStatus("failed", "The feed has no audio link for this episode.");
    return "failed";
  }
  await setStatus("downloading", null);
  try {
    const { key, size, mime } = await fetchIntoR2(env.LIBRARY, ep, fetchFn, partSize);
    const [, updated] = await db.batch([
      // A folder scan that ran between the upload and this update may have
      // indexed the new file as a separate, file-only episode: drop that copy.
      db.prepare("DELETE FROM episodes WHERE r2_key = ? AND guid IS NULL AND id != ?").bind(key, ep.id),
      db
        .prepare(
          `UPDATE episodes SET r2_key = ?, mime = ?, size = ?, etag = NULL, status = 'downloaded', error = NULL
           WHERE id = ? RETURNING id`,
        )
        .bind(key, mime, size, ep.id),
    ]);
    if (!updated?.results.length) {
      // The episode went away while downloading (show unsubscribed): don't leave an orphan file.
      await env.LIBRARY.delete(key);
      return "gone";
    }
  } catch (err) {
    if (err instanceof DownloadError && err.permanent) {
      await setStatus("failed", err.message);
      console.warn(JSON.stringify({ event: "episode_download_failed", episodeId, error: err.message }));
      return "failed";
    }
    // Retry later; until then the episode shows as waiting, with the reason.
    await setStatus("queued", `Retrying: ${(err as Error).message}`);
    throw err;
  }

  // Scan for length and chapters (debounced with any other new files), then
  // apply the show's "keep latest" setting.
  await recordFolderActivity(env, [ep.folder], now);
  await pruneDownloads(env, ep.item_id, now);
  console.log(JSON.stringify({ event: "episode_downloaded", episodeId, itemId: ep.item_id }));
  return "downloaded";
}

/**
 * Pick the R2 key: "<folder><date> <title>.<ext>". If another file already
 * has that name, the episode id is added to keep both. A file left by an
 * earlier attempt at this same episode is overwritten.
 */
async function chooseKey(bucket: R2Bucket, folder: string, name: string, episodeId: string): Promise<string> {
  const key = `${folder}${name}`;
  const head = await bucket.head(key);
  if (!head || head.customMetadata?.episodeId === episodeId) return key;
  const dot = name.lastIndexOf(".");
  return `${folder}${name.slice(0, dot)} [${episodeId.slice(0, 6)}]${name.slice(dot)}`;
}

/** Fetch the enclosure and store it in R2. */
async function fetchIntoR2(
  bucket: R2Bucket,
  ep: EpisodeToFetch,
  fetchFn: FetchFn,
  partSize: number,
): Promise<{ key: string; size: number; mime: string }> {
  let res: Response;
  try {
    res = await fetchFn(ep.enclosure_url!, {
      headers: { "User-Agent": USER_AGENT, Accept: "audio/*, */*;q=0.5" },
      redirect: "follow",
      // Generous: the queue gives a consumer 15 minutes of wall time.
      signal: AbortSignal.timeout(14 * 60_000),
    });
  } catch (err) {
    const timedOut = (err as Error).name === "TimeoutError";
    throw new DownloadError(timedOut ? "The download took too long." : "Couldn't reach the episode's server.", false);
  }
  if ([401, 403, 404, 410].includes(res.status)) {
    throw new DownloadError(`The episode's audio is no longer available (HTTP ${res.status}).`, true);
  }
  if (!res.ok || !res.body) {
    const retry = res.status >= 500 || res.status === 429 || res.status === 408;
    throw new DownloadError(`The episode's server answered HTTP ${res.status}.`, !retry);
  }
  const contentType = (res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType.startsWith("text/html")) {
    await res.body.cancel();
    throw new DownloadError("The episode link opened a web page instead of audio.", true);
  }

  // Name from the final URL after redirects (tracking prefixes hide the real file).
  const ext = audioExtension(res.url || ep.enclosure_url!, ep.enclosure_type ?? contentType);
  const key = await chooseKey(bucket, ep.folder, episodeFileName(ep.title, ep.pub_date, ext), ep.id);
  const mime = audioMimeFor(key) ?? "audio/mpeg";
  const options: R2PutOptions = { httpMetadata: { contentType: mime }, customMetadata: { episodeId: ep.id } };

  // Content-Length describes the compressed body when Content-Encoding is
  // set, and the Worker decompresses: only trust it for uncompressed bodies.
  const encoding = (res.headers.get("Content-Encoding") ?? "identity").toLowerCase();
  const length = encoding === "identity" ? Number(res.headers.get("Content-Length") ?? "") : NaN;
  if (Number.isFinite(length) && length > 0) {
    if (length > MAX_EPISODE_BYTES) {
      await res.body.cancel();
      throw new DownloadError("The episode file is too large (over 4 GB).", true);
    }
    const { readable, writable } = new FixedLengthStream(length);
    const [stored] = await Promise.all([bucket.put(key, readable, options), res.body.pipeTo(writable)]);
    return { key, size: stored?.size ?? length, mime };
  }
  const size = await uploadInParts(bucket, key, res.body, options, partSize);
  return { key, size, mime };
}

/**
 * Store a body of unknown length as a multipart upload: equal parts of
 * `partSize` bytes and a shorter last part. Aborted (parts discarded) on error.
 * @returns the total size
 */
export async function uploadInParts(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: R2MultipartOptions,
  partSize: number,
): Promise<number> {
  const upload = await bucket.createMultipartUpload(key, options);
  try {
    const parts: R2UploadedPart[] = [];
    let buffer = new Uint8Array(partSize);
    let filled = 0;
    let total = 0;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_EPISODE_BYTES) throw new DownloadError("The episode file is too large (over 4 GB).", true);
      let offset = 0;
      while (offset < value.byteLength) {
        const n = Math.min(partSize - filled, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + n), filled);
        filled += n;
        offset += n;
        if (filled === partSize) {
          parts.push(await upload.uploadPart(parts.length + 1, buffer));
          // A fresh buffer: the finished part may still be being sent.
          buffer = new Uint8Array(partSize);
          filled = 0;
        }
      }
    }
    if (total === 0) throw new DownloadError("The episode file is empty.", true);
    if (filled > 0) parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, filled)));
    await upload.complete(parts);
    return total;
  } catch (err) {
    await upload.abort().catch(() => undefined);
    throw err;
  }
}

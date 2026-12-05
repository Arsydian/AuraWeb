/**
 * Scan one item folder in R2 and bring the catalog in line with it.
 *
 * Called by the jobs queue consumer (jobs.ts) after an upload settles, and by
 * "Rescan" in the admin UI. Idempotent: scanning an unchanged folder rewrites
 * the same rows. Files whose ETag matches the stored track reuse the cached
 * probe, so a rescan after a metadata edit costs one R2 list and a few small
 * reads, not a re-probe of every file.
 *
 *   list folder ─► classify files ─► probe new/changed audio ─► read sidecars
 *        ─► merge metadata ─► order tracks, build chapters ─► pick cover ─► D1 batch
 */
import type { Env } from "../env";
import { stableId } from "../lib/ids";
import {
  type LibraryId,
  DERIVED_PREFIX,
  basename,
  itemFolderOf,
  libraryOf,
  naturalCompare,
  parseItemFolder,
  stem,
} from "./path-rules";
import { BlockCachedSource, r2Reader } from "./probe/range-source";
import { type ProbeResult, UNSUPPORTED_AUDIO, audioMimeFor, extensionOf, probeAudio } from "./probe/probe";
import {
  type M3uEntry,
  type SidecarMeta,
  parseDescTxt,
  parseInfoTxt,
  parseM3u,
  parseMetadataJson,
  parseReaderTxt,
} from "./sidecars";
import { type ItemMeta, combineTextSidecars, mergeItemMeta } from "./merge";
import {
  type BookChapter,
  type OrderedTrack,
  type ProbedFile,
  buildChapters,
  isImage,
  layoutTracks,
  normalizeChapters,
  orderFiles,
  pickCoverImage,
  trackTitles,
} from "./assemble";
import {
  type EpisodeWrite,
  type TrackProbeCache,
  getExistingItem,
  loadLockedValues,
  removeItem,
  writeBook,
  writePodcast,
} from "../db/catalog-write";
import { jsonArray } from "../db/sql";
import { decodeEntities, squish } from "../lib/text";

/** Result of a scan, recorded in ingest_folders. */
export interface ScanOutcome {
  state: "indexed" | "unsupported" | "empty" | "failed";
  itemId: string | null;
  fileCount: number;
  /** Warnings (indexed) or the reason (unsupported/failed). */
  detail: string | null;
}

/** Sidecar files larger than this are ignored (they're text; 2 MB is generous). */
const MAX_SIDECAR_BYTES = 2 * 1024 * 1024;
/** Audio files probed at the same time. Bounded by memory (each probe caches up to 12 MB). */
const PROBE_CONCURRENCY = 3;
/**
 * New or changed audio files one scan will probe. Each costs 1–6 R2 reads
 * (a 150-part MP3 book measured 372), so 1000 files stays well inside the
 * Workers Paid default of 10,000 subrequests per invocation.
 */
export const MAX_PROBES_PER_SCAN = 1000;

/** Thrown for problems that should mark the folder failed without retrying. */
export class ScanError extends Error {}

/** Key of the cover AuraWeb extracts from embedded art. */
export function derivedCoverKey(itemId: string): string {
  return `${DERIVED_PREFIX}covers/${itemId}`;
}

/** Stable item id for a folder. */
export function itemIdFor(folder: string): Promise<string> {
  return stableId("item", folder);
}

// ─── R2 helpers ──────────────────────────────────────────────────────────────

/** Every object in an item folder (following list cursors). */
export async function listItemFolder(bucket: R2Bucket, folder: string): Promise<R2Object[]> {
  const out: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: folder, cursor, limit: 1000 });
    // A book folder can contain another book's folder (e.g. a series folder
    // that also holds audio); only keep files that belong to *this* item.
    for (const obj of page.objects) if (itemFolderOf(obj.key) === folder) out.push(obj);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

/** Read a small text object, or undefined when missing or too large. */
async function readText(bucket: R2Bucket, obj: R2Object | undefined): Promise<string | undefined> {
  if (!obj || obj.size > MAX_SIDECAR_BYTES) return undefined;
  const body = await bucket.get(obj.key);
  return body ? body.text() : undefined;
}

/** Run fn over items with at most `limit` in flight; results keep input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

// ─── File classification ─────────────────────────────────────────────────────

/** The least a file listing must say: an R2Object, or a local file in scripts. */
export interface FileRef {
  key: string;
  size: number;
}

/** A folder's files, sorted by what they are. */
export interface FolderFiles<T extends FileRef = R2Object> {
  audio: T[];
  unsupported: T[];
  images: T[];
  metadataJson?: T;
  infoTxt?: T;
  descTxt?: T;
  readerTxt?: T;
  playlist?: T;
}

/** Sort a folder's files into audio, images and sidecars. */
export function classify<T extends FileRef>(objects: T[]): FolderFiles<T> {
  const files: FolderFiles<T> = { audio: [], unsupported: [], images: [] };
  const sorted = [...objects].sort((a, b) => naturalCompare(a.key, b.key));
  for (const obj of sorted) {
    const name = basename(obj.key).toLowerCase();
    const ext = extensionOf(name);
    if (name.startsWith(".")) continue; // .DS_Store and friends
    if (audioMimeFor(name)) files.audio.push(obj);
    else if (UNSUPPORTED_AUDIO.has(ext)) files.unsupported.push(obj);
    else if (isImage(name)) files.images.push(obj);
    else if (name === "metadata.json") files.metadataJson = obj;
    else if (name === "desc.txt") files.descTxt = obj;
    else if (name === "reader.txt") files.readerTxt = obj;
    else if (ext === "txt" && !files.infoTxt) files.infoTxt = obj;
    else if ((ext === "m3u" || ext === "m3u8") && !files.playlist) files.playlist = obj;
  }
  return files;
}

// ─── Probing ─────────────────────────────────────────────────────────────────

/** Probe one audio object through the block cache. */
async function probeObject(bucket: R2Bucket, obj: R2Object, includeCover: boolean): Promise<ProbeResult> {
  const source = new BlockCachedSource(r2Reader(bucket, obj.key), obj.size);
  return probeAudio(source, audioMimeFor(obj.key)!, includeCover);
}

/** Cached probe columns of a book's existing tracks, by R2 key. */
interface CachedTrack {
  r2_key: string;
  idx: number;
  etag: string;
  mime: string;
  duration: number;
  codec: string | null;
  bitrate: number | null;
  sample_rate: number | null;
  channels: number | null;
  probe_json: string;
}

/** Turn a probe result into a ProbedFile. */
function toProbedFile(obj: R2Object, r: ProbeResult): ProbedFile {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    mime: audioMimeFor(obj.key)!,
    duration: r.duration,
    durationEstimated: r.durationEstimated,
    codec: r.codec,
    bitrate: r.bitrate,
    sampleRate: r.sampleRate,
    channels: r.channels,
    tags: r.tags,
    chapters: r.chapters,
  };
}

/** Rebuild a ProbedFile from the cached track row (file unchanged since last scan). */
function fromCache(obj: R2Object, row: CachedTrack): ProbedFile | null {
  let cache: TrackProbeCache;
  try {
    cache = JSON.parse(row.probe_json) as TrackProbeCache;
  } catch {
    return null;
  }
  if (!cache.tags) return null; // rows written before caching existed
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    mime: row.mime,
    duration: row.duration,
    durationEstimated: cache.durationEstimated,
    codec: row.codec,
    bitrate: row.bitrate,
    sampleRate: row.sample_rate,
    channels: row.channels,
    tags: cache.tags,
    chapters: cache.chapters ?? [],
  };
}

/**
 * Probe a folder's audio files, reusing cached results for unchanged files.
 * Files that fail to parse are skipped with a warning.
 */
async function probeBookFiles(
  env: Env,
  audio: R2Object[],
  cached: Map<string, CachedTrack>,
  warnings: string[],
): Promise<ProbedFile[]> {
  const toProbe = audio.filter((o) => cached.get(o.key)?.etag !== o.etag);
  if (toProbe.length > MAX_PROBES_PER_SCAN) {
    throw new ScanError(
      `This folder has ${toProbe.length} new audio files; one scan handles at most ${MAX_PROBES_PER_SCAN}. ` +
        "Merge the files into fewer parts, or split the book into separate folders.",
    );
  }
  const results = await mapLimit(audio, PROBE_CONCURRENCY, async (obj): Promise<ProbedFile | null> => {
    const row = cached.get(obj.key);
    if (row && row.etag === obj.etag) {
      const hit = fromCache(obj, row);
      if (hit) return hit;
    }
    try {
      return toProbedFile(obj, await probeObject(env.LIBRARY, obj, false));
    } catch (err) {
      warnings.push(`Couldn't read ${basename(obj.key)}: ${(err as Error).message}`);
      return null;
    }
  });
  return results.filter((r): r is ProbedFile => r !== null);
}

// ─── Cover ───────────────────────────────────────────────────────────────────

/** Inputs for choosing a cover. */
interface CoverInputs {
  images: R2Object[];
  /** The audio file whose embedded art is the fallback cover. */
  firstAudio: R2Object | undefined;
  /** cover_key from the previous scan (null: no cover, or a new item). */
  previousKey: string | null;
  /**
   * True when the previous scan saw this same firstAudio (same ETag) and the
   * item ended up with no cover: the file has no art, so don't probe it again.
   */
  firstAudioKnownArtless: boolean;
}

/**
 * Choose the item's cover: an image file in the folder, else the embedded art
 * of the first audio file, copied to _derived/covers/<itemId> (re-extracted
 * only when that file changes).
 */
async function resolveCover(
  env: Env,
  itemId: string,
  { images, firstAudio, previousKey, firstAudioKnownArtless }: CoverInputs,
): Promise<{ key: string; etag: string } | null> {
  const derivedKey = derivedCoverKey(itemId);
  const imageKey = pickCoverImage(images.map((i) => ({ key: i.key, size: i.size })));
  if (imageKey) {
    // An image file now exists: drop the extracted cover it replaces.
    if (previousKey === derivedKey) await env.LIBRARY.delete(derivedKey);
    const img = images.find((i) => i.key === imageKey)!;
    return { key: img.key, etag: img.etag };
  }
  if (!firstAudio || firstAudioKnownArtless) return null;

  const source = `${firstAudio.key}:${firstAudio.etag}`;
  const existing = await env.LIBRARY.head(derivedKey);
  if (existing?.customMetadata?.source === source) return { key: derivedKey, etag: existing.etag };

  let probe: ProbeResult;
  try {
    probe = await probeObject(env.LIBRARY, firstAudio, true);
  } catch {
    return null;
  }
  if (!probe.cover) {
    if (existing) await env.LIBRARY.delete(derivedKey);
    return null;
  }
  const put = await env.LIBRARY.put(derivedKey, probe.cover.data, {
    httpMetadata: { contentType: probe.cover.mime },
    customMetadata: { source },
  });
  return { key: derivedKey, etag: put.etag };
}

// ─── Shared steps ────────────────────────────────────────────────────────────

/** Who uploaded this folder through the web app (for "added by"), if anyone. */
async function uploaderOf(db: D1Database, folder: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT user_id FROM uploads WHERE r2_key >= ? AND r2_key < ? AND completed_at IS NOT NULL
       ORDER BY created_at LIMIT 1`,
    )
    // Range on the key instead of LIKE, so "%" or "_" in folder names can't misfire.
    .bind(folder, folder + String.fromCharCode(0xffff))
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

/** Parsed sidecar files of one folder. */
export interface Sidecars {
  metadataJson?: SidecarMeta;
  sidecarText?: SidecarMeta;
  sidecarAuthorText?: string;
  playlist?: M3uEntry[];
}

/**
 * Read and parse a folder's sidecar files.
 * @param read  fetches a file's text (undefined when missing or too large)
 */
export async function readSidecars<T extends FileRef>(
  files: FolderFiles<T>,
  read: (file: T) => Promise<string | undefined>,
  warnings: string[],
): Promise<Sidecars> {
  const get = (file: T | undefined) => (file ? read(file) : Promise.resolve(undefined));
  const [jsonText, infoText, descText, readerText, playlistText] = await Promise.all([
    get(files.metadataJson),
    get(files.infoTxt),
    get(files.descTxt),
    get(files.readerTxt),
    get(files.playlist),
  ]);
  let metadataJson: SidecarMeta | undefined;
  if (jsonText !== undefined) {
    const parsed = parseMetadataJson(jsonText);
    if (parsed.warning) warnings.push(parsed.warning);
    metadataJson = parsed.meta;
  }
  const info = infoText !== undefined ? parseInfoTxt(infoText) : undefined;
  return {
    metadataJson,
    sidecarText: combineTextSidecars(
      info?.meta,
      descText !== undefined ? parseDescTxt(descText) : undefined,
      readerText !== undefined ? parseReaderTxt(readerText) : undefined,
    ),
    sidecarAuthorText: info?.authorText,
    playlist: playlistText !== undefined ? parseM3u(playlistText) : undefined,
  };
}

/** The book a folder becomes, before anything is written. */
export interface BookAssembly {
  meta: ItemMeta;
  tracks: OrderedTrack[];
  chapters: BookChapter[];
  duration: number;
}

/**
 * Pure core of a book scan: order the probed files, merge metadata, lay out
 * the timeline and build chapters. Shared by the Worker and `npm run probe --
 * --book`, so a local preview shows exactly what the catalog will hold.
 *
 * @param lockedChapters hand-edited chapters to keep (when "chapters" is locked)
 */
export function assembleBook(
  folder: string,
  probed: ProbedFile[],
  sidecars: Sidecars,
  locked: Partial<ItemMeta> = {},
  lockedChapters?: Array<{ start: number; end: number | null; title: string }>,
): BookAssembly {
  const ordered = orderFiles(probed, sidecars.playlist);
  const meta = mergeItemMeta({
    path: parseItemFolder(folder),
    metadataJson: sidecars.metadataJson,
    sidecarText: sidecars.sidecarText,
    sidecarAuthorText: sidecars.sidecarAuthorText,
    tags: ordered[0]!.tags,
    multiFile: ordered.length > 1,
    locked,
    fallbackTitle: basename(folder.slice(0, -1)),
  });
  const tracks = layoutTracks(ordered, trackTitles(ordered, meta.title, sidecars.playlist));
  const duration = tracks.reduce((sum, t) => sum + t.duration, 0);
  const chapters =
    lockedChapters && lockedChapters.length > 0
      ? normalizeChapters(lockedChapters, duration)
      : buildChapters(tracks, sidecars.metadataJson);
  return { meta, tracks, chapters, duration };
}

/** Human-readable note about files that were skipped. */
export function unsupportedNote(files: FileRef[]): string | null {
  if (files.length === 0) return null;
  return `Skipped ${files.length} encrypted Audible file${files.length === 1 ? "" : "s"} (.aax/.aaxc) that can't be played.`;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Scan an item folder and write the result to D1.
 * @param folder item folder with trailing slash (see itemFolderOf)
 * @throws ScanError for permanent problems; other errors are transient (retry)
 */
export async function scanFolder(env: Env, folder: string, now = Date.now()): Promise<ScanOutcome> {
  const library = libraryOf(folder);
  if (!library || !folder.endsWith("/")) throw new ScanError(`Not a library folder: ${folder}`);
  const itemId = await itemIdFor(folder);
  const objects = await listItemFolder(env.LIBRARY, folder);
  const files = classify(objects);

  if (library === "podcasts") return scanPodcast(env, folder, itemId, files, objects.length, now);

  if (files.audio.length === 0) {
    await removeItemAndCover(env, itemId);
    if (files.unsupported.length > 0) {
      return {
        state: "unsupported",
        itemId: null,
        fileCount: objects.length,
        detail: unsupportedNote(files.unsupported),
      };
    }
    return { state: "empty", itemId: null, fileCount: objects.length, detail: null };
  }
  return scanBook(env, folder, library, itemId, files, objects.length, now);
}

/** Delete an item and its extracted cover. */
export async function removeItemAndCover(env: Env, itemId: string): Promise<void> {
  await removeItem(env.DB, itemId);
  await env.LIBRARY.delete(derivedCoverKey(itemId));
}

/** Book folders: tracks on one timeline plus chapters. */
async function scanBook(
  env: Env,
  folder: string,
  library: LibraryId,
  itemId: string,
  files: FolderFiles,
  fileCount: number,
  now: number,
): Promise<ScanOutcome> {
  const warnings: string[] = [];
  const existing = await getExistingItem(env.DB, itemId);
  const cachedRows = await env.DB.prepare(
    `SELECT r2_key, idx, etag, mime, duration, codec, bitrate, sample_rate, channels, probe_json
     FROM tracks WHERE item_id = ?`,
  )
    .bind(itemId)
    .all<CachedTrack>();
  const cached = new Map(cachedRows.results.map((r) => [r.r2_key, r]));

  const [probed, sidecars] = await Promise.all([
    probeBookFiles(env, files.audio, cached, warnings),
    readSidecars(files, (obj) => readText(env.LIBRARY, obj), warnings),
  ]);
  if (probed.length === 0) {
    throw new ScanError(warnings.join(" ") || "None of the audio files could be read.");
  }

  const lockedFields = existing ? jsonArray(existing.locked_fields) : [];
  const locked = existing ? await loadLockedValues(env.DB, itemId, lockedFields) : {};
  // Hand-edited chapters survive rescans (they're also in metadata.json).
  const lockedChapters = lockedFields.includes("chapters")
    ? (
        await env.DB.prepare("SELECT start, end, title FROM chapters WHERE item_id = ? ORDER BY idx")
          .bind(itemId)
          .all<{ start: number; end: number; title: string }>()
      ).results
    : undefined;
  const { meta, tracks, chapters, duration } = assembleBook(folder, probed, sidecars, locked, lockedChapters);

  const firstAudio = files.audio.find((a) => a.key === tracks[0]!.key);
  const previousFirst = cachedRows.results.find((r) => r.idx === 0);
  const cover = await resolveCover(env, itemId, {
    images: files.images,
    firstAudio,
    previousKey: existing?.cover_key ?? null,
    firstAudioKnownArtless:
      !!existing &&
      existing.cover_key === null &&
      previousFirst?.r2_key === firstAudio?.key &&
      previousFirst?.etag === firstAudio?.etag,
  });
  if (tracks.some((t) => t.durationEstimated)) warnings.push("Duration estimated from bitrate for some files.");
  const skipped = unsupportedNote(files.unsupported);
  if (skipped) warnings.push(skipped);

  await writeBook(
    env.DB,
    {
      id: itemId,
      libraryId: library,
      mediaType: "book",
      folder,
      meta,
      duration,
      size: tracks.reduce((sum, t) => sum + t.size, 0),
      trackCount: tracks.length,
      coverKey: cover?.key ?? null,
      coverEtag: cover?.etag ?? null,
      statusDetail: warnings.length ? warnings.join(" ") : null,
      now,
      addedBy: existing ? null : await uploaderOf(env.DB, folder),
    },
    tracks,
    chapters,
  );
  return { state: "indexed", itemId, fileCount, detail: warnings.length ? warnings.join(" ") : null };
}

// ─── Podcasts ────────────────────────────────────────────────────────────────

/** Existing episode row fields the podcast scan needs. */
interface EpisodeRow {
  id: string;
  guid: string | null;
  r2_key: string | null;
  etag: string | null;
  title: string;
  description: string | null;
  pub_date: number | null;
  duration: number;
  chapters: string;
}

/** Parse a tag date ("2025-03-14", "Tue, 12 Feb 2019 …") to epoch ms, or null. */
function parseTagDate(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Podcast show folders: each audio file is an episode. Feed-known episodes
 * (from an RSS subscription) keep their feed title and description; files
 * without a feed entry become episodes named from their tags.
 */
async function scanPodcast(
  env: Env,
  folder: string,
  itemId: string,
  files: FolderFiles,
  fileCount: number,
  now: number,
): Promise<ScanOutcome> {
  const db = env.DB;
  const [existing, feed, episodeRows] = await Promise.all([
    getExistingItem(db, itemId),
    db.prepare("SELECT item_id FROM podcast_feeds WHERE item_id = ?").bind(itemId).first(),
    db
      .prepare(
        "SELECT id, guid, r2_key, etag, title, description, pub_date, duration, chapters FROM episodes WHERE item_id = ?",
      )
      .bind(itemId)
      .all<EpisodeRow>(),
  ]);

  // A show with no files and no subscription is gone; a subscribed show stays
  // (its feed episodes remain available to download).
  if (files.audio.length === 0 && !feed) {
    await removeItemAndCover(env, itemId);
    return { state: "empty", itemId: null, fileCount, detail: null };
  }

  const warnings: string[] = [];
  const byKey = new Map(episodeRows.results.filter((e) => e.r2_key).map((e) => [e.r2_key!, e]));
  const toProbe = files.audio.filter((o) => byKey.get(o.key)?.etag !== o.etag);
  if (toProbe.length > MAX_PROBES_PER_SCAN) {
    throw new ScanError(
      `This show has ${toProbe.length} new episode files; one scan handles at most ${MAX_PROBES_PER_SCAN}.`,
    );
  }

  // Probe new or changed episode files.
  const episodes: EpisodeWrite[] = [];
  await mapLimit(files.audio, PROBE_CONCURRENCY, async (obj) => {
    const row = byKey.get(obj.key);
    if (row && row.etag === obj.etag) {
      episodes.push({
        id: row.id,
        title: row.title,
        description: row.description,
        pubDate: row.pub_date,
        r2Key: obj.key,
        mime: audioMimeFor(obj.key)!,
        size: obj.size,
        etag: obj.etag,
        duration: row.duration,
        chapters: jsonArray(row.chapters),
      });
      return;
    }
    let probe: ProbeResult;
    try {
      probe = await probeObject(env.LIBRARY, obj, false);
    } catch (err) {
      warnings.push(`Couldn't read ${basename(obj.key)}: ${(err as Error).message}`);
      return;
    }
    const pubDate = parseTagDate(probe.tags.date) ?? obj.uploaded.getTime();
    episodes.push({
      id: row?.id ?? (await stableId("episode", obj.key)),
      title: squish(decodeEntities(probe.tags.title ?? stem(basename(obj.key)))),
      description: probe.tags.description ? decodeEntities(probe.tags.description) : null,
      pubDate,
      r2Key: obj.key,
      mime: audioMimeFor(obj.key)!,
      size: obj.size,
      etag: obj.etag,
      duration: probe.duration,
      chapters: normalizeChapters(probe.chapters, probe.duration),
    });
  });

  // Episodes whose file is gone: feed episodes go back to "available",
  // file-only episodes disappear.
  const present = new Set(files.audio.map((o) => o.key));
  const gone = episodeRows.results.filter((e) => e.r2_key && !present.has(e.r2_key));
  const goneFeedIds = gone.filter((e) => e.guid !== null).map((e) => e.id);
  const goneFileIds = gone.filter((e) => e.guid === null).map((e) => e.id);

  const sidecars = await readSidecars(files, (obj) => readText(env.LIBRARY, obj), warnings);
  const lockedFields = existing ? jsonArray(existing.locked_fields) : [];
  const locked = existing ? await loadLockedValues(db, itemId, lockedFields) : {};
  const showName = parseItemFolder(folder).title ?? basename(folder.slice(0, -1));
  // Show-level metadata comes from metadata.json (written when subscribing to
  // a feed, or by the editor) and the folder name — not from episode tags,
  // which differ per episode and would make the show's title flip between
  // scans depending on which files happened to be re-probed.
  const meta = mergeItemMeta({
    path: { library: "podcasts", people: [], title: showName },
    metadataJson: sidecars.metadataJson,
    sidecarText: sidecars.sidecarText,
    multiFile: true,
    locked,
    fallbackTitle: showName,
  });
  meta.series = [];

  // Shows without a cover image use the newest episode's embedded art.
  const newest = [...files.audio].sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())[0];
  const cover = await resolveCover(env, itemId, {
    images: files.images,
    firstAudio: newest,
    previousKey: existing?.cover_key ?? null,
    firstAudioKnownArtless:
      !!existing && existing.cover_key === null && !!newest && byKey.get(newest.key)?.etag === newest.etag,
  });
  const skipped = unsupportedNote(files.unsupported);
  if (skipped) warnings.push(skipped);

  await writePodcast(
    db,
    {
      id: itemId,
      libraryId: "podcasts",
      mediaType: "podcast",
      folder,
      meta,
      duration: episodes.reduce((sum, e) => sum + e.duration, 0),
      size: episodes.reduce((sum, e) => sum + e.size, 0),
      trackCount: episodes.length,
      coverKey: cover?.key ?? null,
      coverEtag: cover?.etag ?? null,
      statusDetail: warnings.length ? warnings.join(" ") : null,
      now,
      addedBy: existing ? null : await uploaderOf(db, folder),
    },
    episodes,
    goneFeedIds,
    goneFileIds,
  );
  return { state: "indexed", itemId, fileCount, detail: warnings.length ? warnings.join(" ") : null };
}

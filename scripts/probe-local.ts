/**
 * Run the Worker's ingest code against local files. Nothing is written
 * anywhere; output goes to the console.
 *
 *   npm run probe -- <audio file> [<audio file> …]
 *       Probe single files: format, tags, chapters, and how many range reads
 *       the Worker would need for them in R2.
 *
 *   npm run probe -- --book <library root> <book folder> [<book folder> …]
 *       Preview how whole book folders will be indexed: the exact merge,
 *       track order and chapter logic the Worker runs after an upload.
 *       Folders are relative to the library root, e.g.
 *       npm run probe -- --book "\\SILVERBOX\Audiobooks" "Andy Weir/Project Hail Mary"
 *
 * Use it to check how a book will look before uploading it, or to debug odd files.
 */
import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { BlockCachedSource } from "../worker/ingest/probe/range-source";
import { type ProbeResult, audioMimeFor, probeAudio } from "../worker/ingest/probe/probe";
import { type ProbedFile } from "../worker/ingest/assemble";
import { itemFolderOf } from "../worker/ingest/path-rules";
import { assembleBook, classify, readSidecars, unsupportedNote } from "../worker/ingest/scan-folder";

/** Format seconds as h:mm:ss. */
function hms(seconds: number): string {
  const s = Math.round(seconds);
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Print "label  value", truncating long values. */
function show(label: string, value: unknown): void {
  if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return;
  const text = Array.isArray(value) ? value.join(" | ") : String(value);
  const oneLine = text.replace(/\n+/g, " ⏎ ");
  console.log(`  ${label.padEnd(12)} ${oneLine.length > 110 ? oneLine.slice(0, 107) + "…" : oneLine}`);
}

/** Probe a local file through the same block cache the Worker uses over R2. */
async function probePath(path: string, includeCover: boolean) {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const source = new BlockCachedSource(async (offset, length) => {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    }, size);
    const started = performance.now();
    const result = await probeAudio(source, audioMimeFor(path)!, includeCover);
    return { result, size, stats: source.stats, ms: Math.round(performance.now() - started) };
  } finally {
    await handle.close();
  }
}

// ─── Single files ────────────────────────────────────────────────────────────

async function probeFile(path: string): Promise<void> {
  if (!audioMimeFor(path)) {
    console.log(`\n✗ ${basename(path)}: not a supported audio file`);
    return;
  }
  try {
    const { result, size, stats, ms } = await probePath(path, true);
    console.log(`\n✓ ${basename(path)}  (${(size / 1048576).toFixed(1)} MB)`);
    console.log(
      `  ${result.container ?? "?"} / ${result.codec ?? "?"}  ${hms(result.duration)}${result.durationEstimated ? " (estimated)" : ""}` +
        `  ${result.bitrate ? Math.round(result.bitrate / 1000) + " kbps" : ""}  ${result.sampleRate ?? "?"} Hz`,
    );
    console.log(`  reads: ${stats.requests} request(s), ${(stats.bytes / 1048576).toFixed(2)} MB, ${ms} ms`);
    const t = result.tags;
    show("title", t.title);
    show("album", t.album);
    show("artists", t.artists);
    show("albumArtist", t.albumArtists);
    show("composers", t.composers);
    show("narrators", t.narrators);
    show("series", t.series && `${t.series} #${t.seriesPart ?? "?"}`);
    show("grouping", t.grouping);
    show("genres", t.genres);
    show("year", t.year);
    show("publisher", t.publisher);
    show("asin", t.asin);
    show("track", t.trackNumber !== undefined ? `${t.trackNumber}/${t.trackTotal ?? "?"}` : undefined);
    show("description", t.description);
    show("cover", result.cover ? `${result.cover.mime}, ${Math.round(result.cover.data.length / 1024)} KB` : undefined);
    printChapters(result.chapters);
  } catch (err) {
    console.log(`\n✗ ${basename(path)}: ${(err as Error).message}`);
  }
}

/** Print the first few and the last chapter. */
function printChapters(chapters: Array<{ start: number; title: string }>): void {
  console.log(`  chapters     ${chapters.length}`);
  for (const ch of chapters.slice(0, 4)) console.log(`    ${hms(ch.start)}  ${ch.title}`);
  if (chapters.length > 4) {
    const last = chapters[chapters.length - 1]!;
    console.log(`    …\n    ${hms(last.start)}  ${last.title}`);
  }
}

// ─── Whole book folders ──────────────────────────────────────────────────────

/** A local file posing as an R2 object: key as it would be in the bucket. */
interface LocalFile {
  key: string;
  size: number;
  path: string;
}

/** Every file under dir, recursively. */
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

async function previewBook(root: string, folderArg: string): Promise<void> {
  const dir = join(root, folderArg);
  const rel = relative(root, dir).split(sep).join("/");
  const folder = `audiobooks/${rel}/`;
  // Same key mapping the bucket will have after migration (rclone keeps paths).
  const files: LocalFile[] = [];
  for (const path of await walk(dir)) {
    const key = `audiobooks/${relative(root, path).split(sep).join("/")}`;
    if (itemFolderOf(key) === folder) files.push({ key, size: (await stat(path)).size, path });
  }
  const classified = classify(files);
  console.log(`\n▶ ${folder}`);
  if (classified.audio.length === 0) {
    console.log(`  ${unsupportedNote(classified.unsupported) ?? "No audio files: would be skipped."}`);
    return;
  }

  const warnings: string[] = [];
  const started = performance.now();
  let reads = 0;
  const probed: ProbedFile[] = [];
  for (const f of classified.audio) {
    let r: { result: ProbeResult; stats: { requests: number } };
    try {
      r = await probePath(f.path, false);
    } catch (err) {
      warnings.push(`Couldn't read ${basename(f.path)}: ${(err as Error).message}`);
      continue;
    }
    reads += r.stats.requests;
    probed.push({
      key: f.key,
      size: f.size,
      etag: "local",
      mime: audioMimeFor(f.key)!,
      duration: r.result.duration,
      durationEstimated: r.result.durationEstimated,
      codec: r.result.codec,
      bitrate: r.result.bitrate,
      sampleRate: r.result.sampleRate,
      channels: r.result.channels,
      tags: r.result.tags,
      chapters: r.result.chapters,
    });
  }
  const sidecars = await readSidecars(classified, (f) => readFile(f.path, "utf8"), warnings);
  if (probed.length === 0) {
    console.log(`  ✗ would fail: ${warnings.join(" ")}`);
    return;
  }
  const { meta, tracks, chapters, duration } = assembleBook(folder, probed, sidecars);
  const ms = Math.round(performance.now() - started);

  show("title", meta.title);
  show("subtitle", meta.subtitle);
  show("authors", meta.authors);
  show("narrators", meta.narrators);
  show("translators", meta.translators);
  show(
    "contributors",
    meta.contributors.map((c) => `${c.name}${c.label ? ` (${c.label})` : ""}`),
  );
  show(
    "series",
    meta.series.map((s) => `${s.name}${s.sequence ? ` #${s.sequence}` : ""}`),
  );
  show("genres", meta.genres);
  show("year", meta.publishedYear);
  show("publisher", meta.publisher);
  show("asin", meta.asin);
  show("description", meta.description);
  show(
    "sources",
    [
      sidecars.metadataJson && "metadata.json",
      sidecars.sidecarText && "text sidecar",
      sidecars.playlist && ".m3u",
      classified.images.length && `${classified.images.length} image(s)`,
    ].filter(Boolean),
  );
  console.log(
    `  duration     ${hms(duration)}  (${tracks.length} file${tracks.length === 1 ? "" : "s"}, ${reads} range reads, ${ms} ms)`,
  );
  for (const t of tracks.slice(0, 3)) console.log(`    ${hms(t.startOffset)}  [file] ${t.title}`);
  if (tracks.length > 3) console.log(`    … ${tracks.length - 3} more files`);
  printChapters(chapters);
  for (const w of warnings) console.log(`  ⚠ ${w}`);
}

// ─── Main ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
if (args[0] === "--book") {
  const [, root, ...folders] = args;
  if (!root || folders.length === 0) {
    console.error("Usage: npm run probe -- --book <library root> <book folder> [<book folder> …]");
    process.exit(1);
  }
  for (const folder of folders) await previewBook(root, folder);
} else if (args.length > 0) {
  for (const file of args) await probeFile(file);
} else {
  console.error("Usage: npm run probe -- <audio file> [<audio file> …]");
  console.error("       npm run probe -- --book <library root> <book folder> [<book folder> …]");
  process.exit(1);
}

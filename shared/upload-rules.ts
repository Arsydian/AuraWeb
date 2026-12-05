/**
 * Upload rules shared by the Upload page (which plans the upload and skips
 * files up front) and the Worker (which enforces the same rules, because the
 * browser can't be trusted to).
 *
 * Plain functions with no dependencies, so the web bundle can import them.
 */

/** Bytes per multipart part. R2 needs equal parts (except the last); 50 MiB keeps a retry cheap. */
export const PART_SIZE = 50 * 1024 * 1024;

/** Largest single file accepted (a 50-hour 128 kbps book is ~3 GB). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024 * 1024;

/** Longest key path inside a library (R2 allows 1024 bytes for the whole key). */
export const MAX_PATH_LENGTH = 900;

/** File types that can be uploaded, by extension. */
export const UPLOAD_TYPES: Record<string, string> = {
  // Audio
  m4b: "audio/mp4",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  oga: "audio/ogg",
  wav: "audio/wav",
  // Covers
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  // Sidecars the scanner reads
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  m3u: "audio/x-mpegurl",
  m3u8: "audio/x-mpegurl",
};

/** Audio extensions (a book folder needs at least one). */
export const AUDIO_EXTENSIONS = new Set(["m4b", "m4a", "mp4", "mp3", "aac", "flac", "ogg", "opus", "oga", "wav"]);

/** Lower-case extension of a file name, without the dot. */
export function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * Why a file is left out of an upload, or null to upload it.
 *   private      Audible license keys next to .aaxc files: never leave the computer
 *   encrypted    .aax/.aaxc can't be played; convert to .m4b first
 *   clutter      OS and sync-tool files
 *   unsupported  anything else that isn't audio, a cover or a sidecar
 */
export function skipReason(name: string): "private" | "encrypted" | "clutter" | "unsupported" | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".license.json") || lower.endsWith(".voucher")) return "private";
  const ext = extension(lower);
  if (ext === "aax" || ext === "aaxc") return "encrypted";
  if (
    lower.startsWith(".") ||
    lower === "thumbs.db" ||
    lower === "desktop.ini" ||
    /\.(ffs_db|ffs_lock|ffs_tmp|tmp|part|crdownload)$/.test(lower)
  ) {
    return "clutter";
  }
  return UPLOAD_TYPES[ext] ? null : "unsupported";
}

/** Characters that break paths on common systems (and control characters). */
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f<>:"/\\|?*]/g;

/**
 * Make one folder or file name safe: no path separators or reserved
 * characters, no leading/trailing spaces or dots (Windows drops trailing
 * dots), single spaces.
 */
export function cleanSegment(name: string): string {
  return name
    .replace(BAD_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 180)
    .trim();
}

/**
 * Check a path inside a library ("Author/Title/file.m4b").
 * Books need Author/Title/file (the scanner reads the author from the first
 * folder); podcasts need Show/file.
 * @returns an error sentence, or null when the path is fine
 */
export function checkUploadPath(library: "books" | "podcasts", path: string): string | null {
  if (path.length > MAX_PATH_LENGTH) return "The path is too long";
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p !== cleanSegment(p))) {
    return "Folder and file names can't be empty, start or end with dots or spaces, or contain < > : \" / \\ | ? *";
  }
  if (library === "books" && parts.length < 3) return "Books go in Author/Title/ folders";
  if (library === "podcasts" && parts.length < 2) return "Podcast episodes go in a show folder";
  const file = parts[parts.length - 1]!;
  const reason = skipReason(file);
  if (reason === "private") return "Audible license files are private and are never uploaded";
  if (reason === "encrypted") return "Encrypted Audible files (.aax/.aaxc) can't be played; convert them to .m4b first";
  if (reason) return `${file} isn't a file type the library uses`;
  return null;
}

/** Number of parts for a file of `size` bytes. */
export function partCount(size: number, partSize = PART_SIZE): number {
  return Math.max(1, Math.ceil(size / partSize));
}

/** Byte length of part `n` (1-based). */
export function partLength(size: number, n: number, partSize = PART_SIZE): number {
  const count = partCount(size, partSize);
  return n < count ? partSize : size - (count - 1) * partSize;
}

/**
 * Planning an upload: turning the files someone picked or dropped into books
 * (or podcast shows), with a guessed author, series and title for each, and
 * the library folder each book will be filed under.
 *
 * The layout matches what the scanner reads (worker/ingest/path-rules.ts):
 *
 *   audiobooks/<Author>/<Title>/<files>
 *   audiobooks/<Author>/<Series>/[NN] <Title>/<files>
 *   audiobooks/<Author>/<Title>/CD 1/<files>     (disc folders stay inside the book)
 *   podcasts/<Show>/<files>
 *
 * Guessing works from the picked folders' names, then from a metadata.json
 * in the book folder (Audiobookshelf/ReadFree style), which wins when present.
 * Every guess can be corrected on the Upload page before anything is sent.
 */
import { isDiscFolder, parseTitleFolder, titleFolderName } from "../../shared/folder-names";
import { AUDIO_EXTENSIONS, checkUploadPath, cleanSegment, extension, skipReason } from "../../shared/upload-rules";

export type UploadLibrary = "books" | "podcasts";

/** A file as picked, with its path relative to what was picked. */
export interface PickedFile {
  file: File;
  /**
   * "Andy Weir/Project Hail Mary/01.mp3" for a picked or dropped folder
   * (starting with that folder's own name); just the name for loose files.
   */
  path: string;
}

/** Why a file stays on this computer. */
export type PlanSkip = NonNullable<ReturnType<typeof skipReason>> | "empty";

/** A file of one book, with its place inside the book folder. */
export interface PlanFile {
  file: File;
  /** Path inside the book folder: "01.mp3", "CD 1/01.mp3". */
  relative: string;
  skip: PlanSkip | null;
}

/** One book (or podcast show) to upload. Text fields are editable. */
export interface UploadGroup {
  /** Stable id: the source folder path ("" for loose files). */
  id: string;
  /** Where the files came from, for display ("Andy Weir/Project Hail Mary"). */
  source: string;
  /** Books: author folder text ("Homer; Emily Wilson - translator" is fine). */
  author: string;
  /** Books: series name, or "". */
  series: string;
  /** Books: number in the series ("2", "1.5"), or "". */
  sequence: string;
  /** Book title, or the show name for podcasts. */
  title: string;
  files: PlanFile[];
}

/** Sentences for each skip reason, for the "left out" list. */
export const SKIP_TEXT: Record<PlanSkip, string> = {
  private: "Audible license file — private, never uploaded",
  encrypted: "Encrypted Audible file — convert to .m4b first",
  clutter: "System file",
  unsupported: "Not a file type the library uses",
  empty: "Empty file",
};

/** Natural order: "Part 2" before "Part 10". */
const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** The name part of a path. */
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Why a picked file is left out, or null to upload it. */
function planSkip(file: File, name: string): PlanSkip | null {
  return skipReason(name) ?? (file.size === 0 ? "empty" : null);
}

/** Is this a playable audio file that will be uploaded? */
const isAudio = (f: PlanFile) => f.skip === null && AUDIO_EXTENSIONS.has(extension(f.relative));

// ─── Grouping ───────────────────────────────────────────────────────────────

/**
 * The book folder a file belongs to: its folder, minus trailing disc folders
 * ("Title/CD 1/01.mp3" belongs to "Title").
 */
export function bookFolderOf(path: string): string {
  const dirs = path.split("/").slice(0, -1);
  while (dirs.length > 1 && isDiscFolder(dirs[dirs.length - 1]!)) dirs.pop();
  return dirs.join("/");
}

/**
 * Group picked files into books (or shows) and guess their details from the
 * folder names. Folders without any audio are left out (returned as `ignored`)
 * — an author folder's photo, say.
 */
export function planUpload(library: UploadLibrary, picked: PickedFile[]): { groups: UploadGroup[]; ignored: number } {
  const byFolder = new Map<string, PlanFile[]>();
  const showRoots = library === "podcasts" ? podcastShowRoots(picked) : null;

  for (const p of picked) {
    const folder = showRoots ? showFolderOf(p.path, showRoots) : bookFolderOf(p.path);
    const relative = folder ? p.path.slice(folder.length + 1) : p.path;
    const list = byFolder.get(folder) ?? [];
    list.push({ file: p.file, relative, skip: planSkip(p.file, baseName(p.path)) });
    byFolder.set(folder, list);
  }

  const groups: UploadGroup[] = [];
  let ignored = 0;
  for (const [folder, files] of byFolder) {
    if (!files.some(isAudio)) {
      ignored += files.length;
      continue;
    }
    files.sort((a, b) => naturalCompare(a.relative, b.relative));
    const guess =
      library === "books" ? guessBook(folder) : { author: "", series: "", sequence: "", title: lastSegment(folder) };
    groups.push({ id: folder, source: folder, ...guess, files });
  }
  groups.sort((a, b) => naturalCompare(a.source, b.source));
  return { groups, ignored };
}

const lastSegment = (folder: string) => folder.slice(folder.lastIndexOf("/") + 1);

/**
 * For podcasts, which picked top folders are shows themselves (they hold
 * episodes directly) rather than folders of shows.
 */
function podcastShowRoots(picked: PickedFile[]): Set<string> {
  const roots = new Set<string>();
  for (const p of picked) {
    const parts = p.path.split("/");
    if (parts.length === 2 && AUDIO_EXTENSIONS.has(extension(parts[1]!))) roots.add(parts[0]!);
  }
  return roots;
}

/** The show folder of a podcast file: the picked folder, or the folder inside it. */
function showFolderOf(path: string, showRoots: Set<string>): string {
  const parts = path.split("/");
  if (parts.length === 1) return "";
  if (showRoots.has(parts[0]!) || parts.length === 2) return parts[0]!;
  return `${parts[0]}/${parts[1]}`;
}

// ─── Guessing details ───────────────────────────────────────────────────────

/**
 * Guess author, series and title from a book folder's path (relative to what
 * was picked, starting with the picked folder's name).
 *
 *   "Project Hail Mary"                          → title only
 *   "Andy Weir - Project Hail Mary"              → author and title
 *   "Andy Weir/Project Hail Mary"                → picked an author folder
 *   "Ember Archive/[02] The Lantern Vault"       → picked a series folder
 *   "Audiobooks/Andy Weir/Project Hail Mary"     → picked a folder of authors
 *   "Mira Okonkwo/Ember Archive/[02] The Lantern Vault"
 *   "Audiobooks/Mira Okonkwo/Ember Archive/[02] The Lantern Vault"
 */
export function guessBook(folder: string): Pick<UploadGroup, "author" | "series" | "sequence" | "title"> {
  const segs = folder ? folder.split("/") : [];
  const guess = { author: "", series: "", sequence: "", title: "" };
  if (segs.length === 0) return guess;

  const { title, sequence } = parseTitleFolder(segs[segs.length - 1]!);
  guess.title = title;
  guess.sequence = sequence ?? "";
  const above = segs.slice(0, -1);
  if (above.length >= 3 || (above.length === 2 && sequence)) {
    // …/Author/Series/[NN] Title
    guess.author = above[above.length - 2]!;
    guess.series = above[above.length - 1]!;
  } else if (above.length === 2) {
    // Library/Author/Title
    guess.author = above[1]!;
  } else if (above.length === 1) {
    // A numbered title under one folder is most likely a series folder.
    if (sequence) guess.series = above[0]!;
    else guess.author = above[0]!;
  }

  // "Author - Title" folder names.
  if (!guess.author) {
    const dash = guess.title.split(" - ");
    if (dash.length === 2 && dash[0]!.trim() && dash[1]!.trim()) {
      guess.author = dash[0]!.trim();
      guess.title = dash[1]!.trim();
    }
  }
  return guess;
}

/** A book folder's metadata.json, if it has one at the top. */
export function metadataFile(group: UploadGroup): File | null {
  return group.files.find((f) => f.relative.toLowerCase() === "metadata.json" && f.skip === null)?.file ?? null;
}

/**
 * Fill author, title and series from the book's metadata.json, which is more
 * reliable than folder names. Unreadable files are ignored.
 */
export async function applyMetadataJson(group: UploadGroup): Promise<UploadGroup> {
  const file = metadataFile(group);
  if (!file || file.size > 2 * 1024 * 1024) return group;
  try {
    const json = JSON.parse((await file.text()).replace(/^\uFEFF/, "")) as Record<string, unknown>;
    return { ...group, ...fromMetadataJson(json) };
  } catch {
    return group;
  }
}

/** The parts of an Audiobookshelf-style metadata.json the upload uses. */
export function fromMetadataJson(json: Record<string, unknown>): Partial<UploadGroup> {
  const out: Partial<UploadGroup> = {};
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];
  if (typeof json.title === "string" && json.title.trim()) out.title = json.title.trim();
  const authors = strings(json.authors);
  if (authors.length > 0) out.author = authors.join("; ");
  // "Ember Archive #2"
  const series = strings(json.series)[0];
  if (series) {
    const m = /^(.*?)\s*#\s*([\d.]+)\s*$/.exec(series);
    out.series = m ? m[1]! : series;
    out.sequence = m ? m[2]! : "";
  }
  return out;
}

// ─── Target paths ───────────────────────────────────────────────────────────

/**
 * The folder inside the library a group goes to, with trailing slash:
 * "Andy Weir/Project Hail Mary/", "Mira Okonkwo/Ember Archive/[02] The Lantern Vault/",
 * "Show Name/".
 */
export function targetFolder(library: UploadLibrary, g: UploadGroup): string {
  if (library === "podcasts") return `${cleanSegment(g.title)}/`;
  const series = cleanSegment(g.series);
  const title = cleanSegment(titleFolderName(g.title, series ? g.sequence.trim() || null : null));
  return `${cleanSegment(g.author)}/${series ? `${series}/` : ""}${title}/`;
}

/** What's wrong with a group as entered, or null when it can be uploaded. */
export function groupProblem(library: UploadLibrary, g: UploadGroup): string | null {
  if (library === "books") {
    if (!cleanSegment(g.author)) return "Add the author";
    if (!cleanSegment(g.title)) return "Add the title";
    if (g.sequence.trim() && !/^\d+(\.\d+)?$/.test(g.sequence.trim()))
      return "The series number should be like 2 or 1.5";
  } else if (!cleanSegment(g.title)) {
    return "Add the show name";
  }
  const folder = targetFolder(library, g);
  for (const f of g.files) {
    if (f.skip) continue;
    const problem = checkUploadPath(library, folder + f.relative);
    if (problem) return `${f.relative}: ${problem}`;
  }
  return null;
}

/** Files that will be uploaded (not skipped). */
export const uploadFiles = (g: UploadGroup) => g.files.filter((f) => f.skip === null);

/** Files left out, with reasons. */
export const skippedFiles = (g: UploadGroup) => g.files.filter((f) => f.skip !== null);

// ─── Reading what was picked ────────────────────────────────────────────────

/** Files from an <input type="file"> (with or without webkitdirectory). */
export function pickedFromInput(files: FileList | File[]): PickedFile[] {
  return [...files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
}

/**
 * Files from a drag and drop: folders are walked recursively. Browsers hand
 * out directory listings in batches, so each folder is read until empty.
 */
export async function pickedFromDrop(data: DataTransfer): Promise<PickedFile[]> {
  // Entries must be taken synchronously, before the drop event returns.
  const entries = [...data.items]
    .map((item) => (item.kind === "file" ? item.webkitGetAsEntry?.() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (entries.length === 0) return pickedFromInput(data.files);
  const out: PickedFile[] = [];
  for (const entry of entries) await walk(entry, out);
  return out;
}

/** Collect the files under a dropped entry. */
async function walk(entry: FileSystemEntry, out: PickedFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.push({ file, path: entry.fullPath.replace(/^\//, "") });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) break;
    for (const child of batch) await walk(child, out);
  }
}

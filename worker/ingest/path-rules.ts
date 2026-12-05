/**
 * What an R2 key's path says about a book, Audiobookshelf-style.
 *
 *   audiobooks/<Author>/<Title>/<files>
 *   audiobooks/<Author>/<Series>/<[NN] Title>/<files>
 *   audiobooks/<Author>/<Title>/<CD 1>/<files>      (disc folders belong to the book)
 *   podcasts/<Show>/<episode files>
 *
 * Author folders may list several people and roles, as in the current library:
 *   "Homer; Emily Wilson - translator"
 *   "Cary Elwes; Joe Layden; Rob Reiner - foreword"
 *   "Eliezer Yudkowsky and Nate Soares"
 *
 * Folder names are the lowest-priority metadata source (see merge.ts); they
 * matter most for books with thin tags.
 */

import { isDiscFolder, parseTitleFolder } from "../../shared/folder-names";

// Re-exported: the scanner and its tests use them from here.
export { normalizeSequence, parseTitleFolder } from "../../shared/folder-names";

/** Which library a key belongs to, by prefix. */
export const LIBRARY_PREFIXES = { books: "audiobooks/", podcasts: "podcasts/" } as const;
export type LibraryId = keyof typeof LIBRARY_PREFIXES;

/** Folder for files AuraWeb generates (extracted covers). Never scanned. */
export const DERIVED_PREFIX = "_derived/";

/** Library of a key, or null when the key is outside both libraries. */
export function libraryOf(key: string): LibraryId | null {
  if (key.startsWith(LIBRARY_PREFIXES.books)) return "books";
  if (key.startsWith(LIBRARY_PREFIXES.podcasts)) return "podcasts";
  return null;
}

/**
 * The book (or show) folder a key belongs to, with trailing slash, or null if
 * the key isn't inside a library folder.
 *
 * Books: the key's parent folder, skipping disc folders. Podcasts: always the
 * first folder level (podcasts/<Show>/).
 */
export function itemFolderOf(key: string): string | null {
  const library = libraryOf(key);
  if (!library) return null;
  const prefix = LIBRARY_PREFIXES[library];
  const parts = key.slice(prefix.length).split("/");
  parts.pop(); // file name
  if (parts.length === 0) return null; // file directly in the library root
  if (library === "podcasts") return `${prefix}${parts[0]}/`;
  while (parts.length > 1 && isDiscFolder(parts[parts.length - 1]!)) parts.pop();
  return `${prefix}${parts.join("/")}/`;
}

/** One person named in a folder, with their role. */
export interface PathPerson {
  name: string;
  role: "author" | "narrator" | "translator" | "contributor";
  /** Original role text for contributors, e.g. "foreword". */
  label?: string;
}

export interface PathInfo {
  library: LibraryId;
  people: PathPerson[];
  series?: { name: string; sequence: string | null };
  title?: string;
}

/** Map a free-text role to our role set. */
function roleFor(label: string): PathPerson["role"] {
  const l = label.toLowerCase();
  if (l.startsWith("translat")) return "translator";
  if (l.startsWith("narrat") || l === "reader" || l === "read by") return "narrator";
  return "contributor";
}

/**
 * Parse an author folder name into people.
 * "Andrzej Sapkowski; David French - Translator" →
 *   [{Andrzej Sapkowski, author}, {David French, translator}]
 */
export function parseAuthorFolder(name: string): PathPerson[] {
  return name
    .split(/\s*;\s*|\s+and\s+|\s+&\s+/i)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): PathPerson => {
      const match = /^(.*?)\s+-\s+([A-Za-z][A-Za-z ]+)$/.exec(part);
      if (match) {
        const label = match[2]!.trim().toLowerCase();
        const role = roleFor(label);
        return role === "contributor" ? { name: match[1]!.trim(), role, label } : { name: match[1]!.trim(), role };
      }
      return { name: part, role: "author" };
    });
}

/**
 * Everything the path of an item folder says.
 * @param folder item folder with trailing slash, from itemFolderOf()
 */
export function parseItemFolder(folder: string): PathInfo {
  const library = libraryOf(folder)!;
  const parts = folder.slice(LIBRARY_PREFIXES[library].length).replace(/\/$/, "").split("/").filter(Boolean);

  if (library === "podcasts") return { library, people: [], title: parts[0] };

  // Author/Series/Title (deeper paths: treat the extra middle levels as series).
  if (parts.length >= 3) {
    const { title, sequence } = parseTitleFolder(parts[parts.length - 1]!);
    return {
      library,
      people: parseAuthorFolder(parts[0]!),
      series: { name: parts[parts.length - 2]!, sequence },
      title,
    };
  }
  // Author/Title — a leading number still means "part of something", but with
  // no series folder we can't name the series, so just strip it from the title.
  if (parts.length === 2) {
    return { library, people: parseAuthorFolder(parts[0]!), title: parseTitleFolder(parts[1]!).title };
  }
  // Audio directly in an author folder: the title must come from tags.
  return { library, people: parts[0] ? parseAuthorFolder(parts[0]) : [] };
}

/** Natural sort: "Part 2" before "Part 10". */
export function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** File name of a key. */
export function basename(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

/** File name without extension. */
export function stem(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Reading book folder names, shared by the Worker's scanner (which reads
 * metadata from paths) and the Upload page (which guesses author, series and
 * title from the folders someone picks, and builds the same layout).
 *
 *   "[05] The Butcher's masquerade"  → sequence 5, title "The Butcher's masquerade"
 *   "CD 1", "Disc 02", "Part 3"      → disc folders: part of the book above them
 *
 * Plain functions with no dependencies, so the web bundle can import them.
 */

/** "CD 1", "Disc 02", "Part 3", "Disk1" — folders that are part of one book. */
const DISC_FOLDER = /^(cd|disc|disk|part|vol(ume)?)[\s._-]*\d+$/i;

/** True for a disc folder name ("CD 1", "Disc 02", "Part 3"). */
export function isDiscFolder(name: string): boolean {
  return DISC_FOLDER.test(name);
}

/**
 * Split a leading series number off a title folder.
 *   "[05] The Butcher's masquerade" → { sequence: "5", title: "The Butcher's masquerade" }
 *   "07 The Running Grave"          → { sequence: "7", title: "The Running Grave" }
 *   "Book 3 - Title", "3. Title", "Vol 2 - Title" likewise.
 */
export function parseTitleFolder(name: string): { title: string; sequence: string | null } {
  const patterns = [
    /^\[([\d.]+)-?\]\s*(.+)$/, // [05] Title, [01-] Title
    /^(?:book|vol(?:ume)?\.?)\s*([\d.]+)\s*[-–:.]?\s+(.+)$/i, // Book 3 - Title
    /^([\d.]+)\s*[-–:.]\s+(.+)$/, // 3 - Title, 03. Title
    /^(\d{1,3})\s+(.+)$/, // 07 Title
  ];
  for (const re of patterns) {
    const m = re.exec(name);
    if (m) return { sequence: normalizeSequence(m[1]!), title: m[2]!.trim() };
  }
  return { title: name.trim(), sequence: null };
}

/** "05" → "5", "1.50" → "1.5", "01-" → "1". */
export function normalizeSequence(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) && cleaned !== "" ? String(n) : raw;
}

/**
 * The title folder name for a book in a series, in the library's own style:
 * ("5", "The Butcher's masquerade") → "[05] The Butcher's masquerade".
 * Whole numbers get two digits so folders sort in order; "1.5" stays as is.
 */
export function titleFolderName(title: string, sequence: string | null): string {
  if (!sequence) return title;
  const seq = /^\d+$/.test(sequence) ? sequence.padStart(2, "0") : sequence;
  return `[${seq}] ${title}`;
}

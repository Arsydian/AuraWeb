/**
 * Small D1 helpers used by several writers.
 */

/** D1 allows at most 100 bound parameters per statement. */
export const D1_MAX_PARAMS = 100;

/**
 * Build multi-row INSERT statements, chunked so each stays under D1's bound
 * parameter limit. Far fewer statements than one INSERT per row, which matters
 * for books with hundreds of chapters.
 *
 * @param prefix   e.g. "INSERT INTO chapters (item_id, idx, start, end, title)"
 * @param columns  number of values per row (must match the prefix)
 * @param rows     row values
 * @param suffix   optional trailing clause, e.g. "ON CONFLICT DO NOTHING"
 */
export function insertRows(
  db: D1Database,
  prefix: string,
  columns: number,
  rows: unknown[][],
  suffix = "",
): D1PreparedStatement[] {
  const perStatement = Math.max(1, Math.floor(D1_MAX_PARAMS / columns));
  const placeholder = `(${Array.from({ length: columns }, () => "?").join(", ")})`;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += perStatement) {
    const chunk = rows.slice(i, i + perStatement);
    const sql = `${prefix} VALUES ${chunk.map(() => placeholder).join(", ")} ${suffix}`.trim();
    statements.push(db.prepare(sql).bind(...chunk.flat()));
  }
  return statements;
}

/** "?, ?, ?" for an IN (…) list of n values. */
export function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/** "%text%" with LIKE wildcards in user input escaped (use with ESCAPE '\'). */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Parse a JSON array column, tolerating bad data (returns []). */
export function jsonArray<T = string>(value: unknown): T[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

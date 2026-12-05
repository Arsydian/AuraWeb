/**
 * Full-text search index maintenance (the items_fts FTS5 table).
 *
 * People and series live in join tables, so SQLite triggers on `items` can't
 * keep the index current; instead every writer that changes an item's
 * searchable text calls ftsReplace() in the same D1 batch.
 */

/** Searchable text of one item. */
export interface FtsDoc {
  title: string;
  subtitle: string | null;
  /** Authors, narrators, translators, contributors. */
  people: string[];
  series: string[];
  description: string | null;
}

/** Statements that replace an item's index row (run inside the writer's batch). */
export function ftsReplace(db: D1Database, itemId: string, doc: FtsDoc): D1PreparedStatement[] {
  return [
    ftsDelete(db, itemId),
    db
      .prepare(
        "INSERT INTO items_fts (item_id, title, subtitle, people, series, description) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        itemId,
        doc.title,
        doc.subtitle ?? "",
        doc.people.join(" · "),
        doc.series.join(" · "),
        doc.description ?? "",
      ),
  ];
}

/** Statement that removes an item from the index. */
export function ftsDelete(db: D1Database, itemId: string): D1PreparedStatement {
  return db.prepare("DELETE FROM items_fts WHERE item_id = ?").bind(itemId);
}

/**
 * Turn what a person typed into a safe FTS5 MATCH expression: every word
 * becomes a quoted prefix term, all required ("project hail" →
 * `"project"* "hail"*`). Quoting neutralises FTS syntax characters, so user
 * input can never produce a query syntax error. Words are split exactly where
 * the unicode61 tokenizer splits them (any non letter/digit, apostrophes
 * included), so "O'Brien" searches for "o" + "brien" as indexed. Returns null
 * when nothing searchable is left.
 */
export function ftsQuery(input: string): string | null {
  const words = input
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0)
    .slice(0, 8);
  if (words.length === 0) return null;
  return words.map((w) => `"${w.replace(/"/g, "")}"*`).join(" ");
}

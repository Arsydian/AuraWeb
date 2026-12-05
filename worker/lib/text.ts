/**
 * Text helpers shared by ingest and the catalog: HTML entity decoding (some
 * MP3 tags contain "&#169;"), sort keys for titles and names.
 */

/** The named entities that actually show up in audio tags and feeds. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

/**
 * Decode HTML entities (&amp;, &#169;, &#xA9;). Unknown named entities are
 * left as written.
 */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Sort key for a title: lower-cased, leading article removed, "The Hobbit" → "hobbit". */
export function sortTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, "")
    .replace(/^[^\p{L}\p{N}]+/u, "");
}

/** Name suffixes that stay with the surname when building "Last, First". */
const NAME_SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "phd", "md"]);

/**
 * "Last, First" sort key for a person. Already-inverted names, single names
 * and organisations ("Full Cast", "BBC Radio") keep their form.
 *   "Andrzej Sapkowski" → "Sapkowski, Andrzej"
 *   "Martin Luther King Jr." → "King Jr., Martin Luther"
 */
export function sortName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.includes(",")) return trimmed;
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) return trimmed;
  let lastIndex = parts.length - 1;
  if (NAME_SUFFIXES.has(parts[lastIndex]!.toLowerCase()) && lastIndex > 1) lastIndex--;
  const last = parts.slice(lastIndex).join(" ");
  const first = parts.slice(0, lastIndex).join(" ");
  return `${last}, ${first}`;
}

/** Collapse whitespace and trim. */
export function squish(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Plain text from the small HTML that metadata providers return for
 * descriptions ("<p>…</p><p>…</p>", "<br />", "<b>…</b>"). Paragraphs and line
 * breaks become newlines (a blank line between paragraphs), every other tag is
 * dropped, and entities are decoded. The library stores plain text so Aura
 * and metadata.json don't have to render HTML.
 */
export function htmlToText(html: string): string {
  const text = html
    .replace(/\r\n?/g, "\n")
    // Source newlines are just formatting in HTML.
    .replace(/\s*\n\s*/g, " ")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|h[1-6]|blockquote)\s*>/gi, "\n\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    // Remove script/style blocks entirely, then every remaining tag.
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((line) => line.replace(/[ \t\u00A0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

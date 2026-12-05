/**
 * HTTP Range header parsing (RFC 9110 §14) for audio streaming.
 *
 * Players ask for "bytes=0-" to start, "bytes=123456-" after a seek, and
 * Safari probes with "bytes=0-1". Only single ranges are served; a
 * multi-range request gets the whole file (allowed by the RFC), because
 * multipart/byteranges responses are useless to audio elements.
 */

/** A satisfiable byte range within a file. `end` is inclusive. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a Range header against a file size.
 * @returns the range; "none" when there's no usable Range header (serve the
 *          whole file); "unsatisfiable" when the range lies outside the file (416)
 */
export function parseRange(header: string | null, size: number): ByteRange | "none" | "unsatisfiable" {
  if (!header) return "none";
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header.trim());
  if (!m) return "none"; // multiple ranges or another unit: ignore the header
  const [, startText, endText] = m as unknown as [string, string, string];
  if (startText === "" && endText === "") return "none";

  if (startText === "") {
    // Suffix range: the last N bytes.
    const suffix = Number(endText);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  if (start >= size) return "unsatisfiable";
  const end = endText === "" ? size - 1 : Math.min(Number(endText), size - 1);
  if (end < start) return "none"; // invalid: RFC says ignore
  return { start, end };
}

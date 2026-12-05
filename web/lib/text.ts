/**
 * Turning stored descriptions into safe plain text.
 *
 * Descriptions come from metadata.json, Audible, podcast feeds and tags, and
 * often contain HTML (<p>, <br>, <b>, entities). The web app never renders
 * that HTML: it keeps the paragraph breaks and shows the rest as text, so a
 * feed can't inject markup or scripts.
 */

/** HTML (or plain text) → plain text with paragraph breaks as blank lines. */
export function plainText(html: string): string {
  if (!/[<&]/.test(html)) return html.trim();
  // Keep the structure that matters for reading: line and paragraph breaks.
  const marked = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])\s*>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "• ");
  // DOMParser builds an inert document: no scripts run, no images load.
  const doc = new DOMParser().parseFromString(marked, "text/html");
  // textContent would include the code inside <script> and <style>: drop them.
  doc.querySelectorAll("script, style").forEach((el) => el.remove());
  return (doc.body.textContent ?? "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

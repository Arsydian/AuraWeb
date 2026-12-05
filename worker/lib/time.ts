/**
 * Calendar-day helpers for listening stats. Days are "YYYY-MM-DD" strings in
 * the listener's own time zone, so "today" and streaks match their clock
 * rather than UTC.
 */

/** Local calendar date of an instant in a time zone, as "YYYY-MM-DD". */
export function localDay(ms: number, timeZone: string): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(ms),
  );
}

/** Add whole days to a "YYYY-MM-DD" date (calendar arithmetic, no time zone). */
export function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d + delta));
  return date.toISOString().slice(0, 10);
}

/** The `count` local days ending with `lastDay`, oldest first. */
export function dayRange(lastDay: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(lastDay, i - (count - 1)));
}

/** Time zone to use for a user (falls back to UTC when unset or invalid). */
export function userTimeZone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

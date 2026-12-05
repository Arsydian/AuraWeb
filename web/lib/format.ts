/**
 * Formatting helpers for durations, clocks, dates and catalog labels.
 * Pure functions, so they're easy to test.
 */
import type { PersonRef, Progress, SeriesRef } from "../../shared/schemas";

/**
 * Human duration: "20h 26m", "45m", "30s". Under a minute shows seconds;
 * from an hour up, seconds are dropped.
 */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** Player clock: "1:02:03" or "2:03". Negative values get a leading "-". */
export function formatClock(seconds: number): string {
  const sign = seconds < 0 ? "-" : "";
  const s = Math.floor(Math.abs(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${sign}${h}:${String(m).padStart(2, "0")}:${sec}` : `${sign}${m}:${sec}`;
}

/**
 * Read a time typed by hand: "1:02:03", "62:03", "3723" or "3723.5".
 * @returns seconds, or null when the text isn't a time
 */
export function parseClock(text: string): number | null {
  const parts = text.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  // Only the last part may have a fraction, and minutes/seconds after a colon stay under 60.
  if (parts.slice(0, -1).some((p) => p.includes("."))) return null;
  if (parts.slice(1).some((p) => Number(p) >= 60)) return null;
  return parts.reduce((total, p) => total * 60 + Number(p), 0);
}

/** "12 Mar 2024" in the viewer's locale. */
export function formatDate(ms: number): string {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" }).format(ms);
}

/** "5 minutes ago", "yesterday", "in 3 days"; older than 30 days shows the date. */
export function formatRelative(ms: number, now = Date.now()): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < 60_000) return rtf.format(0, "second");
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), "hour");
  if (abs < 30 * 86_400_000) return rtf.format(Math.round(diff / 86_400_000), "day");
  return formatDate(ms);
}

/** "1.2 GB", "340 MB", "12 KB". */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "A, B & C". */
export function joinNames(people: PersonRef[]): string {
  const names = people.map((p) => p.name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} & ${names.at(-1)}`;
}

/** "Dungeon Crawler Carl, Book 8" (or just the name without a number). */
export function seriesLabel(series: SeriesRef): string {
  return series.sequence ? `${series.name}, Book ${series.sequence}` : series.name;
}

/** "99% listened", "Finished", or null when not started. */
export function progressLabel(progress: Progress | null): string | null {
  if (!progress) return null;
  if (progress.isFinished) return "Finished";
  const pct = Math.floor(progress.progress * 100);
  return pct < 1 ? "Started" : `${pct}% listened`;
}

/** "3h 10m left". */
export function timeLeft(progress: Progress | null, duration: number): string {
  const position = progress?.position ?? 0;
  return `${formatDuration(Math.max(0, duration - position))} left`;
}

/** The calendar date ("YYYY-MM-DD") of a moment in a time zone (default: this device's). */
export function localDate(ms: number, timeZone?: string): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

/** This device's IANA time zone, e.g. "America/New_York". */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** First letter of a name or email, for avatar circles. */
export function initial(text: string): string {
  return (text.trim()[0] ?? "?").toUpperCase();
}

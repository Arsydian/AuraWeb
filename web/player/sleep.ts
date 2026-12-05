/**
 * Sleep timer: stop after a number of minutes, or at the end of the chapter.
 * The last few seconds fade out instead of cutting off mid-sentence.
 */

export type SleepTimer =
  | { mode: "off" }
  /** Stop at a wall-clock time (ms). */
  | { mode: "time"; endsAt: number }
  /** Stop when playback reaches a book position (seconds): the chapter's end. */
  | { mode: "chapter"; stopAt: number };

/** Minutes offered in the sleep menu (same as Aura). */
export const SLEEP_PRESETS = [5, 10, 15, 30, 45, 60, 90];

/** Seconds of fade-out before stopping. */
export const FADE_SECONDS = 10;

/**
 * Seconds of listening left before the timer stops playback, or null when off.
 * @param rate Playback speed: a chapter end comes sooner at 2×.
 */
export function sleepRemaining(timer: SleepTimer, now: number, position: number, rate: number): number | null {
  switch (timer.mode) {
    case "off":
      return null;
    case "time":
      return Math.max(0, (timer.endsAt - now) / 1000);
    case "chapter":
      return Math.max(0, (timer.stopAt - position) / Math.max(rate, 0.1));
  }
}

/**
 * What the timer wants right now.
 * @returns volume (0–1, fading near the end) and whether to stop.
 */
export function sleepCheck(
  timer: SleepTimer,
  now: number,
  position: number,
  rate: number,
): { volume: number; stop: boolean } {
  const remaining = sleepRemaining(timer, now, position, rate);
  if (remaining === null) return { volume: 1, stop: false };
  // Chapter ends are reached in steps of a timeupdate (~0.25 s); stop just before.
  if (remaining <= (timer.mode === "chapter" ? 0.3 : 0)) return { volume: 0, stop: true };
  return { volume: Math.min(1, remaining / FADE_SECONDS), stop: false };
}

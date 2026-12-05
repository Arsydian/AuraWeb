/**
 * The player: what's playing, where, and the actions the UI calls.
 *
 * State lives in signals so the mini player, Now Playing and the book pages
 * all update together. One AudioEngine plays the audio; one ProgressReporter
 * keeps the server in sync. The lock screen and media keys work through the
 * Media Session API.
 */
import { batch, computed, effect, signal } from "@preact/signals";
import type { Episode, ItemDetail, Progress, PutProgress } from "../../shared/schemas";
import { api, ApiError } from "../lib/api";
import { invalidate, markStale } from "../lib/resource";
import { timeZone } from "../lib/session";
import { AudioEngine } from "./engine";
import { ProgressReporter } from "./reporter";
import { type SleepTimer, sleepCheck } from "./sleep";
import {
  type Playable,
  bookPlayable,
  chapterIndexAt,
  episodePlayable,
  nextChapterStart,
  previousChapterStart,
} from "./timeline";

// ─── State ──────────────────────────────────────────────────────────────────

/** The loaded book or episode (null = nothing loaded, no mini player). */
export const current = signal<Playable | null>(null);
/** Sound is playing or about to (buffering, switching files). */
export const isPlaying = signal(false);
/** Book position in seconds. */
export const position = signal(0);
/** Waiting for audio data. */
export const buffering = signal(false);
/** Playback speed. */
export const rate = signal(readNumber("auraweb.rate", 1, 0.5, 3));
/** Last playback problem, shown in the player until the next action. */
export const playerError = signal<string | null>(null);
/** Sleep timer. */
export const sleepTimer = signal<SleepTimer>({ mode: "off" });
/** Whether the full-screen Now Playing view is open. */
export const playerOpen = signal(false);

/** Index of the chapter at the current position (-1 without chapters). */
export const chapterIndex = computed(() =>
  current.value ? chapterIndexAt(current.value.chapters, position.value) : -1,
);
/** The chapter at the current position, if any. */
export const currentChapter = computed(() => current.value?.chapters[chapterIndex.value] ?? null);

/** Seconds the skip buttons jump (same as Aura). */
export const SKIP_BACK = 10;
export const SKIP_FORWARD = 30;
/** Re-check the server for a newer position when resuming after this long. */
const RESYNC_AFTER_MS = 60_000;
const LAST_PLAYED_KEY = "auraweb.lastPlayed";

// ─── Engine and reporter (created on first use, browser only) ──────────────

let engine: AudioEngine | null = null;
/** Device clock of our newest position report or seek (ms). */
let lastLocalChange = 0;
/** When playback last stopped (ms), for resync and the sleep timer. */
let pausedAt: number | null = null;
/** serverTime of the last GET /progress, for incremental syncs. */
let progressSince = 0;
/**
 * Something changed here since the last report: playback moved on, or the
 * listener seeked. Reports only carry local changes; see report().
 */
let dirty = false;
/** Pending "report after seek" timer. */
let seekReportTimer: ReturnType<typeof setTimeout> | undefined;

const reporter = new ProgressReporter({
  send: (path: string, body: PutProgress, keepalive: boolean) =>
    api<Progress>(path, { method: "PUT", json: body, keepalive }),
  now: () => Date.now(),
  storage: typeof localStorage === "undefined" ? null : localStorage,
  randomId: () => crypto.randomUUID(),
  timeZone: () => timeZone.value,
});

/** The engine, created with its <audio> element the first time it's needed. */
function getEngine(): AudioEngine {
  if (engine) return engine;
  const audio = new Audio();
  engine = new AudioEngine(audio, {
    onTime(p) {
      position.value = p;
      if (isPlaying.value) dirty = true;
      reporter.tick(isPlaying.value && !buffering.value);
      applySleepTimer();
      if (isPlaying.value && reporter.isDue()) report();
    },
    onPlayState(playing) {
      if (playing === isPlaying.value) return;
      isPlaying.value = playing;
      reporter.tick(playing && !buffering.value);
      if (playing) {
        // A timed sleep timer only runs while playing.
        const timer = sleepTimer.value;
        if (timer.mode === "time" && pausedAt !== null) {
          sleepTimer.value = { mode: "time", endsAt: timer.endsAt + (Date.now() - pausedAt) };
        }
        pausedAt = null;
      } else {
        pausedAt = Date.now();
        report({ refresh: true });
      }
      updatePositionState();
    },
    onBuffering(waiting) {
      buffering.value = waiting;
      reporter.tick(isPlaying.value && !waiting);
    },
    onEnded() {
      const p = current.value;
      if (p) position.value = p.duration;
      sleepTimer.value = { mode: "off" };
      report({ finished: true, refresh: true });
    },
    onError(message) {
      playerError.value = message;
      report();
    },
  });
  engine.setRate(rate.value);
  return engine;
}

// ─── Progress reporting ─────────────────────────────────────────────────────

/**
 * Report the current position.
 * @param options.refresh Also refresh pages showing this book (on pause/finish).
 */
function report(options: { finished?: boolean; keepalive?: boolean; refresh?: boolean } = {}): void {
  const p = current.value;
  if (!p || !engine) return;
  // Nothing to tell the server unless something happened here. This matters
  // after a reload: a finished book is restored paused at 0, and reporting
  // that (say, when the tab is hidden) would un-finish it on the server.
  if (!dirty && options.finished === undefined) return;
  dirty = false;
  const pos = engine.position;
  lastLocalChange = Date.now();
  // Without an explicit flag the server decides "finished" from the position
  // (within 15 s of the end), which also un-finishes a restarted book.
  void reporter
    .report({ itemId: p.itemId, episodeId: p.episodeId }, pos, p.duration, {
      finished: options.finished,
      keepalive: options.keepalive,
    })
    .then(() => {
      if (options.refresh) invalidate("/home", `/items/${p.itemId}`, "/me/stats", "/items?");
      else markStale("/home", `/items/${p.itemId}`, "/me/stats", "/items?");
    });
}

/**
 * If another device moved this book on while we were paused, jump to its
 * position before resuming. Uses the same rule as the server: the report with
 * the newest device clock wins.
 */
async function adoptNewerPosition(): Promise<void> {
  const p = current.value;
  if (!p) return;
  try {
    const result = await api<{ progress: Progress[]; serverTime: number }>(`/progress?since=${progressSince}`);
    progressSince = result.serverTime;
    const theirs = result.progress.find((r) => r.itemId === p.itemId && r.episodeId === p.episodeId);
    if (theirs && theirs.clientUpdatedAt > lastLocalChange && Math.abs(theirs.position - position.value) > 2) {
      const target = theirs.isFinished ? 0 : theirs.position;
      getEngine().seek(target);
      position.value = target;
      lastLocalChange = theirs.clientUpdatedAt;
    }
  } catch {
    // Offline or signed out: carry on from here.
  }
}

// ─── Actions ────────────────────────────────────────────────────────────────

/** Where to start a book or episode, given the listener's saved progress. */
export function startPosition(progress: Progress | null | undefined): number {
  if (!progress || progress.isFinished) return 0;
  return progress.position;
}

/**
 * Load something to play.
 * @param startAt Book position to start from.
 * @param autoplay Start playing right away (false when restoring after a reload).
 */
export function load(playable: Playable, startAt: number, autoplay = true): void {
  const previous = current.value;
  if (previous && previous.key !== playable.key) report({ refresh: true });
  const eng = getEngine();
  batch(() => {
    current.value = playable;
    position.value = startAt;
    playerError.value = null;
    buffering.value = false;
    if (sleepTimer.value.mode === "chapter") sleepTimer.value = { mode: "off" };
  });
  lastLocalChange = Date.now();
  pausedAt = autoplay ? null : Date.now();
  eng.load(playable.tracks, startAt, autoplay);
  updateMediaMetadata();
  try {
    localStorage.setItem(LAST_PLAYED_KEY, JSON.stringify({ itemId: playable.itemId, episodeId: playable.episodeId }));
  } catch {
    // Private mode: the mini player just won't come back after a reload.
  }
}

/** Play a book from its saved position (or from `from`, e.g. a chapter start). */
export function playBook(item: ItemDetail, from?: number): void {
  const playable = bookPlayable(item);
  if (current.value?.key === playable.key) {
    if (from !== undefined) seek(from);
    void resume();
    return;
  }
  load(playable, from ?? startPosition(item.progress));
}

/**
 * Play a downloaded podcast episode from its saved position.
 * @param show The show (an ItemDetail, or just its id, title and cover).
 */
export function playEpisode(
  show: Pick<ItemDetail, "id" | "title" | "coverUrl">,
  episode: Episode,
  from?: number,
): void {
  const playable = episodePlayable(show, episode);
  if (!playable) return;
  if (current.value?.key === playable.key) {
    if (from !== undefined) seek(from);
    void resume();
    return;
  }
  load(playable, from ?? startPosition(episode.progress));
}

/** Resume playback (checking first whether another device moved on). */
export async function resume(): Promise<void> {
  if (!current.value) return;
  playerError.value = null;
  const eng = getEngine();
  if (pausedAt !== null && Date.now() - pausedAt > RESYNC_AFTER_MS) await adoptNewerPosition();
  await eng.play();
}

/** Pause playback. */
export function pause(): void {
  engine?.pause();
}

/** Play or pause. */
export function toggle(): void {
  if (isPlaying.value) pause();
  else void resume();
}

/** Jump to a book position (seconds). */
export function seek(to: number): void {
  const p = current.value;
  if (!p) return;
  const target = Math.min(Math.max(0, to), Math.max(0, p.duration - 0.5));
  getEngine().seek(target);
  position.value = target;
  lastLocalChange = Date.now();
  dirty = true;
  // A chapter-end sleep timer follows the listener to the chapter they jumped to.
  if (sleepTimer.value.mode === "chapter") setSleepAtChapterEnd();
  updatePositionState();
  // Report once scrubbing settles, not for every step.
  clearTimeout(seekReportTimer);
  seekReportTimer = setTimeout(() => report(), 1500);
}

/** Skip by `seconds` (negative = back). */
export function skip(seconds: number): void {
  seek((engine?.position ?? position.value) + seconds);
}

/** Back to the start of this chapter, or the previous one near its start. */
export function previousChapter(): void {
  const p = current.value;
  if (!p) return;
  if (p.chapters.length === 0) return skip(-SKIP_BACK);
  seek(previousChapterStart(p.chapters, position.value));
}

/** On to the next chapter. */
export function nextChapter(): void {
  const p = current.value;
  if (!p) return;
  const next = nextChapterStart(p.chapters, position.value);
  if (next === null) return skip(SKIP_FORWARD);
  seek(next);
}

/** Change playback speed (remembered on this device). */
export function setRate(value: number): void {
  const r = Math.round(Math.min(3, Math.max(0.5, value)) * 100) / 100;
  rate.value = r;
  engine?.setRate(r);
  try {
    localStorage.setItem("auraweb.rate", String(r));
  } catch {
    // Not remembered; fine.
  }
  updatePositionState();
}

/** Sleep after `minutes` of playback. */
export function setSleepMinutes(minutes: number): void {
  sleepTimer.value = { mode: "time", endsAt: Date.now() + minutes * 60_000 };
  if (!isPlaying.value) pausedAt = Date.now();
}

/** Sleep at the end of the current chapter. */
export function setSleepAtChapterEnd(): void {
  const p = current.value;
  if (!p) return;
  const chapter = p.chapters[chapterIndexAt(p.chapters, position.value)];
  sleepTimer.value = { mode: "chapter", stopAt: chapter?.end ?? p.duration };
}

/** Cancel the sleep timer. */
export function cancelSleep(): void {
  sleepTimer.value = { mode: "off" };
  engine?.setVolume(1);
}

/** Stop, report, and remove the mini player. */
export function closePlayer(): void {
  report({ keepalive: true, refresh: true });
  engine?.unload();
  batch(() => {
    current.value = null;
    isPlaying.value = false;
    playerOpen.value = false;
    sleepTimer.value = { mode: "off" };
  });
  try {
    localStorage.removeItem(LAST_PLAYED_KEY);
  } catch {
    // ignore
  }
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
}

/**
 * After a page reload, bring back whatever was playing (paused, at the
 * server's saved position).
 */
export async function restoreLastPlayed(): Promise<void> {
  type LastPlayed = { itemId?: string; episodeId?: string | null } | null;
  let saved: LastPlayed;
  try {
    saved = JSON.parse(localStorage.getItem(LAST_PLAYED_KEY) ?? "null") as LastPlayed;
  } catch {
    saved = null;
  }
  if (!saved?.itemId || current.value) return;
  try {
    const item = await api<ItemDetail>(`/items/${encodeURIComponent(saved.itemId)}`);
    if (current.value) return; // the listener started something meanwhile
    if (saved.episodeId) {
      const episode = item.episodes?.find((e) => e.id === saved.episodeId);
      const playable = episode ? episodePlayable(item, episode) : null;
      if (episode && playable) load(playable, startPosition(episode.progress), false);
    } else if (item.status === "ready" && item.tracks.length > 0) {
      load(bookPlayable(item), startPosition(item.progress), false);
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) localStorage.removeItem(LAST_PLAYED_KEY);
  }
}

// ─── Sleep timer ────────────────────────────────────────────────────────────

/** Fade and stop when the sleep timer runs out (called on every time update). */
function applySleepTimer(): void {
  const timer = sleepTimer.value;
  if (timer.mode === "off" || !engine) return;
  const { volume, stop } = sleepCheck(timer, Date.now(), position.value, rate.value);
  engine.setVolume(volume);
  if (stop) {
    engine.pause();
    engine.setVolume(1);
    sleepTimer.value = { mode: "off" };
  }
}

// ─── Media Session (lock screen, headphones, media keys) ────────────────────

/** Show the book on the lock screen / in the OS media controls. */
function updateMediaMetadata(): void {
  if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  const p = current.value;
  if (!p) return;
  const chapter = currentChapter.value;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: p.title,
    artist: p.subtitle,
    album: chapter?.title ?? "",
    artwork: p.coverUrl ? [{ src: new URL(p.coverUrl, location.href).href, sizes: "600x600" }] : [],
  });
}

/** Tell the OS where we are so its scrubber is right. */
function updatePositionState(): void {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  const p = current.value;
  if (!p || p.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: p.duration,
      playbackRate: rate.value,
      position: Math.min(position.value, p.duration),
    });
  } catch {
    // Some browsers reject edge values; the OS scrubber is cosmetic.
  }
}

/** Wire media keys and page lifecycle once, at startup. */
export function installPlayerIntegrations(): void {
  if ("mediaSession" in navigator) {
    const ms = navigator.mediaSession;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ["play", () => void resume()],
      ["pause", () => pause()],
      ["stop", () => pause()],
      ["seekbackward", (d) => skip(-(d.seekOffset ?? SKIP_BACK))],
      ["seekforward", (d) => skip(d.seekOffset ?? SKIP_FORWARD)],
      ["previoustrack", () => previousChapter()],
      ["nexttrack", () => nextChapter()],
      ["seekto", (d) => d.seekTime !== undefined && seek(d.seekTime)],
    ];
    for (const [action, handler] of handlers) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Action not supported by this browser.
      }
    }
    // Keep the lock screen's chapter name and play state current.
    let lastChapter = -2;
    effect(() => {
      const index = chapterIndex.value;
      if (index !== lastChapter) {
        lastChapter = index;
        updateMediaMetadata();
      }
    });
    effect(() => {
      ms.playbackState = current.value ? (isPlaying.value ? "playing" : "paused") : "none";
    });
  }

  // Save the position when the tab is hidden or closed (phones often never
  // fire "unload"; "pagehide" and "visibilitychange" are the reliable ones).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") report({ keepalive: true });
  });
  window.addEventListener("pagehide", () => report({ keepalive: true }));
  // Send anything that failed while offline.
  window.addEventListener("online", () => void reporter.drain());
  void reporter.drain();

  // Keyboard: space/K play-pause, ←/J back, →/L forward. Not while typing.
  window.addEventListener("keydown", (event) => {
    if (!current.value || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    // Typing in a field (or using the scrubber's own arrow keys): leave keys alone.
    if (target?.closest("input, textarea, select, [contenteditable]")) return;
    const key = event.key.toLowerCase();
    // Space on a focused button or link presses it; don't also toggle playback.
    if (key === " " && target?.closest("button, a")) return;
    if (key === " " || key === "k") toggle();
    else if (key === "arrowleft" || key === "j") skip(-SKIP_BACK);
    else if (key === "arrowright" || key === "l") skip(SKIP_FORWARD);
    else return;
    event.preventDefault();
  });
}

// ─── Small helpers ──────────────────────────────────────────────────────────

/** A number from localStorage within [min, max], else `fallback`. */
function readNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  } catch {
    return fallback;
  }
}

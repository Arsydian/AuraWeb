/**
 * Audio engine: multi-file books on one element, driven by a fake <audio>.
 * The fake follows the browser's event order, including the "pause" a file
 * fires just before "ended".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AudioLike, AudioEngine, type EngineEvents } from "../../web/player/engine";
import type { TimelineTrack } from "../../web/player/timeline";

/** Enough of HTMLAudioElement for the engine, with manual event firing. */
class FakeAudio implements AudioLike {
  src = "";
  currentTime = 0;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  volume = 1;
  paused = true;
  ended = false;
  error: { code: number } | null = null;
  preload = "";
  /** How play() behaves: resolve, or reject with an error name. */
  playResult: "ok" | "NotAllowedError" | "AbortError" = "ok";
  private listeners = new Map<string, Array<() => void>>();

  play(): Promise<void> {
    if (this.playResult !== "ok") {
      return Promise.reject(Object.assign(new Error(this.playResult), { name: this.playResult }));
    }
    this.paused = false;
    this.fire("play");
    this.fire("playing");
    return Promise.resolve();
  }
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.fire("pause");
  }
  load(): void {
    // A new source resets the element (and pauses it, as browsers do).
    this.currentTime = 0;
    this.ended = false;
    this.error = null;
    this.playbackRate = this.defaultPlaybackRate;
    this.pause();
  }
  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string): void {
    this.listeners.get(type)?.forEach((l) => l());
  }
  /** The browser has read the file's header. */
  metadata(): void {
    this.fire("loadedmetadata");
  }
  /** Play to the end of the current file, in the browser's event order. */
  finish(duration: number): void {
    this.currentTime = duration;
    this.ended = true;
    this.paused = true;
    this.fire("pause");
    this.fire("ended");
  }
}

const TRACKS: TimelineTrack[] = [
  { url: "/part1.mp3", duration: 100, startOffset: 0 },
  { url: "/part2.mp3", duration: 200, startOffset: 100 },
];

/** Engine + fake element + recorded events. */
function setup() {
  const audio = new FakeAudio();
  const events = {
    onTime: vi.fn(),
    onPlayState: vi.fn(),
    onBuffering: vi.fn(),
    onEnded: vi.fn(),
    onError: vi.fn(),
  } satisfies EngineEvents;
  return { audio, events, engine: new AudioEngine(audio, events) };
}

/** Let promise callbacks (play() results) run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("AudioEngine", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("opens the right file and seeks inside it once metadata arrives", () => {
    t.engine.load(TRACKS, 150, false);
    expect(t.audio.src).toBe("/part2.mp3");
    // Before metadata, the position is already the requested one.
    expect(t.engine.position).toBe(150);
    t.audio.metadata();
    expect(t.audio.currentTime).toBe(50);
    expect(t.events.onTime).toHaveBeenLastCalledWith(150);
  });

  it("seeks across files", () => {
    t.engine.load(TRACKS, 0, false);
    t.audio.metadata();
    t.engine.seek(30);
    expect(t.audio.src).toBe("/part1.mp3");
    expect(t.audio.currentTime).toBe(30);
    t.engine.seek(250);
    expect(t.audio.src).toBe("/part2.mp3");
    t.audio.metadata();
    expect(t.audio.currentTime).toBe(150);
    expect(t.engine.position).toBe(250);
  });

  it("moves to the next file without reporting a pause", async () => {
    t.engine.load(TRACKS, 90, true);
    await flush();
    t.audio.metadata();
    expect(t.events.onPlayState).toHaveBeenLastCalledWith(true);
    t.events.onPlayState.mockClear();

    t.audio.finish(100);
    await flush();
    expect(t.audio.src).toBe("/part2.mp3");
    expect(t.events.onPlayState).not.toHaveBeenCalledWith(false);
    expect(t.engine.isPlaying).toBe(true);
    expect(t.events.onEnded).not.toHaveBeenCalled();
  });

  it("reports the end of the book once", async () => {
    t.engine.load(TRACKS, 150, true);
    await flush();
    t.audio.metadata();
    t.events.onPlayState.mockClear();
    t.audio.finish(200);
    expect(t.events.onEnded).toHaveBeenCalledTimes(1);
    expect(t.events.onPlayState.mock.calls).toEqual([[false]]);
    expect(t.engine.isPlaying).toBe(false);
  });

  it("keeps the speed when switching files", () => {
    t.engine.setRate(1.5);
    t.engine.load(TRACKS, 0, false);
    t.engine.seek(150);
    expect(t.audio.playbackRate).toBe(1.5);
    expect(t.audio.defaultPlaybackRate).toBe(1.5);
  });

  it("stays quiet when the browser blocks autoplay", async () => {
    t.audio.playResult = "NotAllowedError";
    t.engine.load(TRACKS, 0, true);
    await flush();
    expect(t.events.onPlayState).toHaveBeenLastCalledWith(false);
    expect(t.events.onError).not.toHaveBeenCalled();
    expect(t.engine.isPlaying).toBe(false);
  });

  it("explains errors and reloads the file at the same place on play", async () => {
    t.engine.load(TRACKS, 0, false);
    t.audio.metadata();
    t.audio.currentTime = 42;
    t.audio.error = { code: 2 };
    t.audio.fire("error");
    expect(t.events.onError).toHaveBeenCalledWith(expect.stringContaining("connection dropped"));

    await t.engine.play();
    expect(t.audio.error).toBeNull(); // reloaded
    t.audio.metadata();
    expect(t.audio.currentTime).toBe(42);
  });

  it("unloads cleanly", () => {
    t.engine.load(TRACKS, 10, false);
    t.engine.unload();
    expect(t.audio.src).toBe("");
    expect(t.engine.position).toBe(0);
    // The error a cleared src can fire is ignored.
    t.audio.fire("error");
    expect(t.events.onError).not.toHaveBeenCalled();
  });
});

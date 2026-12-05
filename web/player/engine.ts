/**
 * The audio engine: plays a book's tracks back to back on one <audio> element.
 *
 * The rest of the app only ever speaks in "book seconds". The engine works out
 * which file that falls in (timeline.ts), switches files when one ends, and
 * reports time back in book seconds. The browser streams each file from the
 * Worker with HTTP Range requests, so seeking anywhere in a 1 GB .m4b starts
 * almost at once.
 */
import { type TimelineTrack, locate } from "./timeline";

/** The parts of HTMLAudioElement the engine uses (a fake one stands in for tests). */
export interface AudioLike {
  src: string;
  currentTime: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  volume: number;
  readonly paused: boolean;
  /** True once the current file has played to its end. */
  readonly ended: boolean;
  readonly error: { code: number } | null;
  preload: string;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
}

/** What the engine tells the player. */
export interface EngineEvents {
  /** Playback position changed (book seconds). Fires a few times a second while playing. */
  onTime(position: number): void;
  /** Playing or paused. Track changes in the middle of a book don't flicker this. */
  onPlayState(playing: boolean): void;
  /** Waiting for data (true) or flowing again (false). */
  onBuffering(waiting: boolean): void;
  /** The last track finished. */
  onEnded(): void;
  /** Audio couldn't load or decode. */
  onError(message: string): void;
}

/** MediaError codes (https://html.spec.whatwg.org/#mediaerror). */
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;

/** Plays a list of tracks as one continuous timeline. */
export class AudioEngine {
  private tracks: TimelineTrack[] = [];
  /** Index of the track loaded in the element (-1 = nothing). */
  private index = -1;
  /** Offset to jump to once the newly loaded track's metadata arrives. */
  private pendingOffset: number | null = null;
  /** Whether the listener wants sound (survives track switches). */
  private wantPlay = false;
  /** True between swapping a track's src and it playing, to hide the pause the swap causes. */
  private switching = false;
  private rate = 1;

  constructor(
    private readonly audio: AudioLike,
    private readonly events: EngineEvents,
  ) {
    audio.preload = "auto";
    audio.addEventListener("loadedmetadata", () => this.applyPendingSeek());
    audio.addEventListener("timeupdate", () => {
      if (this.pendingOffset === null && this.index >= 0) this.events.onTime(this.position);
    });
    audio.addEventListener("playing", () => {
      this.switching = false;
      this.events.onBuffering(false);
      this.events.onPlayState(true);
    });
    audio.addEventListener("play", () => this.events.onPlayState(true));
    audio.addEventListener("pause", () => {
      // Two pauses aren't the listener's: the one a src swap causes, and the
      // one browsers fire just before "ended" when a file runs out (handleEnded
      // then moves to the next file, or reports the finish itself).
      if (this.switching || this.audio.ended) return;
      this.events.onPlayState(false);
    });
    audio.addEventListener("waiting", () => this.events.onBuffering(true));
    audio.addEventListener("canplay", () => this.events.onBuffering(false));
    audio.addEventListener("ended", () => this.handleEnded());
    audio.addEventListener("error", () => this.handleError());
  }

  /** Book position in seconds. */
  get position(): number {
    const track = this.tracks[this.index];
    if (!track) return 0;
    return track.startOffset + (this.pendingOffset ?? this.audio.currentTime);
  }

  /** Whether sound is wanted (playing, or about to after a track switch or buffering). */
  get isPlaying(): boolean {
    return this.wantPlay;
  }

  /**
   * Load a book or episode, ready at `position`.
   * @param autoplay Start playing as soon as possible.
   */
  load(tracks: TimelineTrack[], position: number, autoplay: boolean): void {
    this.tracks = tracks;
    this.wantPlay = autoplay;
    const { index, offset } = locate(tracks, position);
    if (index < 0) {
      this.unload();
      return;
    }
    this.openTrack(index, offset);
  }

  /** Start or resume playback. */
  async play(): Promise<void> {
    if (this.index < 0) return;
    this.wantPlay = true;
    if (this.audio.error) {
      // The last load failed (e.g. the network dropped): load the file again
      // at the remembered position instead of retrying a dead element.
      this.openTrack(this.index, this.pendingOffset ?? 0);
      return;
    }
    await this.startPlayback();
  }

  /** Pause playback. */
  pause(): void {
    this.wantPlay = false;
    this.switching = false;
    this.audio.pause();
  }

  /** Jump to a book position (seconds), switching files if needed. */
  seek(position: number): void {
    if (this.index < 0) return;
    const { index, offset } = locate(this.tracks, position);
    if (index !== this.index) {
      this.openTrack(index, offset);
    } else if (this.pendingOffset !== null) {
      // Metadata not loaded yet: remember where to go.
      this.pendingOffset = offset;
    } else {
      this.audio.currentTime = offset;
    }
    this.events.onTime(this.position);
  }

  /** Playback speed (pitch is preserved by the browser). */
  setRate(rate: number): void {
    this.rate = rate;
    // defaultPlaybackRate survives src changes; playbackRate is reset by them.
    this.audio.defaultPlaybackRate = rate;
    this.audio.playbackRate = rate;
  }

  /** Volume 0–1 (used by the sleep timer's fade-out). */
  setVolume(volume: number): void {
    this.audio.volume = Math.min(1, Math.max(0, volume));
  }

  /** Stop and release the current audio. */
  unload(): void {
    this.wantPlay = false;
    this.switching = false;
    this.tracks = [];
    this.index = -1;
    this.pendingOffset = null;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  /** Point the element at track `index`, to start at `offset` seconds into it. */
  private openTrack(index: number, offset: number): void {
    this.index = index;
    this.pendingOffset = offset;
    this.switching = this.wantPlay;
    this.audio.src = this.tracks[index]!.url;
    this.setRate(this.rate);
    this.audio.load();
    if (this.wantPlay) void this.startPlayback();
  }

  /** Seek within the newly loaded file once the browser knows its length. */
  private applyPendingSeek(): void {
    if (this.pendingOffset === null) return;
    const offset = this.pendingOffset;
    this.pendingOffset = null;
    if (offset > 0) this.audio.currentTime = offset;
    this.events.onTime(this.position);
  }

  /** Call play() on the element; handle autoplay blocks and interrupted loads. */
  private async startPlayback(): Promise<void> {
    try {
      await this.audio.play();
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      // AbortError: a newer load() interrupted this play(); the new track plays instead.
      if (name === "AbortError") return;
      this.wantPlay = false;
      this.switching = false;
      this.events.onPlayState(false);
      // NotAllowedError: the browser wants a tap first (autoplay rules). Not an error to show.
      if (name !== "NotAllowedError") this.events.onError("Playback couldn't start.");
    }
  }

  /** A file finished: continue with the next one, or finish the book. */
  private handleEnded(): void {
    if (this.index + 1 < this.tracks.length) {
      this.wantPlay = true;
      this.openTrack(this.index + 1, 0);
      return;
    }
    this.wantPlay = false;
    this.switching = false;
    this.events.onPlayState(false);
    this.events.onEnded();
  }

  /** Explain a media error in words. */
  private handleError(): void {
    if (this.index < 0) return; // unload() clears src, which can fire a harmless error
    const code = this.audio.error?.code;
    // Remember where we were: after an error the element's currentTime is useless.
    if (this.pendingOffset === null) this.pendingOffset = this.audio.currentTime;
    this.wantPlay = false;
    this.switching = false;
    this.events.onPlayState(false);
    this.events.onBuffering(false);
    if (code === MEDIA_ERR_NETWORK) {
      this.events.onError("The connection dropped while loading audio. Press play to try again.");
    } else if (code === MEDIA_ERR_DECODE) {
      this.events.onError("This file couldn't be decoded by your browser.");
    } else {
      // Usually an expired sign-in (Access answers with a login page, not audio).
      this.events.onError(
        "The audio couldn't be loaded. If you've been away a while, reload the page to sign in again.",
      );
    }
  }
}

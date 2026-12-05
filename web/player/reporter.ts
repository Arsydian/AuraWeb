/**
 * Sends listening progress to the server (PUT /progress/...).
 *
 * - **Position:** reported every 15 seconds while playing, and right away on
 *   pause, seek, finish, and when the tab is hidden or closed. The server keeps
 *   the newest report by `clientUpdatedAt`, so Aura and the web never fight.
 * - **Listening time** (for stats): wall-clock seconds spent playing since the
 *   last report, sent as `listenedSeconds` with today's local date. At 2× speed
 *   a minute of listening is one minute, not two.
 * - **Reliability:** every report gets a `reportId`. Reports that fail (offline,
 *   server hiccup) wait in localStorage and are retried with the *same* id, so
 *   the server never counts the same listening time twice.
 */
import type { PutProgress } from "../../shared/schemas";
import { localDate } from "../lib/format";

/** Where a report goes. */
export interface ReportTarget {
  itemId: string;
  episodeId: string | null;
}

/** A report waiting to be sent (or re-sent). */
export interface PendingReport {
  path: string;
  body: PutProgress;
}

export interface ReporterDeps {
  /** Send one report; resolves on success, rejects to retry later. */
  send(path: string, body: PutProgress, keepalive: boolean): Promise<unknown>;
  /** Clock in ms (Date.now in the app). */
  now(): number;
  /** Where failed reports wait; null to keep them in memory only. */
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  /** Unique id for each report. */
  randomId(): string;
  /** IANA zone for the report's local date (undefined = device zone). */
  timeZone(): string | undefined;
}

/** Report at least this often while playing. */
export const REPORT_INTERVAL_MS = 15_000;
/** Ignore gaps between ticks longer than this (sleep, frozen tab): not listening time. */
const MAX_TICK_GAP_S = 5;
/** Never keep more than this many unsent reports. */
const MAX_PENDING = 200;
const STORAGE_KEY = "auraweb.pendingProgress";

/** The API path for a target. */
export function progressPath(target: ReportTarget): string {
  const item = encodeURIComponent(target.itemId);
  return target.episodeId ? `/progress/${item}/episodes/${encodeURIComponent(target.episodeId)}` : `/progress/${item}`;
}

export class ProgressReporter {
  /** Listening seconds not yet put in a report. */
  private listened = 0;
  /** Time of the previous tick while playing, or null while paused. */
  private lastTick: number | null = null;
  /** When the last report was queued (ms). */
  private lastReportAt = 0;
  /** Reports waiting to go out, oldest first. */
  private pending: PendingReport[];
  /** A send is in flight. */
  private draining: Promise<void> | null = null;

  constructor(private readonly deps: ReporterDeps) {
    this.pending = this.loadPending();
  }

  /**
   * Count listening time. Call on every time update and when play/pause
   * changes, with whether audio is playing right now.
   */
  tick(playing: boolean): void {
    const now = this.deps.now();
    if (this.lastTick !== null) {
      const gap = (now - this.lastTick) / 1000;
      if (gap > 0) this.listened += Math.min(gap, MAX_TICK_GAP_S);
    }
    this.lastTick = playing ? now : null;
  }

  /** Whether a periodic report is due. */
  isDue(): boolean {
    return this.deps.now() - this.lastReportAt >= REPORT_INTERVAL_MS;
  }

  /**
   * Queue a report of the current position (with the listening time gathered
   * since the last one) and try to send everything waiting.
   * @param keepalive Use for reports sent while the page is closing.
   */
  report(
    target: ReportTarget,
    position: number,
    duration: number,
    options: { finished?: boolean; keepalive?: boolean } = {},
  ): Promise<void> {
    const now = this.deps.now();
    const listened = Math.round(this.listened * 10) / 10;
    this.listened = 0;
    this.lastReportAt = now;
    const body: PutProgress = {
      position: Math.max(0, Math.round(position * 1000) / 1000),
      duration: Math.max(0, duration),
      clientUpdatedAt: now,
      reportId: this.deps.randomId(),
    };
    if (options.finished !== undefined) body.isFinished = options.finished;
    if (listened > 0) {
      body.listenedSeconds = Math.min(listened, 86_400);
      body.localDate = localDate(now, this.deps.timeZone());
    }
    const path = progressPath(target);
    // A newer position for the same book makes older unsent positions pointless,
    // but their listening time still counts: keep those, drop the rest.
    this.pending = this.pending.filter((p) => p.path !== path || (p.body.listenedSeconds ?? 0) > 0);
    this.pending.push({ path, body });
    if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING);
    this.savePending();
    return this.drain(options.keepalive ?? false);
  }

  /** Reports still waiting (for tests and diagnostics). */
  get unsent(): readonly PendingReport[] {
    return this.pending;
  }

  /**
   * Send waiting reports, oldest first. Stops at the first failure and keeps
   * the rest for next time.
   */
  drain(keepalive = false): Promise<void> {
    if (this.draining && !keepalive) return this.draining;
    const run = async () => {
      while (this.pending.length > 0) {
        const next = this.pending[0]!;
        try {
          await this.deps.send(next.path, next.body, keepalive);
        } catch (err) {
          // 4xx other than 408/429: the server will never accept it (e.g. the
          // book was deleted). Drop it instead of retrying forever.
          const status = (err as { status?: number } | null)?.status ?? 0;
          if (status >= 400 && status < 500 && status !== 408 && status !== 429 && status !== 401) {
            this.pending.shift();
            this.savePending();
            continue;
          }
          return;
        }
        // Only remove it if it's still first (report() may have reshuffled).
        if (this.pending[0] === next) this.pending.shift();
        else this.pending = this.pending.filter((p) => p !== next);
        this.savePending();
      }
    };
    const promise = run().finally(() => {
      if (this.draining === promise) this.draining = null;
    });
    if (!keepalive) this.draining = promise;
    return promise;
  }

  private loadPending(): PendingReport[] {
    try {
      const raw = this.deps.storage?.getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as PendingReport[]) : [];
    } catch {
      return [];
    }
  }

  private savePending(): void {
    try {
      this.deps.storage?.setItem(STORAGE_KEY, JSON.stringify(this.pending));
    } catch {
      // Storage full or blocked: reports stay in memory only.
    }
  }
}

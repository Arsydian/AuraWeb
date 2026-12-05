/**
 * The upload engine: sends files to R2 through the Worker's multipart API.
 *
 *   POST /uploads                   start a file → uploadId, partSize, partCount
 *   PUT  /uploads/{id}/parts/{n}    send one part (raw bytes)
 *   POST /uploads/{id}/complete     assemble the parts
 *   DELETE /uploads/{id}            give up (cancel, or a part that kept failing)
 *
 * Three parts are in flight at once across all files (enough to fill a home
 * upload link without starving playback on the same connection). Files start
 * in order; a file's parts are claimed before the next file starts, so books
 * finish one at a time and appear in the library early.
 *
 * A failed part is retried with a growing pause (network drops, 5xx, 429).
 * Errors that won't change on retry (400, 403, 409) fail the file at once;
 * "Retry failed" starts those files again from scratch.
 *
 * Framework-free: the page subscribes with onChange() and reads `tasks`.
 */
import type { UploadSession, UploadedPart } from "../../shared/schemas";
import { API, ApiError, type RequestOptions, api as defaultApi, errorMessage, signedOut } from "./api";

/** One file to upload. */
export interface UploadItem {
  library: "books" | "podcasts";
  /** Path inside the library: "Andy Weir/Project Hail Mary/01.mp3". */
  path: string;
  file: Blob;
  /** Replace a file already there (admins). */
  replace?: boolean;
  /** Caller's label for grouping progress (the book's id on the Upload page). */
  group?: string;
}

export type TaskState = "queued" | "starting" | "uploading" | "completing" | "done" | "failed" | "cancelled";

/** What the page shows for one file. */
export interface TaskView {
  id: number;
  path: string;
  group: string | undefined;
  size: number;
  /** Bytes sent so far (parts in flight count as they go). */
  sent: number;
  state: TaskState;
  error: string | null;
}

/** Injectable pieces, so tests can run the engine without a server. */
export interface UploaderDeps {
  /** JSON API call; lib/api.ts api() by default. */
  api: <T>(path: string, options?: RequestOptions) => Promise<T>;
  /** Send one part's bytes, reporting progress; xhrSendPart() by default. */
  sendPart: (url: string, body: Blob, onProgress: (sent: number) => void, signal: AbortSignal) => Promise<UploadedPart>;
  /** Pause before a retry. */
  sleep: (ms: number) => Promise<void>;
}

/** Parts in flight at once. */
export const CONCURRENCY = 3;
/** Retries per part after the first try. */
export const RETRIES = 4;

/** Pause before retry n (0-based): 1 s, 2 s, 4 s, 8 s… capped at 30 s. */
export const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt);

/** Network trouble and server hiccups are worth retrying; refusals aren't. */
export function retryable(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return false;
  if (err instanceof ApiError) return err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500;
  return true; // unknown failure: most likely the network
}

/** Internal state of one file. */
interface Job {
  view: TaskView;
  item: UploadItem;
  session: UploadSession | null;
  /** Next part number to hand to a worker (1-based). */
  next: number;
  etags: Map<number, string>;
  /** Bytes of finished parts. */
  doneBytes: number;
  /** Bytes sent of each part in flight. */
  inFlight: Map<number, number>;
  controller: AbortController;
  /** Set while the session is being created, so workers can wait for it. */
  starting: Promise<void> | null;
}

export class Uploader {
  private jobs: Job[] = [];
  private workers = 0;
  private nextId = 1;
  private listeners = new Set<() => void>();
  private deps: UploaderDeps;

  constructor(
    deps: Partial<UploaderDeps> = {},
    private readonly concurrency = CONCURRENCY,
    private readonly retries = RETRIES,
  ) {
    this.deps = {
      api: deps.api ?? defaultApi,
      sendPart: deps.sendPart ?? xhrSendPart,
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    };
  }

  // ── Public API ──────────────────────────────────────────────────────────

  /** Every file added so far, in order. */
  get tasks(): TaskView[] {
    return this.jobs.map((j) => j.view);
  }

  /** True while anything is queued or being sent. */
  get busy(): boolean {
    return this.jobs.some((j) => ACTIVE.has(j.view.state));
  }

  /** Call `listener` whenever any task changes; returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue files and start sending. */
  add(items: UploadItem[]): void {
    for (const item of items) {
      this.jobs.push({
        view: {
          id: this.nextId++,
          path: item.path,
          group: item.group,
          size: item.file.size,
          sent: 0,
          state: "queued",
          error: null,
        },
        ...freshState(),
        item,
      });
    }
    this.emit();
    this.spawnWorkers();
  }

  /** Start every failed file again from the beginning. */
  retryFailed(): void {
    for (const job of this.jobs) {
      if (job.view.state !== "failed") continue;
      Object.assign(job, freshState());
      this.update(job, { state: "queued", sent: 0, error: null });
    }
    this.spawnWorkers();
  }

  /** Stop everything not finished and tell the server to drop the parts. */
  async cancel(): Promise<void> {
    const stopping = this.jobs.filter((j) => j.view.state !== "done" && j.view.state !== "cancelled");
    for (const job of stopping) {
      job.controller.abort();
      this.update(job, { state: "cancelled" });
    }
    await Promise.all(stopping.map((job) => this.abortSession(job)));
  }

  // ── Workers ─────────────────────────────────────────────────────────────

  private spawnWorkers(): void {
    while (this.workers < this.concurrency) {
      this.workers++;
      void this.work().finally(() => {
        this.workers--;
        this.emit();
      });
    }
  }

  /** Send parts until there's nothing left to claim. */
  private async work(): Promise<void> {
    for (;;) {
      const claim = await this.claim();
      if (!claim) return;
      await this.sendPart(claim.job, claim.n);
    }
  }

  /**
   * The next part to send: one from a file already started, else start the
   * next queued file. Null when there's nothing left.
   */
  private async claim(): Promise<{ job: Job; n: number } | null> {
    for (;;) {
      const active = this.jobs.find((j) => j.view.state === "uploading" && j.session && j.next <= j.session.partCount);
      if (active) return { job: active, n: active.next++ };
      const queued = this.jobs.find((j) => j.view.state === "queued");
      if (queued) {
        await this.start(queued);
        continue;
      }
      const starting = this.jobs.find((j) => j.view.state === "starting");
      if (starting?.starting) {
        await starting.starting;
        continue;
      }
      return null;
    }
  }

  /** Open the multipart upload for a file. */
  private start(job: Job): Promise<void> {
    this.update(job, { state: "starting" });
    job.starting = (async () => {
      try {
        const { library, path, file, replace } = job.item;
        const session = await this.deps.api<UploadSession>("/uploads", {
          method: "POST",
          json: { library, path, size: file.size, ...(replace ? { replace: true } : {}) },
        });
        if (job.view.state !== "starting") {
          // Cancelled while we waited: drop the session we just opened.
          job.session = session;
          await this.abortSession(job);
          return;
        }
        job.session = session;
        this.update(job, { state: "uploading" });
      } catch (err) {
        if (job.view.state === "starting") this.update(job, { state: "failed", error: errorMessage(err) });
      } finally {
        job.starting = null;
      }
    })();
    return job.starting;
  }

  /** Send part n of a file, retrying as needed; completes the file after its last part. */
  private async sendPart(job: Job, n: number): Promise<void> {
    const session = job.session!;
    const from = (n - 1) * session.partSize;
    const body = job.item.file.slice(from, Math.min(job.item.file.size, from + session.partSize));
    const url = `${API}/uploads/${session.uploadId}/parts/${n}`;

    for (let attempt = 0; ; attempt++) {
      if (job.view.state !== "uploading") return; // failed or cancelled meanwhile
      try {
        const part = await this.deps.sendPart(
          url,
          body,
          (sent) => {
            job.inFlight.set(n, sent);
            this.refreshSent(job);
          },
          job.controller.signal,
        );
        job.inFlight.delete(n);
        job.etags.set(n, part.etag);
        job.doneBytes += body.size;
        this.refreshSent(job);
        if (job.etags.size === session.partCount) await this.complete(job);
        return;
      } catch (err) {
        job.inFlight.delete(n);
        this.refreshSent(job);
        if (job.view.state !== "uploading") return;
        if (!retryable(err) || attempt >= this.retries) {
          await this.fail(job, err);
          return;
        }
        await this.deps.sleep(backoff(attempt));
      }
    }
  }

  /** Assemble the parts. */
  private async complete(job: Job): Promise<void> {
    const session = job.session!;
    this.update(job, { state: "completing" });
    const parts = [...job.etags].sort(([a], [b]) => a - b).map(([partNumber, etag]) => ({ partNumber, etag }));
    try {
      await this.deps.api(`/uploads/${session.uploadId}/complete`, { method: "POST", json: { parts } });
      this.update(job, { state: "done", sent: job.view.size });
    } catch (err) {
      if (job.view.state === "completing") await this.fail(job, err);
    }
  }

  /** Give up on a file: stop its other parts and drop what R2 has. */
  private async fail(job: Job, err: unknown): Promise<void> {
    this.update(job, { state: "failed", error: errorMessage(err) });
    job.controller.abort();
    await this.abortSession(job);
  }

  /** Best-effort DELETE of a file's multipart upload. */
  private async abortSession(job: Job): Promise<void> {
    if (!job.session) return;
    const id = job.session.uploadId;
    job.session = null;
    try {
      await this.deps.api(`/uploads/${id}`, { method: "DELETE" });
    } catch {
      // The hourly cleanup cancels anything left behind.
    }
  }

  // ── State ───────────────────────────────────────────────────────────────

  private refreshSent(job: Job): void {
    let sent = job.doneBytes;
    for (const bytes of job.inFlight.values()) sent += bytes;
    this.update(job, { sent: Math.min(sent, job.view.size) });
  }

  /** Replace a task's view (new object, so UIs can compare by identity). */
  private update(job: Job, patch: Partial<TaskView>): void {
    job.view = { ...job.view, ...patch };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** States in which a file still needs work. */
const ACTIVE = new Set<TaskState>(["queued", "starting", "uploading", "completing"]);

/** Per-attempt state of a job, reset by "Retry failed". */
function freshState(): Omit<Job, "view" | "item"> {
  return {
    session: null,
    next: 1,
    etags: new Map(),
    doneBytes: 0,
    inFlight: new Map(),
    controller: new AbortController(),
    starting: null,
  };
}

/**
 * Send one part with XMLHttpRequest, which (unlike fetch) reports upload
 * progress. The browser sets Content-Length from the Blob, which the Worker
 * checks against the expected part size.
 */
export function xhrSendPart(
  url: string,
  body: Blob,
  onProgress: (sent: number) => void,
  signal: AbortSignal,
): Promise<UploadedPart> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("Accept", "application/json");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {
        // Not JSON (an edge error page).
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed) {
        resolve(parsed as UploadedPart);
        return;
      }
      if (xhr.status === 401) signedOut.value = true;
      const error = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
      reject(
        new ApiError(
          xhr.status,
          error?.code ?? `http_${xhr.status}`,
          error?.message ?? `The server answered ${xhr.status}.`,
        ),
      );
    };
    // Also what an Access sign-in redirect looks like to XHR.
    xhr.onerror = () => reject(new ApiError(0, "offline", "Lost the connection while uploading."));
    xhr.onabort = () => reject(new DOMException("Upload stopped", "AbortError"));
    if (signal.aborted) {
      reject(new DOMException("Upload stopped", "AbortError"));
      return;
    }
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

/**
 * The upload engine against a fake server: parts in parallel (never more than
 * three), per-part retries, giving up on refusals, completing in part order,
 * cancelling, and "Retry failed".
 */
import { describe, expect, it } from "vitest";
import type { UploadedPart } from "../../shared/schemas";
import { ApiError, type RequestOptions } from "../../web/lib/api";
import { Uploader, backoff, retryable } from "../../web/lib/uploader";

const PART = 10; // bytes per part in these tests

/**
 * A pretend Worker: records calls, hands out sessions with 10-byte parts,
 * and lets a test decide how each part send behaves.
 */
function fakeServer(options: { failPart?: (path: string, n: number, attempt: number) => unknown } = {}) {
  const calls: Array<{ path: string; options?: RequestOptions }> = [];
  const attempts = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  let sessions = 0;
  const uploads = new Map<string, string>(); // uploadId → path

  const api = async <T>(path: string, opts?: RequestOptions): Promise<T> => {
    calls.push({ path, options: opts });
    if (path === "/uploads" && opts?.method === "POST") {
      const body = opts.json as { path: string; size: number };
      if (body.path.includes("refused")) throw new ApiError(409, "conflict", "Already there");
      const uploadId = `u${++sessions}`;
      uploads.set(uploadId, body.path);
      return { uploadId, key: body.path, partSize: PART, partCount: Math.max(1, Math.ceil(body.size / PART)) } as T;
    }
    return { ok: true } as T;
  };

  const sendPart = async (url: string, body: Blob, onProgress: (n: number) => void, signal: AbortSignal) => {
    const [, uploadId, n] = /uploads\/(\w+)\/parts\/(\d+)/.exec(url)!;
    const key = `${uploadId}:${n}`;
    const attempt = attempts.get(key) ?? 0;
    attempts.set(key, attempt + 1);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 1));
      if (signal.aborted) throw new DOMException("stopped", "AbortError");
      onProgress(body.size / 2);
      const failure = options.failPart?.(uploads.get(uploadId!)!, Number(n), attempt);
      if (failure) throw failure;
      onProgress(body.size);
      return { partNumber: Number(n), etag: `etag-${key}` } satisfies UploadedPart;
    } finally {
      inFlight--;
    }
  };

  return {
    deps: { api, sendPart, sleep: async () => {} },
    calls,
    attempts,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

/** Resolve once the uploader has nothing left to do. */
function settled(uploader: Uploader): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!uploader.busy) {
        stop();
        // Let the worker loops finish their last step.
        setTimeout(resolve, 5);
      }
    };
    const stop = uploader.onChange(check);
    check();
  });
}

const file = (bytes: number) => new Blob([new Uint8Array(bytes)]);

describe("uploader", () => {
  it("sends every part, three at a time, and completes in part order", async () => {
    const server = fakeServer();
    const uploader = new Uploader(server.deps);
    uploader.add([
      { library: "books", path: "A/B/one.mp3", file: file(45), group: "g1" },
      { library: "books", path: "A/B/two.mp3", file: file(5), group: "g1" },
    ]);
    await settled(uploader);

    expect(uploader.tasks.map((t) => [t.path, t.state, t.sent])).toEqual([
      ["A/B/one.mp3", "done", 45],
      ["A/B/two.mp3", "done", 5],
    ]);
    expect(server.maxInFlight).toBe(3);
    const complete = server.calls.find((c) => c.path === "/uploads/u1/complete")!;
    expect((complete.options!.json as { parts: UploadedPart[] }).parts.map((p) => p.partNumber)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(server.calls.filter((c) => c.options?.method === "DELETE")).toEqual([]);
  });

  it("retries a part that hits a network error", async () => {
    const server = fakeServer({
      failPart: (_path, n, attempt) => (n === 2 && attempt < 2 ? new ApiError(0, "offline", "dropped") : null),
    });
    const uploader = new Uploader(server.deps);
    uploader.add([{ library: "books", path: "A/B/one.mp3", file: file(30) }]);
    await settled(uploader);
    expect(uploader.tasks[0]!.state).toBe("done");
    expect(server.attempts.get("u1:2")).toBe(3);
  });

  it("gives up on a file the server refuses, and carries on with the rest", async () => {
    const server = fakeServer({
      failPart: (path) => (path.includes("bad") ? new ApiError(400, "bad_request", "Wrong size") : null),
    });
    const uploader = new Uploader(server.deps);
    uploader.add([
      { library: "books", path: "A/B/refused.mp3", file: file(5) },
      { library: "books", path: "A/B/bad.mp3", file: file(25) },
      { library: "books", path: "A/B/good.mp3", file: file(25) },
    ]);
    await settled(uploader);
    expect(uploader.tasks.map((t) => [t.state, t.error])).toEqual([
      ["failed", "Already there"],
      ["failed", "Wrong size"],
      ["done", null],
    ]);
    // The failed file's parts are dropped on the server.
    expect(server.calls.some((c) => c.path === "/uploads/u1" && c.options?.method === "DELETE")).toBe(true);
  });

  it("stops after the retries run out, then 'Retry failed' starts over", async () => {
    let broken = true;
    const server = fakeServer({ failPart: () => (broken ? new ApiError(503, "unavailable", "Down") : null) });
    const uploader = new Uploader(server.deps, 3, 2);
    uploader.add([{ library: "books", path: "A/B/one.mp3", file: file(15) }]);
    await settled(uploader);
    expect(uploader.tasks[0]).toMatchObject({ state: "failed", error: "Down" });

    broken = false;
    uploader.retryFailed();
    await settled(uploader);
    expect(uploader.tasks[0]).toMatchObject({ state: "done", error: null, sent: 15 });
    // A new session was opened for the second try.
    expect(server.calls.filter((c) => c.path === "/uploads").length).toBe(2);
  });

  it("cancels everything not finished", async () => {
    const server = fakeServer();
    const uploader = new Uploader(server.deps);
    uploader.add([
      { library: "books", path: "A/B/one.mp3", file: file(100) },
      { library: "books", path: "A/B/two.mp3", file: file(100) },
    ]);
    await new Promise((r) => setTimeout(r, 3));
    await uploader.cancel();
    await settled(uploader);
    expect(uploader.tasks.every((t) => t.state === "cancelled")).toBe(true);
    expect(server.calls.some((c) => c.options?.method === "DELETE")).toBe(true);
    expect(server.calls.some((c) => c.path.endsWith("/complete"))).toBe(false);
  });

  it("knows what's worth retrying", () => {
    expect(retryable(new ApiError(0, "offline", ""))).toBe(true);
    expect(retryable(new ApiError(429, "rate_limited", ""))).toBe(true);
    expect(retryable(new ApiError(502, "bad_gateway", ""))).toBe(true);
    expect(retryable(new ApiError(409, "conflict", ""))).toBe(false);
    expect(retryable(new DOMException("x", "AbortError"))).toBe(false);
    expect([0, 1, 2, 3, 10].map(backoff)).toEqual([1000, 2000, 4000, 8000, 30000]);
  });
});

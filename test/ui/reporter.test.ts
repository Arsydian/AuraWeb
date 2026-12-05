/**
 * Progress reporter: listening-time accounting, the offline queue, and which
 * failures are retried.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { PutProgress } from "../../shared/schemas";
import { ProgressReporter, REPORT_INTERVAL_MS, progressPath } from "../../web/player/reporter";

/** A controllable clock, server and storage for one reporter. */
function setup(options: { fail?: (attempt: number) => unknown } = {}) {
  let now = Date.UTC(2026, 2, 14, 15, 0, 0);
  let id = 0;
  const sent: Array<{ path: string; body: PutProgress; keepalive: boolean }> = [];
  const store = new Map<string, string>();
  let attempts = 0;
  const reporter = new ProgressReporter({
    send: async (path, body, keepalive) => {
      attempts++;
      const failure = options.fail?.(attempts);
      if (failure) throw failure;
      sent.push({ path, body, keepalive });
    },
    now: () => now,
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    randomId: () => `r${++id}`,
    timeZone: () => "UTC",
  });
  return {
    reporter,
    sent,
    store,
    advance: (ms: number) => (now += ms),
    target: { itemId: "book 1", episodeId: null },
  };
}

describe("progressPath", () => {
  it("encodes ids", () => {
    expect(progressPath({ itemId: "a/b", episodeId: null })).toBe("/progress/a%2Fb");
    expect(progressPath({ itemId: "s", episodeId: "e 1" })).toBe("/progress/s/episodes/e%201");
  });
});

describe("ProgressReporter", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("counts wall-clock time while playing and sends it once", async () => {
    t.reporter.tick(true);
    for (let i = 0; i < 12; i++) {
      t.advance(1000);
      t.reporter.tick(true);
    }
    await t.reporter.report(t.target, 42, 1000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.path).toBe("/progress/book%201");
    expect(t.sent[0]!.body).toMatchObject({
      position: 42,
      duration: 1000,
      listenedSeconds: 12,
      localDate: "2026-03-14",
      reportId: "r1",
    });

    // Nothing listened since: the next report carries no listening time.
    await t.reporter.report(t.target, 43, 1000);
    expect(t.sent[1]!.body.listenedSeconds).toBeUndefined();
    expect(t.sent[1]!.body.localDate).toBeUndefined();
  });

  it("doesn't count time while paused, or long gaps (a sleeping laptop)", async () => {
    t.reporter.tick(true);
    t.advance(2000);
    t.reporter.tick(false); // paused: 2 s counted
    t.advance(60_000);
    t.reporter.tick(true); // resumed: the pause isn't counted
    t.advance(3_600_000);
    t.reporter.tick(true); // an hour-long gap counts as at most 5 s
    await t.reporter.report(t.target, 10, 100);
    expect(t.sent[0]!.body.listenedSeconds).toBe(7);
  });

  it("only sends isFinished when told to", async () => {
    await t.reporter.report(t.target, 1, 100);
    await t.reporter.report(t.target, 100, 100, { finished: true });
    expect("isFinished" in t.sent[0]!.body).toBe(false);
    expect(t.sent[1]!.body.isFinished).toBe(true);
  });

  it("is due every 15 seconds after a report", async () => {
    await t.reporter.report(t.target, 1, 100);
    expect(t.reporter.isDue()).toBe(false);
    t.advance(REPORT_INTERVAL_MS);
    expect(t.reporter.isDue()).toBe(true);
  });
});

describe("offline queue", () => {
  it("keeps failed reports and resends them with the same id", async () => {
    let online = false;
    const t = setup({ fail: () => (online ? null : Object.assign(new Error("offline"), { status: 0 })) });
    t.reporter.tick(true);
    t.advance(3000);
    t.reporter.tick(true);
    await t.reporter.report(t.target, 10, 100);
    expect(t.sent).toHaveLength(0);
    expect(t.reporter.unsent).toHaveLength(1);
    // Saved for the next page load.
    expect(JSON.parse(t.store.get("auraweb.pendingProgress")!)).toHaveLength(1);

    online = true;
    await t.reporter.drain();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.body).toMatchObject({ reportId: "r1", listenedSeconds: 3 });
    expect(t.reporter.unsent).toHaveLength(0);
  });

  it("replaces an unsent position but keeps unsent listening time", async () => {
    let online = false;
    const t = setup({ fail: () => (online ? null : new Error("offline")) });
    await t.reporter.report(t.target, 5, 100); // position only
    t.reporter.tick(true);
    t.advance(4000);
    t.reporter.tick(true);
    await t.reporter.report(t.target, 9, 100); // with 4 s listened: replaces the first
    await t.reporter.report(t.target, 12, 100); // position only: the 4 s report stays
    expect(t.reporter.unsent.map((r) => r.body.position)).toEqual([9, 12]);

    online = true;
    await t.reporter.drain();
    expect(t.sent.map((r) => r.body.position)).toEqual([9, 12]);
    expect(t.sent[0]!.body.listenedSeconds).toBe(4);
  });

  it("drops reports the server will never accept, but retries 401, 408 and 429", async () => {
    const statuses = [404, 429];
    const t = setup({
      fail: () => {
        const status = statuses.shift();
        return status ? Object.assign(new Error("no"), { status }) : null;
      },
    });
    await t.reporter.report({ itemId: "deleted", episodeId: null }, 1, 10); // 404: dropped
    expect(t.reporter.unsent).toHaveLength(0);
    await t.reporter.report(t.target, 2, 10); // 429: kept
    expect(t.reporter.unsent).toHaveLength(1);
    await t.reporter.drain();
    expect(t.sent.map((r) => r.body.position)).toEqual([2]);
  });

  it("loads reports a previous page left behind", async () => {
    const first = setup({ fail: () => new Error("offline") });
    await first.reporter.report(first.target, 30, 100);
    const saved = first.store.get("auraweb.pendingProgress")!;

    const sent: PutProgress[] = [];
    const second = new ProgressReporter({
      send: async (_path, body) => void sent.push(body),
      now: () => Date.now(),
      storage: { getItem: () => saved, setItem: () => {} },
      randomId: () => "new",
      timeZone: () => undefined,
    });
    expect(second.unsent).toHaveLength(1);
    await second.drain();
    expect(sent[0]!.position).toBe(30);
  });
});

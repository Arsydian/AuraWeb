/**
 * Progress sync (newest wins, clock clamping, dedupe, incremental sync) and
 * listening stats (time zones, streaks, top items/authors).
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_CLOCK_SKEW_MS, streaks } from "../../worker/db/progress";
import { addDays, dayRange, localDay } from "../../worker/lib/time";
import { type Caller, asDevice, callJson, makeUser, pairDevice } from "./helpers/client";
import { seedBook, seedShow, tag } from "./helpers/library";

const t = tag();
let bookId: string;
let showId: string;

beforeAll(async () => {
  bookId = await seedBook({ author: `Prog Author ${t}`, title: `Prog Book ${t}`, duration: 1000 });
  showId = await seedShow(`Prog Show ${t}`, { "Ep A": "2024-05-01" });
});

/** PUT a book position. */
function report(caller: Caller, body: Record<string, unknown>, path = `/api/v1/progress/${bookId}`) {
  return callJson(caller, path, { method: "PUT", json: body });
}

describe("progress sync", () => {
  it("keeps the newest report by device clock", async () => {
    const me = (await makeUser("listener")).caller;
    const now = Date.now();
    expect((await report(me, { position: 100, duration: 1000, clientUpdatedAt: now })).position).toBe(100);
    // An older report (e.g. from a phone that was offline) loses…
    const stale = await report(me, { position: 50, duration: 1000, clientUpdatedAt: now - 60_000 });
    expect(stale.position).toBe(100);
    // …a newer one wins.
    const fresh = await report(me, { position: 200, duration: 1000, clientUpdatedAt: now + 1000 });
    expect(fresh).toMatchObject({ position: 200, progress: 0.2, isFinished: false, episodeId: null });
  });

  it("clamps device clocks that run far ahead", async () => {
    const me = (await makeUser("listener")).caller;
    const now = Date.now();
    const future = await report(me, { position: 10, duration: 1000, clientUpdatedAt: now + 86_400_000 });
    expect(future.clientUpdatedAt).toBeLessThanOrEqual(Date.now() + MAX_CLOCK_SKEW_MS);
    // A normal report shortly after can still take over once past the clamp.
    const later = await report(me, {
      position: 20,
      duration: 1000,
      clientUpdatedAt: Date.now() + MAX_CLOCK_SKEW_MS + 1,
    });
    expect(later.position).toBe(20);
  });

  it("marks books finished near the end and unfinished when restarted", async () => {
    const me = (await makeUser("listener")).caller;
    const now = Date.now();
    const done = await report(me, { position: 990, duration: 1000, clientUpdatedAt: now });
    expect(done).toMatchObject({ isFinished: true, progress: 1 });
    expect(done.finishedAt).toEqual(expect.any(Number));
    const again = await report(me, { position: 5, duration: 1000, isFinished: false, clientUpdatedAt: now + 1 });
    expect(again).toMatchObject({ isFinished: false, finishedAt: null });
  });

  it("returns only what changed since the last sync", async () => {
    const me = (await makeUser("listener")).caller;
    await report(me, { position: 1, duration: 1000, clientUpdatedAt: Date.now() });
    const first = await callJson(me, "/api/v1/progress");
    expect(first.progress).toHaveLength(1);
    // Nothing new: the overlap window may repeat recent rows, never invent rows.
    await env.DB.prepare("UPDATE media_progress SET updated_at = updated_at - 60000").run();
    const none = await callJson(me, `/api/v1/progress?since=${first.serverTime}`);
    expect(none.progress).toHaveLength(0);
    await report(me, { position: 2, duration: 1000, clientUpdatedAt: Date.now() + 5 });
    const changed = await callJson(me, `/api/v1/progress?since=${first.serverTime}`);
    expect(changed.progress.map((p: { position: number }) => p.position)).toEqual([2]);
  });

  it("tracks episodes separately and can reset progress", async () => {
    const me = (await makeUser("listener")).caller;
    const show = await callJson(me, `/api/v1/items/${showId}`);
    const episodeId = show.episodes[0].id;
    const ep = await report(
      me,
      { position: 3, duration: 10, clientUpdatedAt: Date.now() },
      `/api/v1/progress/${showId}/episodes/${episodeId}`,
    );
    expect(ep).toMatchObject({ itemId: showId, episodeId, position: 3 });
    const detail = await callJson(me, `/api/v1/items/${showId}`);
    expect(detail.episodes[0].progress.position).toBe(3);

    await callJson(me, `/api/v1/progress/${showId}/episodes/${episodeId}`, { method: "DELETE" });
    const all = await callJson(me, "/api/v1/progress");
    expect(all.progress).toHaveLength(0);
  });

  it("404s for unknown items, episodes of other shows, and podcast-as-book", async () => {
    const me = (await makeUser("listener")).caller;
    const body = { position: 1, duration: 10, clientUpdatedAt: Date.now() };
    await callJson(me, "/api/v1/progress/nope", { method: "PUT", json: body, expect: 404 });
    await callJson(me, `/api/v1/progress/${showId}`, { method: "PUT", json: body, expect: 404 });
    await callJson(me, `/api/v1/progress/${bookId}/episodes/nope`, { method: "PUT", json: body, expect: 404 });
    await callJson(me, `/api/v1/progress/${bookId}`, { method: "PUT", json: { position: -1 }, expect: 400 });
  });

  it("records which device reported", async () => {
    const user = await makeUser("listener");
    const tokens = await pairDevice(user.caller);
    await report(asDevice(tokens.accessToken), { position: 7, duration: 1000, clientUpdatedAt: Date.now() });
    const row = await env.DB.prepare("SELECT device_id FROM media_progress WHERE user_id = ? AND item_id = ?")
      .bind(user.id, bookId)
      .first<{ device_id: string }>();
    expect(row?.device_id).toBe(tokens.deviceId);
  });
});

describe("listening stats", () => {
  it("counts a retried report once", async () => {
    const me = (await makeUser("listener")).caller;
    const body = {
      position: 30,
      duration: 1000,
      listenedSeconds: 30,
      reportId: `report-${t}-1`,
      clientUpdatedAt: Date.now(),
    };
    await report(me, body);
    await report(me, body); // Aura's offline queue resending after a timeout
    await report(me, { ...body, position: 60, reportId: `report-${t}-2`, clientUpdatedAt: Date.now() + 1 });
    const stats = await callJson(me, "/api/v1/me/stats");
    expect(stats.todaySeconds).toBe(60);
    expect(stats.allTimeSeconds).toBe(60);
    expect(stats.topItems).toEqual([{ itemId: bookId, title: `Prog Book ${t}`, coverUrl: null, seconds: 60 }]);
    expect(stats.topAuthors).toEqual([{ id: expect.any(String), name: `Prog Author ${t}`, seconds: 60 }]);
    const detail = await callJson(me, `/api/v1/items/${bookId}`);
    expect(detail.listenedSeconds).toBe(60);
  });

  it("uses the listener's time zone and their device's local date", async () => {
    const user = await makeUser("listener");
    await callJson(user.caller, "/api/v1/me", { method: "PATCH", json: { timezone: "Pacific/Auckland" } });
    const today = localDay(Date.now(), "Pacific/Auckland");
    const yesterday = addDays(today, -1);
    await report(user.caller, {
      position: 1,
      duration: 1000,
      listenedSeconds: 120,
      localDate: yesterday,
      clientUpdatedAt: Date.now(),
    });
    await report(user.caller, { position: 2, duration: 1000, listenedSeconds: 90, clientUpdatedAt: Date.now() + 1 });
    // A wildly wrong local date falls back to today in the user's zone.
    await report(user.caller, {
      position: 3,
      duration: 1000,
      listenedSeconds: 10,
      localDate: "1999-01-01",
      clientUpdatedAt: Date.now() + 2,
    });

    const stats = await callJson(user.caller, "/api/v1/me/stats");
    expect(stats.timezone).toBe("Pacific/Auckland");
    expect(stats.todaySeconds).toBe(100);
    expect(stats.days).toHaveLength(14);
    expect(stats.days.at(-1)).toEqual({ date: today, seconds: 100 });
    expect(stats.days.at(-2)).toEqual({ date: yesterday, seconds: 120 });
    expect(stats.weekSeconds).toBe(220);
    expect(stats.currentStreakDays).toBe(2);
  });

  it("counts finished books and episodes", async () => {
    const me = (await makeUser("listener")).caller;
    await report(me, { position: 1000, duration: 1000, isFinished: true, clientUpdatedAt: Date.now() });
    const stats = await callJson(me, "/api/v1/me/stats");
    expect(stats.booksFinished).toBe(1);
    expect(stats.episodesFinished).toBe(0);
  });

  it("computes current and longest streaks", () => {
    const today = "2026-03-10";
    const days = (...offsets: number[]) => new Set(offsets.map((o) => addDays(today, o)));
    expect(streaks(days(0, -1, -2), today)).toEqual({ current: 3, longest: 3 });
    // Nothing yet today: yesterday's streak still counts.
    expect(streaks(days(-1, -2), today)).toEqual({ current: 2, longest: 2 });
    expect(streaks(days(-2, -3, -4, -5, -10), today)).toEqual({ current: 0, longest: 4 });
    expect(streaks(new Set(), today)).toEqual({ current: 0, longest: 0 });
    // Across a month boundary.
    expect(streaks(new Set(["2026-02-28", "2026-03-01"]), "2026-03-01")).toEqual({ current: 2, longest: 2 });
  });

  it("day helpers do calendar arithmetic", () => {
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(dayRange("2024-01-02", 3)).toEqual(["2023-12-31", "2024-01-01", "2024-01-02"]);
    expect(localDay(Date.UTC(2024, 0, 1, 11, 30), "Pacific/Auckland")).toBe("2024-01-02");
  });
});

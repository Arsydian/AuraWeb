/**
 * Sleep timer: time left, fade-out and stopping.
 */
import { describe, expect, it } from "vitest";
import { FADE_SECONDS, sleepCheck, sleepRemaining } from "../../web/player/sleep";

describe("sleep timer", () => {
  it("is inactive when off", () => {
    expect(sleepRemaining({ mode: "off" }, 0, 0, 1)).toBeNull();
    expect(sleepCheck({ mode: "off" }, 0, 0, 1)).toEqual({ volume: 1, stop: false });
  });

  it("counts down wall-clock time", () => {
    const timer = { mode: "time" as const, endsAt: 60_000 };
    expect(sleepRemaining(timer, 0, 0, 1)).toBe(60);
    expect(sleepRemaining(timer, 90_000, 0, 1)).toBe(0);
  });

  it("counts chapter time in listening seconds, faster at higher speeds", () => {
    const timer = { mode: "chapter" as const, stopAt: 600 };
    expect(sleepRemaining(timer, 0, 500, 1)).toBe(100);
    expect(sleepRemaining(timer, 0, 500, 2)).toBe(50);
  });

  it("fades over the last seconds, then stops", () => {
    const timer = { mode: "time" as const, endsAt: 100_000 };
    expect(sleepCheck(timer, 0, 0, 1)).toEqual({ volume: 1, stop: false });
    expect(sleepCheck(timer, 100_000 - (FADE_SECONDS / 2) * 1000, 0, 1).volume).toBeCloseTo(0.5);
    expect(sleepCheck(timer, 100_000, 0, 1)).toEqual({ volume: 0, stop: true });
  });

  it("stops just before a chapter ends (time updates come in steps)", () => {
    const timer = { mode: "chapter" as const, stopAt: 600 };
    expect(sleepCheck(timer, 0, 599.5, 1).stop).toBe(false);
    expect(sleepCheck(timer, 0, 599.8, 1).stop).toBe(true);
  });
});

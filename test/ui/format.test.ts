/**
 * Pure helpers: formatting, description cleanup, icon parsing and chart ticks.
 */
import { describe, expect, it } from "vitest";
import { parseSvg } from "../../web/components/icons";
import {
  formatBytes,
  formatClock,
  formatDuration,
  joinNames,
  localDate,
  parseClock,
  progressLabel,
  seriesLabel,
} from "../../web/lib/format";
import { plainText } from "../../web/lib/text";
import { axisTicks } from "../../web/pages/stats";

describe("format", () => {
  it("formats durations like Aura", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(90)).toBe("1m");
    expect(formatDuration(3600)).toBe("1h");
    expect(formatDuration(73_560)).toBe("20h 26m");
    expect(formatDuration(-5)).toBe("0s");
  });

  it("formats player clocks", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(123)).toBe("2:03");
    expect(formatClock(3723)).toBe("1:02:03");
    expect(formatClock(-65)).toBe("-1:05");
  });

  it("reads times typed by hand", () => {
    expect(parseClock("1:02:03")).toBe(3723);
    expect(parseClock("62:03")).toBe(3723);
    expect(parseClock(" 3723 ")).toBe(3723);
    expect(parseClock("0:30.5")).toBe(30.5);
    expect(parseClock("1:75")).toBeNull();
    expect(parseClock("1.5:00")).toBeNull();
    expect(parseClock("abc")).toBeNull();
    expect(parseClock("")).toBeNull();
    expect(parseClock("1:2:3:4")).toBeNull();
  });

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
    expect(formatBytes(1_234_000_000)).toBe("1.2 GB");
    expect(formatBytes(340_000_000)).toBe("340 MB");
  });

  it("joins names and labels series", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames([{ id: "1", name: "A" }])).toBe("A");
    expect(joinNames(["A", "B", "C"].map((name) => ({ id: name, name })))).toBe("A, B & C");
    expect(seriesLabel({ id: "s", name: "Dungeon Crawler Carl", sequence: "8" })).toBe("Dungeon Crawler Carl, Book 8");
    expect(seriesLabel({ id: "s", name: "Standalone", sequence: null })).toBe("Standalone");
  });

  it("labels progress", () => {
    const base = {
      itemId: "i",
      episodeId: null,
      position: 0,
      duration: 100,
      startedAt: 0,
      finishedAt: null,
      clientUpdatedAt: 0,
      updatedAt: 0,
    };
    expect(progressLabel(null)).toBeNull();
    expect(progressLabel({ ...base, progress: 0.004, isFinished: false })).toBe("Started");
    expect(progressLabel({ ...base, progress: 0.999, isFinished: false })).toBe("99% listened");
    expect(progressLabel({ ...base, progress: 1, isFinished: true })).toBe("Finished");
  });

  it("gives the calendar date in a time zone", () => {
    const ms = Date.UTC(2026, 0, 1, 3, 0, 0); // 03:00 UTC = 22:00 on Dec 31 in New York
    expect(localDate(ms, "UTC")).toBe("2026-01-01");
    expect(localDate(ms, "America/New_York")).toBe("2025-12-31");
  });
});

describe("plainText", () => {
  it("keeps paragraphs and line breaks, drops tags and decodes entities", () => {
    expect(plainText("<p>One &amp; two</p><p>Three<br>four</p>")).toBe("One & two\n\nThree\nfour");
  });

  it("turns list items into bullets", () => {
    expect(plainText("<ul><li>A</li><li>B</li></ul>")).toBe("• A\n\n• B");
  });

  it("never runs or keeps markup", () => {
    expect(plainText('Hi<script>alert(1)</script><style>p{}</style><img src=x onerror="alert(2)">')).toBe("Hi");
  });

  it("leaves plain text alone", () => {
    expect(plainText("  Just text.  ")).toBe("Just text.");
  });
});

describe("parseSvg", () => {
  it("pulls out the viewBox and path data", () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -960 960 960"><path d="M1 2h3"/><path d="M4 5z"/></svg>';
    expect(parseSvg(source)).toEqual({ viewBox: "0 -960 960 960", paths: ["M1 2h3", "M4 5z"] });
  });
});

describe("axisTicks", () => {
  it("picks at most 4 clean intervals covering the busiest day", () => {
    expect(axisTicks(0)).toEqual([0, 300]);
    const minutes = (ticks: number[]) => ticks.map((t) => t / 60);
    expect(minutes(axisTicks(100 * 60))).toEqual([0, 30, 60, 90, 120]);
    expect(minutes(axisTicks(24 * 3600))).toEqual([0, 360, 720, 1080, 1440]);
    expect(minutes(axisTicks(14 * 60))).toEqual([0, 5, 10, 15]);
  });
});

/**
 * Component rendering in jsdom: covers, library cards, the QR code and the
 * stats page (chart labels, table view, tiles).
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { ItemDetail, ItemSummary, Me, Stats } from "../../shared/schemas";
import { Cover } from "../../web/components/cover";
import { ItemCard } from "../../web/components/item-card";
import { setCached } from "../../web/lib/resource";
import { me } from "../../web/lib/session";
import { QrCode } from "../../web/pages/devices";
import { BookView } from "../../web/pages/item";
import { StatsPage } from "../../web/pages/stats";

afterEach(() => {
  cleanup();
  me.value = null;
});

/** A book summary with sensible defaults. */
function summary(overrides: Partial<ItemSummary> = {}): ItemSummary {
  return {
    id: "b1",
    libraryId: "books",
    mediaType: "book",
    title: "Project Hail Mary",
    subtitle: null,
    authors: [{ id: "p1", name: "Andy Weir" }],
    narrators: [],
    series: [],
    genres: [],
    duration: 58_000,
    coverUrl: "/api/v1/items/b1/cover?v=1",
    addedAt: 0,
    status: "ready",
    progress: null,
    ...overrides,
  };
}

describe("Cover", () => {
  it("shows a titled gradient tile when there's no cover", () => {
    render(<Cover url={null} title="No Art Here" />);
    expect(screen.getByRole("img", { name: "No Art Here" }).textContent).toBe("No Art Here");
  });

  it("falls back to the tile when the image fails to load", () => {
    const { container } = render(<Cover url="/broken.jpg" title="Broken" />);
    fireEvent.error(container.querySelector("img")!);
    expect(screen.getByRole("img", { name: "Broken" })).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("ItemCard", () => {
  it("links to the book with its title and author", () => {
    render(<ItemCard item={summary()} />);
    const link = screen.getByRole("link", { name: "Project Hail Mary, Andy Weir" });
    expect(link.getAttribute("href")).toBe("/item/b1");
  });

  it("marks finished books and books that can't play", () => {
    const progress = {
      itemId: "b1",
      episodeId: null,
      position: 58_000,
      duration: 58_000,
      progress: 1,
      isFinished: true,
      startedAt: 0,
      finishedAt: 1,
      clientUpdatedAt: 1,
      updatedAt: 1,
    };
    render(<ItemCard item={summary({ progress })} />);
    expect(screen.getByLabelText("Finished")).toBeTruthy();
    cleanup();
    render(<ItemCard item={summary({ status: "unsupported" })} />);
    expect(screen.getByText("Can't play")).toBeTruthy();
  });
});

describe("QrCode", () => {
  it("draws the code as a single path", () => {
    const { container } = render(<QrCode text="aura1:test" label="Pairing code" />);
    const svg = screen.getByRole("img", { name: "Pairing code" });
    expect(svg.getAttribute("viewBox")).toMatch(/^0 0 \d+ \d+$/);
    expect(container.querySelectorAll("path")).toHaveLength(1);
    expect(container.querySelector("path")!.getAttribute("d")!.length).toBeGreaterThan(100);
  });
});

describe("StatsPage", () => {
  const days = Array.from({ length: 14 }, (_, i) => ({
    date: `2026-03-${String(i + 1).padStart(2, "0")}`,
    seconds: i === 9 ? 5400 : i % 3 === 0 ? 0 : 1200,
  }));
  const stats: Stats = {
    todaySeconds: 1200,
    weekSeconds: 9000,
    allTimeSeconds: 360_000,
    currentStreakDays: 4,
    longestStreakDays: 12,
    days,
    booksFinished: 7,
    episodesFinished: 3,
    topItems: [
      { itemId: "b1", title: "Project Hail Mary", coverUrl: null, seconds: 36_000 },
      { itemId: "b2", title: "The Martian", coverUrl: null, seconds: 18_000 },
    ],
    topAuthors: [{ id: "p1", name: "Andy Weir", seconds: 54_000 }],
    timezone: "America/New_York",
  };

  it("shows tiles, a labelled bar per day, a table and the time zone", () => {
    setCached("/me/stats", stats);
    render(<StatsPage />);
    expect(screen.getByText("100h")).toBeTruthy(); // all time
    expect(screen.getByText("Longest 12")).toBeTruthy();
    // Every day is a focusable, labelled mark (tooltips need keyboard access too).
    const bars = screen.getAllByRole("img").filter((el) => el.getAttribute("tabindex") === "0");
    expect(bars).toHaveLength(14);
    expect(bars[9]!.getAttribute("aria-label")).toMatch(/1h 30m$/);
    expect(bars[0]!.getAttribute("aria-label")).toMatch(/no listening$/);
    // The table view lists every day.
    expect(screen.getByText("Show as table")).toBeTruthy();
    expect(document.querySelectorAll("tbody tr")).toHaveLength(14);
    expect(screen.getByText(/America\/New York/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Andy Weir/ }).getAttribute("href")).toBe("/person/p1");
  });
});

describe("BookView download permissions", () => {
  const book: ItemDetail = {
    ...summary(),
    description: null,
    translators: [],
    publisher: null,
    publishedYear: null,
    publishedDate: null,
    language: null,
    isbn: null,
    asin: null,
    explicit: false,
    abridged: false,
    tags: [],
    size: 1234,
    updatedAt: 0,
    lockedFields: [],
    statusDetail: null,
    folder: "audiobooks/Andy Weir/Project Hail Mary/",
    tracks: [
      {
        id: "t1",
        index: 0,
        title: "Part 1",
        filename: "part1.mp3",
        duration: 58_000,
        startOffset: 0,
        mime: "audio/mpeg",
        size: 1234,
        url: "/api/v1/tracks/t1/audio",
      },
    ],
    chapters: [],
    listenedSeconds: 0,
  };

  function setSession(role: Me["user"]["role"], permissions: Me["permissions"]) {
    me.value = {
      user: { id: "u1", email: "user@example.com", name: "User", role, timezone: null },
      permissions,
      via: "browser",
      deviceId: null,
    };
  }

  it("hides book and track download links from listeners", () => {
    setSession("listener", ["listen"]);
    render(<BookView book={book} />);
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Download part1.mp3" })).toBeNull();
  });

  it("shows book, sheet, and per-track download links for power users", () => {
    setSession("power_user", ["listen", "book.download", "podcast.subscribe", "podcast.download"]);
    const { container } = render(<BookView book={book} />);

    const downloadLink = screen.getByRole("link", { name: "Download" });
    expect(downloadLink.getAttribute("href")).toBe("/api/v1/items/b1/download");
    expect(downloadLink.hasAttribute("download")).toBe(true);

    const trackLink = screen.getByRole("link", { name: "Download part1.mp3" });
    expect(trackLink.getAttribute("href")).toBe("/api/v1/tracks/t1/download");
    expect(trackLink.hasAttribute("download")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const sheetLink = container.querySelector('dialog a[href="/api/v1/items/b1/download"]');
    expect(sheetLink).toBeTruthy();
    expect(sheetLink!.textContent).toContain("Download book");
    expect(sheetLink!.hasAttribute("download")).toBe(true);
  });
});

/**
 * Now Playing: the full-screen player, styled after Aura's.
 *
 * Phones: cover, title, scrubber, transport and the speed / sleep / chapters
 * pills stacked in a column. Wide screens: cover on the left, controls and
 * the chapter list on the right. The background glows in the cover's colors.
 *
 * Opening it adds a history entry, so the phone's Back gesture closes it
 * instead of leaving the page.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import type { Chapter } from "../../shared/schemas";
import { formatClock, formatDuration } from "../lib/format";
import { type Palette, paletteStyle, usePalette } from "../lib/palette";
import {
  SKIP_BACK,
  SKIP_FORWARD,
  cancelSleep,
  chapterIndex,
  current,
  currentChapter,
  nextChapter,
  playerError,
  playerOpen,
  position,
  previousChapter,
  rate,
  resume,
  seek,
  setRate,
  setSleepAtChapterEnd,
  setSleepMinutes,
  skip,
  sleepTimer,
  toggle,
} from "../player/player";
import { SLEEP_PRESETS, sleepRemaining } from "../player/sleep";
import { Cover } from "./cover";
import { Icon } from "./icons";
import { itemHref } from "./item-card";
import { PlayPauseIcon } from "./mini-player";
import { Sheet } from "./sheet";
import { AuraBackground } from "./ui";

/** Speeds offered as one-tap presets. */
const SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2];

/** Re-render every `ms` (for countdowns). */
function useNow(ms: number, active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, active]);
  return now;
}

/** Close Now Playing, undoing the history entry it added. */
function closeNowPlaying(): void {
  if ((window.history.state as { nowPlaying?: boolean } | null)?.nowPlaying) window.history.back();
  else playerOpen.value = false;
}

/** The full-screen player. Mounted once by the shell; shows when playerOpen is set. */
export function NowPlaying() {
  const open = playerOpen.value;
  const p = current.value;
  const palette = usePalette(p?.coverUrl);
  const [sheet, setSheet] = useState<"speed" | "sleep" | "chapters" | null>(null);
  const panel = useRef<HTMLDivElement>(null);

  // History: opening pushes an entry; Back (or the chevron) pops it.
  useEffect(() => {
    if (!open) return;
    if (!(window.history.state as { nowPlaying?: boolean } | null)?.nowPlaying) {
      window.history.pushState({ ...(window.history.state ?? {}), nowPlaying: true }, "");
    }
    const onPop = () => {
      if (!(window.history.state as { nowPlaying?: boolean } | null)?.nowPlaying) playerOpen.value = false;
    };
    window.addEventListener("popstate", onPop);
    panel.current?.focus();
    // Escape closes (unless a sheet inside is handling it).
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) closeNowPlaying();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Nothing loaded any more (e.g. the player was closed): leave the view.
  useEffect(() => {
    if (open && !p) playerOpen.value = false;
  }, [open, p]);

  if (!open || !p) return null;
  const chapter = currentChapter.value;

  return (
    <div
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Now playing: ${p.title}`}
      class="fixed inset-0 z-50 isolate overflow-y-auto bg-canvas outline-none"
      style={paletteStyle(palette)}
    >
      <AuraBackground intensity={0.28} />
      <div class="mx-auto flex min-h-full max-w-6xl flex-col px-[var(--margin)] pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))]">
        {/* Header */}
        <div class="flex items-center justify-between">
          <button type="button" class="btn-icon -ml-2" onClick={closeNowPlaying} aria-label="Close player">
            <Icon name="keyboardArrowDown" size={30} />
          </button>
          <span class="label-sm gradient-text">Now playing</span>
          <a
            href={itemHref(p.itemId)}
            class="btn-icon -mr-2"
            onClick={() => (playerOpen.value = false)}
            aria-label={p.episodeId ? "Open show" : "Open book"}
          >
            <Icon name="openInNew" size={22} />
          </a>
        </div>

        <div class="grid flex-1 items-center gap-8 py-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-16">
          {/* Cover with its glow */}
          <div class="mx-auto w-full max-w-[min(26rem,70vw)] lg:max-w-[32rem]">
            <Cover
              url={p.coverUrl}
              title={p.title}
              eager
              fallbackText="text-2xl"
              class="rounded-card [box-shadow:0_0_90px_10px_color-mix(in_srgb,var(--accent-a)_30%,transparent)]"
            />
          </div>

          {/* Controls */}
          <div class="flex min-w-0 flex-col">
            <div class="text-center lg:text-left">
              <h2 class="text-2xl font-semibold leading-tight md:text-[2rem] md:leading-10">{p.title}</h2>
              <p class="mt-2 text-lg text-dim">{p.subtitle}</p>
              {chapter && <p class="label-sm mt-2 text-dim">{chapter.title}</p>}
            </div>

            <Scrubber />

            {playerError.value && (
              <p role="alert" class="mt-3 flex items-center justify-center gap-2 text-sm text-error">
                <Icon name="error" size={18} /> {playerError.value}
              </p>
            )}

            <Transport palette={palette} />

            <div class="mt-6 flex flex-wrap justify-center gap-3 lg:justify-start">
              <button type="button" class="btn-ghost" onClick={() => setSheet("speed")} aria-label="Playback speed">
                <Icon name="speed" size={20} /> {rate.value.toFixed(2)}x
              </button>
              <SleepButton onClick={() => setSheet("sleep")} />
              {p.chapters.length > 1 && (
                <button type="button" class="btn-ghost lg:hidden" onClick={() => setSheet("chapters")}>
                  <Icon name="formatListBulleted" size={20} /> Chapters
                </button>
              )}
            </div>

            {/* Wide screens show the chapter list inline. */}
            {p.chapters.length > 1 && (
              <div class="card mt-8 hidden max-h-[40vh] overflow-y-auto rounded-panel p-2 lg:block">
                <ChapterList chapters={p.chapters} onPick={() => undefined} />
              </div>
            )}
          </div>
        </div>
      </div>

      <SpeedSheet open={sheet === "speed"} onClose={() => setSheet(null)} />
      <SleepSheet open={sheet === "sleep"} onClose={() => setSheet(null)} />
      <Sheet open={sheet === "chapters"} onClose={() => setSheet(null)} title="Chapters">
        <ChapterList chapters={p.chapters} onPick={() => setSheet(null)} />
      </Sheet>
    </div>
  );
}

// ─── Scrubber ───────────────────────────────────────────────────────────────

const SCOPE_KEY = "auraweb.scrubScope";

/**
 * Position slider. With chapters it covers the current chapter (like Aura);
 * tap the label underneath to switch to the whole book.
 */
function Scrubber() {
  const p = current.value!;
  const [scope, setScope] = useState<"chapter" | "book">(() =>
    localStorage.getItem(SCOPE_KEY) === "book" ? "book" : "chapter",
  );
  // While dragging: the value under the finger, and the range frozen at drag start.
  const [drag, setDrag] = useState<{ value: number; start: number; end: number } | null>(null);
  const chapter = currentChapter.value;
  const byChapter = scope === "chapter" && chapter !== null && p.chapters.length > 1;
  const start = drag?.start ?? (byChapter ? chapter.start : 0);
  const end = drag?.end ?? (byChapter ? chapter.end : p.duration);
  const length = Math.max(0.001, end - start);
  const value = drag?.value ?? position.value;
  const within = Math.min(Math.max(0, value - start), length);

  const switchScope = () => {
    const next = scope === "chapter" ? "book" : "chapter";
    setScope(next);
    localStorage.setItem(SCOPE_KEY, next);
  };

  return (
    <div class="mt-8">
      <input
        type="range"
        class="scrubber"
        min={0}
        max={length}
        step={1}
        value={within}
        style={{ "--fill": `${(within / length) * 100}%` }}
        aria-label={byChapter ? "Position in chapter" : "Position in book"}
        aria-valuetext={`${formatClock(within)} of ${formatClock(length)}`}
        onInput={(event) => {
          const v = Number(event.currentTarget.value);
          setDrag((d) => ({ value: (d?.start ?? start) + v, start: d?.start ?? start, end: d?.end ?? end }));
        }}
        onChange={(event) => {
          seek((drag?.start ?? start) + Number(event.currentTarget.value));
          setDrag(null);
        }}
      />
      <div class="mt-1 flex items-center justify-between text-sm tabular-nums tracking-wide text-dim">
        <span>{formatClock(within)}</span>
        {p.chapters.length > 1 ? (
          <button type="button" class="label-sm rounded-full px-3 py-1 hover:bg-silver/10" onClick={switchScope}>
            {byChapter ? `Chapter ${chapterIndex.value + 1} of ${p.chapters.length}` : "Whole book"}
          </button>
        ) : (
          <span class="label-sm">{formatDuration((p.duration - value) / rate.value)} left</span>
        )}
        <span>{formatClock(-(length - within))}</span>
      </div>
    </div>
  );
}

// ─── Transport ──────────────────────────────────────────────────────────────

/** Previous chapter, back 10, play/pause, forward 30, next chapter. */
function Transport({ palette }: { palette: Palette }) {
  return (
    <div class="mt-6 flex items-center justify-center gap-2 sm:gap-5 lg:justify-start">
      <button type="button" class="btn-icon size-12" onClick={previousChapter}>
        <Icon name="skipPrevious" size={32} label="Previous chapter" />
      </button>
      <button type="button" class="btn-icon size-12" onClick={() => skip(-SKIP_BACK)}>
        <Icon name="replay10" size={32} label={`Back ${SKIP_BACK} seconds`} />
      </button>
      <button
        type="button"
        class="grid size-20 place-items-center rounded-full border-[0.5px] border-silver/20 bg-surface-mid transition-transform duration-150 ease-[var(--ease-liquid)] active:scale-95 sm:size-24"
        style={{ boxShadow: `0 0 36px 4px color-mix(in srgb, ${palette[0]} 35%, transparent)` }}
        onClick={() => (playerError.value ? void resume() : toggle())}
      >
        <PlayPauseIcon size={44} />
      </button>
      <button type="button" class="btn-icon size-12" onClick={() => skip(SKIP_FORWARD)}>
        <Icon name="forward30" size={32} label={`Forward ${SKIP_FORWARD} seconds`} />
      </button>
      <button type="button" class="btn-icon size-12" onClick={nextChapter}>
        <Icon name="skipNext" size={32} label="Next chapter" />
      </button>
    </div>
  );
}

// ─── Chapters ───────────────────────────────────────────────────────────────

/** Every chapter with its length; the current one is highlighted and scrolled into view. */
function ChapterList({ chapters, onPick }: { chapters: Chapter[]; onPick: () => void }) {
  const currentIndex = chapterIndex.value;
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  }, []);

  return (
    <ol ref={list} class="flex flex-col">
      {chapters.map((chapter, i) => {
        const active = i === currentIndex;
        return (
          <li key={chapter.index}>
            <button
              type="button"
              aria-current={active}
              class={`flex w-full items-center gap-4 rounded-[1rem] px-3 py-3 text-left transition-colors hover:bg-silver/5 ${active ? "bg-[color-mix(in_srgb,var(--accent-a)_12%,transparent)]" : ""}`}
              onClick={() => {
                seek(chapter.start);
                void resume();
                onPick();
              }}
            >
              <span
                class={`w-8 shrink-0 text-right text-sm tabular-nums ${active ? "text-[var(--accent-a)]" : "text-outline"}`}
              >
                {i + 1}
              </span>
              <span class={`min-w-0 flex-1 truncate ${active ? "font-medium" : ""}`}>{chapter.title}</span>
              <span class="shrink-0 text-sm tabular-nums text-dim">{formatClock(chapter.end - chapter.start)}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

// ─── Speed ──────────────────────────────────────────────────────────────────

function SpeedSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Playback speed">
      <div class="flex flex-col items-center gap-6 pb-2">
        <p class="headline-lg tabular-nums">{rate.value.toFixed(2)}×</p>
        <input
          type="range"
          class="scrubber"
          min={0.5}
          max={3}
          step={0.05}
          value={rate.value}
          style={{ "--fill": `${((rate.value - 0.5) / 2.5) * 100}%` }}
          aria-label="Playback speed"
          onInput={(event) => setRate(Number(event.currentTarget.value))}
        />
        <div class="flex flex-wrap justify-center gap-2">
          {SPEED_PRESETS.map((preset, i) => (
            <button
              key={preset}
              type="button"
              class="chip"
              style={{ "--chip": i % 2 ? "var(--color-purple)" : "var(--color-cyan)" }}
              aria-pressed={rate.value === preset}
              onClick={() => setRate(preset)}
            >
              {preset}×
            </button>
          ))}
        </div>
      </div>
    </Sheet>
  );
}

// ─── Sleep ──────────────────────────────────────────────────────────────────

/** "Sleep", or the countdown while a timer runs. */
function SleepButton({ onClick }: { onClick: () => void }) {
  const timer = sleepTimer.value;
  const now = useNow(1000, timer.mode === "time");
  const remaining = sleepRemaining(timer, now, position.value, rate.value);
  const label = timer.mode === "off" ? "Sleep" : timer.mode === "chapter" ? "Chapter end" : formatClock(remaining ?? 0);
  return (
    <button type="button" class={`btn-ghost ${timer.mode !== "off" ? "is-active" : ""}`} onClick={onClick}>
      <Icon name="bedtime" size={20} /> <span class="tabular-nums">{label}</span>
    </button>
  );
}

function SleepSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const timer = sleepTimer.value;
  const pick = (action: () => void) => {
    action();
    onClose();
  };
  return (
    <Sheet open={open} onClose={onClose} title="Sleep timer">
      <div class="flex flex-col gap-1 pb-2">
        {SLEEP_PRESETS.map((minutes) => (
          <button
            key={minutes}
            type="button"
            class="flex items-center gap-4 rounded-[1rem] px-3 py-3 text-left hover:bg-silver/5"
            onClick={() => pick(() => setSleepMinutes(minutes))}
          >
            <Icon name="timer" size={22} class="text-dim" />
            {minutes < 60 ? `${minutes} minutes` : minutes === 60 ? "1 hour" : `${minutes / 60} hours`}
          </button>
        ))}
        {(current.value?.chapters.length ?? 0) > 1 && (
          <button
            type="button"
            class="flex items-center gap-4 rounded-[1rem] px-3 py-3 text-left hover:bg-silver/5"
            onClick={() => pick(setSleepAtChapterEnd)}
          >
            <Icon name="formatListBulleted" size={22} class="text-dim" /> End of chapter
          </button>
        )}
        {timer.mode !== "off" && (
          <button
            type="button"
            class="mt-2 flex items-center gap-4 rounded-[1rem] px-3 py-3 text-left text-pink hover:bg-pink/10"
            onClick={() => pick(cancelSleep)}
          >
            <Icon name="close" size={22} /> Turn off sleep timer
          </button>
        )}
      </div>
    </Sheet>
  );
}

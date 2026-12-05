/**
 * The mini player: a glass bar above the navigation on phones, and a fuller
 * control strip along the bottom on wider screens. Selecting it opens Now
 * Playing.
 */
import { formatClock } from "../lib/format";
import { usePalette, paletteStyle } from "../lib/palette";
import {
  SKIP_BACK,
  SKIP_FORWARD,
  buffering,
  current,
  currentChapter,
  isPlaying,
  playerError,
  playerOpen,
  position,
  rate,
  skip,
  toggle,
} from "../player/player";
import { Cover } from "./cover";
import { Icon } from "./icons";

/** Play/pause button that shows a spinner while buffering. */
export function PlayPauseIcon({ size }: { size: number }) {
  if (buffering.value && isPlaying.value) {
    return <Icon name="progressActivity" size={size} class="animate-spin-slow" label="Loading" />;
  }
  return isPlaying.value ? (
    <Icon name="pause" size={size} label="Pause" />
  ) : (
    <Icon name="play" size={size} label="Play" />
  );
}

/** The persistent player bar. Renders nothing until something is loaded. */
export function MiniPlayer() {
  const p = current.value;
  const palette = usePalette(p?.coverUrl);
  if (!p) return null;
  const fraction = p.duration > 0 ? Math.min(1, position.value / p.duration) : 0;
  const chapter = currentChapter.value;
  const open = () => (playerOpen.value = true);

  return (
    <div class="glass relative overflow-hidden rounded-card" style={paletteStyle(palette)}>
      <div class="flex items-center gap-3 p-2.5 pr-3 md:gap-5 md:p-3 md:pr-5">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-3 text-left md:gap-4"
          onClick={open}
          aria-label={`Open player: ${p.title}`}
        >
          <Cover url={p.coverUrl} title={p.title} class="w-12 rounded-[1rem] md:w-14" fallbackText="text-[0.5rem]" />
          <span class="min-w-0">
            <span class="block truncate font-medium">{p.title}</span>
            <span class="block truncate text-sm tracking-wide text-dim">
              {playerError.value ? <span class="text-error">{playerError.value}</span> : (chapter?.title ?? p.subtitle)}
            </span>
          </span>
        </button>

        {/* Wider screens get skip buttons and the clock. */}
        <span class="hidden text-sm tabular-nums text-dim lg:block">
          {formatClock(position.value)} / {formatClock(p.duration)}
          {rate.value !== 1 && <span class="ml-2 text-cyan">{rate.value}×</span>}
        </span>
        <button type="button" class="btn-icon hidden md:inline-grid" onClick={() => skip(-SKIP_BACK)}>
          <Icon name="replay10" label={`Back ${SKIP_BACK} seconds`} />
        </button>
        <button
          type="button"
          class="btn-icon size-12 bg-surface-high/60 [box-shadow:0_0_18px_color-mix(in_srgb,var(--accent-a)_30%,transparent)]"
          onClick={toggle}
        >
          <PlayPauseIcon size={30} />
        </button>
        <button type="button" class="btn-icon hidden md:inline-grid" onClick={() => skip(SKIP_FORWARD)}>
          <Icon name="forward30" label={`Forward ${SKIP_FORWARD} seconds`} />
        </button>
      </div>
      <div class="absolute inset-x-5 bottom-0 h-[3px] rounded-full bg-silver/10" aria-hidden="true">
        <div
          class="h-full rounded-full"
          style={{
            width: `${fraction * 100}%`,
            background: "linear-gradient(90deg, var(--accent-a), var(--accent-b))",
          }}
        />
      </div>
    </div>
  );
}

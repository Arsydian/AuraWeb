/**
 * Library tiles and shelves: cover cards for grids, the large "Continue
 * Listening" card, horizontal shelves and the responsive cover grid.
 */
import type { ComponentChildren } from "preact";
import type { ItemDetail, ItemSummary } from "../../shared/schemas";
import { api, errorMessage } from "../lib/api";
import { joinNames, timeLeft } from "../lib/format";
import { showToast } from "../lib/toast";
import { playBook } from "../player/player";
import { Cover } from "./cover";
import { Icon } from "./icons";

/** Link to an item's page. */
export function itemHref(id: string): string {
  return `/item/${encodeURIComponent(id)}`;
}

interface ItemCardProps {
  item: ItemSummary;
  /** Badge in the cover's corner, e.g. "#3" in a series. */
  badge?: string | null;
  /** Load the cover right away (first row of a page). */
  eager?: boolean;
}

/** Cover, title and author; links to the book or show. */
export function ItemCard({ item, badge, eager }: ItemCardProps) {
  const progress = item.progress;
  const subtitle =
    item.mediaType === "podcast"
      ? joinNames(item.authors) || `${item.episodeCount ?? 0} episodes`
      : joinNames(item.authors);
  return (
    <a
      href={itemHref(item.id)}
      class="group block min-w-0"
      aria-label={`${item.title}${subtitle ? `, ${subtitle}` : ""}`}
    >
      <div class="relative">
        <Cover
          url={item.coverUrl}
          title={item.title}
          eager={eager}
          class="rounded-[1.5rem] transition-transform duration-300 ease-[var(--ease-settle)] group-hover:scale-[1.03]"
        />
        {badge && (
          <span class="label-sm glass absolute left-2 top-2 rounded-full px-2.5 py-1 normal-case">{badge}</span>
        )}
        {progress?.isFinished && (
          <span
            class="absolute right-2 top-2 grid size-7 place-items-center rounded-full bg-canvas/70 text-cyan"
            title="Finished"
          >
            <Icon name="checkCircle" size={22} label="Finished" />
          </span>
        )}
        {progress && !progress.isFinished && (
          <div class="progress-line absolute inset-x-[8%] bottom-3 h-[5px]" aria-hidden="true">
            <span style={{ width: `${Math.max(3, progress.progress * 100)}%` }} />
          </div>
        )}
        {item.status === "unsupported" && (
          <span class="label-sm absolute inset-x-2 bottom-2 rounded-full bg-error-container/80 px-2 py-1 text-center normal-case text-silver">
            Can't play
          </span>
        )}
      </div>
      <p class="mt-3 truncate font-medium">{item.title}</p>
      {subtitle && <p class="truncate text-sm tracking-wide text-dim">{subtitle}</p>}
    </a>
  );
}

/** Responsive cover grid: 2 columns on phones, growing with the window. */
export function ItemGrid({ items, badges }: { items: ItemSummary[]; badges?: (item: ItemSummary) => string | null }) {
  return (
    <div class="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-4 gap-y-7 md:grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] md:gap-x-6">
      {items.map((item, i) => (
        <ItemCard key={item.id} item={item} badge={badges?.(item)} eager={i < 8} />
      ))}
    </div>
  );
}

/** A horizontally scrolling row (shelf) that bleeds to the screen edges on phones. */
export function Shelf({ children, label }: { children: ComponentChildren; label: string }) {
  return (
    <div
      role="list"
      aria-label={label}
      class="no-scrollbar -mx-[var(--margin)] flex snap-x snap-mandatory gap-4 overflow-x-auto scroll-px-[var(--margin)] px-[var(--margin)] pb-2 md:gap-6"
    >
      {children}
    </div>
  );
}

/** A cover card sized for shelves. */
export function ShelfItem({ item }: { item: ItemSummary }) {
  return (
    <div role="listitem" class="w-36 shrink-0 snap-start md:w-44">
      <ItemCard item={item} />
    </div>
  );
}

/** Start playing a book straight from a card, loading its details first. */
async function quickPlay(id: string): Promise<void> {
  try {
    playBook(await api<ItemDetail>(`/items/${encodeURIComponent(id)}`));
  } catch (err) {
    showToast(errorMessage(err), "error");
  }
}

/**
 * The large glass "Continue Listening" card: label, title, author, progress
 * and cover, with a play button that resumes right away.
 */
export function ContinueCard({ item }: { item: ItemSummary }) {
  const progress = item.progress;
  return (
    <div role="listitem" class="relative w-[min(85vw,30rem)] shrink-0 snap-start">
      <a
        href={itemHref(item.id)}
        class="card flex h-full gap-5 rounded-card p-6 transition-colors hover:bg-surface md:p-7"
      >
        <div class="flex min-w-0 flex-1 flex-col">
          <span class="label-sm w-fit rounded-full border border-cyan/40 bg-cyan/10 px-3 py-1.5 text-cyan">
            Continue listening
          </span>
          <p class="mt-4 line-clamp-2 text-xl font-semibold leading-tight md:text-2xl">{item.title}</p>
          <p class="mt-2 truncate text-dim">{joinNames(item.authors)}</p>
          <div class="mt-auto pt-5">
            <div class="progress-line" aria-hidden="true">
              <span style={{ width: `${Math.max(2, (progress?.progress ?? 0) * 100)}%` }} />
            </div>
            <p class="mt-2 text-xs tracking-wide text-dim">{timeLeft(progress, item.duration)}</p>
          </div>
        </div>
        <Cover url={item.coverUrl} title={item.title} class="w-28 self-center rounded-[1.25rem] md:w-32" />
      </a>
      <button
        type="button"
        class="btn-glow absolute bottom-5 right-5 size-12 min-h-0 p-0"
        onClick={() => void quickPlay(item.id)}
        aria-label={`Resume ${item.title}`}
      >
        <Icon name="play" size={26} />
      </button>
    </div>
  );
}

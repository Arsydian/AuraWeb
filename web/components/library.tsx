/**
 * Library pieces shared by several pages: the header with the Audiobooks /
 * Podcasts switcher, the sortable, filterable, endlessly-scrolling grid, and
 * podcast episode rows.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import type { Episode, EpisodeWithShow, ItemList, ItemSummary } from "../../shared/schemas";
import { api, query } from "../lib/api";
import { formatDate, formatDuration } from "../lib/format";
import { useResource } from "../lib/resource";
import { me } from "../lib/session";
import { current, isPlaying, playEpisode, toggle } from "../player/player";
import { Cover } from "./cover";
import { Icon } from "./icons";
import { ItemGrid, itemHref } from "./item-card";
import { Avatar, Chip, ErrorState, Spinner } from "./ui";

// ─── Header ─────────────────────────────────────────────────────────────────

/** "Aura" wordmark, library switcher and the account avatar. */
export function LibraryHeader({ active }: { active: "books" | "podcasts" }) {
  const user = me.value?.user;
  const tab = (key: "books" | "podcasts", href: string, label: string, icon: "menuBook" | "podcasts") => (
    <a
      href={href}
      aria-current={active === key ? "page" : undefined}
      class={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium tracking-wide transition-colors ${
        active === key ? "bg-surface-high text-silver" : "text-dim hover:text-silver"
      }`}
    >
      <Icon name={icon} size={20} class={active === key ? "text-cyan" : ""} />
      {label}
    </a>
  );
  return (
    <header class="mb-10 flex flex-wrap items-center justify-between gap-4">
      <h1 class="gradient-text text-[2.5rem] font-bold leading-none tracking-tight md:text-5xl">Aura</h1>
      <div class="flex items-center gap-3">
        <nav aria-label="Library" class="glass flex rounded-full p-1">
          {tab("books", "/", "Audiobooks", "menuBook")}
          {tab("podcasts", "/podcasts", "Podcasts", "podcasts")}
        </nav>
        {user && (
          <a href="/settings" aria-label="Account and settings" class="rounded-full">
            <Avatar name={user.name ?? user.email} size={44} />
          </a>
        )}
      </div>
    </header>
  );
}

// ─── Browse grid ────────────────────────────────────────────────────────────

type Library = "books" | "podcasts";
type Sort = "title" | "author" | "added" | "duration" | "recent";
type Status = "in-progress" | "not-started" | "finished";

const SORTS: Record<Library, Array<{ value: Sort; label: string }>> = {
  books: [
    { value: "title", label: "Title" },
    { value: "author", label: "Author" },
    { value: "added", label: "Recently added" },
    { value: "recent", label: "Recently played" },
    { value: "duration", label: "Length" },
  ],
  podcasts: [
    { value: "recent", label: "Latest episode" },
    { value: "title", label: "Title" },
    { value: "added", label: "Recently added" },
  ],
};

const STATUSES: Array<{ value: Status | null; label: string }> = [
  { value: null, label: "All" },
  { value: "in-progress", label: "In progress" },
  { value: "not-started", label: "Not started" },
  { value: "finished", label: "Finished" },
];

interface BrowseProps {
  library: Library;
  /** Fixed filters for this grid (e.g. one genre). */
  genre?: string;
  author?: string;
  narrator?: string;
  series?: string;
  /** Sort when the URL doesn't say. */
  defaultSort?: Sort;
  /** Show the status filter chips (books only). */
  showStatus?: boolean;
}

/**
 * The library as a cover grid. Sort and status live in the URL (?sort=,
 * ?status=), so Back returns to the same view. More items load as you near
 * the end.
 */
export function BrowseGrid({ library, genre, author, narrator, series, defaultSort, showStatus = true }: BrowseProps) {
  const location = useLocation();
  const sort = (location.query.sort as Sort | undefined) ?? defaultSort ?? (library === "books" ? "title" : "recent");
  const status = library === "books" ? ((location.query.status as Status | undefined) ?? null) : null;
  const base = `/items${query({ library, sort, status, genre, author, narrator, series, limit: 60 })}`;
  const first = useResource<ItemList>(base);

  // Later pages, appended below the first; reset when the query changes.
  const [more, setMore] = useState<ItemSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  useEffect(() => {
    setMore([]);
    setCursor(first.data?.nextCursor ?? null);
    setMoreError(null);
  }, [base, first.data]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api<ItemList>(`${base}&cursor=${encodeURIComponent(cursor)}`);
      setMore((m) => [...m, ...page.items]);
      setCursor(page.nextCursor);
    } catch (err) {
      setMoreError(err);
    } finally {
      setLoadingMore(false);
    }
  };

  // Load the next page when the sentinel below the grid comes into view.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void loadMore(), {
      rootMargin: "800px",
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  /** Change one query parameter without adding a history entry. */
  const setParam = (key: string, value: string | null) => {
    const params = new URLSearchParams(location.query as Record<string, string>);
    if (value === null) params.delete(key);
    else params.set(key, value);
    const qs = params.toString();
    location.route(`${location.path}${qs ? `?${qs}` : ""}`, true);
  };

  const items = [...(first.data?.items ?? []), ...more];

  return (
    <div>
      <div class="mb-6 flex flex-wrap items-center justify-between gap-3">
        {showStatus && library === "books" ? (
          <div class="no-scrollbar -mx-1 flex gap-2 overflow-x-auto px-1">
            {STATUSES.map((s, i) => (
              <Chip key={s.label} index={i} pressed={status === s.value} onClick={() => setParam("status", s.value)}>
                {s.label}
              </Chip>
            ))}
          </div>
        ) : (
          <span />
        )}
        <div class="flex items-center gap-3">
          {first.data && (
            <span class="text-sm text-dim">
              {first.data.total}{" "}
              {library === "books"
                ? first.data.total === 1
                  ? "book"
                  : "books"
                : first.data.total === 1
                  ? "show"
                  : "shows"}
            </span>
          )}
          <label class="sr-only" for="sort">
            Sort by
          </label>
          <select id="sort" class="select-pill" value={sort} onChange={(e) => setParam("sort", e.currentTarget.value)}>
            {SORTS[library].map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {first.loading && <GridSkeleton />}
      {first.error && !first.data ? <ErrorState error={first.error} onRetry={first.reload} /> : null}
      {first.data && items.length === 0 && (
        <p class="py-12 text-center text-dim">Nothing here{status ? " with this filter" : " yet"}.</p>
      )}
      {items.length > 0 && <ItemGrid items={items} />}

      <div ref={sentinel} class="flex justify-center py-8">
        {loadingMore && <Spinner />}
        {moreError !== null && !loadingMore && (
          <button type="button" class="btn-ghost" onClick={() => void loadMore()}>
            Couldn't load more. Try again
          </button>
        )}
      </div>
    </div>
  );
}

/** Placeholder tiles while the first page loads. */
export function GridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <div
      class="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-4 gap-y-7 md:grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] md:gap-x-6"
      aria-hidden="true"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i}>
          <div class="skeleton aspect-square rounded-[1.5rem]" />
          <div class="skeleton mt-3 h-4 w-3/4 rounded-full" />
          <div class="skeleton mt-2 h-3 w-1/2 rounded-full" />
        </div>
      ))}
    </div>
  );
}

// ─── Episodes ───────────────────────────────────────────────────────────────

/** What a not-yet-playable episode is doing. */
const EPISODE_STATUS: Record<Episode["status"], string> = {
  available: "Not downloaded",
  queued: "Queued",
  downloading: "Downloading…",
  downloaded: "",
  failed: "Download failed",
};

interface EpisodeRowProps {
  episode: Episode | EpisodeWithShow;
  /** The show, for playing and for the cover/title when listing across shows. */
  show: { id: string; title: string; coverUrl: string | null };
  /** Show the show's cover and name (home lists); off on the show's own page. */
  withShow?: boolean;
  onMore?: () => void;
  /** Offer a download button in place of play when the episode isn't downloaded yet. */
  onDownload?: () => void;
}

/** True while an episode waits for or is in its download. */
export function isFetching(episode: Pick<Episode, "status" | "audioUrl">): boolean {
  return episode.audioUrl === null && (episode.status === "queued" || episode.status === "downloading");
}

/**
 * One episode: title, date, length, progress and a play button. Episodes not
 * downloaded yet show Download instead (when allowed), or a spinner while
 * the download runs.
 */
export function EpisodeRow({ episode, show, withShow, onMore, onDownload }: EpisodeRowProps) {
  const key = `${show.id}:${episode.id}`;
  const isCurrent = current.value?.key === key;
  const progress = episode.progress;
  const playable = episode.audioUrl !== null;
  const meta = [
    episode.pubDate ? formatDate(episode.pubDate) : null,
    episode.duration > 0 ? formatDuration(episode.duration) : null,
    progress?.isFinished
      ? "Played"
      : progress
        ? `${formatDuration(Math.max(0, episode.duration - progress.position))} left`
        : null,
  ].filter(Boolean);

  return (
    <div class="card flex items-center gap-4 rounded-panel p-3 pr-4">
      {withShow && (
        <a href={itemHref(show.id)} class="shrink-0" aria-label={show.title}>
          <Cover url={show.coverUrl} title={show.title} class="w-16 rounded-[1rem]" fallbackText="text-[0.55rem]" />
        </a>
      )}
      <div class="min-w-0 flex-1">
        {withShow && <p class="label-sm truncate text-dim">{show.title}</p>}
        <p class={`line-clamp-2 font-medium leading-snug ${progress?.isFinished ? "text-dim" : ""}`}>{episode.title}</p>
        {/* Wraps rather than truncates: on a phone the download status would be cut off. */}
        <p class="mt-1 text-sm text-dim">
          {meta.join(" · ")}
          {!playable && EPISODE_STATUS[episode.status] && (
            <span class={`whitespace-nowrap ${episode.status === "failed" ? "text-error" : ""}`}>
              {meta.length > 0 ? " · " : ""}
              {EPISODE_STATUS[episode.status]}
            </span>
          )}
        </p>
        {!playable && episode.status === "failed" && episode.error && (
          <p class="mt-1 line-clamp-2 text-xs text-error">{episode.error}</p>
        )}
        {progress && !progress.isFinished && (
          <div class="progress-line mt-2 max-w-xs" aria-hidden="true">
            <span style={{ width: `${Math.max(3, progress.progress * 100)}%` }} />
          </div>
        )}
      </div>
      {onMore && (
        <button type="button" class="btn-icon" onClick={onMore} aria-label={`More for ${episode.title}`}>
          <Icon name="moreVert" />
        </button>
      )}
      {isFetching(episode) ? (
        <span class="grid size-12 shrink-0 place-items-center rounded-full bg-surface-high text-cyan">
          <Icon name="progressActivity" size={24} class="animate-spin-slow" label={EPISODE_STATUS[episode.status]} />
        </span>
      ) : !playable && onDownload ? (
        <button
          type="button"
          class="btn-ghost size-12 min-h-0 shrink-0 p-0"
          onClick={onDownload}
          aria-label={`${episode.status === "failed" ? "Retry download of" : "Download"} ${episode.title}`}
          title={episode.status === "failed" ? "Retry download" : "Download"}
        >
          <Icon name={episode.status === "failed" ? "refresh" : "download"} size={24} />
        </button>
      ) : (
        <button
          type="button"
          class="btn-glow size-12 min-h-0 shrink-0 p-0"
          disabled={!playable}
          onClick={() => (isCurrent ? toggle() : playEpisode(show, episode))}
          aria-label={isCurrent && isPlaying.value ? `Pause ${episode.title}` : `Play ${episode.title}`}
        >
          <Icon name={isCurrent && isPlaying.value ? "pause" : "play"} size={26} />
        </button>
      )}
    </div>
  );
}

/**
 * /item/:id: a book or a podcast.
 *
 * Books, like Aura's book screen: cover with its glow, title, series line,
 * authors, narrators, length and progress, Play/Resume, genres, description,
 * chapters, details and files.
 *
 * Podcasts: the show, its feed, and its episodes, newest first.
 */
import { useState } from "preact/hooks";
import { useLocation, useRoute } from "preact-iso";
import type { Episode, ItemDetail, Progress } from "../../shared/schemas";
import { Cover } from "../components/cover";
import { Icon, type IconName } from "../components/icons";
import { EpisodeRow, isFetching } from "../components/library";
import {
  checkNow,
  downloadEpisode,
  type EpisodeFilter,
  FeedSettingsSheet,
  filterEpisodes,
  keepLabel,
  refreshShow,
  usePollWhile,
} from "../components/podcast";
import { Confirm, Sheet } from "../components/sheet";
import { AuraBackground, BackButton, Chip, ErrorState, Page, PageLoading } from "../components/ui";
import { API, api, errorMessage } from "../lib/api";
import {
  formatBytes,
  formatClock,
  formatDate,
  formatDuration,
  formatRelative,
  joinNames,
  progressLabel,
  seriesLabel,
} from "../lib/format";
import { paletteStyle, usePalette } from "../lib/palette";
import { invalidate, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { plainText } from "../lib/text";
import { showToast } from "../lib/toast";
import { chapterIndex, current, isPlaying, playBook, playerOpen, playEpisode, toggle } from "../player/player";

/** Route component: loads the item and shows the book or podcast layout. */
export function ItemPage() {
  const { params } = useRoute();
  const path = `/items/${encodeURIComponent(params.id!)}`;
  const item = useResource<ItemDetail>(path);
  const palette = usePalette(item.data?.coverUrl);

  if (item.error && !item.data) {
    return (
      <Page>
        <BackButton />
        <ErrorState error={item.error} onRetry={item.reload} />
      </Page>
    );
  }
  if (!item.data) return <PageLoading />;

  return (
    <div class="relative isolate" style={paletteStyle(palette)}>
      {/* Glow behind the top of the page only. */}
      <div class="absolute inset-x-0 top-0 -z-10 h-[38rem] overflow-hidden">
        <AuraBackground intensity={0.22} />
        <div class="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-b from-transparent to-canvas" />
      </div>
      {item.data.mediaType === "podcast" ? <PodcastView show={item.data} /> : <BookView book={item.data} />}
    </div>
  );
}

// ─── Progress actions ───────────────────────────────────────────────────────

/** Mark a book or episode as finished. */
async function markFinished(itemId: string, episodeId: string | null, duration: number): Promise<void> {
  const path = episodeId ? `/progress/${itemId}/episodes/${episodeId}` : `/progress/${itemId}`;
  await api<Progress>(path, {
    method: "PUT",
    json: { position: duration, duration, isFinished: true, clientUpdatedAt: Date.now() },
  });
}

/** Forget progress (back to "not started"). */
async function clearProgress(itemId: string, episodeId: string | null): Promise<void> {
  const path = episodeId ? `/progress/${itemId}/episodes/${episodeId}` : `/progress/${itemId}`;
  await api(path, { method: "DELETE" });
}

/** Run a progress action, refresh what shows it, and say what happened. */
async function progressAction(itemId: string, action: () => Promise<void>, done: string): Promise<void> {
  try {
    await action();
    invalidate(`/items/${itemId}`, "/home", "/items?", "/me/stats", "/series/", "/people/");
    showToast(done);
  } catch (err) {
    showToast(errorMessage(err), "error");
  }
}

// ─── Book ───────────────────────────────────────────────────────────────────

export function BookView({ book }: { book: ItemDetail }) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const isCurrent = current.value?.key === book.id;
  const progress = book.progress;
  const series = book.series[0];
  const playable = book.status === "ready" && book.tracks.length > 0;
  const canDownload = can("book.download") && book.tracks.length > 0;
  const downloadHref = `${API}/items/${encodeURIComponent(book.id)}/download`;
  const status = progressLabel(progress);
  const description = book.description ? plainText(book.description) : "";

  const playLabel =
    isCurrent && isPlaying.value
      ? "Pause"
      : progress && !progress.isFinished
        ? "Resume"
        : progress?.isFinished
          ? "Listen again"
          : "Play";
  const onPlay = () => {
    if (isCurrent) {
      toggle();
      return;
    }
    playBook(book);
    // Phones go straight to Now Playing, as in Aura; wide screens keep the page
    // and play from the bar at the bottom.
    if (!window.matchMedia("(min-width: 1024px)").matches) playerOpen.value = true;
  };

  return (
    <Page>
      <div class="mb-4 flex items-center justify-between">
        <BackButton />
        <button type="button" class="btn-icon -mr-2" onClick={() => setMoreOpen(true)} aria-label="More actions">
          <Icon name="moreVert" />
        </button>
      </div>

      <div class="grid gap-8 md:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] md:gap-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <div class="mx-auto w-full max-w-[20rem] md:max-w-none">
          <Cover
            url={book.coverUrl}
            title={book.title}
            eager
            fallbackText="text-2xl"
            class="rounded-card [box-shadow:0_0_80px_6px_color-mix(in_srgb,var(--accent-a)_22%,transparent)]"
          />
        </div>

        <div class="min-w-0">
          <h1 class="headline-xl">{book.title}</h1>
          {(book.subtitle || series) && (
            <p class="mt-2 text-lg text-dim">{book.subtitle ?? (series ? seriesLabel(series) : "")}</p>
          )}

          {book.authors.length > 0 && (
            <p class="mt-4 text-xl">
              {book.authors.map((a, i) => (
                <span key={a.id}>
                  {i > 0 && <span class="text-dim">, </span>}
                  <a href={`/person/${a.id}`} class="text-cyan hover:underline">
                    {a.name}
                  </a>
                </span>
              ))}
            </p>
          )}
          {book.narrators.length > 0 && (
            <p class="mt-2 text-sm tracking-wide text-dim">
              Narrated by{" "}
              {book.narrators.map((n, i) => (
                <span key={n.id}>
                  {i > 0 && ", "}
                  <a href={`/person/${n.id}`} class="hover:text-silver hover:underline">
                    {n.name}
                  </a>
                </span>
              ))}
            </p>
          )}
          {book.translators.length > 0 && (
            <p class="mt-1 text-sm tracking-wide text-dim">Translated by {joinNames(book.translators)}</p>
          )}
          {book.series.map((s) => (
            <a key={s.id} href={`/series/${s.id}`} class="mt-3 flex w-fit items-center gap-2 text-cyan hover:underline">
              <Icon name="collectionsBookmark" size={20} />
              {s.name}
              {s.sequence && ` · Book ${s.sequence}`}
              <Icon name="chevronRight" size={20} />
            </a>
          ))}

          <p class="mt-4 text-sm tracking-wide text-dim">
            {[
              formatDuration(book.duration),
              status,
              book.listenedSeconds > 60 ? `you've listened ${formatDuration(book.listenedSeconds)}` : null,
            ]
              .filter(Boolean)
              .join(" • ")}
          </p>
          {progress && !progress.isFinished && (
            <div class="progress-line mt-3 max-w-md" aria-hidden="true">
              <span style={{ width: `${Math.max(2, progress.progress * 100)}%` }} />
            </div>
          )}

          {playable ? (
            <div class="mt-7 flex flex-wrap items-center gap-3">
              <button type="button" class="btn-glow w-full text-base md:w-auto md:min-w-64" onClick={onPlay}>
                <Icon name={isCurrent && isPlaying.value ? "pause" : "play"} size={24} />
                {playLabel}
              </button>
              {canDownload && (
                <a href={downloadHref} download class="btn-ghost w-full text-base md:w-auto">
                  <Icon name="download" size={22} />
                  Download
                </a>
              )}
            </div>
          ) : (
            <>
              <p class="mt-7 flex items-start gap-3 rounded-panel border border-error/30 bg-error-container/20 p-4 text-sm">
                <Icon name="error" size={20} class="mt-0.5 text-error" />
                <span>{book.statusDetail ?? "This book's files can't be played."}</span>
              </p>
              {canDownload && (
                <a href={downloadHref} download class="btn-ghost mt-4 w-full text-base md:w-auto">
                  <Icon name="download" size={22} />
                  Download
                </a>
              )}
            </>
          )}

          {book.genres.length > 0 && (
            <div class="mt-7 flex flex-wrap gap-2">
              {book.genres.map((g, i) => (
                <Chip key={g} index={i} href={`/browse?genre=${encodeURIComponent(g)}`}>
                  {g}
                </Chip>
              ))}
            </div>
          )}

          {description && <Description text={description} />}
        </div>
      </div>

      {book.chapters.length > 0 && <Chapters book={book} />}
      <Details book={book} />

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title={book.title}>
        <div class="flex flex-col gap-1 pb-2">
          {canDownload && (
            <SheetAction
              icon="download"
              label="Download book"
              href={downloadHref}
              download
              onClick={() => setMoreOpen(false)}
            />
          )}
          {!progress?.isFinished && (
            <SheetAction
              icon="doneAll"
              label="Mark as finished"
              onClick={() => {
                setMoreOpen(false);
                void progressAction(book.id, () => markFinished(book.id, null, book.duration), "Marked as finished");
              }}
            />
          )}
          {progress && (
            <SheetAction
              icon="history"
              label="Mark as not started"
              onClick={() => {
                setMoreOpen(false);
                void progressAction(book.id, () => clearProgress(book.id, null), "Progress cleared");
              }}
            />
          )}
          {can("metadata.edit") && <SheetAction icon="edit" label="Edit details" href={`/item/${book.id}/edit`} />}
          {can("delete") && (
            <SheetAction
              icon="delete"
              label="Delete book"
              onClick={() => {
                setMoreOpen(false);
                setDeleting(true);
              }}
            />
          )}
        </div>
      </Sheet>
      <DeleteItem item={book} open={deleting} onClose={() => setDeleting(false)} />
    </Page>
  );
}

/** One option in an actions sheet (a button, or a link with `href`). */
function SheetAction(props: {
  icon: IconName;
  label: string;
  onClick?: () => void;
  href?: string;
  download?: boolean;
}) {
  const cls = "flex items-center gap-4 rounded-[1rem] px-3 py-3 text-left hover:bg-silver/5";
  const inner = (
    <>
      <Icon name={props.icon} size={22} class="text-dim" /> {props.label}
    </>
  );
  return props.href ? (
    <a href={props.href} download={props.download} onClick={props.onClick} class={cls}>
      {inner}
    </a>
  ) : (
    <button type="button" class={cls} onClick={props.onClick}>
      {inner}
    </button>
  );
}

/** Description with "More" for long text. */
function Description({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 600;
  return (
    <div class="mt-8">
      <p class={`whitespace-pre-line text-lg leading-8 text-silver/90 ${long && !expanded ? "line-clamp-6" : ""}`}>
        {text}
      </p>
      {long && (
        <button type="button" class="label-md mt-2 text-cyan hover:underline" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Less" : "More"}
        </button>
      )}
    </div>
  );
}

/** Chapter list: the first few, then "Show all". Choosing one plays from there. */
function Chapters({ book }: { book: ItemDetail }) {
  const [all, setAll] = useState(false);
  const isCurrent = current.value?.key === book.id;
  const activeIndex = isCurrent ? chapterIndex.value : -1;
  const shown = all ? book.chapters : book.chapters.slice(0, 8);
  return (
    <section class="mt-14">
      <h2 class="title-md mb-4">
        Chapters <span class="text-base font-normal text-dim">{book.chapters.length}</span>
      </h2>
      <ol class="card rounded-card p-2">
        {shown.map((chapter, i) => {
          const active = i === activeIndex;
          return (
            <li key={chapter.index}>
              <button
                type="button"
                class={`flex w-full items-center gap-4 rounded-[1.25rem] px-4 py-3 text-left hover:bg-silver/5 ${active ? "bg-[color-mix(in_srgb,var(--accent-a)_12%,transparent)]" : ""}`}
                onClick={() => playBook(book, chapter.start)}
                aria-current={active}
              >
                <span
                  class={`w-8 text-right text-sm tabular-nums ${active ? "text-[var(--accent-a)]" : "text-outline"}`}
                >
                  {i + 1}
                </span>
                <span class="min-w-0 flex-1 truncate">{chapter.title}</span>
                <span class="text-sm tabular-nums text-dim">{formatClock(chapter.end - chapter.start)}</span>
              </button>
            </li>
          );
        })}
      </ol>
      {book.chapters.length > 8 && (
        <button type="button" class="btn-ghost mt-4" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${book.chapters.length} chapters`}
        </button>
      )}
    </section>
  );
}

/** Publisher, dates, identifiers, files. */
function Details({ book }: { book: ItemDetail }) {
  const canDownload = can("book.download");
  const rows: Array<[string, string | null]> = [
    ["Publisher", book.publisher],
    ["Published", book.publishedDate ?? book.publishedYear],
    ["Language", book.language],
    ["ISBN", book.isbn],
    ["ASIN", book.asin],
    ["Version", book.abridged ? "Abridged" : null],
    ["Added", formatDate(book.addedAt)],
    ["Size", `${formatBytes(book.size)} in ${book.tracks.length} ${book.tracks.length === 1 ? "file" : "files"}`],
  ];
  return (
    <section class="mt-14">
      <h2 class="title-md mb-4">Details</h2>
      <dl class="grid gap-x-8 gap-y-3 sm:grid-cols-[auto_1fr]">
        {rows
          .filter(([, v]) => v)
          .map(([label, value]) => (
            <div key={label} class="contents">
              <dt class="label-sm pt-0.5 text-dim">{label}</dt>
              <dd class="mb-2 break-words sm:mb-0">{value}</dd>
            </div>
          ))}
        {book.tags.length > 0 && (
          <div class="contents">
            <dt class="label-sm pt-0.5 text-dim">Tags</dt>
            <dd>{book.tags.join(", ")}</dd>
          </div>
        )}
      </dl>
      {book.tracks.length > 0 && (
        <details class="card mt-6 rounded-panel p-4">
          <summary class="cursor-pointer select-none font-medium">Files</summary>
          <ol class="mt-3 flex flex-col gap-2 text-sm">
            {book.tracks.map((t) => (
              <li key={t.id} class="flex items-center gap-4">
                <span class="min-w-0 flex-1 truncate text-dim">{t.filename}</span>
                <span class="tabular-nums text-dim">{formatClock(t.duration)}</span>
                <span class="w-20 text-right tabular-nums text-dim">{formatBytes(t.size)}</span>
                {canDownload && (
                  <a
                    href={`${API}/tracks/${encodeURIComponent(t.id)}/download`}
                    download
                    class="btn-icon -my-1.5 size-8"
                    aria-label={`Download ${t.filename}`}
                    title={`Download ${t.filename}`}
                  >
                    <Icon name="download" size={18} />
                  </a>
                )}
              </li>
            ))}
          </ol>
          {can("library.ingest.view") && <p class="mt-3 break-all text-xs text-outline">{book.folder}</p>}
        </details>
      )}
    </section>
  );
}

// ─── Podcast ────────────────────────────────────────────────────────────────

/** Episodes listed before "Show more"; long-running shows have thousands. */
const EPISODE_PAGE = 50;

function PodcastView({ show }: { show: ItemDetail }) {
  const [selected, setSelected] = useState<Episode | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState(false);
  const [removingAudio, setRemovingAudio] = useState<Episode | null>(null);
  const [filter, setFilter] = useState<EpisodeFilter>("all");
  const [shown, setShown] = useState(EPISODE_PAGE);
  const feed = show.feed ?? null;
  const canManageFeed = feed !== null && can("podcast.subscribe");
  const canDownload = feed !== null && can("podcast.download");
  const canUnsubscribe = feed !== null && can("podcast.unsubscribe");
  const hasActions = can("metadata.edit") || can("delete") || canManageFeed || canUnsubscribe;
  const episodes = show.episodes ?? [];
  const visible = filterEpisodes(episodes, filter);
  const downloadedCount = episodes.filter((e) => e.audioUrl !== null).length;
  const description = show.description ? plainText(show.description) : "";

  // Downloads run in the background; refresh until they've all landed.
  usePollWhile(episodes.some(isFetching), show.id);

  /** Close the More sheet, then do `then` (opening another sheet, say). */
  const closeMore = (then: () => void) => () => {
    setMoreOpen(false);
    then();
  };

  return (
    <Page>
      <div class="mb-4 flex items-center justify-between">
        <BackButton fallback="/podcasts" />
        {hasActions && (
          <button type="button" class="btn-icon -mr-2" onClick={() => setMoreOpen(true)} aria-label="More actions">
            <Icon name="moreVert" />
          </button>
        )}
      </div>
      <div class="grid gap-8 md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:gap-12">
        <div class="mx-auto w-full max-w-[16rem] md:max-w-none">
          <Cover
            url={show.coverUrl}
            title={show.title}
            eager
            fallbackText="text-xl"
            class="rounded-card [box-shadow:0_0_80px_6px_color-mix(in_srgb,var(--accent-a)_22%,transparent)]"
          />
        </div>
        <div class="min-w-0">
          <p class="label-sm flex items-center gap-2 text-cyan">
            <Icon name="podcasts" size={18} /> Podcast
          </p>
          <h1 class="headline-xl mt-2">{show.title}</h1>
          {show.authors.length > 0 && <p class="mt-2 text-lg text-dim">{joinNames(show.authors)}</p>}
          <p class="mt-3 text-sm tracking-wide text-dim">
            {episodes.length} {episodes.length === 1 ? "episode" : "episodes"}
            {feed ? ` • ${downloadedCount} downloaded` : ""}
            {feed?.lastCheckedAt ? ` • feed checked ${formatRelative(feed.lastCheckedAt)}` : ""}
          </p>
          {feed && (
            <p class="mt-1 text-sm text-dim">
              {feed.autoDownload
                ? "New episodes download automatically"
                : "New episodes aren't downloaded automatically"}
              {feed.keepLatest !== null ? ` • ${keepLabel(feed.keepLatest).toLowerCase()}` : ""}
            </p>
          )}
          {feed?.lastError && (
            <p class="mt-2 flex items-center gap-2 text-sm text-error">
              <Icon name="error" size={18} /> {feed.lastError}
            </p>
          )}
          {show.genres.length > 0 && (
            <div class="mt-5 flex flex-wrap gap-2">
              {show.genres.map((g, i) => (
                <Chip key={g} index={i}>
                  {g}
                </Chip>
              ))}
            </div>
          )}
          {description && <Description text={description} />}
        </div>
      </div>

      <section class="mt-14">
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h2 class="title-md">Episodes</h2>
          {/* The filter only matters when some episodes are feed-only. */}
          {feed && downloadedCount < episodes.length && (
            <div class="flex gap-2" role="group" aria-label="Which episodes">
              {(["all", "downloaded"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  class={`chip ${filter === f ? "bg-cyan/15 text-cyan" : "text-dim"}`}
                  aria-pressed={filter === f}
                  onClick={() => {
                    setFilter(f);
                    setShown(EPISODE_PAGE);
                  }}
                >
                  {f === "all" ? `All (${episodes.length})` : `Downloaded (${downloadedCount})`}
                </button>
              ))}
            </div>
          )}
        </div>
        {visible.length === 0 ? (
          <p class="text-dim">{filter === "downloaded" ? "Nothing downloaded yet." : "No episodes yet."}</p>
        ) : (
          <div class="flex flex-col gap-3">
            {visible.slice(0, shown).map((ep) => (
              <EpisodeRow
                key={ep.id}
                episode={ep}
                show={show}
                onMore={() => setSelected(ep)}
                onDownload={canDownload ? () => void downloadEpisode(show.id, ep) : undefined}
              />
            ))}
            {visible.length > shown && (
              <button type="button" class="btn-ghost self-center" onClick={() => setShown(shown + EPISODE_PAGE)}>
                Show more ({visible.length - shown} left)
              </button>
            )}
          </div>
        )}
      </section>

      <Sheet open={selected !== null} onClose={() => setSelected(null)} title={selected?.title ?? ""}>
        {selected && (
          <div class="flex flex-col gap-4 pb-2">
            <p class="text-sm text-dim">
              {[
                selected.pubDate ? formatDate(selected.pubDate) : null,
                selected.duration ? formatDuration(selected.duration) : null,
                selected.size ? formatBytes(selected.size) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {/* A failed download's reason, or "Retrying: …" while the queue tries again. */}
            {selected.error && selected.audioUrl === null && (
              <p class={`flex items-start gap-2 text-sm ${selected.status === "failed" ? "text-error" : "text-dim"}`}>
                <Icon name={selected.status === "failed" ? "error" : "schedule"} size={18} class="mt-0.5 shrink-0" />{" "}
                {selected.error}
              </p>
            )}
            {selected.description && (
              <p class="max-h-72 overflow-y-auto whitespace-pre-line leading-7 text-silver/90">
                {plainText(selected.description)}
              </p>
            )}
            <div class="flex flex-col gap-1">
              {selected.audioUrl && (
                <SheetActionPlay
                  onClick={() => {
                    playEpisode(show, selected);
                    setSelected(null);
                  }}
                />
              )}
              {canDownload && selected.audioUrl === null && !isFetching(selected) && (
                <SheetAction
                  icon={selected.status === "failed" ? "refresh" : "download"}
                  label={selected.status === "failed" ? "Try the download again" : "Download"}
                  onClick={() => {
                    const ep = selected;
                    setSelected(null);
                    void downloadEpisode(show.id, ep);
                  }}
                />
              )}
              {!selected.progress?.isFinished && (
                <SheetAction
                  icon="doneAll"
                  label="Mark as played"
                  onClick={() => {
                    const ep = selected;
                    setSelected(null);
                    void progressAction(show.id, () => markFinished(show.id, ep.id, ep.duration), "Marked as played");
                  }}
                />
              )}
              {selected.progress && (
                <SheetAction
                  icon="history"
                  label="Mark as unplayed"
                  onClick={() => {
                    const ep = selected;
                    setSelected(null);
                    void progressAction(show.id, () => clearProgress(show.id, ep.id), "Marked as unplayed");
                  }}
                />
              )}
              {can("delete") && selected.audioUrl && (
                <SheetAction
                  icon="delete"
                  label={feed ? "Delete download" : "Delete episode"}
                  onClick={() => {
                    setRemovingAudio(selected);
                    setSelected(null);
                  }}
                />
              )}
            </div>
          </div>
        )}
      </Sheet>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title={show.title}>
        <div class="flex flex-col gap-1 pb-2">
          {canManageFeed && (
            <SheetAction icon="sync" label="Check for new episodes" onClick={closeMore(() => void checkNow(show.id))} />
          )}
          {canManageFeed && (
            <SheetAction icon="settings" label="Download settings" onClick={closeMore(() => setSettingsOpen(true))} />
          )}
          {can("metadata.edit") && <SheetAction icon="edit" label="Edit details" href={`/item/${show.id}/edit`} />}
          {canUnsubscribe && (
            <SheetAction icon="block" label="Unsubscribe" onClick={closeMore(() => setUnsubscribing(true))} />
          )}
          {can("delete") && (
            <SheetAction icon="delete" label="Delete show" onClick={closeMore(() => setDeleting(true))} />
          )}
        </div>
      </Sheet>
      {feed && <FeedSettingsSheet show={show} feed={feed} open={settingsOpen} onClose={() => setSettingsOpen(false)} />}
      <Unsubscribe show={show} open={unsubscribing} onClose={() => setUnsubscribing(false)} />
      <DeleteEpisodeAudio
        show={show}
        episode={removingAudio}
        hasFeed={feed !== null}
        onClose={() => setRemovingAudio(null)}
      />
      <DeleteItem item={show} open={deleting} onClose={() => setDeleting(false)} />
    </Page>
  );
}

/**
 * "Unsubscribe?" Stops checking the feed. Downloaded episodes stay; episodes
 * that were only in the feed go. A show with nothing downloaded is removed.
 */
function Unsubscribe({ show, open, onClose }: { show: ItemDetail; open: boolean; onClose: () => void }) {
  const { route } = useLocation();
  return (
    <Confirm
      open={open}
      onClose={onClose}
      title={`Unsubscribe from ${show.title}?`}
      confirmLabel="Unsubscribe"
      destructive
      onConfirm={async () => {
        const result = await api<{ ok: boolean; removedShow: boolean }>(
          `/podcasts/${encodeURIComponent(show.id)}/feed`,
          { method: "DELETE" },
        );
        showToast(
          result.removedShow ? `Unsubscribed. Nothing was downloaded, so the show was removed.` : "Unsubscribed",
        );
        invalidate("/items", "/home", "/search", "/library/ingest");
        if (result.removedShow) route("/podcasts", true);
      }}
    >
      The feed stops being checked and nothing new is downloaded. Downloaded episodes stay in the library; episodes that
      were only listed in the feed are removed. If nothing is downloaded, the show is removed too.
    </Confirm>
  );
}

/** "Delete this download?" for one episode (admins): removes its audio from R2. */
function DeleteEpisodeAudio({
  show,
  episode,
  hasFeed,
  onClose,
}: {
  show: ItemDetail;
  episode: Episode | null;
  hasFeed: boolean;
  onClose: () => void;
}) {
  return (
    <Confirm
      open={episode !== null}
      onClose={onClose}
      title={hasFeed ? "Delete this download?" : "Delete this episode?"}
      confirmLabel="Delete"
      destructive
      onConfirm={async () => {
        if (!episode) return;
        await api(`/episodes/${encodeURIComponent(episode.id)}/audio`, { method: "DELETE" });
        showToast(hasFeed ? "Download deleted" : "Episode deleted");
        refreshShow(show.id);
      }}
    >
      The audio for “{episode?.title}” is deleted from R2.{" "}
      {hasFeed
        ? "If the episode is still in the feed, it stays listed and can be downloaded again."
        : "The show has no feed, so it can't be downloaded again."}{" "}
      Listening progress is kept.
    </Confirm>
  );
}

/**
 * "Delete?" for a book or show (admins). Deletes its folder in R2 too;
 * listening progress is kept, so uploading it again picks up where people were.
 */
function DeleteItem({ item, open, onClose }: { item: ItemDetail; open: boolean; onClose: () => void }) {
  const { route } = useLocation();
  const isBook = item.mediaType === "book";
  return (
    <Confirm
      open={open}
      onClose={onClose}
      title={`Delete ${item.title}?`}
      confirmLabel={isBook ? "Delete book" : "Delete show"}
      destructive
      onConfirm={async () => {
        await api(`/items/${encodeURIComponent(item.id)}`, { method: "DELETE" });
        showToast(`${item.title} deleted`);
        invalidate("/items", "/home", "/search", "/series", "/people", "/genres", "/library/ingest");
        route(isBook ? "/" : "/podcasts", true);
      }}
    >
      {isBook ? "The book" : "The show and its episodes"} and{" "}
      {item.tracks.length > 0 || (item.episodes?.length ?? 0) > 0 ? "all its files" : "its folder"} are removed from the
      library and from R2 ({item.folder}). This can't be undone. Listening progress is kept, so uploading it again
      brings it back.
    </Confirm>
  );
}

/** "Play episode" row in the episode sheet. */
function SheetActionPlay({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      class="flex items-center gap-4 rounded-[1rem] px-3 py-3 text-left hover:bg-silver/5"
      onClick={onClick}
    >
      <Icon name="play" size={22} class="text-cyan" /> Play episode
    </button>
  );
}

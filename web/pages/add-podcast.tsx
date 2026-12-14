/**
 * /podcasts/add: find a show and subscribe to it.
 *
 * One box does both: type a name to search the Apple Podcasts directory, or
 * paste a feed address to go straight to its preview. The preview shows what
 * the feed holds and whether its files are already in the library (those are
 * matched to feed episodes rather than downloaded again), then subscribes
 * with the chosen download options.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import type { FeedPreview, PodcastSearchResult, SubscribeResult } from "../../shared/schemas";
import { Cover } from "../components/cover";
import { Icon } from "../components/icons";
import { SubPageHeader } from "../components/rows";
import { ErrorState, InlineError, Page } from "../components/ui";
import { api } from "../lib/api";
import { formatDate, formatDuration } from "../lib/format";
import { invalidate, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { plainText } from "../lib/text";
import { showToast } from "../lib/toast";

/** Wait this long after the last keystroke before searching (the directory is rate-limited). */
const DEBOUNCE_MS = 500;

/** "Download now" choices: how many of the newest episodes to fetch right away. */
const DOWNLOAD_NOW = [0, 1, 3, 5, 10];

// ─── Helpers (exported for tests) ───────────────────────────────────────────

/**
 * The feed address in what was typed, or null when it reads like a search.
 * Accepts http(s), the feed:/itpc:/pcast: schemes podcast sites link with,
 * and a bare "host.tld/path" (https is assumed). The server checks it properly.
 */
export function feedUrlFrom(text: string): string | null {
  const t = text.trim();
  if (/\s/.test(t) || t === "") return null;
  if (/^(https?|feed|itpc|pcast):\/\//i.test(t)) return t;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*$/i.test(t)) return `https://${t}`;
  return null;
}

/** The toast after subscribing: what was found, matched and queued. */
export function subscribeMessage(r: SubscribeResult): string {
  const parts = [`Subscribed to ${r.title}`];
  if (r.matchedFiles > 0) parts.push(`${r.matchedFiles} episode${r.matchedFiles === 1 ? "" : "s"} already here`);
  if (r.queuedDownloads > 0) parts.push(`downloading ${r.queuedDownloads}`);
  return parts.join(" · ");
}

// ─── Page ───────────────────────────────────────────────────────────────────

export function AddPodcastPage() {
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  /** A search result the user picked (its feed is previewed). */
  const [picked, setPicked] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.focus(), []);

  // Debounce the box into `term`.
  useEffect(() => {
    const id = setTimeout(() => setTerm(text.trim()), DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [text]);

  if (!can("podcast.subscribe")) {
    return (
      <Page narrow>
        <SubPageHeader title="Add podcast" back="/podcasts" />
        <p class="text-dim">Ask an admin for Power User or Contributor access to add podcasts.</p>
      </Page>
    );
  }

  const pasted = feedUrlFrom(term);
  const previewUrl = picked ?? pasted;
  const searchTerm = !previewUrl && term.length >= 2 ? term : null;

  return (
    <Page narrow>
      <SubPageHeader title="Add podcast" back="/podcasts">
        Search by name, or paste the show's RSS feed address.
      </SubPageHeader>

      <form role="search" class="relative mb-8" onSubmit={(e) => e.preventDefault()}>
        <Icon name="search" size={26} class="absolute left-0 top-1/2 -translate-y-1/2 text-dim" />
        <input
          ref={input}
          type="search"
          class="input-ghost pl-10 text-lg md:text-xl"
          placeholder="Show name or feed address"
          aria-label="Show name or feed address"
          value={text}
          onInput={(e) => {
            setText(e.currentTarget.value);
            setPicked(null);
          }}
          enterKeyHint="search"
          autoComplete="off"
          autoCapitalize="off"
          spellcheck={false}
        />
      </form>

      {previewUrl ? (
        <>
          {picked && (
            <button type="button" class="btn-ghost mb-4" onClick={() => setPicked(null)}>
              <Icon name="arrowBack" size={20} /> Back to results
            </button>
          )}
          <Preview key={previewUrl} url={previewUrl} />
        </>
      ) : searchTerm ? (
        <Results term={searchTerm} onPick={setPicked} />
      ) : (
        <p class="text-dim">
          Shows are found through the Apple Podcasts directory. A private or members-only feed won't be listed; paste
          its address instead.
        </p>
      )}
    </Page>
  );
}

// ─── Search results ─────────────────────────────────────────────────────────

function Results({ term, onPick }: { term: string; onPick: (feedUrl: string) => void }) {
  const search = useResource<PodcastSearchResult>(`/podcasts/search?term=${encodeURIComponent(term)}`);
  const results = search.data?.results;

  if (search.error && !results) return <ErrorState error={search.error} onRetry={search.reload} />;
  if (!results) return <Searching />;
  if (results.length === 0) return <p class="text-dim">No shows found for “{term}”.</p>;

  return (
    <ul class="flex flex-col gap-2" aria-label="Shows found">
      {results.map((r) => (
        <li key={r.feedUrl}>
          <div class="flex items-center gap-4 rounded-card p-2 hover:bg-silver/5">
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-4 text-left"
              onClick={() => onPick(r.feedUrl)}
            >
              <Cover url={r.coverUrl} title={r.title} class="size-16 shrink-0 rounded-[0.875rem]" />
              <span class="min-w-0">
                <span class="block truncate font-medium">{r.title}</span>
                <span class="block truncate text-sm text-dim">
                  {[r.author, r.genre, r.episodeCount ? `${r.episodeCount} episodes` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </button>
            {r.subscribedItemId && (
              <a href={`/item/${r.subscribedItemId}`} class="chip shrink-0 text-cyan">
                <Icon name="check" size={16} /> Subscribed
              </a>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Searching() {
  return (
    <p class="flex items-center gap-3 text-dim" role="status">
      <Icon name="progressActivity" size={20} class="animate-spin-slow" /> Looking…
    </p>
  );
}

// ─── Preview & subscribe ────────────────────────────────────────────────────

function Preview({ url }: { url: string }) {
  const { route } = useLocation();
  const preview = useResource<FeedPreview>(`/podcasts/preview?url=${encodeURIComponent(url)}`);
  const [autoDownload, setAutoDownload] = useState(true);
  const [downloadNow, setDownloadNow] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const feed = preview.data;

  if (preview.error && !feed) return <ErrorState error={preview.error} onRetry={preview.reload} />;
  if (!feed) return <Searching />;

  const subscribe = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<SubscribeResult>("/podcasts", {
        method: "POST",
        json: { feedUrl: feed.feedUrl, autoDownload, downloadLatest: downloadNow },
      });
      showToast(subscribeMessage(result), "info", 6000);
      invalidate("/home", "/items", "/search", "/podcasts/search", "/podcasts/preview", "/library/ingest");
      route(`/item/${result.itemId}`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  const description = feed.description ? plainText(feed.description) : "";

  return (
    <article class="card flex flex-col gap-6 p-5 md:p-6">
      <div class="flex gap-5">
        <Cover url={feed.coverUrl} title={feed.title} class="size-24 shrink-0 rounded-card md:size-32" />
        <div class="min-w-0">
          <h2 class="title-md">{feed.title}</h2>
          {feed.author && <p class="mt-1 text-dim">{feed.author}</p>}
          <p class="mt-2 text-sm text-dim">
            {feed.episodeCount} {feed.episodeCount === 1 ? "episode" : "episodes"}
          </p>
        </div>
      </div>
      {description && <p class="line-clamp-4 leading-7 text-silver/90">{description}</p>}

      {feed.latestEpisodes.length > 0 && (
        <div>
          <h3 class="label-sm mb-2 text-dim">Latest</h3>
          <ul class="flex flex-col gap-1 text-sm">
            {feed.latestEpisodes.map((ep, i) => (
              <li key={i} class="flex justify-between gap-4">
                <span class="truncate">{ep.title}</span>
                <span class="shrink-0 text-dim">
                  {[ep.pubDate ? formatDate(ep.pubDate) : null, ep.duration ? formatDuration(ep.duration) : null]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {feed.subscribedItemId ? (
        <p class="flex items-center gap-2">
          <Icon name="checkCircle" size={20} class="text-cyan" /> Already subscribed.{" "}
          <a href={`/item/${feed.subscribedItemId}`} class="text-cyan underline-offset-4 hover:underline">
            Open the show
          </a>
        </p>
      ) : (
        <>
          {feed.existingShowItemId && (
            <p class="flex gap-2 text-sm text-dim">
              <Icon name="info" size={18} class="mt-0.5 shrink-0" />
              <span>
                This show's files are already in the library. Episodes that match them are linked to the feed, not
                downloaded again.{" "}
                <a href={`/item/${feed.existingShowItemId}`} class="text-cyan underline-offset-4 hover:underline">
                  See the show
                </a>
              </span>
            </p>
          )}
          <label class="flex cursor-pointer items-start gap-4">
            <input
              type="checkbox"
              class="mt-1 size-5 shrink-0 accent-cyan"
              checked={autoDownload}
              onChange={(e) => setAutoDownload(e.currentTarget.checked)}
            />
            <span>
              <span class="block font-medium">Download new episodes automatically</span>
              <span class="mt-1 block text-sm text-dim">The feed is checked every hour.</span>
            </span>
          </label>
          <label class="flex flex-wrap items-center gap-3">
            <span>Download now:</span>
            <select
              class="select-pill"
              value={String(downloadNow)}
              onChange={(e) => setDownloadNow(Number(e.currentTarget.value))}
            >
              {DOWNLOAD_NOW.map((n) => (
                <option key={n} value={String(n)}>
                  {n === 0 ? "Nothing" : n === 1 ? "The latest episode" : `The latest ${n} episodes`}
                </option>
              ))}
            </select>
          </label>
          <p class="text-sm text-dim">Older episodes stay listed and can be downloaded one at a time from the show.</p>
          <InlineError error={error} />
          <div class="flex justify-end">
            <button type="button" class="btn-glow" onClick={subscribe} disabled={busy}>
              <Icon name="add" size={20} /> {busy ? "Subscribing…" : "Subscribe"}
            </button>
          </div>
        </>
      )}
    </article>
  );
}

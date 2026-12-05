/**
 * Podcast show controls: the download-settings sheet, feed actions (check
 * now, download, delete a download, unsubscribe) and the episode list's
 * filter. Used by the show page (pages/item.tsx).
 */
import { useEffect, useState } from "preact/hooks";
import type { Episode, FeedCheck, FeedInfo, ItemDetail } from "../../shared/schemas";
import { api, errorMessage } from "../lib/api";
import { invalidate } from "../lib/resource";
import { showToast } from "../lib/toast";
import { Icon } from "./icons";
import { Sheet } from "./sheet";
import { InlineError } from "./ui";

// ─── Actions ────────────────────────────────────────────────────────────────

/** Refresh the show page (and the podcast home lists) after a change. */
export function refreshShow(showId: string): void {
  invalidate(`/items/${showId}`, "/home");
}

/** Queue one episode's download. */
export async function downloadEpisode(showId: string, episode: Pick<Episode, "id" | "title">): Promise<void> {
  try {
    await api(`/episodes/${encodeURIComponent(episode.id)}/download`, { method: "POST" });
    showToast(`Downloading “${episode.title}”`);
  } catch (err) {
    showToast(errorMessage(err), "error", 6000);
  }
  refreshShow(showId);
}

/** Look for new episodes now and say what was found. */
export async function checkNow(showId: string): Promise<void> {
  try {
    const result = await api<FeedCheck>(`/podcasts/${encodeURIComponent(showId)}/check`, { method: "POST" });
    showToast(checkMessage(result));
  } catch (err) {
    showToast(errorMessage(err), "error", 6000);
  }
  refreshShow(showId);
}

/** "2 new episodes, downloading 1" / "No new episodes". */
export function checkMessage(result: FeedCheck): string {
  if (result.newEpisodes === 0) return "No new episodes";
  const found = `${result.newEpisodes} new episode${result.newEpisodes === 1 ? "" : "s"}`;
  return result.queuedDownloads > 0 ? `${found}, downloading ${result.queuedDownloads}` : found;
}

// ─── Polling ────────────────────────────────────────────────────────────────

/** How often the show page refreshes while downloads are running. */
const POLL_MS = 5000;

/** Reload the show every few seconds while `active` (downloads queued or running). */
export function usePollWhile(active: boolean, showId: string): void {
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => invalidate(`/items/${showId}`), POLL_MS);
    return () => clearInterval(id);
  }, [active, showId]);
}

// ─── Episode filter ─────────────────────────────────────────────────────────

export type EpisodeFilter = "all" | "downloaded";

/** Episodes to show for a filter. */
export function filterEpisodes(episodes: Episode[], filter: EpisodeFilter): Episode[] {
  return filter === "downloaded" ? episodes.filter((e) => e.audioUrl !== null) : episodes;
}

// ─── Settings ───────────────────────────────────────────────────────────────

/** "Keep" choices: null keeps everything. */
export const KEEP_CHOICES: Array<number | null> = [null, 1, 3, 5, 10, 25, 50, 100];

/** Label for a "keep latest" choice. */
export function keepLabel(n: number | null): string {
  if (n === null) return "Keep every download";
  return n === 1 ? "Keep the latest download" : `Keep the latest ${n} downloads`;
}

/** Auto-download and "keep latest" for a subscribed show. */
export function FeedSettingsSheet({
  show,
  feed,
  open,
  onClose,
}: {
  show: ItemDetail;
  feed: FeedInfo;
  open: boolean;
  onClose: () => void;
}) {
  const [autoDownload, setAutoDownload] = useState(feed.autoDownload);
  const [keepLatest, setKeepLatest] = useState<number | null>(feed.keepLatest);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Start from the saved values each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    setAutoDownload(feed.autoDownload);
    setKeepLatest(feed.keepLatest);
    setError(null);
  }, [open, feed.autoDownload, feed.keepLatest]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/podcasts/${encodeURIComponent(show.id)}/feed`, {
        method: "PATCH",
        json: { autoDownload, keepLatest },
      });
      showToast("Download settings saved");
      refreshShow(show.id);
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  // Fewer kept than now: say what's about to happen.
  const trimming = keepLatest !== null && (feed.keepLatest === null || keepLatest < feed.keepLatest);

  return (
    <Sheet open={open} onClose={onClose} title="Download settings">
      <div class="flex flex-col gap-6 pb-2">
        <label class="flex cursor-pointer items-start gap-4">
          <input
            type="checkbox"
            class="mt-1 size-5 shrink-0 accent-cyan"
            checked={autoDownload}
            onChange={(e) => setAutoDownload(e.currentTarget.checked)}
          />
          <span>
            <span class="block font-medium">Download new episodes automatically</span>
            <span class="mt-1 block text-sm text-dim">
              The feed is checked every hour. Up to 5 new episodes are downloaded at a time.
            </span>
          </span>
        </label>

        <label class="flex flex-col gap-2">
          <span class="label-sm text-dim">Downloads to keep</span>
          <select
            class="select-pill self-start"
            value={keepLatest === null ? "" : String(keepLatest)}
            onChange={(e) => setKeepLatest(e.currentTarget.value === "" ? null : Number(e.currentTarget.value))}
          >
            {KEEP_CHOICES.map((n) => (
              <option key={n ?? "all"} value={n === null ? "" : String(n)}>
                {keepLabel(n)}
              </option>
            ))}
          </select>
          {keepLatest !== null && (
            <span class="flex gap-2 text-sm text-dim">
              <Icon name={trimming ? "warning" : "info"} size={18} class="mt-0.5 shrink-0" />
              <span>
                {trimming
                  ? "Older downloads are deleted when you save. "
                  : "Older downloads are deleted as new ones arrive. "}
                They can be downloaded again from the feed. Only episodes downloaded here are deleted: files that were
                already in the library, and episodes someone is part-way through, are always kept.
              </span>
            </span>
          )}
        </label>

        <InlineError error={error} />
        <div class="flex flex-wrap justify-end gap-3">
          <button type="button" class="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" class="btn-glow" onClick={save} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}

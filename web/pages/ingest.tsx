/**
 * /settings/ingest: how every folder in the library was read.
 *
 * Problems come first (failed, then folders being read or waiting), then the
 * most recently changed. Each state is shown as an icon plus a word, never
 * colour alone. While anything is waiting or being read the list refreshes
 * itself every few seconds, so an upload can be watched landing.
 *
 * Actions (contributors and admins):
 *   Scan library          find folders the upload events missed (copied in by hand)
 *   Fill missing details  quick-match every book without a description or cover
 *   Rescan everything     re-read every folder (unchanged audio isn't re-read)
 *   Rescan (per row)      re-read one folder now
 */
import { useEffect, useMemo, useState } from "preact/hooks";
import type { IngestFolder, IngestList, IngestState, LibraryScan, Queued } from "../../shared/schemas";
import { Icon, type IconName } from "../components/icons";
import { Group, Row, SubPageHeader } from "../components/rows";
import { Confirm } from "../components/sheet";
import { Chip, Empty, ErrorState, InlineError, Page, PageLoading, Spinner } from "../components/ui";
import { api, errorMessage, query } from "../lib/api";
import { formatRelative } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { invalidate, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { showToast } from "../lib/toast";

// ─── State presentation ─────────────────────────────────────────────────────

/** Label, icon and colour for each ingest state; order = filter chip order. */
export const STATE_INFO: Record<IngestState, { label: string; icon: IconName; tone: string; help: string }> = {
  failed: { label: "Failed", icon: "error", tone: "text-error", help: "Reading the folder went wrong" },
  unsupported: { label: "Can't play", icon: "block", tone: "text-pink", help: "Only encrypted or unknown files" },
  scanning: { label: "Reading", icon: "progressActivity", tone: "text-purple", help: "Being read now" },
  pending: { label: "Waiting", icon: "hourglass", tone: "text-purple", help: "Will be read shortly" },
  indexed: { label: "Ready", icon: "checkCircle", tone: "text-cyan", help: "In the library" },
  empty: { label: "Empty", icon: "folderOff", tone: "text-dim", help: "No files left" },
};
const STATES = Object.keys(STATE_INFO) as IngestState[];

/** How often to refresh while folders are waiting or being read. */
const POLL_MS = 4000;
/** Rows per page. */
const PAGE_SIZE = 50;

/** "audiobooks/Andy Weir/Project Hail Mary/" → "Andy Weir / Project Hail Mary". */
export function folderLabel(folder: string): string {
  return folder.split("/").filter(Boolean).slice(1).join(" / ");
}

// ─── Page ───────────────────────────────────────────────────────────────────

export function IngestPage() {
  const [state, setState] = useState<IngestState | null>(null);
  const [library, setLibrary] = useState<"" | "books" | "podcasts">("");
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);

  const path = `/library/ingest${query({ state: state ?? undefined, library: library || undefined, q, limit: PAGE_SIZE })}`;
  const list = useResource<IngestList>(path);
  const pages = useMorePages(path, list.data);

  // Refresh while anything is in flight (the counts cover folders on later pages too).
  const busy = (list.data?.counts.pending ?? 0) + (list.data?.counts.scanning ?? 0) > 0;
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => list.reload(), POLL_MS);
    return () => clearInterval(id);
  }, [busy, list.reload]);

  const counts = list.data?.counts ?? {};
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const problems = (counts.failed ?? 0) + (counts.unsupported ?? 0);

  return (
    <Page narrow>
      <SubPageHeader title="Ingest status">
        Every folder in the library and how it was read. New uploads are read about a minute after their last file
        arrives.
      </SubPageHeader>

      {can("library.scan") && <Actions />}

      <section aria-labelledby="folders-heading">
        <div class="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-2">
          <h2 id="folders-heading" class="label-sm text-dim">
            Folders
          </h2>
          {list.data && (
            <p class="text-sm text-dim" aria-live="polite">
              {total.toLocaleString()} {total === 1 ? "folder" : "folders"}
              {problems > 0 && ` · ${problems.toLocaleString()} need a look`}
              {busy && " · updating"}
            </p>
          )}
        </div>

        <div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
          <label class="relative flex-1">
            <span class="sr-only">Search folders</span>
            <Icon name="search" size={20} class="absolute left-0.5 top-1/2 -translate-y-1/2 text-dim" />
            <input
              type="search"
              class="input-ghost pl-8"
              placeholder="Search folders"
              value={search}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <select
            class="select-pill"
            aria-label="Library"
            value={library}
            onChange={(e) => setLibrary(e.currentTarget.value as typeof library)}
          >
            <option value="">All libraries</option>
            <option value="books">Audiobooks</option>
            <option value="podcasts">Podcasts</option>
          </select>
        </div>

        <div
          class="no-scrollbar -mx-[var(--margin)] mb-5 flex gap-2 overflow-x-auto px-[var(--margin)] pb-1"
          role="group"
          aria-label="Filter by state"
        >
          <Chip pressed={state === null} onClick={() => setState(null)}>
            All <span class="tabular-nums opacity-70">{total.toLocaleString()}</span>
          </Chip>
          {STATES.filter((s) => (counts[s] ?? 0) > 0 || s === state).map((s, i) => (
            <Chip key={s} index={i + 1} pressed={state === s} onClick={() => setState(state === s ? null : s)}>
              <Icon name={STATE_INFO[s].icon} size={16} />
              {STATE_INFO[s].label} <span class="tabular-nums opacity-70">{(counts[s] ?? 0).toLocaleString()}</span>
            </Chip>
          ))}
        </div>

        {list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload} /> : null}
        {!list.data && list.loading && <PageLoading />}
        {list.data && pages.folders.length === 0 && (
          <Empty icon="folder" title={q || state ? "No folders match" : "Nothing here yet"}>
            {q || state
              ? "Try another search or filter."
              : "Upload books or podcasts, or copy them into the R2 bucket and use Scan library."}
          </Empty>
        )}
        {pages.folders.length > 0 && (
          <ul class="card flex flex-col divide-y divide-silver/10 rounded-card">
            {pages.folders.map((f) => (
              <FolderRow key={f.folder} folder={f} canRescan={can("library.scan")} />
            ))}
          </ul>
        )}
        {pages.nextCursor && (
          <div class="mt-6 flex flex-col items-center gap-2">
            <button type="button" class="btn-ghost" onClick={pages.loadMore} disabled={pages.loading}>
              {pages.loading ? "Loading…" : "Show more"}
            </button>
            <InlineError error={pages.error} />
          </div>
        )}
      </section>
    </Page>
  );
}

// ─── Rows ───────────────────────────────────────────────────────────────────

/** The state as an icon and a word. */
function StateBadge({ state }: { state: IngestState }) {
  const info = STATE_INFO[state];
  return (
    <span class={`inline-flex items-center gap-1.5 text-sm font-medium ${info.tone}`} title={info.help}>
      <Icon name={info.icon} size={18} class={state === "scanning" ? "animate-spin-slow" : undefined} />
      {info.label}
    </span>
  );
}

/** One folder: what it is, its state, details, and Rescan. */
function FolderRow({ folder: f, canRescan }: { folder: IngestFolder; canRescan: boolean }) {
  const [busy, setBusy] = useState(false);
  const name = f.title ?? folderLabel(f.folder);
  const details = [
    f.libraryId === "podcasts" ? "Podcast" : "Audiobook",
    `${f.fileCount.toLocaleString()} ${f.fileCount === 1 ? "file" : "files"}`,
    f.scannedAt ? `read ${formatRelative(f.scannedAt)}` : "not read yet",
    f.attempts > 1 ? `${f.attempts} tries` : null,
  ].filter(Boolean);

  const rescan = async () => {
    setBusy(true);
    try {
      await api<Queued>("/library/rescan", { method: "POST", json: { folder: f.folder } });
      showToast(`Reading ${name} again`);
      invalidate("/library/ingest");
    } catch (err) {
      showToast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li class="flex items-start gap-4 p-5 md:p-6">
      <div class="min-w-0 flex-1">
        {f.itemId && f.state === "indexed" ? (
          <a href={`/item/${f.itemId}`} class="block truncate font-medium hover:underline">
            {name}
          </a>
        ) : (
          <p class="truncate font-medium">{name}</p>
        )}
        <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-dim">
          <StateBadge state={f.state} />
          <span>{details.join(" · ")}</span>
        </div>
        {/* Paths wrap at slashes and spaces first, mid-word only when they must. */}
        <p class="mt-1.5 font-mono text-xs text-dim [overflow-wrap:anywhere]">{f.folder}</p>
        {f.error && (
          <p class="mt-2 flex items-start gap-2 text-sm text-error">
            <Icon name="warning" size={18} class="mt-px" />
            <span class="break-words">{f.error}</span>
          </p>
        )}
      </div>
      {canRescan && (
        <button
          type="button"
          class="btn-icon shrink-0"
          onClick={rescan}
          disabled={busy || f.state === "scanning"}
          aria-label={`Rescan ${name}`}
          title="Rescan"
        >
          {busy ? <Spinner size={20} label="Rescanning" /> : <Icon name="refresh" size={22} />}
        </button>
      )}
    </li>
  );
}

// ─── Library-wide actions ───────────────────────────────────────────────────

/** Scan library, fill missing details, rescan everything. */
function Actions() {
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<unknown>(null);
  const [confirm, setConfirm] = useState<"match" | "rescan" | null>(null);

  const scan = async () => {
    setScanning(true);
    setScanError(null);
    try {
      const r = await api<LibraryScan>("/library/scan", { method: "POST" });
      showToast(
        r.queued === 0
          ? `All ${r.folders.toLocaleString()} folders are up to date`
          : `Reading ${r.queued} ${r.queued === 1 ? "folder" : "folders"}: ${r.added} new, ${r.changed} changed, ${r.removed} removed`,
      );
      invalidate("/library/ingest");
    } catch (err) {
      setScanError(err);
    } finally {
      setScanning(false);
    }
  };

  return (
    <Group title="Library">
      <Row
        icon="sync"
        title="Scan library"
        description="Finds folders added, changed or emptied without an upload event — for example files copied into the bucket by hand."
      >
        <div class="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" class="btn-glow px-5 py-2" onClick={scan} disabled={scanning}>
            {scanning ? "Scanning…" : "Scan library"}
          </button>
          <button type="button" class="btn-ghost px-5 py-2" onClick={() => setConfirm("rescan")}>
            Rescan everything
          </button>
        </div>
        <InlineError error={scanError} />
      </Row>
      {can("metadata.edit") && (
        <Row
          icon="bolt"
          title="Fill missing details"
          description="Looks up every book without a description or cover on Audible (then Google Books) and fills in only what's empty. Nothing you've set is replaced."
        >
          <button type="button" class="btn-ghost mt-4 px-5 py-2" onClick={() => setConfirm("match")}>
            Fill missing details
          </button>
        </Row>
      )}

      <Confirm
        open={confirm === "match"}
        onClose={() => setConfirm(null)}
        title="Fill in missing details?"
        confirmLabel="Look them up"
        onConfirm={async () => {
          const r = await api<Queued>("/library/quick-match", { method: "POST", json: {} });
          showToast(
            r.queued === 0
              ? "Every book already has a description and cover"
              : `Looking up ${r.queued} ${r.queued === 1 ? "book" : "books"}, a few seconds apart`,
          );
        }}
      >
        Books are only changed when the title and an author match confidently; the rest are left for you to match by
        hand from each book's Edit page. You can undo any change from its history.
      </Confirm>

      <Confirm
        open={confirm === "rescan"}
        onClose={() => setConfirm(null)}
        title="Rescan every folder?"
        confirmLabel="Rescan everything"
        onConfirm={async () => {
          const r = await api<Queued>("/library/rescan", { method: "POST", json: { all: true } });
          showToast(`Reading ${r.queued.toLocaleString()} folders again`);
          invalidate("/library/ingest");
        }}
      >
        Every folder is read again now. Audio that hasn't changed isn't downloaded again, so this is quick, but a big
        library still takes a few minutes. Details you've edited are kept.
      </Confirm>
    </Group>
  );
}

// ─── Hooks ──────────────────────────────────────────────────────────────────

/**
 * Later pages of the list ("Show more"), appended to the first page. The
 * first page keeps refreshing on its own; rows it already shows are dropped
 * from the later pages, so a folder that moves up never appears twice.
 */
function useMorePages(path: string, first: IngestList | undefined) {
  const [more, setMore] = useState<IngestFolder[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // A new filter starts over.
  useEffect(() => {
    setMore([]);
    setCursor(undefined);
    setError(null);
  }, [path]);

  const folders = useMemo(() => {
    const head = first?.folders ?? [];
    const seen = new Set(head.map((f) => f.folder));
    return [...head, ...more.filter((f) => !seen.has(f.folder))];
  }, [first, more]);
  // Until "Show more" is used, the first page decides whether there is more.
  const nextCursor = cursor === undefined ? (first?.nextCursor ?? null) : cursor;

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoading(true);
    setError(null);
    try {
      const page = await api<IngestList>(`${path}&cursor=${nextCursor}`);
      setMore((m) => [...m, ...page.folders]);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  return { folders, nextCursor, loadMore, loading, error };
}

/**
 * "Find details online": search Audible, Google Books, Open Library or Apple
 * Books for a book, pick a result, tick the fields to copy, and apply.
 *
 * Fields the book is missing are ticked by default; fields that already have
 * a value are offered but unticked, so nothing is replaced by accident.
 * Chapter timings come only from Audible and are only offered when the
 * recording's length matches the files (the Worker checks this too).
 * Everything applied is locked against rescans and can be undone from the
 * edit history.
 */
import { useEffect, useState } from "preact/hooks";
import type { ApplyMatch, ItemDetail, MatchCandidate, MatchProvider } from "../../shared/schemas";
import { api, query } from "../lib/api";
import { formatDuration } from "../lib/format";
import { Icon } from "./icons";
import { Sheet } from "./sheet";
import { InlineError, Spinner } from "./ui";

type MatchField = ApplyMatch["fields"][number];

/** Providers in tab order. */
export const PROVIDER_LABELS: Record<MatchProvider, string> = {
  audible: "Audible",
  google: "Google Books",
  openlibrary: "Open Library",
  itunes: "Apple Books",
};

/** Fields offered for copying, in display order, with labels. */
const FIELDS: Array<{ field: MatchField; label: string }> = [
  { field: "cover", label: "Cover" },
  { field: "title", label: "Title" },
  { field: "subtitle", label: "Subtitle" },
  { field: "authors", label: "Authors" },
  { field: "narrators", label: "Narrators" },
  { field: "series", label: "Series" },
  { field: "description", label: "Description" },
  { field: "genres", label: "Genres" },
  { field: "publisher", label: "Publisher" },
  { field: "publishedYear", label: "Year" },
  { field: "publishedDate", label: "Release date" },
  { field: "language", label: "Language" },
  { field: "isbn", label: "ISBN" },
  { field: "asin", label: "ASIN" },
  { field: "chapters", label: "Chapters" },
];

/** Same tolerance the Worker uses for chapter timings: a minute, or 2% on long books. */
export function sameLength(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(60, b * 0.02);
}

/** A candidate's value for a field, as text for the comparison list ("" when it has none). */
export function candidateText(c: MatchCandidate, field: MatchField): string {
  switch (field) {
    case "cover":
      return c.coverUrl ? "New cover image" : "";
    case "authors":
    case "narrators":
      return c[field].join(", ");
    case "genres":
      return c.genres.join(" · "); // genre names can contain commas
    case "series":
      return c.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", ");
    case "chapters":
      return c.hasChapters ? "Chapter timings from Audible" : "";
    default:
      return c[field] ?? "";
  }
}

/** The book's current value for a field, as text. */
export function itemText(item: ItemDetail, field: MatchField): string {
  switch (field) {
    case "cover":
      return item.coverUrl ? "Has a cover" : "";
    case "authors":
    case "narrators":
      return item[field].map((p) => p.name).join(", ");
    case "genres":
      return item.genres.join(" · ");
    case "series":
      return item.series.map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name)).join(", ");
    case "chapters":
      return item.chapters.length > 1 ? `${item.chapters.length} chapters` : "";
    default:
      return item[field] ?? "";
  }
}

/** Which fields start ticked: the ones the book is missing (chapters only when the length matches). */
export function defaultFields(item: ItemDetail, c: MatchCandidate): Set<MatchField> {
  const out = new Set<MatchField>();
  for (const { field } of FIELDS) {
    if (!candidateText(c, field)) continue;
    if (field === "chapters") {
      if (c.duration && sameLength(c.duration, item.duration) && item.chapters.length <= 1) out.add(field);
      continue;
    }
    if (!itemText(item, field)) out.add(field);
  }
  return out;
}

/** "B0…" ASINs and ISBNs typed into the search box are searched as such. */
function searchQuery(text: string, author: string): Record<string, string | undefined> {
  const t = text.trim();
  if (/^B0[0-9A-Z]{8}$/i.test(t)) return { asin: t };
  const digits = t.replace(/[-\s]/g, "");
  if (/^(97[89])?\d{9}[\dX]$/i.test(digits)) return { isbn: digits };
  return { title: t || undefined, author: author.trim() || undefined };
}

export function MatchSheet({
  item,
  open,
  onClose,
  onApplied,
}: {
  item: ItemDetail;
  open: boolean;
  onClose: () => void;
  onApplied: (updated: ItemDetail, provider: MatchProvider) => void;
}) {
  const [provider, setProvider] = useState<MatchProvider>("audible");
  const [title, setTitle] = useState(item.title);
  const [author, setAuthor] = useState(item.authors[0]?.name ?? "");
  const [results, setResults] = useState<MatchCandidate[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [chosen, setChosen] = useState<MatchCandidate | null>(null);

  const search = async (p = provider) => {
    setSearching(true);
    setError(null);
    setChosen(null);
    try {
      const q = query({ provider: p, ...searchQuery(title, author) });
      const r = await api<{ candidates: MatchCandidate[] }>(`/items/${item.id}/match${q}`);
      setResults(r.candidates);
    } catch (err) {
      setError(err);
      setResults(null);
    } finally {
      setSearching(false);
    }
  };

  // Search right away when opened, with the book's own title and author.
  useEffect(() => {
    if (open) {
      setTitle(item.title);
      setAuthor(item.authors[0]?.name ?? "");
      setResults(null);
      setChosen(null);
      void search();
    }
    // Only on opening: later searches come from the form and the tabs.
  }, [open]);

  return (
    <Sheet open={open} onClose={onClose} title={chosen ? "Choose what to copy" : "Find details online"}>
      {chosen ? (
        <ApplyStep
          item={item}
          candidate={chosen}
          onBack={() => setChosen(null)}
          onApplied={(updated) => {
            onApplied(updated, chosen.provider);
            onClose();
          }}
        />
      ) : (
        <div class="flex flex-col gap-4 pb-2">
          <div class="no-scrollbar -mx-1 flex gap-2 overflow-x-auto px-1" role="tablist" aria-label="Provider">
            {(Object.keys(PROVIDER_LABELS) as MatchProvider[]).map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={provider === p}
                class="btn-ghost shrink-0 px-4 py-1.5 text-sm"
                aria-pressed={provider === p}
                onClick={() => {
                  setProvider(p);
                  void search(p);
                }}
              >
                {PROVIDER_LABELS[p]}
              </button>
            ))}
          </div>

          <form
            class="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <label class="block">
              <span class="label-sm text-dim">Title, ASIN or ISBN</span>
              <input class="input-ghost" value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
            </label>
            <label class="block">
              <span class="label-sm text-dim">Author</span>
              <input class="input-ghost" value={author} onInput={(e) => setAuthor(e.currentTarget.value)} />
            </label>
            <button type="submit" class="btn-ghost px-4 py-2" disabled={searching}>
              <Icon name="search" size={18} /> Search
            </button>
          </form>

          <InlineError error={error} />
          {searching && (
            <div class="grid place-items-center py-10">
              <Spinner size={32} label="Searching" />
            </div>
          )}
          {!searching && results?.length === 0 && (
            <p class="py-8 text-center text-dim">
              No results on {PROVIDER_LABELS[provider]}. Try a shorter title, or another provider.
            </p>
          )}
          {!searching && results && results.length > 0 && (
            <ul class="flex flex-col gap-2">
              {results.map((c) => (
                <li key={`${c.provider}:${c.id}`}>
                  <ResultRow candidate={c} duration={item.duration} onChoose={() => setChosen(c)} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Sheet>
  );
}

/** One search result: cover, title, people, year and length. */
function ResultRow({
  candidate: c,
  duration,
  onChoose,
}: {
  candidate: MatchCandidate;
  duration: number;
  onChoose: () => void;
}) {
  const details = [c.publishedYear, c.publisher, c.language].filter(Boolean).join(" · ");
  const lengthMatches = c.duration ? sameLength(c.duration, duration) : null;
  return (
    <button
      type="button"
      class="flex w-full gap-4 rounded-[1rem] p-3 text-left transition-colors hover:bg-silver/5"
      onClick={onChoose}
    >
      <span class="size-16 shrink-0 overflow-hidden rounded-xl bg-surface-high">
        {c.coverUrl && (
          <img src={c.coverUrl} alt="" loading="lazy" class="size-full object-cover" referrerpolicy="no-referrer" />
        )}
      </span>
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{c.title}</span>
        {c.subtitle && <span class="block truncate text-sm text-dim">{c.subtitle}</span>}
        <span class="block truncate text-sm text-dim">
          {c.authors.join(", ")}
          {c.narrators.length > 0 && ` · read by ${c.narrators.join(", ")}`}
        </span>
        {details && <span class="block truncate text-xs text-dim">{details}</span>}
        {c.duration !== null && (
          <span class={`mt-1 inline-flex items-center gap-1 text-xs ${lengthMatches ? "text-cyan" : "text-dim"}`}>
            <Icon name={lengthMatches ? "check" : "schedule"} size={14} />
            {formatDuration(c.duration)}
            {lengthMatches ? " · same length as your files" : ` · yours is ${formatDuration(duration)}`}
          </span>
        )}
      </span>
    </button>
  );
}

/** Tick fields, see current → new, apply. */
function ApplyStep({
  item,
  candidate: c,
  onBack,
  onApplied,
}: {
  item: ItemDetail;
  candidate: MatchCandidate;
  onBack: () => void;
  onApplied: (updated: ItemDetail) => void;
}) {
  const [fields, setFields] = useState(() => defaultFields(item, c));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const offered = FIELDS.filter(({ field }) => candidateText(c, field));
  const chaptersOk = !!c.duration && sameLength(c.duration, item.duration);

  const toggle = (field: MatchField, on: boolean) => {
    const next = new Set(fields);
    if (on) next.add(field);
    else next.delete(field);
    setFields(next);
  };

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await api<ItemDetail>(`/items/${item.id}/match`, {
        method: "POST",
        json: { provider: c.provider, id: c.id, fields: [...fields] } satisfies ApplyMatch,
      });
      onApplied(updated);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-4 pb-2">
      <button
        type="button"
        class="label-md flex items-center gap-1 self-start text-dim hover:text-silver"
        onClick={onBack}
      >
        <Icon name="arrowBack" size={18} /> Back to results
      </button>
      <div class="flex gap-4">
        {c.coverUrl && (
          <img src={c.coverUrl} alt="" class="size-20 shrink-0 rounded-xl object-cover" referrerpolicy="no-referrer" />
        )}
        <div class="min-w-0">
          <p class="font-medium">{c.title}</p>
          <p class="text-sm text-dim">
            {PROVIDER_LABELS[c.provider]} · {c.authors.join(", ")}
          </p>
        </div>
      </div>

      <ul class="flex flex-col divide-y divide-silver/10">
        {offered.map(({ field, label }) => {
          const disabled = field === "chapters" && !chaptersOk;
          const current = itemText(item, field);
          const next = candidateText(c, field);
          return (
            <li key={field}>
              <label class={`flex gap-3 py-3 ${disabled ? "opacity-50" : "cursor-pointer"}`}>
                <input
                  type="checkbox"
                  class="mt-1 size-4 shrink-0 accent-[var(--color-cyan)]"
                  checked={fields.has(field)}
                  disabled={disabled}
                  onChange={(e) => toggle(field, e.currentTarget.checked)}
                />
                <span class="min-w-0 flex-1 text-sm">
                  <span class="font-medium">{label}</span>
                  <span class="mt-0.5 line-clamp-2 block text-silver">{next}</span>
                  <span class="line-clamp-1 block text-dim">
                    {disabled
                      ? `The recording is ${formatDuration(c.duration ?? 0)}; your files are ${formatDuration(item.duration)}`
                      : current
                        ? `Now: ${current}`
                        : "Now: empty"}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>

      <InlineError error={error} />
      <div class="flex flex-wrap justify-end gap-3">
        <button type="button" class="btn-ghost" onClick={onBack}>
          Cancel
        </button>
        <button type="button" class="btn-glow" disabled={busy || fields.size === 0} onClick={apply}>
          {busy ? "Applying…" : `Copy ${fields.size} ${fields.size === 1 ? "field" : "fields"}`}
        </button>
      </div>
      <p class="text-xs text-dim">
        Copied details are kept when the folder is rescanned. You can undo this from History.
      </p>
    </div>
  );
}

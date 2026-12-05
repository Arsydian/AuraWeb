/**
 * /item/:id/edit: fix a book's or show's details (contributors and admins).
 *
 *   Details    title, people, series, description, genres, publication facts
 *   Cover      upload an image, or take one from "Find details online"
 *   Chapters   books: start times and titles
 *   History    every change, with Undo for admins
 *
 * Saving changes only the fields that differ, and the Worker locks them so a
 * rescan of the folder never overwrites them; it also writes them back to the
 * folder's metadata.json. A small lock next to a label marks a locked field.
 */
import type { ComponentChildren } from "preact";
import { useMemo, useRef, useState } from "preact/hooks";
import { useRoute } from "preact-iso";
import type { Edit, EditList, ItemDetail, MetadataPatch, RevertResult } from "../../shared/schemas";
import { Cover } from "../components/cover";
import { Icon, type IconName } from "../components/icons";
import { MatchSheet, PROVIDER_LABELS } from "../components/match-sheet";
import { BackButton, Empty, ErrorState, InlineError, Page, PageLoading, Spinner } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatClock, formatDuration, formatRelative, parseClock } from "../lib/format";
import { invalidate, setCached, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { showToast } from "../lib/toast";

// ─── Page ───────────────────────────────────────────────────────────────────

export function EditItemPage() {
  const { params } = useRoute();
  const path = `/items/${encodeURIComponent(params.id!)}`;
  const item = useResource<ItemDetail>(path);

  if (!can("metadata.edit")) {
    return (
      <Page narrow>
        <BackButton fallback={`/item/${params.id}`} />
        <Empty icon="lock" title="Editing is for contributors">
          Ask an admin to make you a contributor in Settings → People.
        </Empty>
      </Page>
    );
  }
  if (item.error && !item.data) {
    return (
      <Page narrow>
        <BackButton fallback={`/item/${params.id}`} />
        <ErrorState error={item.error} onRetry={item.reload} />
      </Page>
    );
  }
  if (!item.data) return <PageLoading />;
  // A fresh form whenever the item changes on the server (save, match, undo).
  return <Editor key={`${item.data.id}:${item.data.updatedAt}`} item={item.data} path={path} />;
}

/** Store the updated item and refresh every list that shows it. */
function applyUpdate(path: string, updated: ItemDetail): void {
  setCached(path, updated);
  invalidate("/items", "/home", "/search", "/series", "/people", "/genres", "/library/ingest");
}

// ─── Form values ────────────────────────────────────────────────────────────

/** Everything the details form edits, as the inputs hold it. */
/** Form fields edited as lists of names (chips). */
type ListKey = "authors" | "narrators" | "translators" | "genres" | "tags";
/** Form fields edited as text. */
type TextKey = Exclude<keyof FormValues, ListKey | "explicit" | "abridged">;

export interface FormValues {
  title: string;
  subtitle: string;
  description: string;
  authors: string[];
  narrators: string[];
  translators: string[];
  seriesName: string;
  seriesSequence: string;
  genres: string[];
  tags: string[];
  publisher: string;
  publishedYear: string;
  publishedDate: string;
  language: string;
  isbn: string;
  asin: string;
  explicit: boolean;
  abridged: boolean;
}

/** The form's starting values for an item. */
export function initialValues(item: ItemDetail): FormValues {
  const names = (list: Array<{ name: string }>) => list.map((p) => p.name);
  return {
    title: item.title,
    subtitle: item.subtitle ?? "",
    description: item.description ?? "",
    authors: names(item.authors),
    narrators: names(item.narrators),
    translators: names(item.translators),
    seriesName: item.series[0]?.name ?? "",
    seriesSequence: item.series[0]?.sequence ?? "",
    genres: [...item.genres],
    tags: [...item.tags],
    publisher: item.publisher ?? "",
    publishedYear: item.publishedYear ?? "",
    publishedDate: item.publishedDate ?? "",
    language: item.language ?? "",
    isbn: item.isbn ?? "",
    asin: item.asin ?? "",
    explicit: item.explicit,
    abridged: item.abridged,
  };
}

/** "" → null, else trimmed. */
const orNull = (text: string) => (text.trim() ? text.trim() : null);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The PATCH body for what changed between the item and the form: only fields
 * that differ, so untouched fields aren't locked.
 */
export function buildPatch(item: ItemDetail, v: FormValues): MetadataPatch {
  const patch: MetadataPatch = {};
  const text = <K extends "subtitle" | "publisher" | "publishedYear" | "publishedDate" | "language" | "isbn" | "asin">(
    key: K,
    value: string,
  ) => {
    if (orNull(value) !== (item[key] ?? null)) patch[key] = orNull(value);
  };
  if (v.title.trim() !== item.title) patch.title = v.title.trim();
  text("subtitle", v.subtitle);
  // Descriptions keep their inner spacing; only the ends are trimmed.
  if (orNull(v.description) !== (item.description?.trim() || null)) patch.description = orNull(v.description);
  for (const key of ["authors", "narrators", "translators"] as const) {
    if (
      !same(
        v[key],
        item[key].map((p) => p.name),
      )
    )
      patch[key] = v[key];
  }
  const rest = item.series.slice(1).map((s) => ({ name: s.name, sequence: s.sequence }));
  const first = v.seriesName.trim() ? [{ name: v.seriesName.trim(), sequence: orNull(v.seriesSequence) }] : [];
  const series = [...first, ...rest];
  if (
    !same(
      series,
      item.series.map((s) => ({ name: s.name, sequence: s.sequence })),
    )
  )
    patch.series = series;
  for (const key of ["genres", "tags"] as const) {
    if (!same(v[key], item[key])) patch[key] = v[key];
  }
  text("publisher", v.publisher);
  text("publishedYear", v.publishedYear);
  text("publishedDate", v.publishedDate);
  text("language", v.language);
  text("isbn", v.isbn);
  text("asin", v.asin);
  if (v.explicit !== item.explicit) patch.explicit = v.explicit;
  if (v.abridged !== item.abridged) patch.abridged = v.abridged;
  return patch;
}

// ─── Editor ─────────────────────────────────────────────────────────────────

function Editor({ item, path }: { item: ItemDetail; path: string }) {
  const isBook = item.mediaType === "book";
  const [values, setValues] = useState(() => initialValues(item));
  const patch = useMemo(() => buildPatch(item, values), [item, values]);
  const changed = Object.keys(patch).length;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [matching, setMatching] = useState(false);
  const locked = new Set(item.lockedFields);

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => setValues((v) => ({ ...v, [key]: value }));

  const save = async (event: Event) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const updated = await api<ItemDetail>(`/items/${item.id}`, { method: "PATCH", json: patch });
      showToast(`Saved ${changed} ${changed === 1 ? "change" : "changes"}`);
      applyUpdate(path, updated);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  /** Props for a list (chip) input bound to a form field. */
  const bindList = (key: ListKey) => ({ values: values[key], onChange: (next: string[]) => set(key, next) });

  /** Props for a text input bound to a form field. */
  const bind = (key: TextKey) => ({
    value: values[key],
    onInput: (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => set(key, e.currentTarget.value),
  });

  return (
    <Page narrow>
      <div class="mb-6 flex items-center gap-2">
        <BackButton fallback={`/item/${item.id}`} />
        <div class="min-w-0">
          <h1 class="headline-lg">Edit details</h1>
          <p class="truncate text-dim">{item.title}</p>
        </div>
      </div>

      <CoverCard item={item} path={path} onFind={() => setMatching(true)} />

      <form onSubmit={save} class="mt-10 flex flex-col gap-10">
        <Section title="Basics">
          <TextField label="Title" field="title" locked={locked} required {...bind("title")} />
          <TextField label="Subtitle" field="subtitle" locked={locked} {...bind("subtitle")} />
          <ListField label={isBook ? "Authors" : "Hosts"} field="authors" locked={locked} {...bindList("authors")} />
          {isBook && (
            <>
              <ListField label="Narrators" field="narrators" locked={locked} {...bindList("narrators")} />
              <ListField label="Translators" field="translators" locked={locked} {...bindList("translators")} />
              <div class="grid grid-cols-[minmax(0,1fr)_6rem] gap-4">
                <TextField label="Series" field="series" locked={locked} placeholder="None" {...bind("seriesName")} />
                <TextField
                  label="Number"
                  field="series"
                  locked={locked}
                  placeholder="e.g. 2"
                  inputMode="decimal"
                  {...bind("seriesSequence")}
                />
              </div>
              {item.series.length > 1 && (
                <p class="-mt-2 text-sm text-dim">
                  Also in{" "}
                  {item.series
                    .slice(1)
                    .map((s) => (s.sequence ? `${s.name} #${s.sequence}` : s.name))
                    .join(", ")}{" "}
                  (kept as is).
                </p>
              )}
            </>
          )}
        </Section>

        <Section title="About">
          <div>
            <Label text="Description" field="description" locked={locked} htmlFor="f-description" />
            <textarea
              id="f-description"
              rows={8}
              class="mt-2 w-full rounded-2xl border border-silver/20 bg-transparent p-4 leading-7 outline-none focus:border-cyan/60"
              {...bind("description")}
            />
          </div>
          <ListField label="Genres" field="genres" locked={locked} {...bindList("genres")} />
          <ListField label="Tags" field="tags" locked={locked} hint="Your own labels" {...bindList("tags")} />
        </Section>

        <Section title="Publication">
          <div class="grid gap-4 sm:grid-cols-2">
            <TextField label="Publisher" field="publisher" locked={locked} {...bind("publisher")} />
            <TextField
              label="Language"
              field="language"
              locked={locked}
              placeholder="e.g. English"
              {...bind("language")}
            />
            <TextField
              label="Year"
              field="publishedYear"
              locked={locked}
              inputMode="numeric"
              {...bind("publishedYear")}
            />
            <TextField
              label="Release date"
              field="publishedDate"
              locked={locked}
              placeholder="YYYY-MM-DD"
              {...bind("publishedDate")}
            />
            {isBook && <TextField label="ISBN" field="isbn" locked={locked} {...bind("isbn")} />}
            {isBook && <TextField label="ASIN" field="asin" locked={locked} {...bind("asin")} />}
          </div>
          <div class="flex flex-wrap gap-x-8 gap-y-3">
            <Check
              label="Explicit"
              field="explicit"
              locked={locked}
              checked={values.explicit}
              onChange={(v) => set("explicit", v)}
            />
            {isBook && (
              <Check
                label="Abridged"
                field="abridged"
                locked={locked}
                checked={values.abridged}
                onChange={(v) => set("abridged", v)}
              />
            )}
          </div>
        </Section>

        <div class="glass flex flex-col gap-3 rounded-card p-5 sm:flex-row sm:items-center">
          <p class="min-w-0 flex-1 text-sm text-dim">
            {changed === 0
              ? "No changes yet."
              : `${changed} ${changed === 1 ? "field" : "fields"} changed. Saved fields are kept when the folder is rescanned.`}
          </p>
          <InlineError error={error} />
          <div class="flex shrink-0 gap-3 whitespace-nowrap">
            <button
              type="button"
              class="btn-ghost"
              disabled={changed === 0}
              onClick={() => setValues(initialValues(item))}
            >
              Discard
            </button>
            <button type="submit" class="btn-glow" disabled={changed === 0 || saving || !values.title.trim()}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </div>
      </form>

      {isBook && <ChaptersEditor item={item} path={path} locked={locked.has("chapters")} />}
      <History item={item} path={path} />

      <MatchSheet
        item={item}
        open={matching}
        onClose={() => setMatching(false)}
        onApplied={(updated, provider) => {
          showToast(`Details copied from ${PROVIDER_LABELS[provider]}`);
          applyUpdate(path, updated);
        }}
      />
    </Page>
  );
}

// ─── Form pieces ────────────────────────────────────────────────────────────

/** A titled block of fields. */
function Section({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section>
      <h2 class="label-sm mb-4 px-1 text-dim">{title}</h2>
      <div class="card flex flex-col gap-5 rounded-card p-5 md:p-6">{children}</div>
    </section>
  );
}

/** A field label with the lock mark when the field was set by hand. */
function Label({
  text,
  field,
  locked,
  htmlFor,
}: {
  text: string;
  field: string;
  locked: Set<string>;
  htmlFor: string;
}) {
  return (
    <label for={htmlFor} class="label-sm flex items-center gap-1.5 text-dim">
      {text}
      {locked.has(field) && (
        <span title="Set by hand: rescans keep this value" class="inline-flex text-purple">
          <Icon name="lock" size={14} label="Kept on rescans" />
        </span>
      )}
    </label>
  );
}

/** A labelled ghost text input. */
function TextField({
  label,
  field,
  locked,
  hint,
  value,
  onInput,
  ...rest
}: {
  label: string;
  field: string;
  locked: Set<string>;
  hint?: string;
  value: string;
  onInput: (e: { currentTarget: HTMLInputElement }) => void;
  required?: boolean;
  placeholder?: string;
  inputMode?: "decimal" | "numeric" | "text";
}) {
  const id = `f-${label.toLowerCase().replace(/\W+/g, "-")}`;
  return (
    // min-w-0: inputs have a wide intrinsic size that would overflow grid cells.
    <div class="min-w-0">
      <Label text={label} field={field} locked={locked} htmlFor={id} />
      <input
        id={id}
        class="input-ghost"
        value={value}
        onInput={onInput}
        aria-describedby={hint ? `${id}-hint` : undefined}
        {...rest}
      />
      {hint && (
        <p id={`${id}-hint`} class="mt-1 text-xs text-dim">
          {hint}
        </p>
      )}
    </div>
  );
}

/**
 * A list of names as removable chips, plus an input for more. Enter, Tab,
 * a semicolon or leaving the field adds what was typed; Backspace in the
 * empty input removes the last chip. Commas don't separate, because names
 * contain them ("Mystery, Thriller & Suspense" is one Audible genre, and
 * "Martin Luther King, Jr." one author).
 */
function ListField({
  label,
  field,
  locked,
  hint,
  values,
  onChange,
}: {
  label: string;
  field: string;
  locked: Set<string>;
  hint?: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const id = `f-${label.toLowerCase().replace(/\W+/g, "-")}`;

  /** Add the typed names (a pasted "a; b" adds both). */
  const commit = (text: string) => {
    const added = text
      .split(";")
      .map((t) => t.trim())
      .filter((t) => t && !values.includes(t));
    if (added.length > 0) onChange([...values, ...added]);
    setDraft("");
  };

  return (
    <div class="min-w-0">
      <Label text={label} field={field} locked={locked} htmlFor={id} />
      <div class="mt-1 flex flex-wrap items-center gap-2 border-b border-silver/30 py-2 focus-within:border-cyan/60">
        {values.map((v, i) => (
          <span
            key={v}
            class="chip py-1 pl-3 pr-1"
            style={{ "--chip": i % 2 ? "var(--color-purple)" : "var(--color-cyan)" }}
          >
            {v}
            <button
              type="button"
              class="grid size-6 place-items-center rounded-full hover:bg-silver/10"
              aria-label={`Remove ${v}`}
              onClick={() => onChange(values.filter((x) => x !== v))}
            >
              <Icon name="close" size={14} />
            </button>
          </span>
        ))}
        <input
          id={id}
          class="min-w-[8rem] flex-1 bg-transparent py-1 outline-none placeholder:text-outline"
          value={draft}
          placeholder={values.length === 0 ? "Type and press Enter" : "Add another"}
          aria-describedby={`${id}-hint`}
          onInput={(e) => {
            const text = e.currentTarget.value;
            if (text.includes(";")) commit(text);
            else setDraft(text);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || (e.key === "Tab" && draft.trim())) {
              e.preventDefault();
              commit(draft);
            } else if (e.key === "Backspace" && !draft && values.length > 0) {
              onChange(values.slice(0, -1));
            }
          }}
          onBlur={() => commit(draft)}
        />
      </div>
      <p id={`${id}-hint`} class="mt-1 text-xs text-dim">
        {hint ? `${hint}. ` : ""}Press Enter after each one.
      </p>
    </div>
  );
}

/** A labelled checkbox. */
function Check({
  label,
  field,
  locked,
  checked,
  onChange,
}: {
  label: string;
  field: string;
  locked: Set<string>;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label class="flex cursor-pointer items-center gap-2">
      <input
        type="checkbox"
        class="size-4 accent-[var(--color-cyan)]"
        checked={checked}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
      {label}
      {locked.has(field) && <Icon name="lock" size={14} class="text-purple" label="Kept on rescans" />}
    </label>
  );
}

// ─── Cover ──────────────────────────────────────────────────────────────────

/** The cover, "Change cover" and "Find details online". */
function CoverCard({ item, path, onFind }: { item: ItemDetail; path: string; onFind: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File) => {
    if (file.size > 10 * 1024 * 1024) {
      showToast("Covers can be at most 10 MB", "error");
      return;
    }
    setBusy(true);
    try {
      const updated = await api<ItemDetail>(`/items/${item.id}/cover`, { method: "PUT", body: file });
      showToast("Cover changed");
      applyUpdate(path, updated);
    } catch (err) {
      showToast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="card flex flex-col gap-5 rounded-card p-5 sm:flex-row sm:items-center md:p-6">
      <div class="w-32 shrink-0">
        <Cover url={item.coverUrl} title={item.title} class="rounded-2xl" />
      </div>
      <div class="flex min-w-0 flex-1 flex-col gap-3">
        <p class="text-sm text-dim">
          Search Audible, Google Books, Open Library or Apple Books for a description, cover, series
          {item.mediaType === "book" ? " and chapter timings" : ""}, then choose what to copy.
        </p>
        <div class="flex flex-wrap gap-3">
          <button type="button" class="btn-glow px-5 py-2" onClick={onFind}>
            <Icon name="travelExplore" size={18} /> Find details online
          </button>
          <button type="button" class="btn-ghost px-5 py-2" disabled={busy} onClick={() => input.current?.click()}>
            {busy ? <Spinner size={18} label="Uploading cover" /> : <Icon name="image" size={18} />} Change cover
          </button>
        </div>
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          class="hidden"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void upload(file);
          }}
        />
      </div>
    </div>
  );
}

// ─── Chapters ───────────────────────────────────────────────────────────────

interface ChapterRow {
  /** Stable key for the list. */
  key: number;
  start: string;
  title: string;
}

/**
 * Turn the editor's rows into chapters for the API, or explain what's wrong.
 * Each chapter ends where the next starts; the last ends with the book.
 */
export function rowsToChapters(
  rows: Array<{ start: string; title: string }>,
  duration: number,
): { chapters: Array<{ start: number; end: number; title: string }> } | { error: string } {
  if (rows.length === 0) return { error: "A book needs at least one chapter" };
  const starts: number[] = [];
  for (const [i, row] of rows.entries()) {
    const start = parseClock(row.start);
    if (start === null) return { error: `Chapter ${i + 1}: "${row.start}" isn't a time like 1:02:03` };
    if (start >= duration) return { error: `Chapter ${i + 1} starts after the book ends (${formatClock(duration)})` };
    if (i > 0 && start <= starts[i - 1]!) return { error: `Chapter ${i + 1} must start after chapter ${i}` };
    if (!row.title.trim()) return { error: `Chapter ${i + 1} needs a title` };
    starts.push(start);
  }
  if (starts[0] !== 0) return { error: "The first chapter must start at 0:00" };
  return {
    chapters: rows.map((row, i) => ({ start: starts[i]!, end: starts[i + 1] ?? duration, title: row.title.trim() })),
  };
}

function ChaptersEditor({ item, path, locked }: { item: ItemDetail; path: string; locked: boolean }) {
  const initial = () => item.chapters.map((c, i) => ({ key: i, start: formatClock(c.start), title: c.title }));
  const [rows, setRows] = useState<ChapterRow[]>(initial);
  const [nextKey, setNextKey] = useState(item.chapters.length);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const dirty = !same(
    rows.map(({ start, title }) => ({ start, title })),
    initial().map(({ start, title }) => ({ start, title })),
  );

  const update = (key: number, patch: Partial<ChapterRow>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const add = () => {
    const lastStart = parseClock(rows[rows.length - 1]?.start ?? "0") ?? 0;
    const start = rows.length === 0 ? 0 : Math.min(item.duration - 1, lastStart + 60);
    setRows([...rows, { key: nextKey, start: formatClock(start), title: `Chapter ${rows.length + 1}` }]);
    setNextKey(nextKey + 1);
  };

  const save = async () => {
    const result = rowsToChapters(rows, item.duration);
    if ("error" in result) {
      setError(new Error(result.error));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await api<ItemDetail>(`/items/${item.id}`, {
        method: "PATCH",
        json: { chapters: result.chapters },
      });
      showToast("Chapters saved");
      applyUpdate(path, updated);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section class="mt-10">
      <div class="mb-4 flex items-center justify-between gap-3 px-1">
        <h2 class="label-sm flex items-center gap-1.5 text-dim">
          Chapters
          {locked && <Icon name="lock" size={14} class="text-purple" label="Kept on rescans" />}
        </h2>
        <span class="text-sm text-dim">Book length {formatDuration(item.duration)}</span>
      </div>
      <div class="card rounded-card p-5 md:p-6">
        <ol class="flex flex-col gap-2">
          {rows.map((row, i) => (
            <li
              key={row.key}
              class="grid grid-cols-[1.5rem_5.5rem_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[2rem_6.5rem_minmax(0,1fr)_auto] sm:gap-3"
            >
              <span class="text-right text-sm tabular-nums text-dim">{i + 1}</span>
              <input
                class="input-ghost min-w-0 tabular-nums"
                aria-label={`Chapter ${i + 1} start`}
                value={row.start}
                inputMode="numeric"
                onInput={(e) => update(row.key, { start: e.currentTarget.value })}
              />
              <input
                class="input-ghost min-w-0"
                aria-label={`Chapter ${i + 1} title`}
                value={row.title}
                onInput={(e) => update(row.key, { title: e.currentTarget.value })}
              />
              <button
                type="button"
                class="btn-icon size-9"
                aria-label={`Remove chapter ${i + 1}`}
                onClick={() => setRows(rows.filter((r) => r.key !== row.key))}
              >
                <Icon name="remove" size={18} />
              </button>
            </li>
          ))}
        </ol>
        <div class="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" class="btn-ghost px-4 py-2 text-sm" onClick={add}>
            <Icon name="add" size={18} /> Add chapter
          </button>
          <span class="flex-1" />
          {dirty && (
            <button type="button" class="btn-ghost px-4 py-2 text-sm" onClick={() => setRows(initial())}>
              Discard
            </button>
          )}
          <button type="button" class="btn-glow px-5 py-2" disabled={!dirty || saving} onClick={save}>
            {saving ? "Saving…" : "Save chapters"}
          </button>
        </div>
        <div class="mt-3">
          <InlineError error={error} />
        </div>
        <p class="mt-3 text-xs text-dim">
          Times are from the start of the book (h:mm:ss). Each chapter runs until the next one starts.
        </p>
      </div>
    </section>
  );
}

// ─── History ────────────────────────────────────────────────────────────────

/** Labels for edited fields in the history. */
const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  subtitle: "Subtitle",
  description: "Description",
  authors: "Authors",
  narrators: "Narrators",
  translators: "Translators",
  series: "Series",
  genres: "Genres",
  tags: "Tags",
  publisher: "Publisher",
  publishedYear: "Year",
  publishedDate: "Release date",
  language: "Language",
  isbn: "ISBN",
  asin: "ASIN",
  explicit: "Explicit",
  abridged: "Abridged",
  chapters: "Chapters",
  cover: "Cover",
};

/** How each kind of change is shown. */
const SOURCES: Record<Edit["source"], { label: string; icon: IconName }> = {
  edit: { label: "Edited", icon: "edit" },
  match: { label: "Copied from a provider", icon: "travelExplore" },
  revert: { label: "Undid a change", icon: "undo" },
  cover: { label: "Changed the cover", icon: "image" },
};

/** A stored before/after value as short text. */
export function historyValue(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
    return "empty";
  }
  if (field === "cover") return "new image";
  if (field === "chapters" && Array.isArray(value))
    return `${value.length} ${value.length === 1 ? "chapter" : "chapters"}`;
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) {
    return value
      .map((v) =>
        typeof v === "object" && v && "name" in v
          ? (v as { sequence?: string | null }).sequence
            ? `${(v as { name: string }).name} #${(v as { sequence: string }).sequence}`
            : (v as { name: string }).name
          : String(v),
      )
      .join(" · "); // names can contain commas ("Mystery, Thriller & Suspense")
  }
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function History({ item, path }: { item: ItemDetail; path: string }) {
  const history = useResource<EditList>(`/items/${item.id}/edits`);
  const [undoing, setUndoing] = useState<number | null>(null);

  const undo = async (edit: Edit) => {
    setUndoing(edit.id);
    try {
      const r = await api<RevertResult>(`/items/${item.id}/edits/${edit.id}/revert`, { method: "POST" });
      const kept = r.skipped.filter((f) => f !== "cover").map((f) => FIELD_LABELS[f] ?? f);
      showToast(
        kept.length > 0 ? `Undone, except ${kept.join(", ")}: changed again since` : "Change undone",
        "info",
        kept.length > 0 ? 7000 : 4000,
      );
      applyUpdate(path, r.item);
    } catch (err) {
      showToast(errorMessage(err), "error");
    } finally {
      setUndoing(null);
    }
  };

  const edits = history.data?.edits ?? [];
  return (
    <section class="mt-10">
      <h2 class="label-sm mb-4 px-1 text-dim">History</h2>
      {history.error && !history.data ? <ErrorState error={history.error} onRetry={history.reload} /> : null}
      {history.data && edits.length === 0 && (
        <p class="card rounded-card p-5 text-sm text-dim md:p-6">
          No changes yet. Details come from the files' tags, metadata.json and folder names.
        </p>
      )}
      {edits.length > 0 && (
        <ol class="card flex flex-col divide-y divide-silver/10 rounded-card">
          {edits.map((edit) => {
            const source = SOURCES[edit.source];
            const fields = Object.keys(edit.after);
            const canUndo = can("edits.revert") && edit.revertedAt === null && edit.source !== "cover";
            return (
              <li key={edit.id} class="flex gap-4 p-5 md:p-6">
                <Icon name={source.icon} class="mt-0.5 shrink-0 text-cyan" />
                <div class="min-w-0 flex-1">
                  <p class="font-medium">{source.label}</p>
                  <p class="text-sm text-dim">
                    {edit.userEmail ?? (edit.source === "match" ? "Fill missing details" : "AuraWeb")} ·{" "}
                    {formatRelative(edit.at)}
                    {edit.revertedAt !== null && " · undone"}
                  </p>
                  <ul class="mt-2 flex flex-col gap-1 text-sm">
                    {fields.map((f) => (
                      <li key={f} class="[overflow-wrap:anywhere]">
                        <span class="text-dim">{FIELD_LABELS[f] ?? f}:</span>{" "}
                        {f !== "cover" && <span class="text-dim line-through">{historyValue(f, edit.before[f])}</span>}{" "}
                        {f !== "cover" && "→ "}
                        <span>{historyValue(f, edit.after[f])}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                {canUndo && (
                  <button
                    type="button"
                    class="btn-ghost shrink-0 self-start px-4 py-1.5 text-sm"
                    disabled={undoing !== null}
                    onClick={() => void undo(edit)}
                  >
                    {undoing === edit.id ? "Undoing…" : "Undo"}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

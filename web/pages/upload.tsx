/**
 * /upload: add audiobooks or podcast episodes from this computer.
 *
 * 1. Pick or drop folders (a book, an author's folder, or a whole library).
 * 2. Each book gets a card with its guessed Author / Title / Series / number
 *    (from folder names and metadata.json), editable, plus where it will be
 *    filed and whether any of its files are already in the library.
 * 3. Upload: files go straight to R2 in 50 MB parts, three at a time, with
 *    retries (lib/uploader.ts). Books appear about a minute after their last
 *    file lands, once the scanner has read them.
 *
 * Files already in the library with the same size are skipped. Contributors
 * never overwrite; admins can tick "Replace files that differ".
 *
 * Page state lives in module signals, so leaving the page mid-upload and
 * coming back shows the same progress (uploads keep going meanwhile).
 */
import { signal } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PathCheck } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { SubPageHeader } from "../components/rows";
import { Confirm } from "../components/sheet";
import { Empty, InlineError, Page, Spinner } from "../components/ui";
import { api, errorMessage, query } from "../lib/api";
import { formatBytes } from "../lib/format";
import { useDebounced } from "../lib/hooks";
import { invalidate, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { showToast } from "../lib/toast";
import {
  type PickedFile,
  type PlanFile,
  SKIP_TEXT,
  type UploadGroup,
  type UploadLibrary,
  applyMetadataJson,
  groupProblem,
  pickedFromDrop,
  pickedFromInput,
  planUpload,
  skippedFiles,
  targetFolder,
  uploadFiles,
} from "../lib/upload-plan";
import { type TaskView, type UploadItem, Uploader } from "../lib/uploader";

// ─── Page state (survives leaving the page) ─────────────────────────────────

const library = signal<UploadLibrary>("books");
const groups = signal<UploadGroup[]>([]);
/** Files in picked folders that had no audio. */
const ignored = signal(0);
/** Admins: overwrite files that are already there with a different size. */
const replace = signal(false);
const phase = signal<"plan" | "upload">("plan");
/** Files skipped at upload time because they were already in the library. */
const alreadyThere = signal(0);
/** The current batch's engine; a new one per "Upload more". */
const engine = signal<Uploader | null>(null);

/** Library folder prefix, for showing where things go. */
const PREFIX: Record<UploadLibrary, string> = { books: "audiobooks/", podcasts: "podcasts/" };

// Warn before closing the tab while files are still being sent.
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (engine.value?.busy) event.preventDefault();
  });
}

// ─── Page ───────────────────────────────────────────────────────────────────

export function UploadPage() {
  if (!can("upload")) {
    return (
      <Page narrow>
        <SubPageHeader title="Upload" />
        <Empty icon="block" title="Uploading is for contributors">
          Ask an admin to make you a contributor in Settings → People.
        </Empty>
      </Page>
    );
  }
  return (
    <Page narrow>
      <SubPageHeader title="Upload">
        Add audiobooks or podcast episodes from this computer. Books are filed as Author / Series / Title, the same
        layout the library already uses.
      </SubPageHeader>
      {phase.value === "plan" ? <PlanView /> : <ProgressView />}
    </Page>
  );
}

// ─── Planning ───────────────────────────────────────────────────────────────

function PlanView() {
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const lib = library.value;
  const list = groups.value;
  const problems = list.map((g) => groupProblem(lib, g));
  const files = list.flatMap(uploadFiles);
  const bytes = files.reduce((n, f) => n + f.file.size, 0);

  /** Plan newly picked files and merge them into the list (same folder → replaced). */
  const addPicked = async (picked: PickedFile[]) => {
    if (picked.length === 0) return;
    setReading(true);
    try {
      const plan = planUpload(lib, picked);
      const read = await Promise.all(plan.groups.map(applyMetadataJson));
      const ids = new Set(read.map((g) => g.id));
      groups.value = [...groups.value.filter((g) => !ids.has(g.id)), ...read];
      ignored.value += plan.ignored;
      if (read.length === 0) {
        showToast(
          lib === "books" ? "No audiobook files in what you picked" : "No episode files in what you picked",
          "error",
        );
      }
    } finally {
      setReading(false);
    }
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const items: UploadItem[] = [];
      let skipped = 0;
      for (const g of groups.value) {
        const folder = targetFolder(lib, g);
        // Check again now: the cards' answers may be a few minutes old.
        const check = await api<PathCheck>(`/uploads/check${query({ library: lib, folder })}`);
        const { same, differ, fresh } = compareWithLibrary(g, check);
        skipped += same.length + (replace.value ? 0 : differ.length);
        for (const f of fresh) items.push({ library: lib, path: folder + f.relative, file: f.file, group: g.id });
        if (replace.value && can("delete")) {
          for (const f of differ) {
            items.push({ library: lib, path: folder + f.relative, file: f.file, group: g.id, replace: true });
          }
        }
      }
      if (items.length === 0) {
        showToast("Everything you picked is already in the library");
        return;
      }
      const uploader = new Uploader();
      engine.value = uploader;
      alreadyThere.value = skipped;
      phase.value = "upload";
      uploader.add(items);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div class="mb-6 flex flex-wrap gap-2" role="group" aria-label="Library">
        {(["books", "podcasts"] as const).map((l) => (
          <button
            key={l}
            type="button"
            class="btn-ghost px-5 py-2"
            aria-pressed={lib === l}
            onClick={() => {
              if (lib === l) return;
              library.value = l;
              groups.value = []; // the grouping rules differ, so start over
              ignored.value = 0;
            }}
          >
            <Icon name={l === "books" ? "menuBook" : "podcasts"} size={18} />
            {l === "books" ? "Audiobooks" : "Podcasts"}
          </button>
        ))}
      </div>

      <DropZone library={lib} reading={reading} onPicked={addPicked} />

      {ignored.value > 0 && (
        <p class="mt-3 px-2 text-sm text-dim">
          {ignored.value} {ignored.value === 1 ? "file was" : "files were"} left out because{" "}
          {ignored.value === 1 ? "its folder has" : "their folders have"} no audio.
        </p>
      )}

      {list.length > 0 && (
        <>
          <div class="glass mt-8 flex flex-col gap-3 rounded-card p-5 sm:flex-row sm:items-center">
            <div class="min-w-0 flex-1 text-sm">
              <p class="font-medium">
                {files.length.toLocaleString()} {files.length === 1 ? "file" : "files"} · {formatBytes(bytes)}
              </p>
              {can("delete") ? (
                <label class="mt-1 flex items-center gap-2 text-dim">
                  <input
                    type="checkbox"
                    class="size-4 accent-[var(--color-cyan)]"
                    checked={replace.value}
                    onChange={(e) => (replace.value = e.currentTarget.checked)}
                  />
                  Replace files that are already there with a different size
                </label>
              ) : (
                <p class="mt-1 text-dim">Files already in the library are skipped.</p>
              )}
              <InlineError error={error} />
            </div>
            <button
              type="button"
              class="btn-glow shrink-0"
              disabled={busy || problems.some(Boolean) || files.length === 0}
              onClick={start}
            >
              <Icon name="cloudUpload" size={20} />
              {busy ? "Checking…" : "Upload"}
            </button>
          </div>
          {problems.some(Boolean) && (
            <p class="mt-2 px-2 text-sm text-error" role="status">
              Fix the highlighted {problems.filter(Boolean).length === 1 ? "card" : "cards"} first.
            </p>
          )}
          <div class="mb-3 mt-10 flex flex-wrap items-baseline justify-between gap-2 px-2">
            <h2 class="label-sm text-dim">
              {list.length}{" "}
              {lib === "books" ? (list.length === 1 ? "book" : "books") : list.length === 1 ? "show" : "shows"}
            </h2>
            <button
              type="button"
              class="text-sm text-dim hover:text-silver"
              onClick={() => {
                groups.value = [];
                ignored.value = 0;
              }}
            >
              Clear all
            </button>
          </div>
          <ul class="flex flex-col gap-4">
            {list.map((g, i) => (
              <GroupCard key={g.id} library={lib} group={g} problem={problems[i] ?? null} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** Drag-and-drop target with "Choose folders" / "Choose files" buttons. */
function DropZone({
  library: lib,
  reading,
  onPicked,
}: {
  library: UploadLibrary;
  reading: boolean;
  onPicked: (files: PickedFile[]) => void;
}) {
  const folderInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  // webkitdirectory isn't in Preact's attribute types; set it on the element.
  useEffect(() => {
    if (folderInput.current) folderInput.current.webkitdirectory = true;
  }, []);

  const fromInput = (input: HTMLInputElement) => {
    if (input.files) onPicked(pickedFromInput(input.files));
    input.value = ""; // picking the same folder again should work
  };

  return (
    <div
      class={`flex flex-col items-center gap-4 rounded-card border border-dashed px-6 py-12 text-center transition-colors ${
        over ? "border-cyan bg-cyan/5" : "border-silver/25"
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (e.dataTransfer) void pickedFromDrop(e.dataTransfer).then(onPicked);
      }}
    >
      {reading ? (
        <Spinner size={40} label="Reading folders" />
      ) : (
        <Icon name="driveFolderUpload" size={48} class="text-cyan" />
      )}
      <div>
        <p class="title-md">{lib === "books" ? "Drop book folders here" : "Drop show folders here"}</p>
        <p class="mt-1 text-sm text-dim">
          {lib === "books"
            ? "One book, an author's folder, or a whole library: books are found inside. CD 1 / Disc 2 folders stay with their book."
            : "One folder per show, with its episode files."}
        </p>
      </div>
      <div class="flex flex-wrap justify-center gap-3">
        <button type="button" class="btn-glow px-5 py-2" onClick={() => folderInput.current?.click()}>
          <Icon name="folder" size={18} /> Choose folders
        </button>
        <button type="button" class="btn-ghost px-5 py-2" onClick={() => fileInput.current?.click()}>
          <Icon name="uploadFile" size={18} /> Choose files
        </button>
      </div>
      <p class="max-w-md text-xs text-dim">
        Audible license files (.license.json) and encrypted .aax/.aaxc files are never uploaded.
      </p>
      <input ref={folderInput} type="file" multiple class="hidden" onChange={(e) => fromInput(e.currentTarget)} />
      <input ref={fileInput} type="file" multiple class="hidden" onChange={(e) => fromInput(e.currentTarget)} />
    </div>
  );
}

/** Files already in the library (same size), there with a different size, and new. */
function compareWithLibrary(g: UploadGroup, check: PathCheck | undefined) {
  const remote = new Map(check?.files.map((f) => [f.path, f.size]) ?? []);
  const same: PlanFile[] = [];
  const differ: PlanFile[] = [];
  const fresh: PlanFile[] = [];
  for (const f of uploadFiles(g)) {
    const size = remote.get(f.relative);
    if (size === undefined) fresh.push(f);
    else if (size === f.file.size) same.push(f);
    else differ.push(f);
  }
  return { same, differ, fresh };
}

/** Update one field of a group. */
function setField(id: string, field: "author" | "title" | "series" | "sequence", value: string) {
  groups.value = groups.value.map((g) => (g.id === id ? { ...g, [field]: value } : g));
}

/** One book or show: editable details, destination, files, and what's already there. */
function GroupCard({
  library: lib,
  group: g,
  problem,
}: {
  library: UploadLibrary;
  group: UploadGroup;
  problem: string | null;
}) {
  const folder = targetFolder(lib, g);
  const nameOk = lib === "books" ? !!g.author.trim() && !!g.title.trim() : !!g.title.trim();
  const checkPath = useDebounced(nameOk ? `/uploads/check${query({ library: lib, folder })}` : null, 500);
  const check = useResource<PathCheck>(checkPath);
  const { same, differ } = useMemo(() => compareWithLibrary(g, check.data), [g, check.data]);
  const files = uploadFiles(g);
  const left = skippedFiles(g);
  const bytes = files.reduce((n, f) => n + f.file.size, 0);
  const id = `g-${g.id.replace(/[^\w-]/g, "_")}`;

  return (
    <li class={`card rounded-card p-5 md:p-6 ${problem ? "border-error/60" : ""}`} aria-labelledby={`${id}-title`}>
      <div class="flex items-start gap-3">
        <Icon name={lib === "books" ? "menuBook" : "podcasts"} class="mt-0.5 text-cyan" />
        <div class="min-w-0 flex-1">
          <p id={`${id}-title`} class="truncate font-medium">
            {g.title || "Untitled"}
          </p>
          <p class="truncate text-xs text-dim">From {g.source || "loose files"}</p>
        </div>
        <button
          type="button"
          class="btn-icon -mr-2 -mt-2 size-10"
          aria-label={`Remove ${g.title || "this book"}`}
          onClick={() => (groups.value = groups.value.filter((x) => x.id !== g.id))}
        >
          <Icon name="close" size={20} />
        </button>
      </div>

      <div class="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {lib === "books" ? (
          <>
            <Field
              id={`${id}-author`}
              label="Author"
              value={g.author}
              onInput={(v) => setField(g.id, "author", v)}
              required
            />
            <Field
              id={`${id}-name`}
              label="Title"
              value={g.title}
              onInput={(v) => setField(g.id, "title", v)}
              required
            />
            <Field
              id={`${id}-series`}
              label="Series"
              value={g.series}
              onInput={(v) => setField(g.id, "series", v)}
              placeholder="None"
            />
            <Field
              id={`${id}-seq`}
              label="Number in series"
              value={g.sequence}
              onInput={(v) => setField(g.id, "sequence", v)}
              placeholder="e.g. 2"
              inputMode="decimal"
            />
          </>
        ) : (
          <Field id={`${id}-name`} label="Show" value={g.title} onInput={(v) => setField(g.id, "title", v)} required />
        )}
      </div>

      <p class="mt-4 text-xs text-dim">
        Goes to <span class="font-mono text-silver [overflow-wrap:anywhere]">{PREFIX[lib] + folder}</span>
      </p>
      <p class="mt-1 text-sm text-dim">
        {files.length} {files.length === 1 ? "file" : "files"} · {formatBytes(bytes)}
        {check.loading && " · checking the library…"}
      </p>
      {check.data?.exists && (
        <p class="mt-1 flex items-start gap-2 text-sm text-purple">
          <Icon name="info" size={18} class="mt-px" />
          <span>
            {same.length === files.length
              ? "Already in the library — nothing new to upload."
              : `This folder is already in the library.${same.length > 0 ? ` ${same.length} matching ${same.length === 1 ? "file is" : "files are"} skipped.` : ""}`}
            {differ.length > 0 &&
              ` ${differ.length} ${differ.length === 1 ? "file is" : "files are"} there with a different size: ${
                can("delete") ? "tick Replace below to overwrite." : "only an admin can replace them."
              }`}
          </span>
        </p>
      )}
      {left.length > 0 && (
        <details class="mt-2 text-sm text-dim">
          <summary class="cursor-pointer hover:text-silver">
            {left.length} {left.length === 1 ? "file stays" : "files stay"} on this computer
          </summary>
          <ul class="mt-2 flex flex-col gap-1 pl-4">
            {left.map((f) => (
              <li key={f.relative} class="[overflow-wrap:anywhere]">
                <span class="text-silver">{f.relative}</span> — {SKIP_TEXT[f.skip!]}
              </li>
            ))}
          </ul>
        </details>
      )}
      {problem && (
        <p class="mt-3 flex items-center gap-2 text-sm text-error" role="alert">
          <Icon name="error" size={18} /> {problem}
        </p>
      )}
    </li>
  );
}

/** Labelled ghost input. */
function Field({
  id,
  label,
  value,
  onInput,
  ...rest
}: {
  id: string;
  label: string;
  value: string;
  onInput: (value: string) => void;
  required?: boolean;
  placeholder?: string;
  inputMode?: "decimal" | "text";
}) {
  return (
    <div>
      <label for={id} class="label-sm text-dim">
        {label}
      </label>
      <input
        id={id}
        class="input-ghost"
        value={value}
        maxLength={180}
        aria-invalid={rest.required && !value.trim() ? true : undefined}
        onInput={(e) => onInput(e.currentTarget.value)}
        {...rest}
      />
    </div>
  );
}

// ─── Progress ───────────────────────────────────────────────────────────────

function ProgressView() {
  const uploader = engine.value!;
  const tasks = useTasks(uploader);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const lib = library.value;

  const size = tasks.reduce((n, t) => n + t.size, 0);
  const sent = tasks.reduce((n, t) => n + t.sent, 0);
  const done = tasks.filter((t) => t.state === "done").length;
  const failed = tasks.filter((t) => t.state === "failed");
  const cancelled = tasks.some((t) => t.state === "cancelled");
  const busy = uploader.busy;
  const percent = size > 0 ? Math.round((sent / size) * 100) : 100;

  /** Back to an empty plan for the next batch. */
  const another = () => {
    engine.value = null;
    groups.value = [];
    ignored.value = 0;
    phase.value = "plan";
    invalidate("/uploads/check", "/library/ingest", "/home", "/items");
  };

  return (
    <>
      <div class="card rounded-card p-5 md:p-6" aria-live="polite">
        <div class="flex items-baseline justify-between gap-4">
          <p class="title-md">
            {busy
              ? percent >= 100
                ? "Finishing…"
                : "Uploading…"
              : cancelled
                ? "Upload stopped"
                : failed.length > 0
                  ? "Some files didn't upload"
                  : "All done"}
          </p>
          <p class="text-sm tabular-nums text-dim">{percent}%</p>
        </div>
        <div
          class="progress-line mt-4"
          role="progressbar"
          aria-label="Upload progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
        <p class="mt-3 text-sm text-dim">
          {done.toLocaleString()} of {tasks.length.toLocaleString()} files · {formatBytes(sent)} of {formatBytes(size)}
          {alreadyThere.value > 0 && ` · ${alreadyThere.value} already in the library`}
        </p>
        {!busy && !cancelled && failed.length === 0 && (
          <p class="mt-3 text-sm">
            New {lib === "books" ? "books appear" : "episodes appear"} in the library about a minute after their last
            file arrives.
          </p>
        )}
        <div class="mt-5 flex flex-wrap gap-3">
          {busy && (
            <button type="button" class="btn-ghost" onClick={() => setConfirmCancel(true)}>
              <Icon name="cancel" size={18} /> Stop
            </button>
          )}
          {!busy && failed.length > 0 && (
            <button type="button" class="btn-glow" onClick={() => uploader.retryFailed()}>
              <Icon name="refresh" size={18} /> Retry {failed.length} failed
            </button>
          )}
          {!busy && (
            <button type="button" class={failed.length > 0 ? "btn-ghost" : "btn-glow"} onClick={another}>
              <Icon name="add" size={18} /> Upload more
            </button>
          )}
          {can("library.ingest.view") && (
            <a href="/settings/ingest" class="btn-ghost">
              <Icon name="manageSearch" size={18} /> Ingest status
            </a>
          )}
        </div>
      </div>

      <ul class="mt-6 flex flex-col gap-3">
        {groups.value.map((g) => (
          <GroupProgress key={g.id} group={g} tasks={tasks.filter((t) => t.group === g.id)} />
        ))}
      </ul>

      <Confirm
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title="Stop uploading?"
        confirmLabel="Stop"
        destructive
        onConfirm={async () => {
          await uploader.cancel();
          showToast("Upload stopped");
        }}
      >
        Files already finished stay in the library. Partly sent files are dropped; upload them again to finish.
      </Confirm>
    </>
  );
}

/** Progress of one book: a bar, a count, and any files that failed. */
function GroupProgress({ group: g, tasks }: { group: UploadGroup; tasks: TaskView[] }) {
  if (tasks.length === 0) return null; // everything in it was already there
  const size = tasks.reduce((n, t) => n + t.size, 0);
  const sent = tasks.reduce((n, t) => n + t.sent, 0);
  const done = tasks.filter((t) => t.state === "done").length;
  const failed = tasks.filter((t) => t.state === "failed");
  const active = tasks.some((t) => t.state === "uploading" || t.state === "starting" || t.state === "completing");
  const percent = size > 0 ? Math.round((sent / size) * 100) : 100;
  const status =
    done === tasks.length
      ? "Done"
      : failed.length > 0
        ? `${failed.length} failed`
        : tasks.every((t) => t.state === "cancelled")
          ? "Stopped"
          : active
            ? `${done} of ${tasks.length} files`
            : "Waiting";

  return (
    <li class="card rounded-card p-4 md:px-6">
      <div class="flex items-center gap-3">
        <Icon
          name={done === tasks.length ? "checkCircle" : failed.length > 0 ? "error" : "cloudUpload"}
          size={20}
          class={done === tasks.length ? "text-cyan" : failed.length > 0 ? "text-error" : "text-dim"}
        />
        <p class="min-w-0 flex-1 truncate font-medium">{g.title || "Untitled"}</p>
        <p class="shrink-0 text-sm tabular-nums text-dim">{status}</p>
      </div>
      <div class="progress-line mt-3" aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </div>
      {failed.length > 0 && (
        <ul class="mt-3 flex flex-col gap-1 text-sm">
          {failed.map((t) => (
            <li key={t.id} class="text-error [overflow-wrap:anywhere]">
              {t.path.slice(t.path.lastIndexOf("/") + 1)}: {t.error ?? errorMessage(null)}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

// ─── Hooks ──────────────────────────────────────────────────────────────────

/** The uploader's tasks, re-rendered at most once per frame. */
function useTasks(uploader: Uploader): TaskView[] {
  const [tasks, setTasks] = useState(uploader.tasks);
  useEffect(() => {
    let frame = 0;
    const off = uploader.onChange(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setTasks(uploader.tasks);
      });
    });
    setTasks(uploader.tasks);
    return () => {
      off();
      cancelAnimationFrame(frame);
    };
  }, [uploader]);
  return tasks;
}

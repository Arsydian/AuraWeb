/**
 * /search?q=…: search titles, people, series and descriptions as you type.
 * The query is kept in the URL so Back returns to the same results.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import type { SearchResult } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { ItemGrid } from "../components/item-card";
import { GridSkeleton } from "../components/library";
import { Avatar, ErrorState, Page, SectionHeader } from "../components/ui";
import { useResource } from "../lib/resource";

/** Wait this long after the last keystroke before searching. */
const DEBOUNCE_MS = 250;

export function SearchPage() {
  const location = useLocation();
  const urlQuery = location.query.q ?? "";
  const [text, setText] = useState(urlQuery);
  const input = useRef<HTMLInputElement>(null);

  // Keep the URL in step with the box (replace: typing shouldn't fill history).
  useEffect(() => {
    const trimmed = text.trim();
    if (trimmed === urlQuery) return;
    const id = setTimeout(() => {
      location.route(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search", true);
    }, DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [text]);

  // Back/forward changes the URL: show that query in the box.
  useEffect(() => setText((t) => (t.trim() === urlQuery ? t : urlQuery)), [urlQuery]);

  useEffect(() => input.current?.focus(), []);

  const results = useResource<SearchResult>(urlQuery ? `/search?q=${encodeURIComponent(urlQuery)}` : null);
  const data = results.data;
  const nothing = data && data.items.length === 0 && data.people.length === 0 && data.series.length === 0;

  return (
    <Page>
      <h1 class="headline-lg mb-6">Search</h1>
      <form role="search" class="relative mb-10" onSubmit={(e) => e.preventDefault()}>
        <Icon name="search" size={28} class="absolute left-0 top-1/2 -translate-y-1/2 text-dim" />
        <input
          ref={input}
          type="search"
          class="input-ghost pl-10 text-xl md:text-2xl"
          placeholder="Titles, authors, narrators, series…"
          aria-label="Search the library"
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          enterKeyHint="search"
          autoComplete="off"
        />
      </form>

      {!urlQuery && (
        <p class="text-dim">
          Search finds words in titles, people, series, genres and descriptions. Partial words work too.
        </p>
      )}
      {results.loading && <GridSkeleton count={6} />}
      {results.error && !data ? <ErrorState error={results.error} onRetry={results.reload} /> : null}
      {nothing && <p class="text-dim">Nothing matches “{urlQuery}”.</p>}

      {data && data.people.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="People" />
          <div class="flex flex-wrap gap-3">
            {data.people.map((p) => (
              <a
                key={p.id}
                href={`/person/${p.id}`}
                class="card flex items-center gap-3 rounded-full py-2 pl-2 pr-5 hover:bg-surface"
              >
                <Avatar name={p.name} size={40} />
                <span>
                  <span class="block font-medium">{p.name}</span>
                  <span class="block text-xs tracking-wide text-dim">
                    {p.roles.join(", ")} · {p.itemCount}
                  </span>
                </span>
              </a>
            ))}
          </div>
        </section>
      )}

      {data && data.series.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="Series" />
          <div class="flex flex-wrap gap-3">
            {data.series.map((s) => (
              <a
                key={s.id}
                href={`/series/${s.id}`}
                class="card flex items-center gap-3 rounded-full px-5 py-3 hover:bg-surface"
              >
                <Icon name="collectionsBookmark" size={20} class="text-cyan" />
                <span class="font-medium">{s.name}</span>
                <span class="text-sm text-dim">{s.itemCount}</span>
              </a>
            ))}
          </div>
        </section>
      )}

      {data && data.items.length > 0 && (
        <section>
          <SectionHeader title="Books and Shows" />
          <ItemGrid items={data.items} />
        </section>
      )}
    </Page>
  );
}

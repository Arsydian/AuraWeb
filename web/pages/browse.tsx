/**
 * Browsing pages:
 *   /browse?genre=…&sort=…   the book grid, optionally for one genre
 *   /person/:id              an author's or narrator's books
 *   /series/:id              a series in reading order
 */
import { useLocation, useRoute } from "preact-iso";
import type { ItemSummary, PersonDetail, SeriesDetail } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { ItemGrid, itemHref } from "../components/item-card";
import { BrowseGrid, GridSkeleton } from "../components/library";
import { Avatar, BackButton, ErrorState, Page, SectionHeader } from "../components/ui";
import { formatDuration } from "../lib/format";
import { useResource } from "../lib/resource";

/** /browse: all books, or one genre. */
export function BrowsePage() {
  const { query } = useLocation();
  const genre = query.genre || undefined;
  return (
    <Page>
      <div class="mb-8 flex items-center gap-2">
        <BackButton />
        <h1 class="headline-lg">{genre ?? "All Audiobooks"}</h1>
      </div>
      <BrowseGrid library="books" genre={genre} />
    </Page>
  );
}

/** /person/:id: books by or read by someone. */
export function PersonPage() {
  const { params } = useRoute();
  const person = useResource<PersonDetail>(`/people/${encodeURIComponent(params.id!)}`);
  const data = person.data;
  return (
    <Page>
      <div class="mb-8 flex items-center gap-2">
        <BackButton />
      </div>
      {person.error && !data ? <ErrorState error={person.error} onRetry={person.reload} /> : null}
      {!data && person.loading && <GridSkeleton />}
      {data && (
        <>
          <header class="mb-12 flex items-center gap-5">
            <Avatar name={data.name} size={72} />
            <div>
              <h1 class="headline-lg">{data.name}</h1>
              <p class="mt-1 text-dim">
                {[
                  data.asAuthor.length > 0 &&
                    `${data.asAuthor.length} ${data.asAuthor.length === 1 ? "book" : "books"}`,
                  data.asNarrator.length > 0 && `narrated ${data.asNarrator.length}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </header>
          {data.asAuthor.length > 0 && (
            <section class="mb-12">
              <SectionHeader title="Books" />
              <ItemGrid items={data.asAuthor} />
            </section>
          )}
          {data.asNarrator.length > 0 && (
            <section>
              <SectionHeader title="Narrated" />
              <ItemGrid items={data.asNarrator} />
            </section>
          )}
        </>
      )}
    </Page>
  );
}

/** The first book in reading order that isn't finished. */
function nextInSeries(items: ItemSummary[]): ItemSummary | null {
  return items.find((i) => !i.progress?.isFinished) ?? null;
}

/** /series/:id: the series in order, with a button for the next book. */
export function SeriesPage() {
  const { params } = useRoute();
  const series = useResource<SeriesDetail>(`/series/${encodeURIComponent(params.id!)}`);
  const data = series.data;
  const sequenceOf = (item: ItemSummary) => item.series.find((s) => s.id === data?.id)?.sequence ?? null;
  const next = data ? nextInSeries(data.items) : null;
  const total = data?.items.reduce((sum, i) => sum + i.duration, 0) ?? 0;

  return (
    <Page>
      <div class="mb-8 flex items-center gap-2">
        <BackButton />
      </div>
      {series.error && !data ? <ErrorState error={series.error} onRetry={series.reload} /> : null}
      {!data && series.loading && <GridSkeleton />}
      {data && (
        <>
          <header class="mb-10 flex flex-wrap items-end justify-between gap-6">
            <div>
              <p class="label-sm flex items-center gap-2 text-cyan">
                <Icon name="collectionsBookmark" size={18} /> Series
              </p>
              <h1 class="headline-lg mt-2">{data.name}</h1>
              <p class="mt-1 text-dim">
                {data.items.length} {data.items.length === 1 ? "book" : "books"} · {formatDuration(total)}
              </p>
            </div>
            {next && (
              <a href={itemHref(next.id)} class="btn-glow">
                <Icon name="play" size={20} />
                {next.progress ? "Continue" : data.items[0]?.id === next.id ? "Start the series" : "Next book"}
                {sequenceOf(next) && <span class="text-dim">· #{sequenceOf(next)}</span>}
              </a>
            )}
          </header>
          <ItemGrid items={data.items} badges={(item) => (sequenceOf(item) ? `#${sequenceOf(item)}` : null)} />
        </>
      )}
    </Page>
  );
}

/**
 * Library home pages, laid out like Aura's library screen.
 *
 *   /          Audiobooks: Continue Listening, next in series, genres,
 *              recently added, then the whole library as a grid.
 *   /podcasts  Podcasts: episodes in progress, new episodes, all shows.
 */
import type { Home } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { ContinueCard, Shelf, ShelfItem } from "../components/item-card";
import { BrowseGrid, EpisodeRow, LibraryHeader } from "../components/library";
import { Chip, Empty, ErrorState, Page, SectionHeader } from "../components/ui";
import { useResource } from "../lib/resource";
import { can } from "../lib/session";

/** /: the audiobook library. */
export function BooksHome() {
  const home = useResource<Home>("/home");
  const genres = useResource<{ genres: Array<{ name: string; count: number }> }>("/genres?library=books");
  const data = home.data;
  const libraryEmpty = data !== undefined && data.recentlyAdded.length === 0;

  return (
    <Page>
      <LibraryHeader active="books" />
      {home.error && !data ? <ErrorState error={home.error} onRetry={home.reload} /> : null}
      {!data && home.loading && <HomeSkeleton />}

      {libraryEmpty && (
        <Empty icon="libraryMusic" title="Your library is empty">
          {can("upload") ? (
            <>
              Books appear here a minute after their files reach the library.{" "}
              <a href="/upload" class="text-cyan underline-offset-4 hover:underline">
                Upload a book
              </a>{" "}
              or copy your collection with rclone (docs/migration.md).
            </>
          ) : (
            "Books appear here once someone in your household adds them."
          )}
        </Empty>
      )}

      {data && data.continueListening.length > 0 && (
        <section class="mb-12" aria-labelledby="continue-title">
          <h2 id="continue-title" class="headline-lg mb-5">
            Continue Listening
          </h2>
          <Shelf label="Continue listening">
            {data.continueListening.map((item) => (
              <ContinueCard key={item.id} item={item} />
            ))}
          </Shelf>
        </section>
      )}

      {data && data.continueSeries.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="Next in Your Series" />
          <Shelf label="Next in your series">
            {data.continueSeries.map((item) => (
              <ShelfItem key={item.id} item={item} />
            ))}
          </Shelf>
        </section>
      )}

      {genres.data && genres.data.genres.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="Genres" />
          <div class="no-scrollbar -mx-[var(--margin)] flex gap-3 overflow-x-auto px-[var(--margin)] pb-1">
            {genres.data.genres.map((g, i) => (
              <Chip key={g.name} index={i} href={`/browse?genre=${encodeURIComponent(g.name)}`}>
                {g.name}
                <span class="text-xs opacity-70">{g.count}</span>
              </Chip>
            ))}
          </div>
        </section>
      )}

      {data && data.recentlyAdded.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="Recently Added" href="/browse?sort=added" />
          <Shelf label="Recently added">
            {data.recentlyAdded.map((item) => (
              <ShelfItem key={item.id} item={item} />
            ))}
          </Shelf>
        </section>
      )}

      {!libraryEmpty && data && (
        <section aria-labelledby="all-title">
          <h2 id="all-title" class="title-md mb-4 md:text-[1.75rem] md:leading-9">
            All Audiobooks
          </h2>
          <BrowseGrid library="books" />
        </section>
      )}
    </Page>
  );
}

/** /podcasts: shows and episodes. */
export function PodcastsHome() {
  const home = useResource<Home>("/home");
  const data = home.data;

  return (
    <Page>
      <LibraryHeader active="podcasts" />
      {home.error && !data ? <ErrorState error={home.error} onRetry={home.reload} /> : null}
      {!data && home.loading && <HomeSkeleton />}

      {can("podcast.subscribe") && (
        <div class="-mt-4 mb-10 flex justify-end">
          <a href="/podcasts/add" class="btn-glow">
            <Icon name="add" size={20} /> Add podcast
          </a>
        </div>
      )}

      {data && data.continueEpisodes.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="Continue Listening" />
          <div class="grid gap-3 lg:grid-cols-2">
            {data.continueEpisodes.map((ep) => (
              <EpisodeRow
                key={ep.id}
                episode={ep}
                show={{ id: ep.itemId, title: ep.showTitle, coverUrl: ep.coverUrl }}
                withShow
              />
            ))}
          </div>
        </section>
      )}

      {data && data.newEpisodes.length > 0 && (
        <section class="mb-12">
          <SectionHeader title="New Episodes" />
          <div class="grid gap-3 lg:grid-cols-2">
            {data.newEpisodes.slice(0, 12).map((ep) => (
              <EpisodeRow
                key={ep.id}
                episode={ep}
                show={{ id: ep.itemId, title: ep.showTitle, coverUrl: ep.coverUrl }}
                withShow
              />
            ))}
          </div>
        </section>
      )}

      {data && (
        <section>
          <SectionHeader title="Shows" />
          <BrowseGrid library="podcasts" showStatus={false} />
        </section>
      )}
    </Page>
  );
}

/** Placeholder while /home loads. */
function HomeSkeleton() {
  return (
    <div aria-hidden="true">
      <div class="skeleton mb-5 h-9 w-64 rounded-full" />
      <div class="flex gap-4 overflow-hidden">
        {[0, 1].map((i) => (
          <div key={i} class="skeleton h-52 w-[min(85vw,30rem)] shrink-0 rounded-card" />
        ))}
      </div>
    </div>
  );
}

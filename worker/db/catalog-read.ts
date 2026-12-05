/**
 * Catalog queries behind the browse, detail, home and search endpoints.
 *
 * Every list goes through summarize(), which loads people, series, the
 * caller's progress and podcast episode counts for a page of items in one D1
 * batch. Id lists are passed as a single JSON parameter and expanded with
 * json_each(), so pages never hit D1's 100-parameter limit and there's no
 * per-item query.
 *
 * URLs in responses are relative to the server origin ("/api/v1/…"); the web
 * app uses them as-is and Aura prefixes its server URL.
 */
import type {
  Chapter,
  Episode,
  EpisodeWithShow,
  Home,
  ItemDetail,
  ItemList,
  ItemListQuery,
  ItemSummary,
  PersonDetail,
  PersonRef,
  Progress,
  SearchResult,
  SeriesDetail,
  SeriesRef,
  Track,
} from "../../shared/schemas";
import { ftsQuery } from "./fts";
import { jsonArray, likePattern } from "./sql";

// ─── Row types ───────────────────────────────────────────────────────────────

/** A row of the items table. */
export interface ItemRow {
  id: string;
  library_id: string;
  media_type: "book" | "podcast";
  folder: string;
  title: string;
  sort_title: string;
  subtitle: string | null;
  description: string | null;
  publisher: string | null;
  published_year: string | null;
  published_date: string | null;
  language: string | null;
  isbn: string | null;
  asin: string | null;
  explicit: number;
  abridged: number;
  genres: string;
  tags: string;
  duration: number;
  size: number;
  track_count: number;
  cover_key: string | null;
  cover_etag: string | null;
  locked_fields: string;
  status: "ready" | "unsupported";
  status_detail: string | null;
  added_at: number;
  updated_at: number;
  added_by: string | null;
}

/** A row of media_progress. */
export interface ProgressRow {
  user_id: string;
  item_id: string;
  episode_id: string;
  position: number;
  duration: number;
  progress: number;
  is_finished: number;
  started_at: number;
  finished_at: number | null;
  client_updated_at: number;
  updated_at: number;
}

/** A row of episodes. */
interface EpisodeRow {
  id: string;
  item_id: string;
  title: string;
  description: string | null;
  pub_date: number | null;
  season: string | null;
  episode: string | null;
  duration: number;
  status: Episode["status"];
  error: string | null;
  r2_key: string | null;
  mime: string | null;
  size: number | null;
  chapters: string;
}

// ─── Mapping helpers ─────────────────────────────────────────────────────────

/**
 * Cover URL with a version parameter taken from the image's ETag, so the
 * browser can cache covers for a long time and still see a replaced cover.
 */
export function coverUrl(itemId: string, coverEtag: string | null, coverKey: string | null): string | null {
  if (!coverKey) return null;
  return `/api/v1/items/${itemId}/cover?v=${encodeURIComponent((coverEtag ?? "0").replace(/"/g, "").slice(0, 12))}`;
}

/** Map a progress row to the API shape. */
export function toProgress(row: ProgressRow): Progress {
  return {
    itemId: row.item_id,
    episodeId: row.episode_id === "" ? null : row.episode_id,
    position: row.position,
    duration: row.duration,
    progress: row.progress,
    isFinished: row.is_finished === 1,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    clientUpdatedAt: row.client_updated_at,
    updatedAt: row.updated_at,
  };
}

/** Map an episode row to the API shape. */
function toEpisode(row: EpisodeRow, progress: Map<string, Progress>): Episode {
  return {
    id: row.id,
    itemId: row.item_id,
    title: row.title,
    description: row.description,
    pubDate: row.pub_date,
    season: row.season,
    episode: row.episode,
    duration: row.duration,
    status: row.status,
    error: row.error,
    audioUrl: row.r2_key ? `/api/v1/episodes/${row.id}/audio` : null,
    mime: row.mime,
    size: row.size,
    chapters: jsonArray<{ start: number; end: number; title: string }>(row.chapters).map((c, index) => ({
      index,
      ...c,
    })),
    progress: progress.get(`${row.item_id}:${row.id}`) ?? null,
  };
}

/** Run a statement and return its rows. */
async function rows<T>(stmt: D1PreparedStatement): Promise<T[]> {
  return (await stmt.all<T>()).results;
}

// ─── Summaries ───────────────────────────────────────────────────────────────

/**
 * Build ItemSummary objects for item rows, preserving their order.
 * @param userId whose progress to attach
 */
export async function summarize(db: D1Database, userId: string, items: ItemRow[]): Promise<ItemSummary[]> {
  if (items.length === 0) return [];
  const ids = JSON.stringify(items.map((i) => i.id));
  const podcastIds = JSON.stringify(items.filter((i) => i.media_type === "podcast").map((i) => i.id));
  const [peopleRes, seriesRes, progressRes, episodeRes] = await db.batch([
    db
      .prepare(
        `SELECT ip.item_id, ip.role, p.id, p.name FROM item_people ip JOIN people p ON p.id = ip.person_id
         WHERE ip.item_id IN (SELECT value FROM json_each(?1)) AND ip.role IN ('author', 'narrator')
         ORDER BY ip.position`,
      )
      .bind(ids),
    db
      .prepare(
        `SELECT s.item_id, r.id, r.name, s.sequence FROM item_series s JOIN series r ON r.id = s.series_id
         WHERE s.item_id IN (SELECT value FROM json_each(?1))`,
      )
      .bind(ids),
    db
      .prepare(
        `SELECT * FROM media_progress WHERE user_id = ?1 AND episode_id = ''
         AND item_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(userId, ids),
    db
      .prepare(
        `SELECT item_id, COUNT(*) AS n, MAX(pub_date) AS latest FROM episodes
         WHERE item_id IN (SELECT value FROM json_each(?1)) AND r2_key IS NOT NULL GROUP BY item_id`,
      )
      .bind(podcastIds),
  ]);

  const people = new Map<string, { authors: PersonRef[]; narrators: PersonRef[] }>();
  for (const r of (peopleRes?.results ?? []) as Array<{ item_id: string; role: string; id: string; name: string }>) {
    const entry = people.get(r.item_id) ?? { authors: [], narrators: [] };
    (r.role === "author" ? entry.authors : entry.narrators).push({ id: r.id, name: r.name });
    people.set(r.item_id, entry);
  }
  const series = new Map<string, SeriesRef[]>();
  for (const r of (seriesRes?.results ?? []) as Array<{
    item_id: string;
    id: string;
    name: string;
    sequence: string | null;
  }>) {
    series.set(r.item_id, [...(series.get(r.item_id) ?? []), { id: r.id, name: r.name, sequence: r.sequence }]);
  }
  const progress = new Map(((progressRes?.results ?? []) as ProgressRow[]).map((r) => [r.item_id, toProgress(r)]));
  const episodes = new Map(
    ((episodeRes?.results ?? []) as Array<{ item_id: string; n: number; latest: number | null }>).map((r) => [
      r.item_id,
      r,
    ]),
  );

  return items.map((i): ItemSummary => {
    const summary: ItemSummary = {
      id: i.id,
      libraryId: i.library_id,
      mediaType: i.media_type,
      title: i.title,
      subtitle: i.subtitle,
      authors: people.get(i.id)?.authors ?? [],
      narrators: people.get(i.id)?.narrators ?? [],
      series: series.get(i.id) ?? [],
      genres: jsonArray(i.genres),
      duration: i.duration,
      coverUrl: coverUrl(i.id, i.cover_etag, i.cover_key),
      addedAt: i.added_at,
      status: i.status,
      progress: progress.get(i.id) ?? null,
    };
    if (i.media_type === "podcast") {
      summary.episodeCount = episodes.get(i.id)?.n ?? 0;
      summary.latestEpisodeAt = episodes.get(i.id)?.latest ?? null;
    }
    return summary;
  });
}

/** Load item rows by id, in the order given (missing ids are skipped). */
async function itemsByIds(db: D1Database, ids: string[]): Promise<ItemRow[]> {
  if (ids.length === 0) return [];
  const found = await rows<ItemRow>(
    db.prepare("SELECT * FROM items WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)),
  );
  const byId = new Map(found.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is ItemRow => !!r);
}

// ─── Browse ──────────────────────────────────────────────────────────────────

/** Default direction for each sort (most useful first). */
const DEFAULT_ORDER: Record<ItemListQuery["sort"], "asc" | "desc"> = {
  title: "asc",
  author: "asc",
  added: "desc",
  duration: "desc",
  recent: "desc",
};

/**
 * One page of a library, filtered and sorted. The cursor is an offset: a
 * household library is a few thousand items at most, so offset paging is
 * simple and fast enough, and it works for every sort order.
 */
export async function listItems(db: D1Database, userId: string, q: ItemListQuery): Promise<ItemList> {
  const where: string[] = ["i.library_id = ?"];
  const params: unknown[] = [q.library];

  if (q.genre) {
    where.push("EXISTS (SELECT 1 FROM json_each(i.genres) g WHERE g.value = ? COLLATE NOCASE)");
    params.push(q.genre);
  }
  for (const [role, personId] of [
    ["author", q.author],
    ["narrator", q.narrator],
  ] as const) {
    if (personId) {
      where.push("EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = i.id AND ip.person_id = ? AND ip.role = ?)");
      params.push(personId, role);
    }
  }
  if (q.series) {
    where.push("EXISTS (SELECT 1 FROM item_series s WHERE s.item_id = i.id AND s.series_id = ?)");
    params.push(q.series);
  }
  if (q.status === "in-progress") where.push("mp.is_finished = 0 AND mp.position > 0");
  if (q.status === "finished") where.push("mp.is_finished = 1");
  if (q.status === "not-started") where.push("(mp.item_id IS NULL OR (mp.is_finished = 0 AND mp.position = 0))");

  const dir = (q.order ?? DEFAULT_ORDER[q.sort]) === "asc" ? "ASC" : "DESC";
  const orderBy: Record<ItemListQuery["sort"], string> = {
    title: `i.sort_title ${dir}`,
    author: `(SELECT p.sort_name FROM item_people ip JOIN people p ON p.id = ip.person_id
               WHERE ip.item_id = i.id AND ip.role = 'author' ORDER BY ip.position LIMIT 1) ${dir} NULLS LAST,
             i.sort_title ASC`,
    added: `i.added_at ${dir}`,
    duration: `i.duration ${dir}`,
    // Books: most recently listened first. Shows: newest episode first.
    recent:
      q.library === "podcasts"
        ? `(SELECT MAX(pub_date) FROM episodes e WHERE e.item_id = i.id) ${dir} NULLS LAST`
        : `mp.updated_at ${dir} NULLS LAST, i.added_at DESC`,
  };

  const from = `FROM items i LEFT JOIN media_progress mp
                  ON mp.user_id = ? AND mp.item_id = i.id AND mp.episode_id = ''
                WHERE ${where.join(" AND ")}`;
  const offset = Math.max(0, Number.parseInt(q.cursor ?? "0", 10) || 0);
  const [page, count] = await db.batch([
    db
      .prepare(`SELECT i.* ${from} ORDER BY ${orderBy[q.sort]}, i.id LIMIT ? OFFSET ?`)
      .bind(userId, ...params, q.limit, offset),
    db.prepare(`SELECT COUNT(*) AS n ${from}`).bind(userId, ...params),
  ]);
  const items = (page?.results ?? []) as ItemRow[];
  const total = (count?.results[0] as { n: number } | undefined)?.n ?? 0;
  return {
    items: await summarize(db, userId, items),
    total,
    nextCursor: offset + items.length < total ? String(offset + items.length) : null,
  };
}

/** Genres in a library with item counts, most common first. */
export async function listGenres(db: D1Database, library: string): Promise<Array<{ name: string; count: number }>> {
  return rows(
    db
      .prepare(
        `SELECT g.value AS name, COUNT(*) AS count FROM items i, json_each(i.genres) g
         WHERE i.library_id = ? GROUP BY g.value COLLATE NOCASE ORDER BY count DESC, name`,
      )
      .bind(library),
  );
}

// ─── Detail ──────────────────────────────────────────────────────────────────

/** Everything about one item, for its detail page and the players. */
export async function getItemDetail(db: D1Database, userId: string, itemId: string): Promise<ItemDetail | null> {
  const item = await db.prepare("SELECT * FROM items WHERE id = ?").bind(itemId).first<ItemRow>();
  if (!item) return null;

  const [peopleRes, tracksRes, chaptersRes, listenedRes, episodesRes, epProgressRes, feedRes] = await db.batch([
    db
      .prepare(
        `SELECT p.id, p.name, ip.role FROM item_people ip JOIN people p ON p.id = ip.person_id
         WHERE ip.item_id = ? AND ip.role = 'translator' ORDER BY ip.position`,
      )
      .bind(itemId),
    db
      .prepare(
        "SELECT id, idx, title, filename, duration, start_offset, mime, size FROM tracks WHERE item_id = ? ORDER BY idx",
      )
      .bind(itemId),
    db.prepare("SELECT idx, start, end, title FROM chapters WHERE item_id = ? ORDER BY idx").bind(itemId),
    db
      .prepare("SELECT COALESCE(SUM(seconds), 0) AS s FROM listening_daily WHERE user_id = ? AND item_id = ?")
      .bind(userId, itemId),
    db
      .prepare(
        `SELECT id, item_id, title, description, pub_date, season, episode, duration, status, error, r2_key, mime,
                size, chapters
         FROM episodes WHERE item_id = ? ORDER BY pub_date DESC NULLS LAST, title`,
      )
      .bind(itemId),
    db
      .prepare("SELECT * FROM media_progress WHERE user_id = ? AND item_id = ? AND episode_id != ''")
      .bind(userId, itemId),
    db
      .prepare(
        "SELECT feed_url, auto_download, keep_latest, last_checked_at, last_error FROM podcast_feeds WHERE item_id = ?",
      )
      .bind(itemId),
  ]);

  const [summary] = await summarize(db, userId, [item]);
  const tracks = (tracksRes?.results ?? []) as Array<{
    id: string;
    idx: number;
    title: string | null;
    filename: string;
    duration: number;
    start_offset: number;
    mime: string;
    size: number;
  }>;
  const episodeProgress = new Map(
    ((epProgressRes?.results ?? []) as ProgressRow[]).map((r) => [`${r.item_id}:${r.episode_id}`, toProgress(r)]),
  );
  const feed = feedRes?.results[0] as
    | {
        feed_url: string;
        auto_download: number;
        keep_latest: number | null;
        last_checked_at: number | null;
        last_error: string | null;
      }
    | undefined;

  const detail: ItemDetail = {
    ...summary!,
    description: item.description,
    translators: ((peopleRes?.results ?? []) as Array<{ id: string; name: string }>).map((p) => ({
      id: p.id,
      name: p.name,
    })),
    publisher: item.publisher,
    publishedYear: item.published_year,
    publishedDate: item.published_date,
    language: item.language,
    isbn: item.isbn,
    asin: item.asin,
    explicit: item.explicit === 1,
    abridged: item.abridged === 1,
    tags: jsonArray(item.tags),
    size: item.size,
    updatedAt: item.updated_at,
    lockedFields: jsonArray(item.locked_fields),
    statusDetail: item.status_detail,
    folder: item.folder,
    tracks: tracks.map((t): Track => ({
      id: t.id,
      index: t.idx,
      title: t.title,
      filename: t.filename,
      duration: t.duration,
      startOffset: t.start_offset,
      mime: t.mime,
      size: t.size,
      url: `/api/v1/tracks/${t.id}/audio`,
    })),
    chapters: ((chaptersRes?.results ?? []) as Array<{ idx: number; start: number; end: number; title: string }>).map(
      (c): Chapter => ({ index: c.idx, start: c.start, end: c.end, title: c.title }),
    ),
    listenedSeconds: (listenedRes?.results[0] as { s: number } | undefined)?.s ?? 0,
  };
  if (item.media_type === "podcast") {
    detail.episodes = ((episodesRes?.results ?? []) as EpisodeRow[]).map((e) => toEpisode(e, episodeProgress));
    detail.feed = feed
      ? {
          feedUrl: feed.feed_url,
          autoDownload: feed.auto_download === 1,
          keepLatest: feed.keep_latest,
          lastCheckedAt: feed.last_checked_at,
          lastError: feed.last_error,
        }
      : null;
  }
  return detail;
}

// ─── Home ────────────────────────────────────────────────────────────────────

/** Episodes with their show's title and cover, plus the caller's progress. */
async function episodesWithShow(db: D1Database, userId: string, episodeRows: EpisodeRow[]): Promise<EpisodeWithShow[]> {
  if (episodeRows.length === 0) return [];
  const showIds = [...new Set(episodeRows.map((e) => e.item_id))];
  const [shows, progressRows] = await Promise.all([
    itemsByIds(db, showIds),
    rows<ProgressRow>(
      db
        .prepare("SELECT * FROM media_progress WHERE user_id = ? AND episode_id IN (SELECT value FROM json_each(?))")
        .bind(userId, JSON.stringify(episodeRows.map((e) => e.id))),
    ),
  ]);
  const showById = new Map(shows.map((s) => [s.id, s]));
  const progress = new Map(progressRows.map((r) => [`${r.item_id}:${r.episode_id}`, toProgress(r)]));
  return episodeRows
    .filter((e) => showById.has(e.item_id))
    .map((e) => {
      const show = showById.get(e.item_id)!;
      return {
        ...toEpisode(e, progress),
        showTitle: show.title,
        coverUrl: coverUrl(show.id, show.cover_etag, show.cover_key),
      };
    });
}

const EPISODE_COLUMNS = `e.id, e.item_id, e.title, e.description, e.pub_date, e.season, e.episode, e.duration,
  e.status, e.error, e.r2_key, e.mime, e.size, e.chapters`;

/**
 * The home screen: what to resume, what's next in a series, what's new.
 * @param limit items per shelf
 */
export async function getHome(db: D1Database, userId: string, limit = 12): Promise<Home> {
  const [continueRes, recentRes, newEpisodesRes, continueEpRes, finishedSeriesRes] = await db.batch([
    db
      .prepare(
        `SELECT i.* FROM media_progress mp JOIN items i ON i.id = mp.item_id
         WHERE mp.user_id = ? AND mp.episode_id = '' AND mp.is_finished = 0 AND mp.position > 0
         ORDER BY mp.updated_at DESC LIMIT ?`,
      )
      .bind(userId, limit),
    db.prepare("SELECT * FROM items WHERE library_id = 'books' ORDER BY added_at DESC LIMIT ?").bind(limit),
    db
      .prepare(
        `SELECT ${EPISODE_COLUMNS} FROM episodes e WHERE e.r2_key IS NOT NULL
         ORDER BY e.pub_date DESC NULLS LAST LIMIT ?`,
      )
      .bind(limit),
    db
      .prepare(
        `SELECT ${EPISODE_COLUMNS} FROM media_progress mp JOIN episodes e ON e.id = mp.episode_id
         WHERE mp.user_id = ? AND mp.episode_id != '' AND mp.is_finished = 0 AND mp.position > 0
         ORDER BY mp.updated_at DESC LIMIT ?`,
      )
      .bind(userId, limit),
    // Series the caller has finished a book of, most recently finished first,
    // with the highest finished sequence number.
    db
      .prepare(
        `SELECT s.series_id, MAX(CAST(s.sequence AS REAL)) AS max_seq, MAX(mp.finished_at) AS last_finished
         FROM media_progress mp JOIN item_series s ON s.item_id = mp.item_id
         WHERE mp.user_id = ? AND mp.episode_id = '' AND mp.is_finished = 1
         GROUP BY s.series_id ORDER BY last_finished DESC LIMIT 30`,
      )
      .bind(userId),
  ]);

  // Continue series: per series, the first unstarted book numbered after the
  // highest one finished.
  const finished = (finishedSeriesRes?.results ?? []) as Array<{ series_id: string; max_seq: number | null }>;
  let nextInSeries: ItemRow[] = [];
  if (finished.length > 0) {
    const candidates = await rows<ItemRow & { series_id: string; seq: number | null }>(
      db
        .prepare(
          `SELECT i.*, s.series_id, CAST(s.sequence AS REAL) AS seq FROM item_series s
           JOIN items i ON i.id = s.item_id
           LEFT JOIN media_progress mp ON mp.user_id = ? AND mp.item_id = i.id AND mp.episode_id = ''
           WHERE s.series_id IN (SELECT value FROM json_each(?)) AND mp.item_id IS NULL AND s.sequence IS NOT NULL
           ORDER BY seq`,
        )
        .bind(userId, JSON.stringify(finished.map((f) => f.series_id))),
    );
    const seen = new Set<string>();
    for (const f of finished) {
      const next = candidates.find((c) => c.series_id === f.series_id && (c.seq ?? 0) > (f.max_seq ?? 0));
      if (next && !seen.has(next.id)) {
        seen.add(next.id);
        nextInSeries.push(next);
      }
    }
    nextInSeries = nextInSeries.slice(0, limit);
  }

  const [continueListening, continueSeries, recentlyAdded, newEpisodes, continueEpisodes] = await Promise.all([
    summarize(db, userId, (continueRes?.results ?? []) as ItemRow[]),
    summarize(db, userId, nextInSeries),
    summarize(db, userId, (recentRes?.results ?? []) as ItemRow[]),
    episodesWithShow(db, userId, (newEpisodesRes?.results ?? []) as EpisodeRow[]),
    episodesWithShow(db, userId, (continueEpRes?.results ?? []) as EpisodeRow[]),
  ]);
  return { continueListening, continueSeries, recentlyAdded, newEpisodes, continueEpisodes };
}

// ─── People, series, search ──────────────────────────────────────────────────

/** A person and the items they wrote or narrated. */
export async function getPerson(db: D1Database, userId: string, personId: string): Promise<PersonDetail | null> {
  const person = await db
    .prepare("SELECT id, name FROM people WHERE id = ?")
    .bind(personId)
    .first<{ id: string; name: string }>();
  if (!person) return null;
  const linked = await rows<ItemRow & { role: string }>(
    db
      .prepare(
        `SELECT i.*, ip.role FROM item_people ip JOIN items i ON i.id = ip.item_id
         WHERE ip.person_id = ? AND ip.role IN ('author', 'narrator') ORDER BY i.sort_title`,
      )
      .bind(personId),
  );
  const [asAuthor, asNarrator] = await Promise.all([
    summarize(
      db,
      userId,
      linked.filter((r) => r.role === "author"),
    ),
    summarize(
      db,
      userId,
      linked.filter((r) => r.role === "narrator"),
    ),
  ]);
  return { id: person.id, name: person.name, asAuthor, asNarrator };
}

/** A series and its books in reading order. */
export async function getSeries(db: D1Database, userId: string, seriesId: string): Promise<SeriesDetail | null> {
  const series = await db
    .prepare("SELECT id, name FROM series WHERE id = ?")
    .bind(seriesId)
    .first<{ id: string; name: string }>();
  if (!series) return null;
  const items = await rows<ItemRow>(
    db
      .prepare(
        `SELECT i.* FROM item_series s JOIN items i ON i.id = s.item_id WHERE s.series_id = ?
         ORDER BY CAST(s.sequence AS REAL) NULLS LAST, i.sort_title`,
      )
      .bind(seriesId),
  );
  return { id: series.id, name: series.name, items: await summarize(db, userId, items) };
}

/**
 * Search items (full text, ranked), people and series (by name).
 * @param library optional library to restrict item results to
 */
export async function searchCatalog(
  db: D1Database,
  userId: string,
  text: string,
  library?: string,
): Promise<SearchResult> {
  const match = ftsQuery(text);
  if (!match) return { items: [], people: [], series: [] };
  const like = likePattern(text.trim());

  const [itemsRes, peopleRes, seriesRes] = await db.batch([
    // bm25 weights by column: item_id (unindexed), title, subtitle, people, series, description.
    db
      .prepare(
        `SELECT f.item_id FROM items_fts f JOIN items i ON i.id = f.item_id
         WHERE items_fts MATCH ?1 AND (?2 IS NULL OR i.library_id = ?2)
         ORDER BY bm25(items_fts, 0.0, 10.0, 4.0, 5.0, 3.0, 1.0) LIMIT 30`,
      )
      .bind(match, library ?? null),
    db
      .prepare(
        `SELECT p.id, p.name, GROUP_CONCAT(DISTINCT ip.role) AS roles, COUNT(DISTINCT ip.item_id) AS item_count
         FROM people p JOIN item_people ip ON ip.person_id = p.id
         WHERE p.name LIKE ?1 ESCAPE '\\' GROUP BY p.id ORDER BY item_count DESC, p.sort_name LIMIT 10`,
      )
      .bind(like),
    db
      .prepare(
        `SELECT r.id, r.name, COUNT(s.item_id) AS item_count FROM series r JOIN item_series s ON s.series_id = r.id
         WHERE r.name LIKE ?1 ESCAPE '\\' GROUP BY r.id ORDER BY item_count DESC, r.sort_name LIMIT 10`,
      )
      .bind(like),
  ]);
  const itemRows = await itemsByIds(
    db,
    ((itemsRes?.results ?? []) as Array<{ item_id: string }>).map((r) => r.item_id),
  );
  return {
    items: await summarize(db, userId, itemRows),
    people: ((peopleRes?.results ?? []) as Array<{ id: string; name: string; roles: string; item_count: number }>).map(
      (p) => ({ id: p.id, name: p.name, roles: p.roles.split(","), itemCount: p.item_count }),
    ),
    series: ((seriesRes?.results ?? []) as Array<{ id: string; name: string; item_count: number }>).map((s) => ({
      id: s.id,
      name: s.name,
      itemCount: s.item_count,
    })),
  };
}

/**
 * API contract: Zod schemas for every request and response body of /api/v1.
 *
 * The Worker uses these schemas to validate input and to generate the OpenAPI
 * document (/api/v1/openapi.json). The web app and Aura's Dart client rely on
 * the same shapes; the web app imports only the inferred *types* (`import type`),
 * so Zod never ships in the browser bundle.
 *
 * Conventions:
 *   - times are epoch milliseconds; durations and positions are seconds
 *   - ids are opaque strings
 *   - lists page with an opaque `cursor` / `nextCursor`
 *   - errors: { error: { code, message } }
 */
import { z } from "@hono/zod-openapi";

// ─── Shared building blocks ──────────────────────────────────────────────────

export const RoleSchema = z.enum(["listener", "power_user", "contributor", "admin"]).openapi("Role");
export type Role = z.infer<typeof RoleSchema>;

export const PermissionSchema = z
  .enum([
    "listen",
    "book.download",
    "upload",
    "podcast.subscribe",
    "podcast.download",
    "metadata.edit",
    "library.scan",
    "library.ingest.view",
    "delete",
    "podcast.unsubscribe",
    "users.manage",
    "devices.manage.all",
    "edits.revert",
  ])
  .openapi("Permission");
export type Permission = z.infer<typeof PermissionSchema>;

export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: "not_found" }),
      message: z.string().openapi({ example: "Book not found" }),
    }),
  })
  .openapi("Error");

export const OkSchema = z.object({ ok: z.literal(true) }).openapi("Ok");

/** Path parameter `:id`. */
export const IdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "id", in: "path" } }),
});

// ─── Users, auth, devices ────────────────────────────────────────────────────

export const UserSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    role: RoleSchema,
    timezone: z.string().nullable(),
  })
  .openapi("User");
export type User = z.infer<typeof UserSchema>;

export const MeSchema = z
  .object({
    user: UserSchema,
    permissions: z.array(PermissionSchema),
    /** "browser" = signed in through Access with Google; "device" = a paired Aura app. */
    via: z.enum(["browser", "device"]),
    deviceId: z.string().nullable(),
  })
  .openapi("Me");
export type Me = z.infer<typeof MeSchema>;

export const UpdateMeSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    /** IANA time zone, e.g. "America/New_York". Sets stats day boundaries. */
    timezone: z.string().min(1).max(64).optional(),
  })
  .openapi("UpdateMe");

export const PairRequestSchema = z
  .object({
    code: z.string().min(4).max(32),
    deviceName: z.string().trim().min(1).max(80),
  })
  .openapi("PairRequest");

export const RefreshRequestSchema = z.object({ refreshToken: z.string().min(20).max(200) }).openapi("RefreshRequest");

export const TokenPairSchema = z
  .object({
    accessToken: z.string(),
    refreshToken: z.string(),
    /** Seconds until accessToken expires. */
    expiresIn: z.number(),
    deviceId: z.string(),
    user: UserSchema,
  })
  .openapi("TokenPair");
export type TokenPair = z.infer<typeof TokenPairSchema>;

export const DeviceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    userId: z.string(),
    userEmail: z.string(),
    createdAt: z.number(),
    lastSeenAt: z.number().nullable(),
    revokedAt: z.number().nullable(),
  })
  .openapi("Device");
export type Device = z.infer<typeof DeviceSchema>;

export const DeviceListSchema = z.object({ devices: z.array(DeviceSchema) }).openapi("DeviceList");

export const PairingCodeSchema = z
  .object({
    /** Short code a person can type into Aura, e.g. "K7QX-M2PD". */
    code: z.string(),
    /**
     * Everything Aura needs in one string (also encoded in the QR code):
     * "aura1:" + base64url(JSON {v, url, clientId, clientSecret, code}).
     */
    setup: z.string(),
    serverUrl: z.string(),
    expiresAt: z.number(),
  })
  .openapi("PairingCode");
export type PairingCode = z.infer<typeof PairingCodeSchema>;

// ─── Catalog ─────────────────────────────────────────────────────────────────

export const MediaTypeSchema = z.enum(["book", "podcast"]).openapi("MediaType");
export type MediaType = z.infer<typeof MediaTypeSchema>;

export const PersonRefSchema = z.object({ id: z.string(), name: z.string() }).openapi("PersonRef");
export type PersonRef = z.infer<typeof PersonRefSchema>;

export const SeriesRefSchema = z
  .object({ id: z.string(), name: z.string(), sequence: z.string().nullable() })
  .openapi("SeriesRef");
export type SeriesRef = z.infer<typeof SeriesRefSchema>;

export const ProgressSchema = z
  .object({
    itemId: z.string(),
    /** null for books. */
    episodeId: z.string().nullable(),
    position: z.number(),
    duration: z.number(),
    /** 0..1 */
    progress: z.number(),
    isFinished: z.boolean(),
    startedAt: z.number(),
    finishedAt: z.number().nullable(),
    /** Device clock of the newest accepted update. */
    clientUpdatedAt: z.number(),
    /** Server clock of the last change; drives GET /progress?since=. */
    updatedAt: z.number(),
  })
  .openapi("Progress");
export type Progress = z.infer<typeof ProgressSchema>;

export const ItemSummarySchema = z
  .object({
    id: z.string(),
    libraryId: z.string(),
    mediaType: MediaTypeSchema,
    title: z.string(),
    subtitle: z.string().nullable(),
    authors: z.array(PersonRefSchema),
    narrators: z.array(PersonRefSchema),
    series: z.array(SeriesRefSchema),
    genres: z.array(z.string()),
    duration: z.number(),
    coverUrl: z.string().nullable(),
    addedAt: z.number(),
    /** "unsupported" = files can't be played (e.g. encrypted .aaxc). */
    status: z.enum(["ready", "unsupported"]),
    /** Caller's progress (books only). */
    progress: ProgressSchema.nullable(),
    /** Podcasts only: number of downloaded episodes. */
    episodeCount: z.number().optional(),
    /** Podcasts only: newest episode date. */
    latestEpisodeAt: z.number().nullable().optional(),
  })
  .openapi("ItemSummary");
export type ItemSummary = z.infer<typeof ItemSummarySchema>;

export const TrackSchema = z
  .object({
    id: z.string(),
    index: z.number(),
    title: z.string().nullable(),
    filename: z.string(),
    duration: z.number(),
    /** Where this file starts on the book's single timeline. */
    startOffset: z.number(),
    mime: z.string(),
    size: z.number(),
    /** Range-capable stream URL (send the same auth headers as API calls). */
    url: z.string(),
  })
  .openapi("Track");
export type Track = z.infer<typeof TrackSchema>;

export const ChapterSchema = z
  .object({ index: z.number(), start: z.number(), end: z.number(), title: z.string() })
  .openapi("Chapter");
export type Chapter = z.infer<typeof ChapterSchema>;

export const EpisodeSchema = z
  .object({
    id: z.string(),
    itemId: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    pubDate: z.number().nullable(),
    season: z.string().nullable(),
    episode: z.string().nullable(),
    duration: z.number(),
    status: z.enum(["available", "queued", "downloading", "downloaded", "failed"]),
    error: z.string().nullable(),
    /** Stream URL once downloaded; null while it only exists in the feed. */
    audioUrl: z.string().nullable(),
    mime: z.string().nullable(),
    size: z.number().nullable(),
    chapters: z.array(ChapterSchema),
    progress: ProgressSchema.nullable(),
  })
  .openapi("Episode");
export type Episode = z.infer<typeof EpisodeSchema>;

export const FeedInfoSchema = z
  .object({
    feedUrl: z.string(),
    autoDownload: z.boolean(),
    keepLatest: z.number().nullable(),
    lastCheckedAt: z.number().nullable(),
    lastError: z.string().nullable(),
  })
  .openapi("FeedInfo");
export type FeedInfo = z.infer<typeof FeedInfoSchema>;

export const ItemDetailSchema = ItemSummarySchema.extend({
  description: z.string().nullable(),
  translators: z.array(PersonRefSchema),
  publisher: z.string().nullable(),
  publishedYear: z.string().nullable(),
  publishedDate: z.string().nullable(),
  language: z.string().nullable(),
  isbn: z.string().nullable(),
  asin: z.string().nullable(),
  explicit: z.boolean(),
  abridged: z.boolean(),
  tags: z.array(z.string()),
  size: z.number(),
  updatedAt: z.number(),
  /** Fields set by hand; rescans won't overwrite them. */
  lockedFields: z.array(z.string()),
  statusDetail: z.string().nullable(),
  /** R2 folder, e.g. "audiobooks/Andy Weir/Project Hail Mary/". */
  folder: z.string(),
  tracks: z.array(TrackSchema),
  chapters: z.array(ChapterSchema),
  /** Podcasts only. */
  episodes: z.array(EpisodeSchema).optional(),
  feed: FeedInfoSchema.nullable().optional(),
  /** Seconds the caller has listened to this item, all time. */
  listenedSeconds: z.number(),
}).openapi("ItemDetail");
export type ItemDetail = z.infer<typeof ItemDetailSchema>;

export const ItemListSchema = z
  .object({
    items: z.array(ItemSummarySchema),
    total: z.number(),
    nextCursor: z.string().nullable(),
  })
  .openapi("ItemList");
export type ItemList = z.infer<typeof ItemListSchema>;

export const ItemListQuerySchema = z.object({
  library: z.enum(["books", "podcasts"]).default("books"),
  sort: z.enum(["title", "author", "added", "duration", "recent"]).default("title"),
  order: z.enum(["asc", "desc"]).optional(),
  genre: z.string().max(100).optional(),
  status: z.enum(["in-progress", "finished", "not-started"]).optional(),
  author: z.string().max(64).optional(),
  narrator: z.string().max(64).optional(),
  series: z.string().max(64).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});
export type ItemListQuery = z.infer<typeof ItemListQuerySchema>;

export const EpisodeWithShowSchema = EpisodeSchema.extend({
  showTitle: z.string(),
  coverUrl: z.string().nullable(),
}).openapi("EpisodeWithShow");
export type EpisodeWithShow = z.infer<typeof EpisodeWithShowSchema>;

export const HomeSchema = z
  .object({
    continueListening: z.array(ItemSummarySchema),
    /** Next unstarted book in series the caller has finished a book of. */
    continueSeries: z.array(ItemSummarySchema),
    recentlyAdded: z.array(ItemSummarySchema),
    newEpisodes: z.array(EpisodeWithShowSchema),
    /** Episodes the caller is part-way through. */
    continueEpisodes: z.array(EpisodeWithShowSchema),
  })
  .openapi("Home");
export type Home = z.infer<typeof HomeSchema>;

export const GenreListSchema = z
  .object({ genres: z.array(z.object({ name: z.string(), count: z.number() })) })
  .openapi("GenreList");

export const PersonDetailSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    asAuthor: z.array(ItemSummarySchema),
    asNarrator: z.array(ItemSummarySchema),
  })
  .openapi("PersonDetail");
export type PersonDetail = z.infer<typeof PersonDetailSchema>;

export const SeriesDetailSchema = z
  .object({ id: z.string(), name: z.string(), items: z.array(ItemSummarySchema) })
  .openapi("SeriesDetail");
export type SeriesDetail = z.infer<typeof SeriesDetailSchema>;

export const SearchResultSchema = z
  .object({
    items: z.array(ItemSummarySchema),
    people: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        roles: z.array(z.string()),
        itemCount: z.number(),
      }),
    ),
    series: z.array(z.object({ id: z.string(), name: z.string(), itemCount: z.number() })),
  })
  .openapi("SearchResult");
export type SearchResult = z.infer<typeof SearchResultSchema>;

// ─── Progress and stats ──────────────────────────────────────────────────────

export const ProgressListSchema = z
  .object({
    progress: z.array(ProgressSchema),
    /** Pass this back as ?since= next time to get only what changed. */
    serverTime: z.number(),
  })
  .openapi("ProgressList");

export const PutProgressSchema = z
  .object({
    position: z.number().min(0),
    duration: z.number().min(0),
    isFinished: z.boolean().optional(),
    /** Seconds actually listened since the previous report (for stats). */
    listenedSeconds: z.number().min(0).max(86_400).optional(),
    /** The listener's local date for listenedSeconds, "YYYY-MM-DD". */
    localDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    /** Unique id of this report; a retried report with the same id is not counted twice. */
    reportId: z.string().min(8).max(64).optional(),
    /** Device clock (ms) when this position was reached. The newest report wins. */
    clientUpdatedAt: z.number(),
  })
  .openapi("PutProgress");
export type PutProgress = z.infer<typeof PutProgressSchema>;

export const StatsSchema = z
  .object({
    todaySeconds: z.number(),
    weekSeconds: z.number(),
    allTimeSeconds: z.number(),
    currentStreakDays: z.number(),
    longestStreakDays: z.number(),
    /** The last 14 local days, oldest first, zero-filled. */
    days: z.array(z.object({ date: z.string(), seconds: z.number() })),
    booksFinished: z.number(),
    episodesFinished: z.number(),
    topItems: z.array(
      z.object({
        itemId: z.string(),
        title: z.string(),
        coverUrl: z.string().nullable(),
        seconds: z.number(),
      }),
    ),
    topAuthors: z.array(z.object({ id: z.string(), name: z.string(), seconds: z.number() })),
    /** Time zone the day boundaries were computed in. */
    timezone: z.string(),
  })
  .openapi("Stats");
export type Stats = z.infer<typeof StatsSchema>;

// ─── Library administration ──────────────────────────────────────────────────

export const IngestStateSchema = z
  .enum(["pending", "scanning", "indexed", "failed", "unsupported", "empty"])
  .openapi("IngestState");
export type IngestState = z.infer<typeof IngestStateSchema>;

export const IngestFolderSchema = z
  .object({
    folder: z.string(),
    libraryId: z.string(),
    state: IngestStateSchema,
    itemId: z.string().nullable(),
    title: z.string().nullable(),
    lastEventAt: z.number().nullable(),
    scannedAt: z.number().nullable(),
    attempts: z.number(),
    error: z.string().nullable(),
    fileCount: z.number(),
    updatedAt: z.number(),
  })
  .openapi("IngestFolder");
export type IngestFolder = z.infer<typeof IngestFolderSchema>;

export const IngestListSchema = z
  .object({
    folders: z.array(IngestFolderSchema),
    counts: z.record(z.string(), z.number()),
    nextCursor: z.string().nullable(),
  })
  .openapi("IngestList");
export type IngestList = z.infer<typeof IngestListSchema>;

export const IngestListQuerySchema = z.object({
  state: IngestStateSchema.optional(),
  library: z.enum(["books", "podcasts"]).optional(),
  /** Text the folder path must contain. */
  q: z.string().trim().max(200).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,6}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type IngestListQuery = z.infer<typeof IngestListQuerySchema>;

export const RescanRequestSchema = z
  .object({
    /** One folder to rescan; omit with all=true to rescan everything. */
    folder: z.string().max(1024).optional(),
    all: z.boolean().optional(),
  })
  .openapi("RescanRequest");

export const QueuedSchema = z.object({ queued: z.number() }).openapi("Queued");
export type Queued = z.infer<typeof QueuedSchema>;

/** Result of "Scan library": what R2 holds compared with what was indexed. */
export const LibraryScanSchema = z
  .object({
    /** Folders that have files in R2 now. */
    folders: z.number(),
    /** Folders never seen before (e.g. copied in while events were off). */
    added: z.number(),
    /** Known folders whose number of files changed. */
    changed: z.number(),
    /** Indexed folders whose files are gone. */
    removed: z.number(),
    /** Scans queued (added + changed + removed). */
    queued: z.number(),
  })
  .openapi("LibraryScan");
export type LibraryScan = z.infer<typeof LibraryScanSchema>;

// ─── Uploads ─────────────────────────────────────────────────────────────────

export const CreateUploadSchema = z
  .object({
    library: z.enum(["books", "podcasts"]),
    /** Path inside the library, e.g. "Andy Weir/Project Hail Mary/Project Hail Mary.m4b". */
    path: z.string().min(3).max(1024),
    size: z.number().int().min(0),
    /** Replace a file that already exists (admins only; contributors can't overwrite). */
    replace: z.boolean().optional(),
  })
  .openapi("CreateUpload");
export type CreateUpload = z.infer<typeof CreateUploadSchema>;

export const UploadCheckQuerySchema = z.object({
  library: z.enum(["books", "podcasts"]),
  /** Folder inside the library, with trailing slash: "Andy Weir/Project Hail Mary/". */
  folder: z.string().min(2).max(1024),
});

export const UploadCompleteSchema = z
  .object({
    key: z.string(),
    /** The book or show folder, which is scanned once uploads to it go quiet. */
    folder: z.string().nullable(),
  })
  .openapi("UploadComplete");
export type UploadComplete = z.infer<typeof UploadCompleteSchema>;

export const UploadSessionSchema = z
  .object({
    uploadId: z.string(),
    key: z.string(),
    partSize: z.number(),
    partCount: z.number(),
  })
  .openapi("UploadSession");
export type UploadSession = z.infer<typeof UploadSessionSchema>;

export const UploadedPartSchema = z
  .object({ partNumber: z.number().int().min(1).max(10_000), etag: z.string() })
  .openapi("UploadedPart");
export type UploadedPart = z.infer<typeof UploadedPartSchema>;

export const CompleteUploadSchema = z
  .object({ parts: z.array(UploadedPartSchema).min(1).max(10_000) })
  .openapi("CompleteUpload");

export const PathCheckSchema = z
  .object({
    exists: z.boolean(),
    /** Files already in the folder, relative to it ("cover.jpg", "CD 1/01.mp3"), with sizes. */
    files: z.array(z.object({ path: z.string(), size: z.number() })),
  })
  .openapi("PathCheck");
export type PathCheck = z.infer<typeof PathCheckSchema>;

// ─── Metadata editing and matching ───────────────────────────────────────────

export const SeriesInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  sequence: z.string().trim().max(20).nullable().optional(),
});

export const ChapterInputSchema = z.object({
  start: z.number().min(0),
  end: z.number().min(0),
  title: z.string().trim().min(1).max(300),
});

/** Every field an editor can change. Omitted fields are left alone. */
export const MetadataPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    subtitle: z.string().trim().max(500).nullable(),
    description: z.string().max(20_000).nullable(),
    authors: z.array(z.string().trim().min(1).max(200)).max(20),
    narrators: z.array(z.string().trim().min(1).max(200)).max(20),
    translators: z.array(z.string().trim().min(1).max(200)).max(20),
    series: z.array(SeriesInputSchema).max(5),
    genres: z.array(z.string().trim().min(1).max(100)).max(30),
    tags: z.array(z.string().trim().min(1).max(100)).max(50),
    publisher: z.string().trim().max(200).nullable(),
    publishedYear: z.string().trim().max(10).nullable(),
    publishedDate: z.string().trim().max(20).nullable(),
    language: z.string().trim().max(50).nullable(),
    isbn: z.string().trim().max(20).nullable(),
    asin: z.string().trim().max(20).nullable(),
    explicit: z.boolean(),
    abridged: z.boolean(),
    chapters: z.array(ChapterInputSchema).max(2000),
  })
  .partial()
  .openapi("MetadataPatch");
export type MetadataPatch = z.infer<typeof MetadataPatchSchema>;

export const MatchProviderSchema = z.enum(["audible", "google", "openlibrary", "itunes"]).openapi("MatchProvider");
export type MatchProvider = z.infer<typeof MatchProviderSchema>;

export const MatchCandidateSchema = z
  .object({
    provider: MatchProviderSchema,
    /** Provider's id (ASIN, Google volume id, Open Library work key, iTunes id). */
    id: z.string(),
    title: z.string(),
    subtitle: z.string().nullable(),
    authors: z.array(z.string()),
    narrators: z.array(z.string()),
    series: z.array(z.object({ name: z.string(), sequence: z.string().nullable() })),
    description: z.string().nullable(),
    publisher: z.string().nullable(),
    publishedYear: z.string().nullable(),
    publishedDate: z.string().nullable(),
    language: z.string().nullable(),
    isbn: z.string().nullable(),
    asin: z.string().nullable(),
    genres: z.array(z.string()),
    coverUrl: z.string().nullable(),
    /** Runtime in seconds when the provider knows it (to compare with the files). */
    duration: z.number().nullable(),
    /** Chapter timings are available (Audible via Audnexus). */
    hasChapters: z.boolean(),
  })
  .openapi("MatchCandidate");
export type MatchCandidate = z.infer<typeof MatchCandidateSchema>;

export const MatchListSchema = z.object({ candidates: z.array(MatchCandidateSchema) }).openapi("MatchList");

export const MatchQuerySchema = z.object({
  provider: MatchProviderSchema.default("audible"),
  title: z.string().max(300).optional(),
  author: z.string().max(200).optional(),
  asin: z.string().max(20).optional(),
  isbn: z.string().max(20).optional(),
});

export const ApplyMatchSchema = z
  .object({
    provider: MatchProviderSchema,
    id: z.string().min(1).max(100),
    /** Which candidate fields to copy onto the item. */
    fields: z.array(
      z.enum([
        "title",
        "subtitle",
        "description",
        "authors",
        "narrators",
        "series",
        "genres",
        "publisher",
        "publishedYear",
        "publishedDate",
        "language",
        "isbn",
        "asin",
        "cover",
        "chapters",
      ]),
    ),
  })
  .openapi("ApplyMatch");
export type ApplyMatch = z.infer<typeof ApplyMatchSchema>;

export const EditSchema = z
  .object({
    id: z.number(),
    itemId: z.string(),
    userId: z.string().nullable(),
    userEmail: z.string().nullable(),
    at: z.number(),
    source: z.enum(["edit", "match", "revert", "cover"]),
    /** Only the fields that changed. */
    before: z.record(z.string(), z.unknown()),
    after: z.record(z.string(), z.unknown()),
    revertedAt: z.number().nullable(),
  })
  .openapi("Edit");
export type Edit = z.infer<typeof EditSchema>;

export const EditListSchema = z.object({ edits: z.array(EditSchema) }).openapi("EditList");
export type EditList = z.infer<typeof EditListSchema>;

export const EditParamsSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "id", in: "path" } }),
  editId: z.coerce
    .number()
    .int()
    .min(1)
    .openapi({ param: { name: "editId", in: "path" } }),
});

export const RevertResultSchema = z
  .object({
    item: ItemDetailSchema,
    /** Fields left alone because they were edited again after this change (and "cover"). */
    skipped: z.array(z.string()),
  })
  .openapi("RevertResult");
export type RevertResult = z.infer<typeof RevertResultSchema>;

export const QuickMatchRequestSchema = z
  .object({
    /** Items to match; omit to match every item missing a description or cover. */
    itemIds: z.array(z.string()).max(500).optional(),
  })
  .openapi("QuickMatchRequest");

// ─── Podcasts ────────────────────────────────────────────────────────────────

export const PodcastSearchResultSchema = z
  .object({
    results: z.array(
      z.object({
        title: z.string(),
        author: z.string().nullable(),
        feedUrl: z.string(),
        coverUrl: z.string().nullable(),
        genre: z.string().nullable(),
        episodeCount: z.number().nullable(),
        /** Already subscribed: the show's item id. */
        subscribedItemId: z.string().nullable(),
      }),
    ),
  })
  .openapi("PodcastSearchResult");
export type PodcastSearchResult = z.infer<typeof PodcastSearchResultSchema>;

export const SubscribeSchema = z
  .object({
    feedUrl: z.string().url().max(2000),
    autoDownload: z.boolean().default(true),
    /** Also download this many of the newest existing episodes right away. */
    downloadLatest: z.number().int().min(0).max(50).default(1),
  })
  .openapi("Subscribe");

export const FeedSettingsSchema = z
  .object({
    autoDownload: z.boolean().optional(),
    keepLatest: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .openapi("FeedSettings");

export const FeedCheckSchema = z
  .object({
    newEpisodes: z.number(),
    /** New episodes queued for download (when the show downloads automatically). */
    queuedDownloads: z.number(),
  })
  .openapi("FeedCheck");
export type FeedCheck = z.infer<typeof FeedCheckSchema>;

export const PodcastSearchQuerySchema = z.object({ term: z.string().trim().min(1).max(200) });

export const FeedPreviewQuerySchema = z.object({ url: z.string().trim().min(1).max(2000) });

/** A feed read before subscribing, so people can check it's the right show. */
export const FeedPreviewSchema = z
  .object({
    /** The address after clean-up ("feed://" → https://): subscribe with this. */
    feedUrl: z.string(),
    title: z.string(),
    author: z.string().nullable(),
    description: z.string().nullable(),
    coverUrl: z.string().nullable(),
    episodeCount: z.number(),
    latestEpisodes: z.array(z.object({ title: z.string(), pubDate: z.number().nullable(), duration: z.number() })),
    /** Already subscribed: the show's item id. */
    subscribedItemId: z.string().nullable(),
    /** Episode files already in the library for this show (matched on subscribe, not downloaded again). */
    existingShowItemId: z.string().nullable(),
  })
  .openapi("FeedPreview");
export type FeedPreview = z.infer<typeof FeedPreviewSchema>;

export const SubscribeResultSchema = z
  .object({
    itemId: z.string(),
    title: z.string(),
    episodes: z.number(),
    /** Files already in the show's folder that were matched to feed episodes. */
    matchedFiles: z.number(),
    queuedDownloads: z.number(),
  })
  .openapi("SubscribeResult");
export type SubscribeResult = z.infer<typeof SubscribeResultSchema>;

// ─── Users (admin) ───────────────────────────────────────────────────────────

export const UserAdminSchema = UserSchema.extend({
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  deviceCount: z.number(),
}).openapi("UserAdmin");
export type UserAdmin = z.infer<typeof UserAdminSchema>;

export const InviteSchema = z
  .object({
    email: z.string(),
    role: RoleSchema,
    invitedBy: z.string().nullable(),
    createdAt: z.number(),
    acceptedAt: z.number().nullable(),
  })
  .openapi("Invite");
export type Invite = z.infer<typeof InviteSchema>;

export const UserListSchema = z
  .object({ users: z.array(UserAdminSchema), invites: z.array(InviteSchema) })
  .openapi("UserList");
export type UserList = z.infer<typeof UserListSchema>;

export const CreateInviteSchema = z
  .object({ email: z.string().trim().toLowerCase().email().max(200), role: RoleSchema })
  .openapi("CreateInvite");

export const InviteResultSchema = z
  .object({
    invite: InviteSchema,
    /** True when an invite email went out through Postlet. */
    emailSent: z.boolean(),
    /** Reminder: the email must also be allowed in the Access policy. */
    accessReminder: z.string(),
  })
  .openapi("InviteResult");
export type InviteResult = z.infer<typeof InviteResultSchema>;

export const SetRoleSchema = z.object({ role: RoleSchema }).openapi("SetRole");

-- AuraWeb initial schema.
--
-- Design rule: the catalog (items, people, series, tracks, chapters, episodes)
-- is an index that can be rebuilt from R2 at any time by rescanning, because
-- every admin edit is also written back to the folder's metadata.json. Only
-- user data (users, devices, progress, listening stats, edit history) lives in
-- D1 alone; D1 Time Travel covers it with 30 days of point-in-time restore.
--
-- Times are epoch milliseconds (INTEGER). Durations and positions are seconds (REAL).

-- ─── Users and access ────────────────────────────────────────────────────────

-- One row per household member. Created on first visit through Cloudflare Access.
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,            -- lower-cased
  name          TEXT,
  role          TEXT NOT NULL DEFAULT 'listener'
                CHECK (role IN ('listener', 'contributor', 'admin')),
  timezone      TEXT,                            -- IANA zone, used for stats day boundaries
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);

-- Pending invitations: the role a person gets when they first sign in.
CREATE TABLE invites (
  email         TEXT PRIMARY KEY,                -- lower-cased
  role          TEXT NOT NULL CHECK (role IN ('listener', 'contributor', 'admin')),
  invited_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  accepted_at   INTEGER
);

-- Paired Aura installs. Only hashes of refresh tokens are stored. Refresh
-- tokens rotate on every use; the previous one stays valid for 2 minutes so a
-- phone that lost the response on a bad connection isn't logged out.
CREATE TABLE devices (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  refresh_hash       TEXT NOT NULL UNIQUE,
  prev_refresh_hash  TEXT,
  rotated_at         INTEGER,
  created_at         INTEGER NOT NULL,
  last_seen_at       INTEGER,
  revoked_at         INTEGER
);
CREATE INDEX devices_user ON devices(user_id);

-- One-time pairing codes shown as a QR code in the web app (10-minute lifetime).
CREATE TABLE pairing_codes (
  code_hash     TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER
);

-- ─── Catalog ─────────────────────────────────────────────────────────────────

-- Two fixed libraries; Aura and the web app browse them separately.
CREATE TABLE libraries (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  media_type    TEXT NOT NULL CHECK (media_type IN ('book', 'podcast')),
  prefix        TEXT NOT NULL UNIQUE             -- R2 key prefix, e.g. "audiobooks/"
);
INSERT INTO libraries (id, name, media_type, prefix) VALUES
  ('books', 'Audiobooks', 'book', 'audiobooks/'),
  ('podcasts', 'Podcasts', 'podcast', 'podcasts/');

-- One row per book (a folder of audio files) or podcast show (a folder of episodes).
-- The id is derived from the folder path, so rebuilding the catalog keeps the
-- same ids and listening progress stays attached.
CREATE TABLE items (
  id              TEXT PRIMARY KEY,
  library_id      TEXT NOT NULL REFERENCES libraries(id),
  media_type      TEXT NOT NULL CHECK (media_type IN ('book', 'podcast')),
  folder          TEXT NOT NULL UNIQUE,          -- R2 prefix with trailing slash
  title           TEXT NOT NULL,
  sort_title      TEXT NOT NULL,                 -- title without leading articles, lower-cased
  subtitle        TEXT,
  description     TEXT,
  publisher       TEXT,
  published_year  TEXT,
  published_date  TEXT,
  language        TEXT,
  isbn            TEXT,
  asin            TEXT,
  explicit        INTEGER NOT NULL DEFAULT 0,
  abridged        INTEGER NOT NULL DEFAULT 0,
  genres          TEXT NOT NULL DEFAULT '[]',    -- JSON array of strings
  tags            TEXT NOT NULL DEFAULT '[]',    -- JSON array of strings
  duration        REAL NOT NULL DEFAULT 0,
  size            INTEGER NOT NULL DEFAULT 0,    -- bytes across all audio files
  track_count     INTEGER NOT NULL DEFAULT 0,
  cover_key       TEXT,                          -- R2 key of the chosen cover image
  cover_etag      TEXT,
  locked_fields   TEXT NOT NULL DEFAULT '[]',    -- JSON array: fields an editor set by hand
  status          TEXT NOT NULL DEFAULT 'ready'
                  CHECK (status IN ('ready', 'unsupported')),
  status_detail   TEXT,
  added_at        INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  added_by        TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX items_library_added ON items(library_id, added_at DESC);
CREATE INDEX items_library_sort ON items(library_id, sort_title);

-- Authors, narrators, translators and other contributors share one table.
CREATE TABLE people (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  sort_name     TEXT NOT NULL                    -- "Last, First" for sorting
);

CREATE TABLE item_people (
  item_id       TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  person_id     TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('author', 'narrator', 'translator', 'contributor')),
  position      INTEGER NOT NULL DEFAULT 0,      -- display order within the role
  label         TEXT,                            -- free-form role text, e.g. "foreword"
  PRIMARY KEY (item_id, person_id, role)
);
CREATE INDEX item_people_person ON item_people(person_id, role);

CREATE TABLE series (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  sort_name     TEXT NOT NULL
);

CREATE TABLE item_series (
  item_id       TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  series_id     TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  sequence      TEXT,                            -- "5", "1.5", "01-" kept as written
  PRIMARY KEY (item_id, series_id)
);
CREATE INDEX item_series_series ON item_series(series_id);

-- Audio files of a book, in playback order. start_offset places each file on
-- the book's single timeline.
CREATE TABLE tracks (
  id            TEXT PRIMARY KEY,
  item_id       TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  idx           INTEGER NOT NULL,
  r2_key        TEXT NOT NULL UNIQUE,
  filename      TEXT NOT NULL,
  title         TEXT,
  mime          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  etag          TEXT NOT NULL,
  duration      REAL NOT NULL,
  start_offset  REAL NOT NULL,
  codec         TEXT,
  bitrate       INTEGER,
  sample_rate   INTEGER,
  channels      INTEGER,
  -- Cached probe result (tags + chapters) so rescans skip unchanged files.
  probe_json    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX tracks_item ON tracks(item_id, idx);

CREATE TABLE chapters (
  item_id       TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  idx           INTEGER NOT NULL,
  start         REAL NOT NULL,
  end           REAL NOT NULL,
  title         TEXT NOT NULL,
  PRIMARY KEY (item_id, idx)
);

-- ─── Podcasts ────────────────────────────────────────────────────────────────

-- RSS subscription settings for a podcast show (an item in the podcasts library).
CREATE TABLE podcast_feeds (
  item_id         TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  feed_url        TEXT NOT NULL UNIQUE,
  auto_download   INTEGER NOT NULL DEFAULT 1,
  keep_latest     INTEGER,                       -- NULL = keep everything
  etag            TEXT,                          -- for conditional GETs
  last_modified   TEXT,
  last_checked_at INTEGER,
  last_error      TEXT,
  subscribed_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  subscribed_at   INTEGER NOT NULL
);

-- Episodes known from the feed and/or found as files in R2.
CREATE TABLE episodes (
  id                TEXT PRIMARY KEY,
  item_id           TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  guid              TEXT,                        -- RSS guid; NULL for files with no feed match
  title             TEXT NOT NULL,
  description       TEXT,
  pub_date          INTEGER,
  season            TEXT,
  episode           TEXT,
  episode_type      TEXT,
  explicit          INTEGER NOT NULL DEFAULT 0,
  enclosure_url     TEXT,
  enclosure_type    TEXT,
  enclosure_length  INTEGER,
  r2_key            TEXT UNIQUE,                 -- set once the audio is in R2
  mime              TEXT,
  size              INTEGER,
  etag              TEXT,
  duration          REAL NOT NULL DEFAULT 0,
  chapters          TEXT NOT NULL DEFAULT '[]',  -- JSON array of {start,end,title}
  status            TEXT NOT NULL DEFAULT 'available'
                    CHECK (status IN ('available', 'queued', 'downloading', 'downloaded', 'failed')),
  error             TEXT,
  added_at          INTEGER NOT NULL,
  UNIQUE (item_id, guid)
);
CREATE INDEX episodes_item_date ON episodes(item_id, pub_date DESC);

-- ─── Listening ───────────────────────────────────────────────────────────────

-- Where each person is in each book or episode. episode_id is '' for books so
-- the primary key works (SQLite treats NULLs as distinct).
CREATE TABLE media_progress (
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id           TEXT NOT NULL,
  episode_id        TEXT NOT NULL DEFAULT '',
  position          REAL NOT NULL DEFAULT 0,
  duration          REAL NOT NULL DEFAULT 0,
  progress          REAL NOT NULL DEFAULT 0,     -- 0..1
  is_finished       INTEGER NOT NULL DEFAULT 0,
  started_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  client_updated_at INTEGER NOT NULL,            -- device clock; newest wins
  updated_at        INTEGER NOT NULL,            -- server clock; drives ?since= sync
  device_id         TEXT,
  PRIMARY KEY (user_id, item_id, episode_id)
);
CREATE INDEX progress_user_updated ON media_progress(user_id, updated_at);

-- Seconds listened per person, per local day, per book or episode (stats).
-- No foreign key to items: stats survive a deleted book.
CREATE TABLE listening_daily (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day           TEXT NOT NULL,                   -- YYYY-MM-DD in the listener's timezone
  item_id       TEXT NOT NULL,
  episode_id    TEXT NOT NULL DEFAULT '',
  seconds       REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, item_id, episode_id)
);

-- Ids of progress reports already counted, so a retried report (Aura's offline
-- queue) never adds its listening time twice. Pruned after 30 days.
CREATE TABLE progress_reports (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  received_at   INTEGER NOT NULL
);
CREATE INDEX progress_reports_received ON progress_reports(received_at);

-- ─── Ingest and administration ───────────────────────────────────────────────

-- Scan state of every folder that has (or had) files in R2.
CREATE TABLE ingest_folders (
  folder              TEXT PRIMARY KEY,          -- R2 prefix with trailing slash
  library_id          TEXT NOT NULL REFERENCES libraries(id),
  state               TEXT NOT NULL DEFAULT 'pending'
                      CHECK (state IN ('pending', 'scanning', 'indexed', 'failed', 'unsupported', 'empty')),
  item_id             TEXT,
  last_event_at       INTEGER,                   -- newest R2 event for this folder
  scan_requested_at   INTEGER,
  scanned_at          INTEGER,
  attempts            INTEGER NOT NULL DEFAULT 0,
  error               TEXT,
  file_count          INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX ingest_state ON ingest_folders(state, updated_at DESC);

-- Every metadata change (hand edit, match, undo) with before/after values, so
-- an admin can review and undo a contributor's edit.
CREATE TABLE item_edits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id       TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  at            INTEGER NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('edit', 'match', 'revert', 'cover')),
  before_json   TEXT NOT NULL,
  after_json    TEXT NOT NULL,
  reverted_at   INTEGER
);
CREATE INDEX item_edits_item ON item_edits(item_id, at DESC);

-- In-progress browser uploads (R2 multipart uploads started by the Worker).
CREATE TABLE uploads (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key        TEXT NOT NULL,
  upload_id     TEXT NOT NULL,                   -- R2 multipart upload id
  size          INTEGER NOT NULL,
  part_size     INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  completed_at  INTEGER,
  aborted_at    INTEGER
);
CREATE INDEX uploads_open ON uploads(completed_at, aborted_at, created_at);

-- ─── Search ──────────────────────────────────────────────────────────────────

-- Full-text index over the catalog, maintained by worker/db/fts.ts whenever an
-- item is written (people and series live in other tables, so triggers can't).
CREATE VIRTUAL TABLE items_fts USING fts5(
  item_id UNINDEXED,
  title,
  subtitle,
  people,
  series,
  description,
  tokenize = 'unicode61 remove_diacritics 2'
);

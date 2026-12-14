# AuraWeb

Audiobooks and podcasts for the household, streamed from Cloudflare instead
of a home server. AuraWeb replaces Audiobookshelf: a web player on your own
domain, and the backend the Aura app (a separate repository) connects to.

- **No server to run.** One Cloudflare Worker, a D1 database and an R2
  bucket. No egress fees for streaming.
- **Drop files in, books appear.** Uploading to R2 triggers an event; a
  queue consumer reads the files' headers with range requests, works out
  title, people, series, chapters and cover, and indexes the book.
- **Real streaming.** `.m4b`, `.mp3` and `.m4a` stream straight from R2 with
  HTTP Range (206), so seeking is instant in browsers and in Aura.
- **Progress everywhere.** Positions sync between the website and every
  Aura device; listening stats and streaks per person.
- **Private.** Everything sits behind Cloudflare Access: Google sign-in for
  browsers, a service token plus per-device tokens for Aura.

## Screenshots

![AuraWeb library home](docs/screenshots/home.png)

| Book details & chapters                                 | Now playing                                             |
| ------------------------------------------------------- | ------------------------------------------------------- |
| ![Book details and chapters](docs/screenshots/book.png) | ![Now playing player](docs/screenshots/now-playing.png) |

| Podcasts                                                    | Listening stats                                            |
| ----------------------------------------------------------- | ---------------------------------------------------------- |
| ![Podcast show and episodes](docs/screenshots/podcasts.png) | ![Listening stats and streaks](docs/screenshots/stats.png) |

## How it works

```
                      Cloudflare Access (Google sign-in / aura-app service token)
                                         │
 Browser / Aura ──► your custom domain ──┴─► Worker ─┬─ fetch:     web player + /api/v1
                                                     ├─ queue:     R2 events → folder scans
 rclone / Upload ──► R2 auraweb-library ──events──►  │             podcast downloads
                       audiobooks/ podcasts/         └─ scheduled: feeds, housekeeping
                       _derived/ (covers)                 │
                                                          ▼
                                                     D1 auraweb (catalog, users,
                                                     progress, stats, full-text search)
```

1. A file lands in `audiobooks/<Author>/[<Series>/]<Title>/` or
   `podcasts/<Show>/`. R2 sends an event to the `auraweb-events` queue.
2. The consumer notes which **folder** changed, and schedules one scan of it
   for 60 seconds later. More files arriving push the scan back, so a
   200-file upload is scanned once, when it's finished.
3. The scan reads each audio file's tags and chapters using a few small
   range reads (not the whole file), plus `metadata.json`, `.txt`, `.m3u`
   and images in the folder. It merges them (your website edits >
   `metadata.json` > text files > tags > folder names), orders the tracks,
   builds one chapter list for the whole book, picks a cover, and writes
   everything to D1 in one atomic batch.
4. The web player and Aura read the catalog from `/api/v1` and stream
   audio from `/api/v1/tracks/{id}/audio`.

## Managing the library

- **Upload** (`/upload`). Pick or drop whole folders. The page works out
  author, series and title from the folder names (or a `metadata.json`
  inside), shows where each book will land, and lets you fix it first.
  Files go straight to R2 in 50 MB parts, three at a time, and a failed part
  is retried on its own. Audible `.license.json` files and other non-library
  files are left out. Files already there are skipped; only admins can
  replace them.
- **Ingest status** (Settings → Ingest status). Every folder's state
  (waiting, reading, ready, failed, can't play) with the reason, and
  Rescan for one folder. **Scan library** finds folders added, changed or
  removed in R2 without the app (for example by rclone). **Fill missing
  details** looks every book up online and fills only empty fields.
- **Edit details** (a book's ⋮ menu). Every field, the chapters and the
  cover. Fields you edit are locked, so rescans keep your version, and
  written back to the folder's `metadata.json` (Audiobookshelf's format) so
  the files carry them too. **Find details online** searches Audible (with
  chapter timings from Audnexus), Google Books, Open Library and Apple
  Books; you tick which fields to copy. Chapter timings only copy when the
  recording is the same length.
- **History and undo.** Each book lists its edits. Admins can undo one,
  which restores the old values and locks. Cover changes can't be undone.
- **Delete** (admins). Removes the book's files from R2 and it from the
  catalog. Listening progress is kept, so uploading the same folder again
  brings it back.
- **Podcasts** (Podcasts → Add podcast, power users and contributors). Search
  the Apple Podcasts directory or paste a feed address (private feeds too),
  preview it, and subscribe. Episode files already in the show's folder are
  matched to the feed instead of downloaded again. Feeds are checked every hour
  (conditional requests, so an unchanged feed costs almost nothing) and new
  episodes download automatically, up to 5 at a time, unless that's turned
  off. Older episodes stay listed: download any of them from the show page.
  **Download settings** (the show's ⋮ menu) can keep only the latest N
  downloads; it only ever deletes episodes AuraWeb downloaded, never files
  that were already in the library or episodes someone is part-way through.
  Downloads stream into R2 (in 10 MB parts when the size isn't known) and
  failed ones retry three times. **Unsubscribe** (admins) stops checking the
  feed and keeps downloaded episodes.
- **Book downloads** (a book's page, power users and above). Download a
  single-file book directly, a multi-file book as a streamed `.zip` archive,
  or individual tracks from **Files**.
- **People** (Settings → People, admins). Invite by email with a role,
  change roles, remove people. Access still decides who can reach the
  site, so add each person to the Access policy as well.

## Roles

| Role        | Can                                                                                    |
| ----------- | -------------------------------------------------------------------------------------- |
| Listener    | Browse, play, sync progress, see their own stats, pair their own devices               |
| Power User  | Also download books, subscribe to podcasts and download episodes                       |
| Contributor | Also upload books, edit details, scan the library, see ingest status                   |
| Admin       | Also delete books and shows, manage people and everyone's devices, undo anyone's edits |

## Deploying to Cloudflare

AuraWeb deploys from GitHub through the Cloudflare dashboard (Workers
Builds). Fork or copy this repository, then:

1. **Create the resources** in the dashboard: a D1 database `auraweb`, an
   R2 bucket `auraweb-library`, the queues `auraweb-events`,
   `auraweb-jobs` and `auraweb-dlq`, and R2 event notifications for
   `audiobooks/` and `podcasts/`.
2. **Set up Cloudflare Access** for the hostname you'll use, before the
   first deploy, with Google sign-in for people and a service token for
   the Aura app.
3. **Connect the repository**: Workers & Pages → Create → Import a
   repository, with these settings:

   | Setting         | Value                                                                  |
   | --------------- | ---------------------------------------------------------------------- |
   | Build command   | `npm run configure:deploy && npm run build`                            |
   | Deploy command  | `npm run db:migrate:remote && npx wrangler deploy`                     |
   | Build variables | `AURAWEB_DOMAIN`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `D1_DATABASE_ID` |

4. **Add the secrets** under the Worker's Settings → Variables and Secrets:
   `ADMIN_EMAILS`, `TOKEN_SIGNING_KEY` and the Aura service token.

After that, every push to `main` deploys. Your domain, Access team and
database id live only in the dashboard: `wrangler.jsonc` holds placeholders,
and the build fills them in from the build variables.

The full walk-through:

1. [docs/deployment.md](docs/deployment.md): resources, connecting the
   repository, secrets, costs (about $6.65/month at 120 GB).
2. [docs/zero-trust-setup.md](docs/zero-trust-setup.md): Google sign-in,
   the Aura service token, WAF challenge and rate limit.
3. [docs/migration.md](docs/migration.md): one-time copy of an existing
   Audiobookshelf library with rclone.
4. [docs/qa-checklist.md](docs/qa-checklist.md): what to check by hand on
   the live site before retiring Audiobookshelf.

Connecting the Aura app is covered in
[docs/aura-integration.md](docs/aura-integration.md).

## Local development

Needs **Node.js 24** or later.

```powershell
npm install
```

```powershell
Copy-Item .dev.vars.example .dev.vars
```

Edit `.dev.vars` and set `DEV_EMAIL` and `ADMIN_EMAILS` to your address.
On `localhost` there's no Cloudflare Access, so `DEV_EMAIL` acts as the
signed-in user. It is ignored on every other host.

```powershell
npm run db:migrate:local
```

```powershell
npm run dev
```

Vite serves the web player and runs the Worker in the real Workers runtime,
with local D1, R2 and Queues under `.wrangler/state`. Nothing touches your
Cloudflare account.

For a sample library (8 short books with covers, a podcast, and two weeks
of listening history for `DEV_EMAIL`), run this once after migrating:

```powershell
npm run seed:dev
```

Local R2 doesn't send event notifications, so files you put there with
Wrangler aren't picked up by themselves. Upload through the web **Upload**
page instead, or put files in place and select **Scan library** on
**Settings → Ingest**.

### Checks

| Command              | What it does                                                                           |
| -------------------- | -------------------------------------------------------------------------------------- |
| `npm test`           | All tests: Worker tests inside workerd with real local D1/R2/Queues, UI tests in jsdom |
| `npm run test:watch` | The same, re-running on change                                                         |
| `npm run typecheck`  | TypeScript for the web app, Worker, scripts and tests                                  |
| `npm run lint`       | ESLint                                                                                 |
| `npm run format`     | Prettier                                                                               |

GitHub Actions runs typecheck, lint and tests on every push and pull
request.

### Tools

| Command                                    | What it does                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `npm run probe -- <file>…`                 | Show what the Worker reads from audio files: tags, chapters, and how many range reads it needs |
| `npm run probe -- --book <root> <folder>…` | Preview exactly how a book folder will be indexed, before uploading                            |
| `npm run seed:dev`                         | Fill the local library with sample books, a podcast and listening history                      |
| `npm run --silent openapi > openapi.json`  | Print the API's OpenAPI 3.1 document (also served at `/api/v1/openapi.json`)                   |
| `npm run setup:cloudflare`                 | Optional: create the Cloudflare resources from a terminal instead of the dashboard             |
| `npm run configure:deploy`                 | Fill your deployment's values into `wrangler.jsonc` from environment variables (build step)    |

## Project layout

```
worker/            The Cloudflare Worker
  index.ts           fetch / queue / scheduled entry points
  app.ts             Hono app, error handling, OpenAPI router
  api/v1/            HTTP routes: auth, me, devices, users, catalog, stream, progress
  auth/              Access JWT checks, device tokens, roles, rate limits
  db/                D1 reads and writes: catalog, progress and stats, users, search
  ingest/            R2 events → folder scans: path rules, sidecars, merge, chapters
    probe/             Tag and chapter reading over R2 range requests (music-metadata)
  lib/               Small helpers: ranges, ids, text, time, errors
shared/schemas.ts  Zod schemas shared by the Worker, web app and OpenAPI document
web/               The web player (Preact + Tailwind)
migrations/        D1 schema
scripts/           Setup, probe, local seed and OpenAPI tools; rclone filter for the migration
test/              Vitest: worker/ (runs in workerd), ui/ (jsdom) and fixtures (synthetic m4b/mp3)
docs/              Deployment, Zero Trust, migration, QA, Aura integration
```

## API

Everything is under `/api/v1`, described by the OpenAPI document at
`/api/v1/openapi.json`. The main groups:

| Path                                                                                   | For                                                   |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `/home`, `/items`, `/items/{id}`, `/search`, `/genres`, `/people/{id}`, `/series/{id}` | Browsing the catalog                                  |
| `/tracks/{id}/audio`, `/episodes/{id}/audio`, `/items/{id}/cover`                      | Streaming (Range / 206) and covers                    |
| `/progress`, `/progress/{itemId}[/episodes/{episodeId}]`                               | Progress sync (newest wins, incremental with `since`) |
| `/me`, `/me/stats`                                                                     | Profile, time zone, listening stats                   |
| `/devices`, `/auth/pair`, `/auth/refresh`                                              | Pairing Aura devices with a QR code                   |
| `/users`                                                                               | Roles and invites (admins)                            |

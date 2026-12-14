# Connecting Aura to AuraWeb

This is the guide for porting the Aura Flutter app
(`Aura/aura`) from Audiobookshelf (ABS) to AuraWeb. It covers how Aura signs
in, which AuraWeb call replaces each ABS call, how playback, downloads and
progress change, and what to test.

The full contract is the OpenAPI document: `GET /api/v1/openapi.json` on a
running server, or `npm run openapi` in this repo. Field types below come
from `shared/schemas.ts`.

## What changes, in short

| Area           | Audiobookshelf today                                    | AuraWeb                                                                                               |
| -------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Sign-in        | Username and password → `POST /login`                   | Scan a QR code (or paste a setup string) from the web app → `POST /api/v1/auth/pair`                  |
| Every request  | `Authorization: Bearer`                                 | `Authorization: Bearer` **plus** the two Cloudflare Access service-token headers                      |
| Token refresh  | `POST /auth/refresh`, token in `x-refresh-token` header | `POST /api/v1/auth/refresh`, token in the JSON body; same rotate-on-use model                         |
| Playback       | Open a play session, stream `contentUrl?token=…`        | No sessions. Item detail lists the tracks; stream each `track.url` with the same headers as API calls |
| Progress       | Session sync every 15 s, `PATCH /api/me/progress`       | `PUT /api/v1/progress/{itemId}` (or `…/episodes/{episodeId}`) every 15 s                              |
| Live updates   | Socket.IO `user_item_progress_updated`                  | Poll `GET /api/v1/progress?since=<serverTime>`                                                        |
| Library shapes | `libraryItem.media.metadata…`                           | Flat `ItemSummary` / `ItemDetail`                                                                     |
| Stats          | `GET /api/me/listening-stats` (`days` map)              | `GET /api/v1/me/stats` (`days` array, plus streaks, top items and authors)                            |

Aura's token plumbing carries over almost unchanged: AuraWeb uses the same
model of a short access token, a rotating refresh token, refresh on 401, and
retry once. The work is mostly in the HTTP layer, the models, and playback.

## 1. Where to plug in

Every server call in Aura goes through one class, `AbsApi`
(`lib/api/abs_client.dart`), plus `AbsSocket` for live progress. Features
reach it through `absApiProvider` (`lib/data/providers.dart`). There's no
interface in front of it, so:

1. Extract an abstract `AuraBackend` from `AbsApi`'s public methods: sign-in,
   sign-out, `getMe`, libraries, home shelves, genres, item lists, item
   detail, search, cover URL and headers, "open for playback", track URLs,
   progress updates, downloads and stats. Add a `Stream<MediaProgress>` for
   live progress in place of `AbsSocket`.
2. Make `absApiProvider` return `AuraBackend`. Keep `AbsApi` as one
   implementation, so ABS keeps working during the parallel run.
3. Add `AuraWebApi implements AuraBackend`. It maps AuraWeb JSON into Aura's
   existing models (`LibraryItem`, `PlaybackSession`, `MediaProgress`, …) so
   the screens don't change.
4. Move the ABS-specific inputs callers build today behind the interface:
   - filter strings (`authors.<base64>`);
   - sort keys (`media.metadata.title`);
   - personalized shelf ids;
   - `trackUrl` / `coverUrl` building.

`ServerConfig` gains a `kind` field (`abs` or `auraweb`); existing saved
servers default to `abs`.

## 2. Pairing and authentication

### The setup string

In the web app, **Settings → Devices → Pair a device** shows an 8-character
code and a QR code. Both are valid for 10 minutes and work once. The QR code
holds a setup string:

```
aura1:<base64url(JSON)>
JSON = { "v": 1, "url": "https://books.example.com", "clientId": "…", "clientSecret": "…", "code": "K7QX-M2PD" }
```

`clientId` and `clientSecret` are the Cloudflare Access service token for
Aura. Every request has to carry them, or Access stops it before it reaches
the Worker. They're the same for every device. Each device's own identity is
its bearer token.

On the Aura side:

- **Scanning.** Add `mobile_scanner`, and also accept a pasted setup string
  (for a phone that can't scan its own screen). Decode the setup string,
  check `v == 1`, and trim a trailing `/` from `url`.
- **Storage.** Keep `clientId`, `clientSecret`, the access token and the
  refresh token in `flutter_secure_storage`, under the server's key next to
  today's `aura.tokens.<serverId>`. Never put them in SharedPreferences.
- **Server id.** Use `authority:userId`, as now.

### Pair

```
POST /api/v1/auth/pair
CF-Access-Client-Id: <clientId>
CF-Access-Client-Secret: <clientSecret>
Content-Type: application/json

{ "code": "K7QX-M2PD", "deviceName": "Pixel 9" }
```

→ `200 TokenPair`:

```json
{
  "accessToken": "at1.…",
  "refreshToken": "…",
  "expiresIn": 900,
  "deviceId": "…",
  "user": { "id": "…", "email": "…", "name": "Sam", "role": "listener", "timezone": null }
}
```

Errors: `401` when the code is wrong, expired or used; `429` after too many
tries. Send the phone's model as `deviceName`; people see it on their
Devices page and can sign that device out from there.

### Every request after that

```
CF-Access-Client-Id: <clientId>
CF-Access-Client-Secret: <clientSecret>
Authorization: Bearer <accessToken>
```

Add all three in the dio `onRequest` interceptor. Also send them on:

- cover images (`coverHeaders` for `cached_network_image`);
- audio streams (section 4);
- downloads (section 6).

Don't rely on the `CF_Authorization` cookie that Access may set. Sending the
headers on every request is simpler and is what the Worker checks.

### Refresh

Access tokens last 15 minutes. On a `401`, refresh and retry once, as the
current interceptor does:

```
POST /api/v1/auth/refresh          (service-token headers only, no Authorization)
{ "refreshToken": "…" }
```

→ `200 TokenPair`, with **both** tokens new. Save them before retrying.

- The previous refresh token works **once** more within 2 minutes of a
  rotation. That covers a refresh whose response was lost on a bad network:
  retrying it gets a new pair.
- Any other reuse signs the device out, because it means someone else has
  this device's tokens. That includes the previous token a second time or
  after 2 minutes, and a token that such a retry replaced.
  - Keep the single-flight guard, so the app never sends two refreshes at
    once.
  - Always keep the tokens from the **latest** response. Never go back to an
    earlier one.
- A `401` from refresh means the device was signed out or removed. That's
  terminal: clear the tokens and go back to pairing, as `AbsAuthExpiredException`
  does now.
- A `403` with code `forbidden` on any call means the service-token headers
  are wrong or missing. Treat it like a signed-out device.

### Sign out

`POST /api/v1/auth/logout` with the normal headers revokes this device's
refresh token. Then remove the server entry.

### Who am I

`GET /api/v1/me` → `{ user, permissions[], via: "device", deviceId }`.

- Use `user.role` and `permissions` to hide what the person can't do. Aura
  only needs listening permissions today.
- Progress is no longer embedded here (ABS put `mediaProgress[]` in `/api/me`).
  Seed the progress map from `GET /api/v1/progress` (section 5).
- `PATCH /api/v1/me { "timezone": "America/New_York" }` once after pairing,
  so stats days end at the listener's midnight.

## 3. Endpoint map

All AuraWeb paths are under `/api/v1`.

| Aura today (ABS)                              | AuraWeb                                                     | Notes                                                                                                          |
| --------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `POST /login`                                 | `POST /auth/pair`                                           | Section 2                                                                                                      |
| `POST /auth/refresh`                          | `POST /auth/refresh`                                        | Body instead of header                                                                                         |
| `POST /logout`                                | `POST /auth/logout`                                         |                                                                                                                |
| `GET /ping`                                   | `GET /health`                                               | Needs only the service-token headers                                                                           |
| `GET /api/me`                                 | `GET /me` + `GET /progress`                                 |                                                                                                                |
| `GET /api/libraries`                          | none                                                        | There are always two: `books` and `podcasts`. Hard-code two `AbsLibrary` entries with ids `books` / `podcasts` |
| `GET /api/libraries/{id}/personalized`        | `GET /home`                                                 | One call covers both libraries; see below                                                                      |
| `GET /api/libraries/{id}/filterdata`          | `GET /genres?library=books`                                 | `{ genres: [{ name, count }] }`                                                                                |
| `GET /api/libraries/{id}/items`               | `GET /items?library=…&sort=…&order=…&<filter>&cursor&limit` | Cursor paging; see below                                                                                       |
| `GET /api/items/{id}?expanded=1`              | `GET /items/{id}`                                           | Includes tracks, chapters, the caller's progress, and episodes for podcasts                                    |
| `GET /api/libraries/{id}/search`              | `GET /search?q=`                                            | `{ items[], people[], series[] }`                                                                              |
| `GET /api/items/{id}/cover`                   | `item.coverUrl`                                             | Already versioned (`?v=`); cache it forever                                                                    |
| `POST /api/items/{id}/play[/{ep}]`            | none: `GET /items/{id}`                                     | Section 4                                                                                                      |
| `POST /api/session/{id}/sync`, `/close`       | `PUT /progress/{itemId}[/episodes/{episodeId}]`             | Section 5                                                                                                      |
| `PATCH /api/me/progress/{itemId}[/{ep}]`      | same `PUT`, or `DELETE` to mark as not started              |                                                                                                                |
| `GET /api/me/listening-stats`                 | `GET /me/stats`                                             | Section 7                                                                                                      |
| Socket.IO                                     | `GET /progress?since=`                                      | Section 5                                                                                                      |
| (author and series filters on the items list) | `GET /people/{id}`, `GET /series/{id}`                      | Both return their items directly; series come in reading order                                                 |

### Home shelves

`GET /home` →
`{ continueListening[], continueSeries[], recentlyAdded[], newEpisodes[], continueEpisodes[] }`.

Map them to Aura's shelf ids:

| AuraWeb field       | Aura shelf id        | Library  |
| ------------------- | -------------------- | -------- |
| `continueListening` | `continue-listening` | books    |
| `continueSeries`    | `continue-series`    | books    |
| `recentlyAdded`     | `recently-added`     | books    |
| `continueEpisodes`  | `continue-listening` | podcasts |
| `newEpisodes`       | `newest-episodes`    | podcasts |

There's no "listen again" shelf. If it's wanted, fill it from
`GET /items?status=finished&sort=recent`.

### Lists, filters and sorting

| Aura filter today      | AuraWeb query        |
| ---------------------- | -------------------- |
| `authors.<b64 id>`     | `author=<id>`        |
| `series.<b64 id>`      | `series=<id>`        |
| `narrators.<b64 name>` | `narrator=<id>`      |
| `genres.<b64 name>`    | `genre=<name>`       |
| `progress.in-progress` | `status=in-progress` |
| `progress.finished`    | `status=finished`    |
| `progress.not-started` | `status=not-started` |

Narrators are filtered by **id**, which comes from `item.narrators[].id`, not
by name.

| Aura sort today             | AuraWeb `sort` |
| --------------------------- | -------------- |
| `media.metadata.title`      | `title`        |
| `media.metadata.authorName` | `author`       |
| `addedAt`                   | `added`        |
| `media.duration`            | `duration`     |

Also available: `recent` (last listened). `order=asc|desc`.

Paging is by cursor, not page number. The response is
`{ items[], total, nextCursor }`; pass `cursor=nextCursor` for the next page
until it's `null`. `limit` goes up to 200 (default 60).

### Model mapping (`LibraryItem`)

| Aura reads (ABS)                                       | AuraWeb `ItemSummary` / `ItemDetail`                               |
| ------------------------------------------------------ | ------------------------------------------------------------------ |
| `id`, `mediaType`, `addedAt` (ms)                      | same names                                                         |
| `libraryId`                                            | `libraryId`                                                        |
| `media.metadata.title`, `subtitle`                     | `title`, `subtitle`                                                |
| `authorName` / `authors[{id,name}]`                    | `authors[{id,name}]` (join names for `authorName`)                 |
| `narratorName` / `narrators[]`                         | `narrators[{id,name}]`                                             |
| `series[{id,name,sequence}]`                           | `series[{id,name,sequence}]`                                       |
| `genres[]`, `description`, `publishedYear`, `explicit` | same names (`description` is HTML; Aura already strips it)         |
| `media.duration`                                       | `duration` (seconds)                                               |
| `media.numTracks`                                      | `tracks.length` (detail only)                                      |
| `media.numEpisodes`                                    | `episodeCount` (downloaded episodes only)                          |
| `media.coverPath`                                      | `coverUrl` (relative URL, or `null`)                               |
| `media.chapters[{id,start,end,title}]`                 | `chapters[{index,start,end,title}]` (seconds on the book timeline) |
| embedded progress                                      | `progress` (books; `null` if never started)                        |
| `media.episodes[]`                                     | `episodes[]`: see below                                            |

Also new: `status` (`"unsupported"` means the files can't be played, such as
encrypted `.aaxc`; show the book but disable Play), `listenedSeconds`, and
`publisher`, `language` and `isbn`.

**Episodes.** `{ id, itemId, title, description, pubDate, season, episode, duration, status, audioUrl, chapters[], progress }`.

- A show subscribed to a feed lists every feed episode. Those not downloaded
  yet have `audioUrl: null` and a `status` of `available`, `queued`,
  `downloading` or `failed`.
- Aura can't play those. Show them dimmed with their status, or filter to
  `audioUrl != null`.
- Asking for a download (`POST /episodes/{id}/download`) is for power users
  and contributors and is a nice-to-have, not needed for the first version.
- Map `pubDate` → `publishedAt`.

## 4. Playback

There are no play sessions. To play:

1. `GET /items/{id}`. It's often already cached from the detail screen.
2. Build the playlist from `tracks[]`, ordered by `index`. Each track has
   `{ id, index, title, duration, startOffset, mime, size, url }`. `startOffset`
   and `duration` are in seconds on the book's single timeline, exactly what
   `locateTrack` / `globalPosition` use today.
3. Resume at `item.progress?.position ?? 0`, or at the episode's
   `progress.position`.
4. Chapters are `item.chapters` (or `episode.chapters`), in book-timeline
   seconds.

A `PlaybackSession` can be built in memory from these (`currentTime` from
progress, `audioTracks` from tracks, `id` = `"auraweb:<itemId>[:<episodeId>]"`),
so the player code barely changes. Session recovery (re-opening after a
stall) just re-reads the item, which is now optional: track URLs don't
expire.

**Audio requests need the headers.** AuraWeb doesn't accept tokens in query
strings: they would end up in logs and caches. Pass headers to just_audio
instead:

```dart
AudioSource.uri(
  Uri.parse('$baseUrl${track.url}'),
  headers: backend.authHeaders(), // CF-Access-Client-Id/-Secret + Authorization
  tag: mediaItem,
)
```

just_audio serves header-carrying sources through its local proxy on
Android and iOS. The access token is only checked when a request starts, so a
long track keeps playing after the token expires. A **new** request (a seek
past what's buffered, or the next file) needs a fresh token. Before handing
URLs to the player, refresh if the token expires within the next few minutes,
and rebuild the source if a range request fails with 401.

Streams support `Range` → `206`, `If-Range`, and `HEAD`. Seeking anywhere is
instant.

For a podcast episode, play `episode.audioUrl` the same way: one track, start
offset 0.

## 5. Progress

### Reporting

```
PUT /api/v1/progress/{itemId}                          (books)
PUT /api/v1/progress/{itemId}/episodes/{episodeId}     (podcast episodes)
{
  "position": 1234.5,          // seconds on the book timeline
  "duration": 36000,
  "isFinished": false,         // optional; true at the end
  "listenedSeconds": 15.0,     // listened since the previous report (for stats)
  "localDate": "2026-12-04",   // the listener's date for listenedSeconds
  "reportId": "<uuid>",        // makes retries safe: counted once
  "clientUpdatedAt": 1796440000000  // device clock (ms) when this position was reached
}
```

→ `200 Progress`.

- **When to report:**
  - Every 15 s while playing, on pause, when switching items, and on finish.
    This replaces session `sync`, `close` and `PATCH /api/me/progress`, for
    streamed and downloaded playback alike.
  - `listenedSeconds` comes from today's stopwatch; it was `timeListened`.
  - Send `isFinished: true` at the end of a book. Don't send a separate PATCH.
- **Conflicts:**
  - The newest `clientUpdatedAt` wins. A report older than what the server
    has is ignored for position, but its `listenedSeconds` still counts.
  - Replaying the offline queue in any order is therefore safe.
- **Offline queue** (`OfflineProgressQueue`):
  - Store the whole PUT body, including `reportId` and `clientUpdatedAt` as
    first recorded.
  - Keep every entry, not only the newest per item. Older ones still carry
    listening time for stats, and `reportId` stops double counting.
  - Flush in order. A `4xx` other than 401/429 means drop that entry.
- **Mark as not started:** `DELETE /progress/{itemId}[/episodes/{episodeId}]`.

### Reading and live updates

`GET /api/v1/progress` → `{ progress: Progress[], serverTime }`. `Progress`
has these fields:

- `itemId`, `episodeId`, `position`, `duration`, `progress` (0–1);
- `isFinished`, `startedAt`, `finishedAt`;
- `clientUpdatedAt`, `updatedAt`.

Map it to `MediaProgress`:

| AuraWeb         | `MediaProgress` |
| --------------- | --------------- |
| `position`      | `currentTime`   |
| `updatedAt`     | `lastUpdate`    |
| everything else | same name       |

For `id`, use `"<itemId>|<episodeId>"`.

There's no socket. In its place:

1. On startup, `GET /progress` and keep `serverTime`.
2. On app resume, on opening Home or an item, and every 60 s while the app is
   in the foreground, `GET /progress?since=<serverTime>`. Only what changed
   comes back. Merge it with the existing last-write-wins rule (by
   `lastUpdate`), then keep the new `serverTime`.

This keeps "paused on the laptop, resume on the phone" working, with up to a
minute's lag instead of instant.

## 6. Downloads

Same flow as today, without the play session:

1. `GET /items/{id}` for tracks, chapters and the cover URL.
2. Download each `track.url` with dio and the auth headers, as `track_NNN.<ext>`
   (the extension comes from `track.filename`). `GET /tracks/{id}/audio`
   works for all roles (including `listener`) for playback and offline caching;
   web file-download endpoints (`GET /items/{id}/download` and
   `GET /tracks/{id}/download`) require `book.download` (`power_user`,
   `contributor`, or `admin`).
3. Download `coverUrl` the same way, as `cover.img`.
4. Write `manifest.json` as now, with `startOffset` and `duration` from the
   tracks.

R2 is never billed for egress, so downloads cost nothing extra. Podcast
episodes can now be downloaded too: one file from `episode.audioUrl`.

## 7. Stats

`GET /api/v1/me/stats` returns these fields:

- `todaySeconds`, `weekSeconds`, `allTimeSeconds`;
- `currentStreakDays`, `longestStreakDays`;
- `days[{date, seconds}]`: the last 14 local days, oldest first;
- `booksFinished`, `episodesFinished`;
- `topItems[]`, `topAuthors[]`, `timezone`.

To keep `ListeningStats` unchanged: `today` = `todaySeconds`, `totalTime` =
`allTimeSeconds`, and `days` = the array turned into a `{date: seconds}` map.
The server already computes streaks and finished counts, so the stats screen
can use those directly instead of working them out.

## 8. Covers and artwork

- **In-app images:** `cached_network_image` with `httpHeaders:
backend.authHeaders()`. `coverUrl` changes whenever the cover does, so the
  cache never goes stale.
- **Lock screen, notification and Android Auto (`artUri`):** these load
  images outside the app and can't send headers. Fetch the cover with headers
  into the app's cache directory and pass a `file://` URI.
  - `audio_service` accepts file URIs.
  - Downloaded books already have `cover.img`.
  - This replaces the `?token=` URLs in `coverUrlForCar` and `car_browse.dart`.

## 9. Errors and limits

Every error body has the same shape:
`{ "error": { "code": "not_found", "message": "Book not found" } }`.
`message` is written for people, so it can be shown as-is.

| Status | Meaning                                                                                                   |
| ------ | --------------------------------------------------------------------------------------------------------- |
| 400    | Bad input (`validation`)                                                                                  |
| 401    | Access token missing, expired, or the device signed out → refresh once, then re-pair                      |
| 403    | Not allowed for this role, or the service-token headers are wrong                                         |
| 404    | Not found                                                                                                 |
| 409    | Conflict (e.g. already subscribed)                                                                        |
| 429    | Rate limited (pairing, refresh, provider lookups). Back off for a minute; there's no `Retry-After` header |
| 5xx    | Retry later; progress reports go to the offline queue                                                     |

A request without valid service-token headers never reaches the Worker:
Cloudflare Access answers it, with a redirect or a `403` HTML page. If a
response isn't JSON, treat it as "service token rejected" and say so in the
UI. That usually means the token was rotated: pair again to get the new one.

## 10. Testing

- **Against local dev:**
  - Run `npm run dev` in AuraWeb (port 5190) and, for sample data,
    `npm run seed:dev`.
  - Local dev skips Access only for requests whose host is `localhost`. From
    an emulator or phone, run `adb reverse tcp:5190 tcp:5190` and use
    `http://localhost:5190` (not `10.0.2.2`).
  - Pair with a code from `http://localhost:5190/settings/devices`. The
    service-token headers are ignored locally; device tokens are checked as
    in production.
- **Unit tests:**
  - `test/api/abs_client_test.dart` and `auth_refresh_test.dart` build
    `AbsApi` with a custom `Dio`; do the same for `AuraWebApi`.
  - Use JSON captured from local dev as fixtures.
  - `tool/mock_abs_server.py` stays as the ABS reference.
- **Manual checks:** the Aura section of [qa-checklist.md](qa-checklist.md),
  covering:
  - pair by QR;
  - stream a multi-file book across file boundaries;
  - seek after 15 minutes of playback (token refreshed);
  - download, then play in airplane mode and reconnect (queue flushes once,
    stats count once);
  - progress moving between phone and web within a minute;
  - signing the device out from the web (the app goes back to pairing).

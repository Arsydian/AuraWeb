# Manual QA checklist

These are the checks the automated tests can't cover: real Cloudflare
Access, real phones and browsers, the real library, and the Aura app. Do
them after the first deploy ([deployment.md](deployment.md)) and before
retiring Audiobookshelf.

Things already checked locally, against the production build, are noted.
Repeat them on the live site anyway: Access and real R2 events only exist
there.

## Access and security

- [ ] A Google account in the household signs in; one outside it is refused
      by Access before the site loads.
- [ ] A burst of signed-out requests is blocked by the rate-limiting rule.
- [ ] A listener can't open `/upload`, `/settings/ingest` or
      `/settings/people`, can't download books, and gets `403` from those API
      routes. (Every route's permission was reviewed and is covered by tests.)
- [ ] A power user can download books and subscribe/download podcasts, but
      gets `403` on upload, edit, rescan, ingest, delete, People and
      Unsubscribe.
- [ ] A contributor can upload, edit, download books and subscribe, but has no
      Delete, no People page, and no Unsubscribe.
- [ ] `https://<your hostname>/api/v1/me` without signing in returns
      Access's login page, not JSON.

## Playback (web)

- [ ] Desktop Chrome: a single-file `.m4b` plays, chapter jumps work, and
      scrubbing to the end is instant.
- [ ] Android Chrome: a multi-file book plays
      across file boundaries without a gap.
- [ ] Android Chrome: lock-screen controls work, and the position carries
      over to desktop (reload there).
- [ ] iPhone Safari: playback, background audio and lock-screen controls.
- [ ] The sleep timer stops at the end of a chapter and fades out.

## Library management

- [ ] Upload a folder with a 1 GB+ `.m4b` from the web page; it appears after
      the scan, and Ingest status shows it as ready.
- [ ] Upload the same folder again as a contributor: the files are skipped,
      not replaced.
- [ ] Edit a book's details and rescan: the edits survive, and
      `metadata.json` in R2 has them.
- [ ] Change a cover: the old one is kept under `_archive/` in R2.
- [ ] **Find details online** for a book with thin tags matches it on Audible.
- [ ] Delete a book (admin): it's gone from R2 and the library; uploading it
      again brings back listening progress.

## Podcasts

- [ ] Subscribe to a show after its folder has been copied
      and scanned. The preview says its files are already in the library,
      existing episodes are matched (not downloaded again), and the newest
      episode downloads.
- [ ] Over the next day a new episode downloads on its own (the feed is
      checked hourly).
- [ ] Download an older episode from the show page; it plays when it
      finishes.
- [ ] Set **Downloads to keep** to 3: only episodes AuraWeb downloaded are
      removed; copied back-catalog files stay.
- [ ] Subscribe to a feed by pasting its address (a private or
      members-only feed if you have one).

(Checked locally with fake feeds: the episode list, download and retry
states, the settings sheet, feed errors, Unsubscribe, and the Add podcast
page with search results and preview.)

## Aura app (after the Aura changes)

See [aura-integration.md](aura-integration.md).

- [ ] Pair Aura by scanning the QR code from **Settings → Devices**.
- [ ] Stream a multi-file book across file boundaries.
- [ ] Play for over 15 minutes, then seek far ahead: it keeps working after
      the access token refreshes.
- [ ] Download a book, play it in airplane mode, reconnect: progress syncs,
      and today's listening time counts once.
- [ ] Pause on the phone, open the web player: it resumes at the same spot
      (and the other way round, within a minute).
- [ ] Sign the phone out from **Settings → Devices** on the web: the app
      goes back to pairing on its next request.

## Migration and cut-over

- [ ] rclone copy finished; book and show counts match Audiobookshelf
      ([migration.md](migration.md), step 6).
- [ ] No `.license.json`, `.aaxc` or `01 eBooks` files in R2.
- [ ] Ingest status has no failed folders, or each one has a known reason.
- [ ] After a week of using both, retire Audiobookshelf.

# Moving the library into AuraWeb

A one-time copy of an existing audiobook library, such as the folder
Audiobookshelf reads, into the R2 bucket. AuraWeb indexes each book
automatically as its files arrive. After this, add new books from the web
**Upload** page.

The examples use `\\NAS\Audiobooks` for the library folder; use your own
path (a network share or a local folder). They assume podcasts are in a
`00 Podcasts` folder and ebooks in `01 eBooks`; if yours are elsewhere,
change the commands and `scripts/rclone-filter.txt` to match.

Plan on an evening for setup and a test batch, then let the full copy run
overnight. At 120 GB, the upload takes about 3 hours at 100 Mbit/s upload
speed, or 13 hours at 20 Mbit/s.

The source is only ever read. `rclone copy` adds files to R2 and never
changes or deletes anything there.

## What goes where

| In your library              | In R2 (`auraweb-library`)               |
| ---------------------------- | --------------------------------------- |
| `Author\Series\[02] Title\…` | `audiobooks/Author/Series/[02] Title/…` |
| `Author\Title\…`             | `audiobooks/Author/Title/…`             |
| `00 Podcasts\Show\…`         | `podcasts/Show/…`                       |
| `01 eBooks\…`                | Not copied                              |

The folder layout stays as it is. AuraWeb reads it the same way
Audiobookshelf does:

- **Author folder:** several authors split on `;`, `and` or `&`. A role
  after a dash, e.g. `Andrzej Sapkowski; David French - translator`.
- **Series folder** (optional), then a **title folder**. A leading number
  is the series position: `[05] Title`, `Book 5 - Title`, `5 - Title`,
  `05 Title`.
- **Disc folders** (`CD1`, `Disc 2`, `Part 3`) inside a title folder belong
  to that one book.
- **Sidecar files** in the title folder: `metadata.json` (written by
  ReadFree and Audiobookshelf), `desc.txt`, `reader.txt`, any `.txt` with
  "Key: value" lines, `.m3u` playlists for track order, and `cover.jpg`
  or any other image for the cover.

When they disagree, `metadata.json` wins over text files, text files over
the audio's own tags, and tags over folder names. Anything you later edit on
the website wins over all of them.

These files are **left out** by `scripts/rclone-filter.txt`:

| Files                        | Why                                                                  |
| ---------------------------- | -------------------------------------------------------------------- |
| `01 eBooks\`                 | AuraWeb is audio only                                                |
| `00 Podcasts\`               | Copied separately, into `podcasts/`                                  |
| `*.aaxc`, `*.aax`            | Audible's encrypted format; nothing in a browser or Aura can play it |
| `*.license.json`             | Audible license keys for those `.aaxc` files. Keep them private      |
| `sync.ffs_db` and OS clutter | Not part of the library                                              |

Convert any book you only have as `.aaxc` to `.m4b` first, then upload
the `.m4b` from the **Upload** page. If you copy a `.aaxc` anyway, its book shows as
"unsupported" on the **Ingest** page instead of in the library.

## 1. Preview a few books (optional)

See exactly how AuraWeb will read a folder, before anything is uploaded:

```powershell
npm run probe -- --book "\\NAS\Audiobooks" "Andy Weir/Project Hail Mary"
```

It prints the title, people, series, track order, chapters and cover the
Worker would produce, and any warnings. Folders are relative to the library
root; list several to check more at once. Try one single-file `.m4b`, one
multi-part `.mp3` book, and one with a `metadata.json`.

## 2. Create an R2 access key for rclone

Cloudflare dashboard → **R2 Object Storage → Manage API tokens → Create
Account API token**:

- name `rclone migration`
- permission **Object Read & Write**
- **Apply to specific buckets only:** `auraweb-library`
- TTL: **1 week** (you'll delete it afterwards anyway)

Copy the **Access Key ID**, the **Secret Access Key** and the **S3 endpoint**
(`https://<account id>.r2.cloudflarestorage.com`). The secret is shown only
once.

## 3. Set up rclone

Install it:

```powershell
winget install Rclone.Rclone
```

Open a new terminal so `rclone` is on the path, then:

```powershell
rclone config
```

Answer:

| Prompt               | Answer                                       |
| -------------------- | -------------------------------------------- |
| New remote           | `n`                                          |
| name                 | `r2`                                         |
| Storage              | `s3` (Amazon S3 Compliant Storage Providers) |
| provider             | `Cloudflare`                                 |
| env_auth             | `false` (the default)                        |
| access_key_id        | the Access Key ID                            |
| secret_access_key    | the Secret Access Key                        |
| region               | `auto`                                       |
| endpoint             | the S3 endpoint                              |
| Edit advanced config | `n`                                          |
| Keep this remote     | `y`, then `q`                                |

Typing the keys into `rclone config` keeps them out of your shell history.
rclone stores them in its config file until step 7 removes them.

Check it can see the bucket:

```powershell
rclone lsd r2:auraweb-library --s3-no-check-bucket
```

An empty bucket prints nothing and no error. (The key can only use this one
bucket, so `--s3-no-check-bucket` stops rclone from trying to create it.)

## 4. Upload a test batch

Run the commands from the AuraWeb folder, so `scripts/rclone-filter.txt` is
found. Start with one author:

```powershell
rclone copy "\\NAS\Audiobooks\Andy Weir" "r2:auraweb-library/audiobooks/Andy Weir" --filter-from scripts/rclone-filter.txt --s3-no-check-bucket --progress
```

About a minute after the last file lands, the books should appear in the
library and on **Settings → Ingest** as indexed. Open one: check the cover,
chapters and narrator, then play and seek.

## 5. Upload everything

First a dry run, which lists what would be copied without copying it:

```powershell
rclone copy "\\NAS\Audiobooks" r2:auraweb-library/audiobooks --filter-from scripts/rclone-filter.txt --s3-no-check-bucket --dry-run
```

Scroll through: no `01 eBooks`, `00 Podcasts`, `.aaxc` or `.license.json`
paths should appear. Then the real copy:

```powershell
rclone copy "\\NAS\Audiobooks" r2:auraweb-library/audiobooks --filter-from scripts/rclone-filter.txt --s3-no-check-bucket --transfers 4 --progress --log-file migration.log --log-level INFO
```

- **Stopping and resuming:** stop with Ctrl+C at any time. Run the same
  command again to continue; files already in R2 with the same size and date
  are skipped. The test batch from step 4 is skipped the same way.
- **Keeping the network usable during the day:** add
  `--bwlimit "08:00,5M 23:00,off"` to cap uploads at 5 MB/s from 8 am to
  11 pm.
- **Books with many parts** may show up with only some parts while the rest
  are still uploading. The book fills in when the remaining files arrive.

Then the podcasts:

```powershell
rclone copy "\\NAS\Audiobooks\00 Podcasts" r2:auraweb-library/podcasts --filter-from scripts/rclone-filter.txt --s3-no-check-bucket --progress
```

Each show folder becomes a podcast. Episode titles come from the files'
tags or names, and dates from their tags.

To keep a show up to date, subscribe to its RSS feed after the copy has
been scanned (**Podcasts → Add podcast**, search for the show or paste its
feed address). The preview says when the show's files are already in the
library. Subscribing uses the same folder and matches feed episodes to the
copied files by title (or by date when the titles differ a little), so the
back catalog isn't downloaded again, and those episodes take the feed's
titles and descriptions. Copy the back catalog even for shows you'll
subscribe to: many feeds list only recent episodes, so the copy can be the
only source of the old ones. Copied files are never deleted by a show's
"downloads to keep" setting.

Don't use `rclone sync` or `rclone move` for any of this. `sync` deletes
files at the destination that aren't at the source, and `move` deletes the
source files.

## 6. Check the result

Compare file counts and sizes on both sides:

```powershell
rclone size "\\NAS\Audiobooks" --filter-from scripts/rclone-filter.txt
```

```powershell
rclone size r2:auraweb-library/audiobooks --s3-no-check-bucket
```

List anything that's missing or a different size in R2:

```powershell
rclone check "\\NAS\Audiobooks" r2:auraweb-library/audiobooks --filter-from scripts/rclone-filter.txt --s3-no-check-bucket --one-way --size-only
```

Then open **Settings → Ingest** on the website. Every book folder is listed
with its state:

| State              | Meaning                                                            |
| ------------------ | ------------------------------------------------------------------ |
| Indexed            | In the library                                                     |
| Pending / Scanning | Waiting for files to stop arriving, or being read now              |
| Failed             | The files couldn't be read; the error says why. Fix and **Rescan** |
| Unsupported        | Only `.aax`/`.aaxc` audio in the folder                            |
| Empty              | No audio at all, e.g. a folder with only a picture                 |

Books with thin or wrong details: open them and use **Edit** or **Match**
to look them up on Audible, Google Books, Open Library or iTunes.

## 7. Clean up

Remove rclone's copy of the key:

```powershell
rclone config delete r2
```

Then delete the `rclone migration` token in **R2 Object Storage → Manage API
tokens**. Keep `migration.log` until you're happy with the library; it's
ignored by git.

## Adding books later

- **Website:** **Upload**, then pick or drop a book folder. Admins and
  contributors can upload. Parts upload 50 MB at a time, so large `.m4b`
  files are fine, and a dropped connection only repeats the current part.
- **ReadFree:** its book folders already contain `metadata.json` and
  `cover.jpg`. Upload the whole folder and AuraWeb uses both.
- **rclone:** the step 3 setup with a new token, then copy just the new
  folder, e.g.
  `rclone copy "D:\New\Author\Title" "r2:auraweb-library/audiobooks/Author/Title" --s3-no-check-bucket`.

# Deployment

AuraWeb is one Cloudflare Worker on `books.phnxlabs.dev` with a D1 database,
an R2 bucket and three queues. It needs **Workers Paid** ($5/month): folder
scans use up to 5 minutes of CPU, far past the free plan's 10 ms.

The order matters. Access must protect `books.phnxlabs.dev` **before** the
first deploy creates the hostname, so the site is never reachable without
sign-in.

1. Create the Cloudflare resources (script)
2. Set up Access and copy its AUD tag (dashboard)
3. Commit the config
4. Deploy (Workers Builds or `npm run deploy`)
5. Set the secrets (script)
6. Check it
7. Upload the library ([migration.md](migration.md))

**On Windows PowerShell**, `npx` and `npm` may fail with "npx.ps1 cannot be
loaded … is not digitally signed". Add `.cmd` to the command instead, e.g.
`npx.cmd wrangler login` or `npm.cmd run setup:cloudflare`. Command Prompt
and Git Bash don't need the `.cmd`.

## 1. Create the Cloudflare resources

```powershell
npm install
```

```powershell
npx wrangler login
```

```powershell
npm run setup:cloudflare
```

The script uses your logged-in Wrangler and is safe to run again; anything
that already exists is left alone. It creates:

| Resource               | Name                                          | Used for                         |
| ---------------------- | --------------------------------------------- | -------------------------------- |
| D1 database            | `auraweb`                                     | Catalog, users, progress, stats  |
| R2 bucket              | `auraweb-library`                             | Audio, covers, metadata files    |
| Queue                  | `auraweb-events`                              | R2 upload/delete notifications   |
| Queue                  | `auraweb-jobs`                                | Folder scans, podcast downloads  |
| Queue                  | `auraweb-dlq`                                 | Messages that failed every retry |
| R2 event notifications | `audiobooks/`, `podcasts/` → `auraweb-events` | Automatic indexing               |

It also writes the new database id into `wrangler.jsonc` in place of
`00000000-0000-0000-0000-000000000000`.

## 2. Set up Access

Follow [zero-trust-setup.md](zero-trust-setup.md) steps 1–5, then put the
AUD tag in `wrangler.jsonc` → `vars` → `ACCESS_AUD`.

Keep the `aura-app` service token's Client ID and Secret at hand for step 5.

## 3. Commit the config

`wrangler.jsonc` now has the database id and AUD tag. Neither is secret.

```powershell
git add wrangler.jsonc
```

```powershell
git commit -m "Configure D1 database and Access audience"
```

```powershell
git push
```

## 4. Deploy

Pick one. Both run the database migrations before deploying.

### Option A: Workers Builds (deploys on every push, like bg.phnxlabs)

Cloudflare dashboard → **Workers & Pages → Create → Import a repository** →
GitHub → `Arsydian/AuraWeb`.

| Setting                            | Value                                              |
| ---------------------------------- | -------------------------------------------------- |
| Project name                       | `auraweb` (must match `name` in wrangler.jsonc)    |
| Production branch                  | `main`                                             |
| Build command                      | `npm run build`                                    |
| Deploy command                     | `npm run db:migrate:remote && npx wrangler deploy` |
| Builds for non-production branches | **Off** (preview URLs are disabled anyway)         |

Save and deploy. Later pushes to `main` deploy automatically. GitHub
Actions (`.github/workflows/ci.yml`) runs typecheck, lint and tests on every
push and pull request, separately from the deploy.

### Option B: from your computer

```powershell
npm run deploy
```

This builds the web app, applies migrations to the remote database, and
deploys the Worker.

### Either way

The first deploy creates the `books.phnxlabs.dev` DNS record and
certificate (`custom_domain: true`), and connects the Worker to the three
queues as their consumer. Certificates can take a few minutes.

## 5. Set the secrets

```powershell
npm run setup:cloudflare -- secrets
```

The script asks for each value and sends it straight to Cloudflare; nothing
is written to disk.

| Secret                      | Value                                              |
| --------------------------- | -------------------------------------------------- |
| `ADMIN_EMAILS`              | Your Google email (comma-separate for more admins) |
| `TOKEN_SIGNING_KEY`         | Generated for you. Signs Aura device tokens        |
| `AURA_SERVICE_TOKEN_ID`     | The `aura-app` service token's Client ID           |
| `AURA_SERVICE_TOKEN_SECRET` | The `aura-app` service token's Client Secret       |
| `GOOGLE_BOOKS_API_KEY`      | Optional. Own quota for Google Books lookups       |
| `POSTLET_*`                 | Optional. Sends invite emails through Postlet      |

For a Google Books key, create an API key in the Google Cloud console
(APIs & Services → Credentials) and restrict it to the Books API. Without
one, Google Books lookups share a public quota and sometimes come back
empty; Audible, Open Library and Apple Books need no key.

Run it again any time; it skips secrets that are already set. To change
one, use Wrangler directly, e.g.:

```powershell
npx wrangler secret put ADMIN_EMAILS
```

Changing `TOKEN_SIGNING_KEY` signs every Aura device out within 15 minutes;
each phone then needs pairing again.

If you open the site before `ADMIN_EMAILS` is set, you start as a listener.
That fixes itself: the next request after the secret is set makes you an
admin.

## 6. Check it

1. Work through [zero-trust-setup.md, step 6](zero-trust-setup.md#6-check-it).
2. **Workers Logs** (Workers & Pages → auraweb → Observability): once files
   arrive, each scanned folder logs a line like
   `{"event":"scan_done","folder":"audiobooks/…","state":"indexed",…}`.
   `job_failed` and `dead_letter` lines mean something needs a look.
3. Upload one small book (the web **Upload** page, or step 4 of
   [migration.md](migration.md)). Within about two minutes it should appear
   on **Settings → Ingest** as indexed, and in the library.
4. Play it, seek around, close the tab, reopen: it should resume where you
   left off.
5. On a phone with Aura, pair from **Settings → Devices**.

## What it costs

Workers Paid is $5/month and includes most of what AuraWeb uses. Reading
audio from R2 through the Worker has no egress fees.

| Resource               | Included with Workers Paid           | AuraWeb (approx.)                               |
| ---------------------- | ------------------------------------ | ----------------------------------------------- |
| Worker requests        | 10 million / month                   | A few thousand per listening day                |
| Worker CPU             | 30 million ms / month                | Streaming uses almost none; a scan uses ~1–20 s |
| Queue operations       | 1 million / month                    | ~3 per uploaded file, a few per scan            |
| D1 rows read / written | 25 billion / 50 million per month    | Tiny                                            |
| R2 storage             | 10 GB free, then $0.015 per GB-month | 120 GB ≈ **$1.65 / month**                      |
| R2 writes (Class A)    | 1 million / month free               | ~40,000 for the whole migration                 |
| R2 reads (Class B)     | 10 million / month free              | Each seek or scan read is one                   |

So about **$6.65/month** at 120 GB, growing by $0.15 per extra 10 GB.

Zero Trust is free for up to 50 people.

## Updating

Push to `main` (option A) or run `npm run deploy` (option B). To change the
database, add a migration with the next number, e.g.
`migrations/0002_<name>.sql`; both deploy paths apply it before the new code
goes live.

## Rolling back

Workers & Pages → auraweb → **Deployments** → choose an earlier version →
**Rollback**. Database migrations are not rolled back, so write them to be
compatible with the previous version of the code (add columns; don't rename
or drop them in the same release).

## When something goes wrong

| Symptom                                                               | Likely cause                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Every API call is 401 "Missing Cloudflare Access token" or "audience" | `ACCESS_AUD` doesn't match the Access app's AUD tag                                                                            |
| Aura gets 403 "Unknown service token"                                 | `AURA_SERVICE_TOKEN_ID` isn't the `aura-app` token's Client ID                                                                 |
| Aura can't pair: "Device sign-in is not configured"                   | `TOKEN_SIGNING_KEY` or the service token secrets aren't set                                                                    |
| Uploaded files never appear                                           | Check the R2 bucket's **Event notifications** tab lists both prefixes, and **Queues → auraweb-events** shows messages arriving |
| A book shows as failed on the Ingest page                             | Its error says why. Fix the files, then select **Rescan**                                                                      |
| "Exceeded CPU Limit" in the logs during a scan                        | `limits.cpu_ms` was lowered, or the book has far more parts than usual                                                         |

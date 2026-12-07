# Deployment

AuraWeb is one Cloudflare Worker on a custom domain, with a D1 database, an
R2 bucket and three queues. It deploys from GitHub through the Cloudflare
dashboard (Workers Builds): every push to `main` builds, migrates the
database and deploys. It needs **Workers Paid** ($5/month), because folder
scans use up to 5 minutes of CPU, far past the free plan's 10 ms.

In this guide, `books.example.com` stands for your hostname and
`example.com` for its zone. The zone must be on the same Cloudflare account.

The order matters. Access must protect the hostname **before** the first
deploy creates it, so the site is never reachable without sign-in.

1. Create the resources
2. Set up Access
3. Fork the repository
4. Connect the repository and deploy
5. Add the secrets
6. Check it
7. Upload the library ([migration.md](migration.md))

## Why the config has placeholders

The repository is public, so `wrangler.jsonc` doesn't hold anything that
identifies your deployment. These four values are placeholders, and the
build fills them in from **build variables** you set in the dashboard:

| Build variable       | Example                                 | Goes into                                 |
| -------------------- | --------------------------------------- | ----------------------------------------- |
| `AURAWEB_DOMAIN`     | `books.example.com`                     | The custom-domain route, and `PUBLIC_URL` |
| `ACCESS_TEAM_DOMAIN` | `your-team.cloudflareaccess.com`        | `ACCESS_TEAM_DOMAIN`                      |
| `ACCESS_AUD`         | `4714c1358e65fe4b…` (64 hex characters) | `ACCESS_AUD`                              |
| `D1_DATABASE_ID`     | `0a1b2c3d-4e5f-…`                       | The D1 binding's `database_id`            |

The build command runs `npm run configure:deploy` first
([scripts/configure-deploy.ts](../scripts/configure-deploy.ts)). It writes
the values into the build server's copy of `wrangler.jsonc`, never into the
repository, and stops the build if any is missing or malformed. None of
them is secret, but they don't need to be public either.

The real secrets (admin emails, the signing key, the Aura service token)
are Worker secrets, set in step 5.

## 1. Create the resources

In the Cloudflare dashboard. If a menu name doesn't match, search the
dashboard for it.

| Resource    | Where                                                       | Name              |
| ----------- | ----------------------------------------------------------- | ----------------- |
| D1 database | **Storage & databases → D1 SQL database → Create**          | `auraweb`         |
| R2 bucket   | **Storage & databases → R2 object storage → Create bucket** | `auraweb-library` |
| Queue       | **Storage & databases → Queues → Create queue**             | `auraweb-events`  |
| Queue       | the same                                                    | `auraweb-jobs`    |
| Queue       | the same                                                    | `auraweb-dlq`     |

The names must match exactly: they're in `wrangler.jsonc`. Copy the D1
database's **Database ID** from its page for step 4.

Then connect the bucket to the events queue, so uploads are indexed on
their own. Open `auraweb-library` → **Settings → Event notifications → Add
notification**:

- **Queue:** `auraweb-events`
- **Event types:** object creation and object deletion (all of each)
- **Prefix:** `audiobooks/`

Save, and add a second notification the same way with the prefix
`podcasts/`. Leave everything else in the bucket (such as `_derived/`,
where AuraWeb keeps generated covers) without notifications.

What each resource is for:

| Resource                                 | Used for                         |
| ---------------------------------------- | -------------------------------- |
| `auraweb` (D1)                           | Catalog, users, progress, stats  |
| `auraweb-library` (R2)                   | Audio, covers, metadata files    |
| `auraweb-events`                         | R2 upload/delete notifications   |
| `auraweb-jobs`                           | Folder scans, podcast downloads  |
| `auraweb-dlq`                            | Messages that failed every retry |
| Notifications `audiobooks/`, `podcasts/` | Automatic indexing               |

## 2. Set up Access

Follow [zero-trust-setup.md](zero-trust-setup.md) steps 1–4. Keep these
for later:

- your team domain and the Access app's **AUD tag**, for step 4;
- the `aura-app` service token's **Client ID** and **Client Secret**, for
  step 5.

## 3. Fork the repository

Fork this repository (or copy it into a repository of your own) on GitHub.
It can stay public: nothing you add in the dashboard is written back to it.

## 4. Connect the repository and deploy

**Workers & Pages → Create application → Import a repository**, connect
GitHub if asked, and choose your repository.

| Setting                            | Value                                              |
| ---------------------------------- | -------------------------------------------------- |
| Project name                       | `auraweb` (must match `name` in wrangler.jsonc)    |
| Build command                      | `npm run configure:deploy && npm run build`        |
| Deploy command                     | `npm run db:migrate:remote && npx wrangler deploy` |
| Root directory                     | `/` (the default)                                  |
| Builds for non-production branches | **Off** (preview URLs are disabled anyway)         |

Under **Advanced settings → Build variables**, add the four variables from
the table at the top: `AURAWEB_DOMAIN`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`
and `D1_DATABASE_ID`.

Select **Deploy**. The build:

1. installs dependencies and fills in `wrangler.jsonc`;
2. builds the web player;
3. applies any new D1 migrations to the remote database;
4. deploys the Worker, creates the DNS record and certificate for your
   hostname (`custom_domain: true`), and connects the Worker to the three
   queues as their consumer. The certificate can take a few minutes.

The production branch is `main`; each later push to it deploys the same way.
GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, lint and tests on
every push and pull request, separately from the deploy.

To change a build variable later: **Workers & Pages → auraweb → Settings →
Build → Variables and secrets**, then select **Retry build** on the latest
build (or push a commit).

Don't add plain-text **runtime** variables under the Worker's Variables and
Secrets: every deploy replaces them with the `vars` in `wrangler.jsonc`.
Secrets (step 5) are kept.

## 5. Add the secrets

**Workers & Pages → auraweb → Settings → Variables and Secrets → Add**, and
choose type **Secret** for each:

| Secret                                                     | Value                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| `ADMIN_EMAILS`                                             | Your Google email (comma-separate for more admins)          |
| `TOKEN_SIGNING_KEY`                                        | A long random string (see below). Signs Aura device tokens  |
| `AURA_SERVICE_TOKEN_ID`                                    | The `aura-app` service token's Client ID                    |
| `AURA_SERVICE_TOKEN_SECRET`                                | The `aura-app` service token's Client Secret                |
| `GOOGLE_BOOKS_API_KEY`                                     | Optional. Own quota for Google Books lookups                |
| `POSTLET_URL`, `POSTLET_API_KEY`, `POSTLET_FROM_ADDRESS`   | Optional. Send invite emails through a Postlet mail service |
| `POSTLET_ACCESS_CLIENT_ID`, `POSTLET_ACCESS_CLIENT_SECRET` | Optional. If that mail service sits behind Access           |

Select **Deploy** to save them. They take effect straight away.

For `TOKEN_SIGNING_KEY`, generate 32 random bytes, for example in
PowerShell:

```powershell
[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

Changing `TOKEN_SIGNING_KEY` later signs every Aura device out within 15
minutes; each phone then needs pairing again.

For a Google Books key, create an API key in the Google Cloud console
(APIs & Services → Credentials) and restrict it to the Books API. Without
one, Google Books lookups share a public quota and sometimes come back
empty; Audible, Open Library and Apple Books need no key.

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
Workers Builds is included.

Zero Trust is free for up to 50 people.

## Updating

Push to `main`. To change the database, add a migration with the next
number, e.g. `migrations/0003_<name>.sql`; the deploy command applies it
before the new code goes live.

## Rolling back

Workers & Pages → auraweb → **Deployments** → choose an earlier version →
**Rollback**. Database migrations are not rolled back, so write them to be
compatible with the previous version of the code (add columns; don't rename
or drop them in the same release).

## When something goes wrong

The build log is under **Workers & Pages → auraweb → Deployments** (select
the build).

| Symptom                                                               | Likely cause                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Build fails with "configure-deploy: Set these build variables"        | A build variable is missing or blank. Add it and retry the build                                                               |
| Build fails with "… must be a hostname / a database id"               | A build variable has the wrong kind of value, e.g. the database name instead of its id                                         |
| Deploy fails on `d1 migrations apply` with an authentication error    | The build's API token lacks D1 permission. Edit the token (Settings → Build → API token) to include **D1 Edit**                |
| Deploy fails saying a queue or bucket doesn't exist                   | A step 1 resource is missing or named differently                                                                              |
| Every API call is 401 "Missing Cloudflare Access token" or "audience" | `ACCESS_AUD` doesn't match the Access app's AUD tag, or the Access app doesn't cover the hostname                              |
| Aura gets 403 "Unknown service token"                                 | `AURA_SERVICE_TOKEN_ID` isn't the `aura-app` token's Client ID                                                                 |
| Aura can't pair: "Device sign-in is not configured"                   | `TOKEN_SIGNING_KEY` or the service token secrets aren't set                                                                    |
| Uploaded files never appear                                           | Check the R2 bucket's **Event notifications** tab lists both prefixes, and **Queues → auraweb-events** shows messages arriving |
| A book shows as failed on the Ingest page                             | Its error says why. Fix the files, then select **Rescan**                                                                      |
| "Exceeded CPU Limit" in the logs during a scan                        | `limits.cpu_ms` was lowered, or the book has far more parts than usual                                                         |

## Optional: from a terminal

Everything above can also be done with Wrangler from your own computer
(`npx wrangler login` first):

- `npm run setup:cloudflare` creates the D1 database, bucket, queues and
  event notifications (step 1), and prints the database id. It's safe to run
  again.
- `npm run setup:cloudflare -- secrets` sets the secrets (step 5) after the
  first deploy. It generates `TOKEN_SIGNING_KEY` and asks for the rest; the
  values go straight to Cloudflare and are never written to disk.
- `npm run deploy` deploys without Workers Builds. Set the four build
  variables as environment variables in your shell first. It writes them
  into your local `wrangler.jsonc`, so **don't commit that file afterwards**.

On Windows PowerShell, `npx` and `npm` may fail with "npx.ps1 cannot be
loaded … is not digitally signed". Add `.cmd` to the command instead, e.g.
`npx.cmd wrangler login` or `npm.cmd run setup:cloudflare`.

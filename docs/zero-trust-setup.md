# Cloudflare Zero Trust setup

Goal: only your household, signing in with Google, can open AuraWeb. The
Aura app gets in with a service token, and then signs in as a person with a
per-device token.

In this guide, `books.example.com` stands for your AuraWeb hostname and
`example.com` for its zone. Allow about 30 minutes, less if you already use
Zero Trust with Google sign-in. Menu names match Cloudflare's documentation
as of December 2026. If one doesn't match, search the dashboard for it.

## How the pieces fit

```
Browser ─► WAF challenge ─► Access (Google sign-in) ─► Worker checks the Access token
Aura    ─► (no challenge) ─► Access (service token)  ─► Worker checks the token + device token
```

- **Access** is the lock. Nothing reaches the Worker, and no Worker request is
  billed, until Access has accepted a Google sign-in or the `aura-app` service
  token.
- **The Worker** checks the Access token again (signature, audience, issuer,
  expiry) and works out who is calling: a browser by its Google email, Aura
  by its device token.
- **The WAF challenge and rate limit** run before Access. They slow bots down
  before they ever see the sign-in page. Passwords live at Google, so there is
  nothing on the site to brute-force. The one guessable thing, the
  8-character pairing code for the Aura app, also needs the service token,
  expires after 10 minutes, and the Worker allows 10 tries per minute per IP.

## 1. Set up Google sign-in

If you haven't used Zero Trust before, open **Zero Trust** in the dashboard
and choose a team name; the free plan is enough. Your **team domain** is
`<team name>.cloudflareaccess.com` (shown under **Settings → Team name and
domain**). You'll need it for the `ACCESS_TEAM_DOMAIN` build variable.

Under **Zero Trust → Integrations → Identity providers**:

- Add **Google**, following the steps Cloudflare shows there: create an
  OAuth client in Google Cloud Console with the redirect URL
  `https://<team name>.cloudflareaccess.com/cdn-cgi/access/callback`, then
  paste its Client ID and Client Secret.
- **One-time PIN** is useful as a fallback for anyone without a Google
  account.
- Select **Test** next to Google to confirm it works.

Optional: the Google consent screen shows the app name from Google Cloud
Console (**Google Auth Platform → Branding**). Pick something your
household will recognise.

## 2. Create the Aura service token

The Aura app can't sign in with Google in the background, so it presents a
**service token** on every request.

**Access controls → Service credentials → Service tokens → Create service
token**:

- name `aura-app`
- duration **Non-expiring**. A token with an end date stops every phone on
  that date without warning.
- Copy the **Client ID** and **Client Secret** somewhere safe for a few
  minutes. The secret is shown only once. They become the Worker secrets
  `AURA_SERVICE_TOKEN_ID` and `AURA_SERVICE_TOKEN_SECRET`
  ([deployment.md, step 5](deployment.md#5-add-the-secrets)).

The web app puts the token into the pairing QR code, so it only ever reaches
phones of people who are already signed in. On its own the token gets nobody
in: every request also needs a device token, which only pairing gives out.

## 3. Create the Access application

**Zero Trust → Access controls → Applications → Create new application →
Self-hosted and private**:

- **Public hostname:** your hostname's subdomain and domain (e.g. `books`
  and `example.com`), path empty (the whole site, including the API and
  audio)
- **Access policies:** create two new policies:
  1. name `Household`, action **Allow**
     - Include → **Emails**: your address plus everyone in the household
  2. name `Aura app`, action **Service Auth**
     - Include → **Service Token**: `aura-app`
- **Identity providers:** Google and One-time PIN. Leave **Apply instant
  authentication** off; it only works with a single provider.
- **Session Duration:** the longest offered (e.g. 1 month), so phones and
  laptops don't keep asking.
- Select **Create**.

Don't use the Worker's own **Access** tab ("Protect this Worker behind
Access"). It can't add the service-token policy.

One application covers everything, so the web player's files, cover images
and audio all need sign-in. Nothing is public.

### Who gets in, and with what role

Access decides who can open the site. AuraWeb decides what they can do:

| Role        | Can                                                         |
| ----------- | ----------------------------------------------------------- |
| Listener    | Browse, play, sync progress, see their own stats            |
| Contributor | Also upload books, add podcast subscriptions, edit metadata |
| Admin       | Also delete, manage users, see the ingest status page       |

- Emails in the `ADMIN_EMAILS` secret are always admins.
- Anyone else starts as a listener the first time they open the site, unless
  an admin invited them with a different role on the **Users** page first.
- Admins can change roles on the **Users** page at any time.

To add someone: add their email to the `Household` policy, then (optionally)
invite them with a role. To remove someone: take them off the policy, and on
the **Users** page sign out their devices.

### Copy the AUD tag

**Access controls → Applications → Configure** on the app **→ Additional
settings**, then copy the **Application Audience (AUD) Tag**. It only
changes if you delete and recreate the application.

## 4. Tell the Worker about Access

Add two **build variables** when you connect the repository
([deployment.md, step 4](deployment.md#4-connect-the-repository-and-deploy)):

| Build variable       | Value                                                   |
| -------------------- | ------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN` | your team domain, e.g. `your-team.cloudflareaccess.com` |
| `ACCESS_AUD`         | the AUD tag you just copied                             |

The build writes them into the Worker's configuration, so they never need
to be committed. Neither is secret: the AUD tag only says which application
a token was issued for. The real secrets (admin emails, the service token,
the signing key) are Worker secrets, set in
[deployment.md, step 5](deployment.md#5-add-the-secrets).

If the AUD tag is wrong, the API refuses every request with 401. If either
variable is missing, the build stops before deploying.

## 5. Add the challenge and rate limit

These are zone settings for your zone (`example.com`), under **Security → Security
rules** in the main Cloudflare dashboard (not Zero Trust).

### A. Challenge visitors who aren't signed in

**Create rule → Custom rules**:

- name `books: challenge before sign-in`
- **Edit expression**, and paste:

  ```
  (http.host eq "books.example.com"
   and not http.cookie contains "CF_Authorization"
   and not any(lower(http.request.headers.names[*])[*] == "cf-access-client-id")
   and not starts_with(http.request.uri.path, "/cdn-cgi/"))
  ```

- action **Managed Challenge**
- **Deploy**

A Managed Challenge is the same check Turnstile runs: most people see it
pass by itself in a second or two, and bots are stopped. Only visitors who
aren't signed in see it, right before the Google sign-in page. People who
are signed in (they carry Access's `CF_Authorization` cookie) and the Aura
app (it sends the service token header) skip it. `/cdn-cgi/` is where Access
finishes signing someone in, so it must not be challenged.

Anyone can fake that cookie name to skip the challenge, but then Access
still turns them away. The challenge is a speed bump; Access is the lock.

### B. Rate-limit the API

**Create rule → Rate limiting rules**:

- name `books: API flood`
- **If incoming requests match:** URI Path **starts with** `/api/`
- **With the same characteristics:** IP (the only option on the Free plan)
- **When rate exceeds:** 300 requests per 10 seconds
- **Then take action:** Block, for 10 seconds
- **Deploy**

The Free plan allows one rate limiting rule, counted per IP, with a
10-second window. If something else on the zone already uses it, add
`/api/` on your AuraWeb hostname to that rule, or skip this one.

The limit is high on purpose. Everyone at home shares one IP address, and
opening the library loads many cover images at once. It only stops floods,
for example from a lost phone's service token. The Worker has its own,
tighter limits for pairing and token refresh (10 per minute per IP),
metadata lookups and uploads (30 per minute per person).

If the zone is on Pro or higher, you can instead count per IP and path, or
add a second rule just for `/api/v1/auth/`.

## 6. Check it

After the first deploy ([deployment.md](deployment.md)):

- Open `https://books.example.com` in a private window. You should see a
  brief challenge, then the Cloudflare sign-in page, then Google.
- Sign in with an address that isn't on the list. Access should refuse it.
- Sign in with a listed address. The library should open, and
  **Settings → Account** should show the right role.
- Open `https://books.example.com/api/v1/health` in a private window. You
  should get the challenge or the sign-in page, not `{"ok":true}`.
- From a terminal, with no token, the API should be blocked by Access:

  ```powershell
  curl.exe -s -o NUL -w "%{http_code}`n" https://books.example.com/api/v1/health
  ```

  It should print `403` or `302`, never `200`.

- With the service token but no device token, the API should get past Access
  and then be refused by the Worker. Paste the Client ID and Secret from step
  2 in place of the placeholders:

  ```powershell
  curl.exe -s -H "CF-Access-Client-Id: <client id>" -H "CF-Access-Client-Secret: <client secret>" https://books.example.com/api/v1/me
  ```

  It should print an error with `"Missing device access token"`.

- Open `https://auraweb.<your-account>.workers.dev`. It should not exist:
  `workers_dev` is off, because that address would skip Access.

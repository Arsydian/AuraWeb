/**
 * Bindings, variables and secrets available to the Worker.
 * Mirrors wrangler.jsonc (bindings and vars) plus secrets set in Cloudflare.
 */
import type { JobMessage } from "./ingest/messages";

export interface Env {
  // ─── Storage ───────────────────────────────────────────────────────────────
  /** D1 database: catalog index, users, devices, progress, stats, ingest state. */
  DB: D1Database;
  /** Private R2 bucket holding audiobooks/, podcasts/ and _derived/ (generated covers). */
  LIBRARY: R2Bucket;
  /** Queue for delayed folder scans, quick-match jobs and podcast downloads. */
  JOBS: Queue<JobMessage>;

  // ─── Rate limits (Workers Rate Limiting binding) ─────────────────────────
  /** Pairing and token refresh. */
  RL_AUTH: RateLimit;
  /** Metadata provider lookups (Audible, Google Books, …) and podcast directory searches. */
  RL_LOOKUP: RateLimit;
  /** Library scans, quick-match runs, podcast subscriptions and manual feed checks. */
  RL_WRITE: RateLimit;

  // ─── Cloudflare Access (Zero Trust) ───────────────────────────────────────
  /** Team domain, e.g. "phnxlabs.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN: string;
  /** Comma-separated Access application AUD tags accepted by the Worker. */
  ACCESS_AUD: string;
  /** Public URL of the site, e.g. "https://books.phnxlabs.dev". */
  PUBLIC_URL: string;

  // ─── Secrets ──────────────────────────────────────────────────────────────
  /** Comma-separated emails that are always admins (bootstraps the first admin). */
  ADMIN_EMAILS?: string;
  /** Random secret used to sign short-lived Aura access tokens (HMAC-SHA256). */
  TOKEN_SIGNING_KEY?: string;
  /** Access service token Client ID that Aura sends; included in the pairing QR. */
  AURA_SERVICE_TOKEN_ID?: string;
  /** Access service token Client Secret that Aura sends; included in the pairing QR. */
  AURA_SERVICE_TOKEN_SECRET?: string;

  /**
   * Optional Google Books API key. The keyless quota is shared by every
   * caller on Cloudflare's addresses and is often used up.
   */
  GOOGLE_BOOKS_API_KEY?: string;

  // ─── Postlet (optional: outbound invite emails, same as bg.phnxlabs) ─────
  /** Base URL of your Postlet Worker, e.g. "https://mail.phnxlabs.dev". */
  POSTLET_URL?: string;
  /** Secret. Postlet agent API key (plt_...). */
  POSTLET_API_KEY?: string;
  /** Optional sender address alias in Postlet. */
  POSTLET_FROM_ADDRESS?: string;
  /** Optional Access service token Client ID for Postlet's API. */
  POSTLET_ACCESS_CLIENT_ID?: string;
  /** Optional Access service token Client Secret for Postlet's API. */
  POSTLET_ACCESS_CLIENT_SECRET?: string;
  /** Optional shared X-Postlet-Service-Secret header value. */
  POSTLET_SERVICE_SECRET?: string;

  // ─── Local development only (set in .dev.vars, never in production) ──────
  /**
   * Identity used on localhost, where Access isn't in front of the Worker.
   * Ignored for any request whose host isn't localhost/127.0.0.1.
   */
  DEV_EMAIL?: string;
}

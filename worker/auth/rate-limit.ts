/**
 * Workers Rate Limiting helpers.
 *
 * These limits sit behind Cloudflare Access, so they don't stop strangers (the
 * WAF rules in front of Access do that, see docs/zero-trust-setup.md). They
 * protect against a misbehaving client or a leaked device token hammering the
 * expensive or sensitive endpoints: pairing, token refresh, metadata provider
 * lookups (which call third-party APIs) and starting uploads.
 */
import { rateLimited } from "../lib/errors";

/**
 * Count one request against `limiter` for `key`; throw 429 when over the limit.
 * A missing binding (some local setups) means "no limit".
 */
export async function enforceRateLimit(limiter: RateLimit | undefined, key: string): Promise<void> {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw rateLimited();
}

/** The caller's IP as seen by Cloudflare, for per-client limits before sign-in. */
export function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

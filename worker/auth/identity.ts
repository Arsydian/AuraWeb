/**
 * Who is calling: the authentication middleware for every /api/v1 route.
 *
 * Two ways in, both through Cloudflare Access:
 *
 *   Browser  Access JWT carries the Google email → `users` row (created on
 *            first visit). The web app needs nothing else.
 *
 *   Aura     Access JWT for the `aura-app` service token (no email) gets the
 *            request past the edge; then a per-device access token
 *            ("Authorization: Bearer at1…") says which person is listening.
 *            POST /auth/pair and /auth/refresh only need the service token,
 *            since that's how a device gets its first access token.
 *
 * On localhost (npm run dev) there is no Access in front, so DEV_EMAIL from
 * .dev.vars stands in for the browser identity. That shortcut is ignored for
 * any other host, so it can never apply in production.
 */
import type { MiddlewareHandler } from "hono";
import type { User } from "../../shared/schemas";
import type { AppEnv } from "../app";
import type { Env } from "../env";
import { forbidden, unauthorized } from "../lib/errors";
import { adminEmailSet, getDeviceWithUser, resolveBrowserUser, touchDevice } from "../db/users";
import { AccessError, type AccessIdentity, accessTokenFromRequest, parseAudiences, verifyAccessJwt } from "./access";
import { verifyAccessToken } from "./tokens";

/** Set on every authenticated request as c.var.auth. */
export interface AuthContext {
  user: User;
  /** "browser" = Google sign-in through Access; "device" = paired Aura app. */
  via: "browser" | "device";
  deviceId: string | null;
}

/**
 * Test hook: tests set `jwks` to the public keys of their fake Access signer,
 * instead of letting the Worker fetch the real team's keys.
 */
export const accessTestHooks: { jwks?: { keys: Array<JsonWebKey & { kid?: string }> } } = {};

/** Paths that skip `authenticate` (they have their own checks or none). */
const OPEN_PATHS = new Set(["/api/v1/health", "/api/v1/auth/pair", "/api/v1/auth/refresh"]);

/** True for requests to the local dev server. */
function isLocalhost(request: Request): boolean {
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Verify the Access JWT on a request (or throw 401). */
async function verifyAccess(request: Request, env: Env, now: number): Promise<AccessIdentity> {
  const token = accessTokenFromRequest(request);
  if (!token) throw unauthorized("Missing Cloudflare Access token");
  try {
    return await verifyAccessJwt(token, {
      teamDomain: env.ACCESS_TEAM_DOMAIN,
      audiences: parseAudiences(env.ACCESS_AUD),
      now,
      // Wrap globalThis.fetch: calling global fetch as options.fetchFn(...) throws "Illegal invocation" in workerd.
      fetchFn: (input, init) => globalThis.fetch(input, init),
      jwks: accessTestHooks.jwks,
    });
  } catch (err) {
    if (err instanceof AccessError) throw unauthorized(err.message);
    throw err;
  }
}

/** The service token must be ours, not some other service token in the same Zero Trust org. */
function assertAuraServiceToken(identity: AccessIdentity, env: Env): void {
  if (identity.kind !== "service") throw forbidden("This endpoint is for the Aura app");
  if (env.AURA_SERVICE_TOKEN_ID && identity.clientId !== env.AURA_SERVICE_TOKEN_ID) {
    throw forbidden("Unknown service token");
  }
}

/** Resolve a device from its bearer access token (or throw 401). */
async function authenticateDevice(request: Request, env: Env, now: number): Promise<AuthContext> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) throw unauthorized("Missing device access token");
  if (!env.TOKEN_SIGNING_KEY) throw unauthorized("Device sign-in is not configured");
  const claims = await verifyAccessToken(env.TOKEN_SIGNING_KEY, match[1]!, now);
  if (!claims) throw unauthorized("Access token expired or invalid");
  // One read per request: catches revoked devices and role changes immediately.
  const found = await getDeviceWithUser(env.DB, claims.deviceId);
  if (!found || found.user.id !== claims.userId || found.device.revokedAt !== null) {
    throw unauthorized("This device has been signed out");
  }
  await touchDevice(env.DB, found.device.id, found.device.lastSeenAt, now);
  return { user: found.user, via: "device", deviceId: found.device.id };
}

/**
 * Middleware: authenticate the caller and set c.var.auth. Skips OPEN_PATHS.
 */
export const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (OPEN_PATHS.has(c.req.path)) return next();
  const env = c.env;
  const now = Date.now();

  // Local development: no Access in front of the Worker.
  if (isLocalhost(c.req.raw) && env.DEV_EMAIL) {
    if (c.req.header("Authorization")) {
      c.set("auth", await authenticateDevice(c.req.raw, env, now));
    } else {
      const user = await resolveBrowserUser(env.DB, env.DEV_EMAIL.toLowerCase(), adminEmailSet(env.ADMIN_EMAILS), now);
      c.set("auth", { user, via: "browser", deviceId: null });
    }
    return next();
  }

  const identity = await verifyAccess(c.req.raw, env, now);
  if (identity.kind === "user") {
    const user = await resolveBrowserUser(env.DB, identity.email, adminEmailSet(env.ADMIN_EMAILS), now);
    c.set("auth", { user, via: "browser", deviceId: null });
  } else {
    assertAuraServiceToken(identity, env);
    c.set("auth", await authenticateDevice(c.req.raw, env, now));
  }
  return next();
};

/**
 * Middleware for POST /auth/pair and /auth/refresh: the caller must present the
 * Aura service token through Access (no user yet — that's what they're getting).
 */
export const requireServiceToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (isLocalhost(c.req.raw) && c.env.DEV_EMAIL) return next();
  const identity = await verifyAccess(c.req.raw, c.env, Date.now());
  assertAuraServiceToken(identity, c.env);
  return next();
};

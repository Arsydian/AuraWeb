/**
 * Aura device sign-in: pairing, token refresh and sign-out.
 *
 *   POST /auth/pair     code from the web app's QR → first token pair
 *   POST /auth/refresh  rotating refresh token → new token pair
 *   POST /auth/logout   revoke the calling device
 *
 * /pair and /refresh run before the device has an access token, so they need
 * only the Aura service token (requireServiceToken); they're rate limited per
 * client IP on top of that.
 */
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import {
  OkSchema,
  PairRequestSchema,
  RefreshRequestSchema,
  TokenPairSchema,
  type TokenPair,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { getUser, revokeDevice } from "../../db/users";
import { clientIp, enforceRateLimit } from "../../auth/rate-limit";
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_GRACE_MS, normalizePairingCode, signAccessToken } from "../../auth/tokens";
import { sha256Hex } from "../../lib/bytes";
import { unauthorized } from "../../lib/errors";
import { randomId, randomSecret } from "../../lib/ids";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";
import { requireServiceToken } from "../../auth/identity";

const pairRoute = createRoute({
  method: "post",
  path: "/auth/pair",
  tags: ["Auth"],
  summary: "Pair an Aura device using a code from the web app",
  middleware: [requireServiceToken] as const,
  request: { body: jsonBody(PairRequestSchema) },
  responses: { 200: jsonResponse(TokenPairSchema, "Token pair for the new device"), ...errorResponses },
});

const refreshRoute = createRoute({
  method: "post",
  path: "/auth/refresh",
  tags: ["Auth"],
  summary: "Exchange a refresh token for a new token pair (the refresh token rotates)",
  middleware: [requireServiceToken] as const,
  request: { body: jsonBody(RefreshRequestSchema) },
  responses: { 200: jsonResponse(TokenPairSchema, "New token pair"), ...errorResponses },
});

const logoutRoute = createRoute({
  method: "post",
  path: "/auth/logout",
  tags: ["Auth"],
  summary: "Sign this device out (revokes its refresh token)",
  responses: { 200: jsonResponse(OkSchema, "Signed out"), ...errorResponses },
});

/** Issue a fresh access token + refresh token for a device and persist the refresh hash. */
async function issueTokens(
  env: AppEnv["Bindings"],
  deviceId: string,
  userId: string,
  now: number,
): Promise<{ accessToken: string; refreshToken: string; refreshHash: string }> {
  const refreshToken = `rt1.${randomSecret()}`;
  const refreshHash = await sha256Hex(refreshToken);
  const accessToken = await signAccessToken(env.TOKEN_SIGNING_KEY!, { userId, deviceId }, now);
  return { accessToken, refreshToken, refreshHash };
}

const REFRESH_REFUSED = "Refresh token expired or revoked — pair this device again";

/** The token columns of a device row. */
interface DeviceTokenRow {
  id: string;
  user_id: string;
  refresh_hash: string;
  prev_refresh_hash: string | null;
  rotated_at: number | null;
  prev_used_at: number | null;
  superseded_hash: string | null;
}

/**
 * Exchange a refresh token (by its hash) for a new one, rotating it.
 *
 * - The current token rotates: it becomes the "previous" token.
 * - The previous token works **once** within REFRESH_GRACE_MS, for a phone
 *   that sent a refresh but lost the response on a bad connection. The token
 *   that use replaces is remembered as "superseded".
 * - Anything else that matches this device is a replay: the previous token a
 *   second time or after the window, or a superseded token. That means two
 *   parties hold this device's tokens (one of them stole them), so the device
 *   is signed out and has to be paired again. This is standard refresh-token
 *   reuse detection.
 *
 * Every write is conditional on the row still holding what was read, so two
 * concurrent refreshes can't both rotate from the same token.
 *
 * @returns the device and the new (plain) refresh token
 * @throws 401 when the token is unknown, revoked or replayed
 */
async function rotateRefreshToken(
  db: D1Database,
  hash: string,
  now: number,
): Promise<{ id: string; userId: string; refreshToken: string }> {
  const refreshToken = `rt1.${randomSecret()}`;
  const newHash = await sha256Hex(refreshToken);

  // Two passes: if a concurrent refresh rotated this token between the read
  // and the write, read again; the token is then the "previous" one.
  for (let pass = 0; pass < 2; pass++) {
    const row = await db
      .prepare(
        `SELECT id, user_id, refresh_hash, prev_refresh_hash, rotated_at, prev_used_at, superseded_hash
         FROM devices
         WHERE revoked_at IS NULL AND (refresh_hash = ?1 OR prev_refresh_hash = ?1 OR superseded_hash = ?1)`,
      )
      .bind(hash)
      .first<DeviceTokenRow>();
    if (!row) throw unauthorized(REFRESH_REFUSED);
    const result = { id: row.id, userId: row.user_id, refreshToken };

    if (row.refresh_hash === hash) {
      const res = await db
        .prepare(
          `UPDATE devices SET prev_refresh_hash = refresh_hash, refresh_hash = ?1, rotated_at = ?2,
             prev_used_at = NULL, superseded_hash = NULL, last_seen_at = ?2
           WHERE id = ?3 AND refresh_hash = ?4 AND revoked_at IS NULL`,
        )
        .bind(newHash, now, row.id, hash)
        .run();
      if (res.meta.changes === 1) return result;
      continue; // Lost a race with another refresh: read again.
    }

    const graceUse =
      row.prev_refresh_hash === hash &&
      row.prev_used_at === null &&
      row.rotated_at !== null &&
      row.rotated_at > now - REFRESH_GRACE_MS;
    if (graceUse) {
      const res = await db
        .prepare(
          `UPDATE devices SET superseded_hash = refresh_hash, refresh_hash = ?1, prev_used_at = ?2, last_seen_at = ?2
           WHERE id = ?3 AND prev_refresh_hash = ?4 AND prev_used_at IS NULL AND refresh_hash = ?5 AND revoked_at IS NULL`,
        )
        .bind(newHash, now, row.id, hash, row.refresh_hash)
        .run();
      if (res.meta.changes === 1) return result;
      // Someone else used the grace token at the same moment: a replay.
    }

    await revokeDevice(db, row.id, now);
    console.log(JSON.stringify({ event: "refresh_token_reuse", deviceId: row.id }));
    throw unauthorized("This device was signed out because its sign-in was used in two places — pair it again");
  }
  throw unauthorized(REFRESH_REFUSED);
}

export function registerAuthRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(pairRoute, async (c) => {
    await enforceRateLimit(c.env.RL_AUTH, `pair:${clientIp(c.req.raw)}`);
    if (!c.env.TOKEN_SIGNING_KEY) throw unauthorized("Device sign-in is not configured on the server");
    const { code, deviceName } = c.req.valid("json");
    const now = Date.now();
    const codeHash = await sha256Hex(normalizePairingCode(code));

    // Claim the code atomically: only one request can flip used_at from NULL.
    const claimed = await c.env.DB.prepare(
      `UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
       RETURNING user_id`,
    )
      .bind(now, codeHash, now)
      .first<{ user_id: string }>();
    if (!claimed) throw unauthorized("That pairing code is wrong, expired or already used");

    const user = await getUser(c.env.DB, claimed.user_id);
    if (!user) throw unauthorized("That pairing code is wrong, expired or already used");

    const deviceId = randomId();
    const tokens = await issueTokens(c.env, deviceId, user.id, now);
    await c.env.DB.prepare(
      "INSERT INTO devices (id, user_id, name, refresh_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(deviceId, user.id, deviceName, tokens.refreshHash, now, now)
      .run();

    const body: TokenPair = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      deviceId,
      user,
    };
    return c.json(body, 200);
  });

  app.openapi(refreshRoute, async (c) => {
    await enforceRateLimit(c.env.RL_AUTH, `refresh:${clientIp(c.req.raw)}`);
    if (!c.env.TOKEN_SIGNING_KEY) throw unauthorized("Device sign-in is not configured on the server");
    const { refreshToken } = c.req.valid("json");
    const now = Date.now();
    const hash = await sha256Hex(refreshToken);

    const device = await rotateRefreshToken(c.env.DB, hash, now);
    const user = await getUser(c.env.DB, device.userId);
    if (!user) throw unauthorized(REFRESH_REFUSED);
    const tokens = {
      accessToken: await signAccessToken(c.env.TOKEN_SIGNING_KEY, { userId: user.id, deviceId: device.id }, now),
      refreshToken: device.refreshToken,
    };

    const body: TokenPair = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      deviceId: device.id,
      user,
    };
    return c.json(body, 200);
  });

  app.openapi(logoutRoute, async (c) => {
    const { deviceId } = c.var.auth;
    if (deviceId) await revokeDevice(c.env.DB, deviceId, Date.now());
    return c.json({ ok: true as const }, 200);
  });
}

/**
 * Paired Aura devices.
 *
 *   GET    /devices               my devices (admins: ?all=true for everyone's)
 *   POST   /devices/pairing-code  new one-time code + QR setup string
 *   DELETE /devices/:id           revoke (own device, or anyone's for admins)
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { DeviceListSchema, IdParamSchema, OkSchema, PairingCodeSchema } from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { assertCan, can } from "../../auth/permissions";
import { PAIRING_CODE_TTL_MS, encodeSetup, newPairingCode, normalizePairingCode } from "../../auth/tokens";
import { deviceOwner, listDevices, revokeDevice } from "../../db/users";
import { sha256Hex } from "../../lib/bytes";
import { ApiError, notFound } from "../../lib/errors";
import { errorResponses, jsonResponse } from "./helpers";

const listRoute = createRoute({
  method: "get",
  path: "/devices",
  tags: ["Devices"],
  summary: "List paired devices",
  request: { query: z.object({ all: z.enum(["true", "false"]).optional() }) },
  responses: { 200: jsonResponse(DeviceListSchema, "Devices"), ...errorResponses },
});

const pairingRoute = createRoute({
  method: "post",
  path: "/devices/pairing-code",
  tags: ["Devices"],
  summary: "Create a one-time pairing code for Aura (valid 10 minutes)",
  responses: { 200: jsonResponse(PairingCodeSchema, "Pairing code and QR setup string"), ...errorResponses },
});

const revokeRoute = createRoute({
  method: "delete",
  path: "/devices/{id}",
  tags: ["Devices"],
  summary: "Sign a device out",
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(OkSchema, "Revoked"), ...errorResponses },
});

export function registerDeviceRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(listRoute, async (c) => {
    const { user } = c.var.auth;
    const all = c.req.valid("query").all === "true";
    if (all) assertCan(user.role, "devices.manage.all");
    return c.json({ devices: await listDevices(c.env.DB, all ? null : user.id) }, 200);
  });

  app.openapi(pairingRoute, async (c) => {
    const { user } = c.var.auth;
    const { AURA_SERVICE_TOKEN_ID, AURA_SERVICE_TOKEN_SECRET } = c.env;
    if (!AURA_SERVICE_TOKEN_ID || !AURA_SERVICE_TOKEN_SECRET || !c.env.TOKEN_SIGNING_KEY) {
      throw new ApiError(
        503,
        "unavailable",
        "Pairing isn't set up yet: the server is missing its Aura service token secrets",
      );
    }
    const now = Date.now();
    const code = newPairingCode();
    const expiresAt = now + PAIRING_CODE_TTL_MS;
    await c.env.DB.batch([
      // Clean out this user's old codes so the table never grows.
      c.env.DB.prepare("DELETE FROM pairing_codes WHERE user_id = ? OR expires_at < ?").bind(user.id, now),
      c.env.DB.prepare(
        "INSERT INTO pairing_codes (code_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      ).bind(await sha256Hex(normalizePairingCode(code)), user.id, now, expiresAt),
    ]);
    const serverUrl = c.env.PUBLIC_URL;
    const setup = encodeSetup({
      v: 1,
      url: serverUrl,
      clientId: AURA_SERVICE_TOKEN_ID,
      clientSecret: AURA_SERVICE_TOKEN_SECRET,
      code,
    });
    return c.json({ code, setup, serverUrl, expiresAt }, 200);
  });

  app.openapi(revokeRoute, async (c) => {
    const { user } = c.var.auth;
    const { id } = c.req.valid("param");
    const owner = await deviceOwner(c.env.DB, id);
    if (!owner) throw notFound("No such device");
    // Your own device, or any device if you're an admin.
    if (owner !== user.id && !can(user.role, "devices.manage.all")) throw notFound("No such device");
    await revokeDevice(c.env.DB, id, Date.now());
    return c.json({ ok: true as const }, 200);
  });
}

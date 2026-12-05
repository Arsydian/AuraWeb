/**
 * The caller's own account.
 *
 *   GET   /me   user, role, permission list (drives which controls the UI shows)
 *   PATCH /me   display name and time zone (time zone sets stats day boundaries)
 */
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { MeSchema, UpdateMeSchema, type Me } from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { permissionsOf } from "../../auth/permissions";
import { updateProfile } from "../../db/users";
import { badRequest } from "../../lib/errors";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";

const getMeRoute = createRoute({
  method: "get",
  path: "/me",
  tags: ["Account"],
  summary: "Who am I, and what may I do",
  responses: { 200: jsonResponse(MeSchema, "The caller"), ...errorResponses },
});

const patchMeRoute = createRoute({
  method: "patch",
  path: "/me",
  tags: ["Account"],
  summary: "Update display name or time zone",
  request: { body: jsonBody(UpdateMeSchema) },
  responses: { 200: jsonResponse(MeSchema, "The updated caller"), ...errorResponses },
});

/** True when `tz` is a time zone this runtime understands. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function registerMeRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(getMeRoute, (c) => {
    const { user, via, deviceId } = c.var.auth;
    const body: Me = { user, permissions: permissionsOf(user.role), via, deviceId };
    return c.json(body, 200);
  });

  app.openapi(patchMeRoute, async (c) => {
    const patch = c.req.valid("json");
    if (patch.timezone !== undefined && !isValidTimeZone(patch.timezone)) {
      throw badRequest("timezone: unknown time zone");
    }
    const user = await updateProfile(c.env.DB, c.var.auth.user.id, patch);
    const { via, deviceId } = c.var.auth;
    return c.json({ user, permissions: permissionsOf(user.role), via, deviceId } satisfies Me, 200);
  });
}

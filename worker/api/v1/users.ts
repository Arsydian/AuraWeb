/**
 * Household management (admins only).
 *
 *   GET    /users                 everyone, with device counts, plus pending invites
 *   POST   /users/invites         invite an email with a role (sends a Postlet email if configured)
 *   DELETE /users/invites/{email} cancel an invite
 *   PATCH  /users/{id}            change a role (the last admin can't be demoted)
 *   DELETE /users/{id}            remove someone: account, devices, progress and stats
 *
 * Being invited here sets the role a person gets on first sign-in. Access still
 * decides who can reach the site at all, so the email must also be on the
 * Access allow list (docs/zero-trust-setup.md) — the API response says so.
 */
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CreateInviteSchema,
  IdParamSchema,
  InviteResultSchema,
  OkSchema,
  type Role,
  SetRoleSchema,
  UserAdminSchema,
  UserListSchema,
} from "../../../shared/schemas";
import type { AppEnv } from "../../app";
import { requirePermission } from "../../auth/permissions";
import { buildInviteEmail, isPostletConfigured, sendPostletEmail } from "../../email/postlet";
import {
  adminEmailSet,
  deleteInvite,
  deleteUser,
  getUser,
  listInvites,
  listUsers,
  setRole,
  upsertInvite,
} from "../../db/users";
import { badRequest, notFound } from "../../lib/errors";
import { errorResponses, jsonBody, jsonResponse } from "./helpers";

const ACCESS_REMINDER =
  "Also add this email to the Access policy for books.phnxlabs.dev (Zero Trust → Access → Applications), or they can't reach the site.";

const guard = requirePermission("users.manage");

const listRoute = createRoute({
  method: "get",
  path: "/users",
  tags: ["Users"],
  summary: "List household members and pending invites",
  middleware: guard,
  responses: { 200: jsonResponse(UserListSchema, "Users and invites"), ...errorResponses },
});

const inviteRoute = createRoute({
  method: "post",
  path: "/users/invites",
  tags: ["Users"],
  summary: "Invite someone with a role",
  middleware: guard,
  request: { body: jsonBody(CreateInviteSchema) },
  responses: { 200: jsonResponse(InviteResultSchema, "Invite created"), ...errorResponses },
});

const cancelInviteRoute = createRoute({
  method: "delete",
  path: "/users/invites/{email}",
  tags: ["Users"],
  summary: "Cancel an invite",
  middleware: guard,
  request: { params: z.object({ email: z.string().min(3).max(200) }) },
  responses: { 200: jsonResponse(OkSchema, "Cancelled"), ...errorResponses },
});

const setRoleRoute = createRoute({
  method: "patch",
  path: "/users/{id}",
  tags: ["Users"],
  summary: "Change someone's role",
  middleware: guard,
  request: { params: IdParamSchema, body: jsonBody(SetRoleSchema) },
  responses: { 200: jsonResponse(UserAdminSchema, "Updated user"), ...errorResponses },
});

const removeRoute = createRoute({
  method: "delete",
  path: "/users/{id}",
  tags: ["Users"],
  summary: "Remove someone from the household",
  description:
    "Deletes their account, listening history and stats, and signs out their Aura devices at once. " +
    "Also remove their email from the Access policy, or they can sign in again as a new listener.",
  middleware: guard,
  request: { params: IdParamSchema },
  responses: { 200: jsonResponse(OkSchema, "Removed"), ...errorResponses },
});

const LAST_ADMIN = "There must be at least one admin";

/**
 * Change a member's role, from the People page or by inviting their email
 * again. People listed in ADMIN_EMAILS always stay admins, and the last admin
 * can't be demoted (setRole checks that atomically).
 * @throws 400 when the change isn't allowed
 */
async function changeRole(env: AppEnv["Bindings"], target: { id: string; email: string; role: Role }, role: Role) {
  if (target.role === "admin" && role !== "admin" && adminEmailSet(env.ADMIN_EMAILS).has(target.email)) {
    throw badRequest("This person is listed in ADMIN_EMAILS and is always an admin");
  }
  if (!(await setRole(env.DB, target.id, role))) throw badRequest(LAST_ADMIN);
}

export function registerUserRoutes(app: OpenAPIHono<AppEnv>) {
  app.openapi(listRoute, async (c) => {
    const [users, invites] = await Promise.all([listUsers(c.env.DB), listInvites(c.env.DB)]);
    return c.json({ users, invites }, 200);
  });

  app.openapi(inviteRoute, async (c) => {
    const { email, role } = c.req.valid("json");
    const me = c.var.auth.user;
    const invite = await upsertInvite(c.env.DB, email, role, me.id, Date.now());

    // Existing members don't need an invite to change role; apply it directly,
    // with the same protections as changing it on the People page.
    const existing = (await listUsers(c.env.DB)).find((u) => u.email === email);
    if (existing && existing.role !== role) await changeRole(c.env, existing, role);

    let emailSent = false;
    if (isPostletConfigured(c.env)) {
      try {
        const message = buildInviteEmail({ inviterName: me.name ?? me.email, role, url: c.env.PUBLIC_URL });
        await sendPostletEmail(c.env, fetch, { to: [email], ...message });
        emailSent = true;
      } catch (err) {
        // The invite still counts; the admin can share the link by hand.
        console.warn(JSON.stringify({ event: "invite_email_failed", error: String(err) }));
      }
    }
    return c.json({ invite, emailSent, accessReminder: ACCESS_REMINDER }, 200);
  });

  app.openapi(cancelInviteRoute, async (c) => {
    const { email } = c.req.valid("param");
    if (!(await deleteInvite(c.env.DB, decodeURIComponent(email).toLowerCase()))) throw notFound("No such invite");
    return c.json({ ok: true as const }, 200);
  });

  app.openapi(setRoleRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { role } = c.req.valid("json");
    const target = await getUser(c.env.DB, id);
    if (!target) throw notFound("No such user");
    await changeRole(c.env, target, role);
    const updated = (await listUsers(c.env.DB)).find((u) => u.id === id)!;
    return c.json(updated, 200);
  });

  app.openapi(removeRoute, async (c) => {
    const { id } = c.req.valid("param");
    const target = await getUser(c.env.DB, id);
    if (!target) throw notFound("No such user");
    if (target.id === c.var.auth.user.id) throw badRequest("You can't remove yourself");
    if (adminEmailSet(c.env.ADMIN_EMAILS).has(target.email)) {
      throw badRequest("This person is listed in ADMIN_EMAILS and is always an admin");
    }
    if (!(await deleteUser(c.env.DB, id, target.email))) throw badRequest(LAST_ADMIN);
    return c.json({ ok: true as const }, 200);
  });
}

/**
 * Roles and what each may do — the single source of truth for authorization.
 *
 *   listener     listens, syncs progress, sees own stats, pairs own devices
 *   contributor  + uploads books, subscribes to podcasts, edits/matches metadata,
 *                  rescans, views ingest status (never deletes, never manages users)
 *   admin        + deletes, unsubscribes, manages users/roles, revokes anyone's
 *                  devices, undoes edits
 *
 * Routes call requirePermission(); the web app reads the caller's permission
 * list from GET /api/v1/me to decide which controls to show. The server check
 * is what actually protects data — hiding a button is only a convenience.
 */
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../app";
import { forbidden } from "../lib/errors";
import type { Permission, Role } from "../../shared/schemas";

/** Every permission, granted per role. Contributor ⊂ admin, listener ⊂ contributor. */
const LISTENER: Permission[] = ["listen"];

const CONTRIBUTOR: Permission[] = [
  ...LISTENER,
  "upload",
  "podcast.subscribe",
  "podcast.download",
  "metadata.edit",
  "library.scan",
  "library.ingest.view",
];

const ADMIN: Permission[] = [
  ...CONTRIBUTOR,
  "delete",
  "podcast.unsubscribe",
  "users.manage",
  "devices.manage.all",
  "edits.revert",
];

const GRANTS: Record<Role, ReadonlySet<Permission>> = {
  listener: new Set(LISTENER),
  contributor: new Set(CONTRIBUTOR),
  admin: new Set(ADMIN),
};

/** Does this role have this permission? */
export function can(role: Role, permission: Permission): boolean {
  return GRANTS[role].has(permission);
}

/** All permissions of a role, for GET /me. */
export function permissionsOf(role: Role): Permission[] {
  return [...GRANTS[role]];
}

/** Middleware: 403 unless the caller's role has `permission`. */
export function requirePermission(permission: Permission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!can(c.var.auth.user.role, permission)) throw forbidden();
    await next();
  };
}

/** Throw 403 unless the caller's role has `permission` (for checks inside handlers). */
export function assertCan(role: Role, permission: Permission): void {
  if (!can(role, permission)) throw forbidden();
}

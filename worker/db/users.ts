/**
 * Users, invites, devices and pairing codes in D1.
 */
import type { Device, Invite, Role, User, UserAdmin } from "../../shared/schemas";
import { randomId } from "../lib/ids";

/** Raw `users` row. */
interface UserRow {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  timezone: string | null;
  created_at: number;
  last_seen_at: number | null;
}

/** last_seen_at is refreshed at most this often, to avoid a write per request. */
const LAST_SEEN_RESOLUTION_MS = 5 * 60_000;

/** Map a row to the API shape. */
export function toUser(row: UserRow): User {
  return { id: row.id, email: row.email, name: row.name, role: row.role, timezone: row.timezone };
}

/** Parse the ADMIN_EMAILS secret into a lower-cased set. */
export function adminEmailSet(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Find or create the user for a browser sign-in.
 *
 * New users get their role from, in order: ADMIN_EMAILS → a pending invite →
 * "listener". Emails in ADMIN_EMAILS are always admins, even if someone changed
 * their role, so the household can't lock itself out.
 */
export async function resolveBrowserUser(
  db: D1Database,
  email: string,
  adminEmails: Set<string>,
  now: number,
): Promise<User> {
  const existing = await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
  if (existing) {
    const mustBeAdmin = adminEmails.has(email) && existing.role !== "admin";
    const stale = (existing.last_seen_at ?? 0) < now - LAST_SEEN_RESOLUTION_MS;
    if (mustBeAdmin || stale) {
      await db
        .prepare("UPDATE users SET last_seen_at = ?, role = ? WHERE id = ?")
        .bind(now, mustBeAdmin ? "admin" : existing.role, existing.id)
        .run();
    }
    return toUser({ ...existing, role: mustBeAdmin ? "admin" : existing.role });
  }

  const invite = await db.prepare("SELECT role FROM invites WHERE email = ?").bind(email).first<{ role: Role }>();
  const role: Role = adminEmails.has(email) ? "admin" : (invite?.role ?? "listener");
  const id = randomId();
  // INSERT OR IGNORE + re-read handles two first requests racing each other.
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO users (id, email, name, role, created_at, last_seen_at) VALUES (?, ?, NULL, ?, ?, ?)",
      )
      .bind(id, email, role, now, now),
    db.prepare("UPDATE invites SET accepted_at = ? WHERE email = ? AND accepted_at IS NULL").bind(now, email),
  ]);
  const row = await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
  return toUser(row!);
}

/** Load a user by id. */
export async function getUser(db: D1Database, id: string): Promise<User | null> {
  const row = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  return row ? toUser(row) : null;
}

/** Update the caller's own profile fields. */
export async function updateProfile(
  db: D1Database,
  id: string,
  patch: { name?: string; timezone?: string },
): Promise<User> {
  if (patch.name !== undefined) await db.prepare("UPDATE users SET name = ? WHERE id = ?").bind(patch.name, id).run();
  if (patch.timezone !== undefined) {
    await db.prepare("UPDATE users SET timezone = ? WHERE id = ?").bind(patch.timezone, id).run();
  }
  return (await getUser(db, id))!;
}

/** Every user with device counts, for the admin users page. */
export async function listUsers(db: D1Database): Promise<UserAdmin[]> {
  const { results } = await db
    .prepare(
      `SELECT u.*, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.revoked_at IS NULL) AS device_count
       FROM users u ORDER BY u.created_at`,
    )
    .all<UserRow & { device_count: number }>();
  return results.map((r) => ({
    ...toUser(r),
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    deviceCount: r.device_count,
  }));
}

/** Change a user's role. */
/**
 * Change someone's role. Refuses to demote the last admin: the check is part
 * of the UPDATE itself, so two admins demoting each other at the same moment
 * can't both succeed.
 * @returns false if nothing changed (no such user, or the last admin)
 */
export async function setRole(db: D1Database, id: string, role: Role): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE users SET role = ?1
       WHERE id = ?2 AND (?1 = 'admin' OR role != 'admin' OR (SELECT COUNT(*) FROM users WHERE role = 'admin') > 1)`,
    )
    .bind(role, id)
    .run();
  return res.meta.changes === 1;
}

/**
 * Remove someone from the household: their account, paired devices (which
 * stop working at once), progress and stats all go (foreign-key cascades),
 * and any invite for their email.
 * @returns false if nothing was removed (no such user, or the last admin)
 */
export async function deleteUser(db: D1Database, id: string, email: string): Promise<boolean> {
  // One transaction. The first statement refuses to remove the last admin (as
  // part of the DELETE, so concurrent removals can't both pass); the others
  // only run if the user is really gone.
  const [removed] = await db.batch([
    db
      .prepare(
        `DELETE FROM users
         WHERE id = ?1 AND (role != 'admin' OR (SELECT COUNT(*) FROM users WHERE role = 'admin') > 1)
         RETURNING id`,
      )
      .bind(id),
    db
      .prepare("DELETE FROM invites WHERE email = ?1 AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?2)")
      .bind(email, id),
    db
      .prepare("DELETE FROM progress_reports WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?1)")
      .bind(id),
  ]);
  // RETURNING rather than meta.changes: the count includes rows removed by cascades.
  return removed!.results.length === 1;
}

// ─── Invites ─────────────────────────────────────────────────────────────────

interface InviteRow {
  email: string;
  role: Role;
  invited_by: string | null;
  created_at: number;
  accepted_at: number | null;
}

const toInvite = (r: InviteRow): Invite => ({
  email: r.email,
  role: r.role,
  invitedBy: r.invited_by,
  createdAt: r.created_at,
  acceptedAt: r.accepted_at,
});

/** Create or replace an invite. */
export async function upsertInvite(
  db: D1Database,
  email: string,
  role: Role,
  invitedBy: string,
  now: number,
): Promise<Invite> {
  await db
    .prepare(
      `INSERT INTO invites (email, role, invited_by, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET role = excluded.role, invited_by = excluded.invited_by,
         created_at = excluded.created_at, accepted_at = NULL`,
    )
    .bind(email, role, invitedBy, now)
    .run();
  const row = await db.prepare("SELECT * FROM invites WHERE email = ?").bind(email).first<InviteRow>();
  return toInvite(row!);
}

export async function listInvites(db: D1Database): Promise<Invite[]> {
  const { results } = await db.prepare("SELECT * FROM invites ORDER BY created_at DESC").all<InviteRow>();
  return results.map(toInvite);
}

export async function deleteInvite(db: D1Database, email: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM invites WHERE email = ?").bind(email).run();
  return res.meta.changes > 0;
}

// ─── Devices ─────────────────────────────────────────────────────────────────

interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  email: string;
}

const toDevice = (r: DeviceRow): Device => ({
  id: r.id,
  name: r.name,
  userId: r.user_id,
  userEmail: r.email,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  revokedAt: r.revoked_at,
});

/** Devices of one user, or of everyone when userId is null (admin view). */
export async function listDevices(db: D1Database, userId: string | null): Promise<Device[]> {
  const sql = `SELECT d.id, d.user_id, d.name, d.created_at, d.last_seen_at, d.revoked_at, u.email
               FROM devices d JOIN users u ON u.id = d.user_id
               ${userId ? "WHERE d.user_id = ?" : ""}
               ORDER BY d.revoked_at IS NOT NULL, d.created_at DESC`;
  const stmt = userId ? db.prepare(sql).bind(userId) : db.prepare(sql);
  const { results } = await stmt.all<DeviceRow>();
  return results.map(toDevice);
}

/** Load a device with its owner's user row (for access-token checks). */
export async function getDeviceWithUser(
  db: D1Database,
  deviceId: string,
): Promise<{ device: { id: string; revokedAt: number | null; lastSeenAt: number | null }; user: User } | null> {
  const row = await db
    .prepare(
      `SELECT d.id AS device_id, d.revoked_at, d.last_seen_at AS device_seen, u.*
       FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?`,
    )
    .bind(deviceId)
    .first<UserRow & { device_id: string; revoked_at: number | null; device_seen: number | null }>();
  if (!row) return null;
  return {
    device: { id: row.device_id, revokedAt: row.revoked_at, lastSeenAt: row.device_seen },
    user: toUser(row),
  };
}

/** Record device activity, at most every few minutes. */
export async function touchDevice(db: D1Database, deviceId: string, lastSeenAt: number | null, now: number) {
  if ((lastSeenAt ?? 0) >= now - LAST_SEEN_RESOLUTION_MS) return;
  await db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(now, deviceId).run();
}

/** Revoke a device (it can no longer refresh; access tokens die within 15 minutes). */
export async function revokeDevice(db: D1Database, deviceId: string, now: number): Promise<void> {
  await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, deviceId).run();
}

/** Owner of a device, or null if it doesn't exist. */
export async function deviceOwner(db: D1Database, deviceId: string): Promise<string | null> {
  const row = await db.prepare("SELECT user_id FROM devices WHERE id = ?").bind(deviceId).first<{ user_id: string }>();
  return row?.user_id ?? null;
}

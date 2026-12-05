/**
 * The signed-in person: loaded once at startup from GET /me.
 *
 * Roles decide what the UI offers (upload, edit, delete, users), but the
 * Worker checks every request itself, so hiding a button is only cosmetic.
 */
import { computed, signal } from "@preact/signals";
import type { Me, Permission } from "../../shared/schemas";
import { api } from "./api";
import { deviceTimeZone } from "./format";

/** The current user, or null until loaded. */
export const me = signal<Me | null>(null);

/** Whether the current user may do something. */
export function can(permission: Permission): boolean {
  return me.value?.permissions.includes(permission) ?? false;
}

/** The time zone stats use: the account's, else this device's. */
export const timeZone = computed(() => me.value?.user.timezone ?? deviceTimeZone());

/**
 * Load /me. The first time someone signs in, their account has no time zone
 * yet, so give it this device's (stats days start at local midnight).
 */
export async function loadSession(): Promise<Me> {
  let result = await api<Me>("/me");
  if (!result.user.timezone) {
    try {
      result = await api<Me>("/me", { method: "PATCH", json: { timezone: deviceTimeZone() } });
    } catch {
      // Not important enough to block the app; Settings can set it later.
    }
  }
  me.value = result;
  return result;
}

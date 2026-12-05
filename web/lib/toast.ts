/**
 * Short notices ("Marked as finished", "Couldn't reach the server") shown
 * above the player bar for a few seconds.
 */
import { signal } from "@preact/signals";

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error";
}

/** Toasts on screen, oldest first. */
export const toasts = signal<Toast[]>([]);

let nextId = 1;

/** Show a notice for `ms` milliseconds. */
export function showToast(text: string, kind: Toast["kind"] = "info", ms = 4000): void {
  const toast = { id: nextId++, text, kind };
  // At most three at once.
  toasts.value = [...toasts.value.slice(-2), toast];
  setTimeout(() => dismissToast(toast.id), ms);
}

/** Remove a notice. */
export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}

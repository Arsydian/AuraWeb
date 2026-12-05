/**
 * In-app history depth, so a Back button knows whether "back" stays inside
 * AuraWeb (opened from the library) or would leave it (a page opened from a
 * link or bookmark). Each history entry gets an index in history.state.
 */

let lastIndex = 0;
/** False until the first page of this visit has been seen. */
let started = false;

/** Call on every route change. */
export function noteNavigation(): void {
  const state = (window.history.state ?? {}) as { auraIdx?: number };
  const first = !started;
  started = true;
  if (typeof state.auraIdx === "number") {
    // Back/forward to an entry we've seen (or a reload, which keeps history.state).
    lastIndex = state.auraIdx;
    return;
  }
  // A new entry: one deeper than where we came from. The first page of a visit
  // is 0 even when the tab has history from other sites (history.length > 1),
  // because going back from it would leave AuraWeb.
  const index = first ? 0 : lastIndex + 1;
  window.history.replaceState({ ...state, auraIdx: index }, "");
  lastIndex = index;
}

/** True when history.back() lands on another AuraWeb page. */
export function canGoBack(): boolean {
  const state = (window.history.state ?? {}) as { auraIdx?: number };
  return (state.auraIdx ?? 0) > 0;
}

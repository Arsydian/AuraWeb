/**
 * A small data-fetching hook with a shared cache.
 *
 * Pages call `useResource<ItemDetail>("/items/abc")`. Results are cached by
 * path, so going back to a page shows it instantly while a fresh copy loads
 * in the background ("stale while revalidate"). After a change (progress,
 * an edit), `invalidate("/items/abc")` makes every page showing that data
 * reload it.
 */
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api";

interface Entry {
  data: unknown;
  /** When the data was fetched (ms). */
  at: number;
}

/** Cached responses by API path. */
const cache = new Map<string, Entry>();
/** Hooks to re-run when a path is invalidated. */
const subscribers = new Map<string, Set<() => void>>();

/** Data younger than this is shown without refetching. */
const FRESH_MS = 30_000;
/** Keep at most this many responses (oldest dropped first). */
const MAX_ENTRIES = 150;

/** Store a response in the cache (also used to seed it after a mutation). */
export function setCached(path: string, data: unknown): void {
  cache.delete(path);
  cache.set(path, { data, at: Date.now() });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
}

/** The cached response for a path, if any. */
export function getCached<T>(path: string): T | undefined {
  return cache.get(path)?.data as T | undefined;
}

/**
 * Mark cached paths as stale without reloading anything now: pages showing
 * them refresh the next time they're opened. For frequent, minor changes
 * (a progress report every 15 seconds).
 */
export function markStale(...prefixes: string[]): void {
  for (const [path, entry] of cache) {
    if (prefixes.some((p) => path.startsWith(p))) entry.at = 0;
  }
}

/**
 * Mark every cached path starting with one of `prefixes` as stale and make
 * mounted hooks for those paths reload.
 */
export function invalidate(...prefixes: string[]): void {
  for (const [path, entry] of cache) {
    if (prefixes.some((p) => path.startsWith(p))) entry.at = 0;
  }
  for (const [path, set] of subscribers) {
    if (prefixes.some((p) => path.startsWith(p))) set.forEach((reload) => reload());
  }
}

export interface Resource<T> {
  data: T | undefined;
  error: unknown;
  /** True while the first load is in flight (not while revalidating). */
  loading: boolean;
  /** Fetch again now. */
  reload: () => void;
}

/**
 * Load JSON from the API and keep it fresh.
 * @param path API path under /api/v1, or null to load nothing (yet).
 */
export function useResource<T>(path: string | null): Resource<T> {
  const cached = path ? (cache.get(path)?.data as T | undefined) : undefined;
  const [data, setData] = useState<T | undefined>(cached);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(path !== null && cached === undefined);
  // Ignore answers for a path the hook has since moved away from.
  const current = useRef(path);
  current.current = path;

  const load = useCallback(
    (force: boolean) => {
      if (!path) return;
      const entry = cache.get(path);
      if (entry) {
        setData(entry.data as T);
        setLoading(false);
        if (!force && Date.now() - entry.at < FRESH_MS) return;
      } else {
        setData(undefined);
        setLoading(true);
      }
      api<T>(path)
        .then((result) => {
          setCached(path, result);
          if (current.current !== path) return;
          setData(result);
          setError(null);
        })
        .catch((err: unknown) => {
          if (current.current === path) setError(err);
        })
        .finally(() => {
          if (current.current === path) setLoading(false);
        });
    },
    [path],
  );

  useEffect(() => {
    setError(null);
    if (!path) {
      setData(undefined);
      setLoading(false);
      return;
    }
    load(false);
    const reload = () => load(true);
    let set = subscribers.get(path);
    if (!set) subscribers.set(path, (set = new Set()));
    set.add(reload);
    return () => {
      set.delete(reload);
      if (set.size === 0) subscribers.delete(path);
    };
  }, [path, load]);

  return { data, error, loading, reload: useCallback(() => load(true), [load]) };
}

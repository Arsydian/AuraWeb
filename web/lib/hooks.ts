/**
 * Small shared Preact hooks.
 */
import { useEffect, useState } from "preact/hooks";

/**
 * `value`, updated only after it has stopped changing for `ms` milliseconds
 * (search boxes, live checks while typing).
 */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

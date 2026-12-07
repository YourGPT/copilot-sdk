import { useLayoutEffect, useRef } from "react";

/**
 * Returns a ref that always contains the most recent value.
 * Useful for avoiding stale closures in callbacks passed to tools.
 *
 * The ref is written in a layout effect rather than during render: React's
 * `react-hooks/refs` rule forbids touching `ref.current` while rendering, and
 * tool handlers only read the ref from event callbacks, which run after commit.
 *
 * @see Vercel React best practices: `advanced-use-latest`
 */
export function useLatest<T>(value: T): React.MutableRefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

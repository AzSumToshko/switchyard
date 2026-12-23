// A page of the main window is taken out of the document when another one is opened. The old
// interface only hid it, so it was still scrolled to the same place on the way back. This keeps
// that: where a page's body was scrolled to is remembered here, by name, between visits.
import { useLayoutEffect, useRef, type RefObject } from "react";

const kept = new Map<string, number>();

/** A ref for the element that scrolls: it is put back where it was left, and where it is left is remembered. */
export function useKeptScroll(name: string): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = kept.get(name) ?? 0;
    const onScroll = () => kept.set(name, el.scrollTop);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [name]);
  return ref;
}

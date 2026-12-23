// One bubble for a whole chart: it appears over the mark it speaks of, and glides to the next one.
// The idea is Arc UI's tooltip (activity-heatmap, bar-chart); the movement is CSS here (kit.css).
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

/**
 * `anchor` is the mark spoken of, or null for no bubble; `box` is the positioned element the
 * bubble is laid out in, whose sides it stays between. It sits above the mark, or `beside` it
 * where the box is in a container that cuts off what sticks out above. What a pointer finds here
 * is also in the marks' own labels, so the bubble is hidden from assistive technology.
 */
export function Tip({ anchor, box, beside = false, children }: { anchor: HTMLElement | null; box: RefObject<HTMLElement | null>; beside?: boolean; children: ReactNode }) {
  const tip = useRef<HTMLDivElement>(null);
  const shown = useRef(false);
  // While it fades out it still says what it said.
  const last = useRef<ReactNode>(null);
  if (anchor) last.current = children;
  useLayoutEffect(() => {
    const el = tip.current, frame = box.current;
    if (!el || !frame || !anchor) { shown.current = false; return; }
    const around = frame.getBoundingClientRect(), at = anchor.getBoundingClientRect();
    // Opening, it is put in place at once; it glides only between marks.
    el.style.transitionProperty = shown.current ? "" : "opacity";
    if (beside) {
      // To the right while it fits there, else to the left.
      const right = at.right - around.left + 8;
      const x = right + el.offsetWidth <= around.width ? right : Math.max(0, at.left - around.left - 8 - el.offsetWidth);
      el.style.transform = `translate(${x}px, ${Math.max(0, at.top - around.top)}px)`;
    } else {
      const half = el.offsetWidth / 2;
      const x = Math.min(Math.max(at.left - around.left + at.width / 2, half), Math.max(half, around.width - half));
      el.style.transform = `translate(${x}px, ${at.top - around.top - 8}px) translate(-50%, -100%)`;
    }
    shown.current = true;
  });
  return <div ref={tip} className={`kit-tip ${anchor ? "on" : ""}`} aria-hidden="true">{last.current}</div>;
}

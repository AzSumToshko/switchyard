// Keyboard behaviour shared by lists, surfaces and dialogs. Each takes the container element and
// returns what undoes it, so it can be the body of a React effect.

/** Up and Down move through the rows of a list, Home and End jump to its ends. */
export function arrowList(container: HTMLElement, selector: string): () => void {
  const onKey = (event: KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = [...container.querySelectorAll<HTMLElement>(selector)];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0 || !rows.length) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
    event.preventDefault();
    rows[next]!.focus();
    rows[next]!.scrollIntoView({ block: "nearest" });
  };
  container.addEventListener("keydown", onKey);
  return () => container.removeEventListener("keydown", onKey);
}

/** The arrow keys move to the nearest item in that direction, for things laid out on a surface and not in a list. */
export function arrowSurface(container: HTMLElement, selector: string): () => void {
  const onKey = (event: KeyboardEvent) => {
    const step = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as Record<string, [number, number]>)[event.key];
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    const from = document.activeElement as HTMLElement | null;
    if (!from?.matches?.(selector) || !container.contains(from)) return;
    const centre = (el: Element): [number, number] => { const box = el.getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2]; };
    const [x, y] = centre(from);
    let best: { el: HTMLElement; cost: number } | null = null;
    for (const el of container.querySelectorAll<HTMLElement>(selector)) {
      if (el === from) continue;
      const [ex, ey] = centre(el);
      const along = (ex - x) * step[0] + (ey - y) * step[1];
      const across = Math.abs((ex - x) * step[1]) + Math.abs((ey - y) * step[0]);
      // Only what lies ahead counts, and something straight ahead beats something nearer but off to the side.
      if (along <= 4 || across > along * 2.5) continue;
      const cost = along + across * 2;
      if (!best || cost < best.cost) best = { el, cost };
    }
    event.preventDefault();
    if (best) { best.el.focus(); best.el.scrollIntoView({ block: "nearest", inline: "nearest" }); }
  };
  container.addEventListener("keydown", onKey);
  return () => container.removeEventListener("keydown", onKey);
}

/** Keeps Tab inside a dialog. Returns what removes the trap and, unless told not to, puts focus back where it was. */
export function trapFocus(container: HTMLElement, restore = true): () => void {
  const previous = document.activeElement as HTMLElement | null;
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const items = [...container.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")].filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0]!, last = items.at(-1)!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  container.addEventListener("keydown", onKey);
  return () => {
    container.removeEventListener("keydown", onKey);
    if (restore) previous?.focus?.();
  };
}

/** Enter and Space act as a click, for an element that is a button in everything but its tag. */
export const pressKey = (run: () => void) => (event: { key: string; target: EventTarget; currentTarget: EventTarget; preventDefault(): void }) => {
  if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  run();
};

// The lines themselves. Only those in sight are in the page; the rest is room above and below
// them (lay.ts has the sums). It sticks to the newest line, or keeps the line that is being read
// where it is while others come, go and are measured around it. Text is selected over any number
// of lines: what is not drawn is remembered as selected.
import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, type KeyboardEvent as ReactKey, type MouseEvent as ReactMouse, type PointerEvent as ReactPointer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Icon } from "../../../components/icons";
import { copyText, openMenu } from "../../../components/overlay";
import { useNow } from "../../../lib/store";
import { inOrder, indexAmong, indexIn, indexOfPlace, lineAt, selectedText, SHOWN, type Entry, type Spot } from "./lay";
import { Marker } from "./Marker";
import type { LogModel } from "./model";
import { lineMenu, Opened } from "./Opened";
import { agoOf, ansi, clockOf, dateOf, dress, LEVEL_WORDS, pieces, type Finder, type Times } from "./text";

/** The row over the oldest line, and the room under the newest. */
const HEAD = 40;
const FOOT = 12;
/** Drawn beyond what can be seen, so there is something there before the next picture. */
const BEYOND = 280;
/** While the user scrolls, the page's own scrolling is left alone for so long. */
const SCROLLING_MS = 220;

function Ago({ at }: { at: number }) { return <>{agoOf(at, useNow())}</>; }

const Text = memo(function Text({ entry, find }: { entry: Entry; find: Finder | null }) {
  const [layers, data] = useMemo(() => { const colours = ansi(entry.text); return colours.length ? [colours, false] : ((runs) => [runs, runs.length > 1] as const)(dress(entry.plain)); }, [entry]);
  const hits = find ? find.places(entry.plain) : [];
  // What was found is shown, however far into the line it is.
  const upto = Math.max(SHOWN, hits.length ? hits[0]![1] + 200 : 0);
  const cut = entry.plain.length > upto;
  return <span className={data ? "x data" : "x"}>{pieces(entry.plain, layers, hits, upto).map((piece, index) => (piece.hit ? <mark key={index} className={piece.cls}>{piece.text}</mark> : piece.cls ? <span key={index} className={piece.cls}>{piece.text}</span> : piece.text))}{cut ? <span className="cut">{`… ${Math.round((entry.plain.length - upto) / 100) / 10} thousand more letters`}</span> : null}</span>;
});

interface RowProps {
  entry: Entry;
  name: string;
  many: boolean;
  times: Times;
  find: Finder | null;
  cursor: boolean;
  current: boolean;
  /** What is under the line when it is open. */
  children?: ReactNode;
  placed: (entry: Entry, el: HTMLElement) => () => void;
}
const Row = memo(function Row({ entry, name, many, times, find, cursor, current, children, placed }: RowProps) {
  const ref = useMemo(() => (el: HTMLDivElement) => placed(entry, el), [entry, placed]);
  const { note } = entry;
  if (note) return <div className={`dk-log-ln-note ${note.kind}`} ref={ref}><span>{entry.c ? <><Marker id={entry.c} /><strong>{name}</strong></> : null}{note.text}{note.kind === "day" || times === "off" ? null : <time>{clockOf(entry.at).slice(0, 8)}</time>}</span></div>;
  return (
    <div className={`dk-log-ln ${entry.deep ?? ""} ${cursor ? "cursor" : ""} ${current ? "current" : ""} ${children ? "opened" : ""} ${entry.fresh ? "fresh" : ""}`} data-ln ref={ref} id={cursor ? "dk-log-ln-cursor" : undefined} role="listitem">
      <div className="dk-log-ln-row">
        {times === "off" ? null : <time title={`${dateOf(entry.at)} ${clockOf(entry.at)}`}>{times === "ago" ? <Ago at={entry.at} /> : times === "date" ? <><i>{dateOf(entry.at).slice(0, 5)}</i>{dateOf(entry.at).slice(5)} {clockOf(entry.at).slice(0, 8)}</> : <>{clockOf(entry.at).slice(0, 8)}<i>{clockOf(entry.at).slice(8)}</i></>}</time>}
        {many ? <span className="who" title={name}><Marker id={entry.c} /><span className="truncate">{name}</span></span> : null}
        <span className="lv" title={entry.level ? LEVEL_WORDS[entry.level] : undefined}>{entry.level === "error" ? <Icon name="xCircle" size={12} /> : entry.level === "warn" ? <Icon name="alert" size={12} /> : null}</span>
        <Text entry={entry} find={find} />
      </div>
      {children}
    </div>
  );
});

// ---------------- places in the text ----------------

const textOf = (row: HTMLElement): HTMLElement | null => row.querySelector(".x");
/** Where in the line's text a place of the page is. */
function offsetIn(text: HTMLElement, node: Node, offset: number): number {
  if (!text.contains(node)) return text.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING ? 0 : text.textContent!.length;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}
/** The other way round. */
function placeIn(text: HTMLElement, at: number): [Node, number] {
  const walk = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  let left = at;
  let last: Node = text;
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const { length } = node as globalThis.Text;
    if (left <= length) return [node, left];
    left -= length;
    last = node;
  }
  return [last, last === text ? 0 : (last as globalThis.Text).length];
}

export function Lines({ model, names, many, times, wrap, brief, wide, top }: { model: LogModel; names: Map<string, string>; many: boolean; times: Times; wrap: boolean; /** Data without its level and time. */ brief: boolean; /** Letters in the longest name. */ wide: number; /** What stands over the oldest line. */ top: ReactNode }) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const box = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const block = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLElement>(null);
  const mounted = useRef(new Map<Entry, HTMLElement>()).current;
  /** gap: room over the first line that takes up what changed above, so the page need not be scrolled under the user's hand. own: the scroll place as last seen. */
  const at = useRef({ gap: 0, own: 0, whole: 0, scrolledAt: 0, grab: false, dragging: false, cleared: false, toggled: null as Entry | null, applied: "", letter: 0 }).current;
  const placed = useMemo(() => (entry: Entry, el: HTMLElement) => { mounted.set(entry, el); return () => { if (mounted.get(entry) === el) mounted.delete(entry); }; }, [mounted]);
  const { arranged, tops, layout } = model;
  const { view } = arranged;
  const all = HEAD + tops[view.length]! + FOOT;

  /** The height, in the lines' own measure, that is at the top edge now. */
  const aim = (): number => {
    const most = Math.max(0, model.tops[model.arranged.view.length]! + HEAD + FOOT - model.high);
    if (model.following && !model.held && !at.grab) return most;
    const { anchor } = model;
    if (!anchor) return Math.min(most, Math.max(0, at.own - at.gap));
    const { view: lines } = model.arranged;
    // Its line may have been dropped, or be of containers that were shown before: the time says where it was.
    const kept = indexIn(lines, anchor.entry);
    let index = kept >= 0 ? kept : indexAmong(model.stream?.entries ?? [], anchor.entry) >= 0 ? indexOfPlace(lines, anchor.entry.i) : lines.findIndex((entry) => entry.at >= anchor.entry.at);
    if (index < 0) index = lines.length;
    return Math.min(most, Math.max(0, HEAD + model.tops[Math.min(index, lines.length)]! - anchor.y));
  };
  const y = aim();
  const first = view.length ? lineAt(tops, y - HEAD - BEYOND) : 0;
  const last = view.length ? lineAt(tops, y - HEAD + (model.high || 900) + BEYOND) : -1;
  const drawn = useRef({ first, last });
  drawn.current = { first, last };

  /** Puts everything in its place, before anything can be seen. */
  useLayoutEffect(() => {
    const el = box.current!;
    model.high = el.clientHeight;
    let again = false;
    if (wrap) {
      const sample = [...mounted.values()].map(textOf).find((text) => text !== null);
      if (sample) {
        const letters = Math.max(8, Math.floor(sample.clientWidth / (at.letter ||= probe.current!.offsetWidth / 100)));
        if (letters !== layout.letters || brief !== layout.brief) { model.setLayout(letters, brief); again = true; }
      }
    } else if (layout.letters) { model.setLayout(0, brief); again = true; }
    // The first line that is not as high as it was thought to be: all after it move.
    let moved = Infinity;
    for (const [entry, row] of mounted) {
      entry.fresh = false;
      if (entry.layout === model.layout.number || (!wrap && !entry.note && entry !== model.open)) continue;
      const high = row.offsetHeight;
      const index = indexIn(model.arranged.view, entry);
      if (index >= 0 && index < moved && high !== model.tops[index + 1]! - model.tops[index]!) moved = index;
      entry.high = high;
      entry.layout = model.layout.number;
    }
    if (moved < Infinity) model.restack(moved);
    const opened = model.reveal;
    model.reveal = null;
    if (opened && mounted.has(opened)) {
      const top = model.yOf(opened)!;
      const under = top + opened.high + 8 - model.high;
      if (under > 0 && top > 8) { model.anchor = { entry: opened, y: Math.max(8, top - under) }; model.anew = true; }
    }

    const whole = HEAD + model.tops[model.arranged.view.length]! + FOOT;
    const wanted = aim();
    // While somebody reads, lines go at the top as others come at the end. Were the page scrolled each time, all of it would
    // be painted anew; what went is made up for by the gap instead, and nothing moves. It is given up when the user goes
    // elsewhere, and at the oldest line, unless they are scrolling at this moment.
    const busy = at.grab || at.dragging || performance.now() - at.scrolledAt < SCROLLING_MS;
    const { scrollTop } = el;
    const still = !(model.following && !model.held) && (busy || (!model.anew && wanted > 0));
    model.anew = false;
    at.gap = still ? Math.max(0, scrollTop - wanted) : 0;
    room.current!.style.height = `${whole + at.gap}px`;
    head.current!.style.top = `${at.gap}px`;
    if (block.current) block.current.style.top = `${at.gap + HEAD + (model.tops[drawn.current.first] ?? 0)}px`;
    // The browser itself moves the place when the lines become fewer: read again only when that may be.
    if (Math.abs(scrollTop - wanted - at.gap) > 0.5 || whole + at.gap < at.whole) { el.scrollTop = wanted + at.gap; at.own = el.scrollTop; } else at.own = scrollTop;
    at.whole = whole + at.gap;
    keepAnchor();
    paint();
    if (again || moved < Infinity) redraw();
  });

  /** Remembers the first line in sight as the one that stays. A line that was put somewhere on purpose stays the one. */
  const keepAnchor = (fresh = false) => {
    const { view: lines } = model.arranged;
    const from = at.own - at.gap;
    if (!lines.length) return;
    const top = lineAt(model.tops, Math.max(0, from - HEAD));
    const old = model.anchor && !fresh && !model.following ? indexIn(lines, model.anchor.entry) : -1;
    const index = old >= 0 ? old : top;
    model.anchor = { entry: lines[index]!, y: HEAD + model.tops[index]! - from };
    const bottom = lineAt(model.tops, from - HEAD + model.high - 4);
    model.onSight?.(lines[top]!.at, lines[bottom]!.at);
  };
  model.yOf = (entry) => { const index = indexIn(model.arranged.view, entry); return index < 0 ? null : HEAD + model.tops[index]! - (at.own - at.gap); };

  // ---------------- scrolling ----------------

  const scrolled = () => {
    const el = box.current!;
    const { scrollTop } = el;
    const was = at.own;
    if (Math.abs(scrollTop - was) < 1) return;
    at.own = scrollTop;
    at.scrolledAt = performance.now();
    const end = el.scrollHeight - el.clientHeight - scrollTop < 3;
    if (model.following && !model.held) {
      if (scrollTop < was && !end) { keepAnchor(true); model.pause(); }
      return;
    }
    // Scrolled to the very end by hand: from there on it goes along again, unless something is being read or selected.
    if (end && scrollTop > was && !model.following && !model.selected && !model.open && !at.dragging) { at.scrolledAt = 0; model.follow(); return; }
    keepAnchor(true);
    if (scrollTop < was) further();
    // Drawn with the same picture that shows the new place, or there would be nothing there for a moment.
    const now = { first: lineAt(model.tops, scrollTop - at.gap - HEAD - BEYOND), last: lineAt(model.tops, scrollTop - at.gap - HEAD + model.high + BEYOND) };
    if (now.first !== drawn.current.first || now.last !== drawn.current.last) flushSync(redraw);
  };
  /** At the oldest line and still going up: what was printed before is read, once until it is there. */
  const further = () => { if (at.own - at.gap < HEAD * 2 && !model.after && model.stream?.past === "more" && !model.stream.pastProblem) void model.stream.older(); };
  const canScroll = () => box.current!.scrollHeight > box.current!.clientHeight + 4;
  /** Before the page has moved: with many new lines a second it would be pulled back to the end first. */
  const upwards = () => { if (model.following && canScroll()) model.pause(); else if (!model.following) further(); };

  useEffect(() => {
    const el = box.current!;
    const size = new ResizeObserver(() => redraw());
    size.observe(el);
    const wheel = (event: WheelEvent) => { if (event.deltaY < 0 && !event.ctrlKey) upwards(); };
    el.addEventListener("wheel", wheel, { passive: true });
    return () => { size.disconnect(); el.removeEventListener("wheel", wheel); };
  }, []);

  // ---------------- selecting text ----------------

  const spot = (node: Node | null, offset: number): Spot | null => {
    const row = node && (node instanceof HTMLElement ? node : node.parentElement)?.closest<HTMLElement>("[data-ln]");
    if (!row) return null;
    for (const [entry, el] of mounted) if (el === row) return { entry, at: offsetIn(textOf(row)!, node!, offset) };
    return null;
  };
  /** Takes over what the browser has selected; the part it lost with a line that is not drawn any more is kept. */
  const take = () => {
    const now = getSelection();
    if (!now?.anchorNode || !at.dragging) return;
    const from = spot(now.anchorNode, now.anchorOffset);
    const to = spot(now.focusNode, now.focusOffset);
    const before = model.selected;
    const start = before && !mounted.has(before.from.entry) ? before.from : from;
    if (!start || !to) return;
    if (start.entry === to.entry && start.at === to.at) { if (before) model.select(null); return; }
    model.select({ from: start, to });
  };
  /** Shows what is selected on the lines that are drawn. */
  const paint = () => {
    const now = getSelection();
    const { selected } = model;
    if (!now || !block.current) return;
    if (!selected) { if (at.applied) { at.applied = ""; if (block.current.contains(now.anchorNode)) now.removeAllRanges(); } return; }
    const lines = [...mounted.keys()].filter((entry) => !entry.note).sort((a, b) => a.i - b.i);
    const [start, end] = inOrder(selected);
    const inside = lines.filter((entry) => entry.i >= start.entry.i && entry.i <= end.entry.i);
    if (!inside.length) { if (block.current.contains(now.anchorNode)) now.removeAllRanges(); return; }
    const place = (entry: Entry, own: Spot, otherwise: "start" | "end") => { const text = textOf(mounted.get(entry)!)!; return placeIn(text, entry === own.entry ? own.at : otherwise === "start" ? 0 : text.textContent!.length); };
    const a = place(inside[0]!, start, "start");
    const b = place(inside.at(-1)!, end, "end");
    const [from, to] = start === selected.from ? [a, b] : [b, a];
    if (now.anchorNode === from[0] && now.anchorOffset === from[1] && now.focusNode === to[0] && now.focusOffset === to[1]) return;
    at.applied = "yes";
    now.setBaseAndExtent(from[0], from[1], to[0], to[1]);
  };
  const latest = useRef({ take });
  latest.current = { take };

  useEffect(() => {
    const change = () => latest.current.take();
    const up = () => {
      if (!at.dragging && !at.grab) return;
      latest.current.take();
      at.dragging = at.grab = false;
      model.held = false;
      if (model.selected) at.applied = "yes";
      model.changed();
    };
    document.addEventListener("selectionchange", change);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => { document.removeEventListener("selectionchange", change); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); };
  }, [model, at]);

  const down = (event: ReactPointer) => {
    const el = box.current!;
    if (event.button !== 0) return;
    const to = event.target as HTMLElement;
    if (to === el || (to === room.current && event.nativeEvent.offsetX > el.clientWidth)) {
      // The scrollbar: the lines stand still while it is held.
      if (event.nativeEvent.offsetX >= el.clientWidth - 1) { at.grab = true; keepAnchor(true); }
      return;
    }
    at.cleared = false;
    if (!to.closest(".dk-log-ln-row")) return;
    if (!event.shiftKey) { at.cleared = model.selected !== null; model.select(null); }
    at.dragging = true;
    if (model.following) { keepAnchor(true); model.held = true; }
  };

  // ---------------- opening a line ----------------

  const entryAt = (to: EventTarget): Entry | null => { const row = (to as HTMLElement).closest<HTMLElement>("[data-ln]"); if (row) for (const [entry, el] of mounted) if (el === row) return entry; return null; };
  const click = (event: ReactMouse) => {
    const to = event.target as HTMLElement;
    if (!to.closest(".dk-log-ln-row") || to.closest("button") || event.shiftKey) return;
    // The first click after a selection only takes it away; the second of two selects a word.
    if (model.selected || at.cleared || event.detail > 1) return;
    const entry = entryAt(to);
    if (entry) { at.toggled = entry; model.toggle(entry); }
  };
  const twice = (event: ReactMouse) => {
    const entry = entryAt(event.target);
    if (entry && entry === at.toggled && (event.target as HTMLElement).closest(".dk-log-ln-row")) model.toggle(entry);
    at.toggled = null;
  };
  const menu = (event: ReactMouse) => {
    if ((event.target as HTMLElement).closest(".dk-log-opened")) return;
    const entry = entryAt(event.target);
    if (!entry) return;
    event.preventDefault();
    model.pause();
    openMenu(mounted.get(entry)!.querySelector<HTMLElement>(".lv")!, lineMenu(model, entry, names.get(entry.c) ?? "", many), { start: true });
  };

  const keys = (event: ReactKey) => {
    if (event.target !== event.currentTarget || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      // What is selected may have been scrolled away: then the browser has nothing to copy.
      if (event.key.toLowerCase() === "c" && model.selected && getSelection()?.isCollapsed !== false) { event.preventDefault(); void copyText(selectedText(model.arranged.view, model.selected)); }
      if (event.key.toLowerCase() !== "a") return;
      event.preventDefault();
      const lines = model.arranged.view.filter((entry) => !entry.note);
      if (lines.length) { model.select({ from: { entry: lines[0]!, at: 0 }, to: { entry: lines.at(-1)!, at: lines.at(-1)!.plain.length } }); model.changed(); }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); model.step(event.key === "ArrowDown" ? 1 : -1); }
    else if (event.key === "Enter" && model.cursor) { event.preventDefault(); model.toggle(model.cursor); }
    else if (event.key === "PageUp") upwards();
    else if (event.key === "Home") { event.preventDefault(); model.goStart(); }
    else if (event.key === "End") { event.preventDefault(); model.follow(); }
  };
  const copy = (event: React.ClipboardEvent) => {
    if (!model.selected || (event.target as HTMLElement).closest?.(".dk-log-opened")) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", selectedText(model.arranged.view, model.selected));
  };

  const find = model.search.find;
  return (
    <div ref={box} className={`dk-log-lines times-${times} ${wrap ? "wrap" : ""} ${many ? "many" : ""} ${brief ? "brief" : ""}`} role="log" aria-live="off" aria-label="Lines" tabIndex={0} aria-activedescendant={model.cursor ? "dk-log-ln-cursor" : undefined}
      style={{ "--named": `${wide}ch` } as React.CSSProperties} onScroll={scrolled} onPointerDown={down} onClick={click} onDoubleClick={twice} onContextMenu={menu} onKeyDown={keys} onCopy={copy}>
      <i className="dk-log-probe" ref={probe} aria-hidden="true">{"0".repeat(100)}</i>
      <div className="dk-log-lines-room" ref={room} style={{ height: all, ...(wrap ? {} : { "--long": `${arranged.longest}ch` }) } as React.CSSProperties}>
        <div className="dk-log-lines-head" ref={head}>{top}</div>
        <div className="dk-log-lines-block" ref={block} role="list">
          {view.slice(first, last + 1).map((entry) => (
            <Row key={keyOf(entry)} entry={entry} name={names.get(entry.c) ?? ""} many={many} times={times} find={find} cursor={entry === model.cursor} current={entry === model.current} placed={placed}>
              {entry === model.open ? <Opened model={model} entry={entry} name={names.get(entry.c) ?? ""} many={many} resized={() => { if (mounted.get(entry)?.offsetHeight !== entry.high) { entry.layout = -1; redraw(); } }} /> : null}
            </Row>
          ))}
        </div>
      </div>
    </div>
  );
}

const keysOf = new WeakMap<Entry, number>();
let nextKey = 0;
/** A line is the same line wherever it stands: numbers of the daemon begin anew with each session. */
function keyOf(entry: Entry): number {
  let key = keysOf.get(entry);
  if (key === undefined) keysOf.set(entry, (key = nextKey++));
  return key;
}

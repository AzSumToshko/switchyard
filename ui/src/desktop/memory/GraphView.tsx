// The notes as a graph: every project a region, every note a badge that becomes a card when one is
// near enough to read it. graph/draw.ts draws it and takes the pointer; this decides what stands
// out and where the view goes. Everything it shows is in the list as well.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { IconButton } from "../../components/basics";
import { formatAgo } from "../../lib/format";
import type { MemoryRow } from "../../lib/types";
import { closeNote, count, memory, newDraft, openNote, point, projectLabel, setProject, useMemory } from "./data";
import { createChart, type Chart, type Hands, type View } from "./graph/draw";
import { arrange, CARD, type Board, type BoardNote, type Box } from "./graph/layout";
import { nextOn } from "./nearest";
import { useRelations } from "./relations";
import { typeLabel, TypeMark } from "./types";

// Where the board was left, and where each note lies, outlive the page.
const kept: { view: View | null; board: Board | undefined } = { view: null, board: undefined };
const plain = (text: string) => text.replace(/`|\[\[|\]\]/g, "");
/** Near enough to read the cards. */
const READ = 1.3;

interface Props { rows: MemoryRow[]; hits: Set<string> | null }

export function GraphView({ rows, hits }: Props) {
  const relations = useRelations(rows);
  const { data, project, focus, selected, byId, links, missing, near } = relations;
  const pointed = useMemory((s) => s.pointed);
  const canvas = useRef<HTMLCanvasElement>(null);
  const small = useRef<HTMLCanvasElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const zoomed = useRef<HTMLSpanElement>(null);
  const chart = useRef<Chart | null>(null);
  const [hover, setHover] = useState(false);
  const [said, setSaid] = useState("");

  // Every note has its place, those a filter hides as well: filtering moves nothing.
  const board = useMemo(() => {
    const notes: BoardNote[] = (data?.notes ?? []).map((note) => ({ id: note.id, group: note.project.toLowerCase(), type: note.type, links: links.get(note.id) ?? 0 }));
    for (const [id, { from }] of missing) { const source = byId.get(from[0]!); if (source) notes.push({ id, group: source.project.toLowerCase(), type: source.type, links: 0, ghost: true }); }
    return (kept.board = arrange(notes, relations.threads.map(({ from, to, dotted }) => ({ from, to, weak: dotted })), kept.board));
  }, [data]);

  const there = (id: string) => relations.there(id, 0.22);
  const open = (id: string) => {
    const ghost = missing.get(id);
    if (ghost) newDraft({ title: ghost.name, project: byId.get(ghost.from[0]!)?.project ?? "" });
    else openNote(id);
  };

  // ---------------- the board itself ----------------
  const onFrame = () => {
    const now = chart.current;
    if (!now) return;
    kept.view = now.view();
    if (zoomed.current) zoomed.current.textContent = `${Math.round((now.view().k / READ) * 100)}%`;
    const el = card.current;
    const at = pointed ? now.onScreen(pointed) : null;
    if (!el || !at || !canvas.current) return;
    // A card on the board says it all; beside a badge there is one that does.
    el.classList.toggle("on", !at.card);
    const [w, h, wide, high] = [el.offsetWidth, el.offsetHeight, canvas.current.clientWidth, canvas.current.clientHeight];
    const x = at.x + at.r + 14 + w > wide - 12 ? at.x - at.r - 14 - w : at.x + at.r + 14;
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(Math.max(12, Math.min(high - h - 12, at.y - h / 2)))}px)`;
  };
  const hands: Hands = {
    point: (id) => { point(id); setHover(id !== null); },
    press: (id) => { if (id) open(id); else if (selected && !memory.get().draft) closeNote(); },
    twice: (id) => { if (byId.has(id)) memory.set({ focus: id }); },
    region: (key) => setProject(project === key ? null : key),
    moved: () => setHover(false),
  };
  // The board is made once and asks for the newest of these.
  const newest = useRef({ hands, onFrame });
  newest.current = { hands, onFrame };
  useEffect(() => {
    const call = () => newest.current.hands;
    const made = createChart(canvas.current!, small.current!, { point: (id) => call().point(id), press: (id) => call().press(id), twice: (id) => call().twice(id), region: (key) => call().region(key), moved: () => call().moved() }, () => newest.current.onFrame());
    chart.current = made;
    const size = new ResizeObserver(() => made.resize());
    size.observe(canvas.current!);
    // Another theme: the canvas has to be told, it has no stylesheet of its own.
    const theme = new MutationObserver(() => made.recolour());
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-appearance"] });
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => made.recolour();
    scheme.addEventListener("change", onScheme);
    return () => { size.disconnect(); theme.disconnect(); scheme.removeEventListener("change", onScheme); made.stop(); chart.current = null; };
  }, []);

  useEffect(() => {
    chart.current?.show(board, (id) => {
      const note = byId.get(id);
      if (!note) return { type: null, title: missing.get(id)?.name ?? id, summary: "Not written yet. Click to write it.", foot: "", pinned: false, outdated: false };
      return { type: note.type, title: note.title, summary: plain(note.summary), pinned: note.pinned, outdated: note.outdated, foot: [typeLabel(note.type), note.outdated ? "outdated" : formatAgo(note.updated), links.get(id) ? count(links.get(id)!, "link") : "", note.reads ? `read ${note.reads}×` : ""].filter(Boolean).join("  ·  ") };
    }, (key) => projectLabel(data, key), relations.threads);
  }, [board]);

  const lead = pointed ?? selected;
  useEffect(() => {
    const around = lead ? near.get(lead) : undefined;
    const similar = new Set((data?.related ?? []).flatMap(({ from, to }) => (from === lead ? [to] : to === lead ? [from] : [])));
    // Pointing sets the rest back for as long as it lasts, an open note only a little.
    const rest = pointed ? 0.32 : 0.5;
    const note = (id: string) => {
      if (id === lead || id === selected) return 1;
      const is = there(id);
      if (is < 1) return is;
      if (hits && !hits.has(id)) return 0.14;
      return !lead || around?.has(id) ? 1 : similar.has(id) ? 0.75 : rest;
    };
    const live = new Set<string>();
    for (const row of rows) if (!hits || hits.has(row.id)) live.add(row.project.toLowerCase());
    chart.current?.light({
      note, lead, open: selected, running: pointed !== null,
      region: (key) => (live.has(key) ? 1 : 0.3),
      thread: ({ from, to, dotted }) => {
        const least = Math.min(note(from), note(to));
        const lit = from === lead || to === lead;
        if (least < 0.05) return { power: 0, lit: false };
        if (dotted) return { power: lit ? 0.9 : 0, lit };
        return { power: lit ? 1 : (lead ? 0.4 : 0.7) * least, lit };
      },
      named: (id) => Boolean(around?.has(id) || hits?.has(id)),
      told: hover && pointed !== selected && pointed && byId.has(pointed) ? pointed : null,
    });
  }, [board, rows, hits, lead, selected, focus, project, hover]);

  // ---------------- where the view goes ----------------
  const boxOf = (ids: Iterable<string>): Box | null => {
    const spots = [...ids].flatMap((id) => { const spot = board.spots.get(id); return spot ? [spot] : []; });
    if (!spots.length) return null;
    return { left: Math.min(...spots.map((spot) => spot.x)) - CARD.wide * 0.6, right: Math.max(...spots.map((spot) => spot.x)) + CARD.wide * 0.6, top: Math.min(...spots.map((spot) => spot.y)) - CARD.high, bottom: Math.max(...spots.map((spot) => spot.y)) + CARD.high };
  };
  const overview = (): View | null => {
    const now = chart.current;
    if (!now) return null;
    if (focus) { const box = boxOf([focus, ...rows.map((note) => note.id)]); return box && now.fit(box, READ); }
    const region = project === null ? undefined : board.regions.get(project);
    if (region) return now.fit(region.box, READ);
    const boxes = [...board.regions.values()].map((one) => one.box);
    return boxes.length ? now.fit({ left: Math.min(...boxes.map((box) => box.left)), right: Math.max(...boxes.map((box) => box.right)), top: Math.min(...boxes.map((box) => box.top)), bottom: Math.max(...boxes.map((box) => box.bottom)) }, READ) : null;
  };
  const latest = useRef(overview);
  latest.current = overview;
  // The note panel may have opened or closed in the same step, so the window is measured first.
  const go = (ms: number) => { chart.current?.resize(); const to = latest.current(); if (to) chart.current?.glide(to, ms); };
  const first = useRef(true);
  useEffect(() => {
    if (!board.spots.size) return;
    if (first.current) {
      first.current = false;
      if (kept.view) return chart.current?.glide(kept.view);
      const to = overview();
      if (to) { chart.current?.glide({ ...to, k: to.k * 0.86 }); chart.current?.glide(to, 900); }
      return;
    }
    if (!selected || focus) go(720);
  }, [board.spots.size > 0, project, focus]);
  const been = useRef<string | null>(selected);
  useEffect(() => {
    if (been.current === selected) return;
    been.current = selected;
    const spot = selected ? board.spots.get(selected) : undefined;
    if (!spot || focus) return;
    // The view flies off from under the pointer, so what it was on no longer counts.
    setHover(false);
    if (memory.get().pointed !== selected) point(null);
    // The note panel has just taken its room, so the window is measured anew first.
    const then = requestAnimationFrame(() => {
      const now = chart.current;
      if (!now) return;
      now.resize();
      // It stands in the middle, with what it is linked with around it where that leaves it readable.
      const close = [...(near.get(spot.id) ?? [])].flatMap((id) => { const one = board.spots.get(id); return one && one.group === spot.group ? [one] : []; });
      const reach = (axis: "x" | "y") => Math.max(0, ...close.map((one) => Math.abs(one[axis] - spot[axis])));
      const { k } = now.fit({ left: spot.x - reach("x") - CARD.wide * 0.6, right: spot.x + reach("x") + CARD.wide * 0.6, top: spot.y - reach("y") - CARD.high, bottom: spot.y + reach("y") + CARD.high }, 1.24);
      now.glide({ x: spot.x, y: spot.y, k: Math.max(0.72, k) }, 720);
    });
    return () => cancelAnimationFrame(then);
  }, [selected, board]);

  const fitAll = () => { memory.set({ project: null, focus: null }); requestAnimationFrame(() => go(720)); };
  const onKey = (event: KeyboardEvent) => {
    const now = chart.current!;
    const way = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[event.key];
    if (way) {
      const from = lead ? board.spots.get(lead) : undefined;
      const best = nextOn(from ?? now.view(), Boolean(from), way, [...board.spots.values()].filter((spot) => spot.id !== lead && there(spot.id) === 1 && (!hits || hits.has(spot.id))));
      if (!best) return;
      point(best);
      setSaid(relations.say(best));
      const seen = now.onScreen(best);
      const { clientWidth, clientHeight } = canvas.current!;
      if (seen && (seen.x < 90 || seen.y < 60 || seen.x > clientWidth - 90 || seen.y > clientHeight - 60)) { const { x, y } = board.spots.get(best)!; now.glide({ ...now.view(), x, y }, 420); }
    } else if (event.key === "Enter" && lead) open(lead);
    else if (event.key === "+" || event.key === "=") now.zoom(1.35);
    else if (event.key === "-") now.zoom(0.74);
    else if (event.key === "0") fitAll();
    else return;
    event.preventDefault();
  };

  const noteAt = pointed && hover ? byId.get(pointed) : undefined;
  return (
    <div className="mem-board">
      <canvas ref={canvas} className="mem-board-main" tabIndex={0} role="application" onKeyDown={onKey}
        aria-label={`${count(rows.length, "note")} as a graph. The arrow keys go from note to note, Enter opens one, plus and minus zoom, 0 shows everything. The list view has the same notes.`} />
      {noteAt && pointed !== selected ? (
        <div className="mem-tip" ref={card}>
          <span className="mem-card-kind"><TypeMark type={noteAt.type} />{typeLabel(noteAt.type)}<span className="faint truncate">{projectLabel(data, noteAt.project)}</span></span>
          <b>{noteAt.title}</b>
          <p>{plain(noteAt.summary)}</p>
          <span className="faint">{[noteAt.pinned ? "Pinned" : "", noteAt.outdated ? "Outdated" : "", count(links.get(noteAt.id) ?? 0, "link"), noteAt.reads ? `read ${count(noteAt.reads, "time")}` : "not read yet"].filter(Boolean).join(" · ")}</span>
        </div>
      ) : null}
      <canvas ref={small} className="mem-board-map" aria-hidden="true" title="The whole graph. Press or drag to go somewhere." />
      <div className="mem-board-tools">
        <IconButton icon="minus" label="Zoom out (-)" onClick={() => chart.current?.zoom(0.66)} />
        <span ref={zoomed} className="num" />
        <IconButton icon="plus" label="Zoom in (+)" onClick={() => chart.current?.zoom(1.5)} />
        <i />
        <IconButton icon="fit" label="Show everything (0)" onClick={fitAll} />
        <button className="quiet small" title="Near enough to read the cards" onClick={() => { const now = chart.current!; now.glide({ ...now.view(), k: READ }, 520); }}>Cards</button>
      </div>
      <span className="sr-only" role="status">{said}</span>
    </div>
  );
}

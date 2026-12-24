// The map: every agent that is working, drawn around the project it works on.
// A project sits on top; the agents working on it directly hang below it, and the agents those
// agents started hang below them, one step further in, like the roots of a tree.
// It shows Switchyard's own tasks and agents found running outside it (see src/live.ts) alike,
// and it is a place to work from: every card can be acted on, and what needs the user stands out.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { arrowSurface } from "../../lib/keys";
import { useNow } from "../../lib/store";
import { navigate } from "../navigate";
import { useApp } from "../state";
import { MapNeeds, MapTabs, MapUsage } from "./bar";
import { HubCard, NodeCard, WaitCard } from "./cards";
import { bow, clashLines, edgePath, layoutProject, packProjects, type ProjectLayout, type Spot } from "./layout";
import { BUSY, MAP_RANGES, filterMap, limitSoon, mapModel, type MapNode, type MapRange } from "./model";
import { MapPanel } from "./Panel";
import { drawn, loadMapExtras, mapView, saveMapChoices, selectOnMap, useMapView, type HubEntry } from "./view";

/** The smallest the map is ever drawn. */
const MIN_SCALE = 0.4;

/** Makes everything larger or smaller by a factor, within what stays readable. */
function zoomBy(factor: number): void {
  const now = drawn.scale ?? 1;
  mapView.set({ zoom: Math.round(Math.max(MIN_SCALE, Math.min(1.5, now * factor)) * 100) / 100 });
  saveMapChoices();
}

/**
 * The size the map is drawn at when the user chose none: the largest at which all of it is in the
 * window, across and down, so no project starts out below the fold. Drawn smaller there is more
 * room across, and projects that stood one under another may fit side by side: so the projects
 * are packed again at each size tried, from the one that fits the width downwards. Trying sizes
 * costs a packing each, so the answer is kept until the projects or the window change.
 */
function fitScale<L extends ProjectLayout>(choices: L[][], natural: number, room: { width: number; height: number }): number {
  const mark = (layout: L) => `${Math.round(layout.width)}x${Math.round(layout.height)}:${layout.shapes.reduce((sum, shape) => sum + shape.left * 3 + shape.top * 7 + shape.right * 11 + shape.bottom * 13, 0).toFixed(0)}`;
  const key = `${room.width}x${room.height}|${choices.map((versions) => versions.map(mark).join(",")).join("|")}`;
  if (drawn.fit?.key === key) return drawn.fit.scale;
  let scale = Math.max(MIN_SCALE, Math.min(1, room.width / natural));
  while (scale > MIN_SCALE && room.height > 0 && packProjects(choices, room.width / scale).height * scale > room.height - 1) scale = Math.max(MIN_SCALE, Math.round((scale - 0.05) * 100) / 100);
  drawn.fit = { key, scale };
  return scale;
}

export function MapPage() {
  const [tasks, live, plans, collisions, coord, watches, usage] = useApp((s) => [s.tasks, s.live, s.plans, s.collisions, s.coord, s.watches, s.usage] as const);
  const view = useMapView((v) => v);
  // The times on the cards ("12m", "quiet 3m") move on even when nothing else changes.
  useNow(30_000);
  const body = useRef<HTMLDivElement>(null);
  /** How much room the surface has; the layout depends on it. */
  const [room, setRoom] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const measure = () => setRoom((was) => (was.width === el.clientWidth && was.height === el.clientHeight ? was : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const stopArrows = arrowSurface(el, ".map-node, .map-hub");
    // With the panel open, moving with the keyboard shows each agent as it is reached.
    const onFocus = (event: FocusEvent) => {
      const at = event.target instanceof HTMLElement ? event.target.dataset.key : undefined;
      const found = at ? drawn.byKey.get(at) : undefined;
      const key = found && !("hub" in found) && found.wait && found.owner ? found.owner.id : at;
      const selected = mapView.get().selected;
      if (key && selected && drawn.byKey.has(key) && key !== selected && !key.startsWith("hub:")) selectOnMap(key);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && mapView.get().selected) { event.stopPropagation(); selectOnMap(null); } };
    // Ctrl and the wheel zoom; dragging the background moves the map.
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    let drag: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
    const onDown = (event: MouseEvent) => {
      if (event.button !== 0 || (event.target instanceof Element && event.target.closest(".map-node, .map-hub, button"))) return;
      drag = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
      el.classList.add("dragging");
    };
    const onMove = (event: MouseEvent) => {
      if (!drag) return;
      drag.moved ||= Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) > 4;
      el.scrollLeft = drag.left - (event.clientX - drag.x);
      el.scrollTop = drag.top - (event.clientY - drag.y);
    };
    const onUp = () => {
      // A click on the empty background lets go of the selected agent.
      if (drag && !drag.moved && mapView.get().selected) selectOnMap(null);
      drag = null;
      el.classList.remove("dragging");
    };
    // Where the surface is scrolled to is kept, so it is there again when the page is opened the next time.
    const onScroll = () => { drawn.scroll = { left: el.scrollLeft, top: el.scrollTop }; };
    el.addEventListener("focusin", onFocus);
    el.addEventListener("keydown", onKey);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("mousedown", onDown);
    el.addEventListener("scroll", onScroll);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    const extras = setInterval(() => loadMapExtras(), 2000);
    return () => {
      stopArrows();
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("keydown", onKey);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("mousedown", onDown);
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      clearInterval(extras);
    };
  }, []);

  const now = Date.now();
  const model = mapModel({ tasks, live, plans, collisions, coord, watches }, view, now);
  const projects = filterMap(model, view);
  const all = projects.flatMap((project) => project.nodes);
  const everything = [...model.nodes.values()];
  const needing = everything.filter((node) => node.needs);
  const busy = everything.filter((node) => BUSY.has(node.state) && !node.ghost && !node.wait).length;
  const outside = everything.filter((node) => node.agent).length;
  const providers = [...new Set(everything.map((node) => node.provider).filter((id): id is string => Boolean(id)))].sort();
  const focused = model.projects.find((project) => project.key === view.focus);
  // Nothing is laid out before the surface has a width, unless an agent is selected (its panel may have taken all of it).
  const ready = room.width > 0 || Boolean(view.selected);
  const empty = !all.length && !projects.length;

  const byKey = new Map<string, MapNode | HubEntry>();
  let surface: ReactNode = null;
  let scale = drawn.scale ?? 1;
  if (ready && empty) {
    const filtered = everything.length > 0;
    surface = (
      <div className="empty">
        <h2>{filtered ? "Nothing matches" : "No agents are working"}</h2>
        <p>{filtered ? "No agent on the map fits the search and the filters." : "Agents appear here while they work, whether you started them in Switchyard, in Zed or in a terminal, each next to the project it is working on."}</p>
        <div className="row">
          {filtered
            ? <button onClick={() => mapView.set({ query: "", agent: "", only: "", focus: "" })}>Show everything</button>
            : <button className="primary" onClick={() => navigate("new")}><Icon name="plus" />New task</button>}
        </div>
      </div>
    );
  } else if (ready) {
    const choices = projects.map((project) => [0, 4, 2].map((rows) => layoutProject(project, room.width, room.height, rows)));
    const natural = Math.max(...choices.map((versions) => versions[0]?.width ?? 0)) + 80;
    // Left alone, the map is drawn so that all of it is in the window; only a map too large for that even at its smallest scrolls.
    scale = view.zoom || fitScale(choices, natural, room);
    const size = packProjects(choices, room.width / scale);

    const lines: ReactNode[] = [];
    const cards: { key: string; card: ReactNode }[] = [];
    const at = new Map<string, Spot>(); // where each card's centre is, for the lines between cards
    for (const layout of size.layouts) {
      const { cx, cy, project } = layout;
      for (const edge of layout.edges) {
        const node = edge.node;
        lines.push(<path key={lines.length} d={edgePath(cx, cy, edge)} fill="none"
          className={`map-edge ${edge.busy ? "busy" : ""} ${node.agent || node.delegated || node.ghost ? "outside" : ""} ${node.past && !edge.busy ? "past" : ""}`} />);
      }
      const hubKey = `hub:${project.key}`;
      byKey.set(hubKey, { hub: true, project });
      cards.push({ key: hubKey, card: <HubCard key={hubKey} project={project} x={cx} y={cy} collapsed={view.collapsed.has(project.key)} /> });
      at.set(hubKey, { x: cx, y: cy });

      for (const { node, x, y, column } of layout.placed) {
        byKey.set(node.id, node);
        const { wait, owner } = node;
        cards.push({ key: node.id, card: wait && owner
          ? <WaitCard key={node.id} node={{ ...node, wait, owner }} x={cx + x} y={cy + y} now={now} selected={view.selected} />
          : <NodeCard key={node.id} node={node} x={cx + x} y={cy + y} now={now} selected={view.selected} soon={BUSY.has(node.state) && node.provider ? limitSoon(usage, node.provider, now) : null} /> });
        at.set(node.id, { x: cx + x, y: cy + y, column: `${project.key}:${column}` });
      }
    }
    // A step that waits for another: a dotted arrow from the one it waits for.
    for (const wait of model.waits) {
      const [from, to] = [at.get(wait.from), at.get(wait.to)];
      if (!from || !to) continue;
      lines.push(<path key={lines.length} className="map-wait" fill="none" markerEnd="url(#map-arrow)" d={bow(from, to, 28).d} />);
    }
    // Two agents in one file: a red line between them, and the file's name on it.
    const clashes = clashLines(model.clashes, at);
    for (const d of clashes.paths) lines.push(<path key={lines.length} className="map-clash" fill="none" d={d} />);

    // A card keeps the place in the page it got when it first appeared, however the map is laid
    // out later, so one that has the focus or the pointer on it is never moved in the page.
    for (const { key } of cards) if (!drawn.rank.has(key)) drawn.rank.set(key, drawn.nextRank++);
    cards.sort((a, b) => (drawn.rank.get(a.key) ?? 0) - (drawn.rank.get(b.key) ?? 0));

    surface = (
      <div className="map-canvas" style={{ width: `${size.width}px`, height: `${size.height}px`, zoom: scale }}>
        <svg className="map-edges" aria-hidden="true" width={size.width} height={size.height}>
          <defs><marker id="map-arrow" viewBox="0 0 8 8" refX={7} refY={4} markerWidth={7} markerHeight={7} orient="auto"><path d="M0,0 L8,4 L0,8 z" className="map-arrow" /></marker></defs>
          {lines}
        </svg>
        <div className="map-cards">{cards.map((entry) => entry.card)}</div>
        <div className="map-notes">
          {clashes.notes.map((note, index) => <div key={index} className={`map-clash-label ${note.anchor}`} style={{ left: `${note.left}px`, top: `${note.top}px` }} title={note.claimed ? `Both reach for ${note.file}: one claimed it, the other claimed or edited it too` : `Both edited ${note.file} in the last ten minutes`}>{note.file}</div>)}
        </div>
      </div>
    );
  }
  // What the handlers and the actions look things up in, as of this drawing.
  drawn.projects = projects;
  drawn.byKey = byKey;
  drawn.scale = scale;
  const drawing = ready && !empty;

  useEffect(() => {
    loadMapExtras();
    if (!ready) return;
    // A card that left the map fades in again if it comes back.
    for (const key of [...drawn.known]) if (!byKey.has(key)) drawn.known.delete(key);
    for (const key of [...drawn.rank.keys()]) if (!byKey.has(key)) drawn.rank.delete(key);
    // What was selected is let go of once it is no longer anywhere on the map.
    if (drawing && view.selected && !byKey.has(view.selected) && !model.nodes.has(view.selected)) mapView.set({ selected: null });
    // A project that is gone cannot be the only one shown.
    if (view.focus && !focused) mapView.set({ focus: "" });
  });

  // The surface is where it was when the page was last open.
  useLayoutEffect(() => {
    if (!drawing || !body.current) return;
    body.current.scrollLeft = drawn.scroll.left;
    body.current.scrollTop = drawn.scroll.top;
  }, [drawing]);

  // Asked to show a card: scrolled to and focused once it is drawn.
  const reveal = view.reveal;
  useEffect(() => {
    if (!reveal || reveal.n === drawn.revealed) return;
    drawn.revealed = reveal.n;
    const el = drawn.els.get(reveal.id);
    el?.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    el?.focus({ preventScroll: true });
  }, [reveal]);

  // Fitting is what the map does when no size was chosen, so it goes on fitting as the window and the map change.
  const setZoom = (zoom: number) => { mapView.set({ zoom }); saveMapChoices(); };
  const selected = view.selected ? byKey.get(view.selected) : undefined;

  return (
    <>
      <header className="page-head">
        <h1>Map</h1>
        <span className="faint" id="map-count">{everything.length ? `${busy} working${outside ? ` · ${outside} started outside Switchyard` : ""}` : ""}</span>
        <MapUsage usage={usage} now={now} />
        <span className="grow" />
        <div className="map-zoom" role="group" aria-label="Zoom">
          <IconButton icon="minus" label="Smaller (Ctrl + scroll)" onClick={() => zoomBy(1 / 1.15)} />
          <button className="quiet num" id="map-zoom" title="Show at full size (100%)" onClick={() => setZoom(1)}>{`${Math.round(scale * 100)}%`}</button>
          <IconButton icon="plus" label="Larger (Ctrl + scroll)" onClick={() => zoomBy(1.15)} />
          <button className={`quiet ${view.zoom ? "" : "on"}`} aria-pressed={!view.zoom} title="Make everything fit in the window, and keep it fitting" onClick={() => setZoom(0)}>Fit all</button>
        </div>
      </header>
      <div className="page-sub map-bar">
        <MapTabs only={view.only} agent={view.agent} busy={busy} needing={needing.length} providers={providers} />
        <span id="map-focus">
          {focused ? <button className="template on" title="Show all projects again" onClick={() => mapView.set({ focus: "" })}>{`Only ${focused.name}`}<Icon name="x" size={12} /></button> : null}
        </span>
        <span className="grow" />
        <div className="map-legend">
          <span><i className="map-dot working" />Working</span>
          <span><i className="map-dot asking" />Needs you</span>
          <span><i className="map-dot done" />Finished</span>
          <span><i className="map-line" />Started outside Switchyard</span>
        </div>
        <select id="map-range" className="map-range" aria-label="How far back" title="How far back the map looks. Finished work is drawn faded." value={view.range}
          onChange={(event) => { mapView.set({ range: event.target.value as MapRange }); saveMapChoices(); loadMapExtras(true); }}>
          {MAP_RANGES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <div className="search"><Icon name="search" /><input type="search" placeholder="Search the map" aria-label="Search the map" spellCheck={false} autoComplete="off" value={view.query} onChange={(event) => mapView.set({ query: event.target.value })} /></div>
      </div>
      <MapNeeds model={model} needing={needing} selected={view.selected} />
      <div className="map-wrap">
        <div className="page-body map-body" id="map-body" ref={body}>{surface}</div>
        <MapPanel node={selected && !("hub" in selected) ? selected : null} now={now} />
      </div>
    </>
  );
}

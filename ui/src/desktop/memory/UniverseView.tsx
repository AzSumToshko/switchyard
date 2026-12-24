// The notes as a universe: every project a galaxy, every note a star in it, linked notes joined by
// threads of light. space/engine.ts draws it; this decides what stands out, where the camera goes,
// and lays the names over it. All of it is in the list as well, for whoever does not see it.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { IconButton, ListState } from "../../components/basics";
import { saved } from "../../lib/storage";
import type { MemoryRow, NoteType } from "../../lib/types";
import { closeNote, count, memory, newDraft, openNote, point, projectLabel, setDrift, setProject, setTab, useMemory } from "./data";
import { layout, type LayoutNote, type Universe, type Vec } from "./layout";
import { createSpace, USUAL_WAY, type Place, type Space } from "./space/engine";
import { nextOn } from "./nearest";
import { useRelations } from "./relations";
import { CORNERS, STAR_COLOURS, typeLabel, TypeMark } from "./types";

// Where the camera was left, and where each note stands, outlive the page.
let kept: { place: Place | null; universe: Universe | undefined } = { place: null, universe: undefined };

const short = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text);
const plain = (text: string) => text.replace(/`|\[\[|\]\]/g, "");
/** Most names over the stars at a time. */
const NAMES = 46;

const SVG = "http://www.w3.org/2000/svg";
/** A name over a star, with the mark of its type. Made by hand: they move with every picture, which React need not know of. */
function nameTag(title: string, type: NoteType | null): HTMLElement {
  const el = document.createElement("div");
  el.className = `mem-name ${type ? "" : "is-ghost"}`;
  if (type) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", `mem-mark is-${type}`);
    svg.setAttribute("viewBox", "-1.4 -1.4 2.8 2.8");
    const corners = CORNERS[type];
    const shape = document.createElementNS(SVG, corners ? "polygon" : "circle");
    if (corners) shape.setAttribute("points", corners.map((corner) => corner.join(",")).join(" "));
    else shape.setAttribute("r", "1.05");
    svg.append(shape);
    el.append(svg);
  }
  el.append(short(title, 38));
  return el;
}

interface Props { rows: MemoryRow[]; hits: Set<string> | null }

export function UniverseView({ rows, hits }: Props) {
  const relations = useRelations(rows);
  const { data, project, focus, selected, byId, links, missing, near } = relations;
  const { pointed, drift, rail, draft } = useMemory((s) => s);
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const names = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const halo = useRef<HTMLDivElement>(null);
  const space = useRef<Space | null>(null);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState(false);
  const [said, setSaid] = useState("");
  const [hint, setHint] = useState(() => !saved.get("memoryHint", false));
  /** What the columns on either side cover: no name is laid under them. */
  const cover = useRef<[number, number]>([0, 0]);
  const down = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  // Every note has its place, those a filter hides as well: filtering moves nothing.
  const universe = useMemo(() => {
    const notes: LayoutNote[] = (data?.notes ?? []).map((note) => ({ id: note.id, galaxy: note.project.toLowerCase(), links: links.get(note.id) ?? 0, reads: note.reads }));
    for (const [id, { from }] of missing) { const source = byId.get(from[0]!); if (source) notes.push({ id, galaxy: source.project.toLowerCase(), links: 0, ghost: true }); }
    const springs = relations.threads.map(({ from, to, dotted }) => ({ from, to, weak: dotted }));
    return (kept.universe = layout(notes, springs, kept.universe));
  }, [data]);

  const there = (id: string) => relations.there(id, 0.1);
  // What draws every picture reads the newest of these without being made anew.
  const now = useRef({ universe, there, near, hits, lead: null as string | null, pointed, selected, project, focus, byId, missing, links, hover });
  now.current = { universe, there, near, hits, lead: pointed ?? selected, pointed, selected, project, focus, byId, missing, links, hover };

  // ---------------- the names ----------------
  const tags = useRef(new Map<string, { el: HTMLElement; wide: number }>());
  const signs = useRef(new Map<string, HTMLButtonElement>());
  const onFrame = () => {
    const sky = space.current;
    const el = canvas.current;
    if (!sky || !el || !names.current) return;
    const { universe, there, near, hits, lead, pointed, selected, project, focus, byId, missing, links, hover } = now.current;
    const [wide, high] = [el.clientWidth, el.clientHeight];
    const taken: [number, number, number, number][] = [];
    const free = (box: [number, number, number, number]) => taken.every((one) => box[0] > one[2] || box[2] < one[0] || box[1] > one[3] || box[3] < one[1]);

    // A galaxy's name stands over it until the camera is inside.
    const largest = [...signs.current].sort(([a], [b]) => Number(b === project) - Number(a === project) || (universe.galaxies.get(b)?.notes ?? 0) - (universe.galaxies.get(a)?.notes ?? 0));
    for (const [key, sign] of largest) {
      const galaxy = universe.galaxies.get(key);
      const at = galaxy && sky.onScreen(galaxy.at);
      const size = at ? galaxy.r * at.scale : 0;
      const y = at ? Math.max(76, at.y - size * 0.62 - 26) : 0;
      const half = sign.offsetWidth / 2;
      const rect: [number, number, number, number] = at ? [at.x - half, y - 20, at.x + half, y + 20] : [0, 0, 0, 0];
      // Where two would lie on each other the larger galaxy keeps its name; nearer, there is room for both.
      const on = Boolean(at) && !focus && size < high * 0.62 && (project === null || key === project || size < high * 0.4) && at!.x > cover.current[0] && at!.x < wide - cover.current[1] && free(rect);
      sign.classList.toggle("on", on);
      if (!on) continue;
      sign.style.transform = `translate(${at!.x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
      taken.push(rect);
    }

    const around = lead ? near.get(lead) : undefined;
    const wanted: { id: string; rank: number; x: number; y: number }[] = [];
    for (const star of universe.stars.values()) {
      const bright = there(star.id);
      const main = star.id === lead || star.id === selected;
      if (bright < 0.5 && !main) continue;
      const at = sky.onScreen(star.at);
      if (!at || at.x < cover.current[0] || at.x > wide - cover.current[1] || at.y < 60 || at.y > high) continue;
      const close = around?.has(star.id);
      const hit = hits?.has(star.id);
      if (hits && !hit && !main) continue;
      const many = links.get(star.id) ?? 0;
      const note = byId.get(star.id);
      // How far apart neighbouring stars are on the screen decides whether there is room for names.
      const room = at.scale * 30;
      if (!main && !close && !hit && room < (note?.pinned || many >= 3 ? (project === null ? 30 : 12) : project === null ? 40 : 28)) continue;
      // The card beside a star says its name already.
      if (hover && star.id === pointed && star.id !== selected) continue;
      const rank = (main ? 1e6 : close ? 1e5 : hit ? 5e4 : 0) + (note?.pinned ? 40 : 0) + many * 8 + at.scale * 6 + (tags.current.get(star.id)?.el.classList.contains("on") ? 14 : 0);
      wanted.push({ id: star.id, rank, x: at.x, y: at.y + (main ? Math.max(13, star.r * at.scale * 1.32 + 7) + 14 : Math.max(3, star.r * at.scale) + 13) });
    }
    wanted.sort((a, b) => b.rank - a.rank);
    const on = new Set<string>();
    for (const { id, x, y, rank } of wanted) {
      if (on.size >= NAMES) break;
      let tag = tags.current.get(id);
      if (!tag) {
        const note = byId.get(id);
        const made = nameTag(note?.title ?? missing.get(id)?.name ?? id, note?.type ?? null);
        names.current.append(made);
        tag = { el: made, wide: made.offsetWidth };
        tags.current.set(id, tag);
      }
      const rect: [number, number, number, number] = [x - tag.wide / 2 - 4, y - 10, x + tag.wide / 2 + 4, y + 10];
      if (rank < 1e6 && !free(rect)) continue;
      taken.push(rect);
      on.add(id);
      tag.el.style.transform = `translate(${(x - tag.wide / 2).toFixed(1)}px, ${(y - 10).toFixed(1)}px)`;
      tag.el.classList.toggle("is-lead", rank >= 1e6);
      tag.el.classList.toggle("is-far", pointed !== null && rank < 1e5);
    }
    for (const [id, { el }] of tags.current) el.classList.toggle("on", on.has(id));

    // Rings around the open note and the one pointed at, and the card beside the latter.
    const circle = (what: HTMLElement | null, id: string | null) => {
      const star = id ? universe.stars.get(id) : undefined;
      const at = star && sky.onScreen(star.at);
      if (!what) return null;
      what.classList.toggle("on", Boolean(at));
      if (!at) return null;
      const r = Math.max(13, star.r * at.scale * 1.32 + 7);
      what.style.width = what.style.height = `${(r * 2).toFixed(1)}px`;
      what.style.transform = `translate(${(at.x - r).toFixed(1)}px, ${(at.y - r).toFixed(1)}px)`;
      return { ...at, r };
    };
    circle(ring.current, selected);
    const at = circle(halo.current, pointed !== selected ? pointed : null);
    if (card.current && at) {
      card.current.style.opacity = "1";
      const [w, h] = [card.current.offsetWidth, card.current.offsetHeight];
      const x = at.x + at.r + 14 + w > wide - 12 ? at.x - at.r - 14 - w : at.x + at.r + 14;
      card.current.style.transform = `translate(${x.toFixed(1)}px, ${Math.max(68, Math.min(high - h - 12, at.y - h / 2)).toFixed(1)}px)`;
    }
  };
  const frame = useRef(onFrame);
  frame.current = onFrame;

  // ---------------- the space itself ----------------
  useEffect(() => {
    const sky = createSpace(canvas.current!, { frame: () => frame.current(), lost: () => setFailed(true) });
    if (!sky) { setFailed(true); return; }
    space.current = sky;
    const watch = new ResizeObserver(() => sky.resize());
    watch.observe(box.current!);
    return () => { kept.place = sky.place(); watch.disconnect(); sky.stop(); space.current = null; for (const { el } of tags.current.values()) el.remove(); tags.current.clear(); };
  }, []);

  useEffect(() => {
    const sky = space.current;
    if (!sky) return;
    for (const { el } of tags.current.values()) el.remove();
    tags.current.clear();
    sky.show(universe, (id) => {
      const note = byId.get(id);
      return note ? { colour: STAR_COLOURS[note.type], kind: note.outdated ? "ember" : note.pinned ? "pinned" : "star" } : { colour: STAR_COLOURS.journal, kind: "ghost" };
    }, relations.threads);
  }, [universe]);

  const lead = pointed ?? selected;
  useEffect(() => {
    const sky = space.current;
    if (!sky) return;
    const around = lead ? near.get(lead) : undefined;
    const similar = new Set((data?.related ?? []).flatMap(({ from, to }) => (from === lead ? [to] : to === lead ? [from] : [])));
    // Pointing dims the rest for as long as it lasts; an open note only sets it back a little.
    const rest = pointed ? 0.32 : 0.55;
    const star = (id: string) => {
      if (id === lead) return 1.35;
      const is = there(id);
      if (is < 1) return is;
      if (hits && !hits.has(id)) return 0.1;
      return !lead || around?.has(id) ? 1.05 : similar.has(id) ? 0.8 : rest;
    };
    const live = new Set<string>();
    for (const note of rows) if (!hits || hits.has(note.id)) live.add(note.project.toLowerCase());
    sky.light({
      star,
      galaxy: (key) => (focus ? 0.16 : !live.has(key) ? 0.14 : lead ? 0.66 : 1),
      thread: ({ from, to, dotted }) => {
        const least = Math.min(star(from), star(to));
        if (least < 0.05) return { power: 0, lit: false };
        const lit = from === lead || to === lead;
        if (dotted) return { power: lit ? 0.7 : 0, lit };
        return { power: lit ? 1.15 : (lead ? 0.16 : 0.42) * Math.min(1, least), lit };
      },
    });
  }, [universe, rows, hits, lead, focus, project]);

  useEffect(() => { space.current?.drift(drift); }, [drift]);
  useEffect(() => { space.current?.hold(pointed !== null && hover); }, [pointed, hover]);

  // What lies over the picture on either side takes room from it.
  useEffect(() => {
    const measure = () => {
      const over = box.current?.getBoundingClientRect();
      const of = (name: string) => { const el = document.querySelector(name)?.getBoundingClientRect(); return el?.width ? el : null; };
      if (!over) return;
      const [a, b] = [of(".mem-rail"), of(".mem-panel")];
      // In a narrow window the open note covers most of it; then the middle stays the middle.
      const [l, r] = [a ? a.right - over.left : 0, b ? over.right - b.left : 0];
      const fits = over.width - l - r > 240;
      cover.current = [l, r];
      space.current?.covered(fits ? l : 0, fits ? r : 0);
      box.current!.style.setProperty("--middle", `${Math.round(over.width / 2 + (fits ? (l - r) / 2 : 0))}px`);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [rail, selected === null, draft === null, failed, universe.stars.size > 0]);

  // ---------------- where the camera goes ----------------
  const spots = (ids: Iterable<string>) => [...ids].flatMap((id) => { const star = universe.stars.get(id); return star ? [{ at: star.at, r: star.r + 20 }] : []; });
  /** Everything the filters leave, seen as a whole. */
  const overview = (): Place => {
    const sky = space.current!;
    if (focus) return sky.fit(spots([focus, ...rows.map((note) => note.id)]), sky.place().way);
    const galaxy = project === null ? undefined : universe.galaxies.get(project);
    if (galaxy) {
      // One galaxy is looked at from over its disc rather than along it.
      const up = galaxy.round ? USUAL_WAY : galaxy.axes[2];
      const way: Vec = [up[0] + USUAL_WAY[0] * 0.7, up[1] + USUAL_WAY[1] * 0.7, up[2] + USUAL_WAY[2] * 0.7];
      return sky.fit([{ at: galaxy.at, r: galaxy.r * 0.4 }, ...spots([...universe.stars.values()].filter((star) => star.galaxy === project).map((star) => star.id))], way);
    }
    return sky.fit([...universe.galaxies.values()].map((one) => ({ at: one.at, r: one.r * 0.92 })), USUAL_WAY);
  };
  const first = useRef(true);
  useEffect(() => {
    const sky = space.current;
    if (!sky || !universe.stars.size) return;
    if (first.current) {
      first.current = false;
      if (kept.place) return sky.fly(kept.place);
      const goal = overview();
      sky.fly({ ...goal, far: goal.far * 2.4, way: [goal.way[0] - 1.1, goal.way[1] * 0.5, goal.way[2]] });
      if (!selected) sky.fly(goal, 2200);
      return;
    }
    dismissHint();
    if (!selected || focus) sky.fly(overview(), 1300);
  }, [universe.stars.size > 0, project, focus]);
  const been = useRef<string | null>(null);
  useEffect(() => {
    const sky = space.current;
    const star = selected ? universe.stars.get(selected) : undefined;
    if (!sky || !star || been.current === selected) { if (!selected) been.current = null; return; }
    been.current = selected;
    if (focus) return;
    // Near enough to see its surface, and as far as it takes to see what it is linked with.
    const close = [...(near.get(star.id) ?? [])].map((id) => universe.stars.get(id)).filter((one) => one?.galaxy === star.galaxy);
    // Each is taken with its mirror image, so the open note itself stays in the middle.
    const { far } = sky.fit([{ at: star.at, r: star.r }, ...close.flatMap((one) => [one!.at, one!.at.map((to, i) => 2 * star.at[i]! - to) as Vec].map((at) => ({ at, r: 12 })))], sky.place().way);
    sky.fly({ at: star.at, far: Math.max(105, Math.min(340, far)) }, 1500);
    dismissHint();
  }, [selected, universe]);

  // ---------------- the pointer and the keys ----------------
  const starUnder = (event: { clientX: number; clientY: number }) => {
    const over = canvas.current!.getBoundingClientRect();
    return space.current?.starAt(event.clientX - over.left, event.clientY - over.top, (id) => there(id) >= 0.5 && (!hits || hits.has(id))) ?? null;
  };
  const onMove = (event: PointerEvent) => {
    if (down.current) {
      if (Math.hypot(event.clientX - down.current.x, event.clientY - down.current.y) > 4 && !down.current.moved) { down.current.moved = true; point(null); setHover(false); dismissHint(); }
      return;
    }
    const id = starUnder(event);
    point(id);
    setHover(id !== null);
  };
  const open = (id: string) => {
    const ghost = missing.get(id);
    if (ghost) newDraft({ title: ghost.name, project: byId.get(ghost.from[0]!)?.project ?? "" });
    else openNote(id);
  };
  const onUp = (event: PointerEvent) => {
    const was = down.current;
    down.current = null;
    if (!was || was.moved || event.button !== 0) return;
    const id = starUnder(event);
    if (id) open(id);
    else if (selected && !draft) closeNote();
  };
  const dismissHint = () => { if (hint) { setHint(false); saved.set("memoryHint", true); } };
  const fitAll = () => { memory.set({ project: null, focus: null }); requestAnimationFrame(() => space.current?.fly(overviewNow.current(), 1300)); };
  const overviewNow = useRef(overview);
  overviewNow.current = overview;

  /** From star to star with the arrows: the nearest one on that side of the screen. */
  const step = (x: number, y: number) => {
    const sky = space.current!;
    const el = canvas.current!;
    const from = lead ? universe.stars.get(lead) : undefined;
    const at = (from && sky.onScreen(from.at)) ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 };
    const best = nextOn(at, Boolean(from), [x, y], [...universe.stars.values()].flatMap((star) => {
      const seen = star.id === lead || there(star.id) < 0.5 || (hits && !hits.has(star.id)) ? null : sky.onScreen(star.at);
      return seen ? [{ id: star.id, x: seen.x, y: seen.y }] : [];
    }));
    if (!best) return;
    point(best);
    setSaid(relations.say(best));
    const seen = sky.onScreen(universe.stars.get(best)!.at);
    if (!seen || seen.x < 40 || seen.y < 70 || seen.x > el.clientWidth - 40 || seen.y > el.clientHeight - 40) sky.fly({ at: universe.stars.get(best)!.at }, 500);
  };
  const onKey = (event: KeyboardEvent) => {
    const way = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[event.key];
    if (way) { if (event.shiftKey) space.current?.turn(way[0] * 0.25, way[1] * -0.18); else step(...way); }
    else if (event.key === "Enter" && lead) open(lead);
    else if (event.key === "+" || event.key === "=") space.current?.zoom(0.75);
    else if (event.key === "-") space.current?.zoom(1.33);
    else if (event.key === "0") fitAll();
    else return;
    event.preventDefault();
  };

  const noteAt = pointed ? byId.get(pointed) : undefined;
  const ghostAt = pointed ? missing.get(pointed) : undefined;
  if (failed) return <div className="mem-space"><ListState full kind="error" title="The universe cannot be drawn here" text="It needs the computer's graphics card, which did not answer. The list shows the same notes." action={{ label: "Open the list", icon: "list", run: () => setTab("list") }} /></div>;
  return (
    <div className="mem-space" ref={box}>
      <canvas ref={canvas} tabIndex={0} role="application" aria-label={`${count(rows.length, "note")} as stars. The arrow keys go from star to star, Enter opens one, plus and minus zoom, Shift with an arrow turns. The list view has the same notes.`} className={pointed && hover ? "on-star" : ""}
        onPointerDown={(event) => { down.current = { x: event.clientX, y: event.clientY, moved: false }; }} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { down.current = null; }}
        onPointerLeave={() => { point(null); setHover(false); }} onWheel={dismissHint} onContextMenu={(event) => event.preventDefault()} onKeyDown={onKey}
        onDoubleClick={(event) => { const id = starUnder(event); if (id && byId.has(id)) memory.set({ focus: id }); }} />
      <div className="mem-over">
        <div ref={ring} className="mem-ring" />
        <div ref={halo} className="mem-ring is-soft" />
        <div ref={names} aria-hidden="true" />
        {[...universe.galaxies.values()].map((galaxy) => (
          <button key={galaxy.key} ref={(el) => { if (el) signs.current.set(galaxy.key, el); else signs.current.delete(galaxy.key); }} className={`mem-sign ${project === galaxy.key ? "is-here" : ""}`} tabIndex={-1} onClick={() => setProject(project === galaxy.key ? null : galaxy.key)}>
            <b>{projectLabel(data, galaxy.key)}</b><span>{count(galaxy.notes, "note")}</span>
          </button>
        ))}
        {hover && (noteAt || ghostAt) && pointed !== selected ? (
          <div className="mem-card" ref={card}>
            {noteAt ? (
              <>
                <span className="mem-card-kind"><TypeMark type={noteAt.type} />{typeLabel(noteAt.type)}<span className="faint truncate">{projectLabel(data, noteAt.project)}</span></span>
                <b>{noteAt.title}</b>
                <p>{short(plain(noteAt.summary), 180)}</p>
                <span className="faint">{[noteAt.pinned ? "Pinned" : "", noteAt.outdated ? "Outdated" : "", count(links.get(noteAt.id) ?? 0, "link"), noteAt.reads ? `read ${count(noteAt.reads, "time")}` : "not read yet"].filter(Boolean).join(" · ")}</span>
              </>
            ) : <><b>{ghostAt!.name}</b><p>{`Linked from ${count(ghostAt!.from.length, "note")}, but not written yet. Click to write it.`}</p></>}
          </div>
        ) : null}
      </div>
      <div className="mem-tools">
        <IconButton icon="plus" label="Closer (+)" onClick={() => space.current?.zoom(0.62)} />
        <IconButton icon="minus" label="Further away (-)" onClick={() => space.current?.zoom(1.6)} />
        <IconButton icon="fit" label="See everything (0)" onClick={fitAll} />
        <IconButton icon={drift ? "pause" : "play"} label={drift ? "Hold space still" : "Let space drift"} onClick={() => setDrift(!drift)} />
      </div>
      {hint && data?.notes.length ? <p className="mem-hint">Drag to look around, scroll to fly closer, click a star to read it</p> : null}
      <span className="sr-only" role="status">{said}</span>
    </div>
  );
}

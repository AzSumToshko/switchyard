// How a stack is put together, drawn: its services as cards in the order they come up in, lines
// from what is needed to what waits for it, the networks they are on and the data that hangs on
// them. Where everything stands is worked out in topology.ts; here it is drawn and moved about.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { openMenu } from "../../../components/overlay";
import { arrowSurface } from "../../../lib/keys";
import { useNow } from "../../../lib/store";
import { goTo, setTab, type JobRow, type StackGraph, type StackRow } from "../data";
import { plural, shortImage } from "../format";
import { HealthMark } from "../parts";
import { names, PortLinks, ServiceGlyph, Use, WHEN } from "./bits";
import { mainRow, serviceMenu, showPlace } from "./deeds";
import { chooseService, comingUp, met, serviceWords, setZoom, shortName, showNetworks, stacksUi, stateOf, troubled, useStacks, waitsFor, type Service } from "./model";
import { ServicePanel } from "./ServicePanel";
import { CARD, fitting, kin, layoutStack, outline } from "./topology";

/** Round the drawing: the outlines of networks and their names reach into it. */
const EDGE = 32;
const CHIPS = 28;
const [SMALLEST, LARGEST] = [0.4, 1.6];
/** What is drawn smaller than this cannot be read without coming closer: a large stack is moved about instead, until all of it is asked for. */
const READABLE = 0.76;
/** The outlines of networks that hold the same services lie inside one another. */
const PADS = [8, 13, 3];


interface Chip { key: string; icon: "disk" | "folder"; label: string; title: string; volume?: string; path?: string }
const chipsOf = (stack: string, service: Service): Chip[] => [
  ...service.volumes.map((volume) => ({ key: `v:${volume.name}:${volume.target}`, icon: "disk" as const, label: shortName(stack, volume.name), title: `Volume ${volume.name}\nat ${volume.target}${volume.writable ? "" : ", only to read"}`, volume: volume.name })),
  ...service.binds.map((bind) => ({ key: `b:${bind.source}:${bind.target}`, icon: "folder" as const, label: bind.source.split(/[\\/]/).filter(Boolean).at(-1) ?? bind.source, title: `${bind.source}\nat ${bind.target}${bind.writable ? "" : ", only to read"}`, path: bind.source })),
];

/** A name that is too long loses its middle: what tells "node-1" from "node-2" is at its end. */
const Name = ({ text }: { text: string }) => <strong className="name" title={text}>{text.length > 15 ? <><span className="truncate">{text.slice(0, -6)}</span><span>{text.slice(-6)}</span></> : text}</strong>;

interface CardProps { stack: StackRow; service: Service; x: number; y: number; look: "" | "lit" | "dim"; chosen: boolean; waiting: string; minute: number; light: (what: string) => void; pick: (id: string) => void }
const Card = memo(function Card({ stack, service, x, y, look, chosen, waiting, light, pick }: CardProps) {
  const state = stateOf(service);
  const live = state === "running" || state === "partial";
  const bad = troubled(service);
  const chips = chipsOf(stack.name, service);
  const health = service.rows.find((row) => row.health === "unhealthy") ?? service.rows.find((row) => row.health === "starting") ?? service.rows.find((row) => row.health);
  const up = service.rows.filter((row) => row.state === "running").length;
  const words = waiting || serviceWords(service);
  const menu = (anchor: HTMLElement) => openMenu(anchor, serviceMenu(stack, service), { start: true });
  const row = mainRow(service);
  return (
    <div className={`dk-node ${look}`} style={{ left: x, top: y }}>
      {service.rows.length > 1 || service.wanted > 1 ? <i className="under" /> : null}
      <div className={`dk-svc ${state} ${chosen ? "chosen" : ""} ${bad ? "bad" : ""} ${live ? "" : "off"}`} role="button" tabIndex={0} aria-pressed={chosen} aria-label={`${service.name}, ${words}`} data-service={service.name}
        onPointerEnter={() => light(`service:${service.name}`)} onPointerLeave={() => light("")} onFocus={(event) => { if (!event.currentTarget.matches(":focus-visible")) return; light(`service:${service.name}`); if (stacksUi.get().service[stack.name]) pick(service.name); }} onBlur={() => light("")}
        onClick={() => pick(service.name)} onDoubleClick={() => { if (row) goTo("container", row.id); }} onContextMenu={(event) => { event.preventDefault(); menu(event.currentTarget); }}
        onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(service.name); } if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); menu(event.currentTarget); } }}>
        <span className="top"><ServiceGlyph service={service} /><Name text={service.name} />{health ? <HealthMark health={health.health} /> : null}{service.rows.length > 1 || service.wanted > 1 ? <span className="times num" title={`${up} of ${Math.max(service.wanted, service.rows.length)} running`}>{up}/{Math.max(service.wanted, service.rows.length)}</span> : null}</span>
        <span className="image truncate" title={service.image}>{service.image ? shortImage(service.image) : "Image not known"}</span>
        <span className="foot">{live && !waiting && !bad ? <Use rows={service.rows} /> : <span className={`truncate ${bad ? "bad-text" : ""}`} title={words}>{words}</span>}{live ? <PortLinks ports={service.ports} most={1} live still /> : null}</span>
      </div>
      {chips.length ? (
        <div className="chips">
          {chips.slice(0, chips.length > 2 ? 1 : 2).map((chip) => (
            <button key={chip.key} tabIndex={-1} title={chip.title} onClick={() => (chip.volume ? goTo("volume", chip.volume) : showPlace(chip.path!))} onPointerEnter={() => light(chip.volume ? `volume:${chip.volume}` : `service:${service.name}`)} onPointerLeave={() => light("")}><Icon name={chip.icon} size={12} /><span className="truncate">{chip.label}</span></button>
          ))}
          {chips.length > 2 ? <button tabIndex={-1} className="more" title={chips.slice(1).map((chip) => chip.title).join("\n\n")} onClick={() => pick(service.name)}>+{chips.length - 1}</button> : null}
        </div>
      ) : null}
    </div>
  );
});

/** In words what is lit, for whoever does not see it. */
function Said({ stack, graph, services, by, lit, coming }: { stack: StackRow; graph: StackGraph | undefined; services: Service[]; by: ReadonlyMap<string, Service>; lit: string; coming: ReadonlySet<string> }) {
  const [kind, id] = [lit.slice(0, lit.indexOf(":")), lit.slice(lit.indexOf(":") + 1)];
  if (kind === "service" && by.has(id)) {
    const needs = by.get(id)!.needs.map((need) => (need.when === "started" ? need.id : `${need.id} (${WHEN[need.when]})`));
    const waiting = services.filter((one) => one.needs.some((need) => need.id === id)).map((one) => one.name);
    return <span className="truncate"><strong>{id}</strong> {needs.length ? `needs ${names(needs, 4)}` : "needs nothing else"}{waiting.length ? `; ${names(waiting, 4)} ${waiting.length === 1 ? "needs" : "need"} it` : ""}</span>;
  }
  if (kind === "volume") return <span className="truncate">Volume <strong>{shortName(stack.name, id)}</strong> is used by {names(services.filter((one) => one.volumes.some((volume) => volume.name === id)).map((one) => one.name), 5)}</span>;
  if (kind === "network") return <span className="truncate">On <strong>{shortName(stack.name, id)}</strong>: {names(services.filter((one) => one.networks.includes(id)).map((one) => one.name), 6)}</span>;
  if (coming.size) {
    // Told by what is waited for: one slow database holds up many.
    const held = new Map<string, string[]>();
    for (const one of services) for (const need of coming.has(one.name) ? waitsFor(one, by) : []) { const what = need.when === "started" ? need.id : `${need.id} to be ${WHEN[need.when]}`; held.set(what, [...(held.get(what) ?? []), one.name]); }
    const told = [...held].sort((a, b) => b[1].length - a[1].length).slice(0, 2).map(([what, who]) => `${names(who)} ${who.length === 1 ? "waits" : "wait"} for ${what}`);
    if (told.length) return <span className="truncate" role="status">{told.join("; ")}</span>;
  }
  // The head says it when the file is gone; here only when compose does not take the file.
  if (graph?.from === "labels" && graph.problem && !stack.fileMissing) return <span className="truncate dk-st-as" title={graph.problem}><Icon name="alert" size={14} />Compose does not take the file, so this is how its containers were made. <button className="quiet small" onClick={() => setTab("stack", "compose")}>See the file</button></span>;
  const volumes = new Set(services.flatMap((one) => one.volumes.map((volume) => volume.name))).size;
  const networks = new Set(services.flatMap((one) => one.networks)).size;
  return <span className="truncate num">{[plural(services.length, "service"), networks && plural(networks, "network"), volumes && plural(volumes, "volume")].filter(Boolean).join(", ")}</span>;
}

export function Topology({ stack, graph, services, job }: { stack: StackRow; graph: StackGraph | undefined; services: Service[]; job: JobRow | undefined }) {
  const surface = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  /** What it is laid out for. A line more in the head, or a job's output, must not turn the whole picture round: only the window's own height counts. */
  const [plan, setPlan] = useState({ ...room, window: 0 });
  const [lit, setLit] = useState("");
  const chosen = useStacks((state) => state.service[stack.name] ?? "");
  const zoom = useStacks((state) => state.zoom[stack.name]);
  const wish = useStacks((state) => state.networks);
  const minute = useNow(60_000);
  const by = useMemo(() => new Map(services.map((service) => [service.name, service])), [services]);
  const coming = useMemo(() => comingUp(job, stack.name, services), [job?.state, job?.title, stack.name, services]);

  useLayoutEffect(() => {
    const el = surface.current!;
    const measure = () => {
      const now = { width: el.clientWidth, height: el.clientHeight };
      setRoom((was) => (was.width === now.width && was.height === now.height ? was : now));
      setPlan((was) => (Math.abs(was.width - now.width) < 24 && Math.abs(was.window - window.innerHeight) < 60 ? was : { ...now, window: window.innerHeight }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Laid out again only when who needs whom changes, not with every figure.
  const shape = JSON.stringify(services.map((service) => [service.name, service.needs, chipsOf(stack.name, service).length > 0]));
  const nodes = useMemo(() => services.map((service) => ({ id: service.name, needs: service.needs, height: CARD.height + (chipsOf(stack.name, service).length ? CHIPS : 0) })), [shape]);
  const layout = useMemo(() => (plan.width ? layoutStack(nodes, { width: Math.max(120, plan.width - 2 * EDGE), height: Math.max(120, plan.height - 2 * EDGE) }) : null), [nodes, plan]);
  const whole = layout ? Math.max(SMALLEST, fitting(layout, { width: room.width - 2 * EDGE, height: room.height - 2 * EDGE })) : 1;
  const scale = zoom || (zoom === 0 ? whole : Math.max(READABLE, whole));

  const members = useMemo(() => {
    const all = [...new Set(services.flatMap((service) => service.networks))].sort((a, b) => services.filter((one) => one.networks.includes(b)).length - services.filter((one) => one.networks.includes(a)).length || a.localeCompare(b));
    return all.map((name) => ({ name, about: graph?.networks.find((network) => network.name === name), ids: new Set(services.filter((service) => service.networks.includes(name)).map((service) => service.name)) }));
  }, [services, graph]);
  const networks = wish ?? members.length > 1;
  const rings = useMemo(() => (layout && networks ? members.map((member, index) => ({ ...member, ...outline(layout, member.ids, PADS[index % PADS.length]!) })) : []), [layout, networks, members]);

  // Leaving one card for the next must not flash the whole picture bright in between.
  const dark = useRef<ReturnType<typeof setTimeout>>(undefined);
  const light = useCallback((what: string) => { clearTimeout(dark.current); if (what) setLit(what); else dark.current = setTimeout(() => setLit(""), 70); }, []);
  useEffect(() => () => clearTimeout(dark.current), []);
  const pick = useCallback((id: string) => chooseService(stack.name, id), [stack.name]);
  const shownLit = lit || (chosen && by.has(chosen) ? `service:${chosen}` : "");
  const on = useMemo(() => {
    const id = shownLit.slice(shownLit.indexOf(":") + 1);
    if (shownLit.startsWith("service:")) return kin(nodes, id);
    if (shownLit.startsWith("volume:")) return new Set(services.filter((one) => one.volumes.some((volume) => volume.name === id)).map((one) => one.name));
    if (shownLit.startsWith("network:")) return new Set(services.filter((one) => one.networks.includes(id)).map((one) => one.name));
    return null;
  }, [shownLit, nodes, services]);
  /** Lines are lit only for a service: a shared volume or network is not a tie between two. */
  const ties = shownLit.startsWith("service:") ? on : null;

  // ---------------- moving about ----------------
  /** The point that stays where it is while the drawing grows or shrinks: on the drawing, and in the window. */
  const anchor = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const now = useRef(scale);
  now.current = scale;
  const zoomTo = useCallback((next: number, at?: { clientX: number; clientY: number }) => {
    const el = surface.current!;
    const board = el.querySelector<HTMLElement>(".dk-board")!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const [left, top] = at ? [at.clientX - box.left, at.clientY - box.top] : [box.width / 2, box.height / 2];
    anchor.current = { x: (box.left + left - board.left) / now.current, y: (box.top + top - board.top) / now.current, left, top };
    setZoom(stack.name, next && Math.round(Math.max(SMALLEST, Math.min(LARGEST, next)) * 100) / 100);
  }, [stack.name]);
  useLayoutEffect(() => {
    const el = surface.current!;
    const board = el.querySelector<HTMLElement>(".dk-board");
    const keep = anchor.current;
    anchor.current = null;
    if (!keep || !board) return;
    const [at, box] = [board.getBoundingClientRect(), el.getBoundingClientRect()];
    el.scrollLeft += at.left + keep.x * scale - (box.left + keep.left);
    el.scrollTop += at.top + keep.y * scale - (box.top + keep.top);
  }, [scale]);

  useEffect(() => {
    const el = surface.current!;
    const stop = arrowSurface(el, ".dk-svc");
    const onWheel = (event: WheelEvent) => { if (!event.ctrlKey) return; event.preventDefault(); zoomTo(now.current * (event.deltaY < 0 ? 1.1 : 1 / 1.1), event); };
    let drag: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
    const onDown = (event: PointerEvent) => {
      if ((event.button !== 0 && event.button !== 1) || (event.button === 0 && (event.target as Element).closest(".dk-svc, button"))) return;
      if (event.button === 1) event.preventDefault();
      drag = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
      el.setPointerCapture(event.pointerId);
    };
    const onMove = (event: PointerEvent) => {
      if (!drag) return;
      if (!drag.moved && Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) > 4) { drag.moved = true; el.classList.add("dragging"); }
      el.scrollLeft = drag.left - (event.clientX - drag.x);
      el.scrollTop = drag.top - (event.clientY - drag.y);
    };
    // A click on the empty ground lets go of the chosen service.
    const onUp = () => { if (drag && !drag.moved) chooseService(stack.name, ""); drag = null; el.classList.remove("dragging"); };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    return () => { stop(); el.removeEventListener("wheel", onWheel); el.removeEventListener("pointerdown", onDown); el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerup", onUp); el.removeEventListener("pointercancel", onUp); };
  }, [stack.name, zoomTo]);

  const picked = by.get(chosen);
  // The panel lies over the drawing, which makes room for it, but not at once: the card would move
  // away between the two clicks of a double click.
  const [aside, setAside] = useState(Boolean(picked));
  useEffect(() => { if (!picked) { setAside(false); return; } const timer = setTimeout(() => setAside(true), 320); return () => clearTimeout(timer); }, [Boolean(picked)]);
  useEffect(() => {
    if (!aside || !picked) return;
    const show = () => surface.current?.querySelector<HTMLElement>(`[data-service="${CSS.escape(picked.name)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    show();
    // Once more when the room beside the drawing has grown to its size (docker-stacks.css): only then can it be scrolled that far.
    const timer = setTimeout(show, 200);
    return () => clearTimeout(timer);
  }, [aside, picked?.name]);
  const close = () => { chooseService(stack.name, ""); surface.current?.querySelector<HTMLElement>(`[data-service="${CSS.escape(chosen)}"]`)?.focus({ preventScroll: true }); };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && picked) { event.stopPropagation(); close(); return; }
    if (event.ctrlKey || event.altKey || event.metaKey || (event.target as HTMLElement).matches("input, textarea")) return;
    if (event.key === "+" || event.key === "=") zoomTo(scale * 1.15);
    else if (event.key === "-") zoomTo(scale / 1.15);
    else if (event.key === "0") zoomTo(0);
    else return;
    event.preventDefault();
  };

  const waiting = (service: Service): string => { if (!coming.has(service.name)) return ""; const wait = waitsFor(service, by); return wait.length ? `Waits for ${names(wait.map((need) => need.id), 2)}` : ""; };
  const look = (id: string): CardProps["look"] => (!on ? "" : on.has(id) ? "lit" : lit ? "dim" : "");

  return (
    <div className="dk-topo" onKeyDown={onKeyDown}>
      <div className="dk-st-bar">
        <Said stack={stack} graph={graph} services={services} by={by} lit={lit} coming={coming} />
        <span className="grow" />
        {members.length ? <button className={`quiet small ${networks ? "on" : ""}`} aria-pressed={networks} title="Draw a line round the services of each network" onClick={() => showNetworks(!networks)}><Icon name="network" size={14} />Networks</button> : null}
        <span className="dk-st-zoom" role="group" aria-label="Size">
          <IconButton icon="minus" label="Smaller (Ctrl and the wheel, or -)" className="quiet small" onClick={() => zoomTo(scale / 1.15)} />
          <button className="quiet small num" title="Show at full size" onClick={() => zoomTo(1)}>{Math.round(scale * 100)}%</button>
          <IconButton icon="plus" label="Larger (Ctrl and the wheel, or +)" className="quiet small" onClick={() => zoomTo(scale * 1.15)} />
          <button className={`quiet small ${scale === whole ? "on" : ""}`} aria-pressed={scale === whole} title="Make all of it fit, and keep it so (0)" onClick={() => zoomTo(0)}><Icon name="fit" size={14} />Fit</button>
        </span>
      </div>
      <div className="dk-topo-room">
        <div className={`dk-topo-surface ${lit ? "has-lit" : ""} ${aside ? "has-panel" : ""}`} ref={surface} role="group" aria-label={`The services of ${stack.name} and what they need`}>
          <div className="dk-topo-inner">
            {layout ? (
              <div className="dk-board" style={{ width: layout.width, height: layout.height, zoom: scale }}>
                <svg width={layout.width} height={layout.height} aria-hidden="true">
                  <defs>{rings.map((ring, index) => (
                    // Only what of a line lies outside of every shape is drawn: the shapes become one.
                    <mask key={ring.name} id={`dk-ring-${index}`} maskUnits="userSpaceOnUse" x={-60} y={-60} width={layout.width + 120} height={layout.height + 120}><rect x={-60} y={-60} width={layout.width + 120} height={layout.height + 120} fill="#fff" />{ring.shapes.map((shape, at) => <path key={at} d={shape} fill="#000" />)}</mask>
                  ))}</defs>
                  {rings.map((ring, index) => (
                    <g key={ring.name} className={`dk-ring ${shownLit === `network:${ring.name}` ? "lit" : ""}`}>
                      <g className="ground">{ring.shapes.map((shape, at) => <path key={at} d={shape} />)}</g>
                      <g className="line" mask={`url(#dk-ring-${index})`}>{ring.shapes.map((shape, at) => <path key={at} d={shape} />)}</g>
                    </g>
                  ))}
                  {[...layout.edges].map((edge) => ({ edge, bright: Boolean(ties?.has(edge.from) && ties.has(edge.to)) })).sort((a, b) => Number(a.bright) - Number(b.bright)).map(({ edge, bright }) => {
                    const target = by.get(edge.to);
                    const wait = target && coming.has(edge.to) && !target.rows.some((row) => row.state === "running") && !met(by.get(edge.from), edge.when);
                    return <g key={`${edge.from}|${edge.to}`} className={`dk-edge ${bright ? "lit" : ""} ${edge.back ? "back" : ""}`}><path d={edge.path} />{wait ? <path className="pulse" d={edge.path} pathLength={100} /> : null}</g>;
                  })}
                  {layout.heads.map((head) => <path key={`${head.id}${head.turn}`} className={`dk-head ${ties?.has(head.id) && head.from.some((id) => ties.has(id)) ? "lit" : ""}`} d="M0 0L-7 -4V4z" transform={`translate(${head.x} ${head.y}) rotate(${head.turn})`} />)}
                </svg>
                {rings.flatMap((ring) => ring.names.map((at, index) => <button key={`${ring.name}${index}`} className="dk-ring-name" tabIndex={-1} style={{ left: at.x, top: at.y }} title={`Network ${ring.name}${ring.about?.internal ? "\nNothing on it reaches the outside" : ""}${ring.about?.external ? "\nMade outside of this stack" : ""}`} onPointerEnter={() => light(`network:${ring.name}`)} onPointerLeave={() => light("")}>{`${shortName(stack.name, ring.name)}${ring.about?.internal ? ", internal" : ring.about?.external ? ", from outside" : ""}`}</button>))}
                {layout.tags.map((tag) => { const done = coming.size > 0 && met(by.get(tag.from), tag.when); return <span key={`${tag.from}${tag.when}`} className={`dk-edge-word ${ties?.has(tag.from) && tag.to.some((id) => ties.has(id)) ? "lit" : ""} ${done ? "met" : ""}`} style={{ left: tag.x, top: tag.y }} title={`${names(tag.to, 6)} ${tag.to.length === 1 ? "waits" : "wait"} until ${tag.from} ${tag.when === "healthy" ? "is healthy" : "has finished"}`}>{done ? <Icon name="check" size={12} /> : null}{WHEN[tag.when]}</span>; })}
                {services.map((service) => { const box = layout.boxes.get(service.name); return box ? <Card key={service.name} stack={stack} service={service} x={box.x} y={box.y} look={look(service.name)} chosen={service.name === chosen} waiting={waiting(service)} minute={minute} light={light} pick={pick} /> : null; })}
              </div>
            ) : null}
          </div>
        </div>
        {picked ? <ServicePanel key={picked.name} stack={stack} service={picked} by={by} pick={pick} close={close} /> : null}
      </div>
    </div>
  );
}

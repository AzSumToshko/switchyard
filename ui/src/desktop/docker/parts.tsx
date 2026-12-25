// The pieces every part of the Docker page is made of: how a container's state looks, the small
// charts, ports, the bar over a list, the panel beside it, and what is ticked in a list.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKey, type MouseEvent, type ReactNode } from "react";
import { IconButton, Tabs, type TabItem } from "../../components/basics";
import { Icon, type IconName } from "../../components/icons";
import { attempt, copyText } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { saved } from "../../lib/storage";
import { setPicked, setQuery, useDocker, useHistory, type ContainerRow, type Health, type Point, type PortRow, type ViewName } from "./data";
import { memory, portUrl, stateText } from "./format";

// ---------------- state ----------------

const GLYPHS: Record<ContainerRow["state"], IconName> = { running: "playCircle", paused: "pauseCircle", restarting: "refresh", exited: "stop", created: "circle", dead: "xCircle", removing: "trash" };

/** A container's state as a shape and a colour: neither says it alone. */
export function StateGlyph({ row }: { row: ContainerRow }) {
  if (row.doing) return <span className="dk-state busy" title={stateText(row)}><span className="spinner" /></span>;
  const bad = row.state === "dead" || (row.state === "exited" && Boolean(row.problem));
  return <span className={`dk-state ${row.state}${bad ? " bad" : ""}`} title={stateText(row)} key={row.state}><Icon name={GLYPHS[row.state]} /></span>;
}

export function HealthMark({ health }: { health: Health | null }) {
  if (!health) return null;
  if (health === "starting") return <span className="dk-health starting" title="Its health is being checked"><span className="spinner" /></span>;
  return <span className={`dk-health ${health}`} title={health === "healthy" ? "Healthy" : "Unhealthy: its health check fails"}><Icon name={health === "healthy" ? "check" : "alert"} size={14} /></span>;
}

// ---------------- charts ----------------

const WIDTH = 56;
const HEIGHT = 20;

/**
 * The last minute of one figure as a line. A new reading comes in at the right edge and the line
 * slides one step to make room, so it moves like something that is going on, not in jumps.
 */
export function Sparkline({ points, value, top, tone = "" }: { points: Point[]; value: (point: Point) => number; /** What the full height stands for, at least. */ top: number; tone?: "" | "warn" }) {
  const shown = points.slice(-31);
  if (shown.length < 2) return <svg className="dk-spark" width={WIDTH} height={HEIGHT} aria-hidden="true"><path className="base" d={`M0 ${HEIGHT - 1.5}H${WIDTH}`} /></svg>;
  const step = WIDTH / 29;
  const most = Math.max(top, ...shown.map(value));
  const line = shown.map((point, index) => `${index ? "L" : "M"}${(WIDTH + step - (shown.length - 1 - index) * step).toFixed(1)} ${(HEIGHT - 1.5 - (value(point) / most) * (HEIGHT - 4)).toFixed(1)}`).join("");
  return (
    <svg className={`dk-spark ${tone}`} width={WIDTH} height={HEIGHT} aria-hidden="true">
      <path className="base" d={`M0 ${HEIGHT - 1.5}H${WIDTH}`} />
      <g key={shown.at(-1)!.at} style={{ "--step": `${-step}px` } as React.CSSProperties}><path className="trace" d={line} /></g>
    </svg>
  );
}

/** One figure of a running container with its line; redrawn by itself, once a second. */
export function Metric({ id, kind }: { id: string; kind: "cpu" | "mem" }) {
  const points = useHistory(id);
  const last = points.at(-1);
  if (!last) return <span className="dk-metric faint">–</span>;
  if (kind === "cpu") return <span className="dk-metric" title={`${last.cpu.toFixed(1)}% of one processor`}><span className="num">{last.cpu >= 100 ? Math.round(last.cpu) : last.cpu.toFixed(1)}%</span><Sparkline points={points} value={(point) => point.cpu} top={10} tone={last.cpu > 90 ? "warn" : ""} /></span>;
  const share = last.limit ? last.mem / last.limit : 0;
  return <span className="dk-metric" title={`${memory(last.mem)} of ${memory(last.limit)}`}><span className="num">{memory(last.mem)}</span><span className={`dk-fill ${share > 0.9 ? "warn" : ""}`}><i style={{ width: `${Math.max(2, Math.min(100, share * 100))}%` }} /></span></span>;
}

// ---------------- ports and links ----------------

/** Opens a web address in the user's browser. */
export const openLink = (url: string): void => void attempt(async () => { if (inApp) await bridge.invoke("open_link", { url }); else window.open(url, "_blank", "noopener,noreferrer"); });

export function Ports({ ports, most = 2 }: { ports: PortRow[]; most?: number }) {
  const published = ports.filter((port) => port.host !== null);
  if (!published.length) return <span className="faint">{ports.length ? "Not published" : "–"}</span>;
  return (
    <span className="dk-ports">
      {published.slice(0, most).map((port) => {
        const url = portUrl(port);
        const text = `${port.host}:${port.container}${port.proto === "tcp" ? "" : `/${port.proto}`}`;
        return url
          ? <button key={text} className="dk-port" title={`Open ${url}`} onClick={(event) => { event.stopPropagation(); openLink(url); }}>{text}</button>
          : <span key={text} className="dk-port plain" title="Not a port a browser can open">{text}</span>;
      })}
      {published.length > most ? <span className="faint" title={published.slice(most).map((port) => `${port.host}:${port.container}`).join("\n")}>+{published.length - most}</span> : null}
    </span>
  );
}

/** A text that is copied when clicked: an id, a path, an address. */
export function Copy({ text, shown, what, mono = true }: { text: string; shown?: string; /** "Path copied" */ what?: string; mono?: boolean }) {
  return <button className={`dk-copy ${mono ? "mono" : ""}`} title={`${text}\nClick to copy`} onClick={(event) => { event.stopPropagation(); void copyText(text, what); }}><span className="truncate">{shown ?? text}</span><Icon name="copy" size={14} /></button>;
}

// ---------------- the bar over a list ----------------

/** The search of one page. "/" puts the cursor in it (DockerPage). */
export function Search({ view, placeholder }: { view: ViewName; placeholder: string }) {
  const query = useDocker((state) => state.query[view] ?? "");
  return (
    <div className="dk-search">
      <Icon name="search" />
      <input type="text" data-docker-search value={query} placeholder={placeholder} aria-label={placeholder} spellCheck={false} onChange={(event) => setQuery(view, event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(view, ""); } }} />
      {query ? <IconButton icon="x" label="Clear the search" className="quiet small" onClick={() => setQuery(view, "")} /> : <kbd>/</kbd>}
    </div>
  );
}

/** What a list shows: filters at the left, and in their place, once rows are ticked, what can be done with those. */
export function Bar<T extends string>({ view, filters, filter, onFilter, search, bulk, children }: { view: ViewName; filters: TabItem<T>[]; filter: T; onFilter: (id: T) => void; search: string; /** Buttons for the ticked rows. */ bulk?: ReactNode; children?: ReactNode }) {
  const count = useDocker((state) => state.picked[view]?.length ?? 0);
  return (
    <div className="dk-bar">
      {count && bulk ? (
        <div className="dk-bulk" role="toolbar" aria-label="With the ticked rows">
          <strong className="num">{count} selected</strong>{bulk}
          <button className="quiet small" onClick={() => setPicked(view, [])}>Clear</button>
        </div>
      ) : filters.length ? <Tabs variant="filter" items={filters} value={filter} onChange={onFilter} label="Show" /> : null}
      <span className="grow" />
      {children}
      <Search view={view} placeholder={search} />
    </div>
  );
}

// ---------------- ticking rows ----------------

export interface Picking {
  has(id: string): boolean;
  /** Ticks or unticks one row; with Shift, everything from the last one to it. */
  toggle(id: string, range?: boolean): void;
  /** Ticks all of these, or unticks them when all are. */
  toggleAll(ids: string[]): void;
  of(ids: string[]): "all" | "some" | "none";
}

const anchors = new Map<ViewName, string>();
/** Which rows of a page are ticked. `visible` are the rows in their order: ticking a range follows it. */
export function usePicking(view: ViewName, visible: string[]): Picking {
  const picked = useDocker((state) => state.picked[view] ?? EMPTY);
  // What a filter hides or Docker no longer has is not ticked any more: nobody deletes what they cannot see.
  const gone = picked.some((id) => !visible.includes(id));
  useEffect(() => { if (gone) setPicked(view, picked.filter((id) => visible.includes(id))); }, [gone, view, picked, visible]);
  const set = new Set(picked);
  const of = (ids: string[]) => { const count = ids.filter((id) => set.has(id)).length; return !count ? "none" as const : count === ids.length ? "all" as const : "some" as const; };
  return {
    has: (id) => set.has(id), of,
    toggle(id, range) {
      const from = visible.indexOf(anchors.get(view) ?? "");
      const to = visible.indexOf(id);
      anchors.set(view, id);
      if (range && from >= 0 && to >= 0) setPicked(view, [...new Set([...picked, ...visible.slice(Math.min(from, to), Math.max(from, to) + 1)])]);
      else setPicked(view, set.has(id) ? picked.filter((other) => other !== id) : [...picked, id]);
    },
    toggleAll: (ids) => setPicked(view, of(ids) === "all" ? picked.filter((id) => !ids.includes(id)) : [...new Set([...picked, ...ids])]),
  };
}
const EMPTY: string[] = [];

export function Tick({ state, label, onChange }: { state: "all" | "some" | "none"; label: string; onChange: (range: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { box.current!.indeterminate = state === "some"; }, [state]);
  // The click tells of Shift, the change does not.
  return <span className="dk-tick" onClick={(event) => event.stopPropagation()}><input ref={box} type="checkbox" checked={state === "all"} aria-label={label} onClick={(event: MouseEvent) => onChange(event.shiftKey)} onChange={() => {}} /></span>;
}

/** The keys of a row in a list: Enter opens it, Space ticks it, Shift+Space ticks up to it. The arrows are the list's (arrowList). */
export const rowKeys = (open: () => void, pick?: (range: boolean) => void) => (event: ReactKey<HTMLElement>) => {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter") { event.preventDefault(); open(); }
  if (event.key === " " && pick) { event.preventDefault(); pick(event.shiftKey); }
};

// ---------------- the panel beside a list ----------------

const PANEL = "dockerPanel";
/**
 * What is known about one thing, beside the list it was chosen from. Its width is the user's; in
 * a narrow window it lies over the list (docker.css).
 */
export function Inspector({ children, label, close, large = false }: { children: ReactNode; label: string; close: () => void; /** It fills the page, over the list. */ large?: boolean }) {
  const box = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(() => saved.get(PANEL, 520));
  useLayoutEffect(() => { box.current!.style.setProperty("--dk-panel", `${width}px`); }, [width]);
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const from = event.clientX;
    const was = box.current!.offsetWidth;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    let next = was;
    const move = (moved: PointerEvent) => { next = Math.round(Math.max(420, Math.min((box.current!.parentElement?.offsetWidth ?? 1200) * 0.75, was + from - moved.clientX))); box.current!.style.setProperty("--dk-panel", `${next}px`); };
    const end = () => { handle.removeEventListener("pointermove", move); setWidth(next); saved.set(PANEL, next); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", end, { once: true });
  };
  return (
    <aside ref={box} className={`dk-panel ${large ? "large" : ""}`} aria-label={label} onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(); } }}>
      <div className="dk-grip" role="separator" aria-orientation="vertical" title="Drag to resize. Double-click to reset." onPointerDown={drag} onDoubleClick={() => { setWidth(520); saved.set(PANEL, 520); }} />
      {children}
    </aside>
  );
}

/** Its top: what it is, how it is doing, and what can be done with it. */
export function PanelHead({ glyph, title, sub, actions, close }: { glyph?: ReactNode; title: string; sub?: ReactNode; actions?: ReactNode; close: () => void }) {
  return (
    <header className="dk-panel-head">
      <div className="who">
        <h2 title={title}>{glyph}<span className="truncate">{title}</span></h2>
        {sub ? <div className="sub">{sub}</div> : null}
      </div>
      {actions}
      <IconButton icon="x" label="Close (Esc)" onClick={close} />
    </header>
  );
}

/** A titled group of facts. */
export function Section({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
  return <section className="dk-section"><header><h3>{title}</h3>{count !== undefined ? <span className="faint num">{count}</span> : null}<span className="grow" />{action}</header>{children}</section>;
}
/** A name and what it is, in a row; what is empty is left out. */
export function Facts({ rows }: { rows: ([string, ReactNode] | null | false | undefined | "")[] }) {
  const shown = rows.filter((row): row is [string, ReactNode] => Array.isArray(row) && row[1] !== "" && row[1] !== null && row[1] !== undefined);
  if (!shown.length) return null;
  return <dl className="dk-facts">{shown.map(([name, value]) => <div key={name}><dt>{name}</dt><dd className="selectable">{value}</dd></div>)}</dl>;
}

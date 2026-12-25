// Logs of any containers together: whose they are is ticked at the left, the lines are at the
// right (logs/LogView.tsx). What was ticked is remembered by name, so a container that was made
// anew is still among them, and a choice can be kept under a name of its own.
import { useEffect, useMemo, useRef, useState } from "react";
import { IconButton, Tabs } from "../../components/basics";
import { Icon } from "../../components/icons";
import { openDialog, openMenu, toast } from "../../components/overlay";
import { arrowList } from "../../lib/keys";
import { saved } from "../../lib/storage";
import { createStore, useStore } from "../../lib/store";
import { docker, setQuery, useDocker, type ContainerRow } from "./data";
import { plural, stateText } from "./format";
import { LogView } from "./logs/LogView";
import { Marker } from "./logs/Marker";
import { StateGlyph, Tick } from "./parts";

interface Kept { name: string; containers: string[] }
interface Sources {
  /** Names of the ticked containers. */
  picked: string[];
  running: boolean;
  folded: string[];
  sets: Kept[];
}
const sources = createStore<Sources>({ picked: [], running: true, folded: [], sets: [], ...saved.get("dockerLogSources", {}) });
sources.subscribe(() => saved.set("dockerLogSources", sources.get()));

/** Opens the Logs page with these containers ticked. */
export function showLogs(ids: string[]): void {
  sources.set({ picked: docker.get().containers.filter((row) => ids.includes(row.id)).map((row) => row.name) });
  docker.set({ view: "logs" });
}

const isLive = (row: ContainerRow) => row.state === "running" || row.state === "paused" || row.state === "restarting";
const pick = (names: string[]) => sources.set({ picked: names });
const same = (a: string[], b: string[]) => a.length === b.length && a.every((name) => b.includes(name));

function KeepDialog({ containers, suggested, close }: { containers: string[]; suggested: string; close: () => void }) {
  const { sets } = sources.get();
  return (
    <form onSubmit={(event) => { event.preventDefault(); const name = String(new FormData(event.currentTarget).get("name") ?? "").trim(); if (!name) return; sources.set({ sets: [...sets.filter((set) => set.name !== name), { name, containers }].sort((a, b) => a.name.localeCompare(b.name)) }); toast(`Kept as ${name}`); close(); }}>
      <div className="dialog-body"><h1 id="dialog-title">Keep this choice</h1><p className="muted">{plural(containers.length, "container")}: {containers.slice(0, 4).join(", ")}{containers.length > 4 ? ` and ${containers.length - 4} more` : ""}. A name that is taken is replaced.</p><input name="name" type="text" defaultValue={suggested} autoFocus maxLength={60} spellCheck={false} aria-label="Name" onFocus={(event) => event.target.select()} /></div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit">Keep</button></div>
    </form>
  );
}

function Source({ row, ticked, toggle }: { row: ContainerRow; ticked: boolean; toggle: () => void }) {
  const only = () => pick([row.name]);
  return (
    <div className={`dk-log-source ${ticked ? "ticked" : ""} ${isLive(row) ? "" : "off"}`} data-row role="treeitem" aria-level={2} aria-selected={ticked} aria-label={`${row.name}, ${stateText(row)}`} tabIndex={-1} title={`${row.name}\n${stateText(row)}`} onClick={toggle}
      onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === " ") { event.preventDefault(); toggle(); } if (event.key === "Enter") { event.preventDefault(); only(); } }}>
      <Tick state={ticked ? "all" : "none"} label={`Show ${row.name}`} onChange={toggle} />
      <Marker id={row.id} />
      <span className="truncate name">{row.stack && row.service ? row.name.replace(new RegExp(`^${row.stack.replace(/[^\w-]/g, "\\$&")}[-_]`), "") : row.name}</span>
      <button className="quiet small only" tabIndex={-1} title={`Only ${row.name} (Enter)`} onClick={(event) => { event.stopPropagation(); only(); }}>Only</button>
      <StateGlyph row={row} />
    </div>
  );
}

function SourceList({ containers, picked, close }: { containers: ContainerRow[]; picked: Set<string>; close: () => void }) {
  const { running, folded, sets } = useStore(sources, (state) => state);
  const query = useDocker((state) => state.query.logs ?? "");
  const list = useRef<HTMLDivElement>(null);
  const live = containers.filter(isLive);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: ContainerRow) => words.every((word) => `${row.name} ${row.service} ${row.stack} ${row.image}`.toLowerCase().includes(word));
  // One that is ticked is always there, running or not: nobody reads a log and cannot find whose it is.
  const shown = containers.filter((row) => matches(row) && (!running || isLive(row) || picked.has(row.name)));
  const groups = [...Map.groupBy(shown, (row) => row.stack)].sort(([a], [b]) => Number(a === "") - Number(b === "") || a.localeCompare(b));
  useEffect(() => arrowList(list.current!, "[data-row]"), []);
  // One row takes the Tab key: the first, until the arrows have been somewhere.
  useEffect(() => { const rows = list.current!.querySelectorAll<HTMLElement>("[data-row]"); if (![...rows].some((row) => row.tabIndex === 0) && rows[0]) rows[0].tabIndex = 0; });
  const toggle = (name: string) => pick(picked.has(name) ? sources.get().picked.filter((other) => other !== name) : [...sources.get().picked, name]);
  const chosen = containers.filter((row) => picked.has(row.name));
  const names = chosen.map((row) => row.name);
  const current = sets.find((set) => same(set.containers.filter((name) => containers.some((row) => row.name === name)), names) && names.length);
  const keep = () => openDialog((done) => <KeepDialog containers={names} suggested={current?.name ?? (new Set(chosen.map((row) => row.stack)).size === 1 ? chosen[0]!.stack || chosen[0]!.name : "")} close={done} />, "confirm");
  const forget = (anchor: HTMLElement) => openMenu(anchor, sets.map((set) => ({ label: set.name, icon: "trash", danger: true, run: () => sources.set((state) => ({ sets: state.sets.filter((other) => other.name !== set.name) })) })), { start: true });
  const menu = (anchor: HTMLElement) => openMenu(anchor, [
    ...sets.map((set) => ({ label: set.name, icon: set === current ? "checkCircle" as const : "circle" as const, hint: String(set.containers.length), run: () => pick(set.containers) })),
    "-", { label: "Forget one…", icon: "trash", run: () => forget(anchor) },
  ], { start: true });
  return (
    <>
      <div className="dk-log-sources-find">
        <Icon name="search" />
        <input type="text" value={query} placeholder="Containers" aria-label="Find containers" spellCheck={false} onChange={(event) => setQuery("logs", event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery("logs", ""); }
            if (event.key === "ArrowDown") { event.preventDefault(); list.current?.querySelector<HTMLElement>("[data-row]")?.focus(); }
            if (event.key === "Enter" && shown.length) { event.preventDefault(); pick(shown.map((row) => row.name)); }
          }} />
        {query ? <IconButton icon="x" label="Clear the search" className="quiet small" onClick={() => setQuery("logs", "")} /> : null}
        <IconButton icon="x" label="Close" className="quiet drawer-close" onClick={close} />
      </div>
      <div className="dk-log-sources-bar">
        <Tabs variant="filter" label="Which containers are listed" value={running ? "running" : "all"} onChange={(id) => sources.set({ running: id === "running" })} items={[{ id: "running", label: "Running", count: live.length }, { id: "all", label: "All", count: containers.length }]} />
        <span className="grow" />
        {sets.length ? <button className="quiet small" aria-haspopup="menu" title="Choices that were kept" onClick={(event) => menu(event.currentTarget)}><Icon name="pin" size={14} /><span className="truncate">{current ? current.name : "Kept"}</span></button> : null}
      </div>
      <div className="dk-log-sources-list" ref={list} role="tree" aria-label="Containers" aria-multiselectable="true" onFocus={(event) => { const to = event.target as HTMLElement; if (!to.matches("[data-row]")) return; for (const row of list.current!.querySelectorAll<HTMLElement>("[data-row]")) row.tabIndex = row === to ? 0 : -1; }}>
        {groups.map(([stack, rows]) => {
          const own = rows.map((row) => row.name);
          const count = own.filter((name) => picked.has(name)).length;
          const state = !count ? "none" as const : count === own.length ? "all" as const : "some" as const;
          const shut = folded.includes(stack) && !query;
          const fold = () => sources.set({ folded: shut ? folded.filter((other) => other !== stack) : [...folded, stack] });
          const all = () => pick(state === "all" ? sources.get().picked.filter((name) => !own.includes(name)) : [...new Set([...sources.get().picked, ...own])]);
          const title = stack || "Without a stack";
          return (
            <div key={stack} role="group">
              <div className={`dk-log-source-stack ${shut ? "shut" : ""}`} data-row role="treeitem" aria-level={1} aria-expanded={!shut} aria-label={`${title}, ${plural(rows.length, "container")}`} tabIndex={-1} title={title} onClick={fold}
                onKeyDown={(event) => { if (event.target !== event.currentTarget) return; if (event.key === " ") { event.preventDefault(); all(); } if (event.key === "Enter") { event.preventDefault(); pick(own); } if ((event.key === "ArrowLeft" && !shut) || (event.key === "ArrowRight" && shut)) { event.preventDefault(); fold(); } }}>
                <Tick state={state} label={`Show all of ${title}`} onChange={all} />
                <Icon name="chevronDown" size={14} />
                <strong className="truncate">{title}</strong>
                <button className="quiet small only" tabIndex={-1} title={`Only ${title} (Enter)`} onClick={(event) => { event.stopPropagation(); pick(own); }}>Only</button>
                <span className="count num">{count ? `${count}/${rows.length}` : rows.length}</span>
              </div>
              {shut ? null : rows.map((row) => <Source key={row.id} row={row} ticked={picked.has(row.name)} toggle={() => toggle(row.name)} />)}
            </div>
          );
        })}
        {shown.length ? null : <p className="nothing">{query ? "No container matches." : running ? "Nothing is running." : "There are no containers."}{query && running ? <button className="quiet small" onClick={() => sources.set({ running: false })}>Search in all</button> : null}</p>}
      </div>
      <div className="dk-log-sources-foot">
        <span className="num truncate">{chosen.length ? `${chosen.length} chosen` : "None chosen"}</span>
        <span className="grow" />
        <button className="quiet small" disabled={!chosen.length} onClick={() => pick([])}>Clear</button>
        <button className="quiet small" disabled={!chosen.length} title="Keeps this choice under a name" onClick={keep}><Icon name="pin" size={14} />Keep…</button>
      </div>
    </>
  );
}

export function LogsView() {
  const containers = useDocker((state) => state.containers);
  const names = useStore(sources, (state) => state.picked);
  const sets = useStore(sources, (state) => state.sets);
  const [drawer, setDrawer] = useState(false);
  const picked = useMemo(() => new Set(names), [names]);
  const chosen = useMemo(() => containers.filter((row) => picked.has(row.name)), [containers, picked]);
  // The list is read again with every change of a container; whose logs they are changes seldom.
  const key = chosen.map((row) => row.id).join();
  const ids = useMemo(() => (key ? key.split(",") : []), [key]);
  const named = useMemo(() => Object.fromEntries(chosen.map((row) => [row.id, { name: row.name, service: row.service }])), [chosen]);
  const stable = useRef(named);
  if (JSON.stringify(stable.current) !== JSON.stringify(named)) stable.current = named;
  const live = containers.filter(isLive);
  const stacks = [...Map.groupBy(live.filter((row) => row.stack), (row) => row.stack)].sort(([, a], [, b]) => b.length - a.length).slice(0, 4);
  const choose = <button className="dk-log-choose" aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Icon name="list" size={14} />{ids.length ? plural(ids.length, "container") : "Choose containers"}</button>;
  return (
    <div className="dk-logs-page">
      <aside className={`dk-log-sources ${drawer ? "shown" : ""}`} aria-label="Whose logs are shown" onKeyDown={(event) => { if (event.key === "Escape" && drawer && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); setDrawer(false); } }}>
        <SourceList containers={containers} picked={picked} close={() => setDrawer(false)} />
      </aside>
      {drawer ? <div className="dk-log-sources-veil" onClick={() => setDrawer(false)} /> : null}
      {ids.length ? <LogView ids={ids} names={stable.current} lead={choose} /> : (
        <div className="dk-logs-start">
          <Icon name="list" size={32} />
          <h2>Whose logs?</h2>
          <p>Tick containers in the list: their lines are shown together, in the order of time.</p>
          <div className="choices">
            {sets.slice(0, 4).map((set) => <button key={`set ${set.name}`} onClick={() => pick(set.containers)}><Icon name="pin" size={14} /><span className="truncate">{set.name}</span><span className="count num">{set.containers.length}</span></button>)}
            {stacks.map(([stack, rows]) => <button key={stack} onClick={() => pick(rows.map((row) => row.name))}><Icon name="versions" size={14} /><span className="truncate">{stack}</span><span className="count num">{rows.length}</span></button>)}
            {live.length ? <button onClick={() => pick(live.map((row) => row.name))}><Icon name="playCircle" size={14} />Everything that runs<span className="count num">{live.length}</span></button> : null}
            {choose}
          </div>
        </div>
      )}
    </div>
  );
}

// The Docker page: everything Docker Desktop's window is opened for. One head, one strip of
// parts, and under it the part that is open; each part is a file of its own beside this one. The
// daemon side is src/docker.
import { useEffect, useRef, type ReactNode } from "react";
import { ListState, StaleNote } from "../../components/basics";
import { dialogOpen, menuOpen } from "../../components/overlay";
import { BuildsView } from "./BuildsView";
import { ContainersView } from "./ContainersView";
import { closeRow, docker, refreshAll, setPicked, showView, useDocker, useDockerFeed, type ViewName } from "./data";
import { DiskView } from "./DiskView";
import { DesktopOffer, EngineButton, EngineState } from "./EngineState";
import { EventsView } from "./EventsView";
import { ImagesView } from "./ImagesView";
import { Jobs } from "./Jobs";
import { LogsView } from "./LogsView";
import { NetworksView } from "./NetworksView";
import { StacksView } from "./StacksView";
import { VolumesView } from "./VolumesView";

const VIEWS: { id: ViewName; label: string; key: string; view: () => ReactNode }[] = [
  { id: "containers", label: "Containers", key: "c", view: ContainersView }, { id: "stacks", label: "Stacks", key: "s", view: StacksView },
  { id: "logs", label: "Logs", key: "l", view: LogsView }, { id: "images", label: "Images", key: "i", view: ImagesView },
  { id: "volumes", label: "Volumes", key: "v", view: VolumesView }, { id: "networks", label: "Networks", key: "n", view: NetworksView },
  { id: "builds", label: "Builds", key: "b", view: BuildsView }, { id: "disk", label: "Disk use", key: "d", view: DiskView },
  { id: "events", label: "Events", key: "e", view: EventsView },
];

function Strip() {
  const view = useDocker((state) => state.view);
  const [containers, stacks, images, volumes, networks] = useDocker((state) => [state.containers.length, state.stacks.length, state.images.length, state.volumes.length, state.networks.length]) as [number, number, number, number, number];
  const counts: Partial<Record<ViewName, number>> = { containers, stacks, images, volumes, networks };
  const strip = useRef<HTMLDivElement>(null);
  // In a narrow window the strip scrolls: the part that is open is kept in sight.
  useEffect(() => { strip.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [view]);
  const move = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = (VIEWS.findIndex((entry) => entry.id === view) + step + VIEWS.length) % VIEWS.length;
    showView(VIEWS[at]!.id);
    strip.current?.querySelectorAll("button")[at]?.focus();
  };
  return (
    <div className="dk-strip" role="tablist" aria-label="Parts of Docker" ref={strip} onKeyDown={move}>
      {VIEWS.map(({ id, label, key }) => (
        <button key={id} role="tab" aria-selected={view === id} aria-controls="docker-part" tabIndex={view === id ? 0 : -1} className={view === id ? "on" : ""} title={`${label} (G, then ${key.toUpperCase()})`} onClick={() => showView(id)}>
          {label}{counts[id] ? <span className="count num">{counts[id]}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** The page's keys: "/" for the search, G and a letter for a part, Escape from the panel to the list to nothing. */
function useKeys(): void {
  useEffect(() => {
    let g = 0;
    const onKey = (event: KeyboardEvent) => {
      if (dialogOpen() || menuOpen() || event.defaultPrevented) return;
      const at = event.target as HTMLElement;
      const typing = at.matches?.("input:not([type=checkbox]), textarea, select, [contenteditable=true]") || Boolean(at.closest?.(".xterm, .cm-editor"));
      const state = docker.get();
      if (event.key === "Escape") {
        if (typing) { if (at.matches("[data-docker-search]")) at.blur(); return; }
        if (state.open[state.view]) { const id = state.open[state.view]!.id; closeRow(state.view); document.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus(); }
        else if (state.picked[state.view]?.length) setPicked(state.view, []);
        return;
      }
      if (typing) return;
      if (event.ctrlKey || event.metaKey) {
        if (event.key.toLowerCase() === "f") { const field = document.querySelector<HTMLInputElement>("[data-docker-search]"); if (field) { event.preventDefault(); field.focus(); field.select(); } }
        return;
      }
      if (event.altKey) return;
      if (event.key === "/") { event.preventDefault(); document.querySelector<HTMLInputElement>("[data-docker-search]")?.focus(); return; }
      if (Date.now() - g < 900) {
        const view = VIEWS.find((entry) => entry.key === event.key.toLowerCase());
        g = 0;
        if (view) { event.preventDefault(); showView(view.id); }
        return;
      }
      if (event.key.toLowerCase() === "g") g = Date.now();
      // From nowhere in particular, Down goes into the list.
      if (event.key === "ArrowDown" && (at === document.body || at.matches("[role=tab]"))) { const row = document.querySelector<HTMLElement>("[data-docker-list] [data-row]"); if (row) { event.preventDefault(); row.focus(); } }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

function Loading() {
  return <div className="dk-loading" role="status" aria-label="Reading Docker">{Array.from({ length: 9 }, (_, index) => <div key={index}><i style={{ width: 16 }} /><i style={{ width: `${18 + ((index * 37) % 14)}%` }} /><i style={{ width: `${10 + ((index * 23) % 9)}%` }} /><i style={{ width: "8%" }} /></div>)}</div>;
}

export function DockerPage() {
  useDockerFeed();
  useKeys();
  const view = useDocker((state) => state.view);
  const [loaded, error, readAt, engine] = [useDocker((state) => state.loaded), useDocker((state) => state.error), useDocker((state) => state.readAt), useDocker((state) => state.engine)];
  const Part = VIEWS.find((entry) => entry.id === view)?.view ?? ContainersView;
  return (
    <div className="docker">
      <header className="page-head"><h1>Docker</h1><span className="grow" /><EngineButton /></header>
      <Strip />
      <DesktopOffer />
      {error && readAt ? <StaleNote readAt={readAt} retry={refreshAll} /> : null}
      <div className="dk-part" id="docker-part" role="tabpanel" key={view} aria-label={VIEWS.find((entry) => entry.id === view)?.label}>
        {!loaded ? (error ? <ListState full kind="error" title="Docker could not be read" text="The service did not answer as expected." details={error} action={{ label: "Try again", icon: "refresh", run: refreshAll }} /> : <Loading />)
          : engine && engine.state !== "running" ? <EngineState engine={engine} /> : <Part />}
      </div>
      <Jobs />
    </div>
  );
}

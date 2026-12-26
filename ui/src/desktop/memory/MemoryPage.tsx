// The Memory page: what agents and you wrote down for later, as a graph, a
// universe or a list of linked notes, narrowed by project, type, tag or a search. The notes themselves are Markdown files the
// daemon keeps (src/memory.ts).
import { useEffect, useMemo } from "react";
import { IconButton, ListState, StaleNote, Tabs } from "../../components/basics";
import { Icon } from "../../components/icons";
import { dialogOpen, menuOpen, openMenu } from "../../components/overlay";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { MemoryFound, MemoryRow } from "../../lib/types";
import { useKeptScroll } from "../pages/kept-scroll";
import { openSettings } from "../settings/place";
import { openFolder } from "../state";
import { closeNote, count, degrees, filtered, loadMemory, memory, newDraft, openNote, projectLabel, search, setProject, setRail, setTab, showAll, trustNotes, useMemory, type Sort } from "./data";
import { openImport, openTrash } from "./dialogs";
import { GraphView } from "./GraphView";
import { NotePanel } from "./NotePanel";
import { Rail } from "./Rail";
import { TypeMark, typeLabel } from "./types";
import { UniverseView } from "./UniverseView";

function ListView({ rows }: { rows: MemoryRow[] }) {
  useNow(30_000);
  const { data, selected, sort, found } = useMemory((s) => s);
  const scroll = useKeptScroll("memory");
  const links = useMemo(() => degrees(data!), [data]);
  const sorted = useMemo(() => {
    if (found) { const seen = new Set(rows.map((note) => note.id)); return found.filter((note) => seen.has(note.id)); }
    const by: Record<Sort, (a: MemoryRow, b: MemoryRow) => number> = { updated: (a, b) => b.updated - a.updated, title: (a, b) => a.title.localeCompare(b.title), links: (a, b) => (links.get(b.id) ?? 0) - (links.get(a.id) ?? 0), reads: (a, b) => b.reads - a.reads };
    return [...rows].sort(by[sort]);
  }, [rows, found, sort, links]);
  // What is found stands in the order of the search; the columns cannot sort it.
  const head = (id: Sort, label: string, title: string) => (found
    ? <span>{label}</span>
    : <button className={sort === id ? "on" : ""} aria-pressed={sort === id} title={title} onClick={() => memory.set({ sort: id })}>{label}{sort === id ? <Icon name="chevronDown" size={12} /> : null}</button>);
  return (
    <div className="mem-list" ref={scroll}>
      <div className="mem-list-head">
        <span />{head("title", found ? "Best match first" : "Note", "Sort by title")}<span>Type</span><span>Project</span>{head("links", "Links", "Most linked first")}{head("reads", "Reads", "Most read by agents first")}{head("updated", "Changed", "Newest first")}
      </div>
      {sorted.map((note) => (
        <button key={note.id} className={`mem-row ${note.id === selected ? "on" : ""} ${note.outdated ? "is-old" : ""}`} aria-current={note.id === selected ? "true" : undefined} onClick={() => openNote(note.id)}>
          <TypeMark type={note.type} size={14} />
          <span className="mem-row-text"><span className="row"><b className="truncate">{note.title}</b>{note.pinned ? <span title="Pinned"><Icon name="pin" size={12} /></span> : null}{note.outdated ? <span className="kind">outdated</span> : null}</span>
            <span className="truncate faint">{((note as MemoryFound).snippet || note.summary).replace(/`|\[\[|\]\]/g, "")}</span></span>
          <span className="mem-cell">{typeLabel(note.type)}</span>
          <span className="mem-cell truncate">{projectLabel(data, note.project)}</span>
          <span className="mem-cell num">{links.get(note.id) || <span className="faint">0</span>}</span>
          <span className="mem-cell num">{note.reads || <span className="faint">0</span>}</span>
          <span className="mem-cell num">{formatAgo(note.updated)}</span>
        </button>
      ))}
    </div>
  );
}

export function MemoryPage() {
  const { data, error, tab, project, found, hidden, tag, show, focus, rail } = useMemory((s) => s);
  useEffect(() => { loadMemory(); }, []);
  useEffect(() => {
    // Escape goes back one step: the open note, the notes around one, the search, the project.
    const onKey = (event: KeyboardEvent) => {
      if (dialogOpen() || menuOpen()) return;
      const state = memory.get();
      if (event.key === "Escape" && !state.draft) {
        if (state.selected) closeNote();
        else if (state.focus) memory.set({ focus: null });
        else if (state.query) search("", 0);
        else if (state.project !== null) setProject(null);
      } else if (event.key === "f" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        setRail(true);
        requestAnimationFrame(() => document.getElementById("mem-search")?.focus());
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const rows = useMemo(() => filtered(memory.get()), [data, project, hidden, tag, show, focus]);
  const hits = useMemo(() => (found ? new Set(found.map((note) => note.id)) : null), [found]);
  const none = Boolean(data?.notes.length) && (!rows.length || (hits !== null && !rows.some((note) => hits.has(note.id))));

  const menu = (anchor: HTMLElement) => openMenu(anchor, [
    { label: "Import from Claude Code", icon: "download", run: openImport },
    { label: "Deleted notes", icon: "trash", run: openTrash },
    data ? { label: "Open the folder of notes", icon: "folder", run: () => void openFolder(data.dir) } : null,
    "-",
    { label: "Memory settings", icon: "sliders", run: () => openSettings("memory") },
  ]);
  const space = tab === "universe";
  const drawn = tab !== "list";
  const full = Boolean(data?.notes.length);
  const around = focus ? data?.notes.find((note) => note.id === focus) : undefined;
  const unknown = data ? data.notes.filter((note) => !note.signed).length : 0;
  return (
    <div className={`mem-page ${space ? "is-space" : tab === "graph" ? "is-graph" : ""}`}>
      {space ? <UniverseView rows={rows} hits={hits} /> : null}
      <header className="page-head mem-head">
        {full ? <IconButton icon="columns" label={rail ? "Hide the filters" : "Show the filters"} aria-pressed={rail} onClick={() => setRail(!rail)} /> : null}
        <h1>Memory</h1>
        <Tabs variant="navigation" label="How to show the notes" items={[{ id: "graph", label: "Graph" }, { id: "universe", label: "Universe" }, { id: "list", label: "List" }]} value={tab} onChange={setTab} />
        {around ? <span className="mem-around"><span className="truncate">{`Around "${around.title}"`}</span><IconButton icon="x" label="Show everything again" onClick={() => memory.set({ focus: null })} /></span> : null}
        <span className="grow" />
        <button className="primary" disabled={!data} onClick={() => newDraft()}><Icon name="plus" />New note</button>
        <IconButton icon="more" label="More" onClick={(event) => menu(event.currentTarget)} />
      </header>
      {data && !data.on ? <div className="banner info"><Icon name="alert" /><span className="grow">Memory is switched off: agents are not given these notes and do not add to them.</span><button className="small" onClick={() => openSettings("memory")}>Open settings</button></div> : null}
      {unknown ? <div className="banner info"><Icon name="alert" /><span className="grow">{`${count(unknown, "note")} ${unknown === 1 ? "was" : "were"} changed outside Switchyard, or the memory lost its record of who wrote ${unknown === 1 ? "it" : "them"}. Agents read ${unknown === 1 ? "it" : "them"} as data, and leave alone those that were yours.`}</span><button className="small" onClick={() => trustNotes(unknown)}>Trust them again</button></div> : null}
      <div className="mem-layout">
        {full && rail ? <Rail rows={rows} /> : null}
        <div className="mem-main">
          {error && data ? <div className="mem-note"><StaleNote retry={loadMemory} /></div> : null}
          {error && !data ? <ListState full kind="error" title="The memory could not be read" text="The background service did not answer." details={error} action={{ label: "Try again", icon: "refresh", run: loadMemory }} />
            : !data ? <ListState full kind="loading" />
              : !full ? <ListState full kind="empty" title="Nothing remembered yet" text="Agents write down what the next one should know: decisions, traps, commands that work. You can add notes too, or start with what Claude Code already noted." action={{ label: "Import from Claude Code", icon: "download", run: openImport }} />
                : none && !(drawn && hits) ? <ListState full kind="empty" title="No notes match" text={`The search and the filters leave none of the ${count(data.notes.length, "note")}.`} action={{ label: "Show all notes", run: showAll }} />
                  : space ? null : tab === "graph" ? <GraphView rows={rows} hits={hits} /> : <ListView rows={rows} />}
        </div>
        <NotePanel />
      </div>
    </div>
  );
}

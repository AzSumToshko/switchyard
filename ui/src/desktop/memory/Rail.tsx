// The column beside the notes: the search with what it found, and everything the notes can be
// narrowed by. The same one stands beside the graph, the universe and the list.
import { useEffect, useMemo, useRef } from "react";
import { Icon } from "../../components/icons";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { MemoryFound, MemoryRow, NoteType } from "../../lib/types";
import { count, memory, openNote, point, projectLabel, search, setProject, SHOWS, unfilter, useMemory, type Show } from "./data";
import { TypeMark, TYPES } from "./types";

const plain = (text: string) => text.replace(/`|\[\[|\]\]/g, "");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the search found, best first. The note under the pointer or the arrow keys lights up among the stars. */
function Results({ found, more }: { found: MemoryFound[]; /** How many the filters keep out. */ more: number }) {
  const data = useMemory((s) => s.data);
  const pointed = useMemory((s) => s.pointed);
  const selected = useMemory((s) => s.selected);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector(".is-at")?.scrollIntoView({ block: "nearest" }); }, [pointed]);
  return (
    <>
      {!found.length ? <p className="mem-none">{more ? "Nothing among the notes shown." : "Nothing found. Try other words."}</p> : null}
      <div className="mem-results" id="mem-results" role="listbox" aria-label="Notes found" ref={list} onMouseLeave={() => point(null)}>
        {found.map((note) => (
          <button key={note.id} role="option" aria-selected={note.id === selected} tabIndex={-1} className={`mem-result ${note.id === selected ? "on" : ""} ${note.id === pointed ? "is-at" : ""}`} onMouseEnter={() => point(note.id)} onClick={() => openNote(note.id)}>
            <TypeMark type={note.type} />
            <span className="mem-result-text"><b>{note.title}</b><span>{plain(note.snippet || note.summary)}</span><span className="faint">{projectLabel(data, note.project)}</span></span>
          </button>
        ))}
      </div>
      {more ? <button className="small" onClick={unfilter}>{`Show ${count(more, "more match", "more matches")}`}</button> : null}
    </>
  );
}

function Latest({ rows }: { rows: MemoryRow[] }) {
  useNow(30_000);
  const selected = useMemory((s) => s.selected);
  const latest = useMemo(() => [...rows].filter((note) => note.type !== "journal").sort((a, b) => b.updated - a.updated).slice(0, 5), [rows]);
  if (!latest.length) return null;
  return (
    <section>
      <h2>Changed last</h2>
      <div onMouseLeave={() => point(null)}>
        {latest.map((note) => <button key={note.id} className={`mem-pickrow ${note.id === selected ? "on" : ""}`} onMouseEnter={() => point(note.id)} onClick={() => openNote(note.id)}><TypeMark type={note.type} /><span className="truncate">{note.title}</span><span className="count">{formatAgo(note.updated).replace(" ago", "")}</span></button>)}
      </div>
    </section>
  );
}

function Filters({ rows }: { rows: MemoryRow[] }) {
  const { data, project, hidden, tag, show, tab } = useMemory((s) => s);
  const notes = data!.notes;
  const here = useMemo(() => notes.filter((note) => project === null || same(note.project, project)), [notes, project]);
  const tags = useMemo(() => {
    const many = new Map<string, number>();
    for (const note of here) for (const one of note.tags) many.set(one, (many.get(one) ?? 0) + 1);
    const most = [...many].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([name]) => name);
    return tag && !most.includes(tag) ? [tag, ...most] : most;
  }, [here, tag]);
  const only = (type: NoteType) => memory.set({ hidden: TYPES.map((one) => one.id).filter((id) => id !== type) });
  return (
    <>
      <section>
        <h2>Projects</h2>
        <button className={`mem-pickrow ${project === null ? "on" : ""}`} aria-pressed={project === null} onClick={() => setProject(null)}><Icon name="globe" size={14} /><span className="truncate">Everything</span><span className="count">{notes.length}</span></button>
        {data!.projects.map((one) => {
          const on = project !== null && same(project, one.path);
          return <button key={one.path} className={`mem-pickrow ${on ? "on" : ""}`} aria-pressed={on} title={one.path || "Notes that hold in every project"} onClick={() => setProject(on ? null : one.path)}><i className={`mem-galaxy ${one.path ? "" : "is-round"}`} /><span className="truncate">{one.path ? one.label : "All projects"}</span><span className="count">{one.notes}</span></button>;
        })}
      </section>
      <section>
        <h2>Types{hidden.length ? <button className="small quiet" onClick={() => memory.set({ hidden: [] })}>Show all</button> : null}</h2>
        {TYPES.map((type) => {
          const many = here.filter((note) => note.type === type.id).length;
          if (!many) return null;
          const on = !hidden.includes(type.id);
          return (
            <div key={type.id} className={`mem-type ${on ? "" : "is-off"}`}>
              <button className="mem-pickrow" aria-pressed={on} title={type.help} onClick={() => memory.set({ hidden: on ? [...hidden, type.id] : hidden.filter((id) => id !== type.id) })}><TypeMark type={type.id} /><span className="truncate">{type.plural}</span><span className="count">{many}</span></button>
              <button className="small quiet mem-only" aria-label={`Only ${type.plural.toLowerCase()}`} onClick={() => only(type.id)}>Only</button>
            </div>
          );
        })}
      </section>
      {tags.length ? <section><h2>Tags</h2><div className="mem-tagset">{tags.map((name) => <button key={name} className={`small ${name === tag ? "on" : ""}`} aria-pressed={name === tag} onClick={() => memory.set({ tag: name === tag ? null : name })}>{name}</button>)}</div></section> : null}
      <section><label className="mem-show"><h2>Show</h2><select value={show} onChange={(event) => memory.set({ show: event.target.value as Show })}>{SHOWS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label></section>
      {tab !== "list" ? <Latest rows={rows} /> : null}
    </>
  );
}

export function Rail({ rows }: { rows: MemoryRow[] }) {
  const query = useMemory((s) => s.query);
  const found = useMemory((s) => s.found);
  const tab = useMemory((s) => s.tab);
  const shown = useMemo(() => { const ids = new Set(rows.map((note) => note.id)); return found?.filter((note) => ids.has(note.id)) ?? null; }, [found, rows]);
  const results = tab !== "list" ? shown : null;
  return (
    <aside className="mem-rail" aria-label="Search and filters">
      <label className="mem-search">
        <Icon name="search" size={14} />
        <input id="mem-search" type="search" placeholder="Search notes" aria-label="Search notes" role="combobox" aria-expanded={Boolean(results)} aria-controls="mem-results" value={query} onChange={(event) => { point(null); search(event.target.value); }}
          onKeyDown={(event) => {
            if (!shown?.length) return;
            const at = shown.findIndex((note) => note.id === memory.get().pointed);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); point(shown[(at + (event.key === "ArrowDown" ? 1 : at < 0 ? 0 : -1) + shown.length) % shown.length]!.id); }
            else if (event.key === "Enter") openNote((shown[at] ?? shown[0]!).id);
          }} />
        {shown ? <span className="faint num">{shown.length}</span> : <kbd>Ctrl F</kbd>}
      </label>
      <div className="mem-rail-body">{results ? <Results found={results} more={found!.length - results.length} /> : <Filters rows={rows} />}</div>
    </aside>
  );
}

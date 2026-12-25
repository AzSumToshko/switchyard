// Docker's own answer as a tree that folds, with a search that opens what it finds.
import { createContext, useContext, useMemo, useState } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText } from "../../../components/overlay";
import { plural } from "../format";

type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
const isTree = (value: Json): value is Json[] | { [name: string]: Json } => typeof value === "object" && value !== null;
const childrenOf = (value: Json[] | { [name: string]: Json }): [string, Json][] => (Array.isArray(value) ? value.map((entry, index) => [String(index), entry]) : Object.entries(value));

/** What is open is kept by place: "/HostConfig/PortBindings". A slash in a name is doubled, so two places never share one. */
const placeOf = (parent: string, name: string): string => `${parent}/${name.replace(/\//g, "//")}`;
/** A few levels' worth of a long list are drawn; the rest on request. */
const MOST = 200;

interface Tree { open: Set<string>; toggle(place: string, all: boolean, value: Json): void; found: Set<string> | null; word: string }
const Shown = createContext<Tree>(null!);

function Marked({ text, word }: { text: string; word: string }) {
  const at = word ? text.toLowerCase().indexOf(word) : -1;
  return at < 0 ? <>{text}</> : <>{text.slice(0, at)}<mark>{text.slice(at, at + word.length)}</mark>{text.slice(at + word.length)}</>;
}

function Node({ name, value, place, depth }: { name: string; value: Json; place: string; depth: number }) {
  const tree = useContext(Shown);
  const [most, setMost] = useState(MOST);
  if (tree.found && !tree.found.has(place)) return null;
  const folds = isTree(value);
  const children = folds ? childrenOf(value) : [];
  const open = folds && children.length > 0 && tree.open.has(place);
  const list = Array.isArray(value);
  return (
    <>
      <div className="node" style={{ paddingLeft: 12 + depth * 16 }}>
        {folds && children.length ? (
          <button className={`fold ${open ? "open" : ""}`} aria-expanded={open} title={`${open ? "Fold" : "Open"} (with Alt: everything in it)`} onClick={(event) => tree.toggle(place, event.altKey, value)}>
            <Icon name="chevronRight" size={14} /><span className="key"><Marked text={name} word={tree.word} /></span><span className="faint">{list ? plural(children.length, "entry", "entries") : `${children.length} ${children.length === 1 ? "field" : "fields"}`}</span>
          </button>
        ) : <span className="leaf"><span className="key"><Marked text={name} word={tree.word} /></span><span className={`value selectable ${value === null || value === "" || folds ? "faint" : ""}`}>{folds ? (list ? "none" : "nothing") : value === "" ? "empty" : <Marked text={String(value)} word={tree.word} />}</span></span>}
        <IconButton icon="copy" label={`Copy ${name}`} className="quiet small" tabIndex={-1} onClick={() => copyText(folds ? JSON.stringify(value, null, 2) : String(value), `${name} copied`)} />
      </div>
      {open ? children.slice(0, most).map(([key, child]) => <Node key={key} name={key} value={child} place={placeOf(place, key)} depth={depth + 1} />) : null}
      {open && children.length > most ? <div className="node" style={{ paddingLeft: 28 + depth * 16 }}><button className="link" onClick={() => setMost(most + 1000)}>{children.length - most} more</button></div> : null}
    </>
  );
}

/** Every place with something in it, for opening all at once. */
function places(value: Json, place: string, into: string[] = []): string[] {
  if (isTree(value)) { into.push(place); for (const [name, child] of childrenOf(value)) places(child, placeOf(place, name), into); }
  return into;
}

export function JsonTree({ value, name = "all" }: { value: unknown; name?: string }) {
  const json = value as Json;
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(() => new Set<string>());
  const word = query.trim().toLowerCase();
  // What a search finds, with everything above it, and under a name that fits all it holds.
  const { found, way, hits } = useMemo(() => {
    if (!word) return { found: null, way: [], hits: 0 };
    const found = new Set<string>();
    const way: string[] = [];
    let hits = 0;
    const look = (value: Json, name: string, place: string): boolean => {
      const own = name.toLowerCase().includes(word) || (!isTree(value) && String(value).toLowerCase().includes(word));
      if (own) hits++;
      if (own && isTree(value)) { const all = (value: Json, place: string) => { found.add(place); if (isTree(value)) for (const [key, child] of childrenOf(value)) all(child, placeOf(place, key)); }; all(value, place); }
      let below = false;
      if (isTree(value)) for (const [key, child] of childrenOf(value)) below = look(child, key, placeOf(place, key)) || below;
      if (own || below) found.add(place);
      if (below) way.push(place);
      return own || below;
    };
    if (isTree(json)) for (const [key, child] of childrenOf(json)) look(child, key, placeOf("", key));
    return { found, way, hits };
  }, [json, word]);
  const shown = useMemo<Tree>(() => ({
    // While something is searched for, the way to it is open whatever was folded before.
    open: way.length ? new Set([...open, ...way]) : open, found, word,
    toggle: (place, all, value) => setOpen((before) => { const next = new Set(before); const which = all ? places(value, place) : [place]; const on = !before.has(place); for (const one of which) if (on) next.add(one); else next.delete(one); return next; }),
  }), [open, found, way, word]);
  const top = isTree(json) ? childrenOf(json) : [];
  return (
    <div className="dk-json">
      <div className="bar">
        <div className="dk-search"><Icon name="search" /><input type="text" value={query} placeholder="Find a name or a value" aria-label="Find in it" spellCheck={false} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); } }} />{query ? <IconButton icon="x" label="Clear" className="quiet small" onClick={() => setQuery("")} /> : null}</div>
        {word ? <span className="faint num">{hits ? `${hits} found` : "Nothing found"}</span> : null}
        <span className="grow" />
        <button className="small quiet" onClick={() => setOpen(open.size ? new Set() : new Set(top.flatMap(([key, child]) => places(child, placeOf("", key)))))}>{open.size ? "Fold all" : "Open all"}</button>
        <button className="small quiet" onClick={() => copyText(JSON.stringify(json, null, 2), `${name[0]!.toUpperCase()}${name.slice(1)} copied`)}><Icon name="copy" size={14} />Copy all</button>
      </div>
      <Shown.Provider value={shown}><div className="tree">{top.map(([key, child]) => <Node key={key} name={key} value={child} place={placeOf("", key)} depth={0} />)}</div></Shown.Provider>
    </div>
  );
}

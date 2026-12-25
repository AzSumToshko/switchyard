// A line that was opened: when it was printed and by whom, the data in it as fields that can be
// folded, copied and searched for, or all of its text, and what can be done with it.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, type MenuEntry } from "../../../components/overlay";
import { askAgent } from "../actions";
import { docker, goTo } from "../data";
import type { Entry } from "./lay";
import { Marker } from "./Marker";
import type { LogModel } from "./model";
import { agoOf, carried, clockOf, dateOf, LEVEL_WORDS } from "./text";

/** So many entries of one list are drawn; nobody reads the ten thousandth. */
const MOST = 200;

const shown = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");

function Value({ value }: { value: unknown }) {
  if (typeof value === "string") return <span className="v">{value || <i className="faint">empty</i>}</span>;
  return <span className="v other">{String(value)}</span>;
}

/** One name and what it holds; a list or an object can be folded. */
function Field({ name, value, depth, find }: { name: string; value: unknown; depth: number; find: (text: string) => void }) {
  const nested = value !== null && typeof value === "object" && Object.keys(value).length > 0;
  const [folded, setFolded] = useState(depth > 1);
  const text = shown(value);
  return (
    <li>
      <div className="dk-log-field">
        {nested ? <button className="k fold" aria-expanded={!folded} onClick={() => setFolded(!folded)}><Icon name={folded ? "chevronRight" : "chevronDown"} size={14} />{name}</button> : <span className="k">{name}</span>}
        {nested ? <span className="v faint">{Array.isArray(value) ? `${value.length} ${value.length === 1 ? "entry" : "entries"}` : folded ? text.slice(0, 120) : ""}</span> : <Value value={value !== null && typeof value === "object" ? (Array.isArray(value) ? "[]" : "{}") : value} />}
        <span className="does">
          {!nested && text && text.length < 200 ? <IconButton icon="search" label={`Find lines with ${text.slice(0, 60)}`} className="quiet small" onClick={() => find(text)} /> : null}
          <IconButton icon="copy" label={`Copy ${name}`} className="quiet small" onClick={() => copyText(nested ? JSON.stringify(value, null, 2) : text)} />
        </span>
      </div>
      {nested && !folded ? <Tree value={value as Record<string, unknown>} depth={depth + 1} find={find} /> : null}
    </li>
  );
}
function Tree({ value, depth, find }: { value: Record<string, unknown> | unknown[]; depth: number; find: (text: string) => void }) {
  const all = Object.entries(value);
  return <ul className="dk-log-tree">{all.slice(0, MOST).map(([name, held]) => <Field key={name} name={name} value={held} depth={depth} find={find} />)}{all.length > MOST ? <li className="faint">{all.length - MOST} more are in the copied text.</li> : null}</ul>;
}

/** What can be done with a line: under it when it is open, and on a right click. */
export function lineMenu(model: LogModel, entry: Entry, name: string, many: boolean): MenuEntry[] {
  const known = docker.get().containers.some((row) => row.id === entry.c);
  return [
    { label: "Copy the line", icon: "copy", run: () => copyText(entry.plain, "Line copied") },
    { label: "Copy with its time", icon: "clock", run: () => copyText(`${new Date(entry.at).toISOString()} ${many ? `${name} ` : ""}${entry.plain}`, "Line copied") },
    model.filtered && { label: "Show what is around it", icon: "list", run: () => model.around(entry) },
    "-",
    many && model.container !== entry.c && { label: `Only ${name}`, icon: "funnel", run: () => model.set({ container: entry.c }) },
    model.container !== "" && { label: "All containers again", icon: "undo", run: () => model.set({ container: "" }) },
    known && many && { label: `Open ${name}`, icon: "box", run: () => goTo("container", entry.c, "logs") },
    known && { label: "Ask an agent about this", icon: "spark", run: () => askAgent({ container: entry.c }, entry.plain) },
  ];
}

export function Opened({ model, entry, name, many, resized }: { model: LogModel; entry: Entry; name: string; many: boolean; /** Its height changed: something in it was folded. */ resized: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const data = useMemo(() => carried(entry.plain), [entry]);
  const [raw, setRaw] = useState(false);
  const known = docker.get().containers.some((row) => row.id === entry.c);
  const tell = useRef(resized);
  tell.current = resized;
  useEffect(() => { const watch = new ResizeObserver(() => tell.current()); watch.observe(box.current!); return () => watch.disconnect(); }, []);
  const find = (text: string) => { model.setQuery(text); };
  const does: ReactNode = (
    <div className="does">
      {data ? <button className="quiet small" aria-pressed={raw} onClick={() => setRaw(!raw)}><Icon name="braces" size={14} />{raw ? "As fields" : "As text"}</button> : null}
      <button className="quiet small" onClick={() => copyText(data && !raw ? JSON.stringify(data.value, null, 2) : entry.plain, "Copied")}><Icon name="copy" size={14} />Copy</button>
      {model.filtered ? <button className="quiet small" title="Shows every line again and stays at this one" onClick={() => model.around(entry)}><Icon name="list" size={14} />Show around it</button> : null}
      {many && model.container !== entry.c ? <button className="quiet small" title={`Shows only the lines of ${name}`} onClick={() => model.set({ container: entry.c })}><Icon name="funnel" size={14} />Only this container</button> : null}
      {known ? <button className="quiet small" onClick={() => askAgent({ container: entry.c }, entry.plain)}><Icon name="spark" size={14} />Ask an agent about this</button> : null}
    </div>
  );
  return (
    <div className="dk-log-opened" ref={box}>
      <header>
        {many ? (known ? <button className="who link" title={`Open ${name}`} onClick={() => goTo("container", entry.c, "logs")}><Marker id={entry.c} /><span className="truncate">{name}</span></button> : <span className="who"><Marker id={entry.c} /><span className="truncate">{name}</span></span>) : null}
        <span className="num" title={new Date(entry.at).toISOString()}>{dateOf(entry.at)} {clockOf(entry.at)}</span>
        <span className="faint num">{agoOf(entry.at, Date.now())} ago</span>
        {entry.deep ? <span className={`level ${entry.deep}`}>{LEVEL_WORDS[entry.deep]}</span> : null}
        {entry.err ? <span className="faint" title="Printed to the error output. Many programs print everything there.">Error output</span> : null}
        <span className="grow" />
        <IconButton icon="x" label="Close (Esc)" className="quiet small" onClick={() => model.shut()} />
      </header>
      {data && !raw ? <>{data.before ? <p className="before selectable">{data.before}</p> : null}<div className="selectable"><Tree value={data.value} depth={0} find={find} /></div></> : <pre className="selectable">{entry.plain || " "}</pre>}
      {does}
    </div>
  );
}

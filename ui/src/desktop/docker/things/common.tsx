// What the lists of images, volumes, networks and builds share: a list with rows that can be
// sorted, ticked and opened, a question to the daemon that keeps its last answer, and the form
// their dialogs are made of.
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { IconButton } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, openMenu, toast, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { formatAgo, formatTime } from "../../../lib/format";
import { arrowList } from "../../../lib/keys";
import { saved } from "../../../lib/storage";
import { send } from "../actions";
import { goTo, useDocker, type ActionResult, type ContainerRow, type EnvRow, type JobRow, type ViewName } from "../data";
import { bytes, stateText } from "../format";
import { JobBar } from "../Jobs";
import { Copy, rowKeys, StateGlyph, Tick, usePicking, type Picking } from "../parts";

// ---------------- words ----------------

const DAY = 86_400_000;
/** Docker did not exist before: an image that says it is older (many say 1980) does not say when it was made. */
const FIRST = Date.UTC(2013, 0, 1);
export function age(at: number | null | undefined, now = Date.now()): string {
  if (!at || at < FIRST) return "–";
  const days = Math.floor((now - at) / DAY);
  return days < 60 ? formatAgo(at, now) : days < 730 ? `${Math.round(days / 30.4)} months ago` : `${Math.floor(days / 365)} years ago`;
}
export const moment = (at: number | null | undefined): string => (!at || at < FIRST ? "" : `${new Date(at).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}, ${formatTime(at)}`);
export const Age = ({ at, now }: { at: number | null | undefined; now?: number }) => <span className="truncate num" title={moment(at) || "It does not say when"}>{age(at, now)}</span>;

/** "a, b and 3 more" */
export function listed(names: string[], most = 3): string {
  if (names.length > most) return `${names.slice(0, most).join(", ")} and ${names.length - most} more`;
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
export const total = <T,>(rows: readonly T[], of: (row: T) => number | null): number => rows.reduce((sum, row) => sum + (of(row) ?? 0), 0);
/** Whether every word that was typed is somewhere in the text. */
export const has = (text: string, query: string): boolean => { const low = text.toLowerCase(); return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => low.includes(word)); };

/** Tells what of an action did not work; what did shows in the list. */
export function tell(answer: ActionResult | undefined, done?: string): boolean {
  if (!answer) return false;
  const [first] = answer.failed;
  if (first) toast(answer.failed.length === 1 ? `${first.name}: ${first.error}` : `${answer.failed.length} could not be removed. ${first.name}: ${first.error}`, "error");
  else if (answer.pending.length) toast("Docker is still at it. The list follows.");
  else if (done) toast(done);
  return !first;
}

// ---------------- asking the daemon ----------------

/** The last answers, so that what was looked at a moment ago is there at once when it is opened again. */
const answers = new Map<string, unknown>();
const keep = (path: string, data: unknown) => { answers.delete(path); answers.set(path, data); if (answers.size > 40) answers.delete(answers.keys().next().value!); };
/** Forgets what was read, for something that has changed since. */
export const forget = (start: string): void => { for (const path of [...answers.keys()]) if (path.startsWith(start)) answers.delete(path); };

export interface Answer<T> { data: T | undefined; error: string; /** It is being asked; what was read before stays meanwhile. */ busy: boolean; again(): void }
/**
 * What the daemon says at an address: asked when the address or `stamp` changes, and with `every`
 * again and again. A question cannot be taken back, so an answer that comes late is dropped.
 */
export function useAnswer<T>(path: string | null, options: { every?: number; stamp?: unknown } = {}): Answer<T> {
  const { every = 0, stamp } = options;
  const [turn, setTurn] = useState(0);
  const [state, setState] = useState<{ path: string | null; data: T | undefined; error: string; busy: boolean }>({ path: null, data: undefined, error: "", busy: false });
  useEffect(() => {
    if (!path) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      if (document.hidden && every) { timer = setTimeout(ask, 1000); return; }
      setState((old) => (old.path === path ? { ...old, busy: true } : { path, data: answers.get(path) as T | undefined, error: "", busy: true }));
      try {
        const data = await bridge.get<T>(path);
        keep(path, data);
        if (over) return;
        setState({ path, data, error: "", busy: false });
      } catch (err) {
        if (over) return;
        setState((old) => ({ path, data: old.path === path ? old.data : undefined, error: String((err as Error)?.message ?? err), busy: false }));
      }
      if (every) timer = setTimeout(ask, every);
    };
    void ask();
    return () => { over = true; clearTimeout(timer); };
  }, [path, every, stamp, turn]);
  const again = () => setTurn((count) => count + 1);
  // Between a new address and its first answer, nothing of the old one is shown.
  return state.path === path ? { data: state.data, error: state.error, busy: state.busy, again } : { data: path ? (answers.get(path) as T | undefined) : undefined, error: "", busy: Boolean(path), again };
}

/** In a panel: what is still being read, or why it could not be. */
export function Waiting({ of, lines = 4 }: { of: Answer<unknown>; lines?: number }) {
  if (of.error) return <div className="dk-note bad" role="alert"><Icon name="alert" size={14} /><span className="grow selectable">{of.error}</span><button className="small" onClick={of.again}>Try again</button></div>;
  return <div className="dk-bones" role="status" aria-label="Reading">{Array.from({ length: lines }, (_, index) => <i key={index} style={{ width: `${88 - ((index * 29) % 46)}%` }} />)}</div>;
}

// ---------------- a list ----------------

export interface Sorting<K extends string> { by: K; down: boolean; set(by: K): void }
/** How a list is sorted; it stays that way. The names begin at A, everything else with the most. */
export function useSort<K extends string>(list: string, first: { by: K; down: boolean }, up: K[]): Sorting<K> {
  const key = `dockerSort.${list}`;
  const [sort, setSort] = useState(() => saved.get(key, first));
  return { ...sort, set: (by) => { const next = { by, down: by === sort.by ? !sort.down : !up.includes(by) }; setSort(next); saved.set(key, next); } };
}
/** Sorts a copy. Rows that are equal keep the order they came in. */
export function sorted<T>(rows: readonly T[], down: boolean, of: (row: T) => number | string): T[] {
  const turn = down ? -1 : 1;
  return [...rows].sort((a, b) => { const [one, two] = [of(a), of(b)]; return turn * (typeof one === "string" ? one.localeCompare(String(two), undefined, { numeric: true }) : one - Number(two)); });
}
export function Head<K extends string>({ by, sort, children, className = "" }: { by: K; sort: Sorting<K>; children: ReactNode; className?: string }) {
  const on = sort.by === by;
  return <span role="columnheader" aria-sort={on ? (sort.down ? "descending" : "ascending") : "none"} className={className}><button className={`${on ? "on" : ""} ${on && !sort.down ? "up" : ""}`} onClick={() => sort.set(by)}>{children}{on ? <Icon name="chevronDown" size={12} /> : null}</button></span>;
}

/** What every list here does: arrows move in it, rows are ticked, and what is opened from elsewhere is brought into sight. */
export function useList<T>(view: ViewName, rows: readonly T[], idOf: (row: T) => string) {
  const list = useRef<HTMLDivElement>(null);
  const ids = useMemo(() => rows.map(idOf), [rows]);
  const picking: Picking = usePicking(view, ids);
  const latest = useRef(picking.toggle);
  latest.current = picking.toggle;
  const toggle = useRef((id: string, range?: boolean) => latest.current(id, range)).current;
  const open = useDocker((state) => state.open[view]?.id);
  useEffect(() => arrowList(list.current!, "[data-row]"), []);
  useEffect(() => { if (open) list.current?.querySelector(`[data-id="${CSS.escape(open)}"]`)?.scrollIntoView({ block: "nearest" }); }, [open]);
  return { list, open, picking, toggle, ids };
}

/** One row: ticked at its left, its cells, and what can be done with it at its right. */
export function ThingRow({ id, name, className, open, ticked, toggle, show, menu, actions, children }: {
  id: string; name: string; className: string; open: boolean; ticked: boolean;
  /** Missing for what cannot be ticked. */
  toggle?: (id: string, range?: boolean) => void;
  show: () => void; menu: () => MenuEntry[]; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <div className={`dk-row ${className} ${open ? "open" : ""} ${ticked ? "ticked" : ""}`} data-row data-id={id} role="row" aria-selected={open} tabIndex={0} onClick={show}
      onKeyDown={rowKeys(show, toggle && ((range) => toggle(id, range)))}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget.querySelector<HTMLElement>("[data-more]")!, menu()); }}>
      {toggle ? <Tick state={ticked ? "all" : "none"} label={`Select ${name}`} onChange={(range) => toggle(id, range)} /> : <span />}
      {children}
      <span className="dk-actions" onClick={(event) => event.stopPropagation()}>{actions}<IconButton icon="more" label={`More for ${name}`} className="quiet small" data-more onClick={(event) => openMenu(event.currentTarget, menu())} /></span>
    </div>
  );
}

/** A size, and how it compares with the largest one in the list. */
export function Size({ size, most, waiting = "Being measured" }: { size: number | null; most: number; waiting?: string }) {
  if (size === null) return <span className="dk-size waiting" title="Docker adds up every file, which takes it a while">{waiting}</span>;
  return <span className="dk-size"><span className="num">{bytes(size)}</span><span className="dk-fill" aria-hidden="true"><i style={{ width: `${most > 0 ? Math.max(size > 0 ? 3 : 0, (size / most) * 100) : 0}%` }} /></span></span>;
}

/**
 * A name whose beginning says where it belongs: a registry, a stack. When there is no room, that
 * part gives way first, since what follows is what tells two of them apart.
 */
export const Name = ({ text, start }: { text: string; start: string }) => (start && text.length > start.length && text.startsWith(start) ? <><span className="host faint truncate">{start}</span><strong className="truncate">{text.slice(start.length)}</strong></> : <strong className="truncate">{text}</strong>);

/** How many containers use it; which ones, when it is pointed at. */
export const Users = ({ names, none = "Unused" }: { names: string; none?: string }) => {
  const count = names ? names.split("\n").length : 0;
  return <span className={`truncate num ${count ? "" : "faint"}`} title={names || "No container uses it"}>{count ? `${count} ${count === 1 ? "container" : "containers"}` : none}</span>;
};
/** Containers by name, for rows that show who uses something: a text stays the same when nothing about it changed. */
export function useNames(): (ids: string[]) => string {
  const containers = useDocker((state) => state.containers);
  return useMemo(() => { const names = new Map(containers.map((row) => [row.id, row.name])); return (ids: string[]) => ids.map((id) => names.get(id) ?? id.slice(0, 12)).join("\n"); }, [containers]);
}

// ---------------- in a panel ----------------

/** The containers something belongs to, each a way to it. `note` says what each does with it. */
export function ContainerList({ ids, note, end }: { ids: string[]; note?: (id: string) => ReactNode; end?: (row: ContainerRow) => ReactNode }) {
  const containers = useDocker((state) => state.containers);
  const rows = ids.map((id) => containers.find((row) => row.id === id)).filter((row): row is ContainerRow => row !== undefined);
  return (
    <ul className="dk-links">
      {rows.map((row) => (
        <li key={row.id}>
          <button className="quiet" title={`Go to ${row.name}`} onClick={() => goTo("container", row.id)}>
            <StateGlyph row={row} /><span className="who"><strong className="truncate">{row.name}</strong><span className="truncate">{note?.(row.id) ?? stateText(row)}</span></span><Icon name="arrowRight" size={14} />
          </button>
          {end?.(row)}
        </li>
      ))}
    </ul>
  );
}

/** Names and values, with what looks like a secret covered until it is asked for. */
export function Values({ rows, empty }: { rows: (EnvRow | { name: string; value: string; secret?: boolean })[]; empty: string }) {
  const [shown, setShown] = useState<string[]>([]);
  if (!rows.length) return <p className="faint">{empty}</p>;
  return (
    <dl className="dk-values">
      {rows.map((row, index) => {
        const covered = row.secret && !shown.includes(row.name);
        return (
          <div key={`${row.name}${index}`}>
            <dt title={row.name}>{row.name}</dt>
            <dd>{covered ? <button className="quiet small" title="It looks like a secret" onClick={() => setShown([...shown, row.name])}><Icon name="key" size={14} />Show</button> : row.value ? <Copy text={row.value} what={`${row.name} copied`} /> : <span className="faint">empty</span>}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Of a longer text only the end is drawn; copying takes all of it. */
const MOST_LINES = 5000;
/** A long text that can be searched and copied: a log, an inspection. */
export function TextView({ text, what, end = false }: { text: string; what: string; /** Begins at its end, and stays there while it grows. */ end?: boolean }) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const [wrap, setWrap] = useState(() => saved.get("dockerWrap", true));
  const box = useRef<HTMLDivElement>(null);
  const stuck = useRef(end);
  const lines = useMemo(() => { const all = text.replace(/\n+$/, "").split("\n"); return all.length > MOST_LINES ? [`${all.length - MOST_LINES} earlier lines are not shown here. Copying takes them too.`, ...all.slice(-MOST_LINES)] : all; }, [text]);
  const found = useMemo(() => { const word = query.trim().toLowerCase(); return word ? lines.flatMap((line, index) => (line.toLowerCase().includes(word) ? [index] : [])) : []; }, [lines, query]);
  const here = found[Math.min(at, found.length - 1)];
  useEffect(() => { if (here !== undefined) box.current?.querySelector(`[data-line="${here}"]`)?.scrollIntoView({ block: "center" }); }, [here]);
  useEffect(() => { if (stuck.current && !query && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines, query]);
  const step = (by: number) => { if (found.length) setAt((Math.min(at, found.length - 1) + by + found.length) % found.length); };
  return (
    <div className="dk-text">
      <div className="dk-text-bar">
        <div className="dk-search"><Icon name="search" />
          <input type="text" value={query} placeholder="Find" aria-label="Find in the text" spellCheck={false} onChange={(event) => { setQuery(event.target.value); setAt(0); }}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); } if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); } }} />
        </div>
        <span className="faint num" role="status">{query.trim() ? (found.length ? `${Math.min(at, found.length - 1) + 1} of ${found.length}` : "None") : ""}</span>
        {found.length ? <><IconButton icon="chevronLeft" label="The one before (Shift+Enter)" className="quiet small" onClick={() => step(-1)} /><IconButton icon="chevronRight" label="The next one (Enter)" className="quiet small" onClick={() => step(1)} /></> : null}
        <span className="grow" />
        <IconButton icon="wrap" label={wrap ? "Do not wrap long lines" : "Wrap long lines"} aria-pressed={wrap} className={`quiet small ${wrap ? "on" : ""}`} onClick={() => { setWrap(!wrap); saved.set("dockerWrap", !wrap); }} />
        <IconButton icon="copy" label="Copy all of it" className="quiet small" onClick={() => void copyText(text, what)} />
      </div>
      <div ref={box} className={`dk-textlines selectable ${wrap ? "wrap" : ""}`} tabIndex={0} role="region" aria-label="Text" onScroll={(event) => { const el = event.currentTarget; stuck.current = end && el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        {lines.map((line, index) => <div key={index} data-line={index} className={index === here ? "here" : ""}><Found text={line} word={query.trim()} /></div>)}
      </div>
    </div>
  );
}
function Found({ text, word }: { text: string; word: string }) {
  if (!word) return <>{text || " "}</>;
  const parts: ReactNode[] = [];
  const low = text.toLowerCase();
  const wanted = word.toLowerCase();
  let from = 0;
  for (let at = low.indexOf(wanted); at >= 0; at = low.indexOf(wanted, from)) { parts.push(text.slice(from, at), <mark key={at}>{text.slice(at, at + wanted.length)}</mark>); from = at + wanted.length; }
  return <>{parts}{text.slice(from) || (parts.length ? "" : " ")}</>;
}

// ---------------- jobs ----------------

export const useJob = (id: string | undefined): JobRow | undefined => useDocker((state) => (id ? state.jobs.find((job) => job.id === id) : undefined));
/** What is going on with one thing right now, or how the last of it ended. */
export const useJobOn = (kinds: JobRow["kind"][], ids: string[]): JobRow | undefined => useDocker((state) => state.jobs.find((job) => kinds.includes(job.kind) && job.target !== null && ids.includes(job.target.id)));

/** A job in the place it is about: what it does, how far it is, and how to stop it. */
export function JobLine({ job }: { job: JobRow }) {
  const words = job.state === "running" ? job.line || "Starting" : job.state === "failed" ? job.error : job.state === "cancelled" ? "Stopped" : job.result || "Done";
  return (
    <div className={`dk-jobline ${job.state}`} role="status">
      {job.state === "running" ? <span className="spinner" /> : <Icon name={job.state === "done" ? "checkCircle" : job.state === "failed" ? "alert" : "slashCircle"} />}
      <div className="text"><strong className="truncate" title={job.title}>{job.title}</strong><span className={job.state === "failed" ? "selectable" : "truncate"} title={words}>{words}</span></div>
      {job.state === "running" ? <button className="quiet small" onClick={() => void send("/jobs/cancel", { id: job.id })}>Stop</button> : null}
      {job.state === "running" ? <JobBar job={job} /> : null}
    </div>
  );
}

// ---------------- dialogs ----------------

/** The inside of a dialog that asks for something. What the daemon says against it is shown here, beside what was typed. */
export function Form({ title, action, disabled, busyLabel, run, close, foot, children }: { title: ReactNode; action: string; disabled?: boolean; busyLabel?: string; /** Closes the dialog when it resolves, unless it gives false. */ run: () => Promise<unknown>; close: () => void; foot?: ReactNode; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // A dialog may be opened from another one, and an event goes up through what React has nested.
    event.stopPropagation();
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    try { if ((await run()) !== false) close(); else setBusy(false); } catch (err) { setError(String((err as Error)?.message ?? err)); setBusy(false); }
  };
  return (
    <form className="dk-form" onSubmit={submit}>
      <div className="dialog-head"><h1 id="dialog-title" className="truncate">{title}</h1><span className="grow" /><IconButton icon="x" label="Close" type="button" onClick={close} /></div>
      <div className="dialog-body">{children}{error ? <div className="dk-note bad" role="alert"><Icon name="alert" size={14} /><span className="grow selectable">{error}</span></div> : null}</div>
      <div className="dialog-foot">{foot}<span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit" disabled={disabled || busy}>{busy ? <span className="spinner" /> : null}{busy ? busyLabel ?? action : action}</button></div>
    </form>
  );
}

export function Field({ label, help, children }: { label: string; help?: ReactNode; children: ReactNode }) {
  return <label className="field"><span className="label">{label}</span>{children}{help ? <span className="help">{help}</span> : null}</label>;
}

/** A path that can be typed, or chosen in the system's own window. */
export function PathField({ label, value, onChange, kind, endings, placeholder, help, autoFocus }: { label: string; value: string; onChange: (path: string) => void; kind: "folder" | "file"; /** What a file ends in: "tar". */ endings?: string[]; placeholder?: string; help?: ReactNode; autoFocus?: boolean }) {
  const pick = async () => { const picked = kind === "folder" ? await bridge.pickFolder(value) : await bridge.pickFile(value, endings); if (picked) onChange(picked); };
  return (
    <div className="field"><span className="label">{label}</span>
      <span className="row"><input type="text" className="grow" value={value} placeholder={placeholder} aria-label={label} spellCheck={false} autoFocus={autoFocus} onChange={(event) => onChange(event.target.value)} /><button type="button" onClick={() => void pick()}><Icon name="folder" />Browse</button></span>
      {help ? <span className="help">{help}</span> : null}
    </div>
  );
}

export function Check({ checked, onChange, title, text, disabled }: { checked: boolean; onChange: (on: boolean) => void; title: ReactNode; text?: ReactNode; disabled?: boolean }) {
  return <label className={`dk-check ${disabled ? "off" : ""}`}><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} /><span><b>{title}</b>{text ? <span className="help">{text}</span> : null}</span></label>;
}

/** Names of what is about to go, with their sizes, in a box that scrolls when there are many. */
export function Names({ rows }: { rows: { key: string; name: string; /** What says where it belongs, and gives way first. */ start?: string; note?: string; size?: number | null }[] }) {
  return <ul className="dk-names">{rows.map((row) => <li key={row.key}><span className="dk-name" title={row.name}><Name text={row.name} start={row.start ?? ""} /></span>{row.note ? <span className="faint truncate" title={row.note}>{row.note}</span> : null}{row.size !== undefined ? <span className="num">{row.size === null ? "–" : bytes(row.size)}</span> : null}</li>)}</ul>;
}

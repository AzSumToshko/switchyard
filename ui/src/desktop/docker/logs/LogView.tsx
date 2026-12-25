// The logs of one container or of several as one stream: the same view in a container's panel, in
// a stack and on the Logs page. The bar over it, the strip of lines over time, the lines, and what
// is said when there are none. What it shows is in model.ts, the drawing in Lines.tsx.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey, type ReactNode } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, dialogOpen, menuOpen, openDialog, openMenu, toast, type MenuEntry } from "../../../components/overlay";
import { bridge, inApp } from "../../../lib/bridge";
import type { LogSaved } from "../data";
import { say } from "../actions";
import { plural } from "../format";
import { indexAmong, type Entry } from "./lay";
import { Lines } from "./Lines";
import { Marker } from "./Marker";
import { looks, useLogModel, useLooks, useVersion, type LogModel } from "./model";
import { Strip } from "./Strip";
import { clockOf, dateOf, labelsOf, LEVEL_FILTERS, TIMES, type LogNames } from "./text";

export type { LogNames };

/** Debounced: what is typed is looked for once the typing rests. */
const TYPING_MS = 120;

function Find({ model, main }: { model: LogModel; /** "/" of the page puts the cursor here. */ main: boolean }) {
  const [text, setText] = useState(model.query);
  const sent = useRef(model.query);
  // Something else asked for a search: a value in an opened line.
  if (model.query !== sent.current) { sent.current = model.query; setText(model.query); }
  const send = (query: string) => { sent.current = query; if (query !== model.query) model.setQuery(query); };
  useEffect(() => { if (text === sent.current) return; const timer = setTimeout(() => send(text), TYPING_MS); return () => clearTimeout(timer); });
  const { hits } = model.arranged;
  const at = model.current ? hits.indexOf(model.current) : -1;
  const { problem, find } = model.search;
  const go = (step: 1 | -1) => { send(text); model.goHit(step); };
  return (
    <div className={`dk-log-find ${text ? "typed" : ""}`}>
      <Icon name="search" />
      <input type="text" value={text} placeholder="Find in the logs" aria-label="Find in the logs: words, or an expression between slashes" title="Words, or an expression between slashes: /time.?out/" spellCheck={false} aria-invalid={Boolean(problem)} data-log-search {...(main ? { "data-docker-search": "" } : {})}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); go(event.shiftKey ? 1 : -1); }
          if (event.key === "Escape" && text) { event.preventDefault(); event.stopPropagation(); setText(""); send(""); }
        }} />
      {text ? (
        <span className="does">
          <span className="count num" role="status" title={find ? plural(hits.length, "line has it", "lines have it") : undefined}>{find ? `${at >= 0 ? `${at + 1}/` : ""}${hits.length.toLocaleString("en")}` : ""}</span>
          <IconButton icon="chevronUp" label="The one before ([ or Enter)" className="quiet small" disabled={!hits.length} onClick={() => go(-1)} />
          <IconButton icon="chevronDown" label="The next one (] or Shift+Enter)" className="quiet small" disabled={!hits.length} onClick={() => go(1)} />
          <IconButton icon="funnel" label={model.only ? "Show all lines again" : "Show only lines that have it"} className={`quiet small ${model.only ? "on" : ""}`} aria-pressed={model.only} onClick={() => model.set({ only: !model.only })} />
          <IconButton icon="x" label="Clear the search (Esc)" className="quiet small" onClick={() => { setText(""); send(""); }} />
        </span>
      ) : <kbd>/</kbd>}
      {problem ? <span className="problem" role="alert">{problem}</span> : null}
    </div>
  );
}

// ---------------- what the buttons do ----------------

const radio = (on: boolean) => (on ? "checkCircle" as const : "circle" as const);
const levels = (model: LogModel): MenuEntry[] => LEVEL_FILTERS.map(({ id, label }) => ({ label, icon: radio(model.level === id), hint: id === "error" ? model.arranged.errors.toLocaleString("en") : id === "warn" ? (model.arranged.errors + model.arranged.warnings).toLocaleString("en") : undefined, run: () => model.set({ level: id }) }));
const times = (): MenuEntry[] => [
  ...TIMES.map(({ id, label, hint }) => ({ label, icon: radio(looks.get().times === id), hint, run: () => looks.set({ times: id }) })),
  "-", { label: "Level and time in data lines", icon: radio(!looks.get().brief), hint: looks.get().brief ? "Left out" : "Shown", run: () => looks.set({ brief: !looks.get().brief }) },
];

const written = (entries: Entry[], names: Map<string, string>, many: boolean): string => {
  const wide = Math.max(...[...names.values()].map((name) => name.length));
  return entries.filter((entry) => !entry.note).map((entry) => `${dateOf(entry.at)} ${clockOf(entry.at)} ${many ? `${(names.get(entry.c) ?? "").padEnd(wide)} ` : ""}${entry.plain}`).join("\n");
};
const copies = (model: LogModel, names: Map<string, string>, many: boolean): MenuEntry[] => {
  const { view, lines } = model.arranged;
  const seen = () => view.filter((entry) => { const y = model.yOf(entry); return y !== null && y > -10 && y < model.high - 10; });
  const all = view.filter((entry) => !entry.note).length;
  const copy = (entries: Entry[]) => copyText(written(entries, names, many), `${plural(entries.filter((entry) => !entry.note).length, "line")} copied`);
  return [
    { label: "Copy what is in sight", icon: "copy", disabled: !all, run: () => copy(seen()) },
    { label: all === lines ? "Copy all lines" : "Copy the lines that are shown", icon: "copy", hint: all.toLocaleString("en"), disabled: !all, run: () => copy(view) },
  ];
};

async function save(ids: string[], folder?: string): Promise<void> {
  try {
    const { path, done } = await bridge.post<LogSaved>("/docker/logs/save", { ids, ...(folder ? { folder } : {}) });
    toast(done ? `Saved as ${path}` : `Being written to ${path}. It is a long log; the corner says when it is done.`);
  } catch (err) { say(err); }
}
const saves = (ids: string[]): MenuEntry[] => [
  { label: "Save everything to Downloads", icon: "download", run: () => save(ids) },
  inApp && { label: "Save everything in a folder…", icon: "folder", run: async () => { const folder = await bridge.pickFolder(); if (folder) await save(ids, folder); } },
];

// ---------------- the view ----------------

interface BodyProps { model: LogModel; ids: string[]; names: LogNames; compact?: boolean; large?: boolean; lead?: ReactNode; enlarge?: () => void }

function Body({ model, ids, names, compact, large, lead, enlarge }: BodyProps) {
  const version = useVersion(model);
  const { wrap, brief, times: shownTimes } = useLooks();
  const box = useRef<HTMLDivElement>(null);
  const key = ids.join();
  const named = useMemo(() => labelsOf(key ? key.split(",") : [], names), [key, names]);
  const many = ids.length > 1;
  const wide = Math.min(20, Math.max(3, ...[...named.values()].map((name) => name.length)));
  const { stream, arranged, following } = model;
  const { view } = arranged;
  const kept = stream?.entries.length ?? 0;

  // The keys of the logs work from anywhere on the page, as long as nothing else has the keyboard.
  const press = (event: KeyboardEvent | ReactKey, inside: boolean): boolean => {
    if (event.defaultPrevented || event.altKey) return false;
    const to = event.target as HTMLElement;
    const search = () => { const field = box.current!.querySelector<HTMLInputElement>("[data-log-search]")!; field.focus(); field.select(); return true; };
    if (event.ctrlKey || event.metaKey) return inside && event.key.toLowerCase() === "f" ? search() : false;
    if (to.matches?.("input:not([type=checkbox]), textarea, select, [contenteditable=true]") || to.closest?.(".xterm, .cm-editor")) return false;
    switch (event.key) {
      case "f": case "F": if (model.following) model.pause(); else model.follow(); return true;
      case "w": case "W": looks.set({ wrap: !looks.get().wrap }); return true;
      case "[": model.goHit(-1); return true;
      case "]": model.goHit(1); return true;
      case "/": return inside ? search() : false;
      case "End": if (!inside && to !== document.body) return false; model.follow(); return true;
      case "Escape":
        if (!inside) return false;
        if (model.open) { model.shut(); return true; }
        if (model.selected) { model.select(null); model.changed(); return true; }
        return false;
      default: return false;
    }
  };
  const latest = useRef(press);
  latest.current = press;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (menuOpen() || (dialogOpen() && !large) || box.current?.contains(event.target as Node)) return;
      if (latest.current(event, false)) event.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [large]);

  const level = LEVEL_FILTERS.find(({ id }) => id === model.level)!;
  const more = (): MenuEntry[] => {
    const again = (entries: MenuEntry[]) => () => openMenu(box.current!.querySelector<HTMLElement>("[data-more-logs]")!, entries);
    return [
      { label: "Levels", icon: "alert", hint: level.label, run: again(levels(model)) },
      { label: "Times", icon: "clock", hint: TIMES.find(({ id }) => id === shownTimes)!.label, run: again(times()) },
      { label: "Wrap long lines", icon: wrap ? "checkCircle" : "circle", hint: "W", run: () => looks.set({ wrap: !wrap }) },
      "-", ...copies(model, named, many), ...saves(ids), "-",
      { label: "Clear the view", icon: "clearLines", run: () => model.clear() },
      enlarge && { label: "Larger view", icon: "fit", run: enlarge },
    ];
  };

  const past = stream?.past ?? "start";
  const top = stream?.pastProblem ? <><span className="bad-text">Older lines could not be read: {stream.pastProblem}</span><button className="small" onClick={() => stream.older()}>Try again</button></>
    : indexAmong(stream?.entries ?? [], model.after) >= 0 ? <><span>Cleared at {clockOf(model.after!.at).slice(0, 8)}.</span><button className="small" onClick={() => model.unclear()}>Show what was before</button></>
    : past === "loading" ? <><span className="spinner" /><span>Reading older lines</span></>
    : past === "more" ? <button className="quiet small" onClick={() => stream!.older()}><Icon name="arrowUp" size={14} />Older lines</button>
    : past === "full" ? <><span>The newest {(20_000).toLocaleString("en")} lines are kept here.</span><button className="small" onClick={() => save(ids)}>Save all of them to a file</button></>
    : <span>The beginning</span>;

  const only = ids.length === 1 ? named.get(ids[0]!) : undefined;
  const silent = stream !== null && ids.every((id) => stream.ended.includes(id));
  const nothing = !ids.length ? <ListState kind="empty" title="No container is chosen" />
    : !stream || (stream.state === "opening" && !kept) ? <div className="dk-logs-opening" role="status" aria-label="Opening the logs">{Array.from({ length: 12 }, (_, index) => <i key={index} style={{ width: `${26 + ((index * 41) % 58)}%` }} />)}</div>
    : stream.state === "failed" && !kept ? <ListState kind="error" title="The logs could not be read" text={stream.problem} action={{ label: "Try again", icon: "refresh", run: () => model.connect() }} />
    : !kept ? <ListState kind="empty" title="Nothing was printed yet" text={silent ? `${only ?? "None of them"} ${only ? "does not run" : "runs"}. What is printed once it is started appears here.` : "New lines appear here as they come."} />
    : view.length ? null
    : model.after && !arranged.lines ? <ListState kind="empty" title="Cleared" text="New lines appear here as they come." action={{ label: "Show what was before", icon: "undo", run: () => model.unclear() }} />
    : <ListState kind="empty" title="No line matches" text={[model.only && model.query && `“${model.query}”`, model.level !== "all" && level.label.toLowerCase(), model.container && `only ${named.get(model.container) ?? "one container"}`].filter(Boolean).join(", ")} action={{ label: "Show all lines", run: () => model.unfilter() }} />;

  // With many lines a second only the lines are drawn anew, not the bar over them.
  const bar = useMemo(() => (
    <div className="dk-logs-bar" role="toolbar" aria-label="Logs">
      {lead}
      <Find model={model} main={!compact && !large} />
      <button className={`level ${model.level === "all" ? "quiet" : ""}`} title="Which levels are shown" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, levels(model), { start: true })}>{level.label}<Icon name="chevronDown" size={14} /></button>
      <span className="grow" />
      <span className="wide">
        <IconButton icon="clock" label="Times" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, times())} />
        <IconButton icon="wrap" label={wrap ? "Long lines on one row (W)" : "Wrap long lines (W)"} className={`quiet ${wrap ? "on" : ""}`} aria-pressed={wrap} onClick={() => looks.set({ wrap: !wrap })} />
        <IconButton icon="copy" label="Copy" aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, copies(model, named, many))} />
        <IconButton icon="download" label="Save everything to a file" disabled={!ids.length} onClick={(event) => { if (inApp) openMenu(event.currentTarget, saves(ids)); else void save(ids); }} />
        <IconButton icon="clearLines" label="Clear the view" disabled={!view.length} onClick={() => model.clear()} />
        {enlarge ? <IconButton icon="fit" label="Larger view" onClick={enlarge} /> : null}
      </span>
      <IconButton icon="more" label="More" className="quiet narrow" data-more-logs aria-haspopup="menu" onClick={(event) => openMenu(event.currentTarget, more())} />
      <button className={`follow ${following ? "on" : ""}`} aria-pressed={following} title={following ? "New lines are followed. Click to stay here (F)" : "Go to the newest line and follow (F)"} onClick={() => (following ? model.pause() : model.follow())}><Icon name={following ? "pause" : "toEnd"} size={14} />{following ? "Following" : "Follow"}</button>
    </div>
  ), [model, lead, compact, large, level, wrap, shownTimes, named, following, view.length > 0, enlarge !== undefined, model.query, model.only, model.current, model.search, arranged.hits.length]);

  return (
    <div className={`dk-logs ${compact ? "compact" : ""} ${large ? "large" : ""}`} ref={box} onKeyDown={(event) => { if (press(event, true)) { event.preventDefault(); event.stopPropagation(); } }}>
      {bar}
      {kept ? <Strip model={model} version={version} /> : null}
      {model.container ? <div className="dk-logs-only"><Marker id={model.container} /><span className="truncate">Only {named.get(model.container)}</span><IconButton icon="x" label="All containers again" className="quiet small" onClick={() => model.set({ container: "" })} /></div> : null}
      {stream?.state === "again" ? <div className="dk-logs-note" role="status"><span className="spinner" /><span className="truncate" title={stream.problem}>The connection to these logs was lost. Trying again; no line is lost.</span></div> : null}
      <div className="dk-logs-body">
        {nothing ?? <Lines model={model} names={named} many={many} times={shownTimes} wrap={wrap} brief={brief && shownTimes !== "off"} wide={wide} top={top} />}
        {!nothing && !following ? <button className="dk-log-newest" onClick={() => model.follow()} title="End"><Icon name="toEnd" size={14} />Jump to newest{model.came ? <span className="faint num">{model.came.toLocaleString("en")} new</span> : null}</button> : null}
      </div>
    </div>
  );
}

function Large({ title, gone, close, ...body }: BodyProps & { title: string; gone: () => void; close: () => void }) {
  useEffect(() => gone, []);
  return <><header className="dk-logs-head"><h1 id="dialog-title" className="truncate">{title}</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></header><Body {...body} large /></>;
}

/** Shows the logs of these containers, together when there are several. `lead` is put first in the bar. */
export function LogView({ ids, names, compact, lead }: { ids: string[]; names: LogNames; /** In a narrow panel. */ compact?: boolean; lead?: ReactNode }) {
  const model = useLogModel(ids);
  // The larger view shows the same model, so it begins where this one is and leaves it where it got to.
  const [large, setLarge] = useState(false);
  const dialog = useRef<{ close: () => void } | null>(null);
  useEffect(() => () => dialog.current?.close(), []);
  const enlarge = () => {
    setLarge(true);
    dialog.current = openDialog((close) => <Large model={model} ids={ids} names={names} title={ids.length === 1 ? `Logs of ${names[ids[0]!]?.name ?? "a container"}` : `Logs of ${ids.length} containers`} gone={() => setLarge(false)} close={close} />, "dk-logs-dialog");
  };
  if (large) return <div className="dk-logs elsewhere"><p className="faint">Shown in the larger view.</p></div>;
  return <Body model={model} ids={ids} names={names} compact={compact} lead={lead} enlarge={enlarge} />;
}

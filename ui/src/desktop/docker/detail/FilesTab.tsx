// The files in a container or a volume: a folder at a time, with the file that is open beside
// or over it. Used by a container's panel and by a volume's.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconButton, ListState } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { confirmAction, copyText, openDialog, openMenu, toast, type MenuEntry } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { formatAgo } from "../../../lib/format";
import { arrowList } from "../../../lib/keys";
import { FileIcon } from "../../code/FileIcon";
import { openFolder } from "../../state";
import { act, jobEnd, say, send, sendJob } from "../actions";
import { goTo, useDocker, type FileList, type FileRow, type MountRow } from "../data";
import { bytes, plural } from "../format";
import { FileView, hasDraft } from "./FileView";

export type FileSource = { container: string } | { volume: string };

interface Kept { path: string; file: string; lists: Map<string, FileList> }
/** Where the user is in each container and volume, and the folders that were read: coming back shows them at once while they are read again. */
const kept = new Map<string, Kept>();
function keptOf(key: string): Kept {
  let found = kept.get(key);
  if (!found) { kept.set(key, (found = { path: "/", file: "", lists: new Map() })); if (kept.size > 30) kept.delete(kept.keys().next().value!); }
  return found;
}

const join = (folder: string, name: string): string => (folder === "/" ? `/${name}` : `${folder}/${name}`);
const upOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";
const last = (path: string): string => path.split("/").at(-1) ?? "";
/** "/a/../b//c/" as it is meant. Relative to the folder that is open when it does not begin with "/". */
const tidy = (typed: string, from: string): string => {
  const parts: string[] = [];
  for (const part of (typed.startsWith("/") ? typed : `${from}/${typed}`).split("/")) if (part === "..") parts.pop(); else if (part && part !== ".") parts.push(part);
  return `/${parts.join("/")}`;
};
const isWindows = (path: string) => /^[A-Za-z]:\\/.test(path);
const NO_MOUNTS: MountRow[] = [];

// ---------------- the path ----------------

function PathBar({ path, root, go, children }: { path: string; root: string; go: (path: string) => void; children: ReactNode }) {
  const [typing, setTyping] = useState(false);
  const strip = useRef<HTMLDivElement>(null);
  const parts = path.split("/").filter(Boolean);
  useLayoutEffect(() => { if (strip.current) strip.current.scrollLeft = strip.current.scrollWidth; }, [path, typing]);
  return (
    <div className="dk-path">
      <IconButton icon="arrowUp" label="One folder up (Backspace)" className="quiet small" disabled={path === "/"} onClick={() => go(upOf(path))} />
      {typing ? (
        <form onSubmit={(event) => { event.preventDefault(); setTyping(false); go(tidy(String(new FormData(event.currentTarget).get("path") ?? "").trim(), path)); }}>
          <input name="path" type="text" className="mono" defaultValue={path} autoFocus spellCheck={false} aria-label="Path" onFocus={(event) => event.target.select()} onBlur={() => setTyping(false)} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setTyping(false); } }} />
        </form>
      ) : (
        <div className="crumbs" ref={strip} title="Click beside the path to type one" onClick={(event) => { if (event.target === event.currentTarget) setTyping(true); }}>
          <button className={parts.length ? "" : "on"} onClick={() => go("/")}>{root}</button>
          {parts.map((part, index) => <span key={index}>{index || root !== "/" ? <span className="faint" aria-hidden="true">/</span> : null}<button className={index === parts.length - 1 ? "on" : ""} onClick={() => (index === parts.length - 1 ? setTyping(true) : go(`/${parts.slice(0, index + 1).join("/")}`))}>{part}</button></span>)}
        </div>
      )}
      <IconButton icon="pencil" label="Type a path" className="quiet small" onClick={() => setTyping(true)} />
      {children}
    </div>
  );
}

// ---------------- dialogs ----------------

/** Asks for a name. Stays open, with what is wrong with it, until it was taken. */
function NameDialog({ title, start = "", action, text, run, close }: { title: string; start?: string; action: string; text?: string; run: (name: string) => Promise<unknown>; close: () => void }) {
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form onSubmit={async (event) => {
      event.preventDefault();
      const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
      if (!name || name === start) return name ? close() : setProblem("Type a name.");
      if (name.includes("/")) return setProblem("A name has no / in it.");
      setBusy(true);
      try { await run(name); close(); } catch (err) { setProblem((err as Error).message); setBusy(false); }
    }}>
      <div className="dialog-body">
        <h1 id="dialog-title">{title}</h1>
        {/* A file's name without its ending is what is usually changed. */}
        <input name="name" type="text" defaultValue={start} autoFocus spellCheck={false} aria-label="Name" aria-invalid={Boolean(problem)} onFocus={(event) => event.target.setSelectionRange(0, start.lastIndexOf(".") > 0 ? start.lastIndexOf(".") : start.length)} onChange={() => setProblem("")} />
        {problem ? <p className="bad-text" role="alert">{problem}</p> : text ? <p className="muted">{text}</p> : null}
      </div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit" disabled={busy}>{action}</button></div>
    </form>
  );
}

function PathsDialog({ to, run, close }: { to: string; run: (paths: string[]) => void; close: () => void }) {
  const [text, setText] = useState("");
  const paths = text.split("\n").map((line) => line.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  return (
    <form onSubmit={(event) => { event.preventDefault(); if (paths.length) { close(); run(paths); } }}>
      <div className="dialog-body">
        <h1 id="dialog-title">Copy into {to}</h1>
        <p className="muted">Files or folders of this computer by their whole path, one on a line.</p>
        <textarea className="mono" rows={4} value={text} autoFocus spellCheck={false} aria-label="Paths" placeholder={"C:\\Users\\you\\file.txt"} onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit" disabled={!paths.length}>Copy</button></div>
    </form>
  );
}

// ---------------- rows ----------------

type By = "name" | "size" | "modifiedAt";

const Entry = memo(function Entry({ row, path, mount, draft, open, chosen, choose, show, menu }: { row: FileRow; path: string; mount: MountRow | undefined; draft: boolean; open: boolean; chosen: boolean; choose: (path: string) => void; show: (row: FileRow, path: string) => void; menu: (anchor: HTMLElement, row: FileRow, path: string) => void }) {
  return (
    <div className={`dk-row dk-entry ${open ? "open" : ""} ${chosen ? "chosen" : ""}`} data-row data-path={path} role="row" tabIndex={0} aria-selected={chosen} onFocus={() => choose(path)} onDoubleClick={() => show(row, path)}
      onContextMenu={(event) => { event.preventDefault(); event.currentTarget.focus(); menu(event.currentTarget.querySelector<HTMLElement>("[data-more]")!, row, path); }}>
      <span className="name"><FileIcon path={row.name} kind={row.kind === "folder" ? "dir" : "file"} /><span className="truncate" title={row.name}>{row.name}</span>
        {row.kind === "link" ? <span className="faint truncate" title={`A link to ${row.link}`}>→ {row.link}</span> : null}
        {draft ? <span className="faint">Not saved</span> : null}
        {mount ? (
          <button className="dk-mount" title={mount.type === "volume" ? `The volume ${mount.name}` : `${mount.source}\nA folder of this computer`} onDoubleClick={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); if (mount.type === "volume") goTo("volume", mount.name); else if (isWindows(mount.source)) void openFolder(mount.source); }}>
            <Icon name={mount.type === "volume" ? "disk" : mount.type === "tmpfs" ? "bolt" : "screen"} size={14} /><span className="truncate">{mount.type === "volume" ? mount.name : mount.type === "tmpfs" ? "In memory" : mount.source}</span>
          </button>
        ) : null}</span>
      <span className="right num">{row.kind === "file" ? bytes(row.size) : ""}</span>
      <span className="when num" title={row.modifiedAt ? new Date(row.modifiedAt).toLocaleString() : undefined}>{row.modifiedAt ? formatAgo(row.modifiedAt) : ""}</span>
      <span className="mode mono">{row.mode}</span>
      <span className="dk-actions"><IconButton icon="more" label={`More for ${row.name}`} className="quiet small" data-more tabIndex={-1} onClick={(event) => { event.stopPropagation(); menu(event.currentTarget, row, path); }} /></span>
    </div>
  );
});

// ---------------- all of it ----------------

export function FileBrowser({ source }: { source: FileSource }) {
  const id = "container" in source ? source.container : source.volume;
  const ask: Record<string, string> = "container" in source ? { container: id } : { volume: id };
  const at = `${"container" in source ? "c" : "v"}:${id}`;
  const own = keptOf(at);
  const box = useDocker((state) => ("container" in source ? state.containers.find((row) => row.id === id) : undefined));
  const mounts = box?.mounts ?? NO_MOUNTS;
  const [path, setPath] = useState(own.path);
  const [file, setFile] = useState(own.file);
  const [turn, setTurn] = useState(0);
  const [read, setRead] = useState<{ path: string; list?: FileList; error: string }>({ path: "", error: "" });
  const [sort, setSort] = useState<{ by: By; down: boolean }>({ by: "name", down: false });
  const [filter, setFilter] = useState<string | null>(null);
  const [chosen, setChosen] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const wanted = useRef("");
  /** A file was opened by the user, not found open when coming back: the keyboard goes along into it. */
  const follow = useRef(false);
  const first = () => setTimeout(() => scroll.current?.querySelector<HTMLElement>("[data-row]")?.focus());
  own.path = path;
  own.file = file;

  // ---- reading ----
  useEffect(() => {
    let over = false;
    bridge.get<FileList>(`/docker/files?${new URLSearchParams({ ...ask, path })}`).then(
      (list) => { own.lists.set(path, list); if (own.lists.size > 60) own.lists.delete(own.lists.keys().next().value!); if (!over) setRead({ path, list, error: "" }); },
      (err: Error) => { if (!over) setRead({ path, error: err.message }); },
    );
    return () => { over = true; };
  }, [at, path, turn, box?.state === "running"]);
  const busy = read.path !== path;
  const list = (busy ? undefined : read.list) ?? own.lists.get(path);
  const error = busy ? "" : read.error;
  const again = () => setTurn((now) => now + 1);

  const rows = useMemo(() => {
    const words = (filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const found = (list?.entries ?? []).filter((row) => words.every((word) => row.name.toLowerCase().includes(word)));
    const value = (row: FileRow) => (sort.by === "name" ? 0 : row[sort.by] ?? 0);
    return found.sort((a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || (sort.by === "name" ? a.name.localeCompare(b.name, undefined, { numeric: true }) * (sort.down ? -1 : 1) : (value(a) - value(b)) * (sort.down ? -1 : 1)));
  }, [list, filter, sort]);

  // ---- going about ----
  const go = useCallback((to: string) => {
    // Going up, the folder that was left is the one under the cursor.
    wanted.current = own.path.startsWith(to === "/" ? "/" : `${to}/`) && own.path !== to ? `/${own.path.split("/").slice(1, to.split("/").filter(Boolean).length + 2).join("/")}` : "first";
    setFilter(null);
    setFile("");
    setPath(to);
  }, [own]);
  useEffect(() => {
    if (!wanted.current || !list || busy) return;
    const rowsNow = [...(scroll.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    const to = rowsNow.find((row) => row.dataset.path === wanted.current) ?? rowsNow[0];
    wanted.current = "";
    if (to) { to.focus({ preventScroll: true }); to.scrollIntoView({ block: "nearest" }); } else scroll.current?.focus();
  }, [list, busy]);
  useEffect(() => arrowList(scroll.current!, "[data-row]"), []);
  // Down from the panel's tabs goes into this list, not into the one the panel stands beside.
  useEffect(() => {
    const panel = scroll.current!.closest<HTMLElement>(".dk-panel");
    const onKey = (event: KeyboardEvent) => { if (event.key === "ArrowDown" && (event.target as HTMLElement).matches("[role=tab]")) { event.preventDefault(); event.stopPropagation(); first(); } };
    panel?.addEventListener("keydown", onKey);
    return () => panel?.removeEventListener("keydown", onKey);
  }, []);

  const mountOf = (where: string): MountRow | undefined => mounts.filter((mount) => where === mount.target || where.startsWith(`${mount.target}/`)).sort((a, b) => b.target.length - a.target.length)[0];
  const here = mountOf(path);
  const show = useCallback(async (row: FileRow, where: string) => {
    if (row.kind === "folder") return go(where);
    follow.current = true;
    if (row.kind !== "link") return setFile(where);
    // A link says where it leads, not to what: a folder is tried first.
    try { const found = await bridge.get<FileList>(`/docker/files?${new URLSearchParams({ ...ask, path: where })}`); own.lists.set(where, found); go(where); } catch (err) { if (/not a folder/i.test((err as Error).message)) setFile(where); else say(err); }
  }, [at, go]);

  /** What becomes of a change there: the words a person needs before they make one. */
  const fate = (where: string): string => {
    if ("volume" in source) return `It is in the volume ${id} and stays there. There is no earlier version to go back to.`;
    const mount = mountOf(where);
    if (mount?.type === "volume") return `It is in the volume ${mount.name}, which outlives the container. There is no earlier version to go back to.`;
    if (mount?.type === "bind") return `This is ${mount.source} on this computer: the file there changes too.`;
    if (mount?.type === "tmpfs") return "It is kept in memory only and is gone when the container stops.";
    return "It is one of the container's own files. The change is lost when the container is made anew; to keep it, change the image or keep this path in a volume.";
  };

  // ---- doing ----
  const upload = useCallback((paths: string[], folder: string) => {
    if (!paths.length) return;
    const there = new Set((own.lists.get(folder)?.entries ?? []).map((row) => row.name));
    const taken = paths.map((one) => one.split(/[\\/]/).filter(Boolean).at(-1) ?? "").filter((name) => there.has(name));
    const run = async () => { const job = await sendJob("/files/upload", { ...ask, path: folder, from: paths }); if (job && (await jobEnd(job))?.state === "done") again(); };
    if (taken.length) confirmAction(`Replace ${taken.length === 1 ? taken[0] : plural(taken.length, "file")}?`, `${folder} already has ${taken.slice(0, 4).join(", ")}${taken.length > 4 ? ` and ${taken.length - 4} more` : ""}. Files of the same name are overwritten; others in a folder stay.`, "Replace", run);
    else void run();
  }, [at]);
  // Files let go of over the app. Windows gives them to the app, not to the page, so they come as an event with their paths.
  useEffect(() => bridge.listen<{ paths?: string[] }>("tauri://drag-drop", ({ paths }) => { if (paths?.length && scroll.current?.offsetParent) upload(paths, own.path); }), [upload]);
  const byPath = () => openDialog((close) => <PathsDialog to={path} run={(paths) => upload(paths, path)} close={close} />, "medium");
  const pick = async (kind: "files" | "folder") => {
    try {
      const paths = kind === "files" ? await bridge.pickFiles() : await bridge.pickFolder().then((folder) => (folder ? [folder] : null));
      if (paths) upload(paths, path); else if (kind === "files") byPath();
    } catch (err) { say(err); }
  };
  const download = useCallback(async (where: string) => { if (await sendJob("/files/download", { ...ask, path: where })) toast(`${last(where) || "Everything"} is copied to your Downloads folder`); }, [at]);
  const make = (kind: "file" | "folder") => openDialog((close) => <NameDialog title={kind === "file" ? "New file" : "New folder"} text={`In ${path}`} action="Make it" close={close} run={async (name) => {
    if (kind === "file" && own.lists.get(path)?.entries.some((row) => row.name === name)) throw new Error(`There is already something called ${name}.`);
    await bridge.post(kind === "file" ? "/docker/files/write" : "/docker/files/folder", { ...ask, path: join(path, name), ...(kind === "file" ? { text: "" } : {}) });
    wanted.current = join(path, name);
    again();
    if (kind === "file") setFile(join(path, name));
  }} />, "confirm");
  const rename = (row: FileRow, where: string) => openDialog((close) => <NameDialog title={`Rename ${row.name}`} start={row.name} action="Rename" close={close} run={async (name) => { await bridge.post("/docker/files/rename", { ...ask, path: where, to: name }); wanted.current = join(upOf(where), name); if (own.file === where) setFile(""); again(); }} />, "confirm");
  const remove = (row: FileRow, where: string) => {
    const mount = mountOf(where);
    const place = "volume" in source ? `the volume ${id}` : mount?.type === "volume" ? `the volume ${mount.name}` : mount?.type === "bind" ? `${mount.source} on this computer` : box?.name ?? "the container";
    confirmAction(`Delete ${row.name}?`, `${row.kind === "folder" ? "The folder and everything in it" : row.kind === "link" ? "The link" : "It"} is deleted from ${place} at once. There is no bin to take it back from.`, "Delete", async () => {
      const answer = await send<{ pending?: boolean }>("/files/delete", { ...ask, path: where });
      if (!answer) return;
      if (answer.pending) toast("It is large: deleting goes on in the container");
      if (own.file === where || own.file.startsWith(`${where}/`)) setFile("");
      again();
    });
  };
  const readOnly = Boolean(here && !here.writable);
  const entries = (row: FileRow, where: string): MenuEntry[] => {
    const mount = mounts.find((entry) => entry.target === where);
    return [
      { label: "Open", icon: row.kind === "folder" ? "folder" : "file", run: () => show(row, where) },
      { label: "Copy to this computer", icon: "download", hint: "Downloads", run: () => download(where) },
      { label: "Copy its path", icon: "copy", run: () => copyText(where, "Path copied") },
      row.kind === "link" && { label: "Copy where it leads", icon: "copy", run: () => copyText(row.link, "Path copied") },
      mount?.type === "volume" && { label: "Show the volume", icon: "disk", run: () => goTo("volume", mount.name) },
      mount?.type === "bind" && isWindows(mount.source) && { label: "Open it on this computer", icon: "open", run: () => openFolder(mount.source) },
      "-",
      { label: "Rename", icon: "pencil", hint: "F2", disabled: readOnly || Boolean(mount), run: () => rename(row, where) },
      { label: "Delete", icon: "trash", hint: "Del", danger: true, disabled: readOnly || Boolean(mount), run: () => remove(row, where) },
    ];
  };
  const latest = useRef(entries);
  latest.current = entries;
  const menu = useCallback((anchor: HTMLElement, row: FileRow, where: string) => openMenu(anchor, latest.current(row, where)), []);

  const onKey = (event: React.KeyboardEvent) => {
    const from = (event.target as HTMLElement).closest<HTMLElement>("[data-row]");
    const row = from && rows.find((entry) => join(path, entry.name) === from.dataset.path);
    if (event.key === "Backspace" && path !== "/") { event.preventDefault(); return go(upOf(path)); }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (row && event.target === from) {
      const where = join(path, row.name);
      const mounted = mounts.some((entry) => entry.target === where);
      if (event.key === "Enter") { event.preventDefault(); return void show(row, where); }
      if (event.key === "F2" && !readOnly && !mounted) { event.preventDefault(); return rename(row, where); }
      if (event.key === "Delete" && !readOnly && !mounted) { event.preventDefault(); return remove(row, where); }
    }
    // Letters narrow the folder to what has them in its name.
    if (event.key.length === 1 && event.key !== " " && event.key !== "/" && filter === null) { event.preventDefault(); setFilter(event.key); }
  };

  const heads: { id: By; label: string; className: string }[] = [{ id: "name", label: "Name", className: "" }, { id: "size", label: "Size", className: "right" }, { id: "modifiedAt", label: "Changed", className: "when" }];
  const stopped = box && box.state !== "running" && box.state !== "paused";
  return (
    <div className={`dk-files ${file ? "with-file" : ""}`}>
      <div className="dk-files-list">
        <PathBar path={path} root={"volume" in source ? id : "/"} go={go}>
          <IconButton icon="search" label="Find in this folder (type)" className={`quiet small ${filter !== null ? "on" : ""}`} onClick={() => setFilter(filter === null ? "" : null)} />
          <IconButton icon="refresh" label="Read it again" className="quiet small" onClick={again} />
          <IconButton icon="plus" label="New, or copy something here" className="quiet small" disabled={readOnly} onClick={(event) => openMenu(event.currentTarget, [
            { label: "New folder", icon: "folderPlus", run: () => make("folder") }, { label: "New file", icon: "filePlus", run: () => make("file") }, "-",
            { label: "Copy files here", icon: "upload", run: () => pick("files") }, { label: "Copy a folder here", icon: "folder", run: () => pick("folder") }, { label: "Copy by path", icon: "terminal", run: byPath }, "-",
            { label: "Copy this folder to this computer", icon: "download", run: () => download(path) },
          ])} />
        </PathBar>
        {here ? <p className="dk-files-place"><Icon name={here.type === "volume" ? "disk" : "screen"} size={14} />{here.type === "volume" ? <span className="truncate">In the volume <button className="link" onClick={() => goTo("volume", here.name)}>{here.name}</button></span> : here.type === "bind" ? <span className="truncate" title={here.source}>{isWindows(here.source) ? <button className="link" onClick={() => openFolder(here.source + path.slice(here.target.length).replace(/\//g, "\\"))}>{here.source}</button> : here.source} on this computer</span> : <span>In memory only</span>}{here.writable ? null : <span className="faint">Read only</span>}</p> : null}
        {filter !== null ? <div className="dk-files-filter"><Icon name="search" size={14} /><input type="text" value={filter} autoFocus spellCheck={false} placeholder="Find in this folder" aria-label="Find in this folder" onChange={(event) => setFilter(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFilter(null); first(); }
          if (event.key === "ArrowDown") { event.preventDefault(); first(); }
          if (event.key === "Enter" && rows[0]) { event.preventDefault(); void show(rows[0], join(path, rows[0].name)); }
        }} /><span className="faint num">{rows.length} of {list?.entries.length ?? 0}</span></div> : null}
        <div className="dk-cols dk-entry" role="row">{heads.map((head) => <span key={head.id} className={head.className} role="columnheader" aria-sort={sort.by === head.id ? (sort.down ? "descending" : "ascending") : "none"}><button className={sort.by === head.id ? "on" : ""} onClick={() => setSort({ by: head.id, down: sort.by === head.id ? !sort.down : head.id !== "name" })}>{head.label}{sort.by === head.id ? <Icon name={sort.down ? "chevronDown" : "chevronUp"} size={14} /> : null}</button></span>)}<span className="mode">Rights</span><span /></div>
        <div className={`dk-scroll ${busy && list ? "busy" : ""}`} ref={scroll} data-docker-list tabIndex={-1} role="grid" aria-label={`Files in ${path}`} aria-busy={busy} onKeyDown={onKey}>
          {error && !list ? <ListState kind="error" title={/no such|there is no/i.test(error) ? "There is nothing there" : "It could not be read"} text={error} action={path === "/" ? { label: "Try again", icon: "refresh", run: again } : { label: "Go to the top", icon: "arrowUp", run: () => go("/") }} />
            : !list ? <div className="skeleton rows">{[42, 28, 51, 36, 45, 30].map((width, index) => <i key={index} style={{ width: `${width}%` }} />)}</div>
            : (
              <>
                {error ? <p className="dk-files-place bad-text">{error}</p> : null}
                {rows.map((row) => { const where = join(path, row.name); return <Entry key={row.name} row={row} path={where} mount={mounts.find((mount) => mount.target === where)} draft={hasDraft(`${id}:${where}`)} open={file === where} chosen={chosen === where} choose={setChosen} show={show} menu={menu} />; })}
                {rows.length ? null : list.entries.length ? <ListState kind="empty" title="Nothing matches" text={`Nothing here has “${filter}” in its name.`} action={{ label: "Show everything", run: () => setFilter(null) }} /> : <ListState kind="empty" title="This folder is empty" text={readOnly ? "It can only be read." : "Files can be copied into it from this computer."} action={readOnly ? null : { label: "Copy files here", icon: "upload", run: () => pick("files") }} />}
                {list.more || list.note ? <p className="dk-files-more">{list.note || `Only the first ${list.entries.length.toLocaleString()} are shown. Type a path, or use the terminal, for the rest.`}{list.note && stopped ? <button className="small" disabled={Boolean(box.doing)} onClick={() => act([box], "start")}><Icon name="play" size={14} />Start it</button> : null}</p> : null}
              </>
            )}
        </div>
      </div>
      {file ? <FileView key={`${at}:${file}`} path={file} ask={ask} stamp={turn} follow={follow} locked={mountOf(file)?.writable === false ? "This place can only be read." : ""} fate={fate(file)} close={() => { const was = file; setFile(""); setTimeout(() => scroll.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(was)}"]`)?.focus()); }} saved={again} download={() => download(file)} /> : null}
    </div>
  );
}

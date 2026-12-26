// The file tree: every open folder with what is in it, read a folder at a time as it is opened.
// It shows what git says of each file, and follows the disk while agents write to it.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, openMenu, toast, type MenuEntry } from "../../components/overlay";
import { saved } from "../../lib/storage";
import { createStore, useStore } from "../../lib/store";
import { newTerminal } from "./terminal";
import { fileName, ide, joinPath, NotRecycled, parentOf, pathKey, relativeTo, type Entry, type GitStatus, type Root } from "./api";
import { renameBuffer } from "./buffers";
import { ui } from "./commands";
import { FileIcon } from "./FileIcon";
import { AgentOn, usePresence } from "./presence";
import { activeTab, code, findFileTab, useCode } from "./state";
import { closeFolder, closeTab, newTaskIn, openFile, openHistory, pickFolder } from "./workbench";

interface TreeState {
  /** What is in each folder that was read, by pathKey. */
  children: Record<string, Entry[]>;
  failed: Record<string, string>;
  expanded: Record<string, boolean>;
  selected: string | null;
  /** A name being typed: for a new file or folder in `parent`, or a new name for `path`. */
  editing: { kind: "file" | "dir" | "rename"; parent: string; path?: string } | null;
}

const tree = createStore<TreeState>({ children: {}, failed: {}, expanded: saved.get<Record<string, boolean>>("code.expanded", {}), selected: null, editing: null });
tree.subscribe(() => saved.set("code.expanded", tree.get().expanded));

async function load(path: string): Promise<void> {
  const key = pathKey(path);
  try {
    const { entries } = await ide.list(path);
    tree.set((state) => ({ children: { ...state.children, [key]: entries }, failed: Object.fromEntries(Object.entries(state.failed).filter(([other]) => other !== key)) }));
  } catch (err) {
    tree.set((state) => ({ failed: { ...state.failed, [key]: String((err as Error)?.message ?? err) }, children: Object.fromEntries(Object.entries(state.children).filter(([other]) => other !== key)) }));
  }
}

function setExpanded(path: string, open: boolean): void {
  const key = pathKey(path);
  tree.set((state) => ({ expanded: { ...state.expanded, [key]: open } }));
  if (open && !tree.get().children[key]) void load(path);
}

/** Opens every folder on the way to a file and selects it, so the tree shows where the file is. */
export function revealInTree(path: string): void {
  const root = code.get().roots.find((candidate) => relativeTo(candidate.path, path) !== undefined);
  if (!root) return;
  let folder = parentOf(path);
  const open: string[] = [];
  while (pathKey(folder).length >= pathKey(root.path).length) {
    open.push(folder);
    if (pathKey(folder) === pathKey(root.path)) break;
    folder = parentOf(folder);
  }
  for (const each of open) setExpanded(each, true);
  tree.set({ selected: path });
  setTimeout(() => document.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" }), 150);
}

interface Row { path: string; name: string; kind: "file" | "dir"; depth: number; root: Root; isRoot?: boolean; ignored?: boolean; link?: boolean; note?: string; input?: TreeState["editing"] }

const MAX_SHOWN = 3000;

function rowsOf(roots: Root[], state: TreeState, showIgnored: boolean): Row[] {
  const rows: Row[] = [];
  const walk = (folder: string, depth: number, root: Root) => {
    const key = pathKey(folder);
    if (state.editing && state.editing.kind !== "rename" && pathKey(state.editing.parent) === key) rows.push({ path: `${folder}\\`, name: "", kind: state.editing.kind, depth, root, input: state.editing });
    const entries = state.children[key];
    if (!entries) {
      rows.push({ path: `${folder}\\…`, name: "", kind: "file", depth, root, note: state.failed[key] ?? "Reading…" });
      return;
    }
    let shown = 0;
    for (const entry of entries) {
      if (entry.ignored && !showIgnored) continue;
      if (++shown > MAX_SHOWN) { rows.push({ path: `${folder}\\…more`, name: "", kind: "file", depth, root, note: `${entries.length - MAX_SHOWN} more are not shown` }); break; }
      const path = joinPath(folder, entry.name);
      const renaming = state.editing?.kind === "rename" && state.editing.path && pathKey(state.editing.path) === pathKey(path);
      rows.push({ path, name: entry.name, kind: entry.kind, depth, root, ignored: entry.ignored, link: entry.link, ...(renaming ? { input: state.editing } : {}) });
      if (entry.kind === "dir" && state.expanded[pathKey(path)]) walk(path, depth + 1, root);
    }
  };
  for (const root of roots) {
    rows.push({ path: root.path, name: root.name, kind: "dir", depth: 0, root, isRoot: true });
    // A folder that was never touched is shown open: there is nothing else to see until it is.
    if (state.expanded[pathKey(root.path)] !== false) walk(root.path, 1, root);
  }
  return rows;
}

/** How git sees each changed file and each folder that has changed files in it, by pathKey. */
function gitMarks(git: Record<string, GitStatus | null>): Map<string, string> {
  const marks = new Map<string, string>();
  for (const status of Object.values(git)) {
    if (!status) continue;
    for (const file of status.files) {
      const kind = file.index === "U" || file.worktree === "U" ? "conflict" : file.index === "?" ? "untracked" : file.worktree === "D" || file.index === "D" ? "deleted" : file.index === "A" ? "added" : "modified";
      const full = joinPath(status.repo, file.path);
      marks.set(pathKey(full), kind);
      let folder = parentOf(full);
      while (pathKey(folder).length >= pathKey(status.repo).length) {
        const key = pathKey(folder);
        if (marks.get(key) === "conflict") break;
        marks.set(key, kind === "conflict" ? "conflict" : (marks.get(key) ?? "changed"));
        if (key === pathKey(status.repo)) break;
        folder = parentOf(folder);
      }
    }
  }
  return marks;
}
const LETTER: Record<string, string> = { modified: "M", added: "A", untracked: "U", deleted: "D", conflict: "!" };

function NameInput({ row }: { row: Row }) {
  const editing = row.input!;
  const done = useRef(false);
  const finish = async (value: string | null) => {
    if (done.current) return;
    done.current = true;
    tree.set({ editing: null });
    const name = value?.trim();
    if (!name || (editing.kind === "rename" && name === row.name)) return;
    if (editing.kind === "rename" && editing.path) {
      const from = editing.path;
      const made = await attempt(() => ide.rename(from, { name }));
      if (!made) return;
      // An open file follows its new name.
      const open = findFileTab(from);
      if (open) {
        const text = renameBuffer(from);
        await closeTab(open.pane.id, open.tab.id);
        const view = await openFile(made.path, { pane: open.pane.id });
        if (view && text !== null) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      }
      void load(parentOf(from));
      tree.set({ selected: made.path });
    } else {
      const made = await attempt(() => ide.create(editing.parent, name, editing.kind === "dir" ? "dir" : "file"));
      if (!made) return;
      await load(editing.parent);
      tree.set({ selected: made.path });
      if (editing.kind === "file") void openFile(made.path);
      else setExpanded(made.path, true);
    }
  };
  return (
    <input className="tree-input" autoFocus defaultValue={editing.kind === "rename" ? row.name : ""} spellCheck={false} aria-label={editing.kind === "rename" ? "New name" : editing.kind === "dir" ? "Folder name" : "File name"}
      onFocus={(event) => { const dot = event.currentTarget.value.lastIndexOf("."); event.currentTarget.setSelectionRange(0, dot > 0 ? dot : event.currentTarget.value.length); }}
      onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter") void finish(event.currentTarget.value); else if (event.key === "Escape") void finish(null); }}
      onBlur={(event) => void finish(event.currentTarget.value)} />
  );
}

/** Starts typing a name for a new file or folder beside (or inside) what is selected. */
export function newInTree(kind: "file" | "dir", at?: { path: string; kind: "file" | "dir" }): void {
  const state = tree.get();
  const target = at ?? (state.selected ? { path: state.selected, kind: isFolder(state.selected) ? ("dir" as const) : ("file" as const) } : undefined);
  const active = activeTab();
  const parent = target ? (target.kind === "dir" ? target.path : parentOf(target.path)) : active ? parentOf(active.path) : code.get().roots[0]?.path;
  if (!parent) { toast("Open a folder first."); return; }
  code.set({ side: "files" });
  setExpanded(parent, true);
  tree.set({ editing: { kind, parent } });
}

function isFolder(path: string): boolean {
  if (code.get().roots.some((root) => pathKey(root.path) === pathKey(path))) return true;
  const siblings = tree.get().children[pathKey(parentOf(path))];
  return siblings?.find((entry) => entry.name.toLowerCase() === fileName(path).toLowerCase())?.kind === "dir";
}

function remove(row: Row): void {
  const removed = () => {
    const open = findFileTab(row.path);
    if (open) { renameBuffer(row.path); void closeTab(open.pane.id, open.tab.id); }
    void load(parentOf(row.path));
  };
  confirmAction(`Delete ${row.name}?`, row.kind === "dir" ? "The folder and everything in it will be moved to the Recycle Bin." : "The file will be moved to the Recycle Bin.", "Delete", async () => {
    try {
      await ide.remove(row.path);
    } catch (err) {
      // Nothing was deleted: the bin cannot take it here. Deleting it for good is the person's choice, asked for plainly.
      if (err instanceof NotRecycled) confirmAction(`Delete ${row.name} for good?`, `${err.message} Deleting it cannot be undone.`, "Delete for good", async () => { if (await attempt(() => ide.remove(row.path, true))) removed(); });
      else {
        toast(String((err as Error)?.message ?? err), "error");
        // Part of a folder may have gone to the bin before Windows stopped: the tree shows what is left.
        void load(parentOf(row.path));
        if (row.kind === "dir") void load(row.path);
      }
      return;
    }
    removed();
  });
}

function menuFor(row: Row): MenuEntry[] {
  const folder = row.kind === "dir" ? row.path : parentOf(row.path);
  const rel = relativeTo(row.root.path, row.path) ?? row.path;
  return [
    row.kind === "file" ? { label: "Open", icon: "open", run: () => void openFile(row.path) } : null,
    row.kind === "file" && row.root.git ? { label: "File history", icon: "clock", run: () => openHistory(row.path) } : null,
    { label: "New file", icon: "plus", run: () => newInTree("file", row) },
    { label: "New folder", icon: "folder", run: () => newInTree("dir", row) },
    "-",
    row.isRoot ? null : { label: "Rename", hint: "F2", run: () => tree.set({ editing: { kind: "rename", parent: parentOf(row.path), path: row.path } }) },
    row.isRoot ? null : { label: "Duplicate", icon: "copy", run: async () => { const made = await attempt(() => ide.copy(row.path)); if (made) { await load(parentOf(row.path)); tree.set({ selected: made.path }); } } },
    row.isRoot ? null : { label: "Delete", icon: "trash", danger: true, run: () => remove(row) },
    row.isRoot ? null : "-",
    { label: "Copy path", run: () => void copyText(row.path, "Path copied") },
    row.isRoot ? null : { label: "Copy relative path", run: () => void copyText(rel, "Path copied") },
    "-",
    { label: row.kind === "dir" ? "New agent task in this folder" : "New agent task about this file", icon: "spark", run: () => void newTaskIn(row.root.path, row.isRoot ? "" : `In ${rel}${row.kind === "dir" ? "/" : ""}: `) },
    { label: "Open a terminal here", icon: "terminal", run: () => newTerminal(folder) },
    row.kind === "file" && row.name.toLowerCase() === "package.json" ? { label: "Run a script…", icon: "play", run: () => ui.openPicker("run", folder) } : null,
    row.kind === "dir" ? { label: "Refresh", icon: "refresh", run: () => void load(row.path) } : null,
    row.isRoot ? "-" : null,
    row.isRoot ? { label: "Close this folder", icon: "x", run: () => void closeFolder(row.path) } : null,
  ];
}

export function Explorer() {
  const roots = useCode((s) => s.roots);
  const git = useCode((s) => s.git);
  const showIgnored = useCode((s) => s.settings.showIgnored);
  const dirty = useCode((s) => s.marks);
  const treeVersion = useCode((s) => s.treeVersion);
  const activePath = useCode((s) => { const pane = s.panes.find((p) => p.id === s.activePane); const tab = pane?.tabs.find((t) => t.id === pane.active); return tab?.path ?? null; });
  const state = useStore(tree, (s) => s);
  const box = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);

  // Folders that are shown and not read yet are read; the roots first.
  useEffect(() => {
    for (const root of roots) {
      if (state.expanded[pathKey(root.path)] === false) continue;
      if (!state.children[pathKey(root.path)] && !state.failed[pathKey(root.path)]) void load(root.path);
    }
    for (const [key, open] of Object.entries(state.expanded)) {
      if (!open || state.children[key] || state.failed[key]) continue;
      const root = roots.find((candidate) => key === pathKey(candidate.path) || key.startsWith(`${pathKey(candidate.path)}\\`));
      // Only folders whose parent is on screen: a remembered folder deep inside a closed one waits.
      if (root && state.children[pathKey(parentOf(key))]) void load(key);
    }
  }, [roots, state.expanded, state.children, state.failed]);

  // The disk changed: the folders that are on screen and were touched are read again.
  useEffect(() => {
    if (!treeVersion) return;
    const changed = code.get().treeChanged;
    for (const key of Object.keys(tree.get().children)) if (!changed || changed.includes(key)) void load(key);
  }, [treeVersion]);

  const rows = useMemo(() => rowsOf(roots, state, showIgnored), [roots, state, showIgnored]);
  const marks = useMemo(() => gitMarks(git), [git]);
  const presence = usePresence();

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).tagName === "INPUT") return;
    const real = rows.filter((row) => !row.note && !row.input);
    const index = real.findIndex((row) => state.selected && pathKey(row.path) === pathKey(state.selected));
    const current = real[index];
    const select = (row: Row | undefined) => { if (row) { tree.set({ selected: row.path }); setTimeout(() => box.current?.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" })); } };
    if (event.key === "ArrowDown") { event.preventDefault(); select(real[Math.min(real.length - 1, index + 1)]); }
    else if (event.key === "ArrowUp") { event.preventDefault(); select(real[Math.max(0, index - 1)]); }
    else if (event.key === "Home") { event.preventDefault(); select(real[0]); }
    else if (event.key === "End") { event.preventDefault(); select(real[real.length - 1]); }
    else if (!current) return;
    else if (event.key === "ArrowRight" && current.kind === "dir") { event.preventDefault(); if (state.expanded[pathKey(current.path)] || (current.isRoot && state.expanded[pathKey(current.path)] !== false)) select(real[index + 1]); else setExpanded(current.path, true); }
    else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const open = current.kind === "dir" && (state.expanded[pathKey(current.path)] || (current.isRoot && state.expanded[pathKey(current.path)] !== false));
      if (open) setExpanded(current.path, false);
      else if (!current.isRoot) select(real.find((row) => pathKey(row.path) === pathKey(parentOf(current.path))));
    }
    else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if (current.kind === "dir") setExpanded(current.path, !(state.expanded[pathKey(current.path)] ?? current.isRoot)); else void openFile(current.path, { preview: event.key === " " }); }
    else if (event.key === "F2" && !current.isRoot) { event.preventDefault(); tree.set({ editing: { kind: "rename", parent: parentOf(current.path), path: current.path } }); }
    else if (event.key === "Delete" && !current.isRoot) { event.preventDefault(); remove(current); }
    else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); const element = box.current?.querySelector<HTMLElement>(".tree-row.selected"); if (element) openMenu(element, menuFor(current)); }
  };

  const click = (row: Row, event: MouseEvent) => {
    tree.set({ selected: row.path });
    if (row.kind === "dir") setExpanded(row.path, !(state.expanded[pathKey(row.path)] ?? row.isRoot));
    else void openFile(row.path, { preview: event.detail < 2, focus: event.detail >= 2 });
  };

  if (!roots.length) {
    return <div className="side-body"><ListState kind="empty" title="No folder is open" text="Open a project to see its files." action={{ label: "Open a folder", icon: "folder", run: () => void pickFolder() }} /></div>;
  }
  return (
    <div className={`side-body tree ${scrolled ? "scrolled" : ""}`} ref={box} role="tree" aria-label="Files" tabIndex={0} onKeyDown={move} onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
      onFocus={() => { if (!state.selected && rows[0]) tree.set({ selected: activePath ?? rows[0].path }); }}>
      {rows.map((row) => {
        if (row.note) return <div key={row.path} className="tree-row note" style={{ paddingLeft: 8 + row.depth * 14 }}>{row.note}</div>;
        const key = pathKey(row.path);
        const open = row.kind === "dir" && (state.expanded[key] ?? Boolean(row.isRoot));
        const mark = marks.get(key);
        // The agent working on this file now, or (for a folder) that one is working somewhere inside.
        const agentHere = row.kind === "file" ? presence.files.get(key) : undefined;
        const agentInside = row.kind === "dir" && !row.isRoot && presence.folders.has(key);
        const selected = state.selected !== null && pathKey(state.selected) === key;
        const classes = ["tree-row", row.isRoot ? "root" : "", selected ? "selected" : "", activePath && pathKey(activePath) === key ? "active" : "", row.ignored ? "ignored" : "", mark ? `git-${mark}` : ""].filter(Boolean).join(" ");
        if (row.input && row.input.kind !== "rename") {
          return <div key="new" className="tree-row editing" style={{ paddingLeft: 8 + row.depth * 14 }}><span className="twist" /><FileIcon path={row.kind === "dir" ? "" : "new"} kind={row.kind} /><NameInput row={row} /></div>;
        }
        return (
          <div key={row.path} className={classes} role="treeitem" aria-level={row.depth + 1} aria-selected={selected} aria-expanded={row.kind === "dir" ? open : undefined} style={{ paddingLeft: 8 + row.depth * 14 }} title={row.isRoot ? row.path : undefined}
            onClick={(event) => click(row, event)}
            onContextMenu={(event) => { event.preventDefault(); tree.set({ selected: row.path }); openMenu(event.currentTarget, menuFor(row)); }}>
            <span className="twist">{row.kind === "dir" ? <Icon name={open ? "chevronDown" : "chevronRight"} /> : null}</span>
            <FileIcon path={row.path} kind={row.kind} open={open} />
            {row.input ? <NameInput row={row} /> : <span className="name truncate">{row.name}</span>}
            {!row.input && agentHere ? <AgentOn here={agentHere} /> : !row.input && agentInside ? <span className="agent-dot" title="An agent is working in this folder" /> : null}
            {!row.input && row.kind === "file" && dirty[key]?.dirty ? <span className="unsaved" title="Not saved" /> : null}
            {!row.input && mark && (row.kind === "file" ? <span className="git-letter" title={mark}>{LETTER[mark] ?? ""}</span> : <span className="git-dot" title="Has changes" />)}
          </div>
        );
      })}
    </div>
  );
}

// What can be done on the Code page: opening and closing folders, files, tabs and panes, saving,
// and keeping up with what changes on disk and in git while agents work in the same folders.
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { attempt, confirmAction, openDialog, toast } from "../../components/overlay";
import { useEffect } from "react";
import { bridge, inApp } from "../../lib/bridge";
import { agentName } from "../../lib/format";
import { openNewTask } from "../tasks/NewTask";
import { app } from "../state";
import { openShellHere } from "../terminal-open";
import { fileName, ide, joinPath, parentOf, pathKey, relativeTo, type GitStatus, type ShowRequest, type WorkspaceView } from "./api";
import { allBuffers, bufferFor, dropBuffer, ensureBuffer, hooks, keepAllUnsaved, notKeptFiles, refreshOriginal, reloadBuffer, restoreUnsaved, saveBuffer, attachServer, unsavedFiles } from "./buffers";
import { unsavedSummary } from "./keeping";
import { readTrust, setFileOpener, stopServers, stopServersIn } from "./lsp";
import { noteFile } from "./recent";
import { inUntrusted, refreshTrust, shellFolder, trustHooks, trustKnown, trustedFor } from "./trust";
import { TERMINAL_HOME_TEXT } from "../../lib/foldertrust";
import { createStore } from "../../lib/store";
import { activePane, activeTab, code, commitTabId, diffTabId, fileTabId, findFileTab, historyTabId, isUserFile, markOf, paneById, previewTabId, rootFor, setPanes, userTabId, versionTabId, type Pane, type Tab, type UserFileName } from "./state";

// ---- folders ----

function applyWorkspace(view: WorkspaceView): void {
  code.set({ loaded: true, error: null, roots: view.roots, recent: view.recent, projects: view.projects, home: view.home });
  const open = <T,>(known: Record<string, T>) => Object.fromEntries(Object.entries(known).filter(([key]) => view.roots.some((root) => root.path === key)));
  code.set((state) => ({ git: open(state.git), heads: open(state.heads) }));
  for (const root of view.roots) void refreshGit(root.path);
  // Which of them are trusted is asked with every change of the folders, and when the page comes back (a project may have been added in Settings).
  void refreshTrust();
}

export async function loadWorkspace(): Promise<void> {
  try {
    applyWorkspace(await ide.workspace());
  } catch (err) {
    code.set({ loaded: true, error: String((err as Error)?.message ?? err) });
  }
}

export async function addFolders(paths: string[]): Promise<void> {
  const view = await attempt(() => ide.openRoots(paths));
  if (view) {
    applyWorkspace(view);
    code.set((state) => ({ side: state.side ?? "files", treeVersion: state.treeVersion + 1, treeChanged: null }));
  }
}

export async function pickFolder(): Promise<void> {
  if (!inApp) { askFolderPath(); return; }
  const picked = await bridge.pickFolder(code.get().roots[0]?.path);
  if (picked) await addFolders([picked]);
}

/** In a browser there is no folder picker: the path is typed. */
function askFolderPath(): void {
  openDialog((close) => (
    <form onSubmit={(event) => { event.preventDefault(); const path = new FormData(event.currentTarget).get("path"); close(); if (typeof path === "string" && path.trim()) void addFolders([path.trim()]); }}>
      <div className="dialog-body"><h1 id="dialog-title">Open a folder</h1><label className="field"><span>Its path on this computer</span><input name="path" autoFocus spellCheck={false} placeholder="C:\code\my-project" /></label></div>
      <div className="dialog-foot"><span className="grow" /><button type="button" onClick={close}>Cancel</button><button className="primary" type="submit">Open</button></div>
    </form>
  ), "confirm");
}

export async function closeFolder(path: string): Promise<void> {
  const inside = (tab: Tab) => relativeTo(path, tab.path) !== undefined && rootFor(tab.path)?.path === path;
  const dirty = code.get().panes.flatMap((pane) => pane.tabs).filter((tab) => tab.kind === "file" && inside(tab) && markOf(tab.path).dirty);
  const go = async () => {
    for (const pane of code.get().panes) for (const tab of pane.tabs.filter(inside)) removeTab(pane.id, tab.id);
    void stopServersIn(path);
    const view = await attempt(() => ide.closeRoot(path));
    if (view) applyWorkspace(view);
  };
  if (dirty.length) confirmAction(`Close ${fileName(path)}?`, `${dirty.length === 1 ? `${fileName(dirty[0]!.path)} has` : `${dirty.length} files have`} changes that are not saved. They will be lost.`, "Close without saving", go);
  else await go();
}

const gitTimers = new Map<string, ReturnType<typeof setTimeout>>();
export async function refreshGit(root: string): Promise<void> {
  const known = code.get().roots.find((candidate) => candidate.path === root);
  if (!known) return;
  if (!known.git) { code.set((state) => ({ git: { ...state.git, [root]: null } })); return; }
  // Git is not run in a folder that is not trusted (src/ide/gitrun.ts): only the branch's name is read, from a file.
  await trustKnown();
  if (inUntrusted(root)) {
    code.set((state) => ({ git: { ...state.git, [root]: null } }));
    const head = await ide.branch(root).catch(() => null);
    code.set((state) => ({ heads: { ...state.heads, [root]: head } }));
    return;
  }
  let status: GitStatus | null = null;
  try {
    status = await ide.gitStatus(root);
  } catch {
    // A refusal reaches the page as its words alone. Asking again tells a folder that lost its trust elsewhere from any other failure.
    if ((await readTrust())?.[pathKey(root)]?.trusted === false) return refreshGit(root);
  }
  // Its trust ended while git was being read: that answer is not shown any more.
  if (!inUntrusted(root)) code.set((state) => ({ git: { ...state.git, [root]: status } }));
}
/** A folder was trusted, or is not any more: git's side of everything on the page is read again, or taken away. */
trustHooks.changed = (root) => {
  void refreshGit(root);
  for (const buffer of allBuffers()) if (rootFor(buffer.path)?.path === root) void refreshOriginal(buffer);
  // The tree dims what git ignores.
  code.set((state) => ({ treeVersion: state.treeVersion + 1, treeChanged: null }));
};
/** Several changes in a row (a commit writes many files) lead to one reading of git, a moment later. */
function refreshGitSoon(root: string): void {
  clearTimeout(gitTimers.get(root));
  gitTimers.set(root, setTimeout(() => void refreshGit(root), 250));
}

// ---- tabs and panes ----

/** Draws nothing; tells when the dialog it is in has left the page. */
function WhenGone({ run }: { run: () => void }) {
  useEffect(() => run, []);
  return null;
}

export const activeView = (): EditorView | null => {
  const tab = activeTab();
  return tab?.kind === "file" ? (bufferFor(tab.path)?.view ?? null) : null;
};

/** Puts the cursor on a line (and column), in the middle of the editor. Both count from one. */
export function goTo(view: EditorView, line: number, column = 1, length = 0): void {
  const doc = view.state.doc;
  const at = doc.line(Math.min(Math.max(1, Math.round(line)), doc.lines));
  const pos = Math.min(at.to, at.from + Math.max(0, column - 1));
  view.dispatch({ selection: length > 0 ? EditorSelection.range(pos, Math.min(at.to, pos + length)) : EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
}

/** Gives the focus to an editor once the page has drawn it. */
function focusSoon(view: EditorView, then?: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!view.dom.isConnected) return;
    view.focus();
    then?.();
  }));
}

export interface OpenOptions { preview?: boolean; line?: number; column?: number; length?: number; pane?: number; focus?: boolean }

/** Opens a file in a tab (or shows the tab it is already in) and gives its editor. */
export async function openFile(path: string, options: OpenOptions = {}): Promise<EditorView | null> {
  let buffer;
  try {
    buffer = await ensureBuffer(path);
  } catch (err) {
    toast(String((err as Error)?.message ?? err), "error");
    return null;
  }
  noteFile(buffer.path);
  const id = fileTabId(buffer.path);
  const open = findFileTab(buffer.path);
  if (open) {
    setPanes((panes) => panes.map((pane) => (pane.id === open.pane.id ? { ...pane, active: id, tabs: pane.tabs.map((tab) => (tab.id === id && !options.preview ? { ...tab, preview: false } : tab)) } : pane)), open.pane.id);
  } else {
    const target = paneById(options.pane ?? code.get().activePane) ?? activePane();
    const tab: Tab = { id, kind: "file", path: buffer.path, preview: Boolean(options.preview) };
    setPanes((panes) => panes.map((pane) => {
      if (pane.id !== target.id) return pane;
      // A file opened by one click takes the place of the one opened that way before it.
      const replaced = options.preview ? pane.tabs.find((other) => other.preview) : undefined;
      if (replaced && replaced.kind === "file" && !markOf(replaced.path).dirty) dropBuffer(replaced.path);
      const tabs = replaced ? pane.tabs.map((other) => (other === replaced ? tab : other)) : [...pane.tabs.slice(0, pane.tabs.findIndex((other) => other.id === pane.active) + 1), tab, ...pane.tabs.slice(pane.tabs.findIndex((other) => other.id === pane.active) + 1)];
      return { ...pane, tabs, active: id };
    }), target.id);
  }
  const view = buffer.view;
  if (view && options.focus !== false) focusSoon(view, options.line ? () => goTo(view, options.line!, options.column, options.length) : undefined);
  else if (view && options.line) goTo(view, options.line, options.column, options.length);
  return view;
}

/** Shows what changed in a file: against the index for unstaged changes, against the last commit for staged ones. */
export function openDiff(path: string, staged = false): void {
  const id = diffTabId(path, staged);
  const target = code.get().panes.find((pane) => pane.tabs.some((tab) => tab.id === id)) ?? activePane();
  setPanes((panes) => panes.map((pane) => (pane.id !== target.id ? pane : { ...pane, active: id, tabs: pane.tabs.some((tab) => tab.id === id) ? pane.tabs : [...pane.tabs, { id, kind: "diff", path, staged }] })), target.id);
}

/**
 * Shows a Markdown file as it reads: in the pane the file is in, or (`beside`) in the other
 * pane, which is made when there is only one, so the text and the preview stand side by side.
 */
export function openPreview(path: string, beside = false): void {
  const id = previewTabId(path);
  const { panes } = code.get();
  const have = panes.find((pane) => pane.tabs.some((tab) => tab.id === id));
  if (have) return setPanes((all) => all.map((pane) => (pane.id === have.id ? { ...pane, active: id } : pane)), have.id);
  const tab: Tab = { id, kind: "preview", path };
  const from = activePane();
  if (beside && panes.length === 1) return setPanes(() => [from, { id: from.id === 1 ? 2 : 1, tabs: [tab], active: id }], from.id);
  const target = beside ? panes.find((pane) => pane.id !== from.id)! : from;
  // Beside: the keyboard stays with the text.
  setPanes((all) => all.map((pane) => (pane.id === target.id ? { ...pane, tabs: [...pane.tabs, tab], active: id } : pane)), beside ? from.id : target.id);
}

/** Shows a tab that is one of a kind (something out of git's past, the user's keymap): the one already open (which takes what is new in `tab`), or a new one at the end of the active pane. */
function showPast(tab: Tab): void {
  const have = code.get().panes.find((pane) => pane.tabs.some((other) => other.id === tab.id));
  const target = have ?? activePane();
  setPanes((panes) => panes.map((pane) => (pane.id !== target.id ? pane : { ...pane, active: tab.id, tabs: have ? pane.tabs.map((other) => (other.id === tab.id ? { ...other, ...tab } : other)) : [...pane.tabs, tab] })), target.id);
}

/** The commits that touched a file, with what each changed in it; `rev` is the commit to show first. */
export function openHistory(path: string, rev?: string): void {
  if (!rootFor(path)?.git) return void toast("This file is not in a git repository.");
  showPast({ id: historyTabId(path), kind: "history", path, ...(rev ? { rev } : {}) });
}

/** What one commit changed. `root` is the open folder whose repository it is in; `title` its first line. */
export function openCommit(root: string, rev: string, title: string): void {
  showPast({ id: commitTabId(root, rev), kind: "commit", path: root, rev, title: title.slice(0, 200) });
}

/** A file as it was at a commit, read-only. `path` is where the file was then. */
export function openVersion(path: string, rev: string): void {
  showPast({ id: versionTabId(path, rev), kind: "version", path, rev });
}

/** What the tabs of the user's keymap and snippets need done. Set by userfiles.ts, which this file must not import (it reaches the commands, which reach this file). */
export const userTabs = {
  /** Saves what is typed in the tab. Resolves to whether it was saved. */
  save: async (_name: UserFileName): Promise<boolean> => false,
  /** Lets go of the tab's editor (the tab was closed). */
  drop: (_name: UserFileName): void => {},
};
/** Whether the list of every command and its key is open under the keymap. */
export const keymapTab = createStore({ commands: false });

/** Shows the user's keymap or snippets in a tab; `commands` opens the list of every command and its key under the keymap. */
export function openUserFile(name: UserFileName, options: { commands?: boolean } = {}): void {
  if (options.commands) keymapTab.set({ commands: true });
  showPast({ id: userTabId(name), kind: "user", path: name });
}

export function activateTab(paneId: number, tabId: string): void {
  setPanes((panes) => panes.map((pane) => (pane.id === paneId ? { ...pane, active: tabId } : pane)), paneId);
  const tab = paneById(paneId)?.tabs.find((candidate) => candidate.id === tabId);
  if (tab?.kind === "file") {
    void ensureBuffer(tab.path).then((buffer) => { if (buffer.view) focusSoon(buffer.view); }).catch(() => {});
  }
}

export function keepTab(paneId: number, tabId: string): void {
  setPanes((panes) => panes.map((pane) => (pane.id === paneId ? { ...pane, tabs: pane.tabs.map((tab) => (tab.id === tabId ? { ...tab, preview: false } : tab)) } : pane)));
}

/** The tabs that were closed, newest last, for "reopen closed tab". */
const closed: string[] = [];

function removeTab(paneId: number, tabId: string): void {
  const pane = paneById(paneId);
  const tab = pane?.tabs.find((candidate) => candidate.id === tabId);
  if (!pane || !tab) return;
  if (tab.kind === "file") {
    closed.push(tab.path);
    if (closed.length > 30) closed.shift();
  }
  setPanes((panes) => {
    const next = panes.map((other) => {
      if (other.id !== paneId) return other;
      const index = other.tabs.findIndex((candidate) => candidate.id === tabId);
      const tabs = other.tabs.filter((candidate) => candidate.id !== tabId);
      return { ...other, tabs, active: other.active === tabId ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : other.active };
    });
    // A second pane with nothing left in it goes away.
    const kept = next.filter((other) => other.tabs.length || next.length === 1 || other.id === next[0]!.id && next.every((candidate) => !candidate.tabs.length));
    return kept.length ? kept : [next[0]!];
  });
  if (tab.kind === "file" && !findFileTab(tab.path)) dropBuffer(tab.path);
  if (tab.kind === "user" && isUserFile(tab.path)) userTabs.drop(tab.path);
  const now = activeTab();
  if (now?.kind === "file") {
    const view = bufferFor(now.path)?.view;
    if (view) focusSoon(view);
    else void ensureBuffer(now.path).catch(() => {});
  } else code.set({ cursor: null });
}

/** Closes a tab. A file with unsaved text (the user's keymap or snippets too) asks first. Resolves to whether it was closed. */
export function closeTab(paneId: number, tabId: string): Promise<boolean> {
  const tab = paneById(paneId)?.tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return Promise.resolve(false);
  if ((tab.kind !== "file" && tab.kind !== "user") || !markOf(tab.path).dirty) { removeTab(paneId, tabId); return Promise.resolve(true); }
  const save = (): Promise<boolean> => (tab.kind === "user" && isUserFile(tab.path) ? userTabs.save(tab.path) : saveBuffer(tab.path));
  return new Promise((resolve) => {
    let answered = false;
    const answer = (close: () => void, how: "save" | "discard" | "cancel") => async () => {
      answered = true;
      close();
      if (how === "cancel") return resolve(false);
      if (how === "save" && !(await attempt(save))) return resolve(false);
      removeTab(paneId, tabId);
      resolve(true);
    };
    openDialog((close) => (
      <>
        {/* Escape closes the dialog without an answer: that is "cancel". */}
        <WhenGone run={() => { if (!answered) resolve(false); }} />
        <div className="dialog-body"><h1 id="dialog-title">{`Save ${fileName(tab.path)}?`}</h1><p className="muted">It has changes that are not saved.</p></div>
        <div className="dialog-foot">
          <button className="danger" onClick={answer(close, "discard")}>Don't save</button>
          <span className="grow" />
          <button onClick={answer(close, "cancel")}>Cancel</button>
          <button className="primary" autoFocus onClick={answer(close, "save")}>Save</button>
        </div>
      </>
    ), "confirm");
  });
}

export async function closeTabs(paneId: number, which: (tab: Tab) => boolean): Promise<void> {
  for (const tab of [...(paneById(paneId)?.tabs ?? [])]) if (which(tab) && !(await closeTab(paneId, tab.id))) return;
}

export function reopenClosed(): void {
  while (closed.length) {
    const path = closed.pop()!;
    if (!findFileTab(path)) { void openFile(path); return; }
  }
}

/** Shows the active tab in a second pane beside the first, or moves it to the other pane when there are two. */
export function splitRight(): void {
  const tab = activeTab();
  const from = activePane();
  if (!tab) return;
  const { panes } = code.get();
  if (panes.length === 1) {
    if (from.tabs.length < 2) { toast("Open a second file to put beside this one."); return; }
    setPanes(() => [{ ...from, tabs: from.tabs.filter((other) => other.id !== tab.id), active: from.tabs.find((other) => other.id !== tab.id)?.id ?? null }, { id: from.id === 1 ? 2 : 1, tabs: [{ ...tab, preview: false }], active: tab.id }], from.id === 1 ? 2 : 1);
  } else moveTab(from.id, tab.id, panes.find((pane) => pane.id !== from.id)!.id);
  const view = activeView();
  if (view) focusSoon(view);
}

/** Moves a tab to another pane, or to another place in its own (before the tab `before`, or to the end). */
export function moveTab(fromPane: number, tabId: string, toPane: number, before?: string): void {
  const tab = paneById(fromPane)?.tabs.find((candidate) => candidate.id === tabId);
  if (!tab || before === tabId) return;
  setPanes((panes) => {
    const next = panes.map((pane) => {
      let tabs = pane.tabs;
      let active = pane.active;
      if (pane.id === fromPane) {
        const index = tabs.findIndex((candidate) => candidate.id === tabId);
        tabs = tabs.filter((candidate) => candidate.id !== tabId);
        if (pane.id !== toPane && active === tabId) active = tabs[Math.min(index, tabs.length - 1)]?.id ?? null;
      }
      if (pane.id === toPane) {
        const at = before ? tabs.findIndex((candidate) => candidate.id === before) : -1;
        tabs = at < 0 ? [...tabs, { ...tab, preview: false }] : [...tabs.slice(0, at), { ...tab, preview: false }, ...tabs.slice(at)];
        active = tabId;
      }
      return { ...pane, tabs, active };
    });
    const kept = next.filter((pane) => pane.tabs.length);
    return kept.length ? kept : [next[0]!];
  }, toPane);
}

export function focusPane(id: number): void {
  if (!paneById(id)) return;
  code.set({ activePane: id });
  const view = activeView();
  if (view) focusSoon(view);
}

/** Moves to the tab `step` places along, going round at the ends. */
export function stepTab(step: number): void {
  const pane = activePane();
  const index = pane.tabs.findIndex((tab) => tab.id === pane.active);
  const next = pane.tabs[(index + step + pane.tabs.length) % pane.tabs.length];
  if (next) activateTab(pane.id, next.id);
}

// ---- saving ----

export async function saveActive(): Promise<void> {
  const tab = activeTab();
  if (tab?.kind === "user" && isUserFile(tab.path)) { const name = tab.path; return void (await attempt(() => userTabs.save(name))); }
  if (tab?.kind !== "file") return;
  keepTab(activePane().id, tab.id);
  await attempt(() => saveBuffer(tab.path));
}

export async function saveAll(): Promise<void> {
  let count = 0;
  for (const buffer of allBuffers()) {
    if (markOf(buffer.path).dirty && (await attempt(() => saveBuffer(buffer.path)))) count++;
  }
  if (count) toast(`Saved ${count} ${count === 1 ? "file" : "files"}`);
}

/** Throws away what was typed in a file and shows what is on disk. */
export function revertFile(path: string): void {
  confirmAction(`Revert ${fileName(path)}?`, "What you typed since the last save will be lost.", "Revert", () => reloadBuffer(path, { discard: true }));
}

hooks.edited = (path) => {
  const open = findFileTab(path);
  if (open?.tab.preview) keepTab(open.pane.id, open.tab.id);
};
hooks.focused = (path) => {
  const open = findFileTab(path);
  if (open && code.get().activePane !== open.pane.id) code.set({ activePane: open.pane.id });
};
hooks.history = (path, commit) => openHistory(path, commit);
hooks.conflict = (path) => {
  openDialog((close) => (
    <>
      <div className="dialog-body"><h1 id="dialog-title">{`${fileName(path)} changed on disk`}</h1><p className="muted">Something else wrote to this file after you opened it — an agent, or another program. Saving now would replace what it wrote.</p></div>
      <div className="dialog-foot">
        <button onClick={() => { close(); openDiffWithDisk(path); }}>Compare</button>
        <span className="grow" />
        <button onClick={close}>Cancel</button>
        <button onClick={() => { close(); void reloadBuffer(path, { discard: true }); }}>Take the file's version</button>
        <button className="primary" autoFocus onClick={() => { close(); void attempt(() => saveBuffer(path, { force: true })); }}>Save mine</button>
      </div>
    </>
  ), "confirm");
};
setFileOpener((path) => openFile(path));

/** Listeners for "show what is on disk beside what is typed": the diff tab reads this. */
export const diskCompare = new Set<string>();
function openDiffWithDisk(path: string): void {
  diskCompare.add(pathKey(path));
  openDiff(path, false);
}

// ---- keeping up with the disk ----

let watching = false;
/** Follows the daemon's news of changed files and git state for as long as the app runs. */
export function startEvents(): void {
  if (watching) return;
  watching = true;
  void (async () => {
    let after = 0;
    for (;;) {
      try {
        const answer = await ide.events(after, 20_000);
        after = answer.next;
        if (answer.reset) {
          // Too much happened to tell it one by one: everything is read again.
          await loadWorkspace();
          for (const buffer of allBuffers()) void reloadBuffer(buffer.path);
          code.set((state) => ({ treeVersion: state.treeVersion + 1, treeChanged: null }));
          for (const show of answer.shows ?? []) showForAgent(show);
          continue;
        }
        const folders = new Set<string>();
        let all = false;
        for (const event of answer.events) {
          if (event.type === "roots") { await loadWorkspace(); all = true; continue; }
          if (!event.root) continue;
          if (event.type === "git") {
            refreshGitSoon(event.root);
            for (const buffer of allBuffers()) if (rootFor(buffer.path)?.path === event.root) void refreshOriginal(buffer);
            continue;
          }
          refreshGitSoon(event.root);
          if (!event.paths) {
            all = true;
            for (const buffer of allBuffers()) if (rootFor(buffer.path)?.path === event.root) void reloadBuffer(buffer.path);
            continue;
          }
          for (const rel of event.paths) {
            const path = joinPath(event.root, rel);
            folders.add(pathKey(parentOf(path)));
            if (bufferFor(path)) void reloadBuffer(path);
          }
        }
        if (all || folders.size) code.set((state) => ({ treeVersion: state.treeVersion + 1, treeChanged: all ? null : [...folders] }));
        for (const show of answer.shows ?? []) showForAgent(show);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  })();
}

/**
 * An agent asked to show the user a file (its open_for_user tool). It opens in a tab without
 * taking the keyboard, and a line says who put it there. The page is not switched: whoever is
 * reading something else is told where to look.
 */
function showForAgent(show: ShowRequest): void {
  // The daemon keeps each request until a page takes it, so one made while the page was loading
  // (or its window was closed for a moment) is shown once the page is there, and only once.
  if (show.changes) openDiff(show.path, false);
  else void openFile(show.path, { line: show.line, preview: true, focus: false });
  const what = `${fileName(show.path)}${show.line && !show.changes ? `:${show.line}` : ""}`;
  // A task is named by its agent ("Claude opened…"); an agent started elsewhere by the label the daemon gave it.
  const task = show.taskId ? app.get().tasks.find((candidate) => candidate.id === show.taskId) : undefined;
  const who = task ? agentName(task.agent) : show.from;
  toast(`${who} ${show.changes ? `shows you the changes in ${what}` : `opened ${what}`}${app.get().view === "code" ? "" : " on the Code page"}`);
}

/** The tabs remembered from last time are read, the one on screen first. */
/**
 * Brings back the unsaved changes kept when the window was last closed (src/ide/unsaved.ts), as
 * unsaved changes in their tabs. Called once the open folders are known.
 */
export async function restoreUnsavedTabs(): Promise<void> {
  const { restored, changed, lost } = await restoreUnsaved((path) => openFile(path, { focus: false }).then((view) => { if (!view) throw new Error("not opened"); }));
  if (restored) toast(`Brought back unsaved changes in ${restored === 1 ? "one file" : `${restored} files`}. They are not saved yet.${changed ? ` ${changed === 1 ? "One file" : `${changed} files`} changed on disk meanwhile: compare before saving.` : ""}`);
  if (lost.length) toast(`Unsaved changes to ${lost.length === 1 ? fileName(lost[0]!) : `${lost.length} files`} could not be brought back: the file is gone or is no longer text.`, "error");
}

// ---- closing the window with unsaved changes ----

/** Whether any tab has unsaved changes: files, and the user's keymap and snippets. */
const anyUnsaved = (): boolean => Object.values(code.get().marks).some((mark) => mark.dirty);

let toldUnsaved: boolean | null = null;
/**
 * Tells the app whether to ask before the window closes (app/src/main.rs). Sent only when it
 * changes, or with `ask`, the number of the question the person answered by staying.
 */
function tellUnsaved(ask?: number): void {
  const now = anyUnsaved();
  if (ask === undefined && now === toldUnsaved) return;
  toldUnsaved = now;
  void bridge.invoke("main_unsaved", ask === undefined ? { unsaved: now } : { unsaved: now, ask }).catch(() => {});
}
code.subscribe(() => tellUnsaved());

/**
 * The window is being closed while something is unsaved, or the app is about to quit or restart
 * for an update (`leaving`, from the tray's Quit and from the updater). File changes are kept
 * first (they come back next time either way); then the person chooses to save them, close, or
 * stay. The app closes the window when this never shows the question, so a page that is stuck
 * cannot keep it open.
 */
bridge.listen<{ how: "quit" | "update" | "close"; ask: number }>("main-close-asked", ({ how: leaving, ask }) => void (async () => {
  // The app is told at once that the question is on screen: the page is not stuck, so a second
  // Quit or close waits for the person's answer instead of going ahead without it.
  toldUnsaved = anyUnsaved();
  void bridge.invoke("main_unsaved", { unsaved: toldUnsaved, seen: ask }).catch(() => {});
  await keepAllUnsaved();
  const verb = leaving === "quit" ? "Quit" : leaving === "update" ? "Update" : "Close";
  const files = unsavedFiles();
  const userFiles = Object.entries(code.get().marks).filter(([key, mark]) => mark.dirty && isUserFile(key)).length;
  // Each answer names the question it answers: an old dialog left open cannot answer a newer one.
  const close = () => void bridge.invoke("main_window_close", { ask }).catch(() => {});
  const stay = () => tellUnsaved(ask);
  let answered = false;
  openDialog((done) => (
    <>
      <WhenGone run={() => { if (!answered) stay(); }} />
      <div className="dialog-body">
        <h1 id="dialog-title">{leaving === "update" ? "Update Switchyard with unsaved changes?" : `${verb} with unsaved changes?`}</h1>
        <p className="muted">{`${unsavedSummary(files, notKeptFiles(), pathKey)}${userFiles ? ` Changes to your ${userFiles === 1 ? "keymap or snippets" : "keymap and snippets"} are lost unless you save them.` : ""}`.trim()}</p>
      </div>
      <div className="dialog-foot">
        <button onClick={() => { answered = true; done(); close(); }}>{verb}</button>
        <span className="grow" />
        <button onClick={() => { answered = true; done(); stay(); }}>Cancel</button>
        <button className="primary" autoFocus onClick={() => { answered = true; done(); void (async () => {
          await saveAll();
          for (const name of Object.keys(code.get().marks)) if (isUserFile(name) && code.get().marks[name]?.dirty) await attempt(() => userTabs.save(name));
          if (anyUnsaved()) { toast("Some files were not saved. Look at the tabs marked as changed."); stay(); } else close();
        })(); }}>{`Save all and ${verb.toLowerCase()}`}</button>
      </div>
    </>
  ), "confirm");
})());

// What was typed in the last moment is kept as soon as the window is left, not after the usual
// pause: signing out of Windows, or quitting from the tray, starts by leaving the window, and may
// not leave the page time for more.
window.addEventListener("blur", () => void keepAllUnsaved());

export function restoreTabs(): void {
  for (const pane of code.get().panes) {
    const active = pane.tabs.find((tab) => tab.id === pane.active);
    if (active?.kind === "file") void ensureBuffer(active.path).catch(() => removeTab(pane.id, active.id));
  }
}

export async function restartServers(): Promise<void> {
  await stopServers();
  for (const buffer of allBuffers()) void attachServer(buffer);
  toast("Language servers restarted");
}

// ---- out of the editor ----

/** The folder the active file is in, or the first open folder. */
export function currentRoot(): string | undefined {
  const tab = activeTab();
  return (tab ? rootFor(tab.path)?.path : undefined) ?? code.get().roots[0]?.path;
}

/** Opens the new-task dialog for work in an open folder. One that is not trusted is asked about first: the daemon starts no agent there. */
export async function newTaskIn(folder: string, prompt: string): Promise<void> {
  if (await trustedFor(folder, "An agent is not started in a folder that is not trusted.")) openNewTask({ prompt, cwd: folder });
}

/** Starts a task for an agent in the current project, with the selected code (or the file) named in it. */
export function newTaskHere(): void {
  const root = currentRoot();
  const tab = activeTab();
  const view = activeView();
  let prompt = "";
  if (tab && root) {
    const rel = relativeTo(root, tab.path) ?? tab.path;
    const range = view?.state.selection.main;
    if (view && range && !range.empty) {
      const from = view.state.doc.lineAt(range.from).number;
      const to = view.state.doc.lineAt(range.to).number;
      prompt = `In ${rel} (lines ${from}-${to}):\n\n${view.state.sliceDoc(range.from, range.to).slice(0, 4000)}\n\n`;
    } else prompt = `In ${rel}: `;
  }
  if (root) void newTaskIn(root, prompt);
  else openNewTask({ prompt });
}

export async function terminalHere(): Promise<void> {
  const root = currentRoot();
  if (!root) return void toast("Open a folder first.");
  const at = await shellFolder(root);
  if (!at) return;
  if ((await openShellHere(at.cwd)) !== undefined && at.moved) toast(TERMINAL_HOME_TEXT);
}

export type { Pane };

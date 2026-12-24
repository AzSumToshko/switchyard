// The Code page's state: which folders are open, which files are in which pane, what git and the
// language servers last said. Components read it with useCode; changes go through workbench.ts.
import { createStore, useStore } from "../../lib/store";
import { saved } from "../../lib/storage";
import type { TrustMap } from "../../lib/foldertrust";
import { pathKey, type GitHead, type GitStatus, type Root } from "./api";

/**
 * One tab: a file being edited, a file's changes against what git has, a Markdown file as it
 * reads; something out of git's past: the commits that touched a file ("history"), what one
 * commit changed ("commit"), a file as it was at a commit ("version"); or one of the user's own
 * two files for the editor, their keymap or their snippets ("user").
 */
export interface Tab {
  id: string;
  kind: "file" | "diff" | "preview" | "history" | "commit" | "version" | "user";
  /** The file. For a commit: the open folder whose repository the commit is in. For the user's keymap or snippets: only its name, since where it is kept is the daemon's to know. */
  path: string;
  /** The commit's hash, for a commit and for a file as it was; for a history, the commit to show first (optional). */
  rev?: string;
  /** For a commit: its first line, which names the tab. */
  title?: string;
  /** For a diff: the staged changes (the index against the last commit) instead of the unstaged ones. */
  staged?: boolean;
  /** Opened by a single click and not yet edited: the next such file takes its place, as in Zed. */
  preview?: boolean;
}
export interface Pane { id: number; tabs: Tab[]; active: string | null }
/** The two files of the user's own that open in a tab. */
export const USER_FILES = ["keymap.json", "snippets.json"] as const;
export type UserFileName = (typeof USER_FILES)[number];
export const isUserFile = (name: unknown): name is UserFileName => USER_FILES.some((known) => known === name);
export type SidePanel = "files" | "search" | "git" | "outline";
export type BottomPanel = "problems" | "terminal";

export interface CodeSettings {
  /** A Zed theme by name; null follows the system between One Dark and One Light. */
  theme: string | null;
  fontSize: number;
  wrap: boolean;
  /** Ask the language server to format a file when it is saved. */
  formatOnSave: boolean;
  /** Save a changed file a moment after typing stops. */
  autosave: boolean;
  /** Show files git ignores in the file tree (dimmed). */
  showIgnored: boolean;
  /** After the line the cursor is on, say who last changed it. */
  inlineBlame: boolean;
  /** Show the names and types a language server writes between the code. */
  inlayHints: boolean;
  /** Keep the lines that open the scopes on screen (class, function) pinned at the top. */
  stickyScroll: boolean;
  /** Draw a thin line at each level of indentation. */
  indentGuides: boolean;
  /** Show an overview of the whole file at the right edge. */
  minimap: boolean;
  /** The font code is written in; empty for the app's own. */
  font: string;
  /** Join signs such as => into one, in a font that can. */
  ligatures: boolean;
  /** The height of a line, against the size of its text. */
  lineHeight: number;
  lineNumbers: boolean;
  activeLine: boolean;
  /** Draw a dot for a space and an arrow for a tab. */
  whitespace: boolean;
  /** Type the closing bracket or quote along with the opening one. */
  closeBrackets: boolean;
  cursorBlink: boolean;
  /** Spaces of a level of indentation in a file that does not show its own; 0 for the language's habit. */
  tabSize: number;
  /** The size of the terminals' text; 0 for the editor's. */
  terminalFontSize: number;
  /** Lines a terminal keeps to scroll back to. */
  terminalScrollback: number;
  terminalCursor: "block" | "bar" | "underline";
}

/** What is to be known about an open file besides its text. */
export interface FileMark { dirty?: boolean; conflict?: boolean; missing?: boolean }

export interface Problem {
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** 1 error, 2 warning, 3 information, 4 hint: the Language Server Protocol's numbers. */
  severity: number;
  message: string;
  source?: string;
  /** The name or number the server gives the rule ("2322", "no-unused-vars"). */
  code?: string;
}

export interface CursorInfo { line: number; column: number; selected: number; cursors: number }
export interface ServerState { name: string; root: string; state: "starting" | "running" | "missing" | "stopped"; hint?: string }

export interface CodeState {
  loaded: boolean;
  error: string | null;
  roots: Root[];
  recent: string[];
  projects: { path: string; name: string }[];
  /** The user's home folder. */
  home: string;
  panes: Pane[];
  activePane: number;
  side: SidePanel | null;
  sideWidth: number;
  bottom: BottomPanel | null;
  /** How tall the bottom panel is, in pixels. */
  bottomHeight: number;
  settings: CodeSettings;
  /** Git's view of each open folder, by the folder's path; null for a folder that is not in a repository. */
  git: Record<string, GitStatus | null>;
  /** The branch of each open folder that is not trusted, by the folder's path. Git is not run there (src/ide/gitrun.ts); this is read from a file. */
  heads: Record<string, GitHead | null>;
  marks: Record<string, FileMark>;
  /** What the language servers found, by file (pathKey). */
  problems: Record<string, Problem[]>;
  cursor: CursorInfo | null;
  servers: Record<string, ServerState>;
  /** Whether each open folder is trusted, as the daemon last said, by the folder's pathKey. A folder not in it has not been answered for yet. */
  trust: TrustMap;
  /** The folders the bar about trust was put away for ("Not now"), by pathKey: until the page is loaded anew. */
  trustHidden: string[];
  /** Goes up when files on disk changed, so the file tree reads its open folders again. */
  treeVersion: number;
  /** The folders of the tree that changed since the version before (pathKey), or null for "all of them". */
  treeChanged: string[] | null;
  /** Goes up when the active editor's text or syntax tree changed, for the outline. */
  outlineVersion: number;
}

export const DEFAULT_SETTINGS: CodeSettings = { theme: null, fontSize: 13, wrap: false, formatOnSave: false, autosave: false, showIgnored: true, inlineBlame: true, inlayHints: true, stickyScroll: true, indentGuides: true, minimap: false,
  font: "", ligatures: true, lineHeight: 1.55, lineNumbers: true, activeLine: true, whitespace: false, closeBrackets: true, cursorBlink: true, tabSize: 0, terminalFontSize: 0, terminalScrollback: 10000, terminalCursor: "block" };

interface Session { panes: Pane[]; activePane: number; side: SidePanel | null; sideWidth: number; bottom: BottomPanel | null; bottomHeight: number }
const session = saved.get<Partial<Session>>("code.session", {});
/** A tab out of git's past, as it was written down last time: it must name its commit by a hash, and its title must be text. */
const rememberedPast = (tab: Tab): boolean => {
  const hash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value);
  if (tab.title !== undefined && typeof tab.title !== "string") return false;
  return tab.kind === "history" ? tab.rev === undefined || hash(tab.rev) : (tab.kind === "commit" || tab.kind === "version") && hash(tab.rev);
};
const cleanPanes = (panes: unknown): Pane[] => {
  if (!Array.isArray(panes)) return [];
  return panes.slice(0, 2).map((pane, index) => {
    const tabs = (Array.isArray(pane?.tabs) ? pane.tabs : []).filter((tab: Tab) => tab && typeof tab.path === "string" && typeof tab.id === "string" && (tab.kind === "file" || tab.kind === "diff" || tab.kind === "preview" || (tab.kind === "user" && isUserFile(tab.path)) || rememberedPast(tab))).map((tab: Tab) => ({ ...tab, preview: false }));
    return { id: index + 1, tabs, active: tabs.some((tab: Tab) => tab.id === pane?.active) ? pane.active : (tabs[0]?.id ?? null) };
  });
};
const firstPanes = cleanPanes(session.panes);

export const code = createStore<CodeState>({
  loaded: false, error: null, roots: [], recent: [], projects: [], home: "",
  panes: firstPanes.length ? firstPanes : [{ id: 1, tabs: [], active: null }],
  activePane: firstPanes.some((pane) => pane.id === session.activePane) ? session.activePane! : 1,
  side: session.side === null ? null : (["files", "search", "git", "outline"] as const).find((panel) => panel === session.side) ?? "files",
  sideWidth: Math.min(640, Math.max(180, Number(session.sideWidth) || 280)),
  bottom: session.bottom === "problems" || session.bottom === "terminal" ? session.bottom : null,
  bottomHeight: Math.min(900, Math.max(120, Number(session.bottomHeight) || 240)),
  settings: { ...DEFAULT_SETTINGS, ...saved.get<Partial<CodeSettings>>("code.settings", {}) },
  git: {}, heads: {}, marks: {}, problems: {}, cursor: null, servers: {}, trust: {}, trustHidden: [], treeVersion: 0, treeChanged: null, outlineVersion: 0,
});

export const useCode = <R,>(select: (state: CodeState) => R): R => useStore(code, select);

// What is open is remembered on this device, so the page comes back as it was left.
let lastSession: unknown[] = [];
let lastSettings: CodeSettings | null = null;
code.subscribe(() => {
  const { panes, activePane, side, sideWidth, bottom, bottomHeight, settings } = code.get();
  const now = [panes, activePane, side, sideWidth, bottom, bottomHeight];
  if (now.some((value, index) => value !== lastSession[index])) {
    lastSession = now;
    saved.set("code.session", { panes, activePane, side, sideWidth, bottom, bottomHeight });
  }
  if (settings !== lastSettings) {
    lastSettings = settings;
    saved.set("code.settings", settings);
  }
});

// ---- reading it ----

export const fileTabId = (path: string) => `f:${pathKey(path)}`;
export const diffTabId = (path: string, staged: boolean) => `d:${staged ? "s" : "w"}:${pathKey(path)}`;
export const previewTabId = (path: string) => `p:${pathKey(path)}`;
export const historyTabId = (path: string) => `h:${pathKey(path)}`;
export const commitTabId = (root: string, rev: string) => `c:${rev}:${pathKey(root)}`;
export const versionTabId = (path: string, rev: string) => `v:${rev}:${pathKey(path)}`;
export const userTabId = (name: UserFileName) => `u:${name}`;

export const paneById = (id: number): Pane | undefined => code.get().panes.find((pane) => pane.id === id);
export const activePane = (): Pane => paneById(code.get().activePane) ?? code.get().panes[0]!;
export const activeTab = (): Tab | undefined => {
  const pane = activePane();
  return pane.tabs.find((tab) => tab.id === pane.active);
};
/** The pane and tab a file is open in, if it is. */
export function findFileTab(path: string): { pane: Pane; tab: Tab } | undefined {
  const id = fileTabId(path);
  for (const pane of code.get().panes) {
    const tab = pane.tabs.find((candidate) => candidate.id === id);
    if (tab) return { pane, tab };
  }
  return undefined;
}
/** The open folder a path lies in: the deepest one, when one open folder is inside another. */
export function rootFor(path: string): Root | undefined {
  const key = pathKey(path);
  let best: Root | undefined;
  for (const root of code.get().roots) {
    const base = pathKey(root.path);
    if ((key === base || key.startsWith(`${base}\\`)) && (!best || base.length > pathKey(best.path).length)) best = root;
  }
  return best;
}

/** Whether a file or folder is in an open folder known not to be trusted. */
export function inUntrusted(path: string): boolean {
  const root = rootFor(path);
  return root !== undefined && code.get().trust[pathKey(root.path)]?.trusted === false;
}

export function setMark(path: string, change: FileMark): void {
  const key = pathKey(path);
  const marks = code.get().marks;
  const next = { ...marks[key], ...change };
  const before = marks[key] ?? {};
  if (Boolean(before.dirty) === Boolean(next.dirty) && Boolean(before.conflict) === Boolean(next.conflict) && Boolean(before.missing) === Boolean(next.missing)) return;
  code.set({ marks: { ...marks, [key]: next } });
}
export const markOf = (path: string): FileMark => code.get().marks[pathKey(path)] ?? {};

export function setPanes(update: (panes: Pane[]) => Pane[], activePaneId?: number): void {
  const panes = update(code.get().panes);
  code.set({ panes, activePane: panes.some((pane) => pane.id === (activePaneId ?? code.get().activePane)) ? (activePaneId ?? code.get().activePane) : panes[0]!.id });
}

/** A list of fonts for a style: the chosen one first, as a quoted name, then the app's own. Only signs a font's name has are passed on. */
export const codeFont = (settings: Pick<CodeSettings, "font">): string => { const name = String(settings.font ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 60); return name ? `"${name}", var(--mono)` : "var(--mono)"; };

export function updateSettings(change: Partial<CodeSettings>): void {
  code.set({ settings: { ...code.get().settings, ...change } });
}

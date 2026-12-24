// The terminal window's tabs: one per program the app runs on a pseudo-terminal (see
// app/src/terminal.rs), drawn with xterm.js. The programs belong to the app, not to this page:
// reloading the page or opening the window again shows them where they are.
//
// Output arrives as numbered pieces. A tab first asks for everything kept so far, with the number
// of its last piece, and then takes only the pieces that come after it, so nothing is shown twice
// or lost while the window starts.
//
// What React draws (the tab bar, which pane shows, questions) is in the store `view`. The
// terminals themselves are objects of xterm.js, kept in `tabs`: one is made when its pane is
// first drawn (attach) and lives until its tab is closed.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { flushSync } from "react-dom";
import { attempt, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { saved } from "../../lib/storage";
import { createStore } from "../../lib/store";
import { clipboardKey, copyOrPaste, fontList, listenReady, termTheme, type Info, type Piece, type Snapshot } from "../../lib/term";

export type { Info };

interface Tab {
  info: Info;
  term: Terminal;
  fit: FitAddon;
  pane: HTMLDivElement;
  /** The number of the last piece of output written. */
  seq: number;
  /** False until what was printed before the tab was drawn has been written; pieces that arrive meanwhile wait in the queue. */
  ready: boolean;
  queue: Piece[];
  alive: boolean;
  /** Set when the program ended before the tab was ready. */
  exit?: number | null;
}

export interface TabView { info: Info; alive: boolean }
export interface Question { id: number; title: string; text: string; action: string; answer: (value: boolean) => void }

export const view = createStore({ tabs: [] as TabView[], active: null as number | null, empty: false, questions: [] as Question[] });
const tabs = new Map<number, Tab>();

/** The font list, once the app has said which font Windows Terminal is set to. */
let fonts = "";

// ---------------- tabs ----------------

/** Adds a tab to the bar. Its terminal is made when its pane is drawn (attach). */
function addTab(info: Info): void {
  if (view.get().tabs.some((tab) => tab.info.id === info.id)) return;
  view.set((state) => ({ tabs: [...state.tabs, { info, alive: info.alive }] }));
}

/** What Settings, Editor says about terminals, as the main window wrote it down (desktop/code/state.ts). Read from storage, so checked. */
function termSettings(): { fontSize: number; scrollback: number; cursorStyle: "block" | "bar" | "underline"; cursorBlink: boolean } {
  const set = saved.get<Record<string, unknown>>("code.settings", {});
  const size = Number(set.terminalFontSize), kept = Number(set.terminalScrollback);
  return { fontSize: size >= 8 && size <= 40 ? size : 13, scrollback: kept >= 1000 && kept <= 100_000 ? kept : 10_000, cursorStyle: set.terminalCursor === "bar" || set.terminalCursor === "underline" ? set.terminalCursor : "block", cursorBlink: set.cursorBlink !== false };
}

/** Makes the terminal of a tab inside its pane. Called once, when the pane is first drawn; returns what disposes of it when the tab is closed. */
export function attach(info: Info, pane: HTMLDivElement): () => void {
  const term = new Terminal({
    fontFamily: fonts || fontList(null),
    ...termSettings(),
    theme: termTheme(),
    // The app runs the programs on Windows' ConPTY, which redraws the screen itself on resize.
    windowsPty: navigator.userAgent.includes("Windows") ? { backend: "conpty" } : undefined,
    // A program can print a link with an address hidden behind its text. The terminal never opens one by itself.
    linkHandler: { activate: () => {} },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const tab: Tab = { info, term, fit, pane, seq: 0, ready: false, queue: [], alive: info.alive };
  tabs.set(info.id, tab);

  term.onData((data) => { if (tab.alive) void bridge.invoke("terminal_write", { id: info.id, data }).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (tab.alive) void bridge.invoke("terminal_resize", { id: info.id, cols, rows }).catch(() => {}); });
  term.attachCustomKeyEventHandler((event) => keys(tab, event));
  const onMenu = (event: MouseEvent) => { event.preventDefault(); void rightClick(tab); };
  pane.addEventListener("contextmenu", onMenu);

  // Everything printed before this tab was drawn, then what follows it.
  bridge.invoke<Snapshot>("terminal_snapshot", { id: info.id }).then((snap) => {
    if (!snap) throw new Error("There is no app to ask.");
    term.write(snap.data);
    tab.seq = snap.seq;
    tab.ready = true;
    for (const piece of tab.queue) if (piece.seq > tab.seq) { term.write(piece.data); tab.seq = piece.seq; }
    tab.queue = [];
    if (!snap.alive || tab.exit !== undefined) ended(tab, snap.exitCode ?? tab.exit);
  }).catch(() => { tab.ready = true; });

  return () => {
    pane.removeEventListener("contextmenu", onMenu);
    term.dispose();
    tabs.delete(info.id);
  };
}

export function select(id: number | undefined): void {
  if (id === undefined || !view.get().tabs.some((tab) => tab.info.id === id)) return;
  // Drawn at once, not at React's next turn: the pane must be on the page (and the terminal of a
  // tab that was just added made) before it can be measured and take the keyboard.
  flushSync(() => view.set({ active: id }));
  fitActive();
  tabs.get(id)?.term.focus();
}

export async function closeTab(id: number): Promise<void> {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.alive && !(await ask(`Close ${tab.info.title}?`, "The program in it is still running. Closing the tab ends it and everything it started.", "Close"))) return;
  await bridge.invoke("terminal_close", { id }).catch(() => {});
  // Taking the tab out of the bar removes its pane, which disposes of its terminal (see attach).
  flushSync(() => view.set((state) => ({ tabs: state.tabs.filter((other) => other.info.id !== id) })));
  const left = view.get().tabs;
  if (!left.length) return void bridge.invoke("terminal_window_close");
  if (view.get().active === id) select(left.at(-1)?.info.id);
}

function ended(tab: Tab, code: number | null | undefined): void {
  if (!tab.alive) return;
  tab.alive = false;
  tab.term.write(`\r\n\x1b[2m${code == null || code === 0 ? "The program has ended." : `The program ended with code ${code}.`} Close this tab with Ctrl+Shift+W.\x1b[0m\r\n`);
  view.set((state) => ({ tabs: state.tabs.map((other) => (other.info.id === tab.info.id ? { ...other, alive: false } : other)) }));
}

let fitting = 0;
/** Makes the showing terminal as many columns and rows as fit its pane, once per frame however often it is asked. */
export function fitActive(): void {
  cancelAnimationFrame(fitting);
  fitting = requestAnimationFrame(() => {
    const tab = tabs.get(view.get().active ?? -1);
    if (tab && !tab.pane.hidden) try { tab.fit.fit(); } catch { /* not laid out yet */ }
  });
}

/** Puts the keyboard in the terminal that is showing. */
export const focusActive = (): void => tabs.get(view.get().active ?? -1)?.term.focus();

// ---------------- copy and paste ----------------

/**
 * Keys the terminal does not pass to the program. Copying follows Windows Terminal: Ctrl+C
 * copies when text is selected and interrupts otherwise; Ctrl+V pastes. Paste is left to the
 * browser, which hands the clipboard to xterm.js as a paste, so programs see it as one.
 */
function keys(tab: Tab, event: KeyboardEvent): boolean {
  if (event.type !== "keydown") return true;
  if (clipboardKey(tab.term, event)) return false;
  const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
  const key = event.key.toLowerCase();
  if (ctrl && event.shiftKey && key === "w") { event.preventDefault(); void closeTab(tab.info.id); return false; }
  if (ctrl && event.shiftKey && key === "t") { event.preventDefault(); newShell(); return false; }
  if (ctrl && key === "tab") {
    event.preventDefault();
    const ids = view.get().tabs.map((other) => other.info.id);
    select(ids[(ids.indexOf(tab.info.id) + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]);
    return false;
  }
  return true;
}

async function rightClick(tab: Tab): Promise<void> {
  if (!(await copyOrPaste(tab.term))) toast("Press Ctrl+V to paste.");
}

// ---------------- the rest of the window ----------------

/** A shell in the folder of the tab that is showing. */
export function newShell(): void {
  const tab = tabs.get(view.get().active ?? -1);
  if (!tab) return;
  void attempt(() => bridge.invoke("terminal_shell", { cwd: tab.info.cwd, title: null }));
}

let nextQuestion = 1;
/** A question in the window's own style (drawn by TerminalWindow). Resolves to true when the action is chosen. */
function ask(title: string, text: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    const id = nextQuestion++;
    const answer = (value: boolean) => {
      flushSync(() => view.set((state) => ({ questions: state.questions.filter((question) => question.id !== id) })));
      resolve(value);
      focusActive();
    };
    view.set((state) => ({ questions: [...state.questions, { id, title, text, action, answer }] }));
  });
}

let started = false;
/** Wires the window to the app and shows the terminals that already exist. Runs once, when the window is first drawn. */
export async function start(): Promise<void> {
  if (started) return;
  started = true;
  // The colours follow the theme chosen in the main window (followColours puts it on the page first) and the system's.
  const recolour = () => setTimeout(() => { for (const tab of tabs.values()) { tab.term.options.theme = termTheme(); Object.assign(tab.term.options, termSettings()); } });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", recolour);
  window.addEventListener("storage", recolour);
  window.addEventListener("focus", focusActive);

  fonts = fontList((await bridge.invoke<{ font?: string | null }>("terminal_tools").catch(() => null))?.font);
  // Listen first, then read what exists: whatever happens in between arrives as an event.
  await listenReady<{ id: number; seq: number; data: string }>("terminal-output", ({ id, seq, data }) => {
    const tab = tabs.get(id);
    if (!tab) return;
    if (!tab.ready) return void tab.queue.push({ seq, data });
    if (seq <= tab.seq) return;
    tab.seq = seq;
    tab.term.write(data);
  });
  await listenReady<{ id: number; exitCode: number | null }>("terminal-exit", ({ id, exitCode }) => {
    const tab = tabs.get(id);
    // Pieces still on their way are written first, so the note comes last.
    if (!tab) return;
    if (!tab.ready) tab.exit = exitCode;
    else tab.term.write("", () => ended(tab, exitCode));
  });
  await listenReady<Info>("terminal-added", (info) => { view.set({ empty: false }); addTab(info); select(info.id); });
  await listenReady<null>("terminal-close-asked", async () => {
    const running = [...tabs.values()].filter((tab) => tab.alive).length;
    const close = await ask("Close the terminal?", `${running === 1 ? "A program is" : `${running} programs are`} still running here. Closing ends ${running === 1 ? "it" : "them"} and everything ${running === 1 ? "it" : "they"} started.`, "Close all");
    if (close) void bridge.invoke("terminal_window_close");
  });
  const list = await bridge.invoke<Info[]>("terminal_list");
  for (const info of list ?? []) addTab(info);
  if (list?.length) select(list.at(-1)?.id);
  else view.set({ empty: true });
}

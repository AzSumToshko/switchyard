// The terminals docked under the editor: plain shells in the open folders, drawn with xterm.js.
//
// They run in the app, like the tabs of the terminal window (app/src/terminal.rs), but belong to
// this window: the app tells only this window of them and lets only this window read, write,
// resize or close them. They are shells and nothing else. An agent's conversation is taken over
// in the terminal window, which cannot reach the daemon.
//
// The programs outlive the page: after a reload the ones that still run are listed again, with
// what they printed. Output arrives as numbered pieces, down a channel of this page's own for each
// terminal (see ui/src/windows/terminal/tabs.ts).
//
// What React draws (the tabs, which pane shows) is in the store `dock`. The terminals themselves
// are objects of xterm.js, kept in `docked`: one is made when its pane is first drawn.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { flushSync } from "react-dom";
import { attempt, confirmAction, toast } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { baseName } from "../../lib/format";
import { TERMINAL_HOME_TEXT } from "../../lib/foldertrust";
import { createStore } from "../../lib/store";
import { asksBeforeClosing } from "../../lib/term-close";
import { plainLine } from "../../lib/runnables";
import { attachTab, clipboardKey, copyOrPaste, fontList, listenReady, termTheme, type Info, type Piece, type TabNews } from "../../lib/term";
import { code } from "./state";
import { shellFolder } from "./trust";

interface Docked {
  info: Info;
  term: Terminal;
  fit: FitAddon;
  pane: HTMLDivElement;
  /** The number of the last piece of output written. */
  seq: number;
  /** False until what was printed before the pane was drawn has been written; pieces that arrive meanwhile wait in the queue. */
  ready: boolean;
  queue: Piece[];
  alive: boolean;
  /** Set when the shell ended before the pane was ready. */
  exit?: number | null;
}

export interface DockTab { info: Info; alive: boolean }

export const dock = createStore({ tabs: [] as DockTab[], active: null as number | null, /** A line shown over a terminal, by its id: why it did not start where it was asked for. */ notes: {} as Record<number, string> });
const docked = new Map<number, Docked>();
/** What Settings, Editor says about terminals: the size of their text (the editor's unless it has its own), how far back they keep, the cursor. */
const termSettings = () => {
  const { fontSize, terminalFontSize, terminalScrollback, terminalCursor, cursorBlink } = code.get().settings;
  return { fontSize: terminalFontSize || fontSize, scrollback: terminalScrollback, cursorStyle: terminalCursor, cursorBlink };
};
/** The font list, once the app has said which font Windows Terminal is set to. */
let fonts = "";
/** When each shell last printed something, by its id, counted from its first words: how a line typed for the user knows the prompt is up (runInTerminal). */
const printed = new Map<number, number>();
// A console sends settings before its shell has written a word (escape sequences, the window's title): those are not a prompt.
const hasWords = (data: string): boolean => /\S/.test(data.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?<=>!]*[ -/]*[@-~]|\x1b./g, ""));

const showing = (): boolean => code.get().bottom === "terminal";
const current = (): Docked | undefined => docked.get(dock.get().active ?? -1);

function addTab(info: Info): void {
  if (dock.get().tabs.some((tab) => tab.info.id === info.id)) return;
  dock.set((state) => ({ tabs: [...state.tabs, { info, alive: info.alive }] }));
}

/** Makes the terminal of a tab inside its pane. Called once, when the pane is first drawn; returns what disposes of it when the tab is closed. */
export function attachDocked(info: Info, pane: HTMLDivElement): () => void {
  const term = new Terminal({
    fontFamily: fonts || fontList(null),
    ...termSettings(),
    theme: termTheme(),
    // The app runs the shells on Windows' ConPTY, which redraws the screen itself on resize.
    windowsPty: navigator.userAgent.includes("Windows") ? { backend: "conpty" } : undefined,
    // A program can print a link with an address hidden behind its text. The terminal never opens one by itself.
    linkHandler: { activate: () => {} },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const tab: Docked = { info, term, fit, pane, seq: 0, ready: false, queue: [], alive: info.alive };
  docked.set(info.id, tab);

  term.onData((data) => { if (tab.alive) void bridge.invoke("terminal_write", { id: info.id, data }).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (tab.alive) void bridge.invoke("terminal_resize", { id: info.id, cols, rows }).catch(() => {}); });
  // The keys Zed's keymap gives the page are looked at before this (handleKey, which asks terminalKey).
  term.attachCustomKeyEventHandler((event) => !clipboardKey(term, event));
  const onMenu = (event: MouseEvent) => { event.preventDefault(); void copyOrPaste(term).then((done) => { if (!done) toast("Press Ctrl+V to paste."); }); };
  pane.addEventListener("contextmenu", onMenu);

  // Everything printed before this pane was drawn, then what follows it.
  attachTab(info.id, (news) => heard(tab, news)).then((snap) => {
    if (!snap) throw new Error("There is no app to ask.");
    if (hasWords(snap.data)) printed.set(info.id, Date.now());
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
    docked.delete(info.id);
  };
}

/** A piece of what the shell printed, or its end, as the app sends them. */
function heard(tab: Docked, news: TabNews): void {
  if (news.kind === "exit") {
    // Pieces still on their way are written first, so the note comes last.
    if (!tab.ready) tab.exit = news.exitCode;
    else tab.term.write("", () => ended(tab, news.exitCode));
    return;
  }
  const { id } = tab.info;
  if (printed.has(id) || hasWords(news.data)) printed.set(id, Date.now());
  if (!tab.ready) return void tab.queue.push({ seq: news.seq, data: news.data });
  if (news.seq <= tab.seq) return;
  tab.seq = news.seq;
  tab.term.write(news.data);
}

function ended(tab: Docked, exitCode: number | null | undefined): void {
  if (!tab.alive) return;
  tab.alive = false;
  tab.term.write(`\r\n\x1b[2m${exitCode == null || exitCode === 0 ? "The shell has ended." : `The shell ended with code ${exitCode}.`} Close this terminal with Ctrl+Shift+W.\x1b[0m\r\n`);
  dock.set((state) => ({ tabs: state.tabs.map((other) => (other.info.id === tab.info.id ? { ...other, alive: false } : other)) }));
}

let fitting = 0;
/** Makes the showing terminal as many columns and rows as fit its pane, once per frame however often it is asked. */
export function fitDocked(): void {
  cancelAnimationFrame(fitting);
  fitting = requestAnimationFrame(() => {
    const tab = current();
    if (tab && showing() && tab.pane.offsetParent) try { tab.fit.fit(); } catch { /* not laid out yet */ }
  });
}

/** Puts the keyboard in the terminal that is showing. */
export function focusTerminal(): void {
  current()?.term.focus();
}

export function selectTerminal(id: number | undefined): void {
  if (id === undefined || !dock.get().tabs.some((tab) => tab.info.id === id)) return;
  // Drawn at once, not at React's next turn: the pane must be on the page (and the terminal of a
  // tab that was just added made) before it can be measured and take the keyboard.
  flushSync(() => { dock.set({ active: id }); code.set({ bottom: "terminal" }); });
  fitDocked();
  docked.get(id)?.term.focus();
}

/**
 * Closes a terminal, ending its shell and everything started from it. While a program started at
 * its prompt still runs (the app says so: terminal_busy), the person is asked first; a shell that
 * only waits at its prompt closes at once. An answer that cannot be had is taken as busy.
 */
export async function closeTerminal(id: number): Promise<void> {
  const alive = docked.get(id)?.alive;
  const busy = alive === false ? false : await bridge.invoke<boolean>("terminal_busy", { id }).catch(() => null);
  if (!asksBeforeClosing(alive, busy)) return closeNow(id);
  const title = dock.get().tabs.find((other) => other.info.id === id)?.info.title ?? "this terminal";
  confirmAction(`Close ${title}?`, "A program is still running in it. Closing the terminal ends it and everything it started.", "Close", () => closeNow(id));
}

async function closeNow(id: number): Promise<void> {
  await bridge.invoke("terminal_close", { id }).catch(() => {});
  printed.delete(id);
  // Taking the tab out removes its pane, which disposes of its terminal (see attachDocked).
  flushSync(() => dock.set((state) => ({ tabs: state.tabs.filter((other) => other.info.id !== id) })));
  const left = dock.get().tabs;
  if (!left.length) {
    dock.set({ active: null });
    if (showing()) code.set({ bottom: null });
    return;
  }
  if (dock.get().active === id) selectTerminal(left.at(-1)?.info.id);
}

/**
 * A new shell in a folder, docked here. The app answers with an event, which adds and shows its
 * tab. In a folder that is not trusted it starts in the user's home folder, and a line over it
 * says why. That is decided here, where the page asks for the terminal: the app starts a shell in
 * whatever folder it is given.
 */
export function newTerminal(cwd: string | null | undefined): void {
  if (!inApp) return void toast("The terminal is part of the desktop app.", "error");
  if (!cwd) return void toast("Open a folder first.");
  void start().then(() => attempt(async () => {
    const at = await shellFolder(cwd);
    if (!at) return;
    const id = await bridge.invoke<number>("terminal_dock", { cwd: at.cwd, title: baseName(at.cwd) });
    if (at.moved && typeof id === "number") dock.set((state) => ({ notes: { ...state.notes, [id]: TERMINAL_HOME_TEXT } }));
  }));
}

/**
 * Waits for a new shell to be ready for a line: it has printed words (its prompt, after its
 * profile ran) and then nothing more for a moment. A shell that stays silent, or never stops
 * printing, gets the line after eight seconds anyway: the console keeps what is typed until the
 * shell reads it.
 */
async function prompted(id: number): Promise<void> {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const last = printed.get(id);
    if (last !== undefined && Date.now() - last >= 300) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

/**
 * A new shell in a folder, docked here, with one line typed into it and Enter pressed: how a
 * project's script is run (run.ts). `title` names its tab. The line is typed as the user would
 * type it, so only a line of plain words is taken (lib/runnables.ts makes them that way; this is
 * the same rule at the last step, whoever calls).
 */
export function runInTerminal(cwd: string, title: string, line: string): void {
  if (!inApp) return void toast("The terminal is part of the desktop app.", "error");
  if (!plainLine(line)) return void toast("This cannot be run from here: it is not a line of plain words.", "error");
  void start().then(() => attempt(async () => {
    // The app answers with the new shell's id, and with an event that adds and shows its tab.
    const id = await bridge.invoke<number>("terminal_dock", { cwd, title });
    if (typeof id !== "number") return;
    await prompted(id);
    await bridge.invoke("terminal_write", { id, data: `${line}\r` });
  }));
}

/** Shows the terminals with the keyboard in them, or hides them when they show. The first time, a shell is started in `cwd`. */
export function toggleTerminal(cwd: string | null | undefined): boolean {
  if (showing()) { code.set({ bottom: null }); return false; }
  if (!inApp) { code.set({ bottom: "terminal" }); return true; }
  void start().then(() => {
    const { tabs, active } = dock.get();
    if (!tabs.length) return newTerminal(cwd);
    selectTerminal(active ?? tabs.at(-1)?.info.id);
  });
  return true;
}

/** The next or the previous terminal, round and round. */
function stepTerminal(by: number): void {
  const ids = dock.get().tabs.map((tab) => tab.info.id);
  const at = ids.indexOf(dock.get().active ?? -1);
  if (ids.length > 1) selectTerminal(ids[(at + by + ids.length) % ids.length]);
}

/**
 * Keys the shell gets although Zed's keymap gives them to the page: the ones its keymap sends on
 * from a terminal. Readline and PSReadLine use them (search back, end of line, delete a word).
 */
const TO_THE_SHELL = new Set(["ctrl-b", "ctrl-c", "ctrl-e", "ctrl-o", "ctrl-w", "ctrl-q", "ctrl-r", "ctrl-a", "ctrl-d", "ctrl-l", "ctrl-u", "ctrl-z", "ctrl-backspace", "ctrl-delete", "ctrl-left", "ctrl-right", "ctrl-v", "ctrl-shift-c", "ctrl-shift-v", "ctrl-insert", "shift-insert", "alt-b", "alt-f", "alt-."]);

/**
 * A key pressed while the keyboard is in a docked terminal. True: it was used here. False: it is
 * the shell's. Undefined: the page's own keys are looked at, as anywhere else on the Code page.
 */
export function terminalKey(stroke: string): boolean | undefined {
  if (TO_THE_SHELL.has(stroke)) return false;
  const tab = current();
  if (stroke === "ctrl-shift-w") { if (tab) void closeTerminal(tab.info.id); return true; }
  if (stroke === "ctrl-n" || stroke === "ctrl-shift-t") { newTerminal(tab?.info.cwd); return true; }
  if (stroke === "ctrl-tab") { stepTerminal(1); return true; }
  if (stroke === "ctrl-shift-tab") { stepTerminal(-1); return true; }
  if (stroke === "ctrl-shift-l") { tab?.term.clear(); return true; }
  return undefined;
}

let starting: Promise<void> | null = null;
/** Wires the page to the app and lists the shells that still run from before a reload. Runs once. */
export function start(): Promise<void> {
  starting ??= (async () => {
    if (!inApp) return;
    fonts = fontList((await bridge.invoke<{ font?: string | null }>("terminal_tools").catch(() => null))?.font);
    // Listen first, then read what exists: whatever happens in between is told down the feed.
    await listenReady<Info>("terminal-added", (info) => { addTab(info); selectTerminal(info.id); });
    const list = await bridge.invoke<Info[]>("terminal_list").catch(() => null);
    for (const info of list ?? []) addTab(info);
    if (list?.length && dock.get().active === null) dock.set({ active: list.at(-1)!.id });

    // The terminals follow the editor's theme and text size.
    let last = code.get().settings;
    code.subscribe(() => {
      const now = code.get().settings;
      if (now === last) return;
      last = now;
      // After the theme's colours are on the page.
      setTimeout(() => {
        for (const tab of docked.values()) { tab.term.options.theme = termTheme(); Object.assign(tab.term.options, termSettings()); }
        fitDocked();
      });
    });
  })();
  return starting;
}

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
import { Terminal, type ITheme } from "@xterm/xterm";
import { flushSync } from "react-dom";
import { attempt, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { createStore } from "../../lib/store";
import { listenReady } from "./tauri";

/** A terminal as the app describes it (Info in app/src/terminal.rs). */
export interface Info { id: number; title: string; cwd: string; command: string; provider: string | null; alive: boolean; exitCode: number | null }
interface Snapshot { data: string; seq: number; alive: boolean; exitCode: number | null }
interface Piece { seq: number; data: string }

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

const PALETTE: Record<"dark" | "light", ITheme> = {
  dark: {
    background: "#18181b", foreground: "#ececef", cursor: "#ececef", cursorAccent: "#18181b",
    selectionBackground: "rgba(107, 155, 255, 0.35)",
    black: "#27272c", red: "#ea6b74", green: "#4cb873", yellow: "#dcab4c", blue: "#6b9bff", magenta: "#b193f5", cyan: "#4fbfd1", white: "#c9c9d1",
    brightBlack: "#6d6d78", brightRed: "#f28d94", brightGreen: "#6fcf91", brightYellow: "#e9c46f", brightBlue: "#8fb3ff", brightMagenta: "#c8b2f8", brightCyan: "#7dd3e1", brightWhite: "#ffffff",
  },
  light: {
    background: "#ffffff", foreground: "#18181b", cursor: "#18181b", cursorAccent: "#ffffff",
    selectionBackground: "rgba(47, 111, 237, 0.22)",
    black: "#18181b", red: "#c9323e", green: "#177a41", yellow: "#9a6400", blue: "#2f6fed", magenta: "#7c4dda", cyan: "#0f7486", white: "#6c6c77",
    brightBlack: "#8b8b96", brightRed: "#d9505b", brightGreen: "#259155", brightYellow: "#b07a10", brightBlue: "#4f86f0", brightMagenta: "#9067e3", brightCyan: "#2a8a9b", brightWhite: "#4f4f59",
  },
};
const scheme = matchMedia("(prefers-color-scheme: dark)");
const theme = (): ITheme => PALETTE[scheme.matches ? "dark" : "light"];

/**
 * The font Windows Terminal is set to comes first, then common fonts with the icons that prompt
 * themes (oh-my-posh, Starship) draw with, then the app's own monospace font.
 */
let fonts = "";
const NERD_FONTS = ["Cascadia Mono NF", "CaskaydiaMono Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono", "MesloLGS NF"];
function fontList(preferred: string | null | undefined): string {
  const own = getComputedStyle(document.body).getPropertyValue("--mono").trim() || "Consolas, monospace";
  return [preferred, ...NERD_FONTS].filter(Boolean).map((name) => `"${name}"`).concat(own).join(", ");
}

// ---------------- tabs ----------------

/** Adds a tab to the bar. Its terminal is made when its pane is drawn (attach). */
function addTab(info: Info): void {
  if (view.get().tabs.some((tab) => tab.info.id === info.id)) return;
  view.set((state) => ({ tabs: [...state.tabs, { info, alive: info.alive }] }));
}

/** Makes the terminal of a tab inside its pane. Called once, when the pane is first drawn; returns what disposes of it when the tab is closed. */
export function attach(info: Info, pane: HTMLDivElement): () => void {
  const term = new Terminal({
    fontFamily: fonts || fontList(null),
    fontSize: 13,
    cursorBlink: true,
    scrollback: 10000,
    theme: theme(),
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
  const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
  const key = event.key.toLowerCase();
  if (ctrl && key === "c" && (event.shiftKey || tab.term.hasSelection())) {
    if (tab.term.hasSelection()) void navigator.clipboard.writeText(tab.term.getSelection()).then(() => tab.term.clearSelection()).catch(() => {});
    event.preventDefault();
    return false;
  }
  if (ctrl && key === "v") return false;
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

/** Right-click copies the selection, or pastes when nothing is selected, as in Windows Terminal. */
async function rightClick(tab: Tab): Promise<void> {
  if (tab.term.hasSelection()) {
    await navigator.clipboard.writeText(tab.term.getSelection()).catch(() => {});
    tab.term.clearSelection();
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (text) tab.term.paste(text);
  } catch {
    toast("Press Ctrl+V to paste.");
  }
  tab.term.focus();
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
  scheme.addEventListener("change", () => { for (const tab of tabs.values()) tab.term.options.theme = theme(); });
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

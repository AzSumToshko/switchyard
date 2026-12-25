// The terminals open in containers. The shells run in the containers and are held by the daemon
// (src/docker/exec.ts); here is the other end of each: an xterm.js that is read into for as long
// as the shell lives, on the screen or not. So a shell goes on while the user is elsewhere in the
// app, and is on the screen at once, with all it printed, when they come back.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { toast } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { createStore } from "../../../lib/store";
import { clipboardKey, copyOrPaste, fontList, termTheme } from "../../../lib/term";
import { code } from "../../code/state";
import { docker, type ExecList, type ExecOpened, type ExecRead } from "../data";

export interface Shell {
  /** Ours: a shell that is opened again keeps its tab. */
  key: number;
  container: string;
  /** What runs in it, once the daemon has chosen: "/bin/bash". */
  shell: string;
  user: string;
  state: "opening" | "open" | "ended" | "failed";
  exitCode: number | null;
  /** Why it could not be opened. */
  problem: string;
  /** It was open once: there is something to read in it. */
  begun: boolean;
}

export const terminals = createStore<{ list: Shell[]; /** The one that shows, by container. */ active: Record<string, number> }>({ list: [], active: {} });

/** The part of a terminal React does not draw. */
interface Made {
  key: number;
  term: Terminal;
  fit: FitAddon;
  /** The element xterm.js draws in. It is moved into the pane when the terminal shows and stays alive outside the page. */
  host: HTMLDivElement;
  /** The daemon's name for it; empty until it is open. */
  id: string;
  after: number;
  shown: boolean;
  over: boolean;
  /** Ends the rest a terminal takes between two looks while nobody sees it. */
  wake: () => void;
  /** What was typed and has not been sent. */
  typed: string;
  sending: boolean;
  resizing: ReturnType<typeof setTimeout> | undefined;
}
const made = new Map<number, Made>();
let nextKey = 1;
let fonts = "";

const change = (key: number, fields: Partial<Shell>) => terminals.set((state) => ({ list: state.list.map((shell) => (shell.key === key ? { ...shell, ...fields } : shell)) }));
const shellOf = (key: number) => terminals.get().list.find((shell) => shell.key === key);
export const showShell = (container: string, key: number) => terminals.set((state) => ({ active: { ...state.active, [container]: key } }));

const looks = () => {
  const { fontSize, terminalFontSize, terminalScrollback, terminalCursor, cursorBlink } = code.get().settings;
  return { fontFamily: fonts || fontList(null), fontSize: terminalFontSize || fontSize, scrollback: terminalScrollback, cursorStyle: terminalCursor, cursorBlink };
};
let last = code.get().settings;
code.subscribe(() => {
  if (code.get().settings === last) return;
  last = code.get().settings;
  // After the theme's colours are on the page.
  setTimeout(() => { for (const one of made.values()) { one.term.options.theme = termTheme(); Object.assign(one.term.options, looks()); if (one.shown) fitNow(one); } });
});

function make(key: number): Made {
  // The font Windows Terminal is set to: asked of the app once.
  if (!fonts) { fonts = fontList(null); void bridge.invoke<{ font?: string | null }>("terminal_tools").then((tools) => { if (tools?.font) { fonts = fontList(tools.font); for (const one of made.values()) one.term.options.fontFamily = fonts; } }).catch(() => {}); }
  // A program can print a link with an address hidden behind its text. The terminal never opens one by itself.
  const term = new Terminal({ ...looks(), theme: termTheme(), linkHandler: { activate: () => {} } });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const host = document.createElement("div");
  host.className = "dk-term-host";
  const one: Made = { key, term, fit, host, id: "", after: 0, shown: false, over: false, wake: () => {}, typed: "", sending: false, resizing: undefined };
  term.onData((data) => { if (one.over || shellOf(key)?.state === "ended") return; one.typed += data; void flush(one); });
  term.onResize(({ cols, rows }) => {
    clearTimeout(one.resizing);
    // While the panel is being dragged only the last size counts.
    one.resizing = setTimeout(() => { if (one.id) void bridge.post("/docker/exec/resize", { id: one.id, cols, rows }).catch(() => {}); }, 60);
  });
  term.attachCustomKeyEventHandler((event) => !clipboardKey(term, event));
  host.addEventListener("contextmenu", (event) => { event.preventDefault(); void copyOrPaste(term).then((done) => { if (!done) toast("Press Ctrl+V to paste."); }); });
  made.set(key, one);
  return one;
}

/** Sends what was typed: the first key at once, and what comes while it is on its way as one piece after it, so keys stay in order and a paste is one call. */
async function flush(one: Made): Promise<void> {
  if (one.sending || !one.id) return;
  one.sending = true;
  while (one.typed && one.id) {
    const data = one.typed;
    one.typed = "";
    await bridge.post("/docker/exec/write", { id: one.id, data }).catch(() => {});
  }
  one.sending = false;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads what a shell prints until it ends. */
async function follow(one: Made): Promise<void> {
  const { id } = one;
  let failures = 0;
  while (!one.over && one.id === id) {
    // Nobody sees it: a look now and then keeps it alive, without a call that waits for each of them.
    if (!one.shown && one.after) await Promise.race([pause(5000), new Promise<void>((resolve) => { one.wake = resolve; })]);
    if (one.over || one.id !== id) return;
    try {
      const said = await bridge.get<ExecRead>(`/docker/exec/read?id=${id}&after=${one.after}${one.shown ? "&wait=1" : ""}`);
      if (one.over || one.id !== id) return;
      failures = 0;
      one.after = said.seq;
      // The next piece is asked for once this one is drawn: a flood is held back at its source.
      if (said.data) await new Promise<void>((resolve) => one.term.write(said.data, resolve));
      if (!said.alive) { one.id = ""; change(one.key, { state: "ended", exitCode: said.exitCode }); return tidy(); }
    } catch (err) {
      if (one.over || one.id !== id) return;
      // The daemon no longer has it, or has not answered for a while: the shell is gone.
      if (/closed/i.test((err as Error).message) || ++failures > 6) { one.id = ""; change(one.key, { state: "ended", exitCode: null }); return; }
      await pause(400 * failures);
    }
  }
}

/** A terminal that has ended, in a container that is gone: nobody will look at it again. */
function tidy(): void {
  const { containers, loaded } = docker.get();
  if (loaded) for (const shell of terminals.get().list) if (shell.state === "ended" && !containers.some((row) => row.id === shell.container)) dispose(shell.key);
}

async function begin(key: number): Promise<void> {
  const shell = shellOf(key);
  const one = made.get(key);
  if (!shell || !one) return;
  const { cols, rows } = one.term;
  try {
    const opened = await bridge.post<ExecOpened>("/docker/exec/open", { container: shell.container, ...(shell.shell ? { shell: shell.shell } : {}), ...(shell.user ? { user: shell.user } : {}), cols, rows });
    // Closed while it was being opened.
    if (one.over) return void bridge.post("/docker/exec/close", { id: opened.id }).catch(() => {});
    one.id = opened.id;
    one.after = 0;
    change(key, { state: "open", shell: opened.shell, exitCode: null, problem: "", begun: true });
    // It may have got another size meanwhile.
    if (one.term.cols !== cols || one.term.rows !== rows) void bridge.post("/docker/exec/resize", { id: opened.id, cols: one.term.cols, rows: one.term.rows }).catch(() => {});
    void flush(one);
    void follow(one);
  } catch (err) {
    if (!one.over) change(key, { state: "failed", problem: (err as Error).message });
  }
}

/** A new shell in a container; without a name the daemon takes the best one it has. It starts once its pane is on the page, since a shell is told its size. */
export function openShell(container: string, options: { shell?: string; user?: string } = {}): void {
  const key = nextKey++;
  terminals.set((state) => ({ list: [...state.list, { key, container, shell: options.shell ?? "", user: options.user ?? "", state: "opening", exitCode: null, problem: "", begun: false }], active: { ...state.active, [container]: key } }));
}

/** Another shell in the place of one that ended, under what that one had printed. */
export function openAgain(key: number): void {
  const one = made.get(key);
  if (!one) return;
  // A program that was ended may have left the other screen, the mouse or the cursor switched.
  // Leaving that screen puts the cursor back to where it was then, so it is only left when it shows.
  if (one.after) one.term.write(`${one.term.buffer.active.type === "alternate" ? "\x1b[?1049l" : ""}\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[0m\r\n`);
  one.typed = "";
  change(key, { state: "opening", problem: "" });
  void begin(key);
  one.term.focus();
}

function dispose(key: number): void {
  const one = made.get(key);
  if (one) { one.over = true; one.wake(); clearTimeout(one.resizing); one.term.dispose(); one.host.remove(); made.delete(key); }
  terminals.set((state) => ({ list: state.list.filter((shell) => shell.key !== key) }));
}

/** Ends a shell and what runs in it. */
export function closeShell(key: number): void {
  const shell = shellOf(key);
  const id = made.get(key)?.id;
  if (id) void bridge.post("/docker/exec/close", { id }).catch(() => {});
  dispose(key);
  if (!shell) return;
  const left = terminals.get().list.filter((other) => other.container === shell.container);
  if (terminals.get().active[shell.container] === key && left.length) showShell(shell.container, left.at(-1)!.key);
}

/** Shells of this container the daemon still holds from before the window was loaded anew. */
export async function findShells(container: string): Promise<void> {
  const answer = await bridge.get<ExecList>(`/docker/exec/list?container=${container}`).catch(() => null);
  for (const row of answer?.sessions ?? []) {
    if (!row.alive || row.container !== container || [...made.values()].some((one) => one.id === row.id)) continue;
    const key = nextKey++;
    make(key).id = row.id;
    terminals.set((state) => ({ list: [...state.list, { key, container, shell: row.shell, user: row.user, state: "open", exitCode: null, problem: "", begun: true }], active: { ...state.active, [container]: state.active[container] ?? key } }));
    void follow(made.get(key)!);
  }
}

function fitNow(one: Made): void {
  if (!one.host.isConnected || !one.host.offsetParent) return;
  try { one.fit.fit(); } catch { /* not laid out yet */ }
}

/** Puts a terminal in its pane, and keeps it as large as the pane. Returns what takes it out again; it lives on. */
export function attach(key: number, pane: HTMLElement): () => void {
  const fresh = !made.has(key);
  const one = made.get(key) ?? make(key);
  pane.append(one.host);
  if (!one.term.element) one.term.open(one.host);
  one.shown = true;
  one.wake();
  fitNow(one);
  one.term.focus();
  let frame = 0;
  const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => fitNow(one)); });
  observer.observe(pane);
  if (fresh) void begin(key);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    one.shown = false;
    one.host.remove();
  };
}

export const focusShell = (key: number): void => made.get(key)?.term.focus();

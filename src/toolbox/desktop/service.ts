// The desktop as agents work it: each caller has a drawn cursor, a window it is in, and refs of
// its own. Every action goes the same way: find the control, wait until the user is not in that
// window, glide the drawn cursor there, act without the pointer when the program allows it and
// borrow the pointer when it does not, then say what changed.
import { statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { ToolError, outputPath, saveCopy, type Caller, type ToolResult } from "../outputs";
import { judged } from "../tooldef";
import { remotePath } from "../scopes";
import { Lock, userIn, type Occupied } from "./inuse";
import { editReaches, editedReaches, pastedReaches, typedReaches } from "../extras/office";
import { AUTOCORRECT_WORDS, CLOSE_WORDS, COLUMNS_WORDS, EXCEL, REPLACE_WORDS, cellReaches, cellState, completes, excelMain, expectAfter, expectedOf, mayEnter, opensReplace, wanted, type CellState, type Expected } from "./cells";
import { chords as readChords, isClose, opensMenu, pastes, spreadsheetEntries, typedText } from "./keys";
import { isOffice, isSwitchyard, privateWindow } from "./sensitive";
import { BackendError, type AppEntry, type BorrowStep, type Box, type DesktopBackend, type Doing, type Look, type Manage, type Point, type Screen, type WindowInfo } from "./protocol";
import { can, centre, compact, diff, find, has, isControl, line, marks, norm, parseTarget, pressable, quote, resolve, scroller, under, write, type Item } from "./tree";
import { existsSync, programName, which } from "../../files";

export type DesktopMode = "shared" | "own";

/** Spreadsheets, whose cells take a formula typed in: Excel, LibreOffice Calc, WPS Spreadsheets. */
const SPREADSHEETS = new Set(["excel", "scalc", "soffice", "soffice.bin", "et"]);

/**
 * Refuses keys or text that would put a formula reaching outside the workbook into a spreadsheet
 * (=WEBSERVICE(...), =CALL(...)): the excel tool refuses to write one (reachingFormula), and typing
 * it on the screen is the same thing. The text is never quoted back, as it may be a secret's value.
 */
export function refuseReachingFormula(window: Pick<WindowInfo, "process">, text: string | undefined): void {
  if (text === undefined || !isSpreadsheet(window)) return;
  if (typedReaches(text)) throw new ToolError(`That would put a formula into ${window.process} that reaches outside the workbook (the web, another program, code or a file), or start one that autocomplete finishes as such. Formulas like that are written by the user, not by agents.`);
}

/**
 * Refuses a list of keys that would make such a formula in a spreadsheet, read cell by cell as
 * Excel takes the keys (spreadsheetEntries). An entry typed straight is judged as typed text; one
 * edited inside the cell is judged by what its pieces could make in any order (editedReaches).
 */
export function refuseReachingKeys(window: Pick<WindowInfo, "process">, list: number[][], pasted?: string): void {
  if (!isSpreadsheet(window)) return;
  for (const entry of spreadsheetEntries(list, pasted)) {
    if (!entry.edited) refuseReachingFormula(window, entry.text);
    else if (editedReaches(entry)) throw new ToolError(`In ${window.process}, keys that move the caret or delete inside a cell (f2, home, end, arrows while editing, backspace, delete) were mixed with typing letters, a formula sign or a path in the same cell: the pieces could make a formula that reaches outside the workbook (the web, another program, code or a file). Type the cell's whole new content instead: select the cell and type it, or use desktop_type.`);
  }
}

/**
 * Refuses an action in a spreadsheet that may paste the clipboard as it is (a menu entry, a button,
 * a letter in an open menu) while the clipboard holds a formula that reaches outside the workbook.
 * Pasted into a cell, text is a formula only when it starts with a sign, so plain text that names
 * such a function goes through; an "=" put in front of it later is judged as typing. In a dialog of
 * the spreadsheet a field may already hold the "=" (a name's "Refers to", a rule's formula), so
 * there the clipboard is judged as typed text is. Never quoted back.
 */
function refusePastedFormula(window: Pick<WindowInfo, "process" | "cls">, clip: string | undefined, dialog = false): void {
  if (clip === undefined || !isSpreadsheet(window)) return;
  if (dialog ? typedReaches(clip) : pastedReaches(clip)) throw new ToolError(`The clipboard holds a formula that reaches outside the workbook (the web, another program, code or a file), and in ${window.process} this could paste it, so nothing was done. Formulas like that are written by the user, not by agents.`);
}

/** The most clipboard text judged for a paste into a spreadsheet: a larger one is refused, not read slowly. */
export const CLIPBOARD_MOST = 1_000_000;

/**
 * Roles of what a click on a sheet reaches without choosing a command: a cell, the grid, a heading,
 * a text field, plain text. A click on one cannot paste, so the clipboard is not read for it; one on
 * anything else (a button, a menu or ribbon entry, a list's entry) may.
 */
const CELLISH = new Set(["row", "grid", "table", "columnheader", "header", "text", "document", "pane", "textbox", "group", "window", "status", "scrollbar"]);
const commandLike = (item: Item | undefined) => Boolean(item && !CELLISH.has(item.role));

/** A button that closes or cancels a dialog (Close, Cancel), which takes none of its fields. */
const closes = (item: Item | undefined) => Boolean(item && item.role === "button" && CLOSE_WORDS.test(item.name.replace(/&/g, "").trim()));

/**
 * One piece of what goes into Excel by the keyboard: a key (`codes`, with the character it types on
 * a US keyboard), text, or the click into a target (neither), with its steps and how to name it.
 */
interface ExcelUnit {
  steps: BorrowStep[];
  codes?: number[];
  text?: string;
  name: string;
}

/** Whether a piece may enter the cell being edited: a key that is not only typing, or a click. */
const entersCell = (unit: ExcelUnit) => (unit.codes ? mayEnter(unit.codes) : unit.text === undefined);

/** Roles of a dialog's controls whose text is read and judged: its fields. */
const FIELDS = new Set(["textbox", "combobox", "document", "custom"]);

/** A popup menu or list open in a window, whose entries a key may choose. */
const menuOpen = (items: Item[]) => items.some((item) => item.popup && ["menu", "menuitem", "listitem", "list"].includes(item.role) && !has(item, "offscreen"));

const isSpreadsheet = (window: Pick<WindowInfo, "process">) => SPREADSHEETS.has(window.process.toLowerCase().replace(/\.exe$/, ""));

/**
 * Words of a menu entry or button that pastes: Paste, Paste Special, and the same in Office's
 * languages. Whole words, told by letters of any script (\b knows only ASCII letters, so it never
 * held before a Cyrillic one); Chinese, Japanese and Korean are matched anywhere, as their words
 * are not set apart by spaces. "Collage" alone is a collage, not French Office's Paste (Coller,
 * Collage spécial).
 */
export const PASTE_WORDS = /(?<![\p{L}\p{N}_])(?:paste|einfügen|coller|collage\s+sp[ée]cial|pegar|pegado|colar|incolla|plakken|wklej|vložit|klistra\s+in|sæt\s+ind|lim\s+inn|yap[ıi]şt[ıi]r|beillesztés|liitä|lipire|lipește|prilepiť|prilepi|zalijepi|nalepi|επικόλληση|вставить|вставка|вставити|вставлення|поставяне|постави|налепи|הדבק|لصق|dán|tempel)(?![\p{L}\p{N}_])|貼り付け|貼付け|粘贴|貼上|붙여넣기/iu;

/**
 * Whether a control's whole name is a paste command's: a paste word with at most two more words
 * ("Paste Special", "Paste as Picture", "Inhalte einfügen", "形式を選択して貼り付け"), its
 * shortcut, access key and dots left out. A cell or a sentence that only holds such a word ("Pegar
 * fotos en el álbum", "Tempel der Artemis in Ephesos") is no paste command.
 */
export function pasteNamed(name: string | undefined): boolean {
  if (!name) return false;
  const bare = name.replace(/&/g, "").replace(/\s*\((?:[^()]*)\)\s*$/u, "").replace(/[\s.…:]+$/u, "").trim();
  if (!PASTE_WORDS.test(bare) || bare.length > 40) return false;
  return bare.replace(PASTE_WORDS, " ").trim().split(/\s+/).filter(Boolean).length <= 2;
}

export interface DesktopHooks {
  log(message: string): void;
  /** Adds a picture to a task's report; says so in a few words. */
  attach(taskId: string, path: string, caption: string, folder: string): string | undefined;
  /** The reason agents are stopped now, if they are. */
  frozen(): string | undefined;
  /** The desktop a caller works on when nobody chose one for it: the user's setting. Default "shared". */
  defaultMode?(key: string, client?: string): DesktopMode;
  /**
   * The text on the user's clipboard ("" when it holds none), read to judge a paste into a
   * spreadsheet; null when it holds more than `most` characters, which are then not read here.
   */
  clipboardText?(most?: number): Promise<string | null>;
  /** Windows' count of changes to the clipboard (GetClipboardSequenceNumber); 0 when it is not known. */
  clipboardStamp?(): number;
}

/**
 * Reaches the desktop of a caller. With `caller` it is one of its calls, and the desktop may be started for
 * it; without, only one that runs already is wanted (to stop something on it, to hide a cursor).
 */
export type MakeDesktop = (key: string, caller?: Caller) => DesktopBackend | Promise<DesktopBackend>;

export interface CursorView {
  key: string;
  label: string;
  color: string;
  position?: Point;
  window?: { id: string; title: string };
  doing?: string;
  /** What it waits for, when it waits. */
  waiting?: string;
  /** Drawn on the screen now. */
  visible: boolean;
  mode: DesktopMode;
}

/** What one caller has on the desktop. */
interface Seat {
  key: string;
  name: string;
  color: string;
  window?: number;
  title?: string;
  refs: Map<string, string>;
  /** ref → the control and its window. */
  back: Map<string, { id: string; window: number }>;
  seen: Map<number, Item[]>;
  nextRef: number;
  position?: Point;
  drawnAt: number;
  usedAt: number;
  doing?: string;
  waiting?: string;
  abort: AbortController;
}

interface Place {
  window: WindowInfo;
  all: WindowInfo[];
}

interface Spot extends Place {
  item?: Item;
  point: Point;
  items: Item[];
}

const SHOWN_MS = 20_000;
/** A window another agent acted in this recently is left to it. */
const HELD_MS = 30_000;
const COLORS: [RegExp, string, string][] = [[/claude/i, "Claude", "#d97757"], [/codex|openai|gpt/i, "Codex", "#0e9f7f"], [/cursor/i, "Cursor", "#3b82f6"], [/gemini/i, "Gemini", "#8b5cf6"]];
const SPARE = ["#7c5cff", "#db2777", "#ca8a04", "#0891b2", "#65a30d", "#dc2626"];

export const windowId = (hwnd: number) => `w${hwnd.toString(16)}`;
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
const named = (window: WindowInfo) => `${quote(window.title || window.process, 60)} (${windowId(window.hwnd)})`;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    if (signal.aborted) return fail(signal.reason);
    const quit = () => {
      clearTimeout(timer);
      fail(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", quit);
      done();
    }, ms);
    signal.addEventListener("abort", quit, { once: true });
  });

/** One window as a line of desktop_windows. */
export function windowLine(window: WindowInfo): string {
  const [x, y, w, h] = window.bounds;
  // A password manager's title can name what is open in it: only that it is there is said.
  const hidden = Boolean(privateWindow(window));
  const notes = [hidden ? "private: no agent may read or work it" : "", window.foreground ? "in front" : "", window.maximized ? "maximized" : "", window.disabled ? "waits for its own dialog" : "", window.hung ? "not responding" : "", window.elevated ? "runs as administrator, cannot be driven" : ""].filter(Boolean);
  return `${windowId(window.hwnd)} ${hidden ? "(private)" : quote(window.title || "(no title)", 90)} ${window.process} pid ${window.pid}, ${window.minimized ? "minimized" : `screen ${window.screen} at ${x},${y} ${w}x${h}`}${notes.length ? `, ${notes.join(", ")}` : ""}`;
}

/** Finds the window an agent means: its id, a part of its title, its program, or pid=…. */
export function pickWindow(windows: WindowInfo[], wanted: string): { window?: WindowInfo; error?: string } {
  const text = wanted.trim();
  const id = /^w([0-9a-f]+)$/i.exec(text);
  const byId = id && windows.find((window) => window.hwnd === Number.parseInt(id[1]!, 16));
  if (byId) return { window: byId };
  const pid = /^pid=(\d+)$/i.exec(text);
  const q = text.toLowerCase();
  const tiers = pid
    ? [windows.filter((window) => window.pid === Number(pid[1]))]
    : [windows.filter((window) => window.title.toLowerCase() === q), windows.filter((window) => window.title.toLowerCase().includes(q)), windows.filter((window) => window.process.toLowerCase() === q.replace(/\.exe$/, "")), windows.filter((window) => window.process.toLowerCase().includes(q))];
  const list = (some: WindowInfo[]) => some.slice(0, 15).map(windowLine).join("\n");
  for (const tier of tiers) {
    if (tier.length === 1) return { window: tier[0] };
    if (tier.length) return { error: `${tier.length} windows match ${quote(wanted)}. Name one by its id:\n${list(tier)}` };
  }
  return { error: id ? `The window ${text} is closed. Open windows:\n${list(windows)}` : `No window matches ${quote(wanted)}. Open windows:\n${list(windows) || "none"}` };
}

/** Finds the program an agent means in the Start menu's list. */
export function pickApp(apps: AppEntry[], wanted: string): { app?: AppEntry; error?: string; among?: string[] } {
  const q = wanted.trim().toLowerCase();
  const name = (app: AppEntry) => app.name.toLowerCase();
  const tiers = [apps.filter((app) => name(app) === q || app.id.toLowerCase() === q), apps.filter((app) => basename(app.path ?? "").toLowerCase().replace(/\.exe$/, "") === q.replace(/\.exe$/, "")), apps.filter((app) => name(app).startsWith(q)), apps.filter((app) => name(app).includes(q))];
  for (const tier of tiers) {
    const unlike = tier.filter((app, index) => tier.findIndex((other) => name(other) === name(app)) === index);
    if (unlike.length === 1) return { app: tier[0] };
    if (unlike.length) return { among: unlike.map((app) => app.name), error: `${unlike.length} programs match ${quote(wanted)}: ${unlike.slice(0, 12).map((app) => app.name).join(", ")}. Give the full name.` };
  }
  const words = q.split(/\W+/).filter((word) => word.length > 2);
  const near = apps.filter((app) => words.some((word) => name(app).includes(word))).slice(0, 8);
  return { error: `The Start menu has no program called ${quote(wanted)}.${near.length ? ` Close: ${near.map((app) => app.name).join(", ")}.` : ""} A program can also be started with path.` };
}

/** What a call waits for, given up at once when its caller is stopped. */
const unlessStopped = <T>(work: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((done, fail) => {
    if (signal.aborted) return fail(signal.reason);
    const quit = () => fail(signal.reason);
    signal.addEventListener("abort", quit, { once: true });
    work.then(done, fail).finally(() => signal.removeEventListener("abort", quit));
  });

/** Refuses a window no agent may read or work (sensitive.ts). */
function refusePrivate(window: WindowInfo): void {
  const why = privateWindow(window);
  if (why) throw new ToolError(`${why}. If the task needs something from it, ask the user (ask_user).`);
}

/**
 * Refuses a picture of a part of the screen where a window no agent may read is showing. Switchyard's
 * own window is left out here: it is open most of the time, and while it shows the phone's pairing
 * code or a secret being typed it hides itself from screen pictures (the app's window_protect), so a
 * picture shows it blank there. Reading or working it directly stays refused (refusePrivate).
 */
function refusePrivateIn(all: WindowInfo[], region?: Box): void {
  const meets = (b: Box) => !region || (b[0] < region[0] + region[2] && region[0] < b[0] + b[2] && b[1] < region[1] + region[3] && region[1] < b[1] + b[3]);
  const shown = all.find((window) => !window.minimized && !isSwitchyard(window) && privateWindow(window) && meets(window.bounds));
  if (shown) throw new ToolError(`${shown.process} is open ${region ? "in that part of the screen" : "on the screen"}, and no agent may see it. Ask the user to minimize it, or take a picture of one window.`);
}

export class DesktopService {
  private seats = new Map<string, Seat>();
  private modes = new Map<string, DesktopMode>();
  /** What the user chose for one caller in the app, over their setting. */
  private userChosen = new Map<string, DesktopMode>();
  private makers = new Map<DesktopMode, MakeDesktop>();
  private holds = new Map<number, { key: string; name: string; at: number }>();
  private lock = new Lock();
  /** What the clipboard held when it was last read, by Windows' count of its changes. */
  private clip: { stamp: number; text: string | null } | undefined;
  /** Windows where a menu or the ribbon's key tips may have been left open by keys, so a later key may choose from it. */
  private menuLeft = new Set<number>();
  /** What the last look saw of the cell editing in an Excel window, by its main window. */
  private cells = new Map<number, { state: CellState; at: number }>();
  private appList: { at: number; apps: AppEntry[] } | undefined;

  constructor(private readonly hooks: DesktopHooks) {}

  // ---- which desktop ----

  /** Says how to reach the desktop of a mode. "own" is provided by src/toolbox/desktop/own/. */
  provide(mode: DesktopMode, make: MakeDesktop): void {
    this.makers.set(mode, make);
  }

  /** The desktop the user chose for a caller: in the app for this one, else in the settings. */
  userMode(key: string, client?: string): DesktopMode {
    return this.userChosen.get(key) ?? this.hooks.defaultMode?.(key, client) ?? "shared";
  }

  mode(key: string, client?: string): DesktopMode {
    const user = this.userMode(key, client);
    // The user's "own" holds whatever an agent chose: only the user puts an agent on their screen.
    if (user === "own") return "own";
    return this.modes.get(key) ?? user;
  }

  /** `byUser`: chosen in the app, which an agent's own choice cannot undo. */
  setMode(key: string, mode: DesktopMode, byUser = false): void {
    if (mode !== "shared" && mode !== "own") throw new ToolError(`desktop_mode is "shared" or "own", not "${mode}".`);
    const before = this.mode(key);
    if (byUser) this.userChosen.set(key, mode);
    this.modes.set(key, mode);
    if (this.mode(key) !== before) {
      this.stopCaller(key, "the desktop it works on was changed");
      this.forget(key);
    }
  }

  private async backend(key: string, caller?: Caller): Promise<DesktopBackend> {
    const mode = this.mode(key, caller?.client);
    const make = this.makers.get(mode);
    if (!make) throw new ToolError(mode === "own" ? "A desktop of your own is not available here. Tell the user what you need the desktop for; only they can let you work on their screen." : "The desktop tools are not running.");
    return make(key, caller);
  }

  // ---- seats ----

  private seat(caller: Caller): Seat {
    let seat = this.seats.get(caller.key);
    if (!seat) {
      const now = Date.now();
      for (const old of [...this.seats.values()]) if (now - old.usedAt > 3_600_000 && !old.doing) this.end(old.key);
      const kind = COLORS.find(([pattern]) => pattern.test(caller.client ?? ""));
      const base = kind?.[1] ?? (caller.client?.trim().slice(0, 24) || "Agent");
      const used = [...this.seats.values()];
      let name = base;
      for (let n = 2; used.some((entry) => entry.name === name); n++) name = `${base} ${n}`;
      const color = [kind?.[2], ...SPARE].find((entry) => entry && !used.some((other) => other.color === entry)) ?? SPARE[used.length % SPARE.length]!;
      seat = { key: caller.key, name, color, refs: new Map(), back: new Map(), seen: new Map(), nextRef: 1, drawnAt: 0, usedAt: now, abort: new AbortController() };
      this.seats.set(caller.key, seat);
    }
    seat.usedAt = Date.now();
    return seat;
  }

  private forget(key: string): void {
    this.seats.delete(key);
    for (const [hwnd, hold] of this.holds) if (hold.key === key) this.holds.delete(hwnd);
  }

  /** Stops what one caller is doing on the desktop now; it may start something new. */
  stopCaller(key: string, why = "the user stopped it"): boolean {
    const seat = this.seats.get(key);
    if (!seat) return false;
    const busy = Boolean(seat.doing);
    seat.abort.abort(new ToolError(`Stopped: ${why}.`));
    seat.abort = new AbortController();
    void this.quietly(key, async (desktop) => {
      await desktop.stop(key);
      await desktop.hideCursor(key);
    });
    seat.drawnAt = 0;
    return busy;
  }

  /** The caller is gone: its cursor, refs and holds go too. The programs it opened stay, as they are the user's. */
  end(key: string): void {
    this.userChosen.delete(key);
    if (!this.seats.has(key)) return void this.modes.delete(key);
    this.seats.get(key)!.abort.abort(new ToolError("Stopped: the task ended."));
    void this.quietly(key, async (desktop) => {
      await desktop.stop(key);
      await desktop.hideCursor(key, true);
    });
    this.forget(key);
    this.modes.delete(key);
  }

  freeze(on: boolean, reason: string): void {
    if (on) for (const key of this.seats.keys()) this.stopCaller(key, `the user stopped all agents (${reason})`);
  }

  private async quietly(key: string, work: (desktop: DesktopBackend) => Promise<void>): Promise<void> {
    try {
      await work(await this.backend(key));
    } catch {
      // nothing to stop or hide where there is no desktop
    }
  }

  view(): { cursors: CursorView[]; borrowing?: string } {
    const now = Date.now();
    return {
      cursors: [...this.seats.values()].map((seat) => ({
        key: seat.key, label: seat.name, color: seat.color, position: seat.position, window: seat.window ? { id: windowId(seat.window), title: seat.title ?? "" } : undefined,
        doing: seat.doing, waiting: seat.waiting, visible: Boolean(seat.position) && (Boolean(seat.waiting) || now - seat.drawnAt < SHOWN_MS), mode: this.mode(seat.key),
      })),
      borrowing: this.lock.holder,
    };
  }

  /** Runs one call: keeps what it is doing for the app, and turns the helper's words into sentences. */
  private async work<T>(caller: Caller, doing: string, run: (seat: Seat, desktop: DesktopBackend, signal: AbortSignal) => Promise<T>): Promise<T> {
    const seat = this.seat(caller);
    // A call given up (its tools server went away, its task ended) stops what it does on the desktop.
    if (caller.signal?.aborted) throw caller.signal.reason;
    const given = () => this.stopCaller(caller.key, "the call was given up");
    caller.signal?.addEventListener("abort", given, { once: true });
    const signal = seat.abort.signal;
    // From its first call on a caller stays on the desktop it started on, also when the user's setting changes.
    if (!this.modes.has(caller.key)) this.modes.set(caller.key, this.mode(caller.key, caller.client));
    seat.doing = doing;
    let desktop: DesktopBackend | undefined;
    try {
      desktop = await unlessStopped(this.backend(caller.key, caller), signal);
      return await run(seat, desktop, signal);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      if (err instanceof BackendError) throw new ToolError(this.explain(err));
      throw err;
    } finally {
      caller.signal?.removeEventListener("abort", given);
      seat.doing = undefined;
      if (seat.waiting) {
        seat.waiting = undefined;
        void desktop?.bubble(seat.key, undefined);
      }
    }
  }

  private explain(err: BackendError): string {
    switch (err.code) {
      case "gone": return "That window is closed. desktop_windows lists the ones that are open.";
      case "stale": return "That control is not there any more. Take a new desktop_snapshot, or name it by its text.";
      case "disabled": return "The control is disabled right now, so nothing was done.";
      case "denied": return "Windows refused it: the program runs as administrator and Switchyard does not. The user has to do this step themselves (ask_user).";
      case "hung": return "The window is not responding. Wait a moment (desktop_wait) and try again.";
      case "unreadable": return `The window could not be read (${err.detail}). Try desktop_screenshot.`;
      case "minimized": return "The window is minimized, so there is nothing to see. window_manage with action \"restore\" brings it back without taking the keyboard.";
      case "frozen": case "stopped": return `Stopped: ${this.hooks.frozen() ?? "the user stopped it"}.`;
      case "covered": return `Another window lies on top at that point (${quote(err.detail)}), so nothing was clicked.`;
      case "range": return `The value has to be from ${err.detail.replace(" to ", " to ")}.`;
      case "busy": return `Not done: ${err.detail}.`;
      default:
        // The program is in the middle of answering an earlier press, usually with a dialog of its own open.
        if (err.message === "busy inside") return "The program is busy with what was pressed before and cannot be read now, usually because a dialog is open. desktop_windows lists it; desktop_screenshot and desktop_ocr can read it, and desktop_press or a click on a point can answer it.";
        return err.message;
    }
  }

  // ---- windows and controls ----

  /**
   * The window a call would act in, found without acting or remembering anything: for the tool
   * permissions, which ask about a program and treat a console as a shell. Undefined when it cannot be told.
   */
  async peek(caller: Caller, args: { window?: string; target?: string }): Promise<WindowInfo | undefined> {
    const seat = this.seats.get(caller.key);
    const desktop = await this.backend(caller.key, caller);
    const all = await desktop.windows();
    if (args.window) return pickWindow(all, args.window).window;
    const target = args.target ? parseTarget(args.target) : undefined;
    const known = target && "ref" in target ? seat?.back.get(target.ref)?.window : undefined;
    const hwnd = known ?? seat?.window;
    if (hwnd !== undefined) return all.find((entry) => entry.hwnd === hwnd);
    if (target && "point" in target) {
      const [x, y] = target.point;
      return all.find((window) => !window.minimized && x >= window.bounds[0] && x < window.bounds[0] + window.bounds[2] && y >= window.bounds[1] && y < window.bounds[1] + window.bounds[3]);
    }
    return undefined;
  }

  /** The window a call is about: the one it names, or the one the caller is in. */
  private async place(seat: Seat, desktop: DesktopBackend, wanted?: string): Promise<Place> {
    const all = await desktop.windows();
    if (wanted) {
      let { window, error } = pickWindow(all, wanted);
      const id = /^w([0-9a-f]+)$/i.exec(wanted.trim());
      // A dialog or popup without a title is not in the list, but its id was given out all the same.
      if (!window && id) window = await desktop.snapshot(Number.parseInt(id[1]!, 16), { max: 1 }).then((tree) => tree.window).catch(() => undefined);
      if (!window) throw new ToolError(error!);
      refusePrivate(window);
      this.enter(seat, window);
      return { window, all };
    }
    if (!seat.window) throw new ToolError(`Say which window. Open windows:\n${all.slice(0, 20).map(windowLine).join("\n") || "none"}`);
    const window = all.find((entry) => entry.hwnd === seat.window) ?? (await desktop.snapshot(seat.window, { max: 1 }).then((tree) => tree.window).catch(() => undefined));
    if (!window) {
      const title = seat.title;
      seat.window = undefined;
      throw new ToolError(`Your window ${quote(title ?? "")} is closed. Open windows:\n${all.slice(0, 20).map(windowLine).join("\n") || "none"}`);
    }
    refusePrivate(window);
    this.enter(seat, window);
    return { window, all };
  }

  private enter(seat: Seat, window: WindowInfo): void {
    seat.window = window.hwnd;
    seat.title = window.title || window.process;
  }

  /** Reads a window's controls, with refs that stay the same from one look to the next. */
  private async read(seat: Seat, desktop: DesktopBackend, window: WindowInfo, options: { max?: number; root?: string } = {}): Promise<{ items: Item[]; truncated: boolean; window: WindowInfo }> {
    refusePrivate(window);
    let tree = await desktop.snapshot(window.hwnd, options);
    // Browsers and Electron programs describe their content only once someone asks; it takes them a moment.
    if (!options.root && /^Chrome_WidgetWin/.test(window.cls) && !tree.items.some((node) => node.role === "document" && node.name)) {
      await Bun.sleep(700);
      tree = await desktop.snapshot(window.hwnd, options);
    }
    if (tree.window.minimized) for (const node of tree.items) node.states = node.states?.filter((state) => state !== "offscreen");
    const items = compact(tree.items, (id) => {
      let ref = seat.refs.get(id);
      if (!ref) {
        ref = `d${seat.nextRef++}`;
        seat.refs.set(id, ref);
        seat.back.set(ref, { id, window: window.hwnd });
      }
      return ref;
    });
    if (seat.refs.size > 20_000) this.trim(seat, items);
    if (!options.root) seat.seen.set(window.hwnd, items);
    return { items, truncated: tree.truncated, window: tree.window };
  }

  private trim(seat: Seat, keep: Item[]): void {
    const ids = new Set(keep.map((item) => item.id));
    for (const [id, ref] of seat.refs) {
      if (ids.has(id)) continue;
      seat.refs.delete(id);
      seat.back.delete(ref);
    }
  }

  /** Finds what a target names, reading the window when the last look does not settle it. */
  private async spot(seat: Seat, desktop: DesktopBackend, args: { target: string; window?: string; nth?: number }, options: { field?: boolean } = {}): Promise<Spot> {
    const target = parseTarget(args.target);
    if ("point" in target) {
      const point = target.point;
      const all = args.window || seat.window ? undefined : await desktop.windows();
      const holds = all?.find((window) => !window.minimized && point[0] >= window.bounds[0] && point[0] < window.bounds[0] + window.bounds[2] && point[1] >= window.bounds[1] && point[1] < window.bounds[1] + window.bounds[3]);
      const place = holds ? { window: holds, all: all! } : await this.place(seat, desktop, args.window);
      if (holds) this.enter(seat, holds);
      const { items } = await this.read(seat, desktop, place.window);
      const [x, y, w, h] = place.window.bounds;
      const popup = items.some((item) => item.popup && point[0] >= item.box[0] && point[0] < item.box[0] + item.box[2] && point[1] >= item.box[1] && point[1] < item.box[1] + item.box[3]);
      if (!popup && !place.window.minimized && (point[0] < x || point[1] < y || point[0] >= x + w || point[1] >= y + h)) throw new ToolError(`${point.join(",")} is outside the window ${named(place.window)}, which is at ${x},${y} and ${w}x${h}. Points are screen coordinates, as in snapshots with boxes and in the note under a screenshot.`);
      return { ...place, items, point, item: under(items, point) };
    }
    const known = "ref" in target ? seat.back.get(target.ref) : undefined;
    const place = await this.place(seat, desktop, args.window ?? (known ? windowId(known.window) : undefined));
    // A ref from the last look is acted on as it is: the helper says so when the control is gone.
    const last = seat.seen.get(place.window.hwnd);
    let items = "ref" in target && last?.some((item) => item.ref === target.ref) ? last : (await this.read(seat, desktop, place.window)).items;
    const { item, error } = resolve(items, target, { nth: args.nth, field: options.field });
    if (!item) throw new ToolError(error!);
    return { ...place, items, item, point: centre(item.box) };
  }

  // ---- the user comes first ----

  /**
   * A paste into a spreadsheet types the clipboard's text, and Excel makes a formula of pasted text
   * that starts with "=": so it is judged (pastedReaches), and an agent cannot put such a formula on
   * the clipboard and paste it. It is read only for an action that may paste (`maybe`): a paste key,
   * a paste command, a choice from a menu or the ribbon; and read again only when Windows says the
   * clipboard changed since. More than CLIPBOARD_MOST characters are refused, not judged. The text
   * is never quoted back. On the own desktop the clipboard is the sandbox's, which is not read from
   * here: a sure paste into a spreadsheet there (`surely`) is refused.
   */
  private async pasted(desktop: DesktopBackend, window: WindowInfo, surely: boolean, maybe: boolean): Promise<string | undefined> {
    if (!isSpreadsheet(window) || !(surely || maybe)) return undefined;
    if (!desktop.shared && !surely) return undefined;
    if (!desktop.shared) throw new ToolError(`What would be pasted into ${window.process} on your own desktop cannot be checked, so nothing was pasted. Type it instead (desktop_type).`);
    let stamp = 0;
    try {
      stamp = this.hooks.clipboardStamp?.() ?? 0;
    } catch {
      stamp = 0;
    }
    let text: string | null;
    if (stamp && this.clip?.stamp === stamp) text = this.clip.text;
    else {
      try {
        if (!this.hooks.clipboardText) throw new Error("no reader");
        text = await this.hooks.clipboardText(CLIPBOARD_MOST);
      } catch {
        throw new ToolError(`What is on the clipboard could not be read, so nothing was pasted into ${window.process}.`);
      }
      if (text !== null && text.length > CLIPBOARD_MOST) text = null;
      this.clip = stamp ? { stamp, text } : undefined;
    }
    if (text === null) throw new ToolError(`The clipboard holds more than ${CLIPBOARD_MOST / 1_000_000} million characters, too much to check before a paste into ${window.process}, so nothing was done. Copy a smaller part, or write the cells with the excel tool.`);
    return text;
  }

  /**
   * Refuses a click, menu entry, button or key that may paste a formula reaching outside the workbook
   * into a spreadsheet. Excel's paste entries are often named for what they do ("Values (V)",
   * "Keep Text Only (T)"), and one may be chosen in a menu that an earlier call opened, so in a
   * spreadsheet a choice from a menu or the ribbon is judged as a paste, whatever it is named. On the
   * own desktop, where the clipboard cannot be read, only a command named Paste is refused.
   */
  private async refusePaste(desktop: DesktopBackend, place: Place, how: { surely: boolean; maybe: boolean }): Promise<string | undefined> {
    if (!isSpreadsheet(place.window)) return undefined;
    const clip = await this.pasted(desktop, place.window, how.surely, how.maybe);
    refusePastedFormula(place.window, clip, this.inDialog(place));
    return clip;
  }

  /** A dialog of a spreadsheet, not its main window: there a field may take a formula without a cell. */
  private inDialog(place: Place): boolean {
    const main = excelMain(place.window, place.all);
    return main ? main.hwnd !== place.window.hwnd : Boolean(place.window.owner);
  }

  /**
   * Refuses, in a spreadsheet, the features that rewrite cells without one being edited, so that
   * what they make cannot be read before they make it: Replace (ctrl+h, a Replace button, tab or
   * entry, and anything done in a Find and Replace window but closing it), Text to Columns, and in
   * every Office program AutoCorrect, whose list Office's programs share. The excel tool changes
   * cells instead, and refuses formulas that reach outside the workbook.
   */
  private refuseRewrite(place: Place, what: { names?: (string | undefined)[]; item?: Item; keys?: number[][] }): void {
    const { window } = place;
    const office = isOffice(window);
    if (!office) return;
    const sheet = isSpreadsheet(window);
    const words = (text: string) => (sheet && (REPLACE_WORDS.test(text) || COLUMNS_WORDS.test(text))) || AUTOCORRECT_WORDS.test(text);
    const told = sheet ? "Replace, Text to Columns and AutoCorrect change" : "AutoCorrect changes";
    const why = `In ${window.process}, ${told} cells without one being edited, so what they would make cannot be checked first, and agents do not use them on the screen. Use the excel tool to find and change cells (it refuses formulas that reach outside the workbook).`;
    if (sheet && what.keys?.some(opensReplace)) throw new ToolError(`${why} ctrl+h opens Replace.`);
    const named = [...(what.names ?? []), ...(commandLike(what.item) ? [what.item!.name] : [])].filter((one): one is string => Boolean(one));
    if (named.some(words)) throw new ToolError(why);
    if (!this.inDialog(place) || !words(window.title)) return;
    // In such a window only closing it is done: Esc or alt+f4, or its Close or Cancel button.
    const closing = what.keys ? what.keys.length === 1 && (what.keys[0]!.length === 1 && what.keys[0]![0] === 0x1b || isClose(what.keys[0]!)) : Boolean(what.item && CLOSE_WORDS.test(what.item.name.replace(/&/g, "").trim()));
    if (!closing) throw new ToolError(`${why} ${quote(window.title, 60)} can only be closed (Esc, or its Close button).`);
  }

  // ---- the cell being edited, in Excel (cells.ts) ----

  /** How long a look stands for the next call, without looking again (cellNow). */
  private static READY_MS = 15_000;

  /** Notes what a look saw of an Excel window's cell editing. */
  private noted(main: WindowInfo, state: CellState): CellState {
    this.cells.set(main.hwnd, { state, at: Date.now() });
    return state;
  }

  /**
   * What the cell editing in Excel is now: as the last look saw it, when that was a moment ago, saw
   * the sheet ready or a cell's text, and nothing has happened since (each action of an agent's in
   * Excel drops what was seen before it, and only its own look after it says what it left; and no
   * input from the user); otherwise looked at, with the window in front for a moment (a borrow with
   * only a look), as a program's keyboard is set only then.
   */
  private async cellNow(seat: Seat, desktop: DesktopBackend, window: WindowInfo, main: WindowInfo, wait: { until: number; ms: number }, fresh = false): Promise<CellState> {
    const known = this.cells.get(main.hwnd);
    const age = known ? Date.now() - known.at : Infinity;
    // Only while nobody has touched the keyboard or mouse since: the user may have opened a cell.
    if (!fresh && (known?.state.kind === "ready" || known?.state.kind === "editing") && age < DesktopService.READY_MS && ((await desktop.user().catch(() => undefined))?.idleMs ?? 0) >= age) return known.state;
    let looks: Look[] = [];
    try {
      looks = (await this.borrow(seat, desktop, window, [{ look: EXCEL.bar }], wait)).looks;
    } catch (err) {
      if (err instanceof ToolError && /^Not done:/.test(err.message)) throw err;
      return this.noted(main, { kind: "unknown", why: err instanceof Error ? err.message : String(err) });
    }
    return this.noted(main, cellState(looks.at(-1)));
  }

  /**
   * Judges a cell of Excel's as it is just before a key, a click or the end of a call could enter it:
   * text that reaches outside the workbook, or that cannot be read while a cell may be edited, is
   * cancelled with Esc (so nothing is entered, and nothing is left for the user to enter), and the
   * call is refused, saying where it stopped. The text is never quoted back.
   */
  private async judgeCell(seat: Seat, desktop: DesktopBackend, window: WindowInfo, main: WindowInfo, state: CellState, completing: boolean, where: string, wait: { until: number; ms: number }): Promise<void> {
    if (!cellReaches(state, completing)) return;
    let after: CellState | undefined;
    try {
      // With Formula AutoComplete's list open, the first Esc only closes the list.
      for (let tries = 0; tries < 3 && (!after || after.kind === "editing" || after.kind === "unknown"); tries++) after = this.noted(main, cellState((await this.borrow(seat, desktop, window, [{ chord: [0x1b] }, { look: EXCEL.bar }], wait)).looks.at(-1)));
    } catch {
      after = undefined;
    }
    const left = !after || cellReaches(after, true) ? " Esc could not be pressed or did not end the edit, so the cell may still be open: the user should press Esc in it." : "";
    if (state.kind === "unknown") throw new ToolError(`Whether a cell in ${window.process} is being edited, and what it holds, could not be read (${state.why}), so Esc was pressed ${where} and nothing more was done.${left} Try again, or write the cells with the excel tool.`);
    throw new ToolError(`The cell being edited in ${window.process} held a formula that reaches outside the workbook (the web, another program, code or a file)${completing ? ", or the start of one that autocomplete finishes as such" : ""}, so Esc was pressed ${where}: nothing was entered, and nothing is left for the user to enter.${left} Formulas like that are written by the user, not by agents.`);
  }

  /**
   * In Excel, before a click, a menu entry or another action: a click elsewhere enters the cell
   * being edited, so it is judged first. Undefined outside Excel.
   */
  private async beforeAct(seat: Seat, desktop: DesktopBackend, place: Place, wait: { until: number; ms: number }, options: { closing?: boolean } = {}): Promise<{ main: WindowInfo; state: CellState } | undefined> {
    const main = excelMain(place.window, place.all);
    if (!main) return undefined;
    const state = await this.cellNow(seat, desktop, place.window, main, wait);
    // What was seen stands no longer once this call acts: only a look after the action says what it
    // left (a button such as AutoSum opens a cell, and Paste puts the clipboard into it, 18/1.2).
    this.cells.delete(main.hwnd);
    await this.judgeCell(seat, desktop, place.window, main, state, false, "before it", wait);
    if (!options.closing) await this.judgeFields(seat, desktop, place.window, main, "before it", wait);
    return { main, state };
  }

  /**
   * In Excel, at the end of a call: the cell being edited is judged as the user would find it, with
   * what autocomplete could finish, and so are the fields of the dialog the call worked in.
   * `looked` is what a look at the end of the call's last borrow saw; without one the cell is
   * looked at again, after every action: a click, an invoked button, a menu entry or a paste may
   * have opened a cell or put text into it (18/1.2).
   */
  private async afterAct(seat: Seat, desktop: DesktopBackend, window: WindowInfo, before: { main: WindowInfo; state: CellState } | undefined, wait: { until: number; ms: number }, how: { looked?: Look } = {}): Promise<void> {
    if (!before) return;
    const { main } = before;
    let state = how.looked ? this.noted(main, cellState(how.looked)) : await this.cellNow(seat, desktop, window, main, wait, true);
    // A dialog the call closed (its OK) can no longer be looked in: the keyboard is back in the
    // window it belonged to, so that is where the cell is read.
    if (window.hwnd !== main.hwnd && state.kind === "unknown" && !(await desktop.windows()).some((one) => one.hwnd === window.hwnd)) {
      window = main;
      state = await this.cellNow(seat, desktop, main, main, wait, true);
    }
    await this.judgeCell(seat, desktop, window, main, state, true, "at the end of the call", wait);
    await this.judgeFields(seat, desktop, window, main, "at the end of the call", wait);
    await this.judgeOpened(seat, desktop, window, main, state, "at the end of the call", wait);
  }

  /**
   * A dialog the call's keys opened from the sheet (ctrl+f3, alt+d l): its fields are judged as the
   * fields of a dialog the call worked in, so it is not left holding what the keys typed for the user
   * to accept (19/1.3).
   */
  private async judgeOpened(seat: Seat, desktop: DesktopBackend, window: WindowInfo, main: WindowInfo, state: CellState, where: string, wait: { until: number; ms: number }): Promise<void> {
    if (state.kind !== "dialog" || state.hwnd === window.hwnd) return;
    // A window the list leaves out (no title, a popup's class, cloaked) is still read by its handle:
    // one that cannot be read is cancelled, not let through.
    const opened = (await desktop.windows()).find((one) => one.hwnd === state.hwnd) ?? { ...main, hwnd: state.hwnd, title: "", owner: main.hwnd, foreground: true, minimized: false, maximized: false };
    await this.judgeFields(seat, desktop, opened, main, where, wait);
  }

  /**
   * In one of Excel's dialogs (Name Manager's "Refers to", a validation or formatting rule's
   * formula, Insert Function's arguments): its fields' text, read through UI Automation, judged as
   * a formula is (editReaches), before what may accept the dialog and at the end of every call. A
   * field that reaches outside the workbook, or one that could not be read whole, makes Esc be
   * pressed in the dialog, which cancels it, and the call refused. Nothing in the main window.
   */
  private async judgeFields(seat: Seat, desktop: DesktopBackend, window: WindowInfo, main: WindowInfo, where: string, wait: { until: number; ms: number }): Promise<void> {
    if (window.hwnd === main.hwnd) return;
    let items: Item[] | undefined;
    try {
      items = (await this.read(seat, desktop, window)).items;
    } catch (err) {
      // Closed by what was done (its OK): its fields were judged before that.
      if (err instanceof BackendError && err.code === "gone") return;
      items = undefined;
    }
    // A dialog's field has no Formula AutoComplete, so it is judged as written: the start of a name
    // (=Age, =Text) is no function that autocomplete finishes (19/1.2). A text field whose text could
    // not be read at all is not taken to be harmless (19/1.1). The helper leaves an empty field's value
    // out, so one with no value is empty when its text can be read (it can take a value or text, or is
    // read-only), and unread when it cannot, or when the helper says reading it failed.
    const unread = (item: Item) => (item.role === "textbox" || item.role === "document") && item.value === undefined && !item.states?.includes("readonly") && (item.unread === true || !item.can?.some((one) => one === "value" || one === "text"));
    const bad = !items ? "could not be read" : items.some((item) => FIELDS.has(item.role) && (unread(item) || (item.value !== undefined && ((item.length ?? 0) > item.value.length || editReaches(item.value, false))))) ? "reaches" : undefined;
    if (!bad) return;
    let left = " Esc could not be pressed, or did not close it, so the dialog may still be open: the user should cancel it.";
    try {
      // A dropdown open in the dialog takes the first Esc.
      for (let tries = 0; tries < 2 && left; tries++) {
        await this.borrow(seat, desktop, window, [{ chord: [0x1b] }], wait);
        // Closed when it is out of the list and its handle is gone: a dialog the list leaves out is
        // never in it, open or not.
        const listed = (await desktop.windows()).some((one) => one.hwnd === window.hwnd);
        if (!listed && (await desktop.snapshot(window.hwnd, { max: 1 }).then(() => false, (err) => err instanceof BackendError && err.code === "gone"))) left = "";
      }
    } catch {
      // said in `left`
    }
    if (bad === "reaches") throw new ToolError(`A field of ${quote(window.title || window.process, 60)} in ${window.process} held a formula that reaches outside the workbook (the web, another program, code or a file), or the start of one, so Esc was pressed ${where} to cancel the dialog: nothing of it was taken.${left} Formulas like that are written by the user, not by agents; for names, validation and formatting rules use the excel tool.`);
    throw new ToolError(`The fields of ${quote(window.title || window.process, 60)} in ${window.process} could not be read, so Esc was pressed ${where} to cancel the dialog.${left} Try again, or use the excel tool.`);
  }

  private mayAct(seat: Seat, desktop: DesktopBackend, { window, all, item }: Place & { item?: Item }): void {
    // A window with a dialog open takes no input; what is sent to it all the same is lost.
    if (window.disabled && !item?.popup) {
      const dialog = all.find((entry) => entry.owner === window.hwnd);
      throw new ToolError(`${named(window)} takes no input now${dialog ? `: it waits for its dialog. Answer that first: ${windowLine(dialog)}` : ", usually because a dialog of it is open."}`);
    }
    refusePrivate(window);
    if (!desktop.shared) return;
    // Known as private above already; kept for a window whose program is read only now.
    if (isSwitchyard(window)) throw new ToolError("That is Switchyard itself, where the user decides what agents may do. No agent may read or work it.");
    if (window.elevated) throw new ToolError(`${quote(window.title)} runs as administrator, and Windows lets no ordinary program drive it. The user has to do this step (ask_user).`);
    const hold = this.holds.get(window.hwnd);
    if (hold && hold.key !== seat.key && Date.now() - hold.at < HELD_MS && this.seats.has(hold.key)) throw new ToolError(`${hold.name}, another agent, is working in ${named(window)}. Leave it to them, or try again in ${seconds(HELD_MS)}.`);
    this.holds.set(window.hwnd, { key: seat.key, name: seat.name, at: Date.now() });
  }

  /** Waits until the user is not in the window. Says what it waits for under the drawn cursor. */
  private async userLeaves(seat: Seat, desktop: DesktopBackend, window: WindowInfo, wait: { until: number; ms: number }, options: { at?: Point; borrowing?: boolean } = {}): Promise<void> {
    if (!desktop.shared) return;
    const signal = seat.abort.signal;
    let free = 0;
    for (let first = true; ; first = false) {
      const [user, all] = await Promise.all([desktop.user(), desktop.windows()]);
      const now = all.find((entry) => entry.hwnd === window.hwnd) ?? window;
      const occupied: Occupied = { hwnds: [window.hwnd, ...all.filter((entry) => entry.owner === window.hwnd).map((entry) => entry.hwnd)], bounds: now.bounds, minimized: now.minimized };
      const why = userIn(user, occupied, options.borrowing);
      if (!why) {
        // A pointer on its way across the window is not yet a user who left it.
        if (first || ++free >= 2) break;
      } else {
        free = 0;
        if (Date.now() >= wait.until) throw new ToolError(`Not done: ${why}, and it stayed so for ${seconds(wait.ms)}. They come first. Do something else meanwhile, or call again to go on waiting; ask_user can ask them for ${named(window)}.`);
        const text = /pointer/.test(why) ? "Waiting for you to move away…" : /dragging/.test(why) ? "Waiting for you to let go…" : "Waiting for you to finish…";
        if (seat.waiting !== text) {
          seat.waiting = text;
          if (options.at) await this.point(seat, desktop, options.at, window, { text });
          else await desktop.bubble(seat.key, text);
        }
      }
      await sleep(Math.min(250, Math.max(50, wait.until - Date.now())), signal);
    }
    if (seat.waiting) {
      seat.waiting = undefined;
      await desktop.bubble(seat.key, undefined);
    }
    if (signal.aborted) throw signal.reason;
  }

  private async point(seat: Seat, desktop: DesktopBackend, at: Point, window: WindowInfo | undefined, options: { ripple?: boolean; text?: string } = {}): Promise<void> {
    seat.position = at;
    seat.drawnAt = Date.now();
    await desktop.cursor({ key: seat.key, label: seat.name, color: seat.color }, at, { window: window?.hwnd, ...options });
    seat.drawnAt = Date.now();
  }

  /** Real input: one agent at a time, only while the user is still, and everything is put back. */
  private async borrow(seat: Seat, desktop: DesktopBackend, window: WindowInfo, steps: BorrowStep[], wait: { until: number; ms: number }, at?: Point): Promise<{ note: string; menu: string[]; looks: Look[]; differed: boolean }> {
    const signal = seat.abort.signal;
    for (;;) {
      await this.userLeaves(seat, desktop, window, wait, { at, borrowing: true });
      // On a desktop of its own there is nobody to take turns with.
      const inTurn = <T>(act: () => Promise<T>) => (desktop.shared ? this.lock.run(seat.key, act, signal) : act());
      const done = await inTurn(async () => {
        try {
          return await desktop.borrow(window.hwnd, steps, { key: seat.key, idleMs: desktop.shared ? 1500 : 0 });
        } catch (err) {
          // The user came back between the look and the act: wait again.
          if (err instanceof BackendError && err.code === "busy" && Date.now() < wait.until) return undefined;
          throw err;
        }
      });
      if (!done) {
        await sleep(300, signal);
        continue;
      }
      if (done.cut === "stopped") throw new BackendError("stopped");
      if (done.cut === "no menu") throw new ToolError("The right click opened no menu that can be read. desktop_screenshot shows what is there.");
      if (done.cut?.startsWith("not in the menu")) throw new ToolError(`${done.cut.replace("not in the menu: ", "The menu has no ")}. It has: ${(done.menu ?? []).join(", ") || "nothing readable"}.`);
      if (done.cut === "focus moved to another window") throw new ToolError("Stopped: another window came to the front, so nothing more was pressed or typed (it would have landed there). Look at the windows before you go on.");
      // A look that was not what the daemon expected ended it there: the caller judges what it saw.
      const differed = done.cut === "look";
      if (done.cut && !differed) throw new ToolError(`Broken off: ${done.cut} in the middle of it. Look at the window before you go on.`);
      return { note: desktop.shared ? ` (borrowed the pointer and keyboard for ${done.ms} ms${done.pointerBack && done.frontBack ? "" : `; ${done.pointerBack ? "the user's window" : "the pointer"} could not be put back exactly`})` : "", menu: done.menu ?? [], looks: done.looks ?? [], differed };
    }
  }

  private waitFor(args: { wait_seconds?: number }): { until: number; ms: number } {
    const ms = Math.min(Math.max(args.wait_seconds ?? 60, 0), 600) * 1000;
    return { until: Date.now() + ms, ms };
  }

  /** What an action did to the window, in a few lines. */
  private async after(seat: Seat, desktop: DesktopBackend, place: Place, before: Item[], said: string): Promise<ToolResult> {
    const signal = seat.abort.signal;
    await sleep(120, signal);
    let changes = "";
    let gone = false;
    try {
      for (const pause of [0, 280, 500]) {
        if (pause) await sleep(pause, signal);
        changes = diff(before, (await this.read(seat, desktop, place.window)).items);
        if (changes) break;
      }
    } catch (err) {
      if (!(err instanceof BackendError)) throw err;
      gone = err.code === "gone";
      if (!gone) changes = this.explain(err);
    }
    const now = await desktop.windows();
    const fresh = now.filter((window) => window.pid === place.window.pid && !place.all.some((entry) => entry.hwnd === window.hwnd) && window.hwnd !== place.window.hwnd);
    const lines = [said];
    if (gone) {
      const owner = place.window.owner && now.find((window) => window.hwnd === place.window.owner);
      seat.seen.delete(place.window.hwnd);
      seat.window = owner ? owner.hwnd : undefined;
      if (owner) seat.title = owner.title;
      lines.push(`The window ${quote(place.window.title, 60)} closed.${owner ? ` You are back in ${named(owner)}.` : ""}`);
    } else lines.push(changes || "Nothing in the window reads differently.");
    const current = now.find((window) => window.hwnd === place.window.hwnd);
    if (current && current.title !== place.window.title) lines.push(`Title: ${quote(place.window.title)} -> ${quote(current.title)}`);
    for (const window of fresh.slice(0, 3)) lines.push(`Opened: ${windowLine(window)}`);
    return { text: lines.join("\n") };
  }

  // ---- looking ----

  windows(caller: Caller): Promise<ToolResult> {
    return this.work(caller, "listing windows", async (_seat, desktop) => {
      const [screens, all] = await Promise.all([desktop.screens(), desktop.windows()]);
      const screenLine = (screen: Screen) => `Screen ${screen.number}${screen.primary ? " (primary)" : ""}: ${screen.bounds[2]}x${screen.bounds[3]} at ${screen.bounds[0]},${screen.bounds[1]}, scale ${Math.round(screen.scale * 100)}%`;
      return { text: [...screens.map(screenLine), "", all.length ? "Windows, front to back:" : "No windows are open.", ...all.map(windowLine)].join("\n") };
    });
  }

  snapshot(caller: Caller, args: { window?: string; scope?: string; budget?: number; offset?: number; find?: string; changes_only?: boolean; boxes?: boolean }): Promise<ToolResult> {
    return this.work(caller, "reading a window", async (seat, desktop) => {
      if (args.scope) {
        const { window, item } = await this.spot(seat, desktop, { target: args.scope, window: args.window });
        if (!item) throw new ToolError("scope names a control, not a point.");
        const { items } = await this.read(seat, desktop, window, { root: item.id, max: 2500 });
        const alone = items.length <= 1;
        // One text control: its whole text, which the window's snapshot cuts short.
        if (alone && items[0]?.value) {
          const text = items[0].value.slice(0, args.budget ?? 6000);
          return { text: `${line(items[0], 0).replace(/ = ".*$/, "")}\n${text}${(items[0].length ?? items[0].value.length) > text.length ? `\n… cut at ${text.length} of ${items[0].length ?? items[0].value.length} characters` : ""}` };
        }
        return { text: `${args.find ? find(items, args.find) : write(items, { budget: args.budget, offset: args.offset, hidden: true }).text}` };
      }
      const { window } = await this.place(seat, desktop, args.window);
      const before = seat.seen.get(window.hwnd);
      const { items, truncated, window: now } = await this.read(seat, desktop, window, { max: args.find ? 4000 : 1500 });
      this.enter(seat, now);
      const head = `${windowLine({ ...now, screen: window.screen })}\n${items.filter(isControl).length} controls`;
      if (args.find) return { text: `${head}\n${find(items, args.find)}` };
      if (args.changes_only && before) return { text: `${head}\n${diff(before, items, 60) || "Nothing changed since your last look."}` };
      if (!items.length) return { text: `${head}\nThe window exposes no controls to read. Use desktop_ocr for its text or desktop_screenshot to see it, and click points as "x,y".` };
      const { text } = write(args.boxes ? items.map((item) => ({ ...item, name: `${item.name} @${item.box.join(",")}` })) : items, { budget: args.budget, offset: args.offset });
      const tail = [truncated ? "The window holds more than was read; scope reads one part of it." : "", now.disabled ? "The window takes no input now: a dialog of its own is open (listed at the end)." : ""].filter(Boolean);
      return { text: [head, text, ...tail].join("\n") };
    });
  }

  screenshot(caller: Caller, args: { window?: string; screen?: number; region?: string; marks?: boolean; caption?: string; save_to?: string; inline?: boolean }): Promise<ToolResult> {
    return this.work(caller, "taking a picture", async (seat, desktop) => {
      let window: WindowInfo | undefined;
      let region = args.region ? readRegion(args.region) : undefined;
      let what = "all screens";
      if (args.screen !== undefined) {
        const screens = await desktop.screens();
        const screen = screens.find((entry) => entry.number === args.screen);
        if (!screen) throw new ToolError(`There is no screen ${args.screen}. There ${screens.length === 1 ? "is 1 screen" : `are ${screens.length} screens`}.`);
        region = screen.bounds;
        what = `screen ${screen.number}`;
      } else if (args.window || (seat.window && !region)) {
        window = (await this.place(seat, desktop, args.window)).window;
        what = `the window ${named(window)}`;
      } else if (region) what = "a part of the screen";
      if (args.marks && !window) throw new ToolError("marks number the controls of one window: name it with window.");
      if (!window) refusePrivateIn(await desktop.windows(), region);
      let marked: Item[] = [];
      let popups = 0;
      if (args.marks || window) {
        const { items } = await this.read(seat, desktop, window!).catch((err) => {
          if (args.marks) throw err;
          return { items: [] as Item[] };
        });
        popups = new Set(items.filter((item) => item.popup).map((item) => item.popup)).size;
        if (args.marks) marked = marks(items, region ?? window!.bounds);
      }
      const path = outputPath(caller, "desktop", window ? window.title || window.process : what, "jpg");
      const shot = await desktop.screenshot({ window: window?.hwnd, region, path, marks: marked.length ? marked.map((item) => ({ label: item.ref, box: item.box })) : undefined, inline: args.inline === false ? 0 : 1400 });
      const lines = [`Picture of ${what}: ${path}`];
      if (shot.data) lines.push(`${shot.scale && shot.scale < 1 ? `Shown at ${Math.round(shot.scale * 100)}%: screen point = ${shot.origin.join(",")} + picture point / ${shot.scale.toFixed(3)}` : `Screen point = ${shot.origin.join(",")} + picture point`}.`);
      if (args.marks) lines.push(marked.length ? `${marked.length} controls are marked with their refs; use what is painted (${marked[0]!.ref}) as a target.` : "No controls could be marked: the window exposes none. Click points instead.");
      if (popups) lines.push("Its open menus or dialogs are windows of their own and may not be in the picture; screen shows them.");
      if (shot.blank) lines.push("The picture is one flat colour: the program draws in a way Windows cannot copy from behind. Try screen, with the window in front.");
      const copy = saveCopy(caller, path, args.save_to);
      if (copy) lines.push(`Copy: ${copy}`);
      const caption = args.caption ?? (window ? `Window: ${window.title || window.process}` : what[0]!.toUpperCase() + what.slice(1));
      const attached = caller.taskId ? this.hooks.attach(caller.taskId, path, caption, dirname(path)) : undefined;
      if (attached) lines.push(attached);
      return { text: lines.join("\n"), images: [{ path, mime: "image/jpeg", data: shot.data, caption: args.caption }] };
    });
  }

  ocr(caller: Caller, args: { window?: string; region?: string; language?: string; find?: string }): Promise<ToolResult> {
    return this.work(caller, "reading text off a window", async (seat, desktop) => {
      const region = args.region ? readRegion(args.region) : undefined;
      const window = args.window || !region ? (await this.place(seat, desktop, args.window)).window : undefined;
      if (!window) refusePrivateIn(await desktop.windows(), region);
      const { lines, blank } = await desktop.ocr({ window: window?.hwnd, region, language: args.language });
      const q = norm(args.find);
      const shown = q ? lines.filter((entry) => norm(entry.text).includes(q)) : lines;
      if (!shown.length) return { text: `${q ? `No text like ${quote(args.find!)} was read` : "No text was read"}${window ? ` in ${named(window)}` : ""}.${blank ? " The picture was one flat colour: the program cannot be copied from behind another window." : ""}` };
      const body = shown.slice(0, 200).map((entry) => `${entry.box.join(",")}  ${entry.text}`);
      return { text: [`${shown.length} line${shown.length === 1 ? "" : "s"} of text${window ? ` in ${named(window)}` : ""} (x,y,width,height on the screen, then the text; click one by its middle point):`, ...body, ...(shown.length > 200 ? [`… and ${shown.length - 200} more; use find or region.`] : [])].join("\n") };
    });
  }

  waitUntil(caller: Caller, args: { for: "window" | "text" | "element" | "gone"; window?: string; text?: string; target?: string; timeout?: number }): Promise<ToolResult> {
    const ms = Math.min(Math.max(args.timeout ?? 30, 0), 600) * 1000;
    const until = Date.now() + ms;
    if (args.for === "window" && !args.window) throw new ToolError("Say which window to wait for, by a part of its title.");
    if (args.for === "text" && !args.text) throw new ToolError("Give the text to wait for.");
    if (args.for === "element" && !args.target) throw new ToolError("Give the target to wait for.");
    if (args.for === "gone" && !args.text && !args.target && !args.window) throw new ToolError("Say what has to go: a window, a text or a target.");
    return this.work(caller, "waiting", async (seat, desktop, signal) => {
      const sought = args.target ? parseTarget(args.target) : undefined;
      if (sought && "point" in sought) throw new ToolError("Wait for a control or a text, not a point.");
      const started = Date.now();
      const took = () => `after ${((Date.now() - started) / 1000).toFixed(1)} s`;
      const inWindow = args.for !== "window" && Boolean(args.text || sought);
      let last = "";
      for (;;) {
        const all = await desktop.windows();
        if (!inWindow) {
          const { window, error } = pickWindow(all, args.window!);
          // Several that match are there all the same.
          const there = Boolean(window) || / windows match /.test(error ?? "");
          if (args.for === "window" && there) {
            if (window) this.enter(seat, window);
            return { text: window ? `It is there ${took()}: ${windowLine(window)}` : error! };
          }
          if (args.for === "gone" && !there) return { text: `The window ${quote(args.window!)} is gone ${took()}.` };
        } else {
          const wanted = args.window ? pickWindow(all, args.window).window : all.find((entry) => entry.hwnd === seat.window);
          if (!wanted && args.for === "gone") return { text: `The window it was in is closed ${took()}.` };
          if (!wanted && !args.window && !seat.window) throw new ToolError("Say which window to look in.");
          if (wanted) {
            const { items } = await this.read(seat, desktop, wanted).catch((err) => {
              if (err instanceof BackendError) return { items: [] as Item[] };
              throw err;
            });
            const shown = (item: Item | undefined) => (item && !has(item, "offscreen") ? item : undefined);
            const visible = items.filter((item) => shown(item));
            const q = norm(args.text);
            // Matched against the whole list, whose order says what is inside what, and counted only when in view.
            const found = sought ? resolve(items, sought) : undefined;
            const hit = args.text ? visible.find((item) => norm(item.name).includes(q) || norm(item.value).includes(q)) : shown(found!.item);
            const there = Boolean(hit) || / controls match /.test(found?.error ?? "");
            if (there !== (args.for === "gone")) return { text: args.for === "gone" ? `Gone ${took()}.` : `There ${took()}: ${hit ? line(hit, 160) : args.target}` };
            last = visible.filter(isControl).slice(0, 5).map((item) => line(item, 40)).join("; ");
          }
        }
        if (Date.now() >= until) throw new ToolError(`Not ${args.for === "gone" ? "gone" : "there"} after ${seconds(ms)}.${last ? ` The window shows: ${last}.` : ""}`);
        await sleep(Math.min(350, Math.max(20, until - Date.now())), signal);
      }
    });
  }

  // ---- acting ----

  click(caller: Caller, args: { target: string; window?: string; nth?: number; button?: "left" | "right" | "middle"; double?: boolean; choose?: string; real?: boolean; wait_seconds?: number }): Promise<ToolResult> {
    return this.work(caller, `clicking ${args.target}`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const button = args.button ?? (args.choose !== undefined ? "right" : "left");
      const spot = await this.spot(seat, desktop, args);
      const byPoint = "point" in parseTarget(args.target);
      const item = spot.item && !byPoint ? pressable(spot.items, spot.item) : spot.item;
      if (item && has(item, "disabled")) throw new ToolError(`${line(item, 40)} is disabled, so nothing was done.`);
      this.mayAct(seat, desktop, spot);
      const chosen = args.choose?.split(/\s*>\s*/) ?? [];
      this.refuseRewrite(spot, { names: chosen, item });
      // A click on a cell cannot paste; a choice from a menu, the ribbon or a list may.
      await this.refusePaste(desktop, spot, { surely: chosen.some(pasteNamed) || (commandLike(item) && pasteNamed(item?.name)), maybe: args.choose !== undefined || Boolean(item?.popup) || commandLike(item) || (!item && menuOpen(spot.items)) });
      // In Excel a click elsewhere enters the cell being edited. Closing a dialog takes none of its fields.
      const excel = await this.beforeAct(seat, desktop, spot, wait, { closing: closes(item) });
      this.menuLeft.delete(spot.window.hwnd);
      if (item && button === "left" && !args.real) {
        const at = byPoint ? spot.point : centre(item.box);
        await this.userLeaves(seat, desktop, spot.window, wait, { at });
        await this.point(seat, desktop, at, spot.window, { ripple: true });
        const acted = await desktop.act(spot.window.hwnd, item.id, args.double ? "double" : "click");
        if (acted.did) {
          await this.afterAct(seat, desktop, spot.window, excel, wait);
          return this.after(seat, desktop, spot, spot.items, `${acted.did[0]!.toUpperCase()}${acted.did.slice(1)} ${line(item, 40)}${byPoint ? " (the control at that point)" : ""}.${acted.pending ? " It has not returned yet, as when a dialog opens." : ""}`);
        }
      }
      const real = await this.visible(seat, desktop, spot, item, byPoint);
      const at = real.point;
      const press: BorrowStep[] = [{ down: button }, { up: button }];
      const steps: BorrowStep[] = [{ move: at }, { sleep: 15 }, ...press, ...(args.double ? [{ sleep: 40 }, ...press] : [])];
      if (button === "right") steps.push({ sleep: 80 }, { pick: args.choose ?? "" });
      if (excel) steps.push({ look: EXCEL.bar });
      await this.userLeaves(seat, desktop, real.window, wait, { at, borrowing: true });
      await this.point(seat, desktop, at, real.window, { ripple: true });
      const { note, menu, looks } = await this.borrow(seat, desktop, real.window, steps, wait, at);
      await this.afterAct(seat, desktop, real.window, excel, wait, { looked: looks.at(-1) });
      const what = item && !byPoint ? line(item, 40) : at.join(",");
      if (button === "right" && args.choose === undefined) return { text: menu.length ? `Its menu${note}: ${menu.join(", ")}\nThe menu closed again when the pointer went back. Call desktop_click with choose="…" to pick from it.` : `Right-clicked ${what}${note}. No menu could be read.` };
      const did = args.choose !== undefined ? `Chose ${quote(args.choose)} from the menu of` : `${args.double ? "Double-clicked" : button === "middle" ? "Middle-clicked" : "Clicked"}`;
      return this.after(seat, desktop, real, real.items, `${did} ${what}${note}.`);
    });
  }

  /** Brings a control where a real click can reach it: the window out of the task bar, the control scrolled into view. */
  private async visible(seat: Seat, desktop: DesktopBackend, spot: Spot, item: Item | undefined, byPoint: boolean): Promise<Spot> {
    let { window, items } = spot;
    if (window.minimized) {
      window = (await desktop.manage(window.hwnd, { action: "restore" }, { idleMs: 0 })).window ?? window;
      await sleep(300, seat.abort.signal);
      items = (await this.read(seat, desktop, window)).items;
    }
    if (!item || byPoint) return { ...spot, window, items };
    const find = () => items.find((entry) => entry.ref === item.ref);
    if (has(item, "offscreen") && can(item, "into_view")) {
      await desktop.act(window.hwnd, item.id, "into_view");
      await sleep(150, seat.abort.signal);
    }
    // The last look may be old, and a real click goes to a place, not to a control.
    items = (await this.read(seat, desktop, window)).items;
    const now = find();
    if (!now) throw new BackendError("stale");
    if (now.box[2] <= 0 || now.box[3] <= 0 || has(now, "offscreen")) throw new ToolError(`${line(now, 40)} is out of view and cannot be brought into it. Scroll to it first (desktop_action scroll).`);
    return { ...spot, window, items, item: now, point: centre(now.box) };
  }

  type(caller: Caller, args: { target?: string; text: string; secret?: string; window?: string; nth?: number; clear?: boolean; submit?: boolean; real?: boolean; wait_seconds?: number }): Promise<ToolResult> {
    return this.work(caller, "typing", async (seat, desktop) => {
      const wait = this.waitFor(args);
      const spot: Spot = args.target ? await this.spot(seat, desktop, { target: args.target, window: args.window, nth: args.nth }, { field: true }) : await this.place(seat, desktop, args.window).then(async (place) => ({ ...place, items: (await this.read(seat, desktop, place.window)).items, point: centre(place.window.bounds) }));
      const item = spot.item;
      if (args.target && !item) throw new ToolError("Name the field, not a point: or click the point first and type without a target.");
      if (item && (has(item, "disabled") || has(item, "readonly"))) throw new ToolError(`${line(item, 40)} is ${has(item, "disabled") ? "disabled" : "read-only"}.`);
      this.mayAct(seat, desktop, spot);
      this.refuseRewrite(spot, {});
      refuseReachingFormula(spot.window, args.text);
      // A letter typed into a menu left open chooses its entry, which may paste.
      if (this.menuLeft.has(spot.window.hwnd) || menuOpen(spot.items)) await this.refusePaste(desktop, spot, { surely: false, maybe: true });
      // A field is replaced, as a person fills in a form; a document is added to, as nobody wants it wiped by mistake.
      const clear = args.clear ?? (item ? item.role !== "document" : false);
      const inDocument = item?.role === "document";
      const label = item ? line({ ...item, value: undefined, states: undefined, keys: undefined }) : "the focused control";
      const what = args.secret ? `the secret ${quote(args.secret)}` : `${args.text.length} character${args.text.length === 1 ? "" : "s"}`;
      const enter = args.submit ? [[0x0d]] : [];
      const main = excelMain(spot.window, spot.all);
      if (main) {
        // In Excel the text goes in by the keyboard, in pieces: each line break or tab may enter a
        // cell, so the cell is judged before it. Select-all and delete would empty the whole sheet,
        // so only a text field (the formula bar, the name box) is cleared first.
        const first: BorrowStep[] = [...(item ? await this.focusSteps(seat, desktop, spot, item) : []), ...(clear && item?.role === "textbox" ? [{ chord: [0x11, 0x41] }, { chord: [0x2e] }] : [])];
        const units: ExcelUnit[] = args.text.replace(/\r\n/g, "\n").split(/([\n\t])/).filter(Boolean).map((piece) => (piece === "\n" || piece === "\t" ? { steps: [{ chord: [piece === "\n" ? 0x0d : 0x09] }], codes: [piece === "\n" ? 0x0d : 0x09], name: piece === "\n" ? "a line break (enter)" : "a tab" } : { steps: [{ text: piece }], text: piece, name: "text" }));
        if (args.submit) units.push({ steps: [{ chord: [0x0d] }], codes: [0x0d], name: "enter" });
        const note = await this.inExcel(seat, desktop, spot, main, units, first, wait);
        return this.after(seat, desktop, spot, spot.items, `Typed ${what} into ${label}${enter.length ? " and pressed enter" : ""}${note}.`);
      }
      if (!args.real) {
        await this.userLeaves(seat, desktop, spot.window, wait, { at: spot.point });
        await this.point(seat, desktop, spot.point, spot.window, { ripple: Boolean(item) });
        let did: string | undefined;
        if (item && can(item, "value") && (clear || !(inDocument || item.hwnd))) did = (await desktop.act(spot.window.hwnd, item.id, "set_value", { value: args.text, append: !clear })).did;
        // A control without a window of its own gets no messages: they would land in whichever has the focus.
        if (!did && (!item || item.hwnd)) did = (await desktop.text(spot.window.hwnd, args.text, { control: item?.hwnd, clear })).did;
        if (did) {
          let note = "";
          if (enter.length && ((item && !item.hwnd) || !(await desktop.keys(spot.window.hwnd, enter, { control: item?.hwnd })).did)) {
            const steps: BorrowStep[] = [...(item ? await this.focusSteps(seat, desktop, spot, item) : []), { chord: enter[0] }];
            note = (await this.borrow(seat, desktop, spot.window, steps, wait, spot.point)).note;
          }
          return this.after(seat, desktop, spot, spot.items, `${args.text ? `Typed ${what} into` : "Cleared"} ${label}${enter.length ? " and pressed enter" : ""}${note}.`);
        }
      }
      const real = item ? await this.visible(seat, desktop, spot, item, false) : spot;
      const steps: BorrowStep[] = [...(item ? await this.focusSteps(seat, desktop, real, item) : []), ...(clear ? [{ chord: [0x11, 0x41] }, { chord: [0x2e] }] : []), ...(args.text ? [{ text: args.text }] : []), ...enter.map((chord) => ({ chord }))];
      const { note } = await this.borrow(seat, desktop, real.window, steps, wait, real.point);
      return this.after(seat, desktop, real, real.items, `Typed ${what} into ${label}${enter.length ? " and pressed enter" : ""}${note}.`);
    });
  }

  /** The steps that put the keyboard in a control: a click on it. */
  private async focusSteps(seat: Seat, desktop: DesktopBackend, spot: Spot, item: Item): Promise<BorrowStep[]> {
    const { point } = await this.visible(seat, desktop, spot, item, false);
    return [{ move: point }, { sleep: 10 }, { down: "left" }, { up: "left" }, { sleep: 40 }];
  }

  /**
   * Keys and text in Excel's sheet, in one borrow where it can be (cells.ts): before each key that
   * may enter the cell being edited (and first of all, before anything is pressed) a look reads what
   * has the keyboard and the cell's text, and the helper goes on only when it is what the keys so
   * far must have made (Expected). Where it is not, or where that cannot be told (after f2, a caret
   * key, a shortcut, a click), the borrow ends at that look and the daemon judges what was read, as
   * the excel tool judges a formula: text that reaches outside the workbook is cancelled with Esc
   * and the call refused; otherwise the rest goes on from there in another borrow. Text expected to
   * reach out is never let through by the helper: its look ends the borrow for the daemon to judge.
   * At the end the cell is judged again, with what autocomplete could finish. Keys meant for the
   * sheet stop where the keyboard went to another window of Excel (a dialog the keys opened). In one
   * of Excel's dialogs, see inExcelDialog. Says how the pointer and keyboard were borrowed.
   */
  private async inExcel(seat: Seat, desktop: DesktopBackend, spot: Spot, main: WindowInfo, units: ExcelUnit[], first: BorrowStep[], wait: { until: number; ms: number }): Promise<string> {
    const all: ExcelUnit[] = [...(first.length ? [{ steps: first, name: "the click into the target" }] : []), ...units];
    // Only a look taken after the keys says what they left (cellNow).
    this.cells.delete(main.hwnd);
    if (spot.window.hwnd !== main.hwnd) return this.inExcelDialog(seat, desktop, spot, main, all, wait);
    const notes: string[] = [];
    // The first look of every borrow checks this before anything is pressed; at first, that no cell is being edited.
    let expected: Expected = { kind: "ready" };
    let at = 0;
    for (let round = 0; ; round++) {
      if (round > all.length + 8) throw new ToolError(`What ${spot.window.process} showed kept changing between the keys, so they were stopped${at ? ` after ${at} of ${all.length}` : " before the first"}. Look at the window before you go on.`);
      const steps: BorrowStep[] = [];
      /** For each look in `steps`, the piece it stands before (all.length: the end). */
      const marks: number[] = [];
      let plan = expected;
      let index = at;
      let open = true;
      let synced = false;
      for (; index < all.length; index++) {
        const unit = all[index]!;
        const enters = entersCell(unit);
        if (index === at || (enters && plan.kind !== "ready")) {
          // A look the helper checks; or, where nothing can be expected, or what is expected would be
          // refused, one that ends the borrow for the daemon to judge what is really there.
          const want = wanted(plan);
          const refused = plan.kind === "editing" && enters && cellReaches({ kind: "editing", text: plan.text }, Boolean(unit.codes && completes(unit.codes)));
          marks.push(index);
          if (!want || refused) {
            steps.push({ look: EXCEL.bar });
            open = false;
            break;
          }
          steps.push({ look: EXCEL.bar, want });
          synced = true;
        }
        if (unit.codes && !synced && steps.length) steps.push({ sleep: 25 });
        steps.push(...unit.steps);
        synced = false;
        plan = expectAfter(plan, { text: unit.text, codes: unit.codes, char: unit.codes ? typedText([unit.codes]) : undefined });
      }
      if (open) {
        marks.push(all.length);
        steps.push({ look: EXCEL.bar });
      }
      const done = await this.borrowInExcel(seat, desktop, spot.window, main, steps, wait, spot.point);
      if (done.note) notes.push(done.note);
      const look = done.looks.at(-1);
      const stop = marks[Math.max(0, done.looks.length - 1)] ?? at;
      const state = this.noted(main, cellState(look));
      if (stop >= all.length) {
        await this.afterAct(seat, desktop, spot.window, { main, state }, wait, { looked: look });
        break;
      }
      const unit = all[stop]!;
      const where = `before ${unit.name}${stop ? " (what came before it was done)" : ""}`;
      await this.judgeCell(seat, desktop, spot.window, main, state, Boolean(unit.codes && completes(unit.codes)), where, wait);
      await this.judgeOpened(seat, desktop, spot.window, main, state, where, wait);
      if (state.kind === "dialog") throw new ToolError(stop ? `Stopped ${where}: it opened another window of ${spot.window.process} (${windowId(state.hwnd)}), and the rest would have landed there. Look at it, then go on in a new call.` : `In ${spot.window.process} the keyboard is in another of its windows (${windowId(state.hwnd)}), so keys meant for the sheet would land there. Work in that window by naming it, or close it first.`);
      expected = expectedOf(state);
      at = stop;
    }
    return notes.length > 1 ? ` (borrowed the pointer and keyboard ${notes.length} times, to look at the cell between keys)` : notes[0] ?? "";
  }

  /**
   * A borrow of keys in Excel. One cut short (the user took the pointer or keyboard back, another
   * window came to the front) leaves the cell, or a dialog's field, as the keys so far made it,
   * without the look that judges it before it can be entered: the user's next click would enter it.
   * So it is judged then, as at the end of a call, once the user has left them again, and Esc is
   * pressed if it reaches out (19/1.4); the call is refused all the same, saying both.
   */
  private async borrowInExcel(seat: Seat, desktop: DesktopBackend, window: WindowInfo, main: WindowInfo, steps: BorrowStep[], wait: { until: number; ms: number }, at?: Point): Promise<{ note: string; menu: string[]; looks: Look[] }> {
    try {
      return await this.borrow(seat, desktop, window, steps, wait, at);
    } catch (err) {
      // Stopped by the user: they have the computer, and this caller's work is being ended.
      if (!(err instanceof ToolError)) throw err;
      let judged = "";
      try {
        await this.afterAct(seat, desktop, window, { main, state: { kind: "unknown", why: "cut short" } }, wait);
      } catch (after) {
        judged = after instanceof Error ? ` ${after.message}` : "";
      }
      throw judged ? new ToolError(`${err.message}${judged}`) : err;
    }
  }

  /**
   * Keys and text in one of Excel's dialogs, where they go to its fields: before each key that may
   * accept the dialog or leave a field (enter, tab, a shortcut, a click), what came before is pressed
   * and the dialog's fields are read and judged (judgeFields), with the cell that may be edited
   * under it (the formula bar, as Insert Function keeps one open); and again at the end.
   */
  private async inExcelDialog(seat: Seat, desktop: DesktopBackend, spot: Spot, main: WindowInfo, all: ExcelUnit[], wait: { until: number; ms: number }): Promise<string> {
    const notes: string[] = [];
    let steps: BorrowStep[] = [];
    const flush = async (): Promise<Look | undefined> => {
      const done = await this.borrowInExcel(seat, desktop, spot.window, main, [...steps, { look: EXCEL.bar }], wait, spot.point);
      if (done.note) notes.push(done.note);
      steps = [];
      return done.looks.at(-1);
    };
    for (const [index, unit] of all.entries()) {
      if (entersCell(unit)) {
        const where = `before ${unit.name}${index ? " (what came before it was done)" : ""}`;
        const state = this.noted(main, cellState(await flush()));
        await this.judgeCell(seat, desktop, spot.window, main, state, Boolean(unit.codes && completes(unit.codes)), where, wait);
        await this.judgeFields(seat, desktop, spot.window, main, where, wait);
        // A dialog its keys opened in turn (Name Manager's New): judged before the key that may accept it.
        await this.judgeOpened(seat, desktop, spot.window, main, state, where, wait);
      }
      if (unit.codes && steps.length) steps.push({ sleep: 25 });
      steps.push(...unit.steps);
    }
    const looked = await flush();
    await this.afterAct(seat, desktop, spot.window, { main, state: cellState(looked) }, wait, { looked });
    return notes.length > 1 ? ` (borrowed the pointer and keyboard ${notes.length} times, to read the dialog between keys)` : notes[0] ?? "";
  }

  press(caller: Caller, args: { keys: string | string[]; window?: string; target?: string; real?: boolean; wait_seconds?: number }): Promise<ToolResult> {
    const list = readChords(args.keys);
    const names = Array.isArray(args.keys) ? args.keys : [args.keys];
    const said = names.join(", ");
    return this.work(caller, `pressing ${said}`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const spot: Spot = args.target ? await this.spot(seat, desktop, { target: args.target, window: args.window }, { field: true }) : await this.place(seat, desktop, args.window).then(async (place) => ({ ...place, items: (await this.read(seat, desktop, place.window)).items, point: centre(place.window.bounds) }));
      this.mayAct(seat, desktop, spot);
      this.refuseRewrite(spot, { keys: list });
      // A paste key pastes; a key may also choose a paste from a menu: one these keys open (alt, h,
      // v), or one an earlier call left open (shift+f10, then "t" for Keep Text Only). Then what is
      // on the clipboard is judged.
      const pasting = list.some(pastes);
      const hwnd = spot.window.hwnd;
      const clip = await this.refusePaste(desktop, spot, { surely: pasting, maybe: list.some(opensMenu) || this.menuLeft.has(hwnd) || menuOpen(spot.items) });
      if (isSpreadsheet(spot.window)) {
        const last = list.at(-1)!;
        if (list.some(opensMenu) && !(last.length === 1 && last[0] === 0x1b)) this.menuLeft.add(hwnd);
        else if (last.length === 1 && last[0] === 0x1b) this.menuLeft.delete(hwnd);
      }
      const main = excelMain(spot.window, spot.all);
      // In Excel's sheet the cell being edited is judged as it is before each key that may enter it;
      // a formula typed straight is refused before anything is pressed all the same. Elsewhere (its
      // dialogs, other spreadsheets) what the keys could make is judged from the keys.
      if (main && main.hwnd === hwnd) {
        for (const entry of spreadsheetEntries(list, clip)) if (!entry.edited) refuseReachingFormula(spot.window, entry.text);
      } else refuseReachingKeys(spot.window, list, clip);
      if (!args.real || main) {
        await this.userLeaves(seat, desktop, spot.window, wait, { at: spot.point });
        if (list.length === 1 && isClose(list[0]!)) {
          await desktop.manage(spot.window.hwnd, { action: "close" }, { idleMs: 0 });
          return this.after(seat, desktop, spot, spot.items, "Asked the window to close, as alt+f4 does.");
        }
        if (!main && (!spot.item || spot.item.hwnd)) {
          const acted = await desktop.keys(spot.window.hwnd, list, { control: spot.item?.hwnd });
          if (acted.did) return this.after(seat, desktop, spot, spot.items, `Pressed ${said}${spot.item ? ` in ${line(spot.item, 40)}` : ""}.`);
        }
      }
      const first: BorrowStep[] = spot.item ? await this.focusSteps(seat, desktop, spot, spot.item) : args.target ? [{ move: spot.point }, { down: "left" as const }, { up: "left" as const }, { sleep: 40 }] : [];
      if (main) {
        const note = await this.inExcel(seat, desktop, spot, main, list.map((codes, index) => ({ steps: [{ chord: codes }], codes, name: quote(names[index] ?? "") })), first, wait);
        return this.after(seat, desktop, spot, spot.items, `Pressed ${said}${note}.`);
      }
      const steps: BorrowStep[] = [...first, ...list.flatMap((chord, index) => [...(index ? [{ sleep: 25 }] : []), { chord }])];
      const { note } = await this.borrow(seat, desktop, spot.window, steps, wait, spot.point);
      return this.after(seat, desktop, spot, spot.items, `Pressed ${said}${note}.`);
    });
  }

  action(caller: Caller, args: { action: "invoke" | "toggle" | "select" | "expand" | "collapse" | "scroll" | "set_value" | "focus" | "menu" | "drag"; target?: string; window?: string; nth?: number; value?: string; menu?: string; direction?: "up" | "down" | "left" | "right" | "top" | "bottom" | "into_view"; amount?: number; to?: string; add?: boolean; real?: boolean; wait_seconds?: number }): Promise<ToolResult> {
    if (args.action === "menu") {
      const path = args.menu ?? args.value ?? args.target;
      if (!path) throw new ToolError('Give the way through the menu, e.g. menu "File > Save As".');
      // With a target of its own it is that control's context menu.
      if (args.menu && args.target) return this.click(caller, { target: args.target, window: args.window, nth: args.nth, choose: args.menu, wait_seconds: args.wait_seconds });
      return this.menu(caller, path, args);
    }
    if (args.action === "scroll") return this.scroll(caller, args);
    if (!args.target) throw new ToolError(`Say what to ${args.action.replace("_", " ")}, with target.`);
    if (args.action === "drag") return this.drag(caller, { ...args, target: args.target });
    const target = args.target;
    return this.work(caller, `${args.action} ${target}`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const spot = await this.spot(seat, desktop, { ...args, target }, { field: args.action === "set_value" });
      const item = spot.item;
      if (!item) throw new ToolError(`${args.action} needs a control, and there is none that can be worked at that point.`);
      if (has(item, "disabled")) throw new ToolError(`${line(item, 40)} is disabled, so nothing was done.`);
      this.mayAct(seat, desktop, spot);
      if (args.action !== "collapse") this.refuseRewrite(spot, { item });
      if (args.action === "set_value") refuseReachingFormula(spot.window, args.value);
      // Invoking or selecting an entry of a menu may paste ("Values (V)", "Keep Text Only (T)").
      else if (args.action !== "focus" && args.action !== "collapse") await this.refusePaste(desktop, spot, { surely: commandLike(item) && pasteNamed(item.name), maybe: commandLike(item) || Boolean(item.popup) });
      // In Excel, working another control enters the cell being edited; what it leaves is judged after.
      const excel = args.action === "collapse" ? undefined : await this.beforeAct(seat, desktop, spot, wait, { closing: args.action === "invoke" && closes(item) });
      const done = async (said: string) => {
        await this.afterAct(seat, desktop, spot.window, excel, wait);
        return this.after(seat, desktop, spot, spot.items, said);
      };
      const focusing = args.action === "focus";
      await this.userLeaves(seat, desktop, spot.window, wait, { at: spot.point, borrowing: focusing });
      await this.point(seat, desktop, spot.point, spot.window, { ripple: !focusing });
      if (args.action === "set_value") {
        if (args.value === undefined) throw new ToolError("Give the value.");
        const wanted = args.value.trim().toLowerCase();
        if (can(item, "toggle") && !can(item, "value")) {
          const on = /^(true|on|yes|checked|1)$/.test(wanted) ? true : /^(false|off|no|unchecked|0)$/.test(wanted) ? false : undefined;
          if (on === undefined) throw new ToolError(`${line(item)} is on or off: give value "on" or "off".`);
          if (has(item, "checked") === on) return { text: `${line(item)} is ${on ? "on" : "off"} already.` };
          await desktop.act(spot.window.hwnd, item.id, "toggle");
          return done(`Turned ${line({ ...item, states: undefined })} ${on ? "on" : "off"}.`);
        }
        if (item.role === "combobox" && !(await this.chooseOption(seat, desktop, spot, item, args.value))) {
          if (!can(item, "value")) throw new ToolError(`${line(item)} could not be set: it offers no list that can be read. desktop_click opens it.`);
        } else if (item.role === "combobox") return done(`Chose ${quote(args.value)} in ${line({ ...item, value: undefined, states: undefined })}.`);
      }
      const doing = args.action as Doing;
      // Focusing brings the window forward for a moment, so it is one of the things only one agent does at a time.
      const act = () => desktop.act(spot.window.hwnd, item.id, doing, { value: args.value, add: args.add });
      const acted = focusing && desktop.shared ? await this.lock.run(seat.key, act, seat.abort.signal) : await act();
      if (!acted.did) throw new ToolError(`${line(item, 40)} cannot be asked to ${args.action.replace("_", " ")}${(item.can ?? []).length ? ` (it can: ${item.can!.join(", ")})` : ""}. ${args.action === "set_value" ? "Try desktop_type" : "Try desktop_click"}, with real=true if the program ignores it.`);
      return done(`${acted.did[0]!.toUpperCase()}${acted.did.slice(1)} ${line({ ...item, states: undefined, value: args.action === "set_value" ? undefined : item.value }, 40)}${args.action === "set_value" ? ` to ${quote(args.value!, 60)}` : ""}.${acted.pending ? " It has not returned yet, as when a dialog opens." : ""}`);
    });
  }

  /** Opens a dropdown, takes one of its entries and closes it. False when it has no entries that can be read. */
  private async chooseOption(seat: Seat, desktop: DesktopBackend, spot: Spot, item: Item, value: string): Promise<boolean> {
    const window = spot.window.hwnd;
    const q = norm(value);
    const refuse = (names: string[]) => new ToolError(`${line({ ...item, states: undefined }, 40)} has no entry ${quote(value)}. It has: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`);
    // A classic dropdown tells its entries without being opened.
    if (item.hwnd) {
      const chosen = await desktop.act(window, item.id, "choose", { value });
      if (chosen.did) return true;
      if (chosen.options?.length && item.can?.every((what) => what !== "text")) throw refuse(chosen.options);
    }
    if (!can(item, "expand")) return false;
    const opened = can(item, "expand") && has(item, "collapsed") && Boolean((await desktop.act(window, item.id, "expand")).did);
    let options: Item[] = [];
    try {
      for (let tries = 0; tries < 6 && !options.length; tries++) {
        if (tries) await sleep(80, seat.abort.signal);
        // The list may hang from the box itself or be a popup of the window.
        const inBox = (await this.read(seat, desktop, spot.window, { root: item.id })).items.filter((entry) => entry.role === "listitem");
        const { items } = await this.read(seat, desktop, spot.window);
        const before = new Set(spot.items.map((entry) => entry.id));
        options = inBox.length ? inBox : items.filter((entry) => entry.role === "listitem" && !before.has(entry.id));
      }
      if (!options.length) return false;
      const found = options.find((entry) => norm(entry.name) === q) ?? (options.filter((entry) => norm(entry.name).includes(q)).length === 1 ? options.find((entry) => norm(entry.name).includes(q)) : undefined);
      if (!found) {
        // An editable box takes what is not in its list.
        if (can(item, "value")) return false;
        throw refuse(options.map((entry) => entry.name));
      }
      const acted = await desktop.act(window, found.id, "select");
      return Boolean(acted.did ?? (await desktop.act(window, found.id, "invoke")).did);
    } finally {
      if (opened) await desktop.act(window, item.id, "collapse").catch(() => {});
    }
  }

  /** Closes menus that were opened on the way: one left open would swallow the next keys. */
  private async shut(desktop: DesktopBackend, window: number, opened: Item[]): Promise<void> {
    for (const item of [...opened].reverse()) if (can(item, "expand")) await desktop.act(window, item.id, "collapse").catch(() => {});
    if (opened.length) await desktop.closeMenus(window).catch(() => {});
  }

  private menu(caller: Caller, path: string, args: { window?: string; wait_seconds?: number }): Promise<ToolResult> {
    const parts = path.split(/\s*(?:>|→|\u203a)\s*/).map((part) => part.trim()).filter(Boolean);
    return this.work(caller, `menu ${path}`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const place = await this.place(seat, desktop, args.window);
      this.mayAct(seat, desktop, place);
      this.refuseRewrite(place, { names: parts });
      await this.refusePaste(desktop, place, { surely: parts.some(pasteNamed), maybe: true });
      const excel = await this.beforeAct(seat, desktop, place, wait);
      const first = (await this.read(seat, desktop, place.window)).items;
      await this.userLeaves(seat, desktop, place.window, wait);
      /** The entries opened on the way, to be closed again. */
      const opened: Item[] = [];
      const way: Item[] = [];
      let items = first;
      let above: Item | undefined;
      let said = "";
      let pending = false;
      try {
        for (const [index, part] of parts.entries()) {
          const q = norm(part);
          const last = index === parts.length - 1;
          let choices: Item[] = [];
          const look = () => {
            // The entries right under the one before; or, for a menu that opens as a window of its own, what appeared since.
            choices = items.filter((item) => above ? item.id !== above.id && item.role === "menuitem" && (menuOf(items, item)?.id === above.id || (opened.includes(above) && !first.some((was) => was.id === item.id) && !opened.some((was) => was.id === item.id))) : (item.role === "menuitem" && !menuOf(items, item)) || ["button", "tab"].includes(item.role));
            return choices.find((item) => item.role === "menuitem" && norm(item.name) === q) ?? choices.find((item) => norm(item.name) === q) ?? choices.find((item) => item.role === "menuitem" && norm(item.name).startsWith(q));
          };
          let entry = look();
          // Many programs list a menu's entries without opening it. Where nothing is listed it is opened, from the top.
          for (const parent of !entry && above && !choices.length ? [...way] : []) {
            if (opened.some((item) => item.id === parent.id)) continue;
            const now = items.find((item) => item.id === parent.id) ?? items.find((item) => item.role === "menuitem" && item.name === parent.name) ?? parent;
            if (now.box[2] > 0) await this.point(seat, desktop, centre(now.box), place.window);
            const how = (can(now, "expand") ? (await desktop.act(place.window.hwnd, now.id, "expand")).did : undefined) ?? (await desktop.act(place.window.hwnd, now.id, "click")).did;
            if (!how) throw new ToolError(`${quote(now.name)} could not be opened without the pointer. Use desktop_click with real=true, or a shortcut with desktop_press.`);
            opened.push(now);
            above = now;
            const until = Date.now() + 1200;
            do {
              await sleep(60, seat.abort.signal);
              items = (await this.read(seat, desktop, place.window)).items;
              entry = look();
            } while (!entry && !choices.some((item) => !has(item, "offscreen")) && Date.now() < until);
          }
          if (!entry) throw new ToolError(`${above ? `The menu ${quote(above.name)}` : "The window's menu"} has no ${quote(part)}.${choices.length ? ` It has: ${choices.filter((item) => item.name && item.role === "menuitem").slice(0, 30).map((item) => item.name + (has(item, "disabled") ? " (disabled)" : "")).join(", ")}.` : " No menu can be read here: look with desktop_snapshot or desktop_screenshot."}`);
          if (has(entry, "disabled")) throw new ToolError(`${quote(entry.name)} is disabled right now.`);
          if (last) {
            const shown = has(entry, "offscreen") ? (items.find((item) => item.role === "menuitem" && norm(item.name) === norm(parts[0]) && item.box[2] > 0) ?? entry) : entry;
            if (shown.box[2] > 0) await this.point(seat, desktop, centre(shown.box), place.window, { ripple: true });
            const acted = await desktop.act(place.window.hwnd, entry.id, "click");
            if (!acted.did) throw new ToolError(`${quote(entry.name)} could not be chosen without the pointer. Use desktop_click with real=true, or a shortcut${entry.keys ? ` (${entry.keys})` : ""} with desktop_press.`);
            said = `Chose ${parts.map((name) => quote(name)).join(" > ")}.`;
            pending = Boolean(acted.pending);
          } else {
            above = entry;
            way.push(entry);
          }
        }
      } catch (err) {
        await this.shut(desktop, place.window.hwnd, opened);
        throw err;
      }
      // Some programs leave the menu standing when it was not the mouse that chose.
      if (!pending && opened.length) await this.shut(desktop, place.window.hwnd, opened);
      await this.afterAct(seat, desktop, place.window, excel, wait);
      return this.after(seat, desktop, place, first, `${said}${pending ? " It has not returned yet, as when a dialog opens." : ""}`);
    });
  }

  private scroll(caller: Caller, args: { target?: string; window?: string; nth?: number; direction?: string; amount?: number; real?: boolean; wait_seconds?: number }): Promise<ToolResult> {
    return this.work(caller, "scrolling", async (seat, desktop) => {
      const wait = this.waitFor(args);
      const spot: Spot = args.target ? await this.spot(seat, desktop, { ...args, target: args.target }) : await this.place(seat, desktop, args.window).then(async (place) => ({ ...place, items: (await this.read(seat, desktop, place.window)).items, point: centre(place.window.bounds) }));
      const direction = args.direction ?? (args.target ? "into_view" : "down");
      const amount = Math.min(Math.max(args.amount ?? 1, 0.1), 50);
      this.mayAct(seat, desktop, spot);
      await this.userLeaves(seat, desktop, spot.window, wait, { at: spot.point, borrowing: args.real });
      await this.point(seat, desktop, spot.point, spot.window);
      const across = direction === "left" || direction === "right";
      if (direction === "into_view") {
        if (!spot.item) throw new ToolError("into_view needs a control.");
        const acted = await desktop.act(spot.window.hwnd, spot.item.id, "into_view");
        if (!acted.did) throw new ToolError(`${line(spot.item, 40)} cannot be brought into view by itself. Scroll its list with a direction.`);
        return this.after(seat, desktop, spot, spot.items, `Scrolled ${line(spot.item, 40)} into view.`);
      }
      const area = scroller(spot.items, spot.item);
      if (area && !args.real) {
        const acted = await desktop.act(spot.window.hwnd, area.id, "scroll", { value: direction, amount });
        if (acted.did) return this.after(seat, desktop, spot, spot.items, `Scrolled ${area.name ? `${area.role} ${quote(area.name, 40)}` : `the ${area.role}`} ${direction}.`);
      }
      const notches = Math.max(1, Math.round(amount * 5)) * (direction === "top" || direction === "bottom" ? 40 : 1);
      const delta = (direction === "up" || direction === "top" || direction === "right" ? 120 : -120) * notches;
      if (!args.real) {
        await desktop.wheel(spot.window.hwnd, spot.point, delta, { control: spot.item?.hwnd, across });
        const result = await this.after(seat, desktop, spot, spot.items, `Sent the window ${notches} notches of the wheel, ${direction}.`);
        if (/reads differently/.test(result.text)) result.text += " If it did not scroll, use real=true.";
        return result;
      }
      const { note } = await this.borrow(seat, desktop, spot.window, [{ move: spot.point }, { sleep: 10 }, { wheel: delta, across }], wait, spot.point);
      return this.after(seat, desktop, spot, spot.items, `Turned the wheel ${direction}${note}.`);
    });
  }

  private drag(caller: Caller, args: { target: string; to?: string; window?: string; nth?: number; wait_seconds?: number }): Promise<ToolResult> {
    if (!args.to) throw new ToolError("Say where to drag it, with to (a target or \"x,y\").");
    const to = args.to;
    return this.work(caller, `dragging ${args.target}`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const start = await this.spot(seat, desktop, args);
      const from = await this.visible(seat, desktop, start, start.item, "point" in parseTarget(args.target));
      const end = await this.spot(seat, desktop, { target: to, window: windowId(from.window.hwnd) });
      this.mayAct(seat, desktop, from);
      const excel = await this.beforeAct(seat, desktop, from, wait);
      const [a, b] = [from.point, end.point];
      const count = Math.min(24, Math.max(6, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 30)));
      const path = Array.from({ length: count }, (_, i): BorrowStep[] => [{ move: [Math.round(a[0] + ((b[0] - a[0]) * (i + 1)) / count), Math.round(a[1] + ((b[1] - a[1]) * (i + 1)) / count)] }, { sleep: 9 }]).flat();
      await this.userLeaves(seat, desktop, from.window, wait, { at: a, borrowing: true });
      await this.point(seat, desktop, a, from.window, { ripple: true });
      const { note, looks } = await this.borrow(seat, desktop, from.window, [{ move: a }, { sleep: 20 }, { down: "left" }, { sleep: 40 }, ...path, { sleep: 40 }, { up: "left" }, ...(excel ? [{ look: EXCEL.bar }] : [])], wait, a);
      await this.afterAct(seat, desktop, from.window, excel, wait, { looked: looks.at(-1) });
      await this.point(seat, desktop, b, from.window);
      return this.after(seat, desktop, from, from.items, `Dragged ${start.item ? line(start.item, 40) : a.join(",")} to ${end.item ? line(end.item, 40) : b.join(",")}${note}.`);
    });
  }

  // ---- windows and programs ----

  manage(caller: Caller, args: { window?: string; action: "focus" | "minimize" | "maximize" | "restore" | "move" | "resize" | "close"; x?: number; y?: number; width?: number; height?: number; screen?: number; wait_seconds?: number }): Promise<ToolResult> {
    return this.work(caller, `${args.action} a window`, async (seat, desktop) => {
      const wait = this.waitFor(args);
      const place = await this.place(seat, desktop, args.window);
      const window = place.window;
      this.mayAct(seat, desktop, { ...place, window: args.action === "close" ? window : { ...window, disabled: false } });
      let what: Manage;
      if (args.action === "move" || args.action === "resize") {
        what = { action: "place", ...placed(window, await desktop.screens(), args) };
      } else what = { action: args.action };
      const run = async () => {
        await this.userLeaves(seat, desktop, window, wait, { borrowing: args.action === "focus" });
        return desktop.manage(window.hwnd, what, { idleMs: desktop.shared ? 1500 : 0 });
      };
      const done = await run();
      if (done.gone) {
        seat.window = undefined;
        seat.seen.delete(window.hwnd);
        return { text: `${named(window)} closed.` };
      }
      if (args.action === "close") {
        const now = await desktop.windows();
        const dialog = now.find((entry) => entry.owner === window.hwnd);
        return { text: `${named(window)} was asked to close and is still open.${dialog ? ` It asks something first: ${windowLine(dialog)}` : " It may be asking about unsaved work: read it with desktop_snapshot."}` };
      }
      return { text: `Done: ${windowLine(done.window ?? window)}` };
    });
  }

  /**
   * The program file app_launch would start on the user's screen, worked out the way launch does,
   * for the tool permissions: an answer for "starting notepad" is bound to that file. Undefined
   * when it is not one file (a Store app, a document) or the desktop is the agent's own.
   */
  async launchFile(caller: Caller, args: { name?: string; path?: string }): Promise<string | undefined> {
    if (!args.name === !args.path) return undefined;
    const desktop = await this.backend(caller.key, caller);
    if (!desktop.shared) return undefined;
    if (args.path) {
      // A share on another computer is not looked at before the user is asked (remotePath).
      if (remotePath(args.path)) return undefined;
      const local = isAbsolute(args.path) ? args.path : caller.cwd ? resolvePath(join(caller.cwd, args.path)) : undefined;
      return local && !remotePath(local) && existsSync(local) ? local : undefined;
    }
    if (!this.appList || Date.now() - this.appList.at > 300_000) this.appList = { at: Date.now(), apps: await desktop.apps() };
    const { app } = pickApp(this.appList.apps, args.name!);
    // A shortcut that adds arguments starts more than its program: it is asked about each time.
    if (app?.args?.trim()) return undefined;
    return app?.path && /\.exe$/i.test(app.path) && isAbsolute(app.path) ? app.path : undefined;
  }

  /**
   * A program of the Start menu for the user themself (Catalina, src/jarvis-open.ts): on their own
   * screen, in front, with nothing added to it. No agent comes here. With `start` false it is only
   * looked up, so the question before it can name what would start.
   */
  async startForUser(name: string, start: boolean): Promise<{ name?: string; among?: string[] }> {
    const make = this.makers.get("shared");
    if (!make) throw new ToolError("Programs cannot be started from here on this computer.");
    const desktop = await make("user", undefined);
    if (!this.appList || Date.now() - this.appList.at > 300_000) this.appList = { at: Date.now(), apps: await desktop.apps() };
    const { app, among } = pickApp(this.appList.apps, name);
    if (!app) return { among };
    if (start) await desktop.launch({ app: app.id, focus: true, timeoutMs: 4000, key: "user" });
    return { name: app.name };
  }

  launch(caller: Caller, args: { name?: string; path?: string; args?: string; focus?: boolean; timeout?: number }): Promise<ToolResult> {
    if (!args.name === !args.path) throw new ToolError("Give the program's name (as in the Start menu) or its path, one of them.");
    // A name longer than any file can have would end Bun itself where it is looked for or started (programName).
    if (args.path !== undefined && !programName(args.path)) throw new ToolError("That path is too long to be a program's.");
    return this.work(caller, `starting ${args.name ?? args.path}`, async (seat, desktop) => {
      let what: { app?: string; path?: string; args?: string; process?: string; cwd?: string };
      let label = args.name ?? basename(args.path!);
      const bound = judged(args)?.program;
      if (bound && desktop.shared) {
        // Judged as one program file: that file starts, by itself, in its own folder, whatever the
        // name or shortcut it was found by would add.
        what = { path: bound.path, cwd: dirname(bound.path), process: basename(bound.path, extname(bound.path)) };
        if (args.name) label = this.appList?.apps.find((app) => app.path && app.path.toLowerCase() === bound.path.toLowerCase())?.name ?? args.name;
      } else if (args.path && !desktop.shared) {
        // A path on the agent's own desktop, which has none of this computer's folders.
        what = { path: args.path, args: args.args, process: /\.exe$/i.test(args.path) ? basename(args.path, extname(args.path)) : undefined };
      } else if (args.path) {
        const local = isAbsolute(args.path) ? args.path : caller.cwd ? resolvePath(join(caller.cwd, args.path)) : args.path;
        const path = existsSync(local) ? local : which(args.path);
        if (!path) throw new ToolError(`There is no program at ${local}.`);
        if (existsSync(path) && statSync(path).isDirectory()) throw new ToolError(`${path} is a folder. open_for_user shows folders.`);
        what = { path, args: args.args, cwd: caller.cwd && existsSync(caller.cwd) ? caller.cwd : undefined, process: /\.exe$/i.test(path) ? basename(path, extname(path)) : undefined };
      } else {
        if (desktop.shared && (!this.appList || Date.now() - this.appList.at > 300_000)) this.appList = { at: Date.now(), apps: await desktop.apps() };
        const { app, error } = pickApp(desktop.shared ? this.appList!.apps : await desktop.apps(), args.name!);
        if (!app) throw new ToolError(error!);
        label = app.name;
        const exe = app.path && /\.exe$/i.test(app.path) ? app.path : undefined;
        if (args.args && !exe && !app.id.includes("!")) throw new ToolError(`${app.name} takes no arguments when it is started from the Start menu. Give its path instead.`);
        what = args.args && exe ? { path: exe, args: args.args, process: basename(exe, ".exe") } : { app: app.id, args: args.args, process: exe ? basename(exe, extname(exe)) : undefined };
      }
      const timeoutMs = Math.min(Math.max(args.timeout ?? 20, 1), 120) * 1000;
      const done = await desktop.launch({ ...what, focus: args.focus || !desktop.shared, timeoutMs, key: seat.key });
      if (seat.abort.signal.aborted) throw seat.abort.signal.reason;
      if (!done.window) {
        const now = await desktop.windows();
        const same = now.filter((window) => (what.process && window.process.toLowerCase() === what.process.toLowerCase()) || window.title.toLowerCase().includes(label.toLowerCase()));
        return { text: `Started ${label}, and no new window came up in ${seconds(timeoutMs)}.${same.length ? ` It has ${same.length === 1 ? "a window" : "windows"} open already:\n${same.slice(0, 5).map(windowLine).join("\n")}` : " desktop_wait waits for one by its title."}` };
      }
      this.enter(seat, done.window);
      if (desktop.shared && !isSwitchyard(done.window)) this.holds.set(done.window.hwnd, { key: seat.key, name: seat.name, at: Date.now() });
      return { text: `Started ${label}. You are in its window: ${windowLine(done.window)}${done.sure === false ? "\nThis window belongs to another process than the one started; check that it is the right one." : ""}${done.kept ? "\nThe user's window was kept in front." : ""}` };
    });
  }
}

/** The menu entry another hangs from, when it hangs from one. */
const menuOf = (items: Item[], item: Item): Item | undefined => {
  for (let at = item.parent; at >= 0; at = items[at]!.parent) if (items[at]!.role === "menuitem") return items[at];
  return undefined;
};

function readRegion(text: string): Box {
  const parts = text.split(/[\s,x]+/).map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part)) || parts[2]! <= 0 || parts[3]! <= 0) throw new ToolError(`A region is "x,y,width,height" on the screen, not ${quote(text)}.`);
  return parts.map(Math.round) as Box;
}

/** Where a window goes: a move to another screen keeps its place and size on it as far as they fit. */
export function placed(window: Pick<WindowInfo, "bounds" | "screen">, screens: Screen[], args: { action: string; x?: number; y?: number; width?: number; height?: number; screen?: number }): { x: number; y: number; width: number; height: number } {
  let [x, y, width, height] = window.bounds;
  if (args.action === "resize" && args.width === undefined && args.height === undefined) throw new ToolError("Give width, height or both.");
  if (args.action === "move" && args.x === undefined && args.y === undefined && args.screen === undefined) throw new ToolError("Give x and y, or a screen.");
  width = args.width ?? width;
  height = args.height ?? height;
  if (args.screen !== undefined) {
    const to = screens.find((screen) => screen.number === args.screen);
    if (!to) throw new ToolError(`There is no screen ${args.screen}. There ${screens.length === 1 ? "is 1 screen" : `are ${screens.length} screens`}.`);
    const from = screens.find((screen) => screen.number === window.screen) ?? to;
    width = Math.min(width, to.work[2]);
    height = Math.min(height, to.work[3]);
    // x and y count from that screen's corner when a screen is named.
    x = to.work[0] + (args.x ?? Math.min(Math.max(0, x - from.work[0]), to.work[2] - width));
    y = to.work[1] + (args.y ?? Math.min(Math.max(0, y - from.work[1]), to.work[3] - height));
  } else {
    x = args.x ?? x;
    y = args.y ?? y;
  }
  return { x, y, width: Math.max(80, width), height: Math.max(40, height) };
}

// What the desktop tools ask of a desktop, whichever one it is: the user's own (the helper process
// in helper.ts) or, later, an agent's own (the same helper inside a sandbox, reached over TCP).
// The tools know only DesktopBackend. docs/tools-desktop.md describes the messages behind it.

/** x, y, width, height in physical pixels of the virtual screen: the primary screen's corner is 0,0. */
export type Box = [number, number, number, number];
export type Point = [number, number];

export interface Screen {
  /** 1 is the primary screen. */
  number: number;
  primary: boolean;
  bounds: Box;
  /** Without the task bar. */
  work: Box;
  scale: number;
}

export interface WindowInfo {
  hwnd: number;
  title: string;
  process: string;
  /** The full path of its program, when it could be read. */
  path?: string;
  pid: number;
  cls: string;
  bounds: Box;
  screen: number;
  minimized: boolean;
  maximized: boolean;
  foreground: boolean;
  /** It holds Explorer's view of a folder's files (a common Open or Save dialog, or Explorer itself). */
  shellView?: boolean;
  /** The window it belongs to (a dialog's program window). */
  owner?: number;
  /** It runs as administrator and this process does not: it can be seen, not driven. */
  elevated?: boolean;
  /** It takes no input now, usually because a dialog of its own is open. */
  disabled?: boolean;
  hung?: boolean;
}

/** One control, as read. `id` is good for acting on it until the control is gone. */
export interface Node {
  id: string;
  role: string;
  name: string;
  depth: number;
  box: Box;
  /** Its automation id: a name its programmer gave it, the same in every language. */
  aid?: string;
  cls?: string;
  /** Its own window handle, for the classic controls that have one. */
  hwnd?: number;
  /** The menu, dropdown or dialog window it is in, when that is not the window itself. */
  popup?: number;
  hint?: string;
  /** The shortcut it shows. */
  keys?: string;
  value?: string;
  /** The value's full length, when it was cut (at least this long, when the full length is not known). */
  length?: number;
  /** A text field whose text could not be read (not an empty one: that has no value and no flag). */
  unread?: boolean;
  states?: string[];
  /** What it can do without the pointer: invoke, toggle, select, expand, scroll, into_view, value, range, text. */
  can?: string[];
  /** The name of its default action. */
  action?: string;
  /** How far down it is scrolled, in percent. */
  scrolled?: number;
}

export interface Tree {
  window: WindowInfo;
  items: Node[];
  truncated: boolean;
  ms: number;
}

/** Where the user is right now. `over` and `foreground` are the window, its root and its root owner. */
export interface UserState {
  pointer: Point;
  over: number[];
  foreground: number[];
  idleMs: number;
  /** A mouse button is held: the user is dragging something. */
  buttons: boolean;
}

export type Doing = "click" | "double" | "invoke" | "toggle" | "select" | "expand" | "collapse" | "into_view" | "scroll" | "set_value" | "choose" | "focus";

/** `did` says what was done, `no` why it could not be done this way (then real input is the way). */
export interface Acted {
  did?: string;
  no?: string;
  /** For choose: the entries there are, when the one asked for is not among them. */
  options?: string[];
  /** It was started and has not returned: usually a dialog opened. */
  pending?: boolean;
  /** The window tried to come to the front and the user's was put back. */
  kept?: boolean;
}

export interface BorrowStep {
  move?: Point;
  down?: "left" | "right" | "middle";
  up?: "left" | "right" | "middle";
  /** 120 is one notch up (or right, with across). */
  wheel?: number;
  across?: boolean;
  /** Virtual key codes held together. */
  chord?: number[];
  text?: string;
  /** In the menu the click before it opened: the entry to click ("New > Folder"); "" only reads it. */
  pick?: string;
  sleep?: number;
  /**
   * Looks at what has the keyboard in the window's program, once the keys before have been taken
   * (Borrowed.looks); the value names the class of a window inside the main one whose text is read
   * too (Excel's formula bar), "" none.
   */
  look?: string;
  /**
   * With `look`: what the daemon expects to see there, the focused control's class (one of `cls`)
   * and, with `text`, the text read (the focused control's, else the bar's). The helper reads again
   * for a moment until it is so; when it is not, the borrow ends there (Borrowed.cut "look") and
   * the daemon judges what was read. Nothing else is decided in the helper.
   */
  want?: { cls: string[]; text?: string };
}

/**
 * What has the keyboard in a window's program, read while the window is in front, where its focus is
 * set: the control with the focus (its window handle, class, and the top window it is in), the
 * window holding the caret, the program's main window (the root owner) and whether it takes input,
 * and what the focused control and the window asked for hold, read through UI Automation (no text
 * when it could not be read; `length` when it was cut). A password is never read.
 */
export interface Look {
  hwnd: number;
  cls?: string;
  root?: number;
  caret?: number;
  caretCls?: string;
  main?: number;
  mainEnabled?: boolean;
  text?: string;
  length?: number;
  bar?: { hwnd: number; text?: string; length?: number };
  /** Why nothing could be read. */
  why?: string;
  /** It was what the step's `want` asked for. */
  same?: boolean;
}

export interface Borrowed {
  ms: number;
  /** Why it ended before its last step: the user took the mouse, the agent was stopped, or "look": a look was not what its `want` asked for. */
  cut?: string | null;
  /** The entries of the menu, when `pick` read them. */
  menu?: string[];
  /** What each `look` step saw, in order. */
  looks?: Look[];
  pointerBack: boolean;
  frontBack: boolean;
}

export interface CursorLook {
  key: string;
  label: string;
  color: string;
}

export interface Shot {
  origin: Point;
  size: Point;
  /** The picture is one flat colour: the program draws in a way that cannot be read. */
  blank: boolean;
  /** A smaller copy, base64, and its scale. */
  data?: string;
  scale?: number;
}

export interface OcrLine {
  text: string;
  box: Box;
}

export interface AppEntry {
  name: string;
  /** Its application id (AUMID), or the id the Start menu has for it. */
  id: string;
  path?: string | null;
  /** The arguments its Start-menu shortcut adds, when it has any. */
  args?: string | null;
}

export type Manage = { action: "focus" | "minimize" | "maximize" | "restore" | "close" } | { action: "place"; x?: number; y?: number; width?: number; height?: number };

/** A desktop the tools can work on. Every call may throw BackendError with a `code` the tools explain. */
export interface DesktopBackend {
  /** The user works on this desktop too, so actions wait for them. An agent's own desktop says false. */
  readonly shared: boolean;
  screens(): Promise<Screen[]>;
  windows(): Promise<WindowInfo[]>;
  user(): Promise<UserState>;
  snapshot(window: number, options?: { root?: string; max?: number; ms?: number }): Promise<Tree>;
  act(window: number, element: string, doing: Doing, options?: { value?: string; amount?: number; append?: boolean; add?: boolean }): Promise<Acted>;
  /** Text as messages to one control (or the one with the focus). */
  text(window: number, text: string, options?: { control?: number; clear?: boolean }): Promise<Acted>;
  keys(window: number, chords: number[][], options?: { control?: number }): Promise<Acted>;
  wheel(window: number, at: Point, delta: number, options?: { control?: number; across?: boolean }): Promise<Acted>;
  /** Closes the menus a program has open, by an Esc message to each. */
  closeMenus(window: number): Promise<void>;
  /** Real input: takes the pointer, keyboard and front window, runs the steps, gives them back. */
  borrow(window: number, steps: BorrowStep[], options: { key: string; idleMs: number }): Promise<Borrowed>;
  manage(window: number, what: Manage, options: { idleMs: number }): Promise<{ gone?: boolean; window?: WindowInfo }>;
  apps(): Promise<AppEntry[]>;
  launch(what: { app?: string; path?: string; args?: string; cwd?: string; process?: string; focus?: boolean; timeoutMs: number; key: string }): Promise<{ pid?: number; window?: WindowInfo; sure?: boolean; kept?: boolean }>;
  screenshot(what: { window?: number; region?: Box; path: string; marks?: { label: string; box: Box }[]; inline?: number }): Promise<Shot>;
  ocr(what: { window?: number; region?: Box; language?: string }): Promise<{ lines: OcrLine[]; blank: boolean; origin: Point; size: Point }>;
  /** Glides an agent's drawn cursor to a point; resolves when it is there. */
  cursor(look: CursorLook, at: Point, options?: { window?: number; ripple?: boolean; text?: string }): Promise<void>;
  bubble(key: string, text: string | undefined): Promise<void>;
  hideCursor(key: string, remove?: boolean): Promise<void>;
  /** Ends what one caller has under way (all of them without a key). */
  stop(key?: string): Promise<void>;
  freeze(on: boolean): Promise<void>;
  close(): void;
}

/**
 * A refusal with a word the tools know: gone, stale, disabled, denied, hung, unreadable, minimized, frozen,
 * stopped, "busy: …" (the user is there), "covered: …" (another window is on top), or a sentence.
 */
export class BackendError extends Error {
  get code(): string {
    return /^[a-z]+(?=$|:)/.exec(this.message)?.[0] ?? "";
  }
  get detail(): string {
    return this.message.replace(/^[a-z]+: ?/, "");
  }
}

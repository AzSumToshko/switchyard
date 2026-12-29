// What a tool of the "switchyard-tools" MCP server is: its name, what it tells an agent, what it
// takes, how risky it is, and the code that runs it in the daemon. Kept apart from the list of tools
// so every part of the toolbox (src/toolbox/<area>/) can define its own without importing the list.
import type { z } from "zod";
import type { Caller, ToolResult } from "./outputs";
import type { Toolbox } from "./service";

/**
 * How much a tool can change, which is what the user's tool permissions (src/policy.ts) are set by:
 * - observe: only looks (a snapshot, a screenshot, a list).
 * - act: does something inside the agent's own space or on the screen (clicks, types, starts a server).
 * - system: changes the computer itself (installs, kills processes, edits settings).
 * - outward: reaches people or services outside (sends, publishes, pays) or uses a stored secret.
 */
export type Risk = "observe" | "act" | "system" | "outward";

/** Which part of the toolbox a tool belongs to; `switchyard tools mcp --only <group>` serves one. */
export type ToolGroup = "browser" | "toolbox" | "desktop" | "terminal" | "system" | "docker" | "git" | "blender" | "secrets" | "extras" | "memory";

export interface ToolDef {
  name: string;
  group: ToolGroup;
  title: string;
  description: string;
  schema: Record<string, z.ZodTypeAny>;
  /** How much the tool can change. Default "act". */
  risk?: Risk;
  /** For a tool whose actions differ in risk (reading a sheet, writing to it): the risk of one call. `risk` is then the highest. */
  riskFor?(args: Record<string, unknown>): Risk;
  /**
   * The user is asked before a call when no rule of theirs names the tool, whatever its risk: it
   * starts programs as freely as a shell, or reaches the user's own browser or screen. A function
   * decides per call (the desktop tools ask on the user's screen, not on an agent's own desktop).
   */
  asksFirst?: boolean | ((box: Toolbox, caller: Caller, args: Record<string, unknown>) => boolean);
  /**
   * It runs programs as a shell does, so when the user set the agent's own command tool (Bash, shell,
   * Shell) to off or ask, this one is off or asks too.
   */
  shellLike?: boolean;
  /**
   * A call that only looks, but still reaches outside the computer or takes the focus: refused
   * while the kill switch is on, which lets through only what looks at this computer.
   */
  reachesOut?: boolean | ((args: Record<string, unknown>) => boolean);
  /**
   * It reads what is on the user's screen (a picture, a window's text). It only looks, but the kill
   * switch stops it too: a stopped agent does not go on reading what the user does.
   */
  seesScreen?: boolean | ((args: Record<string, unknown>) => boolean);
  /**
   * What one call is about, worked out before the tool permissions decide on it: the place a standing
   * answer can be given for, and whether this call works like a shell or reaches the user's own browser.
   */
  facts?(box: Toolbox, caller: Caller, args: Record<string, unknown>): CallFacts | undefined | Promise<CallFacts | undefined>;
  /** The longest a call may take, in seconds; calls that wait say so here. */
  maxSeconds?: number;
  run(box: Toolbox, caller: Caller, args: any): Promise<ToolResult> | ToolResult;
}

/**
 * A place a standing answer can be given for, so the user is not asked about every click: a site, a
 * program on the screen, a folder, or the program a command starts.
 */
export interface Scope {
  kind: "site" | "app" | "folder" | "program" | "repo";
  /** The place itself: an origin, a program's name, a folder's full path, a program's name, a GitHub repository (owner/name). */
  value: string;
  /** In the words of an answer: "on github.com", "in Notepad", "in C:\\work", "for npm commands", "in acme/shop". */
  label: string;
  /** Tools that share answers for the place: all that act on the user's screen, or in their own browser. */
  family?: string;
}

/** What the tool permissions learn about one call before deciding on it (ToolDef.facts). */
export interface CallFacts {
  scope?: Scope;
  /** This call works like a shell (keys typed into a console window): it follows the agent's command tool. */
  shellLike?: boolean;
  /** This call is asked about although the tool is not otherwise (it acts in the user's own browser). */
  asks?: boolean;
  /** A line for the question: what the call acts on, in words. */
  about?: string;
  /**
   * What the call turned out to act on, beyond its arguments: the window (its handle and process),
   * the tab. A question is about one such target; the same arguments aimed at another later are a
   * new question, so an answer the user gave for one window does not land in the next.
   */
  target?: string;
  /**
   * Never covered by an answer for more than this one call, and asked about in a task the user lets
   * act unasked too: open_for_user handing a file that may run to the program Windows has for it.
   */
  always?: boolean;
  /**
   * An answer for more than once covers only the call's place (`scope`): none for the whole tool is
   * offered. Posting on GitHub as the user is one: an answer for any repository and any text is too much.
   */
  placeOnly?: boolean;
  /** What the call was judged on that its run keeps to, so nothing else is acted on in the moment between. */
  bind?: Bind;
}

/** A program as a tool is to start it: its file, never its name, so nothing found first by name runs instead. */
export interface ProgramRun {
  /** The program's file: a full path on Windows, the path inside the distribution in WSL. */
  path: string;
  /** The words after it, as they were checked. */
  args: string[];
  /** In WSL: the user it was judged to run as, passed by name so a changed default user changes nothing. */
  user?: string;
}

/** Where a push goes and what it sends (Bind.push). */
export interface PushBind { branch: string; remote: string; target: string; urls: string[]; head: string; tags: Record<string, string> }

/** What a call was judged on (CallFacts.bind). */
export interface Bind {
  program?: ProgramRun;
  /** The window, by its handle, on the user's screen. */
  window?: number;
  /**
   * The tab in the user's own browser and the site it showed when the call was judged; `active`
   * when the call acts in whichever tab is in front. A tab that shows another site by the time the
   * call runs, or another tab in front, is not what the user answered for.
   */
  tab?: { id: string; origin: string; active: boolean };
  /** A draft sent by its id: its recipients, subject and attached files as the user was shown them. */
  mail?: string;
  /**
   * A push: where it goes (the branch, the remote and its addresses, the branch there) and what it
   * sends (the commit of the branch, each tag's object), as the user was asked about them; "unknown"
   * when that could not be read, and then the push is refused when it runs.
   */
  push?: PushBind | "unknown";
  /** A restore from the Recycle Bin: the thing in the bin, where it is held, and where its note said it goes back to. */
  restore?: { id: string; original: string; held: string };
  /** A pull request: the repository, and the branches from and into, as the user was asked about them. */
  pr?: { slug: string; head: string; base: string } | "unknown";
  /** The GitHub repository (owner/name) a comment goes to, as the user was asked about it. */
  repo?: string;
}

/**
 * The key a call's Bind is passed to its tool under, beside its arguments. Arguments come as JSON,
 * which has no symbols: no agent can write it.
 */
export const JUDGED = Symbol("judged");
export const judged = (args: object | undefined): Bind | undefined => (args as { [JUDGED]?: Bind } | undefined)?.[JUDGED];

/** A request from the desktop app to one part of the toolbox: `/tools/area/<name>/<rest>`. */
export interface AreaRequest {
  /** What follows `/tools/area/<name>/`, e.g. "list" or "stop". */
  path: string;
  method: string;
  body: any;
  query: URLSearchParams;
}

/**
 * One part of the toolbox beyond the browser: the desktop, terminals, the system, secrets, extras.
 * Each lives in src/toolbox/<area>/index.ts and is listed once in src/toolbox/areas.ts.
 */
export interface ToolArea {
  name: ToolGroup;
  tools: ToolDef[];
  /** Called once when the daemon's toolbox is made: start services, listen for tasks ending. */
  init?(box: Toolbox): void;
  /** Requests from the desktop app. Return undefined for a path it does not know (answered 404). */
  route?(box: Toolbox, req: AreaRequest): Promise<unknown> | unknown;
  /** What the app shows of this area right now (merged into GET /tools/view as `areas.<name>`). */
  view?(box: Toolbox): unknown;
}

/** How risky a tool is, or, with the call's arguments, how risky that one call is. */
export const riskOf = (tool: Pick<ToolDef, "risk" | "riskFor">, args?: Record<string, unknown>): Risk => (args && tool.riskFor ? tool.riskFor(args) : tool.risk ?? "act");

/** Whether a call may run while the kill switch is on: it only looks, and only at this computer. */
export const allowedWhileFrozen = (tool: Pick<ToolDef, "risk" | "riskFor" | "reachesOut" | "seesScreen">, args: Record<string, unknown> = {}): boolean =>
  riskOf(tool, args) === "observe" && !(typeof tool.reachesOut === "function" ? tool.reachesOut(args) : tool.reachesOut) && !(typeof tool.seesScreen === "function" ? tool.seesScreen(args) : tool.seesScreen);

/** How far each risk reaches: an answer for one covers calls of the same risk or a milder one, never a harsher. */
const REACH: Record<Risk, number> = { observe: 0, act: 1, system: 2, outward: 2 };
export const riskCovers = (granted: Risk, wanted: Risk): boolean => granted === wanted || REACH[wanted] < REACH[granted];

/** Whether an answer given for one place holds for another: the same site, program or command, or a folder inside the folder. */
export function scopeCovers(granted: Scope, wanted: Scope): boolean {
  if (granted.kind !== wanted.kind || (granted.family ?? "") !== (wanted.family ?? "")) return false;
  const a = granted.value.toLowerCase();
  const b = wanted.value.toLowerCase();
  if (granted.kind !== "folder") return a === b;
  const base = a.replace(/[\\/]+$/, "");
  return b === base || (b.startsWith(base) && /[\\/]/.test(b[base.length] ?? ""));
}

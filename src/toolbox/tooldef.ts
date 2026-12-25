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
export type ToolGroup = "browser" | "toolbox" | "desktop" | "terminal" | "system" | "docker" | "secrets" | "extras" | "memory";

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
  /** The longest a call may take, in seconds; calls that wait say so here. */
  maxSeconds?: number;
  run(box: Toolbox, caller: Caller, args: any): Promise<ToolResult> | ToolResult;
}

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
export const allowedWhileFrozen = (tool: Pick<ToolDef, "risk" | "riskFor" | "reachesOut">, args: Record<string, unknown> = {}): boolean =>
  riskOf(tool, args) === "observe" && !(typeof tool.reachesOut === "function" ? tool.reachesOut(args) : tool.reachesOut);

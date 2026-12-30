// Who is calling a tool, and where what the tool makes is kept.
//
// Every caller (a Switchyard task, or an agent session started elsewhere) has a folder of its own
// under ~/.switchyard/tools. Screenshots, logs, downloads and saved responses go there and nowhere
// else, unless the caller asks for a copy inside its own project. A file is never written into
// another project's folder, which is where a shared browser server used to leave them.
import { readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { HOME } from "../config";
import { inside } from "../shots";
import { copyFileSync, existsSync, LONGEST_PATH, mkdirSync, rmSync } from "../files";

export const TOOLS_DIR = join(HOME, "tools");
/** Folders of callers that have not been heard from for this long are removed. */
const KEEP_MS = 7 * 86_400_000;

export interface Caller {
  /** Stable for the caller's life: "task-<id>" for a Switchyard task, "session-<id>" for an agent started elsewhere. */
  key: string;
  /** How the app names it: the task's title, or the agent and its folder. */
  label: string;
  taskId?: string;
  /** The folder it works in. Relative paths are read from here. */
  cwd?: string;
  /** Folders it may ask to have files saved into: its project, never anyone else's. */
  roots: string[];
  /** The kind of agent, as far as it is known ("claude", "codex"...). */
  client?: string;
  /**
   * True only when the call came from the desktop app, proven by the proof it shows
   * (x-switchyard-owner). Everyone else holding the daemon's token names itself; this is not
   * something a caller can say.
   */
  owner?: boolean;
  /**
   * True for a caller holding the daemon's token that showed no session proof (CallerClaim.proof):
   * no tools server of Switchyard's, nor its command line, calls that way. The memory lets it
   * change only the notes it saved itself (src/memoryagent.ts).
   */
  unproven?: boolean;
  /**
   * Set for the length of one call: aborted when the call is given up (its tools server went away)
   * or its task ended. A tool that waits stops waiting when it fires.
   */
  signal?: AbortSignal;
  /**
   * Set for one call when the user was just asked about exactly this call and allowed it. A tool
   * that would ask again about the same thing (a secret's own rules) takes that answer instead.
   */
  approved?: boolean;
  /**
   * Set for one call that a standing answer let through, when that answer was given to a question
   * naming these stored secrets: their own question is not put again for them (secrets/broker.ts).
   */
  approvedSecrets?: string[];
}

/**
 * The agent a program's name stands for: "claude-code" is Claude, "codex-mcp-client" is Codex. A
 * session outside Switchyard says only its program's name; settings are kept by the agent's id.
 */
export function clientAgent(client: string | undefined): string {
  const name = String(client ?? "").toLowerCase();
  return ["claude", "codex", "cursor", "zed"].find((agent) => name.includes(agent)) ?? (name.replace(/[^\w.-]+/g, "-").slice(0, 40) || "unknown");
}

/** A caller's key as a folder name: letters, digits, dash and underscore only, so it cannot climb anywhere. */
export const safeKey = (key: string) => key.replace(/[^\w-]/g, "_").slice(0, 80) || "unknown";

export function callerDir(caller: Pick<Caller, "key">): string {
  const dir = join(TOOLS_DIR, safeKey(caller.key));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** A file name from free text: "Checkout page (dark)" becomes "checkout-page-dark". */
export const slug = (text: string, max = 40) => text.toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "page";

let seq = 0;
/** A new file path in the caller's folder; the number in front keeps them in the order they were made. */
export function outputPath(caller: Pick<Caller, "key">, kind: string, name: string, ext: string): string {
  const stamp = `${Date.now().toString(36)}${(seq++ % 1296).toString(36).padStart(2, "0")}`;
  return join(callerDir(caller), `${kind}-${stamp}-${slug(name)}.${ext.replace(/^\./, "")}`);
}

export class PathError extends Error {}

/**
 * Where a caller asked for a copy to be saved. It has to be inside the caller's own project (or
 * its folder under ~/.switchyard): the answer to anything else names the folders that are allowed.
 */
export function projectPath(caller: Caller, given: string): string {
  const base = caller.cwd ?? caller.roots[0];
  if (!isAbsolute(given) && !base) throw new PathError("Give an absolute path: Switchyard does not know which folder you work in.");
  // Windows names nothing longer, and Bun ends the whole process on some such paths: refused
  // before anything looks at it. The path is not repeated, as it is too long to show.
  if (given.length > LONGEST_PATH) throw new PathError(`That path is too long: ${given.length} characters, and Windows takes at most ${LONGEST_PATH}.`);
  const full = resolve(isAbsolute(given) ? given : join(base!, given));
  if (full.length > LONGEST_PATH) throw new PathError(`That path is too long: ${full.length} characters with its folder, and Windows takes at most ${LONGEST_PATH}.`);
  const allowed = [...new Set([...caller.roots, ...(caller.cwd ? [caller.cwd] : []), callerDir(caller)])];
  if (!allowed.some((folder) => inside(full, folder))) {
    throw new PathError(`${full} is outside your project. Files can be saved inside ${allowed.map((folder) => `"${folder}"`).join(" or ")}.`);
  }
  return full;
}

/** Copies an output into the caller's project when it asked for that. Returns the copy's path. */
export function saveCopy(caller: Caller, from: string, to: string | undefined): string | undefined {
  if (!to) return undefined;
  const target = projectPath(caller, to);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(from, target);
  return target;
}

/** Where browser_script keeps recorded scripts, per project. Not a caller's folder, so it is never cleaned up. */
export const SCRIPTS_DIR = join(TOOLS_DIR, "scripts");

/** Removes the folders of callers long gone. Run at the start; cheap, and keeps the disk from filling. */
export function pruneOutputs(now = Date.now(), keep: (key: string) => boolean = (key) => key === "scripts"): number {
  let removed = 0;
  try {
    for (const name of readdirSync(TOOLS_DIR)) {
      const path = join(TOOLS_DIR, name);
      try {
        if (keep(name) || now - statSync(path).mtimeMs < KEEP_MS) continue;
        rmSync(path, { recursive: true, force: true });
        removed++;
      } catch {
        // in use; next time
      }
    }
  } catch {
    // nothing kept yet
  }
  return removed;
}

export interface ToolImage {
  path: string;
  mime: string;
  /** A smaller copy for the agent to look at right away, base64. */
  data?: string;
  caption?: string;
}

export interface ToolResult {
  text: string;
  images?: ToolImage[];
  isError?: boolean;
}

/** An error that is the caller's to fix, said in words it can act on. */
export class ToolError extends Error {}

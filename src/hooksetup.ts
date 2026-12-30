// Puts Switchyard's coordination hooks into Claude Code's, Codex's and Cursor's own settings, and
// takes them out again.
//
// These are the user's files, full of their own settings and hooks, so every change is a careful
// read-modify-write: the file is parsed, only entries that run "switchyard ... hook <tool>" are
// touched, everything else is written back as it was (key order, indentation, final newline), a
// timestamped copy of the old file is kept beside it, and a file that does not parse is left alone.
// Installing twice changes nothing; removing leaves no trace of Switchyard.
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { selfCommand } from "./self";
import { writeText } from "./store";
import { copyFileSync, existsSync, rmSync } from "./files";

export type HookTool = "claude" | "codex" | "cursor";
export const HOOK_TOOLS: HookTool[] = ["claude", "codex", "cursor"];
/** Seconds a tool waits for the hook before giving up on it. The hook itself gives up long before. */
const TIMEOUT_S = 5;
/** Backups of one file kept beside it; older ones are removed. */
const BACKUPS_KEPT = 5;

// ---- policy ----
/** Before a tool the hook runs for every one of them, so the tool permissions (src/policygate.ts) can stop it. */
const EVERY_TOOL = "*";
// ---- end policy ----
/** Claude Code's file-editing tools. */
const CLAUDE_EDITS = "Edit|Write|MultiEdit|NotebookEdit";
/** Codex edits with apply_patch; it also answers to Edit and Write. */
const CODEX_EDITS = "apply_patch|Edit|Write";

/** Where each tool keeps the settings the hooks go into. */
export function hookFile(tool: HookTool, env: Record<string, string | undefined> = process.env): string {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (tool === "claude") return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
  if (tool === "codex") return join(env.CODEX_HOME || join(home, ".codex"), "hooks.json");
  return join(home, ".cursor", "hooks.json");
}

/** The program and arguments that run the hook: this same build of Switchyard. */
export function hookCommand(): string[] {
  return selfCommand("hook");
}

/** A command line for tools that run their hooks through a shell (cmd.exe for Codex, PowerShell for Cursor). */
function shellLine(parts: string[], shell: "cmd" | "powershell"): string {
  const quoted = parts.map((part) => (/[\s"&|<>^()]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part));
  // PowerShell runs a quoted path only with the call operator in front.
  return shell === "powershell" && quoted[0]!.startsWith('"') ? `& ${quoted.join(" ")}` : quoted.join(" ");
}

type Handler = Record<string, unknown>;
type Group = { matcher?: string; hooks?: Handler[] } & Record<string, unknown>;

/** The groups Switchyard adds, by event, for one tool. */
export function entriesFor(tool: HookTool, command = hookCommand()): Record<string, Group[] | Handler[]> {
  const [exe, ...rest] = command;
  if (tool === "claude") {
    // Run directly, with no shell between: nothing in the path needs quoting, and Git Bash is not started for every edit.
    const handler = (event: string): Handler => ({ type: "command", command: exe, args: [...rest, "claude", event], timeout: TIMEOUT_S });
    const group = (event: string, matcher?: string): Group[] => [{ ...(matcher ? { matcher } : {}), hooks: [handler(event)] }];
    return {
      SessionStart: group("SessionStart"),
      UserPromptSubmit: group("UserPromptSubmit"),
      PreToolUse: group("PreToolUse", EVERY_TOOL),
      PostToolUse: group("PostToolUse", CLAUDE_EDITS),
      SubagentStop: group("SubagentStop"),
      SessionEnd: group("SessionEnd"),
    };
  }
  if (tool === "codex") {
    const handler = (event: string): Handler => ({ type: "command", command: shellLine([exe!, ...rest, "codex", event], "cmd"), timeout: TIMEOUT_S });
    const group = (event: string, matcher?: string): Group[] => [{ ...(matcher ? { matcher } : {}), hooks: [handler(event)] }];
    return {
      SessionStart: group("SessionStart"),
      UserPromptSubmit: group("UserPromptSubmit"),
      PreToolUse: group("PreToolUse", EVERY_TOOL),
      PostToolUse: group("PostToolUse", CODEX_EDITS),
      SessionEnd: group("SessionEnd"),
    };
  }
  // Cursor lists handlers straight under each event, each with its own matcher.
  const handler = (event: string, matcher?: string): Handler[] => [{ command: shellLine([exe!, ...rest, "cursor", event], "powershell"), ...(matcher ? { matcher } : {}), timeout: TIMEOUT_S }];
  return {
    sessionStart: handler("sessionStart"),
    // ---- policy: every tool; and the two points where Cursor can ask its user, which preToolUse cannot ----
    preToolUse: handler("preToolUse"),
    beforeShellExecution: handler("beforeShellExecution"),
    beforeMCPExecution: handler("beforeMCPExecution"),
    // ---- end policy ----
    postToolUse: handler("postToolUse", "Write"),
    afterFileEdit: handler("afterFileEdit"),
    sessionEnd: handler("sessionEnd"),
  };
}

/** True for a hook handler Switchyard put there: one that runs Switchyard's "hook <tool>" command. */
export function isOurs(handler: unknown, tool: HookTool): boolean {
  if (!handler || typeof handler !== "object") return false;
  const h = handler as Handler;
  const line = [h.command, ...(Array.isArray(h.args) ? h.args : [])].map(String).join(" ");
  return /switchyard/i.test(line) && new RegExp(`(^|[\\s"'])hook\\s+"?${tool}\\b`).test(line);
}

/** The handlers inside an event's list, whichever way the tool nests them. */
const handlersOf = (tool: HookTool, item: unknown): Handler[] => (tool === "cursor" ? [item as Handler] : Array.isArray((item as Group)?.hooks) ? ((item as Group).hooks as Handler[]) : []);

/** Removes Switchyard's handlers from a parsed settings object. Lists and events emptied by that go too; nothing else changes. */
function strip(tool: HookTool, data: Record<string, any>): number {
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 0;
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    const list = hooks[event];
    if (!Array.isArray(list)) continue;
    const kept: unknown[] = [];
    for (const item of list) {
      if (tool === "cursor") {
        if (isOurs(item, tool)) removed++;
        else kept.push(item);
        continue;
      }
      const inner = handlersOf(tool, item);
      const mine = inner.filter((handler) => isOurs(handler, tool));
      if (!mine.length) {
        kept.push(item);
        continue;
      }
      removed += mine.length;
      const rest = inner.filter((handler) => !isOurs(handler, tool));
      // A group someone else also put a handler in stays, without ours.
      if (rest.length) kept.push({ ...(item as Group), hooks: rest });
    }
    if (kept.length) hooks[event] = kept;
    else if (list.length) delete hooks[event];
  }
  return removed;
}

export interface HookFileState {
  tool: HookTool;
  file: string;
  exists: boolean;
  /** "installed": every entry, current. "outdated": ours are there but run another copy of Switchyard or miss an event. */
  state: "installed" | "outdated" | "missing" | "unreadable";
  found: number;
  expected: number;
  /** Something the user should know, in plain words. */
  note?: string;
}

const TRUST_NOTE = "Codex runs new hooks only after you trust them: start Codex, type /hooks and trust Switchyard's.";
const CURSOR_NOTE = "Cursor shows a warning only after the edit; with \"Stop the edit\" it refuses the edit instead.";

function read(file: string): { text: string; data: Record<string, any> } | { error: string } | undefined {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return { text, data: {} };
  try {
    const data = JSON.parse(text.replace(/^﻿/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "it is not a JSON object" };
    return { text, data };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Whether Switchyard's hooks are in a tool's settings, and current. */
export function hookStatus(tool: HookTool, file = hookFile(tool), command = hookCommand()): HookFileState {
  const want = entriesFor(tool, command);
  const expected = Object.values(want).flat().length;
  const note = tool === "codex" ? TRUST_NOTE : tool === "cursor" ? CURSOR_NOTE : undefined;
  const loaded = read(file);
  if (!loaded) return { tool, file, exists: false, state: "missing", found: 0, expected, note };
  if ("error" in loaded) return { tool, file, exists: true, state: "unreadable", found: 0, expected, note: `The file could not be read (${loaded.error}), so Switchyard leaves it alone.` };
  const hooks = loaded.data.hooks && typeof loaded.data.hooks === "object" ? loaded.data.hooks : {};
  let found = 0;
  let current = 0;
  for (const [event, groups] of Object.entries(want)) {
    const present = (Array.isArray(hooks[event]) ? hooks[event] : []).flatMap((item: unknown) => handlersOf(tool, item)).filter((handler: Handler) => isOurs(handler, tool));
    found += present.length;
    const fresh = JSON.stringify((groups as unknown[]).flatMap((item) => handlersOf(tool, item)));
    if (present.length && JSON.stringify(present) === fresh) current++;
  }
  const state = !found ? "missing" : current === Object.keys(want).length && found === expected ? "installed" : "outdated";
  return { tool, file, exists: true, state, found, expected, note };
}

/** The indentation a JSON file uses, so it is written back the same way. */
const indentOf = (text: string) => text.match(/^[{[]\s*\n([ \t]+)\S/)?.[1] ?? "  ";

/** Writes the file back, keeping a dated copy of what was there. */
function writeBack(file: string, before: string | undefined, data: unknown): string | undefined {
  const indent = before ? indentOf(before) : "  ";
  const text = JSON.stringify(data, null, indent) + (before === undefined || before.endsWith("\n") ? "\n" : "");
  if (text === before) return undefined;
  let backup: string | undefined;
  if (before !== undefined) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    backup = `${file}.switchyard-backup-${stamp}`;
    copyFileSync(file, backup);
    // Only the newest few are kept.
    const prefix = `${basename(file)}.switchyard-backup-`;
    const old = readdirSync(dirname(file)).filter((name) => name.startsWith(prefix)).sort().slice(0, -BACKUPS_KEPT);
    for (const name of old) rmSync(join(dirname(file), name), { force: true });
  } else mkdirSync(dirname(file), { recursive: true });
  writeText(file, text);
  return backup;
}

export interface HookChange extends HookFileState {
  changed: boolean;
  backup?: string;
}

/** Adds Switchyard's hooks to a tool's settings (replacing older ones of its own). Idempotent. */
export function installHooks(tool: HookTool, file = hookFile(tool), command = hookCommand()): HookChange {
  const loaded = read(file);
  if (loaded && "error" in loaded) throw new HookSetupError(`${file} could not be read (${loaded.error}). Fix it or move it away first; Switchyard does not overwrite it.`);
  const data: Record<string, any> = loaded ? structuredClone(loaded.data) : tool === "cursor" ? { version: 1, hooks: {} } : {};
  if (data.hooks !== undefined && (typeof data.hooks !== "object" || Array.isArray(data.hooks))) throw new HookSetupError(`"hooks" in ${file} is not an object, so Switchyard leaves the file alone.`);
  if (tool === "cursor") data.version ??= 1;
  data.hooks ??= {};
  strip(tool, data);
  for (const [event, groups] of Object.entries(entriesFor(tool, command))) {
    const list = data.hooks[event];
    if (list !== undefined && !Array.isArray(list)) throw new HookSetupError(`"hooks.${event}" in ${file} is not a list, so Switchyard leaves the file alone.`);
    data.hooks[event] = [...(list ?? []), ...(groups as unknown[])];
  }
  const backup = writeBack(file, loaded?.text, data);
  return { ...hookStatus(tool, file, command), changed: backup !== undefined || !loaded, backup };
}

/** Takes Switchyard's hooks out of a tool's settings, and nothing else. */
export function removeHooks(tool: HookTool, file = hookFile(tool), command = hookCommand()): HookChange {
  const loaded = read(file);
  if (!loaded) return { ...hookStatus(tool, file, command), changed: false };
  if ("error" in loaded) throw new HookSetupError(`${file} could not be read (${loaded.error}), so Switchyard leaves it alone.`);
  const data = structuredClone(loaded.data);
  if (!strip(tool, data)) return { ...hookStatus(tool, file, command), changed: false };
  const backup = writeBack(file, loaded.text, data);
  return { ...hookStatus(tool, file, command), changed: true, backup };
}

export class HookSetupError extends Error {}

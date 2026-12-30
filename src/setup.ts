// First-run setup: whether it has been done, and registering Switchyard's tools with Zed.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOME, TASK_DIR } from "./config";
import { readJson, writeJson, writeText } from "./store";
import { copyFileSync, existsSync } from "./files";

const SETUP_PATH = join(HOME, "setup.json");

/** True once the user has been through the setup screen, or was already using Switchyard before it existed. */
export function setupDone(): boolean {
  if (readJson<{ done?: boolean }>(SETUP_PATH, {}).done) return true;
  try {
    return readdirSync(TASK_DIR).some((file) => file.endsWith(".json"));
  } catch {
    return false;
  }
}

export function markSetupDone(): void {
  writeJson(SETUP_PATH, { done: true, at: Date.now() });
}

export const zedSettingsPath = () => join(process.env.APPDATA ?? "", "Zed", "settings.json");

export interface ZedStatus {
  settingsPath: string;
  installed: boolean;
  /** An entry named "switchyard" exists. */
  configured: boolean;
  /** That entry starts this build. False after the program moved, for example from source to an installed copy. */
  current: boolean;
}

/** Zed's settings allow comments and trailing commas; this removes both so the text can be parsed. */
export function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function zedStatus(command: string[]): ZedStatus {
  const settingsPath = zedSettingsPath();
  if (!existsSync(settingsPath)) return { settingsPath, installed: false, configured: false, current: false };
  try {
    const entry = JSON.parse(stripJsonc(readFileSync(settingsPath, "utf8")))?.context_servers?.switchyard;
    const same = entry && entry.command === command[0] && JSON.stringify(entry.args ?? []) === JSON.stringify(command.slice(1));
    return { settingsPath, installed: true, configured: Boolean(entry), current: Boolean(same) };
  } catch {
    return { settingsPath, installed: true, configured: false, current: false };
  }
}

export class ZedError extends Error {}

/** Finds the `{` that opens the value of a top-level `"key"`, skipping strings and comments. */
function findObject(text: string, key: string, from = 0, depthWanted = 1): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    else if (ch === "/" && text[i + 1] === "*") i = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 1;
    else if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (depth === depthWanted && text.slice(i + 1, end) === key) {
        const after = text.slice(end + 1).match(/^\s*:\s*\{/);
        if (after) return end + 1 + after[0].length;
      }
      i = end;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (--depth < 0) return -1; // left the object the search started in
    }
  }
  return -1;
}

/**
 * Adds (or replaces) the "switchyard" entry under `context_servers` in Zed's settings, by editing
 * the text so the user's comments and layout stay as they are. Returns the new text.
 */
export function withZedEntry(text: string, command: string[]): string {
  const entry = `"switchyard": ${JSON.stringify({ enabled: true, command: command[0], args: command.slice(1), env: {} })}`;
  const source = text.trim() ? text : "{\n}\n";
  let next: string;
  const servers = findObject(source, "context_servers");
  if (servers >= 0) {
    const existing = findObject(source, "switchyard", servers, 0);
    if (existing >= 0) {
      // Replace the old entry: from its key to its closing brace.
      let depth = 1;
      let end = existing;
      for (; end < source.length && depth > 0; end++) {
        const ch = source[end]!;
        if (ch === '"') {
          end++;
          while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
        } else if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      const start = source.lastIndexOf('"switchyard"', existing);
      next = source.slice(0, start) + entry + source.slice(end);
    } else {
      const rest = source.slice(servers);
      const empty = /^\s*\}/.test(rest);
      next = `${source.slice(0, servers)}\n    ${entry}${empty ? "\n  " : ","}${rest}`;
    }
  } else {
    const open = source.indexOf("{");
    if (open < 0) throw new ZedError("Zed's settings file is not in the expected form.");
    const rest = source.slice(open + 1);
    const empty = /^\s*\}\s*$/.test(stripJsonc(rest));
    next = `${source.slice(0, open + 1)}\n  "context_servers": {\n    ${entry}\n  }${empty ? "\n" : ","}${rest}`;
  }
  // The result has to be something Zed can read, and has to contain what was asked for.
  let parsed: any;
  try {
    parsed = JSON.parse(stripJsonc(next));
  } catch {
    throw new ZedError("Zed's settings file could not be edited safely. Copy the entry into it by hand instead.");
  }
  if (parsed?.context_servers?.switchyard?.command !== command[0]) throw new ZedError("Zed's settings file could not be edited safely. Copy the entry into it by hand instead.");
  return next;
}

/** Registers this build with Zed, keeping a copy of the previous settings beside the file. */
export function registerWithZed(command: string[]): ZedStatus {
  const path = zedSettingsPath();
  if (!existsSync(path)) throw new ZedError("Zed's settings file was not found. Open Zed once, then try again.");
  const text = readFileSync(path, "utf8");
  const next = withZedEntry(text, command);
  if (next !== text) {
    copyFileSync(path, `${path}.before-switchyard`);
    writeText(path, next);
  }
  return zedStatus(command);
}

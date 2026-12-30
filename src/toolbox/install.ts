// Registers the "switchyard-tools" MCP server with the agents' own programs, and takes it out
// again: Claude Code (~/.claude.json, user scope), Codex (~/.codex/config.toml), Cursor
// (~/.cursor/mcp.json) and Zed (context_servers in its settings).
//
// Each file is someone else's. Only the one entry named "switchyard-tools" is ever added, replaced
// or removed; every other server and setting stays byte for byte where the format allows it. A copy
// of the file as it was is kept beside it before the first change, the result is checked by reading
// it back before it replaces the file, and doing the same thing twice changes nothing.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripJsonc } from "../setup";
import { writeText } from "../store";
import { copyFileSync, existsSync } from "../files";

export const SERVER_NAME = "switchyard-tools";
export type TargetId = "claude" | "codex" | "cursor" | "zed";
export class ToolsetupError extends Error {}

export interface TargetPaths {
  claude: string;
  codex: string;
  cursor: string;
  zed: string;
}

/** Where each program keeps the file. `home` is replaced in tests, which never touch the real ones. */
export function defaultPaths(home = homedir(), appData = process.env.APPDATA ?? join(home, "AppData", "Roaming")): TargetPaths {
  return {
    claude: join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
    codex: join(process.env.CODEX_HOME || join(home, ".codex"), "config.toml"),
    cursor: join(home, ".cursor", "mcp.json"),
    zed: process.platform === "win32" ? join(appData, "Zed", "settings.json") : join(home, ".config", "zed", "settings.json"),
  };
}

const LABELS: Record<TargetId, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", zed: "Zed" };

export interface TargetStatus {
  id: TargetId;
  label: string;
  path: string;
  /** The program's file exists, so the program is in use here. */
  present: boolean;
  /** The entry is there. */
  installed: boolean;
  /** And it starts this build. False after Switchyard moved, for example from source to an installed copy. */
  current: boolean;
  /** Playwright's MCP server is registered in the same file, under this name. */
  playwright?: string;
  /** What to do by hand to turn that one off; never done for the user. */
  playwrightHint?: string;
  /** What installing would write, for the user to see first. */
  entry: string;
  error?: string;
}

// ---- JSON files (Claude Code, Cursor) ----

const indentOf = (text: string) => /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";

/** A JSON settings file with `servers[name]` set. Other keys keep their order; the file keeps its indentation. */
export function withJsonServer(text: string, key: string, name: string, entry: unknown): string {
  let data: any;
  try {
    data = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new ToolsetupError("The file is not valid JSON, so it was left alone.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new ToolsetupError("The file is not in the expected form, so it was left alone.");
  if (data[key] !== undefined && (typeof data[key] !== "object" || Array.isArray(data[key]))) throw new ToolsetupError(`"${key}" in the file is not a list of servers, so it was left alone.`);
  if (JSON.stringify(data[key]?.[name]) === JSON.stringify(entry)) return text;
  data[key] = { ...(data[key] ?? {}), [name]: entry };
  return `${JSON.stringify(data, null, indentOf(text))}${text.endsWith("\n") || !text ? "\n" : ""}`;
}

export function withoutJsonServer(text: string, key: string, name: string): string {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ToolsetupError("The file is not valid JSON, so it was left alone.");
  }
  if (!data?.[key] || typeof data[key] !== "object" || !(name in data[key])) return text;
  delete data[key][name];
  return `${JSON.stringify(data, null, indentOf(text))}${text.endsWith("\n") ? "\n" : ""}`;
}

// ---- TOML (Codex) ----

const tomlString = (value: string) => JSON.stringify(value);
const tomlKey = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name));

/** The lines of Codex's config that belong to one server: its table and the tables under it. */
function codexBlock(text: string, name: string): { start: number; end: number } | undefined {
  const lines = text.split("\n");
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${escaped}|"${escaped}")\\s*(?:\\.[^\\]]*)?\\]\\s*(?:#.*)?$`);
  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i++) {
    const isHeader = /^\s*\[/.test(lines[i]!);
    if (own.test(lines[i]!)) {
      if (start < 0) start = i;
      end = i + 1;
    } else if (start >= 0 && end === i && !isHeader) end = i + 1;
    else if (start >= 0 && isHeader && end <= i) break;
  }
  if (start < 0) return undefined;
  // Blank lines after the block are the gap before the next table, not part of it.
  while (end > start + 1 && !lines[end - 1]!.trim()) end--;
  return { start, end };
}

export function codexEntry(name: string, command: string[]): string {
  return [`[mcp_servers.${tomlKey(name)}]`, `command = ${tomlString(command[0]!)}`, `args = [${command.slice(1).map(tomlString).join(", ")}]`, "startup_timeout_sec = 30", "tool_timeout_sec = 180"].join("\n");
}

export function withCodexServer(text: string, name: string, command: string[]): string {
  const entry = codexEntry(name, command);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const plain = text.replace(/\r\n/g, "\n");
  const block = codexBlock(plain, name);
  const lines = plain.split("\n");
  let next: string;
  if (block) {
    if (lines.slice(block.start, block.end).join("\n") === entry) return text;
    next = [...lines.slice(0, block.start), entry, ...lines.slice(block.end)].join("\n");
  } else next = `${plain.replace(/\n*$/, "")}${plain.trim() ? "\n\n" : ""}${entry}\n`;
  return next.replace(/\n/g, eol);
}

export function withoutCodexServer(text: string, name: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const plain = text.replace(/\r\n/g, "\n");
  const block = codexBlock(plain, name);
  if (!block) return text;
  const lines = plain.split("\n");
  const before = lines.slice(0, block.start);
  const after = lines.slice(block.end);
  // One blank line between what was above and what was below, as there was around the block.
  while (before.length && !before.at(-1)!.trim() && after.length && !after[0]!.trim()) after.shift();
  return [...before, ...after].join("\n").replace(/\n/g, eol);
}

/** What Codex's config says a server runs, read without a TOML library: the two keys this writes. */
function codexCommand(text: string, name: string): string[] | undefined {
  const plain = text.replace(/\r\n/g, "\n");
  const block = codexBlock(plain, name);
  if (!block) return undefined;
  const body = plain.split("\n").slice(block.start, block.end).join("\n");
  try {
    const command = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*")/m.exec(body)?.[1];
    const args = /^\s*args\s*=\s*(\[[^\]]*\])/m.exec(body)?.[1];
    return [command ? JSON.parse(command) : "", ...(args ? (JSON.parse(args) as string[]) : [])];
  } catch {
    return [];
  }
}

// ---- JSON with comments (Zed) ----

/** Where the value of `key` starts and ends inside the object that opens at `open` (the index of its `{`). */
function memberSpan(text: string, open: number, key: string): { keyStart: number; valueStart: number; end: number } | undefined {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    else if (ch === "/" && text[i + 1] === "*") i = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 1;
    else if (ch === '"') {
      let close = i + 1;
      while (close < text.length && text[close] !== '"') close += text[close] === "\\" ? 2 : 1;
      if (depth === 1 && text.slice(i + 1, close) === key) {
        const colon = /^\s*:\s*/.exec(text.slice(close + 1));
        if (colon) {
          const valueStart = close + 1 + colon[0].length;
          return { keyStart: i, valueStart, end: valueEnd(text, valueStart) };
        }
      }
      i = close;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (--depth <= 0) return undefined;
    }
  }
  return undefined;
}

/** The index just past the JSON value that starts at `start`. */
function valueEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    else if (ch === "/" && text[i + 1] === "*") i = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 1;
    else if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      if (depth === 0) return i + 1;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (--depth === 0) return i + 1;
      if (depth < 0) return i;
    } else if (depth === 0 && (ch === "," || ch === "\n")) return i;
  }
  return text.length;
}

const parseJsonc = (text: string): any => {
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    throw new ToolsetupError("The settings file could not be read as JSON, so it was left alone. Copy the entry into it by hand instead.");
  }
};

/** Everything in the settings but the one entry, whatever order the keys come in: what an edit must leave as it was. */
const others = (data: any, key: string, name: string): string => {
  const rest = { ...(data ?? {}) };
  const servers = { ...(rest[key] ?? {}) };
  delete rest[key];
  delete servers[name];
  return JSON.stringify([rest, servers]);
};

/** Zed's settings with `context_servers[name]` set, edited as text so comments and layout stay. */
export function withJsoncServer(text: string, key: string, name: string, entry: unknown): string {
  const source = text.trim() ? text : "{\n}\n";
  const before = parseJsonc(source);
  if (JSON.stringify(before?.[key]?.[name]) === JSON.stringify(entry)) return text;
  const member = `${JSON.stringify(name)}: ${JSON.stringify(entry)}`;
  const top = source.indexOf("{");
  if (top < 0) throw new ToolsetupError("The settings file is not in the expected form, so it was left alone.");
  const servers = memberSpan(source, top, key);
  let next: string;
  if (servers && source[servers.valueStart] === "{") {
    const existing = memberSpan(source, servers.valueStart, name);
    if (existing) next = source.slice(0, existing.keyStart) + member + source.slice(existing.end);
    else {
      const inner = source.slice(servers.valueStart + 1, servers.end - 1);
      const empty = !stripJsonc(inner).trim();
      next = `${source.slice(0, servers.valueStart + 1)}\n    ${member}${empty ? "\n  " : ","}${source.slice(servers.valueStart + 1)}`;
    }
  } else if (servers) throw new ToolsetupError(`"${key}" in the settings is not a list of servers, so the file was left alone.`);
  else {
    const rest = source.slice(top + 1);
    const empty = !stripJsonc(rest).replace(/}\s*$/, "").trim();
    next = `${source.slice(0, top + 1)}\n  ${JSON.stringify(key)}: {\n    ${member}\n  }${empty ? "\n" : ","}${rest}`;
  }
  // The result has to be something the program can read, hold what was asked for, and nothing else may have changed.
  const after = parseJsonc(next);
  if (JSON.stringify(after?.[key]?.[name]) !== JSON.stringify(entry)) throw new ToolsetupError("The settings file could not be edited safely. Copy the entry into it by hand instead.");
  if (others(after, key, name) !== others(before, key, name)) throw new ToolsetupError("The settings file could not be edited safely. Copy the entry into it by hand instead.");
  return next;
}

export function withoutJsoncServer(text: string, key: string, name: string): string {
  const before = parseJsonc(text);
  if (before?.[key]?.[name] === undefined) return text;
  const top = text.indexOf("{");
  const servers = memberSpan(text, top, key);
  const existing = servers && memberSpan(text, servers.valueStart, name);
  if (!servers || !existing) throw new ToolsetupError("The entry could not be found in the settings text. Remove it by hand.");
  // Take the entry's line with it: back to the end of the line before, and one comma, after it or before it.
  let start = existing.keyStart;
  while (start > 0 && (text[start - 1] === " " || text[start - 1] === "\t")) start--;
  let end = existing.end;
  const comma = /^\s*,/.exec(text.slice(end));
  if (comma) end += comma[0].length;
  else {
    const back = /,\s*$/.exec(text.slice(0, start));
    if (back) start -= back[0].length;
  }
  if (text[start - 1] === "\n") start -= text[start - 2] === "\r" ? 2 : 1;
  let next = text.slice(0, start) + text.slice(end);
  // A list this emptied is written the short way again, as it was before the entry went in.
  const left = memberSpan(next, top, key);
  if (left && next[left.valueStart] === "{" && !next.slice(left.valueStart + 1, left.end - 1).trim()) next = `${next.slice(0, left.valueStart)}{}${next.slice(left.end)}`;
  const after = parseJsonc(next);
  if (after?.[key]?.[name] !== undefined || others(after, key, name) !== others(before, key, name)) throw new ToolsetupError("The settings file could not be edited safely. Remove the entry by hand.");
  return next;
}

// ---- the four programs ----

interface Kind {
  key: string;
  entry(command: string[]): unknown;
  read(text: string): { command?: string[]; others: Record<string, string> };
  add(text: string, command: string[]): string;
  drop(text: string): string;
  shown(command: string[]): string;
  playwrightHint(name: string): string;
}

const jsonServers = (text: string, key: string, parse: (text: string) => any) => {
  const servers = (text.trim() ? parse(text) : {})?.[key] ?? {};
  const own = servers[SERVER_NAME];
  const others: Record<string, string> = {};
  for (const [name, value] of Object.entries<any>(servers)) if (name !== SERVER_NAME) others[name] = [value?.command?.path ?? value?.command, ...(value?.args ?? value?.command?.args ?? [])].filter((part) => typeof part === "string").join(" ");
  return { command: own ? [String(own.command ?? ""), ...((own.args as string[] | undefined) ?? [])] : undefined, others };
};

const KINDS: Record<TargetId, Kind> = {
  claude: {
    key: "mcpServers",
    entry: (command) => ({ type: "stdio", command: command[0], args: command.slice(1), env: {} }),
    read: (text) => jsonServers(text, "mcpServers", JSON.parse),
    add(text, command) { return withJsonServer(text, this.key, SERVER_NAME, this.entry(command)); },
    drop(text) { return withoutJsonServer(text, this.key, SERVER_NAME); },
    shown(command) { return `"mcpServers": { ${JSON.stringify(SERVER_NAME)}: ${JSON.stringify(this.entry(command))} }`; },
    playwrightHint: (name) => `claude mcp remove ${name} --scope user   (or turn it off for a session with /mcp)`,
  },
  cursor: {
    key: "mcpServers",
    entry: (command) => ({ command: command[0], args: command.slice(1) }),
    read: (text) => jsonServers(text, "mcpServers", JSON.parse),
    add(text, command) { return withJsonServer(text, this.key, SERVER_NAME, this.entry(command)); },
    drop(text) { return withoutJsonServer(text, this.key, SERVER_NAME); },
    shown(command) { return `"mcpServers": { ${JSON.stringify(SERVER_NAME)}: ${JSON.stringify(this.entry(command))} }`; },
    playwrightHint: (name) => `Cursor Settings > MCP: turn off "${name}", or delete its entry from ~/.cursor/mcp.json`,
  },
  zed: {
    key: "context_servers",
    entry: (command) => ({ enabled: true, command: command[0], args: command.slice(1), env: {} }),
    read: (text) => jsonServers(text, "context_servers", parseJsonc),
    add(text, command) { return withJsoncServer(text, this.key, SERVER_NAME, this.entry(command)); },
    drop(text) { return withoutJsoncServer(text, this.key, SERVER_NAME); },
    shown(command) { return `"context_servers": { ${JSON.stringify(SERVER_NAME)}: ${JSON.stringify(this.entry(command))} }`; },
    playwrightHint: (name) => `in Zed's settings, set "enabled": false in context_servers > "${name}"`,
  },
  codex: {
    key: "mcp_servers",
    entry: (command) => codexEntry(SERVER_NAME, command),
    read(text) {
      const others: Record<string, string> = {};
      for (const match of text.matchAll(/^\s*\[\s*mcp_servers\s*\.\s*"?([\w-]+)"?\s*\]/gm)) if (match[1] !== SERVER_NAME) others[match[1]!] = (codexCommand(text, match[1]!) ?? []).join(" ");
      return { command: codexCommand(text, SERVER_NAME), others };
    },
    add: (text, command) => withCodexServer(text, SERVER_NAME, command),
    drop: (text) => withoutCodexServer(text, SERVER_NAME),
    shown: (command) => codexEntry(SERVER_NAME, command),
    playwrightHint: (name) => `add "enabled = false" under [mcp_servers.${name}] in ~/.codex/config.toml, or run: codex mcp remove ${name}`,
  },
};

const ORDER: TargetId[] = ["claude", "codex", "cursor", "zed"];

function statusOf(id: TargetId, path: string, command: string[]): TargetStatus {
  const kind = KINDS[id];
  const base: TargetStatus = { id, label: LABELS[id], path, present: existsSync(path), installed: false, current: false, entry: kind.shown(command) };
  if (!base.present) return base;
  try {
    const { command: have, others } = kind.read(readFileSync(path, "utf8"));
    base.installed = Boolean(have);
    base.current = Boolean(have) && JSON.stringify(have) === JSON.stringify(command);
    const playwright = Object.entries(others).find(([name, line]) => /playwright/i.test(name) || /@playwright\/mcp|playwright-mcp|mcp-server-playwright/i.test(line));
    if (playwright) {
      base.playwright = playwright[0];
      base.playwrightHint = kind.playwrightHint(playwright[0]);
    }
  } catch (err) {
    base.error = err instanceof ToolsetupError ? err.message : "The file could not be read.";
  }
  return base;
}

export interface SetupResult {
  targets: TargetStatus[];
  /** What was done, one line per program. */
  changes: string[];
}

function change(paths: TargetPaths, command: string[], wanted: TargetId[] | undefined, apply: (kind: Kind, text: string) => string, verb: [string, string]): SetupResult {
  const changes: string[] = [];
  for (const id of ORDER) {
    if (wanted && !wanted.includes(id)) continue;
    const path = paths[id];
    if (!existsSync(path)) {
      // A program that is not here is not given a settings file: that would look like it was installed.
      if (wanted) changes.push(`${LABELS[id]}: not set up on this computer (no ${path}).`);
      continue;
    }
    try {
      const text = readFileSync(path, "utf8");
      const next = apply(KINDS[id], text);
      if (next === text) {
        changes.push(`${LABELS[id]}: ${verb[1]}.`);
        continue;
      }
      const backup = `${path}.before-switchyard-tools`;
      if (!existsSync(backup)) copyFileSync(path, backup);
      writeText(path, next);
      changes.push(`${LABELS[id]}: ${verb[0]} in ${path}${existsSync(backup) ? ` (the file as it was: ${backup})` : ""}. Restart ${LABELS[id]} for it to take effect.`);
    } catch (err) {
      changes.push(`${LABELS[id]}: left alone. ${(err as Error).message}`);
    }
  }
  return { targets: ORDER.map((id) => statusOf(id, paths[id], command)), changes };
}

const pick = (targets: unknown): TargetId[] | undefined => {
  if (!Array.isArray(targets) || !targets.length) return undefined;
  const bad = targets.find((target) => !ORDER.includes(target as TargetId));
  if (bad !== undefined) throw new ToolsetupError(`"${bad}" is not one of ${ORDER.join(", ")}.`);
  return targets as TargetId[];
};

/** What replaces each of Playwright MCP's tools, for someone switching over. */
export const PLAYWRIGHT_MAP: [string, string][] = [
  ["browser_navigate, browser_navigate_back", "browser_open (url, or action back/forward/reload)"],
  ["browser_snapshot", "browser_snapshot (compact, within a budget; changes_only for what changed)"],
  ["browser_find", "browser_find"],
  ["browser_click, browser_hover, browser_drag, browser_drop, browser_select_option, browser_file_upload", "browser_click; browser_action (hover, drag, select, upload, check, scroll)"],
  ["browser_type, browser_fill_form", "browser_type; browser_fill (a whole form in one call)"],
  ["browser_press_key", "browser_press"],
  ["browser_wait_for", "browser_wait"],
  ["browser_take_screenshot, browser_resize", "browser_screenshot (viewports, schemes, element, full page, pdf); browser_emulate"],
  ["browser_console_messages", "browser_console (and new errors come with every answer)"],
  ["browser_network_requests, browser_network_request", "browser_network (body_of for one response)"],
  ["browser_evaluate, browser_run_code_unsafe", "browser_eval"],
  ["browser_handle_dialog", "browser_dialog (dialogs are answered by themselves unless held)"],
  ["browser_tabs, browser_close", "browser_tabs (your own tabs only; close_all ends your browser)"],
  ["browser_emulate_media", "browser_emulate"],
  ["(nothing)", "browser_check, browser_diff, browser_a11y, browser_record, browser_storage, serve_start/logs/stop, http_request, ask_user, …"],
];

export const toolsetup = {
  status: (command: string[], paths = defaultPaths()): TargetStatus[] => ORDER.map((id) => statusOf(id, paths[id], command)),
  install: (command: string[], targets?: unknown, paths = defaultPaths()): SetupResult =>
    change(paths, command, pick(targets), (kind, text) => kind.add(text, command), ["registered", "already registered"]),
  remove: (targets?: unknown, paths = defaultPaths(), command: string[] = []): SetupResult =>
    change(paths, command, pick(targets), (kind, text) => kind.drop(text), ["removed", "was not registered"]),
};

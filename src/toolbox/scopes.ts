// The places a standing answer can be given for (tooldef.ts, Scope), worked out from a call's
// arguments: the site a request goes to, the folder a file is in, the program a command starts.
// Each answers undefined when the call has no one place, and the user is then asked about the call alone.
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import type { Caller } from "./outputs";
import type { CallFacts, Scope } from "./tooldef";

/** A label is part of an answer's button, which holds 80 characters. */
const short = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The site of an address an agent wrote ("localhost:3000" is http). Undefined when it is not one. */
export function siteScope(given: unknown, family?: string): Scope | undefined {
  if (typeof given !== "string" || !given.trim()) return undefined;
  const text = given.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][\w+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return undefined;
  return { kind: "site", value: url.origin, label: `on ${short(url.host)}`, family };
}

/**
 * The folder every path of a call is in. A drive or the user's home folder as a whole is too much to
 * allow with one answer, so a call that reaches that far gets no folder.
 */
export function folderScope(caller: Pick<Caller, "cwd" | "roots">, given: unknown): Scope | undefined {
  const list = (Array.isArray(given) ? given : [given]).filter((one): one is string => typeof one === "string" && one.trim() !== "");
  if (!list.length || list.length > 200) return undefined;
  const base = caller.cwd ?? caller.roots[0];
  const full = list.map((one) => (isAbsolute(one) ? resolve(one) : base ? resolve(join(base, one)) : undefined));
  if (full.some((one) => one === undefined)) return undefined;
  // The folder a single file is in, or the deepest folder all of them share.
  let folder = dirname(full[0]!);
  for (const path of full.slice(1)) while (!within(path!, folder)) {
    const up = dirname(folder);
    if (up === folder) return undefined;
    folder = up;
  }
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  if (folder === parse(folder).root || dirname(folder) === folder) return undefined;
  // The home folder, or one that holds it (C:\Users), is everything the user has.
  if (home && within(home, folder)) return undefined;
  return { kind: "folder", value: folder, label: `in ${short(basename(folder) || folder, 36)}` };
}

const within = (path: string, folder: string) => {
  const base = folder.replace(/[\\/]+$/, "").toLowerCase();
  const p = path.toLowerCase();
  return p === base || (p.startsWith(base) && /[\\/]/.test(p[base.length] ?? ""));
};

/**
 * The program a command line starts, when that is all it does: no second command after &, |, ; or a
 * new line, no redirection, nothing worked out by the shell ($, %, backticks). "npm" for "npm test".
 * Leading VAR=value settings are skipped, as the tools that run commands take them so.
 */
export function programScope(command: unknown, label?: (name: string) => string): Scope | undefined {
  if (typeof command !== "string") return undefined;
  const text = command.trim();
  if (!text || text.length > 2000 || /[&|;<>`$%^\r\n()]/.test(text)) return undefined;
  const words = text.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  while (words.length && /^[A-Za-z_][\w]*=/.test(words[0]!)) words.shift();
  const first = words[0]?.replace(/^["']|["']$/g, "");
  if (!first) return undefined;
  const name = basename(first.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat|com|ps1)$/i, "").toLowerCase();
  if (!/^[\w.+-]{1,40}$/.test(name) || OPEN_ENDED.has(name)) return undefined;
  return { kind: "program", value: name, label: label ? label(name) : `for ${short(name, 30)} commands` };
}

/** Programs that run whatever they are given: allowing them by name would allow everything. */
const OPEN_ENDED = new Set([
  "cmd", "powershell", "pwsh", "bash", "sh", "zsh", "wsl", "wsl.exe", "env", "sudo", "runas", "start", "call", "python", "python3", "py", "pythonw", "node", "bun", "bunx", "deno", "perl", "ruby", "php", "lua", "java",
  "cscript", "wscript", "mshta", "rundll32", "regsvr32", "msiexec", "explorer", "conhost", "wt", "windowsterminal", "schtasks", "reg", "sc", "certutil", "bitsadmin", "curl", "wget", "ssh", "scp", "xargs", "eval", "exec", "invoke-expression", "iex",
]);

/** Facts with only a place. */
export const placed = (scope: Scope | undefined): CallFacts | undefined => (scope ? { scope } : undefined);

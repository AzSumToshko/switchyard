// The places a standing answer can be given for (tooldef.ts, Scope), worked out from a call's
// arguments: the site a request goes to, the folder a file is in, the program a command starts.
// Each answers undefined when the call has no one place, and the user is then asked about the call alone.
//
// A standing answer is only as narrow as the place it is bound to. So a place is the thing itself,
// never a name that something else could also answer to: a program is the file Windows would start
// (found on PATH, never in the folder the command runs in), with the shell and the host it runs
// under; a folder is where it really is on disk, junctions followed.
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, parse, resolve } from "node:path";
import type { Caller } from "./outputs";
import type { CallFacts, Scope } from "./tooldef";

/** A label is part of an answer's button, which holds 80 characters. */
const short = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/**
 * The same for a name whose end is what tells it: a site's own domain is at its right, a folder's
 * drive and parents at its left. Cut on the other side, "github.com.attacker.example" cannot show as
 * "github.com…".
 */
const tail = (text: string, max = 40) => (text.length > max ? `…${text.slice(text.length - max + 1)}` : text);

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
  return { kind: "site", value: url.origin, label: `on ${tail(url.host)}`, ...(family ? { family } : {}) };
}

// ---------------- folders ----------------

const home = () => process.env.USERPROFILE ?? process.env.HOME ?? "";

/**
 * A path as it is on disk: the deepest part that exists is read with its junctions and links
 * followed (and Windows' short names made long), the rest put back on. Undefined for a path that
 * cannot be read that way.
 */
export function realPath(path: string): string | undefined {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const up = dirname(existing);
    if (up === existing) return undefined;
    rest.unshift(basename(existing));
    existing = up;
  }
  try {
    return join(realpathSync.native(existing), ...rest);
  } catch {
    return undefined;
  }
}

/**
 * Folders one answer may never cover: Windows itself and what programs are installed in, the
 * user's own settings and keys (AppData, ~/.ssh and every other folder of theirs that starts with a
 * dot), and a share on another computer, which may be anything. Allowing "in .ssh" would allow its keys.
 */
export function sensitiveFolder(folder: string): boolean {
  const path = folder.replace(/\//g, "\\");
  if (/^\\\\/.test(path)) return true;
  const lower = path.toLowerCase();
  const env = process.env;
  const system = [env.SystemRoot ?? env.windir ?? "C:\\Windows", env.ProgramFiles ?? "C:\\Program Files", env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", env.ProgramData ?? "C:\\ProgramData", env.ProgramW6432]
    .filter((one): one is string => Boolean(one));
  if (system.some((root) => within(lower, root))) return true;
  const own = home();
  if (own && within(lower, own)) {
    const inside = lower.slice(own.replace(/[\\/]+$/, "").length).split("\\").filter(Boolean);
    if (inside[0] === "appdata" || inside.some((part) => part.startsWith("."))) return true;
  }
  for (const name of ["APPDATA", "LOCALAPPDATA"]) if (env[name] && within(lower, env[name]!)) return true;
  return false;
}

/**
 * The folder every path of a call is in. A drive or the user's home folder as a whole is too much to
 * allow with one answer, so a call that reaches that far gets no folder; so does one in Windows' own
 * folders, a share, or where the user keeps settings and keys.
 */
export function folderScope(caller: Pick<Caller, "cwd" | "roots">, given: unknown): Scope | undefined {
  const list = (Array.isArray(given) ? given : [given]).filter((one): one is string => typeof one === "string" && one.trim() !== "");
  if (!list.length || list.length > 200) return undefined;
  const base = caller.cwd ?? caller.roots[0];
  const full = list.map((one) => (isAbsolute(one) ? resolve(one) : base ? resolve(join(base, one)) : undefined));
  if (full.some((one) => one === undefined || /^[\\/]{2}/.test(one))) return undefined;
  const real = full.map((one) => realPath(one!));
  if (real.some((one) => one === undefined)) return undefined;
  // The folder a single file is in, or the deepest folder all of them share.
  let folder = dirname(real[0]!);
  for (const path of real.slice(1)) while (!within(path!, folder)) {
    const up = dirname(folder);
    if (up === folder) return undefined;
    folder = up;
  }
  const own = home();
  if (folder === parse(folder).root || dirname(folder) === folder) return undefined;
  // The home folder, or one that holds it (C:\Users), is everything the user has.
  if (own && within(own, folder)) return undefined;
  if (sensitiveFolder(folder)) return undefined;
  return { kind: "folder", value: folder, label: `in ${tail(folder, 36)}` };
}

/** Whether `path` is `folder` or inside it, by text: both are to be real paths already. */
export const within = (path: string, folder: string) => {
  const base = folder.replace(/[\\/]+$/, "").toLowerCase();
  const p = path.toLowerCase();
  return p === base || (p.startsWith(base) && /[\\/]/.test(p[base.length] ?? ""));
};

/** File types Windows runs, or that point at something it runs, when they are "opened". */
export const RUNNABLE = new Set([
  ".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".hta", ".msi", ".msp", ".msc", ".scr", ".cpl", ".pif",
  ".lnk", ".url", ".website", ".appref-ms", ".application", ".reg", ".inf", ".jar", ".py", ".pyw", ".appx", ".msix", ".appinstaller", ".settingcontent-ms", ".library-ms", ".search-ms", ".scf", ".chm", ".gadget", ".diagcab", ".xbap",
]);

/**
 * What open_for_user may be allowed for in one answer: the site of an address, or the folder of a
 * file. A file that runs when it is opened (a .bat, a shortcut, an .hta) has none: allowing "in
 * src" to show files must not allow starting programs there.
 */
export function openScope(caller: Pick<Caller, "cwd" | "roots">, args: Record<string, unknown>): Scope | undefined {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  if (/^https?:\/\//i.test(target)) return siteScope(target);
  if (!target || /^[a-z][\w+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) return undefined;
  if (args.with !== "folder") {
    const base = caller.cwd ?? caller.roots[0];
    const full = isAbsolute(target) ? resolve(target) : base ? resolve(join(base, target)) : undefined;
    const real = full ? realPath(full) : undefined;
    if (!real) return undefined;
    const isDir = existsSync(real) && statSync(real).isDirectory();
    if (!isDir && RUNNABLE.has(extname(real).toLowerCase())) return undefined;
    // A file without a type is opened by asking which program to use; one Windows cannot tell is not allowed by place.
    if (!isDir && !extname(real) && args.with === "default") return undefined;
  }
  return folderScope(caller, target);
}

// ---------------- programs ----------------

/** How a command runs, besides its own text: where, with what added, by which shell, on which host. */
export interface CommandCall {
  command: unknown;
  /** The folder it is to run in, as the agent gave it. */
  cwd?: unknown;
  env?: unknown;
  secret_env?: unknown;
  /** The shell that reads the line: "cmd" for what goes through Node's shell, "powershell" for a terminal's default. */
  shell?: string;
  /** An ssh host: a command there is not this computer's. */
  host?: unknown;
  /** WSL: the distribution and the user it runs as. */
  wsl?: { distro?: unknown; user?: unknown };
}

/** Where to look a program up; for tests. */
export interface Finder {
  path?: string;
  pathext?: string;
}

/**
 * The file a bare program name starts, as Windows finds it on PATH: each folder in order, each
 * extension of PATHEXT. Folders that are not absolute ("." included) are passed over: what is found
 * is never decided by where the command happens to run.
 */
export function findProgram(name: string, finder: Finder = {}): string | undefined {
  const path = finder.path ?? process.env.PATH ?? process.env.Path ?? "";
  const exts = (finder.pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((one) => one.trim().toLowerCase()).filter((one) => /^\.\w+$/.test(one));
  const hasExt = exts.includes(extname(name).toLowerCase());
  for (const raw of path.split(delimiter)) {
    const folder = raw.trim().replace(/^"|"$/g, "");
    if (!folder || !isAbsolute(folder) || /^[\\/]{2}/.test(folder)) continue;
    for (const candidate of hasExt ? [name] : exts.map((ext) => name + ext)) {
      const full = join(folder, candidate);
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/** Whether a folder holds a program of that name that cmd.exe would start before the one on PATH. */
function shadowedIn(folder: string, name: string, finder: Finder): boolean {
  const exts = (finder.pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((one) => one.trim()).filter(Boolean);
  return [name, ...exts.map((ext) => name + ext), ...[".ps1", ".exe", ".cmd", ".bat", ".com"].map((ext) => name + ext)].some((one) => existsSync(join(folder, one)));
}

/** The words of a command line, quotes taken off. */
function words(text: string): string[] {
  return (text.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^"([^"]*)"$|^'([^']*)'$/, "$1$2"));
}

/**
 * Programs one answer may cover, each with what it must not be given. They are the everyday tools of
 * a project that run the project's own code and nothing they are handed on the line. Anything else
 * (a shell, an interpreter, ssh, a wrapper that runs what follows it: npx, timeout, forfiles, find,
 * an editor, a database shell, a debugger) is asked about call by call.
 */
interface DevProgram {
  /** The first word after the program that it may be given; undefined for any. "" for none at all. */
  subcommands?: Set<string>;
  /** Options it must not be given anywhere on the line: they run or load something named there, or reach outside the project. */
  refuse: RegExp;
  /** Words it must not be given once it has a subcommand (a package spec that is a path or an address, say). */
  word?: (word: string, sub: string) => boolean;
}

const set = (text: string) => new Set(text.split(/\s+/).filter(Boolean));
/** What every one of them is refused: running, loading or reading settings from something named on the line. */
const COMMON = String.raw`-c|-e|--config\S*|--config-env|--exec\S*|--eval|--print|--require|--import|--loader|--experimental-loader|--preload|--init-hook|--rcfile|--userconfig|--globalconfig|--prefix|--script-shell|--node-options|--shell|--plugin\S*|--setup\S*|--rulesdir|--resolve-plugins-relative-to|--template\S*|--call`;
const refuse = (more = "") => new RegExp(`^(?:${COMMON}${more ? `|${more}` : ""})(?:[=:].*)?$`, "i");
/** A package to install named by a path, an address or a git remote fetches what is there and runs its scripts. */
const plainPackage = (word: string) => word.startsWith("-") || /^(@[\w.-]+\/)?[\w.-]+(@[\w.^~<>=*|-]+)?$/.test(word);
const installs = set("install i in add");

const DEV: Record<string, DevProgram> = {
  git: {
    subcommands: set("status diff log show add commit restore checkout switch branch merge rebase stash fetch pull push tag reset rm mv blame grep ls-files rev-parse describe shortlog cherry-pick revert init clone remote reflog show-ref worktree clean notes"),
    refuse: /^(?:-c|-C|--config-env|--exec-path|--git-dir|--work-tree|--namespace|--super-prefix|-x|--exec|--extcmd|--upload-pack|--receive-pack|--template|--config|--ext-diff|--textconv|-O|--open-files-in-pager|--tool|--gpg-program|--hooks-path)(?:=.*)?$|^-c\S|^--upload-pack|^--receive-pack|^--exec/,
    // ext:: and fd:: remotes run a command; -u is the program to run at the other end for these.
    word: (word, sub) => !/^(?:ext|fd)::/i.test(word) && !(word === "-u" && ["clone", "fetch", "pull", "ls-remote"].includes(sub)),
  },
  npm: { subcommands: set("run run-script rum urn test t tst start stop restart ci install i in add uninstall remove rm un update up ls list outdated audit why explain view info"), refuse: refuse("-g|--global|--registry|-w|--workspace|--location"), word: (word, sub) => !installs.has(sub) || plainPackage(word) },
  pnpm: { subcommands: set("run test t start install i add remove rm uninstall update up ls list outdated audit why"), refuse: refuse("-g|--global|--registry|-w|--workspace-root|--filter|-F|--dir|-C"), word: (word, sub) => !installs.has(sub) || plainPackage(word) },
  yarn: { subcommands: set("run test start install add remove upgrade up why list outdated audit info"), refuse: refuse("-g|--global|--registry|--cwd|--modules-folder"), word: (word, sub) => !installs.has(sub) || plainPackage(word) },
  bun: { subcommands: set("run test install i add remove rm update outdated"), refuse: refuse("-r|-g|--global|--registry|--cwd|--bun|-b"), word: (word, sub) => !installs.has(sub) || plainPackage(word) },
  cargo: { subcommands: set("build b check test t run r clippy fmt doc bench clean tree update metadata fetch add remove"), refuse: refuse("-Z|--manifest-path|--target-dir|--registry|--index|--git|--path|--locked-path"), word: (word) => !/^\+/.test(word) },
  go: { subcommands: set("build test vet fmt run mod list version env"), refuse: refuse("-exec|-toolexec|-overlay|-modfile|-ldflags|-gcflags|-asmflags|-extld|-pgo|-C|-w"), word: (word, sub) => !(sub === "run" && word.includes("@")) && !(sub === "env" && /=/.test(word)) },
  dotnet: { subcommands: set("build test run restore clean format pack"), refuse: /^[-/](?:p|property|logger|l|distributedlogger|dl|noautorsp|restoreproperty|rp|configfile|source|s|interactive)(?::|=|$)|^--(?:property|logger|source|configfile|interactive)(?:=.*)?$|^@/i },
  tsc: { refuse: refuse("--plugins") },
  pytest: { refuse: refuse("-p|--confcutdir|--rootdir|--pyargs|--override-ini|-o|--debug") },
  ruff: { subcommands: set("check format"), refuse: refuse() },
  mypy: { refuse: refuse("--config-file|--python-executable|--custom-typeshed-dir") },
  eslint: { refuse: refuse("--parser|--no-config-lookup") },
  prettier: { refuse: refuse("--ignore-path|--config-precedence") },
  vitest: { refuse: refuse("--root|--dir|--environment|--globalSetup|--reporters?|--pool") },
  jest: { refuse: refuse("--rootDir|--roots|--testEnvironment|--setupFiles\\S*|--globalSetup|--globalTeardown|--reporters|--testRunner|--transform|--resolver|--watchman") },
};
/** Interpreters a module of these may be run with, and only these: "python -m pytest". */
const PYTHON_MODULES = set("pytest unittest mypy ruff black");
const PYTHONS = set("python python3 py");

/**
 * Paths on the line (as a word, after "=" or ":", or after "@") stay inside the project: an
 * answer for a program in this project is not one for what it would do to another folder.
 */
function pathsInside(word: string, cwd: string, roots: string[]): boolean {
  const parts = [word, ...(/[=:@]/.test(word) ? [word.replace(/^[^=:@]*[=:@]/, "")] : [])];
  for (const part of parts) {
    if (!part) continue;
    if (/^~/.test(part)) return false;
    if (/^[\\/]{2}/.test(part)) return false;
    const absolute = /^[a-z]:[\\/]/i.test(part) || /^[\\/]/.test(part);
    const upward = /(^|[\\/])\.\.([\\/]|$)/.test(part);
    if (!absolute && !upward) continue;
    const real = realPath(absolute ? resolve(part) : resolve(cwd, part));
    if (!real || !roots.some((root) => within(real, root))) return false;
  }
  return true;
}

/** The project folders a caller works in, as they are on disk. */
function projectRoots(caller: Pick<Caller, "cwd" | "roots">): string[] {
  return [...new Set([caller.cwd, ...caller.roots].filter((one): one is string => typeof one === "string" && isAbsolute(one)).map((one) => realPath(one)).filter((one): one is string => Boolean(one)))];
}

const hasEntries = (value: unknown) => Boolean(value) && typeof value === "object" && Object.keys(value as object).length > 0;

/**
 * The program a command line starts, when that is all it does and it is one of the everyday tools a
 * project is worked with (DEV): no second command after &, |, ; or a new line, no redirection,
 * nothing worked out by the shell ($, %, backticks), no variables set for it, no option that runs or
 * loads something named on the line, no path outside the project. It runs in the caller's project
 * and is found on PATH: a program of the same name in the folder it runs in would be what cmd.exe
 * starts, so then there is none. An answer is bound to the file found, the shell and the host.
 */
export function programFacts(caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, finder: Finder = {}): CallFacts | undefined {
  const { command } = call;
  if (typeof command !== "string") return undefined;
  const text = command.trim();
  if (!text || text.length > 2000 || /[&|;<>`$%^\r\n(){}!]/.test(text)) return undefined;
  if (hasEntries(call.env) || hasEntries(call.secret_env)) return undefined;
  if (call.host !== undefined && call.host !== null && call.host !== "") return undefined;
  const line = words(text);
  // "VAR=x npm test": the program then reads what it was given, which may be anything.
  if (!line.length || /^[A-Za-z_][\w]*=/.test(line[0]!)) return undefined;
  const [first, ...args] = line;
  // A bare name only: a path names a file anyone may have put there.
  if (!/^[\w+-][\w.+-]{0,39}$/.test(first!)) return undefined;
  const ext = extname(first!).toLowerCase();
  if (ext && ![".exe", ".cmd", ".bat", ".com"].includes(ext)) return undefined;
  const name = (ext ? first!.slice(0, -ext.length) : first!).toLowerCase();

  // Where it runs: inside the caller's project, and that as it is on disk.
  const roots = projectRoots(caller);
  const base = caller.cwd ?? caller.roots[0];
  const given = typeof call.cwd === "string" && call.cwd.trim() ? call.cwd.trim() : undefined;
  if (!roots.length || (!base && !(given && isAbsolute(given)))) return undefined;
  const wsl = call.wsl;
  let cwd: string | undefined;
  if (given && wsl && !/^[a-z]:[\\/]/i.test(given)) return undefined; // a Linux folder: not one of the project's
  if (given || !wsl) {
    cwd = realPath(given ? (isAbsolute(given) ? resolve(given) : resolve(base!, given)) : resolve(base!));
    if (!cwd || !roots.some((root) => within(cwd!, root))) return undefined;
  }

  // What it is given.
  let label = name;
  if (PYTHONS.has(name)) {
    if (args[0] !== "-m" || !PYTHON_MODULES.has(String(args[1]).toLowerCase())) return undefined;
    const module = String(args[1]).toLowerCase();
    if (!args.slice(2).every((word) => !refuse("-p|--rootdir|--confcutdir|--config-file").test(word) && pathsInside(word, cwd ?? roots[0]!, roots))) return undefined;
    label = `${name} -m ${module}`;
  } else {
    const dev = Object.hasOwn(DEV, name) ? DEV[name] : undefined;
    if (!dev) return undefined;
    const sub = args.find((word) => !word.startsWith("-"))?.toLowerCase() ?? "";
    if (dev.subcommands) {
      // Options before the subcommand are the program's own, and git's are where it is told to run something else.
      const at = args.findIndex((word) => !word.startsWith("-"));
      const before = at < 0 ? args : args.slice(0, at);
      if (name === "git" && before.some((word) => !/^(?:--no-pager|-P|--no-optional-locks|--literal-pathspecs|--no-replace-objects)$/.test(word))) return undefined;
      // Bare "yarn" and "npm install" install; anything else must be named.
      if (sub ? !dev.subcommands.has(sub) : name !== "yarn") return undefined;
    }
    for (const word of args) {
      if (dev.refuse.test(word)) return undefined;
      if (dev.word && word.toLowerCase() !== sub && !dev.word(word, sub)) return undefined;
      if (!pathsInside(word, cwd ?? roots[0]!, roots)) return undefined;
    }
  }

  if (wsl) {
    const distro = typeof wsl.distro === "string" && wsl.distro.trim() ? wsl.distro.trim().toLowerCase() : "(default)";
    const user = typeof wsl.user === "string" && wsl.user.trim() ? wsl.user.trim().toLowerCase() : "(default)";
    // As root, any program changes the whole of Linux there.
    if (user === "root" || user === "0") return undefined;
    const value = `wsl|${distro}|${user}|${label}`;
    return {
      scope: { kind: "program", value, label: `for ${short(label, 30)} commands` },
      about: `"Allow for ${label} commands" would hold for ${label} in WSL (${distro}, as ${user === "(default)" ? "the default user" : user}), with nothing set or run beside it.`,
    };
  }
  const program = findProgram(first!, finder);
  if (!program) return undefined;
  const real = realPath(program) ?? program;
  // Found in the project itself (a PATH folder inside it), or with one of that name where it runs: either could be the agent's own.
  if (roots.some((root) => within(real, root)) || shadowedIn(cwd!, first!, finder) || (ext === "" && shadowedIn(cwd!, name, finder))) return undefined;
  const shell = (call.shell ?? "cmd").toLowerCase();
  const value = `${real.toLowerCase()}|${shell}${PYTHONS.has(name) ? `|-m ${label.split(" ").at(-1)}` : ""}`;
  return {
    scope: { kind: "program", value, label: `for ${short(label, 30)} commands` },
    about: `"Allow for ${label} commands" would hold for ${real}, run by ${shell} in this project, with nothing set or run beside it.`,
  };
}

/** Only the place of a command, for callers that want no more. */
export const programScope = (caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, finder?: Finder): Scope | undefined => programFacts(caller, call, finder)?.scope;

// ---------------- programs started on the screen ----------------

/** Programs that run whatever they are given or point at: never allowed by name, whatever starts them. */
export const OPEN_ENDED = new Set([
  "cmd", "powershell", "pwsh", "powershell_ise", "bash", "sh", "zsh", "fish", "wsl", "wslhost", "env", "sudo", "gsudo", "runas", "start", "call",
  "python", "python3", "py", "pythonw", "node", "bun", "bunx", "npx", "deno", "perl", "ruby", "irb", "php", "lua", "java", "javaw", "dotnet", "csi", "fsi", "R", "rscript", "julia", "tclsh", "wish", "osascript",
  "cscript", "wscript", "mshta", "rundll32", "regsvr32", "regasm", "regsvcs", "installutil", "msbuild", "msiexec", "msdt", "explorer", "conhost", "openconsole", "wt", "windowsterminal",
  "schtasks", "at", "reg", "regedit", "sc", "net", "netsh", "wmic", "certutil", "bitsadmin", "curl", "wget", "ssh", "scp", "sftp", "plink", "putty", "telnet", "nc", "ncat",
  "xargs", "eval", "exec", "invoke-expression", "iex", "timeout", "forfiles", "pcalua", "find", "findstr", "where", "cmstp", "control", "mmc", "hh", "infdefaultinstall", "presentationhost", "syncappvpublishingserver", "odbcconf", "ieexec", "dfsvc", "msxsl", "atbroker", "ftp", "scriptrunner",
  "vim", "vi", "nvim", "gvim", "emacs", "nano", "less", "more", "man", "watch", "psql", "mysql", "sqlite3", "sqlcmd", "mongo", "mongosh", "redis-cli", "gdb", "lldb", "windbg", "cdb", "ntsd", "make", "nmake", "cmake", "ninja", "docker", "podman", "kubectl", "helm", "terraform", "ansible", "code", "cursor",
]);

/**
 * The program app_launch would start, when one answer may cover it: a program file found where it
 * is installed, not a script or a shortcut, not one that runs what it is given, and not one in the
 * agent's project or the temporary folder, where an agent could have put it. Bound to the file itself.
 */
export function appScope(caller: Pick<Caller, "cwd" | "roots">, path: string | undefined): Scope | undefined {
  if (!path || !isAbsolute(path)) return undefined;
  const real = realPath(path);
  if (!real || !existsSync(real) || /^[\\/]{2}/.test(real)) return undefined;
  if (extname(real).toLowerCase() !== ".exe") return undefined;
  const name = basename(real, extname(real)).toLowerCase();
  if (OPEN_ENDED.has(name)) return undefined;
  const temp = [process.env.TEMP, process.env.TMP, join(home(), "Downloads")].filter((one): one is string => Boolean(one)).map((one) => realPath(one) ?? one);
  if ([...projectRoots(caller), ...temp].some((root) => within(real, root))) return undefined;
  return { kind: "program", value: `app|${real.toLowerCase()}`, label: `for starting ${short(name, 28)}` };
}

/** Facts with only a place. */
export const placed = (scope: Scope | undefined): CallFacts | undefined => (scope ? { scope } : undefined);

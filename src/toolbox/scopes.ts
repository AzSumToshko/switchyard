// The places a standing answer can be given for (tooldef.ts, Scope), worked out from a call's
// arguments: the site a request goes to, the folder a file is in, the program a command starts.
// Each answers undefined when the call has no one place, and the user is then asked about the call alone.
//
// A standing answer is only as narrow as the place it is bound to. So a place is the thing itself,
// never a name that something else could also answer to: a program is the file Windows would start
// (found on PATH, never in the folder the command runs in), with the shell and the host it runs
// under; a folder is where it really is on disk, junctions followed.
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, parse, resolve } from "node:path";
import { remotePath } from "../gitops";
import { emptyDrive, reachesNetwork } from "../ide/netlink";
import type { Caller } from "./outputs";
import type { CallFacts, ProgramRun, Scope } from "./tooldef";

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

// A path on another computer (or not on a drive here at all) is never looked at before the user is
// asked: looking connects to that computer with the user's Windows sign-in. The check lives beside
// canonical(), which every "is this inside the project" answer goes through.
export { remotePath };

/**
 * A path as it is on disk: the deepest part that exists is read with its junctions and links
 * followed (and Windows' short names made long), the rest put back on. Undefined for a path that
 * cannot be read that way, and for one that leads to another computer, a link or junction on the
 * way to a share included: following it would make Windows sign in there (reachesNetwork reads
 * each link without following it).
 */
export function realPath(path: string): string | undefined {
  if (remotePath(path) || reachesNetwork(path)) return undefined;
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

/**
 * File types that are only looked at when Windows opens them with the program it has for them:
 * text, pictures, PDFs, sound and video. Everything else may run, or point at what runs (a .bat, a
 * shortcut, an .hta, a .js for Windows Script Host, a document with macros, a page), and is asked
 * about every time it is handed to that program.
 */
export const VIEWABLE = new Set([
  ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml", ".diff", ".patch",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".avif",
  ".pdf", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".mov",
]);

/** What an editor opens as text, as well: source files, which it shows and never runs. Not a workspace or project file, which it would open as one. */
const EDITABLE = new Set([
  ...VIEWABLE, ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss", ".less", ".html", ".htm", ".svg", ".vue", ".svelte", ".astro",
  ".py", ".rs", ".go", ".java", ".kt", ".kts", ".scala", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".fs", ".rb", ".php", ".swift", ".dart", ".lua", ".sql", ".graphql", ".proto",
  ".sh", ".bash", ".ini", ".cfg", ".conf", ".env", ".lock", ".dockerfile", ".gradle", ".csproj", ".props", ".targets",
]);

/** What open_for_user may be allowed for in one answer, and whether it is asked about every time (CallFacts.always). */
export function openFacts(caller: Pick<Caller, "cwd" | "roots">, args: Record<string, unknown>): CallFacts | undefined {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  if (/^https?:\/\//i.test(target)) return placed(siteScope(target));
  const always: CallFacts = { always: true, about: "This opens a file that may run, or that could not be told, so it is asked about every time." };
  if (!target || (/^[a-z][\w+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target))) return always;
  const base = caller.cwd ?? caller.roots[0];
  if (remotePath(target)) return always;
  const full = isAbsolute(target) ? resolve(target) : base ? resolve(join(base, target)) : undefined;
  const real = full && !remotePath(full) ? realPath(full) : undefined;
  if (!full || !real || !existsSync(real)) return always;
  const isDir = statSync(real).isDirectory();
  const how = args.with;
  // Shown in the file manager: a folder, or a file picked out in its folder. Nothing is opened.
  const shown = how === "folder" || (isDir && how !== "editor");
  if (!shown) {
    // A folder opened in an editor is opened as a workspace, with its tasks and settings.
    if (isDir) return always;
    // By the name it was given and by what it is: a link named a.txt that leads to a .bat is a .bat.
    const types = new Set([extname(full).toLowerCase(), extname(real).toLowerCase()]);
    // An editor shows a file without a type (Makefile) as text; the program Windows has for it is asked for.
    const handed = how === "default" || how === "browser";
    if ([...types].some((type) => (handed ? !VIEWABLE.has(type) : type !== "" && !EDITABLE.has(type)))) return always;
  }
  return placed(folderScope(caller, target));
}

/** Only the place, for callers that want no more. */
export const openScope = (caller: Pick<Caller, "cwd" | "roots">, args: Record<string, unknown>): Scope | undefined => openFacts(caller, args)?.scope;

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
  /** WSL: the distribution, the user it runs as, and what the distribution said about both (wslProgramFacts). */
  wsl?: { distro?: unknown; user?: unknown; found?: WslFound };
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
    // A folder on a drive letter Windows says nothing is behind (a USB stick taken out, a tool's
    // leftover entry) holds no program: it is passed over, as Windows passes over it. A share mapped
    // to a letter is not this, and still ends the look below.
    if (/^[A-Za-z]:/.test(folder) && emptyDrive(folder[0]!)) continue;
    // A PATH folder, or a file in it, that leads to a share is not looked into; which program the
    // name starts can then not be told. Each file is read as a link first, and followed only when it
    // stays here.
    if (reachesNetwork(folder)) return undefined;
    for (const candidate of hasExt ? [name] : exts.map((ext) => name + ext)) {
      const full = join(folder, candidate);
      if (linkAway(full)) return undefined;
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/**
 * Whether a file in a folder already known to stay here is a link that leads to another computer,
 * read without following it. One that cannot be read at all, for a reason other than not being
 * there, counts as leading away.
 */
function linkAway(file: string): boolean {
  try {
    return Boolean(lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) && reachesNetwork(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** Whether a folder holds a program of that name that cmd.exe would start before the one on PATH. */
function shadowedIn(folder: string, name: string, finder: Finder): boolean {
  const exts = (finder.pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((one) => one.trim()).filter(Boolean);
  // One that leads to a share is not followed, and counts: what it is cannot be told.
  return [name, ...exts.map((ext) => name + ext), ...[".ps1", ".exe", ".cmd", ".bat", ".com"].map((ext) => name + ext)].some((one) => linkAway(join(folder, one)) || existsSync(join(folder, one)));
}

/**
 * What one command of a program may be given for one answer to cover it. Every option is a whole
 * word as listed here: nothing glued to it ("-Ocalc", "-pmod"), nothing after "=" (no word has one).
 */
interface Form {
  /** Options that stand alone. "--" ends the options, where it is listed. */
  flags?: string;
  /** Options that take the next word as their value, which is then a plain name or number. */
  takes?: string;
  /** Options that are a dash and a number ("-5" for git log). */
  counted?: boolean;
  /**
   * What the words without a dash may be: nothing; paths and names inside the project; the name of a
   * script of the project's (one); a git remote or branch; Go packages of the project ("./...").
   */
  words: "none" | "plain" | "script" | "remote" | "package";
  /** At most this many such words. */
  max?: number;
}

interface Grammar {
  /** Options the program may be given before its command. */
  before?: string;
  /** Its commands, each with what it may be given. */
  commands?: Record<string, Form>;
  /** What it may be given without a command (a test runner run as it is). */
  bare?: Form;
}

const sets = new Map<string, Set<string>>();
const setOf = (text = "") => {
  let made = sets.get(text);
  if (!made) sets.set(text, (made = new Set(text.split(/\s+/).filter(Boolean))));
  return made;
};

const none: Form = { words: "none" };
const script: Form = { words: "script", max: 1 };
const PYTEST: Form = { flags: "-x --exitfirst -q --quiet -v -vv --verbose -s --lf --last-failed --ff --failed-first --co --collect-only -l --showlocals --no-header", takes: "-k -m --maxfail --tb --durations", words: "plain" };
const CARGO = "--release -r --all-targets --workspace --all --lib --bins --tests --examples -q --quiet -v --verbose --locked --offline --frozen --all-features --no-default-features";
const GO: Form = { flags: "-v -race -short -cover -failfast -json", takes: "-count -run", words: "package" };
const DOTNET: Form = { flags: "--no-restore --no-build --nologo", takes: "-c --configuration -v --verbosity", words: "plain", max: 1 };

/**
 * The programs one answer may cover, and exactly what each may be given: the everyday commands of a
 * project, which run the project's own code and nothing named on the line. A line that does not fit
 * is asked about call by call, as is every other program. Left out on purpose: installing (it runs
 * what it fetches), anything that names a program, a module, a settings file or a folder outside
 * the project to use (-c, -x, -O, -u, --config, --upload-pack, --exec, -p, -o, -Z, --rootdir,
 * -toolexec, -vettool, properties and loggers of MSBuild, --require, --reporter), and anything that
 * opens a port (--inspect, --api, --ui, --host).
 */
const GRAMMARS: Record<string, Grammar> = {
  git: {
    before: "--no-pager",
    commands: {
      status: { flags: "-s --short -b --branch --porcelain --long -v --verbose --", words: "plain" },
      diff: { flags: "--stat --cached --staged --name-only --name-status --shortstat --numstat --summary -w --ignore-all-space -b --check --no-color --patience --histogram --minimal -R --no-ext-diff --no-textconv --", words: "plain" },
      log: { flags: "--oneline -p --patch --stat --graph --decorate --all --reverse --no-merges --merges --first-parent --name-only --name-status --shortstat --no-ext-diff --no-textconv --", takes: "-n --max-count", counted: true, words: "plain" },
      show: { flags: "--stat --name-only --name-status -p --patch --oneline --no-patch -s --shortstat --no-ext-diff --no-textconv --", words: "plain" },
      branch: { flags: "-a --all -r --remotes -v -vv --verbose --list --show-current --merged --no-merged -d --delete -m --move", words: "plain" },
      fetch: { flags: "--all --prune -p --tags --no-tags -q --quiet -v --verbose --dry-run", words: "remote", max: 2 },
      pull: { flags: "--rebase --no-rebase --ff-only --ff --no-ff -q --quiet -v --verbose --prune --autostash --no-autostash", words: "remote", max: 2 },
      add: { flags: "-A --all -v --verbose -n --dry-run -N --intent-to-add --", words: "plain" },
      commit: { flags: "-a --all --amend --no-edit --allow-empty -q --quiet -v --verbose -s --signoff", takes: "-m --message", words: "none" },
      switch: { flags: "--create --detach --discard-changes -q --quiet", words: "plain", max: 1 },
      checkout: { flags: "-b -q --quiet --detach --", words: "plain" },
      stash: { flags: "-q --quiet --include-untracked --keep-index -k --index -p --patch --stat", takes: "-m --message", words: "plain", max: 2 },
    },
  },
  npm: { commands: { test: none, t: none, start: none, run: script, "run-script": script } },
  pnpm: { commands: { test: none, t: none, start: none, run: script } },
  yarn: { commands: { test: none, start: none, run: script } },
  bun: { commands: { test: none, run: script } },
  cargo: {
    commands: {
      build: { flags: CARGO, words: "none" }, check: { flags: CARGO, words: "none" }, clippy: { flags: CARGO, words: "none" },
      test: { flags: `${CARGO} --no-run --no-fail-fast --doc`, words: "plain", max: 1 }, fmt: { flags: "--all --check -q --quiet -v --verbose", words: "none" },
    },
  },
  go: { commands: { build: GO, test: GO, vet: GO } },
  dotnet: { commands: { build: DOTNET, test: DOTNET } },
  pytest: { bare: PYTEST },
  tsc: { bare: { flags: "--noEmit --pretty -b --build --listFiles -w --watch", takes: "-p --project", words: "plain" } },
  eslint: { bare: { flags: "--fix --fix-dry-run --quiet --cache --no-cache --report-unused-disable-directives", takes: "--max-warnings --ext", words: "plain" } },
  prettier: { bare: { flags: "--check --write -l --list-different --no-color", words: "plain" } },
  vitest: { bare: { flags: "--run --coverage --passWithNoTests --silent --watch", words: "plain" }, commands: { run: { flags: "--coverage --passWithNoTests --silent", words: "plain" } } },
  jest: { bare: { flags: "--ci --coverage --runInBand -i --silent --passWithNoTests --bail --verbose --watch --watchAll --onlyChanged", words: "plain" } },
};
/** Interpreters pytest may be run with as a module, and only that module: "python -m pytest". */
const PYTHONS = setOf("python python3");

/** The characters a line may hold at all: no quotes, escapes, variables, globs, operators, "=", "@", "~" or ",". */
const PLAIN_LINE = /^[A-Za-z0-9 _./:+-]+$/;
/** A value of an option: a name or a number; never "." or "..", which name folders (tsc -p .., dotnet -c ..). */
const VALUE = /^(?!\.+$)[\w.-]{1,80}$/;

/** Whether a word without a dash is what the command takes there. */
function wordFits(word: string, kind: Form["words"]): boolean {
  if (word.length > 200) return false;
  // A folder above: the project ends where it ends. "..." is Go's "and everything below".
  if (/(^|\/)\.\.(\/|$)/.test(word)) return false;
  switch (kind) {
    case "none": return false;
    // A path or a name inside the project: no drive, no root, no address.
    case "plain": return /^[\w.][\w./+-]*$/.test(word);
    case "script": return /^[A-Za-z0-9_][\w:-]{0,79}$/.test(word);
    // A remote or a branch by name: never a path, an address or an "ext::" command.
    case "remote": return /^[A-Za-z0-9_][\w.-]{0,99}$/.test(word);
    case "package": return /^\.(\/[\w.-]+)*(\/\.\.\.)?$/.test(word);
  }
}

/** Whether the words after a program's command are what its form allows, each of them. */
function fits(args: string[], form: Form): boolean {
  const flags = setOf(form.flags);
  const takes = setOf(form.takes);
  let words = 0;
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!ended && word.startsWith("-")) {
      if (word === "--") {
        if (!flags.has("--")) return false;
        ended = true;
      } else if (takes.has(word)) {
        const value = args[++i];
        if (value === undefined || !VALUE.test(value) || value.startsWith("-")) return false;
      } else if (!flags.has(word) && !(form.counted && /^-\d{1,4}$/.test(word))) return false;
      continue;
    }
    if (word.startsWith("-") || !wordFits(word, form.words)) return false;
    if (++words > (form.max ?? 50)) return false;
  }
  return true;
}

/** What a line asks of a program that an answer may cover: its name, what follows it, and how it is shown. */
interface Shape {
  /** The program's name as written ("npm", "git.exe"). */
  first: string;
  /** Its name without an extension, in lower case. */
  name: string;
  args: string[];
  /** "git", "python -m pytest". */
  label: string;
}

/** The line, when it is one of the forms above and nothing else. */
export function commandShape(command: unknown): Shape | undefined {
  if (typeof command !== "string") return undefined;
  const text = command.trim();
  if (!text || text.length > 1000 || !PLAIN_LINE.test(text)) return undefined;
  const [first, ...args] = text.split(/ +/);
  // A bare name only: a path names a file anyone may have put there.
  if (!/^[A-Za-z][\w.+-]{0,39}$/.test(first!)) return undefined;
  const ext = extname(first!).toLowerCase();
  if (ext && ![".exe", ".cmd", ".bat", ".com"].includes(ext)) return undefined;
  const name = (ext ? first!.slice(0, -ext.length) : first!).toLowerCase();
  if (PYTHONS.has(name)) {
    if (args[0] !== "-m" || args[1] !== "pytest" || !fits(args.slice(2), PYTEST)) return undefined;
    return { first: first!, name, args, label: `${name} -m pytest` };
  }
  const grammar = Object.hasOwn(GRAMMARS, name) ? GRAMMARS[name]! : undefined;
  if (!grammar) return undefined;
  const before = setOf(grammar.before);
  let at = 0;
  while (at < args.length && before.has(args[at]!)) at++;
  const command_ = args[at];
  const form = command_ !== undefined && grammar.commands && Object.hasOwn(grammar.commands, command_) ? grammar.commands[command_]! : undefined;
  if (form) {
    if (!fits(args.slice(at + 1), form)) return undefined;
  } else if (!grammar.bare || at > 0 || !fits(args, grammar.bare)) return undefined;
  return { first: first!, name, args, label: name };
}

/** The project folders a caller works in, as they are on disk. */
function projectRoots(caller: Pick<Caller, "cwd" | "roots">): string[] {
  return [...new Set([caller.cwd, ...caller.roots].filter((one): one is string => typeof one === "string" && isAbsolute(one)).map((one) => realPath(one)).filter((one): one is string => Boolean(one)))];
}

const hasEntries = (value: unknown) => Boolean(value) && typeof value === "object" && Object.keys(value as object).length > 0;

/** The folder a command runs in and the project it is in, as they are on disk; undefined when it is not inside one of the caller's. */
function placeOf(caller: Pick<Caller, "cwd" | "roots">, given: unknown): { cwd: string; root: string } | undefined {
  const roots = projectRoots(caller);
  const base = caller.cwd ?? caller.roots[0];
  const folder = typeof given === "string" && given.trim() ? given.trim() : undefined;
  if (!roots.length || (!base && !(folder && isAbsolute(folder)))) return undefined;
  const cwd = realPath(folder ? (isAbsolute(folder) ? resolve(folder) : resolve(base!, folder)) : resolve(base!));
  if (!cwd) return undefined;
  // The deepest project that holds it: an answer is for this project, not every one the caller works in.
  const root = roots.filter((one) => within(cwd, one)).sort((a, b) => b.length - a.length)[0];
  return root ? { cwd, root } : undefined;
}

/**
 * A word on the line that names something on disk names it inside the project, junctions followed:
 * every word without a dash, the values of options included (tsc -p takes a folder), and "." and
 * ".." as much as any other. A colon past a drive's names a stream of a file on Windows, which
 * remotePath refuses to look at, and in a word it is mostly a script's name (`test:unit`): such a
 * word is judged by the file before the colon.
 */
function staysInside(args: string[], cwd: string, root: string): boolean {
  const named = (word: string) => {
    const full = resolve(cwd, word.replace(/\/\.\.\.$/, ""));
    const colon = process.platform === "win32" ? full.indexOf(":", 2) : -1;
    return colon === -1 ? full : full.slice(0, colon);
  };
  return args.every((word) => word.startsWith("-") || ((real) => real !== undefined && within(real, root))(realPath(named(word))));
}

/** A program file a shell can be handed in quotes: letters, digits, spaces and plain punctuation, nothing a shell reads. */
const SAFE_FILE = /^[A-Za-z]:\\[\p{L}\p{N}_ .+\\-]+$/u;

/** The shells a program answer is given for: what they do with a line of these characters is known. */
const SHELLS = setOf("cmd powershell pwsh");

/**
 * The program a command line starts, when that is all it does and it is one of the everyday forms a
 * project is worked with (GRAMMARS): one command, with only the options listed there, nothing a
 * shell reads, no variables set for it, nothing outside the project. It runs in the caller's
 * project and is found on PATH; one of that name where it runs, or a PATH folder inside the project,
 * could be the agent's own, so then there is none. An answer is bound to the file found, the shell,
 * the project and the host, and the tool starts that file by its full path (Bind.program).
 */
export function programFacts(caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, finder: Finder = {}): CallFacts | undefined {
  if (hasEntries(call.env) || hasEntries(call.secret_env)) return undefined;
  if (call.host !== undefined && call.host !== null && call.host !== "") return undefined;
  const shape = commandShape(call.command);
  if (!shape) return undefined;
  if (call.wsl) return wslFacts(caller, call, shape);
  const shell = (call.shell ?? "cmd").toLowerCase();
  if (!SHELLS.has(shell)) return undefined;
  const place = placeOf(caller, call.cwd);
  if (!place || !staysInside(shape.args, place.cwd, place.root)) return undefined;
  const program = findProgram(shape.first, finder);
  if (!program) return undefined;
  const real = realPath(program) ?? program;
  if (!SAFE_FILE.test(real)) return undefined;
  // Found in a project (a PATH folder inside it), or with one of that name where it runs: either could be the agent's own.
  if (projectRoots(caller).some((root) => within(real, root)) || within(real, place.root) || shadowedIn(place.cwd, shape.first, finder) || shadowedIn(place.cwd, shape.name, finder)) return undefined;
  const value = `${real.toLowerCase()}|${shell}|${place.root.toLowerCase()}${PYTHONS.has(shape.name) ? "|-m pytest" : ""}`;
  return {
    scope: { kind: "program", value, label: `for ${short(shape.label, 30)} commands` },
    about: `"Allow for ${shape.label} commands" would hold for ${real}, run by ${shell} in ${place.root}, for its everyday commands with nothing set or run beside them.`,
    bind: { program: { path: real, args: shape.args } },
  };
}

/** What WSL said about a distribution: the user a command runs as there, and the file a program's name finds. */
export interface WslFound {
  uid: number;
  user: string;
  /** The program's path in the distribution, as a shell without the login profile finds it. */
  program?: string;
}

/**
 * The same in WSL, with what the distribution itself said (WslFound): never as root, by name or by
 * number; bound to the distribution, the user, the program's file there and the project. A Windows
 * folder of the project is where it runs; the default distribution, which may change, has no answer.
 */
function wslFacts(caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, shape: Shape): CallFacts | undefined {
  const { distro, user, found } = call.wsl!;
  if (typeof distro !== "string" || !/^[A-Za-z0-9][\w.-]{0,63}$/.test(distro) || /^docker-desktop/i.test(distro)) return undefined;
  if (user !== undefined && user !== null && user !== "" && (typeof user !== "string" || !/^[a-z_][\w-]{0,31}$/i.test(user) || user === "root")) return undefined;
  if (!found || found.uid === 0 || !Number.isInteger(found.uid) || found.user === "root" || !/^[a-z_][\w-]{0,31}$/i.test(found.user)) return undefined;
  // A program in Linux's own folders or the user's there; never one on a Windows drive, which may be the project.
  const program = found.program;
  if (!program || !/^\/[\w.+/-]+$/.test(program) || /^\/mnt\//.test(program) || /(^|\/)\.\.?(\/|$)/.test(program)) return undefined;
  if (shape.first !== shape.name) return undefined; // "git.exe" is Windows' git
  if (typeof call.cwd !== "string" || !/^[a-z]:[\\/]/i.test(call.cwd.trim())) return undefined;
  const place = placeOf(caller, call.cwd);
  if (!place || !staysInside(shape.args, place.cwd, place.root)) return undefined;
  const name = distro.toLowerCase();
  const value = `wsl|${name}|${found.user}|${program}|${place.root.toLowerCase()}|${shape.label}`;
  return {
    scope: { kind: "program", value, label: `for ${short(shape.label, 30)} commands` },
    about: `"Allow for ${shape.label} commands" would hold for ${program} in WSL (${distro}, as ${found.user}), run in ${place.root} without a shell or the login profile.`,
    bind: { program: { path: program, args: shape.args, user: found.user } },
  };
}

/**
 * programFacts for a command in WSL, after asking the distribution who the command runs as and
 * which file its program's name finds there (`probe`, cached by the caller of it).
 */
export async function wslProgramFacts(caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, probe: (distro: string, user: string | undefined, name: string) => Promise<WslFound | undefined>): Promise<CallFacts | undefined> {
  const shape = commandShape(call.command);
  const distro = call.wsl?.distro;
  const user = typeof call.wsl?.user === "string" && call.wsl.user.trim() ? call.wsl.user.trim() : undefined;
  if (!shape || typeof distro !== "string" || hasEntries(call.env) || hasEntries(call.secret_env)) return undefined;
  // Nothing is asked of WSL for a call that could have no answer anyway.
  if (!wslFacts(caller, { ...call, wsl: { distro, user, found: { uid: 1000, user: "x", program: "/usr/bin/x" } } }, shape)) return undefined;
  const found = await probe(distro, user, shape.name).catch(() => undefined);
  return found ? programFacts(caller, { ...call, wsl: { distro, user, found } }) : undefined;
}

/** Only the place of a command, for callers that want no more. */
export const programScope = (caller: Pick<Caller, "cwd" | "roots">, call: CommandCall, finder?: Finder): Scope | undefined => programFacts(caller, call, finder)?.scope;

/**
 * The line a tool starts a bound program with (Bind.program): its file in quotes, then the words
 * that were checked. Only the shells programFacts gives an answer for.
 */
export function programLine(run: ProgramRun, shell: string): string {
  if (!SAFE_FILE.test(run.path) || !run.args.every((word) => /^[A-Za-z0-9_./:+-]+$/.test(word))) throw new Error("not a program line");
  const rest = run.args.length ? ` ${run.args.join(" ")}` : "";
  return shell === "powershell" || shell === "pwsh" ? `& '${run.path}'${rest}` : `"${run.path}"${rest}`;
}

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

/**
 * app_launch's facts: a standing answer is for one program file, and the call that it covers starts
 * that file itself (its real path), with no arguments, never the shortcut or name it was found by.
 */
export function appFacts(caller: Pick<Caller, "cwd" | "roots">, path: string | undefined): CallFacts | undefined {
  const scope = appScope(caller, path);
  const real = scope && path ? realPath(path) : undefined;
  return scope && real ? { scope, bind: { program: { path: real, args: [] } } } : undefined;
}

/** Facts with only a place. */
export const placed = (scope: Scope | undefined): CallFacts | undefined => (scope ? { scope } : undefined);

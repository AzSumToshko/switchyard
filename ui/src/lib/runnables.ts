// What a project folder offers to run, worked out from the files at its top: the scripts of
// package.json, cargo's usual commands, a Makefile's targets, go's commands, pytest. Zed calls
// these tasks. Each one is a line that gets typed into the user's shell, so one rule holds here:
// a line is a fixed text, with at most one name from a file at its end, and that name only when
// it is made of letters, digits and : . _ - and nothing else. A script's own text, a path, or
// anything else a file says never reaches the line. Nothing here touches the page or the disk,
// so it can be tested on its own (tests/runnables.test.ts).

export interface Runnable {
  /** What it is called in the list and on its terminal's tab. */
  label: string;
  /** The line typed into the shell. */
  command: string;
  /** Shown beside the label and never run: a script's own text, or the file the entry comes from. */
  detail: string;
  /** The folder the shell is opened in. */
  folder: string;
}

/**
 * A name from a file that may stand on a command line as it is: a shell reads these characters as
 * plain text and nothing else. It cannot start with a minus, which a program would read as an option.
 */
export const plainName = (name: unknown): name is string => typeof name === "string" && name.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(name);
/**
 * The same rule for a whole line, checked once more where it is typed (runInTerminal): plain
 * words with single spaces between them, so nothing in it is more to a shell than a word.
 */
export const plainLine = (line: unknown): line is string => typeof line === "string" && line.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9:._/-]*( [A-Za-z0-9.][A-Za-z0-9:._/-]*)*$/.test(line);

// The lock file a package manager leaves says which one the folder is installed with.
const LOCKS: [string, string][] = [["bun.lock", "bun"], ["bun.lockb", "bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"]];
const MAKEFILES = ["gnumakefile", "makefile"];
const READ = new Set(["package.json", "pyproject.toml", ...MAKEFILES]);
const THERE = new Set(["cargo.toml", "go.mod", "pytest.ini", ...LOCKS.map(([file]) => file)]);

/**
 * Whether a file at the top of a folder says something about what can be run there: "text" when
 * it has to be read for that, "there" when its being there is enough, null for any other file.
 */
export const runFile = (name: string): "text" | "there" | null => (READ.has(name.toLowerCase()) ? "text" : THERE.has(name.toLowerCase()) ? "there" : null);
export const isLockFile = (name: string): boolean => LOCKS.some(([file]) => file === name.toLowerCase());

/** The package manager a folder with these files is installed with: the one whose lock file is there, npm when none is. */
export function packageManager(names: string[]): string {
  const have = new Set(names.map((name) => name.toLowerCase()));
  return LOCKS.find(([file]) => have.has(file))?.[1] ?? "npm";
}

/** The targets of a Makefile that have plain names: no patterns ("%.o"), none of make's own (".PHONY"), none made of variables. */
export function makeTargets(text: string): string[] {
  const found: string[] = [];
  // A line that ends in a backslash goes on in the next one.
  for (const line of text.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    // A rule starts at the margin with its targets and a colon. A recipe starts with a tab, and
    // "NAME := value", "NAME ::= value" and "NAME = a:b" set a variable.
    const rule = /^([^\s#:=][^#:=]*?)\s*:{1,2}(?![:=])/.exec(line);
    if (!rule) continue;
    for (const name of rule[1]!.split(/\s+/)) if (plainName(name) && !found.includes(name)) found.push(name);
  }
  return found;
}

const FIXED: [file: string, lines: string[]][] = [
  ["cargo.toml", ["cargo check", "cargo build", "cargo test", "cargo run", "cargo clippy"]],
  ["go.mod", ["go build ./...", "go test ./...", "go vet ./..."]],
];

/**
 * What can be run in a folder. `files` holds the files at its top by name: the text of the ones
 * runFile() calls "text", and anything (an empty text will do) for the ones it calls "there".
 */
export function runnablesOf(folder: string, files: Record<string, string>): Runnable[] {
  // Names are compared in lower case, as Windows does; the name shown is the file's own.
  const named = new Map(Object.keys(files).map((name) => [name.toLowerCase(), name]));
  const textOf = (file: string): string | undefined => (named.has(file) ? files[named.get(file)!] : undefined);
  const out: Runnable[] = [];

  const manifest = textOf("package.json");
  if (manifest !== undefined) {
    let scripts: unknown;
    try { scripts = (JSON.parse(manifest) as { scripts?: unknown } | null)?.scripts; } catch { /* not JSON: it has no scripts to offer */ }
    const manager = packageManager([...named.keys()]);
    if (scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
      for (const [name, body] of Object.entries(scripts)) {
        if (!plainName(name) || typeof body !== "string") continue;
        out.push({ label: name, command: `${manager} run ${name}`, detail: body.split(/\s+/).join(" ").trim().slice(0, 200), folder });
      }
    }
  }

  for (const [file, lines] of FIXED) {
    if (!named.has(file)) continue;
    for (const line of lines) out.push({ label: line, command: line, detail: named.get(file)!, folder });
  }

  // Make itself looks for GNUmakefile first.
  const makefile = MAKEFILES.find((file) => named.has(file));
  if (makefile) {
    for (const target of makeTargets(textOf(makefile) ?? "")) out.push({ label: `make ${target}`, command: `make ${target}`, detail: named.get(makefile)!, folder });
  }

  // pytest.ini is pytest's own file; pyproject.toml counts only when it has pytest's table.
  const pytest = named.has("pytest.ini") ? "pytest.ini" : /^\s*\[tool\.pytest[.\]]/m.test(textOf("pyproject.toml") ?? "") ? "pyproject.toml" : null;
  if (pytest) out.push({ label: "pytest", command: "pytest", detail: named.get(pytest)!, folder });

  return out;
}

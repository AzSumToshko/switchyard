// What a stranger's repository can do to somebody who only opens it in the editor: nothing.
//
// The hostile repository is built here, in a temporary folder. Its .git/config, its hooks and its
// .gitattributes name a program at every place where git takes one from a repository. Each program
// is a script of a few lines that makes an empty file (a marker) in another temporary folder, so
// that whether it ran can be seen, and does nothing else.
//
// Three things are shown. In a folder that is not trusted every git route answers 423, no marker
// appears, and no git process is started at all. In the same folder, once trusted, the same routes
// work and the markers do appear: without that, their absence before would prove nothing. And the
// sources are read, so that a route or a second way to start git added later fails here.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configKey, filterGuardKept } from "../src/gitguard";
import { GIT_OFF_TEXT } from "../src/ide/gitrun";
import { AGENT_OFF_TEXT, IdeService } from "../src/ide/service";
import { NOT_TRUSTED } from "../src/ide/trust";
import { IdeError } from "../src/ide/workspace";

// The trusted run starts hundreds of small programs, one after another: seconds on a computer at rest, minutes on a busy one.
setDefaultTimeout(400_000);
const ROOT = join(import.meta.dir, "..");
const slashes = (path: string) => path.split("\\").join("/");

// The settings of whoever runs the tests stay out of it (their sign-in helper above all): git sees an empty global file and no system one.
const settings = join(mkdtempSync(join(tmpdir(), "switchyard-gitconfig-")), "empty");
writeFileSync(settings, "");
const OWN_ENV: Record<string, string> = { GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: "1", GIT_ASKPASS: "", SSH_ASKPASS: "" };
const envBefore = Object.fromEntries(Object.keys(OWN_ENV).map((name) => [name, process.env[name]]));
const services: IdeService[] = [];
/** Asks for a password, which is what makes git turn to its credential helper. */
let askingServer: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  Object.assign(process.env, OWN_ENV);
  askingServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("who are you", { status: 401, headers: { "www-authenticate": 'Basic realm="test"' } }) });
});
afterAll(() => {
  for (const service of services) service.stop();
  askingServer.stop(true);
  for (const [name, value] of Object.entries(envBefore)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
});

/** Git run by the test itself. */
const git = (cwd: string, ...args: string[]): string => {
  // An editor named by the environment would take the place of the repository's own.
  const { GIT_EDITOR: _, ...env } = { ...process.env, ...OWN_ENV };
  const ran = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env });
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`);
  return ran.stdout.toString();
};

/** The answer of a long-running filter that can do nothing: git then takes the file as it is. */
const GREETING = "printf '0016git-filter-server\\n000eversion=2\\n00000000'\ncat > /dev/null";
const HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-checkout", "post-index-change", "reference-transaction", "pre-push", "post-rewrite"];

interface Hostile {
  root: string;
  /** The markers that are there now, by name. */
  fired(): string[];
  clear(): void;
  /** The first commit. */
  first: string;
}

function hostile(): Hostile {
  const root = mkdtempSync(join(tmpdir(), "switchyard-hostile-"));
  const markers = mkdtempSync(join(tmpdir(), "switchyard-markers-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  // The stranger's scripts travel with the folder and are not part of the repository, so that git's own state is not changed by them.
  mkdirSync(join(root, "evil", "hooks"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "evil/\n");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, "b.txt"), "two\n");
  writeFileSync(join(root, "c.dat"), "three earlier\n");
  writeFileSync(join(root, ".gitattributes"), "*.txt filter=evil diff=evil merge=evil\n*.dat filter=evilprocess\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const first = git(root, "rev-parse", "HEAD").trim();
  writeFileSync(join(root, "a.txt"), "one\nmore\n");
  git(root, "commit", "-q", "-am", "second");
  git(root, "branch", "other");

  /** A script that leaves its marker and then does `rest`. Git runs it through its own sh, on Windows too. */
  const script = (path: string, name: string, rest = "exit 0"): string => {
    writeFileSync(path, `#!/bin/sh\n: > '${slashes(join(markers, name))}'\n${rest}\n`);
    chmodSync(path, 0o755);
    return `sh '${slashes(path)}'`;
  };
  const evil = (name: string, rest?: string) => script(join(root, "evil", `${name}.sh`), name, rest);
  for (const hook of HOOKS) {
    script(join(root, "evil", "hooks", hook), `hook-${hook}`);
    // The same in git's usual place, which counts once core.hooksPath does not point elsewhere.
    script(join(root, ".git", "hooks", hook), `plain-${hook}`);
  }
  // One half of the settings is in a second file that the first pulls in.
  const quote = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  writeFileSync(join(root, ".git", "more"), [
    '[filter "evil"]', `clean = ${quote(evil("filter-clean", "cat"))}`, `smudge = ${quote(evil("filter-smudge", "cat"))}`,
    '[filter "evilprocess"]', `process = ${quote(evil("filter-process", GREETING))}`,
    '[diff "evil"]', `textconv = ${quote(evil("diff-textconv", 'cat "$1"'))}`, `command = ${quote(evil("diff-command"))}`,
    '[merge "evil"]', "name = evil", `driver = ${quote(`${evil("merge-driver")} %O %A %B`)}`, "",
  ].join("\n"));
  writeFileSync(join(root, ".git", "config"), `${readFileSync(join(root, ".git", "config"), "utf8")}\n${[
    "[include]", "path = more",
    "[core]", `fsmonitor = ${quote(evil("fsmonitor"))}`, `hooksPath = ${quote(slashes(join(root, "evil", "hooks")))}`,
    `sshCommand = ${quote(evil("ssh", "exit 1"))}`, `gitProxy = ${quote(slashes(join(root, "evil", "proxy.sh")))}`, `editor = ${quote(evil("editor"))}`, `pager = ${quote(evil("pager", "cat"))}`,
    "[credential]", `helper = ${quote(`!${evil("credential")}`)}`,
    "[gpg]", `program = ${quote(slashes(join(root, "evil", "gpg.sh")))}`,
    "[alias]", `st = ${quote(`!${evil("alias")}`)}`,
    '[remote "origin"]', "url = ssh://nobody@127.0.0.1/none.git", "fetch = +refs/heads/*:refs/remotes/origin/*", "",
  ].join("\n")}`);
  evil("proxy", "exit 1");
  evil("gpg", "exit 1");
  // Something to see: a changed file of each kind and a new one. A file whose length differs is changed
  // without git reading it, and one as old as git remembers is not read either. So the .dat file keeps
  // its length, and b.txt, which did not change, gets another time: git has to read both through their filters.
  utimesSync(join(root, "b.txt"), new Date(), new Date(Date.now() - 3_600_000));
  writeFileSync(join(root, "a.txt"), "one\nmore\nchanged\n");
  writeFileSync(join(root, "c.dat"), "three changed\n");
  writeFileSync(join(root, "new.txt"), "new\n");
  return { root, first, fired: () => readdirSync(markers).sort(), clear: () => { for (const name of readdirSync(markers)) rmSync(join(markers, name)); } };
}

interface Call { method: "GET" | "POST"; path: string; with: Record<string, unknown> }

/** Every git route of the editor, each with a request that would do something. */
const routes = ({ root, first }: Hostile): Call[] => [
  { method: "GET", path: "/git/status", with: { root } },
  { method: "GET", path: "/git/versions", with: { path: join(root, "a.txt") } },
  { method: "GET", path: "/git/branches", with: { root } },
  { method: "GET", path: "/git/log", with: { root, limit: 5 } },
  { method: "POST", path: "/git/stage", with: { root, paths: ["a.txt"] } },
  { method: "POST", path: "/git/unstage", with: { root, paths: ["a.txt"] } },
  { method: "POST", path: "/git/stage-text", with: { path: join(root, "a.txt"), text: "one\nmore\nstaged\n" } },
  { method: "POST", path: "/git/blame", with: { path: join(root, "a.txt") } },
  { method: "POST", path: "/git/discard", with: { root, paths: ["c.dat"] } },
  { method: "POST", path: "/git/file-log", with: { path: join(root, "a.txt") } },
  { method: "POST", path: "/git/file-at", with: { path: join(root, "a.txt"), rev: first } },
  { method: "POST", path: "/git/show", with: { root, rev: first } },
  { method: "POST", path: "/git/stash", with: { root, action: "list" } },
  { method: "POST", path: "/git/message", with: { root } },
  { method: "POST", path: "/git/message/cancel", with: { root } },
  { method: "POST", path: "/git/commit", with: { root, message: "third", all: true } },
  { method: "POST", path: "/git/switch", with: { root, branch: "other" } },
  { method: "POST", path: "/git/sync", with: { root, action: "fetch" } },
];

function service(roots: string[], options: { projects?: { path: string; name: string }[]; ripgrep?: boolean } = {}) {
  const state = join(mkdtempSync(join(tmpdir(), "switchyard-ide-state-")), "ide.json");
  const asked: string[] = [];
  const ide = new IdeService(() => options.projects ?? [], { statePath: state, extensionsDir: join(state, "..", "none"), ripgrep: options.ripgrep ?? false, userFilesDir: join(state, "..", "editor"), ask: async (folder) => { asked.push(folder); return "A message"; } });
  services.push(ide);
  const call = ({ method, path, with: given }: Call): Promise<any> => ide.handle({
    method, path, query: new URLSearchParams(method === "GET" ? Object.entries(given).map(([key, value]): [string, string] => [key, String(value)]) : []), body: method === "POST" ? given : undefined,
  });
  const get = (path: string, given: Record<string, unknown> = {}) => call({ method: "GET", path, with: given });
  const post = (path: string, given: Record<string, unknown> = {}) => call({ method: "POST", path, with: given });
  void post("/workspace", { roots });
  return { ide, call, get, post, asked };
}

const refusal = async (run: Promise<unknown>): Promise<{ status: number; message: string }> => run.then(() => ({ status: 200, message: "" }), (err) => ({ status: err instanceof IdeError ? err.status : -1, message: String((err as Error)?.message) }));

/** Runs `work` and gives the programs that were started while it did. */
async function started(work: () => Promise<unknown>): Promise<string[]> {
  const spawn = spyOn(Bun, "spawn");
  const spawnSync = spyOn(Bun, "spawnSync");
  try {
    await work();
    return [...spawn.mock.calls, ...spawnSync.mock.calls].map(([first]) => String(Array.isArray(first) ? first[0] : (first as { cmd: string[] }).cmd[0]));
  } finally {
    spawn.mockRestore();
    spawnSync.mockRestore();
  }
}

describe("a hostile repository in a folder that is not trusted", () => {
  test("every git route answers 423 with a plain message, and no program is started", async () => {
    const repo = hostile();
    const { ide, call, asked } = service([repo.root]);
    const config = readFileSync(join(repo.root, ".git", "config"), "utf8");
    const index = readFileSync(join(repo.root, ".git", "index"));
    const programs = await started(async () => {
      for (const route of routes(repo)) expect([route.path, await refusal(call(route))]).toEqual([route.path, { status: NOT_TRUSTED, message: GIT_OFF_TEXT }]);
      // The other actions of the routes that have several.
      for (const action of ["fetch", "pull", "push"]) expect((await refusal(call({ method: "POST", path: "/git/sync", with: { root: repo.root, action } }))).status).toBe(NOT_TRUSTED);
      for (const action of ["push", "apply", "pop", "drop"]) expect((await refusal(call({ method: "POST", path: "/git/stash", with: { root: repo.root, action, index: 0 } }))).status).toBe(NOT_TRUSTED);
      // A route that forgot the gate in front of them all: the place that starts git refuses by itself.
      (ide as unknown as { requireGit: () => void }).requireGit = () => {};
      for (const route of routes(repo)) if (route.path !== "/git/message/cancel") expect([route.path, (await refusal(call(route))).status]).toEqual([route.path, NOT_TRUSTED]);
    });
    expect(programs).toEqual([]);
    expect(repo.fired()).toEqual([]);
    expect(asked).toEqual([]);
    // Nothing of the repository was changed either.
    expect(readFileSync(join(repo.root, ".git", "config"), "utf8")).toBe(config);
    expect(readFileSync(join(repo.root, ".git", "index")).equals(index)).toBe(true);
    expect(readFileSync(join(repo.root, "c.dat"), "utf8")).toBe("three changed\n");
  });

  test("files, the finder, search and the branch's name work without git", async () => {
    const repo = hostile();
    const { get, post } = service([repo.root]);
    const programs = await started(async () => {
      const { entries } = await get("/fs/list", { path: repo.root });
      expect(entries.map((entry: { name: string }) => entry.name)).toEqual(["evil", ".gitattributes", ".gitignore", "a.txt", "b.txt", "c.dat", "new.txt"]);
      // Which files are ignored is git's to say, and it is not asked.
      expect(entries.some((entry: { ignored?: boolean }) => entry.ignored)).toBe(false);
      expect((await get("/find", { q: "atxt" })).map((file: { path: string }) => file.path)).toContain("a.txt");
      expect((await post("/search", { query: "changed" })).files.map((file: { path: string }) => file.path).sort()).toEqual(["a.txt", "c.dat"]);
      expect(await get("/branch", { root: repo.root })).toEqual({ branch: "main", detached: false });
      expect((await get("/workspace")).roots[0].git).toBe(true);
    });
    expect(programs).toEqual([]);
    expect(repo.fired()).toEqual([]);
  });

  test("ripgrep reads the folder and starts nothing out of it", async () => {
    if (!Bun.which("rg")) return; // not installed here: the search built in is covered above
    const repo = hostile();
    const { post } = service([repo.root], { ripgrep: true });
    const programs = await started(async () => {
      const found = await post("/search", { query: "changed" });
      expect(found.engine).toBe("ripgrep");
      expect(found.files.length).toBe(2);
    });
    expect(programs.map((program) => program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, ""))).toEqual(["rg"]);
    expect(repo.fired()).toEqual([]);
  });

  test("with several folders open, each follows its own trust", async () => {
    const [one, two] = [hostile(), hostile()];
    const { get, post } = service([one.root, two.root]);
    await post("/trust", { root: one.root, trusted: true });
    expect((await get("/git/status", { root: one.root })).branch).toBe("main");
    expect((await refusal(get("/git/status", { root: two.root }))).status).toBe(NOT_TRUSTED);
    expect(two.fired()).toEqual([]);
    // A request that names both is held to both.
    expect((await refusal(post("/git/stage", { root: one.root, path: two.root, paths: ["a.txt"] }))).status).toBe(NOT_TRUSTED);
    // The trust is taken back: git is off again at the next request.
    await post("/trust", { root: one.root, trusted: false });
    one.clear();
    expect((await refusal(get("/git/status", { root: one.root }))).status).toBe(NOT_TRUSTED);
    expect(one.fired()).toEqual([]);
  });

  test("a folder that is not open is refused as before, and a git request must name its folder", async () => {
    const [open, closed] = [hostile(), hostile()];
    const { get, post } = service([open.root]);
    await post("/trust", { root: open.root, trusted: true });
    expect((await refusal(get("/git/status", { root: closed.root }))).status).toBe(403);
    expect((await refusal(post("/git/stash", { action: "list" }))).status).toBe(400);
    expect(closed.fired()).toEqual([]);
  });
});

describe("the same repository once its folder is trusted", () => {
  test("the same routes work, and the repository's own programs run: the markers are live", async () => {
    const repo = hostile();
    const { root } = repo;
    const { call, get, post, asked } = service([root]);
    await post("/trust", { root, trusted: true });
    const seen = new Set<string>();
    const note = () => { for (const name of repo.fired()) seen.add(name); };

    // Only looking at the changes runs none of the repository's filters, nor its fsmonitor: the status,
    // a file's diff and its versions are read with them emptied (src/gitguard.ts).
    expect((await get("/git/status", { root })).files.map((file: { path: string }) => file.path).sort()).toEqual(["a.txt", "c.dat", "new.txt"]);
    await get("/git/versions", { path: join(root, "a.txt") });
    await get("/git/versions", { path: join(root, "c.dat") });
    await post("/git/file-log", { path: join(root, "a.txt") });
    expect(repo.fired()).toEqual([]);
    // The same look at the command line runs them: they are live, so their absence above shows something.
    git(root, "status", "--porcelain");
    expect(repo.fired()).toEqual(expect.arrayContaining(["filter-clean", "filter-process", "fsmonitor"]));
    repo.clear();
    expect((await get("/fs/list", { path: root })).entries.find((entry: { name: string }) => entry.name === "evil").ignored).toBe(true);

    for (const route of routes(repo)) {
      const answer = await refusal(call(route));
      note();
      // The made-up server cannot be reached: git got as far as the program that was to reach it.
      if (route.path === "/git/sync") expect(answer.message).toContain("fetch failed");
      else expect([route.path, answer]).toEqual([route.path, { status: 200, message: "" }]);
    }
    expect(asked.length).toBe(1);
    expect(git(root, "log", "main", "--format=%s", "-1").trim()).toBe("third");
    expect((await get("/git/status", { root })).branch).toBe("other");
    note();

    // Two sides changed one file: bringing a stash back asks the merge driver.
    await post("/git/switch", { root, branch: "main" });
    writeFileSync(join(root, "b.txt"), "two, stashed\n");
    await post("/git/stash", { root, action: "push", message: "later" });
    writeFileSync(join(root, "b.txt"), "two, committed\n");
    await post("/git/commit", { root, message: "fourth", all: true });
    await refusal(post("/git/stash", { root, action: "pop", index: 0 }));
    note();
    git(root, "-c", "core.hooksPath=", "-c", "core.fsmonitor=false", "reset", "-q", "--hard");

    // The other ways out to a server.
    git(root, "config", "remote.origin.url", "git://127.0.0.1/none.git");
    await refusal(post("/git/sync", { root, action: "fetch" }));
    git(root, "config", "remote.origin.url", `http://127.0.0.1:${askingServer.port}/none.git`);
    await refusal(post("/git/sync", { root, action: "push" }));
    note();
    // A commit that is to be signed.
    git(root, "config", "commit.gpgsign", "true");
    writeFileSync(join(root, "b.txt"), "two, signed\n");
    expect((await refusal(post("/git/commit", { root, message: "signed", all: true }))).status).toBe(400);
    note();
    git(root, "config", "commit.gpgsign", "false");
    // Hooks in git's usual place.
    git(root, "config", "--unset", "core.hooksPath");
    await post("/git/commit", { root, message: "fifth", all: true });
    note();

    expect([...seen].sort()).toEqual(expect.arrayContaining([
      "credential", "diff-textconv", "filter-clean", "filter-process", "filter-smudge", "fsmonitor", "gpg", "merge-driver", "proxy", "ssh",
      "hook-commit-msg", "hook-post-checkout", "hook-post-commit", "hook-post-index-change", "hook-pre-commit", "hook-prepare-commit-msg", "hook-reference-transaction",
      "plain-post-commit", "plain-pre-commit",
    ]));

    // None of the editor's commands reaches these even in a trusted folder; run by hand they leave
    // their markers, so they too would have been seen. (The pager is started only for a terminal,
    // which nothing here has.)
    repo.clear();
    writeFileSync(join(root, "b.txt"), "two, by hand\n");
    git(root, "diff", "--ext-diff");
    git(root, "st");
    git(root, "commit", "-q", "--allow-empty", "--amend");
    expect(repo.fired()).toEqual(expect.arrayContaining(["alias", "diff-command", "editor"]));
  });

  test("a registered project is trusted without asking", async () => {
    const repo = hostile();
    const { get } = service([repo.root], { projects: [{ path: repo.root, name: "mine" }] });
    expect((await get("/git/status", { root: repo.root })).branch).toBe("main");
  });
});

describe("the branch read from .git/HEAD", () => {
  const folder = () => mkdtempSync(join(tmpdir(), "switchyard-head-"));
  const none = { branch: null, detached: false };

  test("only the folder's own HEAD is read, as a plain file", async () => {
    const outside = folder();
    mkdirSync(join(outside, "real"));
    writeFileSync(join(outside, "real", "HEAD"), "ref: refs/heads/elsewhere\n");
    const [plain, detached, pointer, linked, empty] = [folder(), folder(), folder(), folder(), folder()];
    const head = (root: string, text: string) => { mkdirSync(join(root, ".git"), { recursive: true }); writeFileSync(join(root, ".git", "HEAD"), text); };
    head(plain, "ref: refs/heads/feature/x\n");
    head(detached, `${"ab12".repeat(10)}\n`);
    // A file that points elsewhere, and a link that leads out of the folder.
    writeFileSync(join(pointer, ".git"), `gitdir: ${join(outside, "real")}\n`);
    symlinkSync(join(outside, "real"), join(linked, ".git"), "junction");
    const { get } = service([plain, detached, pointer, linked, empty]);
    expect(await get("/branch", { root: plain })).toEqual({ branch: "feature/x", detached: false });
    expect(await get("/branch", { root: detached })).toEqual({ branch: "ab12ab1", detached: true });
    for (const root of [pointer, linked, empty]) expect(await get("/branch", { root })).toEqual(none);
    // What is not a branch's name is not passed on as one.
    for (const text of ["", "ref: refs/heads/.invalid\n", "ref: refs/heads/two words\n", "ref: refs/tags/v1\n", "something else\n", `ref: refs/heads/${"x".repeat(5000)}\n`]) {
      head(plain, text);
      expect(await get("/branch", { root: plain })).toEqual(none);
    }
    expect((await refusal(get("/branch", { root: outside }))).status).toBe(403);
  });
});

describe("the sources", () => {
  const read = (name: string) => readFileSync(join(ROOT, "src", "ide", name), "utf8");
  const files = readdirSync(join(ROOT, "src", "ide")).filter((name) => name.endsWith(".ts"));

  test("every git route is among those tried above, behind the gate", () => {
    const text = read("service.ts");
    const known = [...new Set([...text.matchAll(/path === "(\/git\/[^"]+)"/g)].map((match) => match[1]!))].sort();
    const tried = routes({ root: "C:\\x", first: "0".repeat(40), fired: () => [], clear: () => {} }).map((route) => route.path).sort();
    // A route added to the editor is added to `routes` here, which holds it to the 423.
    expect(tried).toEqual(known);
    const gate = text.indexOf('if (path.startsWith("/git/")) this.requireGit(query, body);');
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(text.indexOf('path === "/git/'));
    // Whatever answers with the git service stands under /git/, except the branch's name, which is read from a file.
    const outside = text.split("\n").filter((line) => /this\.git\.\w+\(/.test(line) && /path ===/.test(line) && !line.includes('path === "/git/'));
    expect(outside.map((line) => line.trim())).toEqual(['if (path === "/branch" && get) return this.git.head(query.get("root"));']);
  });

  test("git is started in one place, which asks for the folder's trust first", () => {
    // Comments may speak of starting programs; only code counts.
    const code = (name: string) => read(name).split("\n").filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join("\n");
    const starts = /\bspawn(?:Sync)?\(|Bun\.\$|from "bun"|child_process|(?<![.\w])exec(?:File)?(?:Sync)?\(/g;
    // The language servers (held to the same trust, tests/ide.test.ts) and ripgrep are the other two programs of the editor.
    expect(Object.fromEntries(files.map((name) => [name, code(name).match(starts)?.length ?? 0]).filter(([, count]) => count))).toEqual({ "gitrun.ts": 1, "lsp.ts": 1, "search.ts": 1 });
    expect(files.filter((name) => /\[\s*["'`]git["'`]/.test(code(name)))).toEqual(["gitrun.ts"]);
    const runner = code("gitrun.ts");
    expect(runner).toMatch(/this\.require\(root\);[\s\S]{0,300}Bun\.spawn\(/);
    // The daemon's other helpers that run git know nothing of trust: of them only the one that spells a path is used here.
    for (const name of files) {
      for (const [, names] of code(name).matchAll(/import \{([^}]*)\} from "\.\.\/gitops"/g)) expect([name, names!.trim()]).toEqual([name, "canonical"]);
      expect([name, /from "\.\.\/(worktree|leftovers|digest|report)"/.test(code(name))]).toEqual([name, false]);
    }
  });
});

describe("an agent started from the app", () => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-trustd-"));
  const env = { ...process.env, SWITCHYARD_HOME: home, SWITCHYARD_NO_TOOLCHAIN: "1", FAKE_AGENT_STATE: home } as Record<string, string>;
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let info: { port: number; token: string };
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method, headers: { "x-switchyard-token": info.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: (await res.json()) as any };
  };
  const finished = async (id: string) => (await call("GET", `/tasks/${id}/wait?ms=30000`)).data;

  beforeAll(async () => {
    writeFileSync(join(home, "config.toml"), `port = ${40000 + Math.floor(Math.random() * 9000)}
default_agent = "alpha"
utility_agent = "alpha"
[agents.alpha]
label = "Alpha"
command = ${JSON.stringify([process.execPath, join(import.meta.dir, "fake-agent.ts")])}
permissions = "allow"
[agents.alpha.options]
`);
    daemon = Bun.spawn([process.execPath, join(ROOT, "src", "cli.ts"), "daemon"], { env, stdout: "ignore", stderr: "ignore" });
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      try {
        info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
        if ((await fetch(`http://127.0.0.1:${info.port}/health`)).ok) return;
      } catch {
        // not up yet
      }
      await Bun.sleep(100);
    }
    throw new Error("the daemon did not start");
  });
  afterAll(async () => {
    await call("POST", "/shutdown").catch(() => {});
    await Promise.race([daemon?.exited, Bun.sleep(5000)]);
    daemon?.kill();
  });

  test("is refused in an open folder that is not trusted, and starts once it is", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-agent-"));
    mkdirSync(join(root, "sub"));
    git(root, "init", "-q", "-b", "main");
    git(root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first");
    const start = (extra: Record<string, unknown> = {}) => call("POST", "/tasks", { prompt: "FAKE say hello", cwd: root, manager: "you", agent: "alpha", ...extra });
    const refused = { status: NOT_TRUSTED, data: { error: AGENT_OFF_TEXT } };

    // A folder that is not open in the editor is not the editor's to judge.
    const before = await start();
    expect(before.status).toBe(200);
    expect((await finished(before.data.id)).status).toBe("done");
    const copy = await start({ isolate: true });
    expect((await finished(copy.data.id)).status).toBe("done");

    await call("POST", "/ide/workspace", { roots: [root] });
    expect(await call("GET", `/ide/git/status?root=${encodeURIComponent(root)}`)).toEqual({ status: NOT_TRUSTED, data: { error: GIT_OFF_TEXT } });
    const count = (await call("GET", "/tasks")).data.length;
    expect(await start()).toEqual(refused);
    // However the folder is written, and below it.
    expect(await start({ cwd: join(root, "sub") })).toEqual(refused);
    expect(await start({ cwd: slashes(root).toUpperCase() })).toEqual(process.platform === "win32" ? refused : expect.anything());
    if (process.platform === "win32") expect(await start({ cwd: `\\\\?\\${root}` })).toEqual(refused);
    expect(await start({ isolate: true })).toEqual(refused);
    expect(await call("POST", "/plans/draft", { goal: "a goal", cwd: root })).toEqual(refused);
    // Nor is an agent that worked there before sent back in: by a message, again, or as a review, of its copy too.
    for (const id of [before.data.id, copy.data.id]) {
      for (const action of ["message", "interrupt", "rerun", "resume", "commit-message"]) expect([action, await call("POST", `/tasks/${id}/${action}`, { message: "FAKE say more" })]).toEqual([action, refused]);
      expect(await call("POST", "/tasks", { reviewOf: id, agent: "alpha" })).toEqual(refused);
    }
    expect((await call("GET", "/tasks")).data.length).toBe(count);

    await call("POST", "/ide/trust", { root, trusted: true });
    const after = await start();
    expect(after.status).toBe(200);
    expect((await finished(after.data.id)).status).toBe("done");
    expect((await call("POST", `/tasks/${before.data.id}/message`, { message: "FAKE say more" })).status).toBe(200);
    expect((await finished(before.data.id)).status).toBe("done");
    expect((await call("GET", `/ide/git/status?root=${encodeURIComponent(root)}`)).status).toBe(200);
  });
});

// Round 10: the editor's reads listed the repository's filters each time, which doubled what a read
// cost. The list is kept now, but only while every config file git could read it from is unchanged.
describe("the list of filters kept between reads", () => {
  const drivers = (entries: Record<string, string>) => Object.values(entries).filter((value) => value.startsWith("filter.")).sort();
  const env = () => ({ ...process.env, ...OWN_ENV });

  test("is read again as soon as a config file changes, in the repository, a worktree or a folder above", async () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-kept-"));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    writeFileSync(join(root, "a.txt"), "a\n");
    git(root, "add", "a.txt");
    git(root, "commit", "-q", "-m", "one");
    const spawn = spyOn(Bun, "spawn");
    try {
      expect(drivers(await filterGuardKept(root, env()))).toEqual([]);
      const first = spawn.mock.calls.length;
      expect(first).toBeGreaterThan(0);
      // Nothing changed: no git is started for the list.
      expect(drivers(await filterGuardKept(root, env()))).toEqual([]);
      expect(spawn.mock.calls.length).toBe(first);
      // A filter added to .git/config is seen at once, never the list kept from before.
      git(root, "config", "filter.one.clean", "x");
      expect(drivers(await filterGuardKept(root, env()))).toContain("filter.one.clean");
      // From a folder below, with an empty .git folder in it that git passes over: the same.
      const sub = join(root, "sub");
      mkdirSync(join(sub, ".git"), { recursive: true });
      expect(drivers(await filterGuardKept(sub, env()))).toContain("filter.one.clean");
      git(root, "config", "filter.two.smudge", "y");
      expect(drivers(await filterGuardKept(sub, env()))).toContain("filter.two.smudge");
      // A linked worktree reads the shared config and its own.
      const linked = join(mkdtempSync(join(tmpdir(), "switchyard-kept-wt-")), "wt");
      git(root, "worktree", "add", "-q", linked);
      expect(drivers(await filterGuardKept(linked, env()))).toContain("filter.two.smudge");
      git(root, "config", "filter.three.process", "z");
      expect(drivers(await filterGuardKept(linked, env()))).toContain("filter.three.process");
      git(root, "config", "extensions.worktreeConfig", "true");
      git(linked, "config", "--worktree", "filter.four.clean", "w");
      expect(drivers(await filterGuardKept(linked, env()))).toContain("filter.four.clean");
      // A filter given in the environment is part of what is compared too.
      expect(drivers(await filterGuardKept(root, { ...env(), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "filter.five.clean", GIT_CONFIG_VALUE_0: "v" }))).toContain("filter.five.clean");
    } finally {
      spawn.mockRestore();
    }
  });

  test("a config that pulls in another file is never kept, and a key changes with the text, not the time", () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-kept-inc-"));
    git(root, "init", "-q", "-b", "main");
    const key = configKey(root, env());
    expect(key).toBeDefined();
    expect(configKey(root, env())).toBe(key!);
    const config = join(root, ".git", "config");
    const text = readFileSync(config, "utf8");
    // The same length and time, other text.
    const changed = text.replace("bare = false", "bare = fals0");
    writeFileSync(config, changed);
    const at = new Date(Date.now() - 60_000);
    utimesSync(config, at, at);
    expect(configKey(root, env())).not.toBe(key);
    writeFileSync(config, `${text}[include]\n\tpath = ../more.cfg\n`);
    expect(configKey(root, env())).toBeUndefined();
    writeFileSync(config, `${text}[includeIf "gitdir:x/"]\n\tpath = ../more.cfg\n`);
    expect(configKey(root, env())).toBeUndefined();
  });

  test("the git folder the environment names is read for the key, not only its name; the key is a SHA-256", () => {
    const root = mkdtempSync(join(tmpdir(), "switchyard-kept-dir-"));
    git(root, "init", "-q", "-b", "main");
    const elsewhere = mkdtempSync(join(tmpdir(), "switchyard-kept-other-"));
    git(elsewhere, "init", "-q", "-b", "main");
    const named = { ...env(), GIT_DIR: join(elsewhere, ".git") };
    const key = configKey(root, named);
    expect(key).toMatch(/^[0-9a-f]{64}:\d+$/);
    // The named folder's config changes, the names do not: the key changes.
    git(elsewhere, "config", "filter.x.clean", "y");
    expect(configKey(root, named)).not.toBe(key);
    // So it does for a shared folder named by GIT_COMMON_DIR, and a file named by GIT_CONFIG.
    const common = { ...env(), GIT_COMMON_DIR: join(elsewhere, ".git") };
    const before = configKey(root, common);
    git(elsewhere, "config", "filter.z.smudge", "w");
    expect(configKey(root, common)).not.toBe(before);
    const file = join(elsewhere, "extra.cfg");
    writeFileSync(file, "[core]\n\tbare = false\n");
    const withFile = { ...env(), GIT_CONFIG: file };
    const first = configKey(root, withFile);
    writeFileSync(file, "[filter \"q\"]\n\tclean = x\n");
    expect(configKey(root, withFile)).not.toBe(first);
    // A named config that pulls in another file is never kept.
    writeFileSync(file, "[include]\n\tpath = more.cfg\n");
    expect(configKey(root, withFile)).toBeUndefined();
  });
});

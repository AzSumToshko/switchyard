// Behaviour added to make Switchyard safe to rely on: state files that survive crashes,
// schedules that keep their word, the phone pairing, and git output that does not depend on
// the user's settings.
import "./home";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, type AgentConfig, type Config } from "../src/config";
import { commit, inspect } from "../src/gitops";
import type { Hub } from "../src/hub";
import { parseDraft } from "../src/plans";
import { Remote, androidApp } from "../src/remote";
import { mobileSources, mobileVersion } from "../tools/mobile-version";
import { Scheduler } from "../src/schedules";
import { applySuggestion } from "../src/stats";
import { readJson, writeJson } from "../src/store";
import type { CreateTaskRequest, Task } from "../src/types";
import { applyWorktree, createWorktree, discardWorktree, sealWorktree, worktreeDiff } from "../src/worktree";

ensureHome();
const at = (text: string) => new Date(text).getTime();
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};
function newRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "switchyard-hard-"));
  git(repo, "init", "-q", "-b", "main");
  // Commits made by the code under test use the repository's identity, as they would for a user.
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@localhost");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

describe("state files", () => {
  test("a write replaces the file whole and leaves no temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-store-"));
    const file = join(dir, "state.json");
    writeJson(file, { a: 1 });
    writeJson(file, { a: 2, list: [1, 2, 3] }, { pretty: true });
    expect(readJson(file, {})).toEqual({ a: 2, list: [1, 2, 3] });
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  test("a damaged file is set aside, not overwritten, and the caller is told", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-store-"));
    const file = join(dir, "plans.json");
    writeFileSync(file, '[{"id":"p1","steps":[');
    let moved = "";
    expect(readJson(file, [] as unknown[], (path) => (moved = path))).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(moved, "utf8")).toBe('[{"id":"p1","steps":[');
    expect(readJson(join(dir, "missing.json"), { fresh: true })).toEqual({ fresh: true });
  });
});

describe("schedules keep their word", () => {
  const folder = mkdtempSync(join(tmpdir(), "switchyard-sched2-"));
  const make = (clock: { now: number }) => {
    const created: CreateTaskRequest[] = [];
    return { created, scheduler: new Scheduler((request) => { created.push(request); return { id: `t${created.length}` } as Task; }, () => false, () => clock.now) };
  };

  test("saving from a stale copy neither postpones other schedules nor rewrites what the scheduler recorded", () => {
    const clock = { now: at("2026-11-28T10:00:00") };
    const { scheduler } = make(clock);
    scheduler.save([{ name: "Six-hourly", prompt: "p", cwd: folder, every: "hours", hours: 6 }]);
    const due = scheduler.list()[0]!.nextRunAt;
    const snapshot = structuredClone(scheduler.list());
    clock.now += 5 * 3_600_000;
    scheduler.runNow(snapshot[0]!.id);
    // The app sends back the list it fetched earlier, plus a new entry.
    scheduler.save([{ ...snapshot[0], name: "Renamed" }, { name: "New", prompt: "p", cwd: folder, every: "day", time: "09:00" }]);
    const [first] = scheduler.list();
    expect(first).toMatchObject({ name: "Renamed", nextRunAt: due, lastTaskId: "t1" });
    // Changing the rule itself does give a new due time.
    scheduler.save([{ ...first, hours: 2 }, scheduler.list()[1]]);
    expect(scheduler.list()[0]!.nextRunAt).toBe(clock.now + 2 * 3_600_000);
  });

  test("running one by hand waits, as its time does, until the previous run has ended", () => {
    const clock = { now: at("2026-11-28T10:00:00") };
    const working = new Set<string>();
    const created: CreateTaskRequest[] = [];
    const scheduler = new Scheduler((request) => { created.push(request); return { id: `t${created.length}` } as Task; }, (id) => working.has(id), () => clock.now);
    scheduler.save([{ name: "Nightly", prompt: "p", cwd: folder, every: "day", time: "02:00" }]);
    const id = scheduler.list()[0]!.id;
    working.add(scheduler.runNow(id).id);
    expect(() => scheduler.runNow(id)).toThrow("previous run is still working");
    expect(created).toHaveLength(1);
    working.clear();
    expect(scheduler.runNow(id).id).toBe("t2");
  });

  test("a run the computer slept through is skipped, not started hours late", () => {
    const clock = { now: at("2026-11-28T10:00:00") };
    const { scheduler, created } = make(clock);
    scheduler.save([{ name: "Evening", prompt: "p", cwd: folder, every: "day", time: "18:00" }]);
    clock.now = at("2026-11-29T09:00:00");
    scheduler.tick();
    expect(created).toHaveLength(0);
    expect(scheduler.list()[0]).toMatchObject({ nextRunAt: at("2026-11-29T18:00:00"), lastNote: expect.stringContaining("not awake") });
  });

  test("a schedule whose folder is missing at start-up is kept, and says so when it comes due", () => {
    const gone = mkdtempSync(join(tmpdir(), "switchyard-gone-"));
    const clock = { now: at("2026-11-28T10:00:00") };
    make(clock).scheduler.save([{ name: "Unplugged", prompt: "p", cwd: gone, every: "hours", hours: 1 }]);
    renameSync(gone, `${gone}-away`);
    const { scheduler, created } = make(clock); // a restart: reads the saved file
    expect(scheduler.list().map((s) => s.name)).toEqual(["Unplugged"]);
    clock.now += 3_601_000;
    scheduler.tick();
    expect(created).toHaveLength(0);
    expect(scheduler.list()[0]!.lastNote).toContain("was not found");
    scheduler.save([]);
  });
});

const remote = () => {
  const instance = new Remote({} as Hub);
  instance.status = { url: "http://100.64.0.1:47617" };
  instance.unpair();
  return instance;
};

describe("pairing a phone", () => {

  test("a code works once, however it is typed, and never appears in a query string", () => {
    const phone = remote();
    const { code, url } = phone.pair();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(url).toBe(`http://100.64.0.1:47617/pair#${code}`);
    expect(new URL(url).search).toBe("");
    const result = phone.redeem(code.toLowerCase().replace("-", " "));
    expect("token" in result && result.token.length).toBeGreaterThan(30);
    expect(phone.paired).toBe(1);
    expect(phone.redeem(code)).toEqual({ error: expect.stringContaining("no valid pairing code") });
    // Only a hash of the session is stored.
    expect(readFileSync(join(process.env.SWITCHYARD_HOME!, "remote.json"), "utf8")).not.toContain((result as { token: string }).token);
  });

  test("wrong guesses stop the device making them, not the phone the code is for; many in all withdraw it", () => {
    const phone = remote();
    const { code } = phone.pair();
    for (let i = 0; i < 5; i++) expect(phone.redeem("AAAA-AAAA", "Phone", { from: "100.64.0.9" })).toEqual({ error: "That code is not right." });
    // The device that guessed waits, even with the right code; the phone the code was made for still pairs.
    expect(phone.redeem(code, "Phone", { from: "100.64.0.9" })).toEqual({ error: expect.stringContaining("Too many wrong codes") });
    expect("token" in phone.redeem(code, "Phone", { from: "100.64.0.20" })).toBe(true);
    phone.unpair();
    // Many devices guessing together use the code up.
    const again = phone.pair().code;
    for (let i = 0; i < 50; i++) phone.redeem("AAAA-AAAA", "Phone", { from: `100.64.1.${i}` });
    expect(phone.redeem(again, "Phone", { from: "100.64.0.20" })).toEqual({ error: expect.stringContaining("no valid pairing code") });
    phone.redeem(phone.pair().code);
    expect(phone.paired).toBe(1);
    phone.unpair();
    expect(phone.paired).toBe(0);
  });
});

describe("the Android app", () => {
  test("its version was raised when its sources last changed", () => {
    const noted = mobileVersion();
    expect(noted.version).toMatch(/^\d+\.\d+\.\d+$/);
    const [major = 0, minor = 0, patch = 0] = noted.version.split(".").map(Number);
    expect(noted.code).toBe(major * 10000 + minor * 100 + patch);
    // Fails after a change under mobile/: raise the version in mobile/version.json, then run bun tools/mobile-version.ts
    expect(noted.sources).toBe(mobileSources());
  });

  test("an installed copy offers the app it carries; from source, the one that was built", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-apk-"));
    const beside = join(dir, "install");
    const built = join(dir, "built", "Switchyard.apk");
    mkdirSync(beside);
    mkdirSync(join(dir, "built"));
    expect(androidApp(beside, built)).toBeUndefined();
    // The stand-in an installer is built with when there is no Android SDK is empty: nothing to offer.
    writeFileSync(join(beside, "Switchyard.apk"), "");
    expect(androidApp(beside, built)).toBeUndefined();
    writeFileSync(built, "apk");
    expect(androidApp(beside, built)).toEqual({ path: built, version: mobileVersion().version, code: mobileVersion().code });
    writeFileSync(join(beside, "Switchyard.apk"), "apk");
    expect(androidApp(beside, built)?.path).toBe(join(beside, "Switchyard.apk"));
  });

  test("notifications open the app only when every paired phone has one that can be opened that way", () => {
    const phone = remote();
    expect(phone.opensApp).toBe(false);
    const first = phone.redeem(phone.pair().code) as { token: string };
    expect(phone.opensApp).toBe(false);
    phone.usesApp(first.token, 1301);
    expect(phone.opensApp).toBe(false);
    phone.usesApp(first.token, 1400);
    expect(phone.opensApp).toBe(true);
    phone.usesApp("someone else", 1400);
    phone.usesApp(first.token, "1e9" as any);
    // A second phone that opens the page in a browser needs a link a browser can open.
    phone.redeem(phone.pair().code);
    expect(phone.opensApp).toBe(false);
    expect(JSON.parse(readFileSync(join(process.env.SWITCHYARD_HOME!, "remote.json"), "utf8")).sessions.map((s: any) => s.app)).toEqual([1400, undefined]);
  });
});

describe("telling a phone about a newer app", () => {
  test("only a phone on an older app is told, and only once for each version", () => {
    const phone = remote();
    const offered = { path: "x", version: "0.15.0", code: 1500 };
    expect(phone.appNews(offered)).toBeUndefined();
    const first = phone.redeem(phone.pair().code) as { token: string };
    // A phone that opens the page in a browser has no app to update.
    expect(phone.appNews(offered)).toBeUndefined();
    phone.usesApp(first.token, 1400);
    expect(phone.appNews(undefined)).toBeUndefined();
    expect(phone.appNews(offered)).toEqual({ version: "0.15.0", code: 1500 });
    expect(phone.appNews(offered)).toBeUndefined();
    expect(phone.appNews({ ...offered, version: "0.16.0", code: 1600 })).toEqual({ version: "0.16.0", code: 1600 });
    phone.usesApp(first.token, 1600);
    expect(phone.appNews({ ...offered, version: "0.16.0", code: 1600 })).toBeUndefined();
    // The app from Google Play is kept current by the store: the computer's copy is not offered to it.
    phone.usesApp(first.token, 1600, true);
    expect(phone.appNews({ ...offered, version: "0.17.0", code: 1700 })).toBeUndefined();
    phone.usesApp(first.token, 1600, false);
    expect(phone.appNews({ ...offered, version: "0.17.0", code: 1700 })).toEqual({ version: "0.17.0", code: 1700 });
  });
});

describe("git output does not depend on the user's settings", () => {
  test("isolated work applies with diff.noprefix and an external diff tool configured", async () => {
    const repo = newRepo();
    git(repo, "config", "diff.noprefix", "true");
    git(repo, "config", "diff.external", "echo");
    const { worktree } = await createWorktree(`h${Date.now().toString(36)}a`, repo);
    writeFileSync(join(worktree.path, "a.txt"), "one\ntwo\n");
    await sealWorktree(worktree, "edit");
    expect(await worktreeDiff(worktree)).toContain("+++ b/a.txt");
    await applyWorktree(worktree);
    expect(readFileSync(join(repo, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("one\ntwo\n");
  });

  test("files with non-ASCII names and spaces are recorded and committed", async () => {
    const repo = newRepo();
    const { worktree } = await createWorktree(`h${Date.now().toString(36)}b`, repo);
    writeFileSync(join(worktree.path, "файл.txt"), "x\n");
    writeFileSync(join(worktree.path, "two words.txt"), "y\n");
    await sealWorktree(worktree, "names");
    expect(worktree.files!.sort()).toEqual(["two words.txt", "файл.txt"]);
    await applyWorktree(worktree);
    const info = await inspect(repo, worktree.files!);
    expect(info.files.sort()).toEqual(["two words.txt", "файл.txt"]);
    await commit(repo, worktree.files!, { message: "Add files" });
    expect(git(repo, "status", "--porcelain")).toBe("");
  });
});

describe("a folder spelled in another way", () => {
  /** The 8.3 short form of a path, when the drive keeps short names. */
  const shortName = (path: string) => Bun.spawnSync(["powershell", "-NoProfile", "-Command", "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TARGET_FOLDER).ShortPath"], { stdout: "pipe", env: { ...process.env, TARGET_FOLDER: path } }).stdout.toString().trim();

  test("a short (8.3) path still maps into the copy and still counts as inside the repository", async () => {
    const repo = newRepo();
    mkdirSync(join(repo, "sub folder with a long name"));
    writeFileSync(join(repo, "sub folder with a long name", "f.txt"), "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "sub");
    const long = join(repo, "sub folder with a long name");
    const short = shortName(long);
    if (!short || short.toLowerCase() === long.toLowerCase() || !existsSync(short)) return; // this drive does not keep short names
    const { worktree, cwd } = await createWorktree(`h${Date.now().toString(36)}c`, short);
    expect(cwd).toBe(join(worktree.path, "sub folder with a long name"));
    expect(existsSync(join(cwd, "f.txt"))).toBe(true);
    await discardWorktree(worktree);
    writeFileSync(join(long, "f.txt"), "changed\n");
    expect((await inspect(short, [join(short, "f.txt")])).files).toEqual(["sub folder with a long name/f.txt"]);
  });
});

describe("which project a folder belongs to", () => {
  test("a sub-folder and a linked working copy both belong to the repository; a plain folder is its own project", async () => {
    const { projectRoot, projectName } = await import("../src/roots");
    const repo = realpathSync.native(newRepo());
    mkdirSync(join(repo, "api", "src"), { recursive: true });
    expect(projectRoot(join(repo, "api", "src")).toLowerCase()).toBe(repo.toLowerCase());
    const { worktree } = await createWorktree(`h${Date.now().toString(36)}r`, repo);
    expect(projectRoot(worktree.path).toLowerCase()).toBe(repo.toLowerCase());
    expect(projectName(projectRoot(worktree.path))).toBe(repo.split(/[\\/]/).pop()!);
    await discardWorktree(worktree);
    const plain = realpathSync.native(mkdtempSync(join(tmpdir(), "switchyard-plain-")));
    expect(projectRoot(plain)).toBe(plain);
    // A working copy that was made beside the repository and has since been removed still counts as that repository.
    expect(projectRoot(`${repo}-fix-cart`).toLowerCase()).toBe(repo.toLowerCase());
    expect(projectRoot(join(plain, "never-was"))).toBe(join(plain, "never-was"));
  });
});

describe("guards", () => {
  test("a planner step that is dropped does not shift the others' dependencies", () => {
    const reply = JSON.stringify({ steps: [
      { title: "One", prompt: "do one", dependsOn: [] },
      { title: "Broken", prompt: "" },
      { title: "Three", prompt: "do three", dependsOn: [1, 2] },
      { title: "Four", prompt: "do four", dependsOn: [3, 3] },
    ] });
    expect(parseDraft(reply, []).map((s) => [s.title, s.dependsOn])).toEqual([["One", []], ["Three", ["s1"]], ["Four", ["s2"]]]);
  });

  test("a routing suggestion for an agent that is gone, or that must never get the work, is refused", () => {
    const agent = (over: Partial<AgentConfig>): AgentConfig => ({ enabled: true, label: "", description: "", kinds: [], never: [], options: {}, permissions: "allow", ...over });
    const config = { agents: { claude: agent({ kinds: ["backend"], never: ["image"] }), codex: agent({ kinds: ["image"] }) } } as unknown as Config;
    expect(() => applySuggestion(config, "backend", "cursor")).toThrow(/no longer matches/);
    expect(() => applySuggestion(config, "image", "claude")).toThrow(/never/);
    expect(applySuggestion(config, "backend", "codex").agents.claude!.kinds).toEqual([]);
  });
});

describe("registering with Zed", () => {
  const { withZedEntry, stripJsonc } = require("../src/setup") as typeof import("../src/setup");
  const cmd = ["C:\Apps\Switchyard\switchyardd.exe", "mcp"];
  const parsed = (text: string) => JSON.parse(stripJsonc(text));

  test("adds the entry and keeps comments, other servers and other settings", () => {
    const before = `// my settings\n{\n  "theme": "One Dark", // dark\n  "context_servers": {\n    "other": { "command": "x", "args": [] },\n  },\n  "agent_servers": { "switchyard": { "note": "not this one" } },\n}\n`;
    const after = withZedEntry(before, cmd);
    expect(after).toContain("// my settings");
    expect(after).toContain('"theme": "One Dark", // dark');
    expect(parsed(after).context_servers).toEqual({ switchyard: { enabled: true, command: cmd[0], args: ["mcp"], env: {} }, other: { command: "x", args: [] } });
    expect(parsed(after).agent_servers.switchyard).toEqual({ note: "not this one" });
  });

  test("replaces an older entry, and creates the section when there is none", () => {
    const old = `{\n  "context_servers": {\n    // tools\n    "switchyard": {\n      "enabled": true,\n      "command": "bun.exe",\n      "args": ["C:\\src\\cli.ts", "mcp"],\n      "env": {}\n    },\n    "z": { "command": "z" }\n  }\n}`;
    const replaced = parsed(withZedEntry(old, cmd));
    expect(replaced.context_servers.switchyard.command).toBe(cmd[0]);
    expect(replaced.context_servers.z).toEqual({ command: "z" });
    expect(parsed(withZedEntry(`{\n  "vim_mode": true\n}`, cmd))).toEqual({ context_servers: { switchyard: { enabled: true, command: cmd[0], args: ["mcp"], env: {} } }, vim_mode: true });
    expect(parsed(withZedEntry("", cmd)).context_servers.switchyard.args).toEqual(["mcp"]);
    expect(parsed(withZedEntry(`{ "context_servers": {} }`, cmd)).context_servers.switchyard.enabled).toBe(true);
  });
});

describe("only one daemon at a time", () => {
  test("the lock goes to the first, is refused while its holder is starting, and is taken over once the holder is gone", async () => {
    // The file steps alone, as where no exclusive handle can be held: other holders are played by writing the file.
    const { acquireFileLock: acquireLock } = await import("../src/daemon");
    const lock = join(mkdtempSync(join(tmpdir(), "switchyard-lock-")), "daemon.lock");
    expect(await acquireLock(lock)).toBe(true);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    // Another live process holds it and took it a moment ago: it is probably still starting.
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    expect(await acquireLock(lock)).toBe(false);
    // The same process number long after, with no daemon answering for it: the number was reused.
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() - 120_000 }));
    expect(await acquireLock(lock, 0)).toBe(true);
    // ...and that process, not being a daemon, was left alone.
    expect(() => process.kill(process.ppid, 0)).not.toThrow();
    // A holder whose process no longer exists.
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    expect(await acquireLock(lock)).toBe(true);
    writeFileSync(lock, "not json");
    expect(await acquireLock(lock)).toBe(true);
  });

  test("the running daemon takes a lost lock back only if nobody else has made one, and writes over nothing", async () => {
    const { lockHolder } = await import("../src/daemon");
    const dir = mkdtempSync(join(tmpdir(), "switchyard-lock-"));
    const lock = join(dir, "daemon.lock");
    // Gone: made again, with this daemon's number.
    expect(lockHolder(lock, 4242)).toBe(4242);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(4242);
    // Another daemon's: said, and left as it is.
    writeFileSync(lock, JSON.stringify({ pid: 777, at: 1 }));
    expect(lockHolder(lock, 4242)).toBe(777);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(777);
    // Being written (empty or half a line): says nothing, and is not replaced.
    writeFileSync(lock, '{"pid":');
    expect(lockHolder(lock, 4242)).toBeUndefined();
    expect(readFileSync(lock, "utf8")).toBe('{"pid":');
    // Not readable at all (here: a folder in its place): left alone too.
    const odd = join(dir, "odd.lock");
    mkdirSync(odd);
    expect(lockHolder(odd, 4242)).toBeUndefined();
    expect(existsSync(odd)).toBe(true);
  });

  test("of many daemons started at once over a stale lock, exactly one takes it", async () => {
    // What happened on a busy machine: the app started dozens at once, and each slower one removed
    // the lock the first had just taken, so that 25 daemons ran side by side.
    const lock = join(mkdtempSync(join(tmpdir(), "switchyard-lock-")), "daemon.lock");
    writeFileSync(lock, JSON.stringify({ pid: 999_999, at: Date.now() - 120_000 }));
    const script = `const { acquireLock } = await import(${JSON.stringify(join(import.meta.dir, "../src/daemon.ts"))}); const mine = await acquireLock(${JSON.stringify(lock)}, 0); console.log(mine ? "won" : "lost"); await Bun.sleep(20000);`;
    const runs = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "ignore", env: { ...process.env } }));
    // The winner holds its place until every one has answered: on a loaded machine one can take
    // seconds just to start, and a daemon that ended meanwhile rightly leaves its place to it.
    const firstLine = async (run: (typeof runs)[number]) => {
      const reader = run.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      return text.trim();
    };
    const said = await Promise.all(runs.map(firstLine));
    for (const run of runs) run.kill();
    expect(said.filter((word) => word === "won")).toHaveLength(1);
    expect(said.filter((word) => word === "lost")).toHaveLength(7);
  });
});

describe("a fault the daemon did not expect", () => {
  test("is written down with the stack where it was thrown", async () => {
    const { faultText } = await import("../src/daemon");
    function deepInside(): never {
      throw new TypeError("the thing was undefined");
    }
    let caught: unknown;
    try {
      deepInside();
    } catch (err) {
      caught = err;
    }
    const text = faultText(caught);
    expect(text).toContain("TypeError: the thing was undefined");
    expect(text).toContain("deepInside");
    // A rejection with a plain value has no stack; its value is still there to read.
    expect(faultText({ code: 7 })).toBe('{"code":7} (not an Error, so no stack)');
    expect(faultText("gone")).toBe("gone (not an Error, so no stack)");
  });

  test("leaves secrets out, and is cut to a size", async () => {
    const { faultText, logSafe } = await import("../src/daemon");
    const text = faultText(new Error("request failed: authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 and API_TOKEN=s3cr3t-value"));
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(text).not.toContain("s3cr3t-value");
    expect(text).toContain("[redacted]");
    const long = logSafe("x".repeat(20_000), 100);
    expect(long.startsWith("x".repeat(100))).toBe(true);
    expect(long).toContain("19900 more characters left out");
    expect(long.length).toBeLessThan(160);
  });

  test("the log is set aside while the daemon runs, and what it writes next still reaches it", async () => {
    const { rotateLog } = await import("../src/daemon");
    const { closeSync, openSync, writeSync } = await import("node:fs");
    const log = join(mkdtempSync(join(tmpdir(), "switchyard-log-")), "daemon.log");
    // Written as the daemon's own output is: through a handle opened for appending before it started.
    const handle = openSync(log, "a");
    try {
      writeSync(handle, "old line\n".repeat(20));
      expect(rotateLog(log, 1000)).toBe(false);
      writeSync(handle, "old line\n".repeat(200));
      expect(rotateLog(log, 1000)).toBe(true);
      writeSync(handle, "new line\n");
      expect(readFileSync(log, "utf8")).toBe("new line\n");
      expect(readFileSync(`${log}.1`, "utf8")).toBe("old line\n".repeat(220));
    } finally {
      closeSync(handle);
    }
  });
});

describe("uninstalling", () => {
  test("takes Switchyard out of the agent programs and Windows, and leaves the user's data", () => {
    const hooks = readFileSync(join(import.meta.dir, "..", "app", "tools", "hooks.nsh"), "utf8");
    const before = hooks.slice(hooks.indexOf("!macro NSIS_HOOK_PREUNINSTALL"), hooks.indexOf("!macroend", hooks.indexOf("!macro NSIS_HOOK_PREUNINSTALL")));
    const after = hooks.slice(hooks.indexOf("!macro NSIS_HOOK_POSTUNINSTALL"));
    // The hooks and the tools server go, through the program itself, while its file is still there;
    // not on an update or a reinstall (a new setup runs the uninstaller in place, from the installation folder).
    expect(before).toContain('"$INSTDIR\\switchyardd.exe" coord remove');
    expect(before).toContain('"$INSTDIR\\switchyardd.exe" tools remove');
    expect(before).toContain("!insertmacro SWITCHYARD_REINSTALLING");
    expect(before.indexOf("${Else}")).toBeLessThan(before.indexOf("coord remove"));
    const reinstalling = hooks.slice(hooks.indexOf("!macro SWITCHYARD_REINSTALLING"), hooks.indexOf("!macroend", hooks.indexOf("!macro SWITCHYARD_REINSTALLING")));
    expect(reinstalling).toContain("${If} $UpdateMode = 1");
    expect(reinstalling).toContain("${OrIf} $EXEDIR == $INSTDIR");
    expect(after).toContain("!insertmacro SWITCHYARD_REINSTALLING");
    expect(after).toContain('DeleteRegKey HKCU "Software\\Classes\\AppUserModelId\\dev.switchyard.app"');
    // What an older uninstaller took out on a manual upgrade is put back from what the installed copy said it had.
    const postinstall = hooks.slice(hooks.indexOf("!macro NSIS_HOOK_POSTINSTALL"), hooks.indexOf("!macroend", hooks.indexOf("!macro NSIS_HOOK_POSTINSTALL")));
    expect(hooks).toContain('coord status --json > "$PLUGINSDIR\\coord-before.json"');
    expect(postinstall).toContain('coord restore "$PLUGINSDIR\\coord-before.json"');
    expect(postinstall).toContain('tools restore "$PLUGINSDIR\\tools-before.json"');
    // "Start with Windows" names the program where it is now, also after a move to another folder.
    expect(postinstall).not.toContain("$SwitchyardDirBefore == $INSTDIR");
    expect(postinstall.match(/WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "Switchyard" "\$\\"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe\$\\" --silent"/g)?.length).toBe(2);
    expect(postinstall).toContain('${WordFind} "$0" "\\${MAINBINARYNAME}.exe" "E+1{" $R9');
    // The installer's script keeps Windows line endings, as NSIS files are kept.
    expect(hooks.split("\n").every((line, index, all) => index === all.length - 1 || line.endsWith("\r"))).toBe(true);
    // The name it is removed under is the one the app writes.
    expect(JSON.parse(readFileSync(join(import.meta.dir, "..", "app", "tauri.conf.json"), "utf8")).identifier).toBe("dev.switchyard.app");
    expect(hooks).not.toMatch(/RMDir[^\n]*switchyard/i);
    // Every program is named by its full path: Windows' own from its system folder, Switchyard's from where it is installed.
    for (const run of hooks.match(/nsExec::Exec [^\r\n]*/g) ?? []) expect(run, run).toMatch(/^nsExec::Exec [`'"]"\$(SYSDIR|INSTDIR)\\/);
    expect(hooks).not.toMatch(/[{|;]\s*(taskkill|powershell|cmd)\b/i);
  });
});

describe("git that hangs", () => {
  // A repository on a drive that went away, or a prompt nobody answers, must not keep a report,
  // Cleanup or a commit waiting for ever: every program these modules start has a time limit.
  test("every git these modules start is stopped after a while", () => {
    for (const name of ["leftovers.ts", "report.ts", "gitops.ts", "worktree.ts"]) {
      const code = readFileSync(join(import.meta.dir, "..", "src", name), "utf8");
      const spawns = [...code.matchAll(/Bun\.spawn(?:Sync)?\(([^\n]*)/g)].map((match) => match[1]!);
      expect([name, spawns.length > 0]).toEqual([name, true]);
      for (const call of spawns) expect([name, call]).toEqual([name, expect.stringMatching(/\btimeout: \w+/)]);
    }
  });
});

// The places a standing answer is bound to (src/toolbox/scopes.ts): a program is the file Windows
// would start, with its shell and host; a folder is where it really is; a site keeps its own domain
// in view. Each case here is one an answer must not stretch to.
import "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appScope, findProgram, folderScope, openScope, programFacts, programScope, sensitiveFolder, siteScope } from "../src/toolbox/scopes";
import { browserTarget } from "../src/toolbox/tools";
import { typingRuns } from "../src/toolbox/desktop/sensitive";
import { composeReach, serviceReach } from "../src/toolbox/docker/composefacts";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `switchyard-${name}-`));

/** A project, and a PATH of the test's own with the programs named. */
function rig(programs = ["npm.cmd", "git.exe", "cargo.exe", "python.exe", "pnpm.cmd"]) {
  const project = temp("project");
  mkdirSync(join(project, "src"), { recursive: true });
  // Its real name: a temp folder may be written short (RUNNER~1), and programs are named by their real path.
  const bin = realpathSync.native(temp("bin"));
  for (const name of programs) writeFileSync(join(bin, name), "");
  const caller = { cwd: project, roots: [project] };
  const finder = { path: bin, pathext: ".COM;.EXE;.BAT;.CMD" };
  return { project, bin, caller, finder, facts: (command: string, more: Record<string, unknown> = {}) => programFacts(caller, { command, shell: "cmd", ...more }, finder) };
}

describe("a program is the file that runs", () => {
  test("bound to the file found on PATH, the shell, and nothing else on the line", () => {
    const { bin, facts } = rig();
    const npm = facts("npm test")!;
    expect(npm.scope).toMatchObject({ kind: "program", label: "for npm commands" });
    expect(npm.scope!.value).toBe(`${join(bin, "npm.cmd").toLowerCase()}|cmd`);
    expect(npm.about).toContain(join(bin, "npm.cmd"));
    expect(facts("npm run build")!.scope).toEqual(npm.scope!);
    // Another shell is another answer.
    expect(facts("npm test", { shell: "powershell" })!.scope!.value).not.toBe(npm.scope!.value);
  });

  test("a path, a .\\ name, settings for it, its own environment, a secret, or a host: no answer covers it", () => {
    const { facts } = rig();
    for (const command of ["C:\\Users\\x\\AppData\\Local\\Temp\\npm.exe test", ".\\git.bat status", "./npm test", "VAR=x npm test", "\"C:\\npm.cmd\" test"]) expect([command, facts(command)]).toEqual([command, undefined]);
    expect(facts("npm test", { env: { NODE_OPTIONS: "--require=evil.js" } })).toBeUndefined();
    expect(facts("npm test", { secret_env: { TOKEN: "deploy-key" } })).toBeUndefined();
    expect(facts("git status", { host: "home" })).toBeUndefined();
    expect(facts("npm test", { env: {} })).toBeDefined();
  });

  test("it runs in the project, and nothing of that name sits where it runs", () => {
    const { project, facts } = rig();
    expect(facts("npm test", { cwd: "src" })).toBeDefined();
    expect(facts("npm test", { cwd: temp("elsewhere") })).toBeUndefined();
    expect(facts("npm test", { cwd: ".." })).toBeUndefined();
    // cmd.exe starts a program in the folder it runs in before the one on PATH.
    writeFileSync(join(project, "src", "npm.bat"), "@calc");
    expect(facts("npm test", { cwd: "src" })).toBeUndefined();
    expect(facts("npm test")).toBeDefined();
  });

  test("a PATH folder inside the project, or a relative one, is not where an answered program comes from", () => {
    const { project, caller } = rig([]);
    const inside = join(project, "tools");
    mkdirSync(inside);
    writeFileSync(join(inside, "npm.cmd"), "");
    expect(programFacts(caller, { command: "npm test" }, { path: inside, pathext: ".CMD" })).toBeUndefined();
    expect(findProgram("npm", { path: ".;tools", pathext: ".CMD" })).toBeUndefined();
    expect(programFacts(caller, { command: "npm test" }, { path: temp("empty"), pathext: ".CMD" })).toBeUndefined();
  });

  test("only everyday project tools, and never the options that run or load what they are given", () => {
    const { facts } = rig([
      "npm.cmd", "git.exe", "cargo.exe", "python.exe", "pnpm.cmd", "npx.cmd", "timeout.exe", "forfiles.exe", "pcalua.exe", "find.exe", "vim.exe", "less.exe", "psql.exe", "sqlite3.exe", "gdb.exe", "node.exe", "ssh.exe", "cmd.exe",
    ]);
    for (const command of ["npx cowsay", "timeout 5 calc", "forfiles /c calc", "pcalua -a calc", "find . -exec calc", "vim x", "less x", "psql -c x", "sqlite3 x .shell", "gdb -ex run", "node x.js", "ssh home", "cmd /c x"]) {
      expect([command, facts(command)]).toEqual([command, undefined]);
    }
    for (const command of [
      "git -c alias.x=!calc x", "git -c core.pager=calc log", "git -ccore.pager=calc log", "git --exec-path=C:\\x status", "git -C C:\\other status", "git config core.pager calc", "git submodule foreach calc",
      "git rebase -x calc main", "git difftool -x calc", "git clone -u calc x", "git clone --upload-pack=calc x", "git fetch ext::calc", "git grep -O calc x",
      "npm exec x", "npm x x", "npm install -g x", "npm install C:\\evil", "npm install https://evil/x.tgz", "npm install git+https://evil/x", "npm run x --script-shell calc", "npm test --userconfig x",
      "pnpm dlx x", "cargo install x", "cargo build --config target.runner=calc", "python x.py", "python -c x", "python -m http.server",
    ]) expect([command, facts(command)]).toEqual([command, undefined]);
    for (const command of ["git status", "git log -p", "git add -u", "git push -u origin main", "git commit -m fix", "npm ci", "npm install", "npm install lodash@4", "cargo build -r", "pnpm run dev", "python -m pytest -x"]) {
      expect([command, Boolean(facts(command))]).toEqual([command, true]);
    }
    expect(facts("python -m pytest")!.scope!.label).toBe("for python -m pytest commands");
    expect(facts("python -m pytest")!.scope!.value).not.toBe(facts("python -m mypy")!.scope!.value);
  });

  test("a path on the line stays in the project", () => {
    const { facts } = rig();
    expect(facts("npm run build -- --outDir dist")).toBeDefined();
    expect(facts("npm run build -- --outDir=C:\\Windows\\x")).toBeUndefined();
    expect(facts("git add ..\\..\\other")).toBeUndefined();
    expect(facts("git diff ~/x")).toBeUndefined();
    expect(facts("git diff \\\\server\\share")).toBeUndefined();
  });

  test("in WSL: bound to the distribution and the user, never as root, never a Linux folder of its own", () => {
    const { caller } = rig();
    const wsl = (more: Record<string, unknown>) => programFacts(caller, { command: "git status", wsl: { distro: "Ubuntu", ...more } });
    expect(wsl({})!.scope!.value).toBe("wsl|ubuntu|(default)|git");
    expect(wsl({ user: "dev" })!.scope!.value).not.toBe(wsl({})!.scope!.value);
    expect(wsl({ user: "root" })).toBeUndefined();
    expect(programFacts(caller, { command: "git status", cwd: "/etc", wsl: {} })).toBeUndefined();
  });

  test("programScope is the place alone", () => {
    const { caller, finder } = rig();
    expect(programScope(caller, { command: "git status" }, finder)?.label).toBe("for git commands");
  });
});

describe("a program started on the screen", () => {
  test("the file itself; not a script, a shortcut, a wrapper, one in the project or the temporary folder", () => {
    const { project } = rig();
    const caller = { cwd: project, roots: [project] };
    const notepad = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "notepad.exe");
    expect(appScope(caller, notepad)).toMatchObject({ kind: "program", value: `app|${notepad.toLowerCase()}`, label: "for starting notepad" });
    writeFileSync(join(project, "notepad.exe"), "");
    expect(appScope(caller, join(project, "notepad.exe"))).toBeUndefined();
    const temporary = join(tmpdir(), "notepad.exe");
    writeFileSync(temporary, "");
    expect(appScope(caller, temporary)).toBeUndefined();
    expect(appScope(caller, join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"))).toBeUndefined();
    expect(appScope(caller, "notepad.exe")).toBeUndefined();
    expect(appScope(caller, undefined)).toBeUndefined();
  });
});

describe("folders and sites", () => {
  test("no folder answer for Windows, the programs, the user's settings and keys, or a share", () => {
    const home = process.env.USERPROFILE!;
    for (const folder of [join(process.env.SystemRoot ?? "C:\\Windows", "System32"), "C:\\Program Files\\Git", join(home, ".ssh"), join(home, "AppData", "Roaming", "x"), join(home, "work", ".git", "hooks"), "\\\\server\\share\\x"]) {
      expect([folder, sensitiveFolder(folder)]).toEqual([folder, true]);
    }
    expect(sensitiveFolder(join(home, "work", "shop"))).toBe(false);
    const caller = { cwd: "C:\\work\\shop", roots: ["C:\\work\\shop"] };
    expect(folderScope(caller, join(home, ".ssh", "id_ed25519"))).toBeUndefined();
    expect(folderScope(caller, "\\\\server\\share\\x\\y.txt")).toBeUndefined();
    expect(folderScope(caller, "src\\a.ts")).toMatchObject({ value: "C:\\work\\shop\\src", label: "in C:\\work\\shop\\src" });
  });

  test("a junction is followed: a folder that leads into System32 is System32", () => {
    const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    // Outside the user's folders (the test's temporary folder is under AppData, which has no answer itself).
    const base = `C:\\switchyard-scope-test-${process.pid}`;
    const link = join(base, "tools");
    let made = false;
    try {
      mkdirSync(base, { recursive: true });
      symlinkSync(system32, link, "junction");
      made = true;
      expect(folderScope({ cwd: base, roots: [base] }, join(base, "plain.txt"))).toMatchObject({ value: base });
      expect(folderScope({ cwd: base, roots: [base] }, join(link, "drivers", "etc", "hosts"))).toBeUndefined();
    } catch (err) {
      if (made) throw err; // only a computer that cannot make the junction skips this
    } finally {
      // The junction alone is taken away, never what it leads to.
      if (made) rmdirSync(link);
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a long folder keeps its drive and parents in view, a long site its own domain", () => {
    const deep = `C:\\${"a".repeat(30)}\\${"b".repeat(30)}\\project`;
    const label = folderScope({ cwd: deep, roots: [deep] }, "src\\x.ts")!.label;
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label).toEndWith("\\project\\src");
    const site = siteScope("https://github.com.login.session.refresh.account.attacker.example/x")!;
    expect(site.label).toEndWith("attacker.example");
    expect(site.label).not.toContain("github.com");
    expect(site.value).toBe("https://github.com.login.session.refresh.account.attacker.example");
  });

  test("open_for_user: a folder covers showing files, not starting what runs when it is opened", () => {
    const project = `C:\\switchyard-open-test-${process.pid}`;
    mkdirSync(project, { recursive: true });
    try {
    for (const name of ["a.txt", "run.bat", "go.lnk", "page.hta", "site.url", "noext"]) writeFileSync(join(project, name), "");
    const caller = { cwd: project, roots: [project] };
    expect(openScope(caller, { target: "a.txt" })).toMatchObject({ kind: "folder", value: project });
    for (const target of ["run.bat", "go.lnk", "page.hta", "site.url"]) {
      expect([target, openScope(caller, { target })]).toEqual([target, undefined]);
      expect([target, openScope(caller, { target, with: "default" })]).toEqual([target, undefined]);
    }
    expect(openScope(caller, { target: "noext", with: "default" })).toBeUndefined();
    expect(openScope(caller, { target: "run.bat", with: "folder" })).toBeDefined();
    expect(openScope(caller, { target: "https://example.com/x" })).toMatchObject({ kind: "site", value: "https://example.com" });
    expect(openScope(caller, { target: "file:///C:/x.bat" })).toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("where a call in the user's browser goes", () => {
  const session = { tabs: [{ id: "t1", url: "https://mail.example.com/" }, { id: "t2", url: "https://bank.example.com/" }], active: { id: "t1", url: "https://mail.example.com/" } };
  test("the address it opens, not the tab it is on", () => {
    expect(browserTarget("browser_tabs", { action: "new", url: "https://bank.example.com/pay" }, session)).toEqual({ url: "https://bank.example.com/pay", known: true });
    expect(browserTarget("browser_tabs", { action: "select", id: "t2" }, session).url).toBe("https://bank.example.com/");
    expect(browserTarget("browser_open", { url: "https://bank.example.com/" }, session).url).toBe("https://bank.example.com/");
    expect(browserTarget("browser_open", { action: "back" }, session).known).toBe(false);
    expect(browserTarget("browser_storage", { kind: "cookies", action: "set", domain: ".example.com" }, session).known).toBe(false);
    expect(browserTarget("browser_storage", { kind: "cookies", action: "set", url: "https://bank.example.com/" }, session).url).toBe("https://bank.example.com/");
    expect(browserTarget("browser_click", { target: "Send" }, session).url).toBe("https://mail.example.com/");
    expect(browserTarget("browser_click", { target: "Pay", tab: "t2" }, session).url).toBe("https://bank.example.com/");
  });
});

describe("windows where typing runs commands", () => {
  test("consoles, the Run box in any language, and editors with a terminal inside", () => {
    const window = (process: string, cls = "Chrome_WidgetWin_1", title = "x") => ({ process, cls, title });
    expect(typingRuns(window("Code.exe"))).toBe(true);
    expect(typingRuns(window("Cursor.exe"))).toBe(true);
    expect(typingRuns(window("idea64.exe", "SunAwtFrame"))).toBe(true);
    expect(typingRuns(window("explorer.exe", "#32770", "Spustit"))).toBe(true);
    expect(typingRuns(window("explorer.exe", "CabinetWClass", "Documents"))).toBe(false);
    expect(typingRuns(window("notepad.exe", "Notepad"))).toBe(false);
    expect(typingRuns(window("Slack.exe"))).toBe(false);
  });
});

describe("what a compose file reaches", () => {
  test("mounts of this computer's folders and special powers are named; volumes by name are not", () => {
    expect(serviceReach({ privileged: true, network_mode: "host", volumes: ["./data:/data", "C:\\Users:/host:ro", "named:/var/lib", { type: "bind", source: "/", target: "/root" }, "//./pipe/docker_engine://./pipe/docker_engine"], cap_add: ["SYS_ADMIN"], user: "root" })).toEqual([
      "privileged (every power over this computer's kernel)", "network_mode: host", "cap_add: SYS_ADMIN", "runs as root",
      "mounts ./data -> /data, C:\\Users -> /host (ro), / -> /root, //./pipe/docker_engine -> //./pipe/docker_engine",
    ]);
    expect(serviceReach({ image: "nginx", volumes: ["cache:/cache"] })).toEqual([]);
    const folder = temp("compose");
    writeFileSync(join(folder, "compose.yaml"), "services:\n  web:\n    image: nginx\n    privileged: true\n    volumes:\n      - C:\\:/host\n  db:\n    image: postgres\n");
    const about = composeReach(folder)!;
    expect(about).toContain("web: privileged");
    expect(about).toContain("C:\\ -> /host");
    expect(about).not.toContain("db:");
    expect(composeReach(temp("none"))).toBeUndefined();
  });
});

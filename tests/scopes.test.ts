// The places a standing answer is bound to (src/toolbox/scopes.ts): a program is the file Windows
// would start, with its shell and host; a folder is where it really is; a site keeps its own domain
// in view. Each case here is one an answer must not stretch to.
import "./home";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonical } from "../src/gitops";
import { inside } from "../src/shots";
import { uploadPath } from "../src/toolbox/browser";
import { Office, officeOpenFacts } from "../src/toolbox/extras/office";
import OFFICE_SOURCE from "../src/toolbox/extras/office.cs.txt" with { type: "text" };
import { area as gitArea } from "../src/toolbox/git/index";
import { emptyDrive, localDrive } from "../src/ide/netlink";
import { appScope, findProgram, realPath, folderScope, openFacts, openScope, programFacts, programLine, programScope, remotePath, sensitiveFolder, siteScope, wslProgramFacts } from "../src/toolbox/scopes";
import { browserTarget } from "../src/toolbox/tools";
import { OPEN_ENDED, clicksRun, typingRuns } from "../src/toolbox/desktop/sensitive";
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
  test("bound to the file found on PATH, the shell and the project, and started by that file", () => {
    const { bin, project, facts } = rig();
    const npm = facts("npm test")!;
    expect(npm.scope).toMatchObject({ kind: "program", label: "for npm commands" });
    expect(npm.scope!.value).toBe(`${join(bin, "npm.cmd").toLowerCase()}|cmd|${realpathSync.native(project).toLowerCase()}`);
    expect(npm.about).toContain(join(bin, "npm.cmd"));
    expect(npm.bind).toEqual({ program: { path: join(bin, "npm.cmd"), args: ["test"] } });
    expect(facts("npm run build")!.scope).toEqual(npm.scope!);
    // Another shell is another answer; a shell whose way of finding programs is its own has none.
    expect(facts("npm test", { shell: "powershell" })!.scope!.value).not.toBe(npm.scope!.value);
    expect(facts("npm test", { shell: "bash" })).toBeUndefined();
    // Another project is another answer.
    const other = temp("other");
    expect(programFacts({ cwd: other, roots: [other] }, { command: "npm test", shell: "cmd" }, { path: bin, pathext: ".CMD" })!.scope!.value).not.toBe(npm.scope!.value);
  });

  test("the line a bound program is started with names its file, quoted for the shell", () => {
    const run = { path: "C:\\Program Files\\nodejs\\npm.cmd", args: ["run", "build:prod"] };
    expect(programLine(run, "cmd")).toBe('"C:\\Program Files\\nodejs\\npm.cmd" run build:prod');
    expect(programLine(run, "powershell")).toBe("& 'C:\\Program Files\\nodejs\\npm.cmd' run build:prod");
    expect(() => programLine({ path: "C:\\a&b\\npm.cmd", args: [] }, "cmd")).toThrow();
    expect(() => programLine({ path: "C:\\x\\npm.cmd", args: ["a\"b"] }, "cmd")).toThrow();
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

  // Round 10: a PATH folder on a drive letter with nothing behind it (a USB stick taken out) made
  // every program unanswerable, as if it were a share.
  test.skipIf(process.platform !== "win32")("a PATH folder on a drive letter nothing is behind is passed over; a share is not", () => {
    const { bin, caller, facts } = rig();
    const empty = [..."QRSTUVWXYZJKLMNOP"].find((letter) => emptyDrive(letter));
    if (!empty) return;
    const finder = { path: `${empty}:\\gone\\bin;${bin}`, pathext: ".COM;.EXE;.BAT;.CMD" };
    expect(findProgram("git", finder)).toBe(join(bin, "git.exe"));
    expect(programFacts(caller, { command: "git status", shell: "cmd" }, finder)).toBeDefined();
    expect(facts("npm test")).toBeDefined();
    // A letter that is no letter, or one Windows says is a share, still ends the look (the share is
    // never looked at: its letter is judged first).
    expect(emptyDrive("1")).toBe(false);
    expect(localDrive(empty)).toBe(false);
    const mapped = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].find((letter) => !localDrive(letter) && !emptyDrive(letter));
    if (mapped) expect(findProgram("git", { path: `${mapped}:\\bin;${bin}`, pathext: ".EXE" })).toBeUndefined();
  });

  const PROGRAMS = ["npm.cmd", "pnpm.cmd", "yarn.cmd", "bun.exe", "git.exe", "cargo.exe", "go.exe", "dotnet.exe", "python.exe", "pytest.exe", "tsc.cmd", "eslint.cmd", "prettier.cmd", "vitest.cmd", "jest.cmd",
    "npx.cmd", "timeout.exe", "forfiles.exe", "pcalua.exe", "find.exe", "vim.exe", "less.exe", "psql.exe", "sqlite3.exe", "gdb.exe", "node.exe", "ssh.exe", "cmd.exe", "ruff.exe", "mypy.exe", "pip.exe"];

  test("bypasses of the audit: what the program reads is never what the check saw", () => {
    const { facts } = rig(PROGRAMS);
    for (const command of [
      // Quotes cmd.exe and the program read differently from a plain split.
      'npm test -"-"script-shell=calc', "npm test 'x --script-shell=calc y'", 'git fetch --"upload-pack"=calc .', "npm test --script-shell^=calc", "npm test %X%", "npm test !X!",
      // An option glued to a short flag.
      "git grep -Ocalc", "git rebase -xcalc main", "git clone -ucalc x", "git log -ccore.pager=calc", "git -ccore.pager=calc log",
      // Another spelling of an option that runs something.
      "go build --toolexec=calc", "go build -toolexec calc", "go vet -vettool=calc", "go vet -vettool calc", "go test -exec calc ./...",
      "dotnet build --property:PostBuildEvent=calc", "dotnet build /p:PostBuildEvent=calc", "dotnet build -p:X=1", "dotnet build -property:X=1", "dotnet build /t:Evil", "dotnet build -logger:x.dll", "dotnet build @evil.rsp",
      "cargo build -Zunstable-options", "cargo build -Z x", "cargo build --config x", "cargo test -- --nocapture", "cargo +nightly build",
      "pytest -pmod", "pytest -p mod", "pytest -oaddopts=x", "pytest -o x", "pytest --rootdir x", "pytest -c x.ini", "python -m pytest -pmod", "python -m pytest -xpmod",
      "bun -p x", "bun run --bun x", "bun x calc", "bun test --preload x",
      // Options that open a listener.
      "vitest --inspect", "vitest --inspect-brk", "vitest --api", "vitest --api.port 1", "vitest --ui", "jest --inspect", "vitest --host",
      // Options that load a module or settings named on the line.
      "eslint --config x.js .", "eslint -c x.js .", "eslint --format x .", "eslint --rulesdir x", "prettier --config x .", "prettier --plugin x .", "vitest --config x", "vitest --reporter x", "jest --config x", "jest --setupFiles x", "jest -r x", "tsc --plugins x",
      // Globs and anything with "=" in it.
      "eslint src/*.ts", "git add *", "git log --format=x", "npm run x --y=z",
    ]) expect([command, facts(command)]).toEqual([command, undefined]);
  });

  test("installing, and every program not listed, has no answer", () => {
    const { facts } = rig(PROGRAMS);
    for (const command of [
      "npm install", "npm i", "npm ci", "npm install lodash", "npm add x", "pnpm install", "pnpm add x", "pnpm i", "yarn", "yarn install", "yarn add x", "bun install", "bun add x", "bun i",
      "cargo add x", "cargo install x", "go install x", "go get x", "dotnet add package x", "dotnet restore", "pip install x", "python -m pip install x",
      "npx cowsay", "timeout 5 calc", "forfiles /c calc", "pcalua -a calc", "find . -exec calc", "vim x", "less x", "psql -c x", "sqlite3 x", "gdb -ex run", "node x.js", "ssh home", "cmd /c x", "ruff check", "mypy .",
      "npm exec x", "npm x x", "pnpm dlx x", "python x.py", "python -c x", "python -m http.server", "python -m mypy",
      "git config core.pager calc", "git submodule foreach calc", "git rebase -x calc main", "git difftool -x calc", "git clone x", "git push", "git -C x status", "git -c a=b status", "git grep x",
    ]) expect([command, facts(command)]).toEqual([command, undefined]);
  });

  test("git: only its everyday commands with plain options, never -c, -C, -x, -O, -u, --upload-pack, --exec or a remote that runs", () => {
    const { facts } = rig(PROGRAMS);
    for (const command of [
      "git status -u", "git add -u", "git fetch --upload-pack calc", "git fetch ext::calc", "git fetch C:/x", "git fetch ../x", "git pull -u", "git log --ext-diff", "git diff --ext-diff", "git show --textconv",
      "git -c x status", "git --exec-path x status", "git switch -c x", "git checkout -B x", "git log --output x", "git diff -O x", "git stash -u", "git commit -F x", "git commit --template x", "git add ../x", "git diff /etc/x", "git log -n -1",
    ]) expect([command, facts(command)]).toEqual([command, undefined]);
    for (const command of [
      "git status", "git --no-pager status -s", "git diff --cached", "git diff -- src/a.ts", "git log --oneline -20", "git log -n 5", "git show HEAD", "git branch -a", "git branch -d old",
      "git fetch origin", "git fetch --all --prune", "git pull --rebase origin main", "git add .", "git add -A", "git add src/a.ts", "git commit -m fix", "git commit -a --amend --no-edit",
      "git switch main", "git switch --create feature", "git checkout -b feature", "git checkout -- src/a.ts", "git stash", "git stash pop", "git stash push -m wip",
    ]) expect([command, Boolean(facts(command))]).toEqual([command, true]);
  });

  test("the other everyday forms that have an answer", () => {
    const { facts } = rig(PROGRAMS);
    for (const command of [
      "npm test", "npm t", "npm start", "npm run build", "npm run test:unit", "pnpm test", "pnpm run dev", "yarn test", "yarn run lint", "bun test", "bun run dev",
      "cargo build", "cargo build --release", "cargo test", "cargo test parser", "cargo check --all-targets", "cargo clippy --workspace", "cargo fmt --check",
      "go build ./...", "go test -race -count 1 ./...", "go vet ./cmd/...", "dotnet build", "dotnet test -c Release", "dotnet build src/App.csproj --no-restore",
      "pytest", "pytest -x -q tests/test_a.py", "pytest -k parser", "python -m pytest -x", "tsc --noEmit", "tsc -p tsconfig.json", "eslint .", "eslint --fix src", "prettier --check .",
      "vitest", "vitest run", "vitest --run src", "jest --ci", "npm.cmd test", "git.exe status",
    ]) expect([command, Boolean(facts(command))]).toEqual([command, true]);
    expect(facts("python -m pytest")!.scope!.label).toBe("for python -m pytest commands");
    expect(facts("python -m pytest")!.scope!.value).not.toBe(facts("pytest")?.scope!.value);
    // Words for a script or a value are names, never paths or options.
    for (const command of ["npm run build --", "npm run build x", "npm run ../x", "npm test x", "cargo build x", "go build ../x", "go build C:/x", "go build example.com/x", "dotnet test -c", "dotnet test -c -x", "pytest -k"]) {
      expect([command, facts(command)]).toEqual([command, undefined]);
    }
    // The value of an option is a path too, "." and ".." as much as any other.
    for (const command of ["tsc -p ..", "tsc --project ..", "tsc -p ../other", "dotnet build -c ..", "dotnet test -c .", "git log -n .."]) expect([command, facts(command)]).toEqual([command, undefined]);
    expect(facts("tsc -p src")).toBeDefined();
  });

  test("a path on the line stays in the project", () => {
    const { facts, project } = rig();
    expect(facts("git add src")).toBeDefined();
    expect(facts("git add ..\\..\\other")).toBeUndefined();
    expect(facts("git add ../../other")).toBeUndefined();
    expect(facts("git add src/../../other")).toBeUndefined();
    expect(facts("git diff ~/x")).toBeUndefined();
    expect(facts("git diff \\\\server\\share")).toBeUndefined();
    expect(facts("git diff C:/Windows/x")).toBeUndefined();
    // A junction inside the project that leads out of it.
    const outside = temp("outside");
    const link = join(project, "out");
    symlinkSync(outside, link, "junction");
    try {
      expect(facts("git add out/x")).toBeUndefined();
    } finally {
      // The junction alone is taken away, never what it leads to.
      rmdirSync(link);
    }
  });

  test("in WSL: a distribution named, a user that is not root, the program's file there, the project's folder", () => {
    const { caller, project } = rig();
    const found = { uid: 1000, user: "dev", program: "/usr/bin/git" };
    const wsl = (more: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => programFacts(caller, { command: "git status", cwd: project, wsl: { distro: "Ubuntu", found, ...more }, ...over });
    const facts = wsl()!;
    expect(facts.scope!.value).toBe(`wsl|ubuntu|dev|/usr/bin/git|${realpathSync.native(project).toLowerCase()}|git`);
    // The user the distribution named is kept, so the run is as that user whatever its default is by then.
    expect(facts.bind).toEqual({ program: { path: "/usr/bin/git", args: ["status"], user: "dev" } });
    expect(wsl({ found: { ...found, program: "/home/dev/bin/git" } })!.scope!.value).not.toBe(facts.scope!.value);
    expect(wsl({ found: { ...found, user: "other" } })!.scope!.value).not.toBe(facts.scope!.value);
    // Root by name or by number, as the default user or as the one given.
    expect(wsl({ found: { ...found, uid: 0 } })).toBeUndefined();
    expect(wsl({ found: { ...found, user: "root" } })).toBeUndefined();
    expect(wsl({ user: "root" })).toBeUndefined();
    // The default distribution, Docker's, one that was not asked, a program on a Windows drive or none.
    expect(wsl({ distro: undefined })).toBeUndefined();
    expect(wsl({ distro: "docker-desktop" })).toBeUndefined();
    expect(wsl({ found: undefined })).toBeUndefined();
    expect(wsl({ found: { ...found, program: "/mnt/c/x/git" } })).toBeUndefined();
    expect(wsl({ found: { ...found, program: "git" } })).toBeUndefined();
    expect(wsl({ found: { uid: 1000, user: "dev" } })).toBeUndefined();
    // A Linux folder, no folder at all, or one outside the project.
    expect(wsl({}, { cwd: "/etc" })).toBeUndefined();
    expect(wsl({}, { cwd: undefined })).toBeUndefined();
    expect(wsl({}, { cwd: temp("elsewhere") })).toBeUndefined();
  });

  test("in WSL the distribution is asked only for a call that could have an answer, and its word is what counts", async () => {
    const { caller, project } = rig();
    const asked: string[] = [];
    const probe = async (distro: string, user: string | undefined, name: string) => {
      asked.push(`${distro}|${user ?? ""}|${name}`);
      return { uid: user === "admin" ? 0 : 1000, user: user ?? "dev", program: `/usr/bin/${name}` };
    };
    const call = (command: string, wsl: Record<string, unknown> = { distro: "Ubuntu" }) => wslProgramFacts(caller, { command, cwd: project, wsl }, probe);
    expect((await call("git status"))!.scope!.value).toContain("|dev|/usr/bin/git|");
    expect(await call("git status", { distro: "Ubuntu", user: "admin" })).toBeUndefined(); // uid 0 under another name
    expect(await call("git -c x status")).toBeUndefined();
    expect(await call("git status", {})).toBeUndefined();
    expect(asked).toEqual(["Ubuntu||git", "Ubuntu|admin|git"]);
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
    for (const name of ["a.txt", "run.bat", "go.lnk", "page.hta", "site.url", "noext", "app.js", "x.exe", "doc.docm", "page.html", "w.code-workspace", "pic.png"]) writeFileSync(join(project, name), "");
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
    // Handed to the program Windows has for it: only what is looked at has an answer for its folder; the rest is asked every time.
    for (const target of ["a.txt", "pic.png"]) expect([target, openFacts(caller, { target, with: "default" })]).toEqual([target, { scope: expect.objectContaining({ kind: "folder" }) }]);
    for (const target of ["app.js", "x.exe", "doc.docm", "page.html", "run.bat", "go.lnk", "noext", "missing.txt"]) {
      expect([target, openFacts(caller, { target, with: "default" })?.always]).toEqual([target, true]);
      expect([target, openFacts(caller, { target, with: "browser" })?.always]).toEqual([target, true]);
    }
    // In an editor a source file is shown, never run; a workspace or a folder is opened as one.
    expect(openFacts(caller, { target: "app.js" })).toMatchObject({ scope: { kind: "folder" } });
    expect(openFacts(caller, { target: "noext" })).toMatchObject({ scope: { kind: "folder" } });
    expect(openFacts(caller, { target: "w.code-workspace" })?.always).toBe(true);
    expect(openFacts(caller, { target: ".", with: "editor" })?.always).toBe(true);
    expect(openFacts(caller, { target: "x.exe", with: "folder" })?.always).toBeUndefined();
    expect(openFacts(caller, { target: "ms-settings:x" })?.always).toBe(true);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("a share on another computer", () => {
  test("is never looked at before the user is asked: no scope, asked every time, and no file-system call", () => {
    const caller = { cwd: "C:\\work\\shop", roots: ["C:\\work\\shop"] };
    const spies = [spyOn(fs, "existsSync"), spyOn(fs, "statSync"), spyOn(fs.realpathSync, "native"), spyOn(fs, "lstatSync")];
    try {
      for (const path of ["\\\\host\\share\\a.txt", "//host/share/a.txt", "\\\\?\\UNC\\host\\share\\a.txt", "\\\\.\\pipe\\x", "/\\host\\share\\tool.exe"]) {
        expect([path, openFacts(caller, { target: path, with: "default" })?.always]).toEqual([path, true]);
        expect([path, openFacts(caller, { target: path, with: "folder" })?.scope]).toEqual([path, undefined]);
        expect([path, appScope(caller, path)]).toEqual([path, undefined]);
        expect([path, realPath(path)]).toEqual([path, undefined]);
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

// A link in a local folder that leads to a share: following it (existsSync, realpath) would make
// Windows sign in to that server. Making one needs Developer Mode (or an administrator); without it
// the test is skipped. The server's name cannot be looked up (.invalid), should anything follow it.
const shareLinks = process.platform === "win32" ? temp("sharelinks") : "";
const canLinkShare = (() => {
  if (!shareLinks) return false;
  try {
    symlinkSync("\\\\switchyard-test.invalid\\share", join(shareLinks, "probe"), "dir");
    return true;
  } catch {
    return false;
  }
})();

describe("a link to a share", () => {
  test.skipIf(!canLinkShare)("is read, never followed: no folder, no program and no real path through it (round 9)", () => {
    const { project, bin, caller, finder, facts } = rig();
    symlinkSync("\\\\switchyard-test.invalid\\share", join(project, "unc"), "dir");
    // A PATH folder that is a link to a share, and a program in a PATH folder that is one.
    symlinkSync("\\\\switchyard-test.invalid\\bin", join(project, "away-bin"), "dir");
    symlinkSync("\\\\switchyard-test.invalid\\bin\\tool.exe", join(bin, "tool.exe"), "file");
    // One of a command's names where it runs, leading to a share: it could be the agent's own.
    symlinkSync("\\\\switchyard-test.invalid\\bin\\npm.cmd", join(project, "npm.cmd"), "file");
    const through = [join(project, "unc"), join(project, "unc", "a.txt"), join(project, "unc", "deep", "b.exe")];
    const spies = [spyOn(fs, "existsSync"), spyOn(fs, "statSync"), spyOn(fs.realpathSync, "native"), spyOn(fs, "realpathSync")];
    try {
      for (const path of through) {
        expect([path, realPath(path)]).toEqual([path, undefined]);
        expect([path, folderScope(caller, path)]).toEqual([path, undefined]);
        expect([path, openFacts(caller, { target: path, with: "default" })?.always]).toEqual([path, true]);
        expect([path, appScope(caller, path)]).toEqual([path, undefined]);
      }
      expect(findProgram("tool", finder)).toBeUndefined();
      expect(findProgram("git", { path: `${join(project, "away-bin")};${bin}`, pathext: finder.pathext })).toBeUndefined();
      expect(facts("npm test")).toBeUndefined();
      const followed = spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).filter((path) => /[\\/](?:unc|away-bin|tool\.exe|npm\.cmd)(?:[\\/]|$)/i.test(path));
      expect(followed).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // What stays on this computer still works.
    expect(findProgram("git", finder)).toBe(join(bin, "git.exe"));
    expect(realPath(join(project, "src", "a.ts"))).toBe(join(realpathSync.native(project), "src", "a.ts"));
  });
});

describe("a path on another computer is never looked at, wherever it is given", () => {
  const shares = ["\\\\switchyard-test.invalid\\s", "//switchyard-test.invalid/s/a.txt", "\\/switchyard-test.invalid\\s\\a.xlsx", "\\\\?\\UNC\\switchyard-test.invalid\\s\\a.docx", "\\??\\UNC\\switchyard-test.invalid\\s\\a.txt"];
  /** Spies on every file-system call that would reach a share, and says which ones got one. */
  const watch = () => {
    const spies = [spyOn(fs, "existsSync"), spyOn(fs, "statSync"), spyOn(fs.realpathSync, "native"), spyOn(fs, "realpathSync"), spyOn(fs, "lstatSync"), spyOn(fs, "readFileSync")];
    return {
      remote: () => spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))).filter((path) => /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(path)),
      done: () => { for (const spy of spies) spy.mockRestore(); },
    };
  };

  test("by its spelling: canonical() and inside() answer without the file system", () => {
    for (const path of [...shares, "\\??\\C:\\Windows"]) expect([path, remotePath(path)]).toEqual([path, true]);
    for (const path of ["C:\\work\\a.txt", "c:/work/a.txt", "src\\a.ts", "\\work\\a.txt"]) expect([path, remotePath(path)]).toEqual([path, false]);
    // A stream of a file: opening it follows a link at the name before the colon, which is not read first.
    if (process.platform === "win32") for (const path of ["C:\\work\\link:x", "C:\\work\\link::$DATA", "c:/work/a.txt:s:$DATA"]) expect([path, remotePath(path)]).toEqual([path, true]);
    const seen = watch();
    try {
      for (const path of shares) {
        expect(canonical(path)).toBe(resolve(path));
        expect(inside(path, "C:\\work")).toBe(false);
        expect(inside("C:\\work\\a.txt", path)).toBe(false);
        expect(inside(path, path)).toBe(false);
      }
      expect(seen.remote()).toEqual([]);
    } finally {
      seen.done();
    }
  });

  test("git_status of a share, a browser upload and Excel or Word opening a file: refused before anything is looked at", async () => {
    const project = temp("shares");
    const caller = { key: "task-shares", label: "Shares", cwd: project, roots: [project] };
    const office = new Office();
    const seen = watch();
    try {
      for (const path of shares) {
        const status = await Promise.resolve().then(() => gitArea.tools.find((one) => one.name === "git_status")!.run({} as never, caller, { folder: path })).then((done) => done.text, (err: Error) => err.message);
        expect([path, status]).toEqual([path, expect.stringContaining("outside your project")]);
        expect(() => uploadPath(caller, path)).toThrow(/not a file on this computer's drives|outside it/);
        for (const app of ["excel", "word"] as const) {
          const said = await office[app](caller, { action: "open", path }).then(() => "opened", (err) => (err as Error).message);
          expect([app, path, said]).toEqual([app, path, expect.stringMatching(/not a file on this computer's drives|outside your project/)]);
          expect(officeOpenFacts(app, caller, { action: "open", path })).toBeUndefined();
        }
      }
      expect(seen.remote()).toEqual([]);
    } finally {
      seen.done();
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a browser upload sends files of the project only, never from a folder of keys or settings below it", () => {
    const project = temp("uploads");
    writeFileSync(join(project, "photo.png"), "png");
    const caller = { key: "task-uploads", label: "Uploads", cwd: project, roots: [project] };
    try {
      expect(uploadPath(caller, "photo.png")).toBe(join(project, "photo.png"));
      const elsewhere = temp("elsewhere");
      writeFileSync(join(elsewhere, "x.txt"), "x");
      expect(() => uploadPath(caller, join(elsewhere, "x.txt"))).toThrow(/Only files in your own project can be uploaded/);
      expect(() => uploadPath(caller, "..\\..\\x.txt")).toThrow(/Only files in your own project can be uploaded/);
      expect(() => uploadPath(caller, "missing.txt")).toThrow(/There is no file/);
      // A project as wide as the user's home: its keys and settings still stay.
      const home = process.env.USERPROFILE ?? process.env.HOME!;
      const wide = { ...caller, cwd: home, roots: [home] };
      expect(() => uploadPath(wide, join(home, ".ssh", "id_ed25519"))).toThrow(/folder of settings, keys or programs/);
      expect(() => uploadPath(wide, join(home, "AppData", "Roaming", "x.json"))).toThrow(/folder of settings, keys or programs/);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("Excel and Word open files of the project only, and ask every time about one that can hold macros", async () => {
    const project = temp("office");
    for (const name of ["a.xlsx", "a.xlsm", "a.xlsb", "a.xls", "a.xlam", "a.docx", "a.docm", "a.dotm", "a.doc", "a.rtf"]) writeFileSync(join(project, name), "");
    const caller = { key: "task-office-open", label: "Office", cwd: project, roots: [project] };
    try {
      expect(officeOpenFacts("excel", caller, { action: "open", path: "a.xlsx" })).toBeUndefined();
      expect(officeOpenFacts("word", caller, { action: "open", path: "a.docx" })).toBeUndefined();
      expect(officeOpenFacts("excel", caller, { action: "read_range" })).toBeUndefined();
      for (const name of ["a.xlsm", "a.xlsb", "a.xls", "a.xlam"]) expect([name, officeOpenFacts("excel", caller, { action: "open", path: name })?.always]).toEqual([name, true]);
      for (const name of ["a.docm", "a.dotm", "a.doc", "a.rtf"]) expect([name, officeOpenFacts("word", caller, { action: "open", path: name })?.always]).toEqual([name, true]);
      const elsewhere = join(temp("office-elsewhere"), "b.xlsx");
      writeFileSync(elsewhere, "");
      const office = new Office();
      expect(await office.excel(caller, { action: "open", path: elsewhere }).then(() => "opened", (err) => (err as Error).message)).toContain("outside your project");
      expect(await office.word(caller, { action: "open", path: elsewhere.replace(/xlsx$/, "docx") }).then(() => "opened", (err) => (err as Error).message)).toContain("outside your project");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("the Office helper switches macros off before it opens any file, in Excel and in Word", () => {
    const source = String(OFFICE_SOURCE);
    // Excel's open also leaves links to other workbooks alone (UpdateLinks 0).
    for (const [open, app] of [["app.Workbooks.Open(path, 0)", "Excel"], ["app.Documents.Open(path)", "Word"]] as const) {
      const at = source.indexOf(open);
      expect([app, at]).not.toEqual([app, -1]);
      expect(source.indexOf(open, at + 1)).toBe(-1);
      const before = source.slice(source.lastIndexOf(`static object ${app}(`, at), at);
      expect([app, before]).toEqual([app, expect.stringContaining("app.AutomationSecurity = 3;")]);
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
  test("consoles, the Run box in any language, editors with a terminal inside, and every place Windows starts what is typed", () => {
    const window = (process: string, cls = "Chrome_WidgetWin_1", title = "x") => ({ process, cls, title });
    expect(typingRuns(window("Code.exe"))).toBe(true);
    expect(typingRuns(window("Cursor.exe"))).toBe(true);
    expect(typingRuns(window("idea64.exe", "SunAwtFrame"))).toBe(true);
    expect(typingRuns(window("explorer.exe", "#32770", "Spustit"))).toBe(true);
    // A folder window's address bar starts "cmd" or "calc"; so do Start, search, Task Manager's "Run new task" and launchers.
    expect(typingRuns(window("explorer.exe", "CabinetWClass", "Documents"))).toBe(true);
    expect(typingRuns(window("explorer.exe", "Shell_TrayWnd", ""))).toBe(true);
    for (const program of ["SearchHost.exe", "StartMenuExperienceHost.exe", "SearchApp.exe", "Taskmgr.exe", "PowerToys.PowerLauncher.exe"]) expect([program, typingRuns(window(program, "Windows.UI.Core.CoreWindow"))]).toEqual([program, true]);
    expect(typingRuns(window("notepad.exe", "Notepad"))).toBe(false);
    expect(typingRuns(window("Slack.exe"))).toBe(false);
    // A common Open or Save dialog, whichever program owns it: by its folder view, or by its class and title.
    expect(typingRuns(window("notepad.exe", "#32770", "Open"))).toBe(true);
    expect(typingRuns({ ...window("mspaint.exe", "#32770", "Pick a picture"), shellView: true })).toBe(true);
    expect(typingRuns(window("notepad.exe", "#32770", "Notepad"))).toBe(false);
  });

  test("clicks start programs in Explorer, Start and search, Task Manager, launchers and file dialogs", () => {
    const window = (process: string, cls = "Chrome_WidgetWin_1", title = "x") => ({ process, cls, title });
    for (const one of [window("explorer.exe", "CabinetWClass", "Downloads"), window("StartMenuExperienceHost.exe"), window("SearchHost.exe"), window("Taskmgr.exe"), window("PowerToys.PowerLauncher.exe"), window("notepad.exe", "#32770", "Open"), window("winword.exe", "#32770", "Speichern unter"), window("cmd.exe", "ConsoleWindowClass")]) expect([one, clicksRun(one)]).toEqual([one, true]);
    expect(clicksRun({ ...window("app.exe", "#32770", "Import"), shellView: true })).toBe(true);
    for (const one of [window("notepad.exe", "Notepad"), window("notepad.exe", "#32770", "Notepad"), window("notepad++.exe", "Notepad++", "new 1 - Notepad++"), window("Slack.exe")]) expect([one, clicksRun(one)]).toEqual([one, false]);
  });

  test("clicks in an editor that holds a terminal, other file managers, launchers and Notepad++'s Run box are commands too", () => {
    const window = (process: string, cls = "Chrome_WidgetWin_1", title = "x") => ({ process, cls, title });
    for (const one of [window("Code.exe"), window("Cursor.exe"), window("idea64.exe", "SunAwtFrame"), window("devenv.exe", "HwndWrapper"), window("Everything.exe", "EVERYTHING"), window("7zFM.exe", "FM"), window("TOTALCMD64.EXE", "TTOTAL_CMD"), window("dopus.exe", "dopus.lister"), window("Files.exe", "WinUIDesktopWin32WindowClass"), window("OneCommander.exe", "HwndWrapper"), window("notepad++.exe", "#32770", "Run..."), window("notepad++.exe", "#32770", "Run")]) {
      expect([one, clicksRun(one)]).toEqual([one, true]);
      expect([one, typingRuns(one)]).toEqual([one, true]);
    }
    // Notepad++ itself, and its other dialogs, are an editor like any other.
    for (const one of [window("notepad++.exe", "Notepad++", "new 1 - Notepad++"), window("notepad++.exe", "#32770", "Replace")]) expect([one, clicksRun(one)]).toEqual([one, false]);
  });
});

describe("windows that run code are commands (round 13)", () => {
  const window = (process: string, cls = "Chrome_WidgetWin_1", title = "x") => ({ process, cls, title });

  test("Office's macro editor and list of macros, in whichever program they open", () => {
    for (const one of [window("EXCEL.EXE", "wndclass_desked_gsk", "Microsoft Visual Basic for Applications - Book1"), window("WINWORD.EXE", "wndclass_desked_gsk", "Microsoft Visual Basic for Applications - Normal"), window("acad.exe", "wndclass_desked_gsk", "Microsoft Visual Basic")]) {
      expect([one, typingRuns(one), clicksRun(one)]).toEqual([one, true, true]);
    }
    expect(typingRuns(window("EXCEL.EXE", "bosa_sdm_XL9", "Macro"))).toBe(true);
    expect(clicksRun(window("WINWORD.EXE", "bosa_sdm_msword", "Macros"))).toBe(true);
    // The sheet itself, and Office's other dialogs, are not.
    for (const one of [window("EXCEL.EXE", "XLMAIN", "Book1 - Excel"), window("EXCEL.EXE", "bosa_sdm_XL9", "Format Cells"), window("WINWORD.EXE", "OpusApp", "Macro notes - Word")]) expect([one, typingRuns(one), clicksRun(one)]).toEqual([one, false, false]);
  });

  test("IDLE, gvim, Emacs and the editors that run what is in them", () => {
    for (const program of ["pythonw.exe", "gvim.exe", "emacs.exe", "runemacs.exe", "sublime_text.exe", "rstudio.exe", "spyder.exe", "thonny.exe", "Rgui.exe", "javaw.exe", "regedit.exe", "mmc.exe"]) {
      const one = window(program, "Qt5QWindowIcon", "untitled");
      expect([program, typingRuns(one), clicksRun(one)]).toEqual([program, true, true]);
    }
  });

  test("one list for both: every program app_launch never allows by name runs what is typed into it", () => {
    for (const name of OPEN_ENDED) {
      // Names are compared in lower case: an upper-case entry would never match.
      expect(name).toBe(name.toLowerCase());
      expect([name, typingRuns(window(`${name}.exe`)), clicksRun(window(`${name}.exe`))]).toEqual([name, true, true]);
    }
    expect(OPEN_ENDED.has("r")).toBe(true);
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

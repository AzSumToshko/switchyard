// Very long paths, and paths from untrusted text that name another computer. On Windows, Bun ends
// the whole process (past any catch) when some of its file functions are handed a path of tens of
// thousands of characters; src/files.ts holds the guarded ones, and every file of src/ uses those.
// A path that names a share makes Windows sign in to that computer: where the path is anyone's
// text, it is refused before the file system is asked. Host names end in .invalid, which never
// resolves, so no computer is contacted even if a check were missing.
import { TEST_HOME } from "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync as removeSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { access, accessSync, copyFile, copyFileSync, cp, cpSync, exists, existsSync, LONGEST_NAME, LONGEST_PATH, mkdir, mkdirSync as guardedMkdirSync, programName, rm, rmdir, rmdirSync, rmSync, searchPathFits, spawn, spawnSync, watchFolder, which, whichSoon } from "../src/files";
import { Watcher } from "../src/ide/watch";
import { PathError, projectPath, saveCopy } from "../src/toolbox/outputs";
import { commit } from "../src/gitops";
import { guardedEnv, guardedEnvSync } from "../src/gitguard";
import { GitRunner } from "../src/ide/gitrun";
import { awayGitDir, localPath } from "../src/ide/netlink";
import { git } from "../src/toolbox/git/run";
import { localFolder, projectRoot } from "../src/roots";
import { childEnv, folderFor } from "../src/toolbox/serve";
import { fileSearch } from "../src/toolbox/system/files";

const SRC = resolve(import.meta.dir, "..", "src");
const LONG = `${tmpdir()}\\missing\\${"x".repeat(60_000)}`;
const SHARE = "\\\\nohost.invalid\\share";
const caller = (cwd: string) => ({ key: "test", label: "test", cwd, roots: [cwd] });

describe("the guarded file functions", () => {
  test("a path longer than any file can have is answered without the file system", async () => {
    expect(LONGEST_PATH).toBe(32_000);
    expect(existsSync(LONG)).toBe(false);
    expect(existsSync(Buffer.from(LONG))).toBe(false);
    expect(await exists(LONG)).toBe(false);
    expect(which(LONG)).toBeNull();
    expect(programName(LONG)).toBe(false);
    for (const call of [() => accessSync(LONG), () => rmSync(LONG, { force: true }), () => copyFileSync(join(TEST_HOME, "a"), LONG), () => copyFileSync(LONG, join(TEST_HOME, "a"))]) {
      expect(call).toThrow(expect.objectContaining({ code: "ENAMETOOLONG" }));
    }
    expect(access(LONG)).rejects.toMatchObject({ code: "ENAMETOOLONG" });
    const short = join(TEST_HOME, "a");
    for (const call of [() => guardedMkdirSync(LONG, { recursive: true }), () => guardedMkdirSync(LONG), () => rmdirSync(LONG), () => cpSync(short, LONG, { recursive: true }), () => cpSync(LONG, short)]) {
      expect(call).toThrow(expect.objectContaining({ code: "ENAMETOOLONG" }));
    }
    for (const work of [mkdir(LONG, { recursive: true }), rmdir(LONG), rm(LONG, { recursive: true, force: true }), cp(short, LONG, { recursive: true }), cp(LONG, short), copyFile(short, LONG), copyFile(LONG, short)]) {
      await expect(work).rejects.toMatchObject({ code: "ENAMETOOLONG" });
    }
  });
  test("an ordinary path works as before", async () => {
    const dir = mkdtempSync(join(tmpdir(), "files-"));
    const file = join(dir, "a.txt");
    writeFileSync(file, "hello");
    expect(existsSync(file)).toBe(true);
    expect(await exists(file)).toBe(true);
    expect(await exists(join(dir, "none"))).toBe(false);
    accessSync(file);
    await access(file);
    copyFileSync(file, join(dir, "b.txt"));
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("hello");
    rmSync(join(dir, "b.txt"));
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect(guardedMkdirSync(join(dir, "x", "y"), { recursive: true })).toEndWith(join(dir, "x").slice(-12));
    cpSync(join(dir, "x"), join(dir, "x2"), { recursive: true });
    expect(existsSync(join(dir, "x2", "y"))).toBe(true);
    rmdirSync(join(dir, "x2", "y"));
    await mkdir(join(dir, "p", "q"), { recursive: true });
    await copyFile(file, join(dir, "p", "q", "c.txt"));
    await cp(join(dir, "p"), join(dir, "p2"), { recursive: true });
    expect(readFileSync(join(dir, "p2", "q", "c.txt"), "utf8")).toBe("hello");
    await rm(join(dir, "p2"), { recursive: true });
    await rmdir(join(dir, "x", "y"));
    expect(existsSync(join(dir, "p2")) || existsSync(join(dir, "x", "y"))).toBe(false);
    expect(() => accessSync(join(dir, "none"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(which(process.platform === "win32" ? "cmd" : "sh")).toBeTruthy();
    expect(programName("git")).toBe(true);
  });

  // The real functions with a path of 60,000 characters, in a process of their own: before, each of
  // these ended Bun there and then. The child says "survived" when it got to the end.
  test.skipIf(process.platform !== "win32")("a very long path no longer ends the process", () => {
    const at = (file: string) => JSON.stringify(join(SRC, file).replaceAll("\\", "/"));
    const code = `
      const f = await import(${at("files.ts")});
      const rows = await import(${at("docker/rows.ts")});
      const roots = await import(${at("roots.ts")});
      const long = ${JSON.stringify(`${tmpdir()}\\missing\\`)} + "x".repeat(60000);
      const out = [];
      const tried = async (name, work) => { try { out.push(name + "=" + JSON.stringify(await work())); } catch (e) { out.push(name + "!" + (e.code ?? e.message)); } };
      await tried("existsSync", () => f.existsSync(long));
      await tried("accessSync", () => f.accessSync(long));
      await tried("access", () => f.access(long));
      await tried("exists", () => f.exists(long));
      await tried("rmSync", () => f.rmSync(long, { force: true }));
      await tried("copyFileSync", () => f.copyFileSync(long, long + "c"));
      await tried("which", () => f.which(long));
      await tried("mkdirSync", () => f.mkdirSync(long, { recursive: true }));
      await tried("rmdirSync", () => f.rmdirSync(long));
      await tried("cpSync", () => f.cpSync(long, long + "c", { recursive: true }));
      await tried("mkdir", () => f.mkdir(long, { recursive: true }));
      await tried("rmdir", () => f.rmdir(long));
      await tried("rm", () => f.rm(long, { recursive: true, force: true }));
      await tried("cp", () => f.cp(long, long + "c", { recursive: true }));
      await tried("copyFile", () => f.copyFile(long, long + "c"));
      const labels = { "com.docker.compose.project": "shop", "com.docker.compose.project.config_files": long, "com.docker.compose.project.working_dir": long };
      await tried("stackRows", () => rows.stackRows([], [], [...rows.knownFrom([{ Id: "a", Labels: labels }]), { name: "saved", files: [long], folder: long, seenAt: 0 }], f.existsSync).map((row) => row.fileMissing));
      await tried("localFolder", () => roots.localFolder(long));
      console.log(out.join(" "));
      console.log("survived");
    `;
    const child = Bun.spawnSync([process.execPath, "-e", code], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const said = child.stdout.toString();
    expect(said).toContain("survived");
    expect(child.exitCode).toBe(0);
    expect(said).toContain("existsSync=false accessSync!ENAMETOOLONG access!ENAMETOOLONG exists=false rmSync!ENAMETOOLONG copyFileSync!ENAMETOOLONG which=null mkdirSync!ENAMETOOLONG rmdirSync!ENAMETOOLONG cpSync!ENAMETOOLONG mkdir!ENAMETOOLONG rmdir!ENAMETOOLONG rm!ENAMETOOLONG cp!ENAMETOOLONG copyFile!ENAMETOOLONG stackRows=[true,true] localFolder=false");
  });

  // Starting a program ends Bun when its name is longer than any file can have, or when a bare name
  // is looked up in a PATH with a folder that long (in Bun.which too, which reads the process's own
  // PATH when none is given). The guarded ones refuse; the total length of a PATH does not matter.
  test("a program's name, or a folder of PATH, too long to start is refused", () => {
    const folder = `C:\\${"x".repeat(LONGEST_PATH + 1)}`;
    expect(searchPathFits(`${folder};C:\\Windows`)).toBe(false);
    expect(searchPathFits(Array.from({ length: 4000 }, (_, n) => `C:\\folder${n}`).join(";"))).toBe(true);
    expect(searchPathFits(undefined)).toBe(true);
    expect(which("cmd", { PATH: `${folder};C:\\Windows\\System32` })).toBeNull();
    for (const call of [() => spawnSync(LONG, []), () => spawn(LONG, []), () => spawnSync("whoami", [], { env: { PATH: folder } }), () => spawn("whoami", [], { env: { Path: folder } })]) {
      expect(call).toThrow(expect.objectContaining({ code: "ENAMETOOLONG" }));
    }
    // What an agent passes as a PATH for proc_start, serve_start or term_open is refused, without its text.
    expect(() => childEnv({ PATH: folder })).toThrow(/^PATH holds a folder longer than any folder can have/);
    expect(() => childEnv({ Path: `C:\\a;${folder}` })).not.toThrow(/xxxx/);
    expect(childEnv({ PATH: "C:\\a;C:\\b" }).PATH).toBe("C:\\a;C:\\b");
    expect(spawnSync(process.execPath, ["-e", "process.stdout.write('ok')"], { encoding: "utf8" }).stdout).toBe("ok");
  });

  // A folder that fits alone may not fit with the name added: 31,990 + 900 ended Bun, as did
  // 20,000 + 13,000 (16/2.2). A bare name longer than any file's name is refused, and each folder
  // is checked with the name, so a folder of LONGEST_PATH plus any name that is taken fits.
  test("a bare program name longer than a file's name is refused, and a folder is checked with the name", () => {
    const name = "n".repeat(LONGEST_NAME + 1);
    expect(programName(name)).toBe(false);
    expect(programName("n".repeat(LONGEST_NAME))).toBe(true);
    expect(programName(`C:\tools\${name}.exe`)).toBe(true);
    const folder = `C:\${"x".repeat(LONGEST_PATH - 3)}`;
    expect(searchPathFits(folder)).toBe(true);
    expect(searchPathFits(folder, "n".repeat(LONGEST_NAME))).toBe(true);
    expect(searchPathFits(folder, name)).toBe(false);
    expect(searchPathFits(`C:\${"x".repeat(20_000)}`, "n".repeat(13_000))).toBe(false);
    expect(which(name, { PATH: "C:\\Windows\\System32" })).toBeNull();
    expect(which("n".repeat(900), { PATH: `C:\${"x".repeat(31_987)}` })).toBeNull();
    for (const call of [() => spawnSync(name, []), () => spawn(name, []), () => spawnSync("n".repeat(900), [], { env: { PATH: `C:\${"x".repeat(31_987)}` } })]) {
      expect(call).toThrow(expect.objectContaining({ code: "ENAMETOOLONG" }));
    }
  });

  // The guarded functions with the review's pairs, in a process of their own: none may end it. A
  // relative program path with a folder part is looked up in the folder it starts in, which Bun
  // ended on as well when the two passed 32,767 (17/2.4: 31,990 + sub\ + 900, 20,000 + 13,000).
  test.skipIf(process.platform !== "win32")("a long folder with a long name added no longer ends the process", () => {
    const at = JSON.stringify(join(SRC, "files.ts").replaceAll("\\", "/"));
    const code = `
      const f = await import(${at});
      const out = [];
      const tried = (work) => { try { work(); return "ran"; } catch (e) { return e.code ?? "threw"; } };
      for (const [size, length] of [[31990, 900], [32000, 800], [20000, 13000], [31990, 5], [16000, 16000]]) {
        const env = { PATH: "C:\\\\" + "x".repeat(size - 3) };
        const name = "n".repeat(length);
        out.push([size, length, f.which(name, env), tried(() => f.spawnSync(name, [], { env })), tried(() => f.spawn(name, [], { env }).on("error", () => {}))].join(":"));
      }
      for (const [size, length, slash] of [[31990, 900, "\\\\"], [20000, 13000, "\\\\"], [31990, 900, "/"], [32600, 104, "\\\\"]]) {
        const cwd = "C:\\\\" + "x".repeat(size - 3);
        const program = "sub" + slash + "n".repeat(length);
        out.push(["cwd", size, length, f.which(program, { cwd }), tried(() => f.spawnSync(program, [], { cwd })), tried(() => f.spawn(program, [], { cwd }).on("error", () => {}))].join(":"));
      }
      // A short one is still started, and fails only as a missing program does.
      const short = f.spawnSync("sub\\\\missing.exe", [], { cwd: ${JSON.stringify(tmpdir())} });
      out.push("short:" + (short.error?.code ?? short.status));
      console.log(out.join(" "));
      console.log("survived");
    `;
    const child = Bun.spawnSync([process.execPath, "-e", code], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const said = child.stdout.toString();
    expect(said).toContain("survived");
    expect(said).toContain("31990:900::ENAMETOOLONG:ENAMETOOLONG 32000:800::ENAMETOOLONG:ENAMETOOLONG 20000:13000::ENAMETOOLONG:ENAMETOOLONG");
    expect(said).toContain("cwd:31990:900::ENAMETOOLONG:ENAMETOOLONG cwd:20000:13000::ENAMETOOLONG:ENAMETOOLONG cwd:31990:900::ENAMETOOLONG:ENAMETOOLONG cwd:32600:104::ENAMETOOLONG:ENAMETOOLONG short:ENOENT");
  });

  // The same in a process of its own, where each of these used to end Bun; and a folder more than
  // 4,096 characters deep, which readdir with both recursive and withFileTypes ends Bun on. The
  // forms the lint below allows (recursive alone, or one level at a time) go through it.
  test.skipIf(process.platform !== "win32")("starting programs and reading deep folders no longer end the process", () => {
    const at = (file: string) => JSON.stringify(join(SRC, file).replaceAll("\\", "/"));
    const code = `
      const f = await import(${at("files.ts")});
      const serve = await import(${at("toolbox/serve.ts")});
      const fs = await import("node:fs");
      const { join } = await import("node:path");
      const folder = "C:\\\\" + "x".repeat(40000);
      const name = "C:\\\\" + "y".repeat(40000);
      const out = [];
      const tried = async (label, work) => { try { out.push(label + "=" + JSON.stringify(await work())); } catch (e) { out.push(label + "!" + (e.code ?? e.message.slice(0, 19))); } };
      await tried("which", () => f.which("whoami", { PATH: folder + ";C:\\\\Windows\\\\System32" }));
      const own = process.env.PATH;
      process.env.PATH = folder;
      await tried("whichOwn", () => f.which("whoami"));
      process.env.PATH = own;
      await tried("spawnSyncName", () => f.spawnSync(name, []).status);
      await tried("spawnName", () => f.spawn(name, []).pid);
      await tried("spawnSyncPath", () => f.spawnSync("whoami", [], { env: { ...process.env, PATH: folder } }).status);
      await tried("spawnPath", () => f.spawn("whoami", [], { env: { Path: folder } }).pid);
      await tried("childEnv", () => serve.childEnv({ PATH: folder }));
      const base = fs.mkdtempSync(join(${JSON.stringify(tmpdir())}, "deep-"));
      let deep = base;
      while (deep.length - base.length < 4300) deep = join(deep, "d".repeat(200));
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(join(deep, "f.txt"), "x");
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((one) => (one.isDirectory() ? walk(join(dir, one.name)) : [one.name]));
      await tried("recursive", () => fs.readdirSync(base, { recursive: true }).length);
      await tried("walk", () => walk(base));
      fs.rmSync(base, { recursive: true, force: true });
      console.log(out.join(" "));
      console.log("survived");
    `;
    const child = Bun.spawnSync([process.execPath, "-e", code], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const said = child.stdout.toString();
    expect(said).toContain("survived");
    expect(child.exitCode).toBe(0);
    expect(said).toContain("which=null whichOwn=null spawnSyncName!ENAMETOOLONG spawnName!ENAMETOOLONG spawnSyncPath!ENAMETOOLONG spawnPath!ENAMETOOLONG childEnv!PATH holds a folder recursive=23 walk=[\"f.txt\"]");
  });
});

describe("paths from untrusted text", () => {
  // A copy an agent asks for (browser_screenshot save_to, http_request, docker, blender) goes
  // through projectPath: a path of 34,000 characters used to reach a recursive mkdir that ended Bun.
  test("a copy saved to a path too long for Windows is refused before the file system is asked", () => {
    const dir = mkdtempSync(join(tmpdir(), "files-"));
    const file = join(dir, "shot.png");
    writeFileSync(file, "png");
    const long = `${"a/".repeat(17_000)}b.png`;
    expect(() => saveCopy(caller(dir), file, long)).toThrow(PathError);
    expect(() => saveCopy(caller(dir), file, long)).toThrow("too long");
    expect(() => projectPath(caller(dir), join(dir, "x".repeat(LONGEST_PATH)))).toThrow(PathError);
    // Short enough by itself, too long with the folder in front.
    expect(() => projectPath(caller(dir), "x".repeat(LONGEST_PATH - 2))).toThrow("with its folder");
    expect(saveCopy(caller(dir), file, "copies/shot.png")).toBe(join(dir, "copies", "shot.png"));
    expect(readFileSync(join(dir, "copies", "shot.png"), "utf8")).toBe("png");
  });
  test("only a plain path on this computer's drives, and not too long, is taken", () => {
    for (const path of [`${SHARE}\\a`, "//nohost.invalid/share/a", "\\/nohost.invalid/share/a", "\\\\?\\UNC\\nohost.invalid\\share\\a", "\\\\.\\pipe\\a", "\\??\\UNC\\nohost.invalid\\a", "\\\\?\\C:\\a", "\\a", "a", LONG]) {
      expect(localPath(path)).toBe(false);
    }
    expect(localPath(`C:\\${"x".repeat(1100)}`, 1024)).toBe(false);
    expect(localPath(tmpdir())).toBe(true);
    expect(localFolder(LONG)).toBe(false);
    expect(localFolder(tmpdir())).toBe(true);
  });
  test("a folder a tool is asked to run or search in is refused when it is on another computer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "files-"));
    expect(() => folderFor(caller(dir), `${SHARE}\\app`)).toThrow("not a folder on this computer's drives");
    expect(() => folderFor(caller(dir), "//nohost.invalid/share/app")).toThrow("not a folder on this computer's drives");
    expect(() => folderFor(caller(dir), LONG)).toThrow("not a folder on this computer's drives");
    expect(folderFor(caller(dir), ".")).toBe(dir);
    // Refused before the search starts, so no search program is needed.
    expect(fileSearch({} as never, caller(dir), { folder: `${SHARE}\\docs` })).rejects.toThrow("not a folder on this computer's drives");
  });
  test("a .git file that names a git folder on another computer is not followed", () => {
    const dir = mkdtempSync(join(tmpdir(), "files-"));
    const copy = join(dir, "copy");
    mkdirSync(copy);
    writeFileSync(join(copy, ".git"), `gitdir: ${SHARE}\\shop\\.git\\worktrees\\copy\n`);
    // The temporary folder can be named short (RUNNER~1) where projectRoot gives the long name.
    expect(projectRoot(copy).toLowerCase()).toBe(realpathSync.native(copy).toLowerCase());
  });
  // Git itself follows a .git file (and a git folder's commondir) as it starts, so no git is
  // started in such a folder: by the editor, the git tools, the commit dialog, or anything that
  // takes its settings from src/gitguard.ts (14th review).
  test.skipIf(process.platform !== "win32")("git is not started where a .git file or commondir names a place on another computer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "files-"));
    const copy = join(dir, "copy");
    mkdirSync(join(copy, "src"), { recursive: true });
    writeFileSync(join(copy, ".git"), `gitdir: ${SHARE}\\shop\\.git\\worktrees\\copy\n`);
    expect(awayGitDir(copy)).toBe(`${SHARE}\\shop\\.git\\worktrees\\copy`);
    expect(awayGitDir(join(copy, "src"))).toBeString();
    // A linked worktree's own git folder here, whose commondir names a share.
    const linked = join(dir, "linked");
    const gitdir = join(dir, "main.git", "worktrees", "linked");
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${gitdir}\n`);
    writeFileSync(join(gitdir, "commondir"), `${SHARE}\\main.git\n`);
    expect(awayGitDir(linked)).toBe(`${SHARE}\\main.git`);
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    expect(awayGitDir(linked)).toBeUndefined();
    // Device forms count as another computer too.
    writeFileSync(join(copy, ".git"), "gitdir: \\\\?\\UNC\\nohost.invalid\\share\\x\n");
    expect(awayGitDir(copy)).toBeString();
    // A .git folder, or no .git at all, starts git as before.
    expect(awayGitDir(dir)).toBeUndefined();
    const plain = join(dir, "plain");
    mkdirSync(join(plain, ".git"), { recursive: true });
    expect(awayGitDir(plain)).toBeUndefined();
    writeFileSync(join(copy, ".git"), `gitdir: ${SHARE}\\shop\\.git\n`);
    expect(() => guardedEnvSync(copy, ["status"])).toThrow(/not on this computer's drives/);
    await expect(guardedEnv(copy, ["log"])).rejects.toThrow(/not on this computer's drives/);
    await expect(git(copy, ["status"])).rejects.toThrow(/not on this computer's drives/);
    await expect(commit(copy, ["a.txt"], { message: "x" })).rejects.toThrow();
    const runner = new GitRunner({ paths: () => [copy] } as never, { of: () => ({ trusted: true }) } as never, async () => false);
    expect(await runner.run(copy, copy, ["status"]).then((ran) => ran.err, (err: Error) => err.message)).toMatch(/not on this computer's drives/);
  });
});

// On Windows, Bun's watcher of a folder that is then deleted repeats one event without end (about
// 700 in 1.5 s, a core kept busy) and gives no "error". watchFolder closes it at the first such event.
describe("watching a folder that is deleted", () => {
  const until = async (done: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(25);
  };

  for (const recursive of [true, false]) {
    test(`the watcher closes and stays quiet${recursive ? ", watching inside folders too" : ""}`, async () => {
      const base = mkdtempSync(join(tmpdir(), "sy-watch-"));
      const folder = join(base, "watched");
      mkdirSync(folder);
      const files: string[] = [];
      let ended = 0;
      const watcher = watchFolder(folder, { recursive }, (_event, file) => files.push(file), () => ended++);
      try {
        writeFileSync(join(folder, "a.txt"), "a");
        await until(() => files.length > 0, 2000);
        expect(files).toContain("a.txt");
        removeSync(folder, { recursive: true, force: true });
        await until(() => ended > 0, 2000);
        expect(ended).toBe(1);
        const heard = files.length;
        expect(heard).toBeLessThan(20);
        // Nothing more is heard once it has ended.
        await Bun.sleep(300);
        expect(files.length).toBe(heard);
        expect(ended).toBe(1);
      } finally {
        watcher.close();
        removeSync(base, { recursive: true, force: true });
      }
    }, 10_000);
  }

  // Bun 1.3.14 gave two watches of one path one watcher, set up by the first: a trigger's watch of
  // a project's top folder left the Code page's watch of the same folder deaf to its subfolders.
  test("a watch without subfolders does not make a later one of the same folder deaf to them", async () => {
    const folder = mkdtempSync(join(tmpdir(), "sy-watch-"));
    mkdirSync(join(folder, "sub"));
    const flat: string[] = [], deep: string[] = [];
    const first = watchFolder(folder, { recursive: false }, (_event, file) => flat.push(file), () => {});
    const second = watchFolder(folder, { recursive: true }, (_event, file) => deep.push(file), () => {});
    try {
      await Bun.sleep(100);
      writeFileSync(join(folder, "top.log"), "x");
      writeFileSync(join(folder, "sub", "a.txt"), "x");
      await until(() => deep.includes(join("sub", "a.txt")) && flat.includes("top.log"), 3000);
      expect(deep).toContain(join("sub", "a.txt"));
      expect(flat).toContain("top.log");
      expect(flat).not.toContain(join("sub", "a.txt"));
    } finally {
      first.close();
      second.close();
      removeSync(folder, { recursive: true, force: true });
    }
  }, 10_000);

  // Bun 1.3.14 on Windows often names only the folder when a file in it is first written ("css",
  // never "css\\a.css"); the editor then showed the old text. Told as Bun tells it here.
  test("a folder named alone brings the files just written in it, and only those", async () => {
    const root = mkdtempSync(join(tmpdir(), "sy-watch-"));
    mkdirSync(join(root, "css"));
    writeFileSync(join(root, "css", "old.css"), "a");
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(root, "css", "old.css"), old, old);
    const watcher = new Watcher();
    try {
      const start = (await watcher.since(0, 0)).next;
      writeFileSync(join(root, "css", "a.css"), "b");
      (watcher as unknown as { saw(root: string, file: string): void }).saw(root, "css");
      const news = await watcher.since(start, 2000);
      expect(news.events.flatMap((event) => event.paths ?? []).sort()).toEqual(["css", "css/a.css"]);
      // With the file named as well, the folder is not looked into.
      const next = news.next;
      writeFileSync(join(root, "css", "b.css"), "c");
      (watcher as unknown as { saw(root: string, file: string): void }).saw(root, "css");
      (watcher as unknown as { saw(root: string, file: string): void }).saw(root, "css\\b.css");
      expect((await watcher.since(next, 2000)).events.flatMap((event) => event.paths ?? []).sort()).toEqual(["css", "css/b.css"]);
    } finally {
      watcher.stop();
      removeSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  test("the editor is told to look at a deleted folder again, and stops watching it", async () => {
    const base = mkdtempSync(join(tmpdir(), "sy-watch-"));
    const root = join(base, "project");
    mkdirSync(root);
    const watcher = new Watcher();
    try {
      watcher.sync([root]);
      const start = (await watcher.since(0, 0)).next;
      removeSync(root, { recursive: true, force: true });
      let news = await watcher.since(start, 2000);
      for (const end = Date.now() + 2000; !news.events.some((event) => event.type === "fs" && !event.paths) && Date.now() < end; ) news = await watcher.since(start, 200);
      expect(news.events).toContainEqual({ seq: expect.any(Number), type: "fs", root });
      // One event for the folder, not one per repeat.
      await Bun.sleep(300);
      expect((await watcher.since(start, 0)).events.length).toBeLessThan(5);
    } finally {
      watcher.stop();
      removeSync(base, { recursive: true, force: true });
    }
  }, 10_000);
});

// Every file of src/ takes these functions from src/files.ts. A new import straight from node:fs
// would bring the crash back, so it fails here. fs.watch is taken as watchFolder, which closes the
// watcher of a deleted folder that would otherwise keep a core busy.
test("no file of src/ uses the unguarded functions", () => {
  // The callback forms of the promise ones (fs.rm, fs.cp...) end Bun too, so the names are refused
  // from either module. fs.promises is the whole of fs/promises under another name.
  const GUARDED = new Set(["existsSync", "accessSync", "rmSync", "copyFileSync", "exists", "access", "mkdirSync", "rmdirSync", "cpSync", "mkdir", "rmdir", "rm", "cp", "copyFile", "promises", "watch"]);
  const wrong: string[] = [];
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []));
  const files = walk(SRC);
  expect(files.length).toBeGreaterThan(100);
  for (const file of files) {
    const name = relative(SRC, file).replaceAll("\\", "/");
    if (name === "files.ts") continue;
    // Comments may name them.
    const text = readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
    for (const [, names = "", from] of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']((?:node:)?fs(?:\/promises)?)["']/g)) {
      const taken = names.split(",").map((one) => one.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter((one) => GUARDED.has(one));
      if (taken.length) wrong.push(`${name}: ${taken.join(", ")} from ${from}`);
    }
    if (/import\s+(?:\*\s+as\s+)?\w+\s+from\s*["'](?:node:)?fs(?:\/promises)?["']|require\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/.test(text)) wrong.push(`${name}: the whole of fs`);
    if (/\bBun\.which\b/.test(text)) wrong.push(`${name}: Bun.which`);
    // At run time too: await import("node:fs") gives the same functions (require is refused above).
    // A type named through import("node:fs").Dirent is not.
    if (/\bimport\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)(?!\s*\.\s*[A-Z])/.test(text)) wrong.push(`${name}: import("fs") at run time`);
    wrong.push(...startsAndDeepReads(text).map((what) => `${name}: ${what}`));
  }
  expect(wrong).toEqual([]);
});

/**
 * What else ends Bun and is refused in src/: child_process's ways to start a program (spawn and
 * spawnSync are taken from src/files.ts; types may still be named), and a readdir call with both
 * recursive and withFileTypes. Options in a variable are not seen; they are written in the call
 * everywhere in src/.
 */
function startsAndDeepReads(text: string): string[] {
  const wrong: string[] = [];
  const STARTS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
  for (const [, names = ""] of text.matchAll(/import\s+\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g)) {
    const taken = names.split(",").map((one) => one.trim()).filter((one) => !one.startsWith("type ")).map((one) => one.split(/\s+as\s+/)[0]!).filter((one) => STARTS.has(one));
    if (taken.length) wrong.push(`${taken.join(", ")} from child_process`);
  }
  if (/import\s+(?:\*\s+as\s+)?\w+\s+from\s*["'](?:node:)?child_process["']|require\(\s*["'](?:node:)?child_process["']\s*\)|\bimport\(\s*["'](?:node:)?child_process["']\s*\)(?!\s*\.\s*[A-Z])/.test(text)) wrong.push("the whole of child_process");
  for (const call of text.matchAll(/\breaddir(?:Sync)?\s*\(/g)) {
    let depth = 1;
    let end = call.index + call[0].length;
    for (; end < text.length && depth; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
    const args = text.slice(call.index + call[0].length, end);
    if (/\brecursive\b/.test(args) && /\bwithFileTypes\b/.test(args)) wrong.push("readdir with both recursive and withFileTypes");
  }
  return wrong;
}

test("the lint sees a program started from child_process, and a deep readdir", () => {
  expect(startsAndDeepReads(`import { spawn } from "node:child_process";`)).toEqual(["spawn from child_process"]);
  expect(startsAndDeepReads(`import { execFileSync as run, type ChildProcess } from "child_process";`)).toEqual(["execFileSync from child_process"]);
  expect(startsAndDeepReads(`import * as cp from "node:child_process";`)).toEqual(["the whole of child_process"]);
  expect(startsAndDeepReads(`import type { ChildProcess } from "node:child_process";\nimport { type SpawnOptions } from "node:child_process";`)).toEqual([]);
  expect(startsAndDeepReads(`readdirSync(dir, {\n  withFileTypes: true,\n  recursive: true,\n})`)).toEqual(["readdir with both recursive and withFileTypes"]);
  expect(startsAndDeepReads(`await readdir(join(a, b), { recursive: true, withFileTypes: true })`)).toHaveLength(1);
  expect(startsAndDeepReads(`readdirSync(dir, { recursive: true }); readdirSync(join(dir, "x"), { withFileTypes: true })`)).toEqual([]);
});

// The daemon finds each agent's program every time it lists the agents; a search of a long PATH
// took milliseconds each, so what was found is remembered for a minute, and for no longer than PATH.
test("a program found in PATH is remembered, but a changed PATH is searched again", () => {
  const saved = process.env.PATH;
  const first = mkdtempSync(join(tmpdir(), "switchyard-which-a-")), second = mkdtempSync(join(tmpdir(), "switchyard-which-b-"));
  const name = `sy-which-${process.pid}`;
  const program = join(first, `${name}.cmd`);
  writeFileSync(program, "@echo off\r\n");
  try {
    process.env.PATH = first;
    expect(whichSoon(name)?.toLowerCase()).toBe(program.toLowerCase());
    // Removed: remembered all the same, within the minute.
    removeSync(program);
    expect(whichSoon(name)?.toLowerCase()).toBe(program.toLowerCase());
    process.env.PATH = second;
    expect(whichSoon(name)).toBeNull();
  } finally {
    process.env.PATH = saved;
    removeSync(first, { recursive: true, force: true });
    removeSync(second, { recursive: true, force: true });
  }
});

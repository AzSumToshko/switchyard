// Very long paths. On Windows, Bun ends the whole process (past any catch) when some of its file
// functions are handed a path of tens of thousands of characters; src/files.ts holds the guarded
// ones, and every file of src/ uses those.
import { TEST_HOME } from "./home";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { access, accessSync, copyFileSync, exists, existsSync, LONGEST_PATH, programName, rmSync, which } from "../src/files";
import { localFolder } from "../src/roots";

const SRC = resolve(import.meta.dir, "..", "src");
const LONG = `${tmpdir()}\\missing\\${"x".repeat(60_000)}`;

describe("the guarded file functions", () => {
  test("a path longer than any file can have is answered without the file system", async () => {
    expect(LONGEST_PATH).toBe(32_000);
    expect(existsSync(LONG)).toBe(false);
    expect(existsSync(Buffer.from(LONG))).toBe(false);
    expect(await exists(LONG)).toBe(false);
    expect(which(LONG)).toBeNull();
    expect(programName(LONG)).toBe(false);
    expect(localFolder(LONG)).toBe(false);
    for (const call of [() => accessSync(LONG), () => rmSync(LONG, { force: true }), () => copyFileSync(join(TEST_HOME, "a"), LONG), () => copyFileSync(LONG, join(TEST_HOME, "a"))]) {
      expect(call).toThrow(expect.objectContaining({ code: "ENAMETOOLONG" }));
    }
    expect(access(LONG)).rejects.toMatchObject({ code: "ENAMETOOLONG" });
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
    expect(said).toContain("existsSync=false accessSync!ENAMETOOLONG access!ENAMETOOLONG exists=false rmSync!ENAMETOOLONG copyFileSync!ENAMETOOLONG which=null stackRows=[true,true] localFolder=false");
  });
});

// Every file of src/ takes these functions from src/files.ts. A new import straight from node:fs
// would bring the crash back, so it fails here.
test("no file of src/ uses the unguarded functions", () => {
  const GUARDED = new Set(["existsSync", "accessSync", "rmSync", "copyFileSync", "exists", "access"]);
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
  }
  expect(wrong).toEqual([]);
});

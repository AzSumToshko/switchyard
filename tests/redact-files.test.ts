// The commit scan (src/toolbox/git/judge.ts) over whole real files, as a commit of each would be
// read: lock files of npm, bun, pnpm and yarn, manifests, .NET's configuration and project files,
// Gradle's build files and locale files (tests/secret-files, excerpts as those tools write them),
// and every file this repository tracks outside tests/. None may be refused, but for the few lines
// listed below, each with why.
import "./home";
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../src/reportkit";
import { holdsSecret, secretsInPatch } from "../src/toolbox/git/scan";

const ROOT = join(import.meta.dir, "..");
const FIXTURES = join(import.meta.dir, "secret-files");

/** The lines of a file the commit scan refuses when the whole file is added, as git diff gives it. */
function refusedLines(file: string, text: string): number[] {
  const lines = text.split("\n");
  const patch = `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`;
  return secretsInPatch(patch).flatMap((hit) => hit.lines);
}

describe("real files of the kinds the twelfth review found refused", () => {
  for (const name of readdirSync(FIXTURES)) {
    test(name, () => {
      const text = readFileSync(join(FIXTURES, name), "utf8");
      expect(refusedLines(name, text)).toEqual([]);
      expect(holdsSecret(text, name)).toBe(false);
      // Nothing in them looks like a secret, so a report shows them as they are.
      expect(redact(text)).toBe(text);
    });
  }
});

/**
 * Lines of this repository the scan refuses, each kept on purpose: [file, a part of the line, why].
 * A line is allowed when it holds the part named for its file.
 */
const ALLOWED: [string, string, string][] = [
  ["dev/phone-dev.ts", '"set-cookie": "switchyard_session=preview', "the phone page's dev server sets a made-up session cookie, written as a real one is"],
  ["docs/tools-terminal.md", 'DB_PASSWORD: "shop-db"', "names a stored secret (shop-db) where a password would be written; the example is of exactly that"],
  ["src/toolbox/terminal/index.ts", '"DB_PASSWORD": "shop-db"', "the same example, in the tool's description for agents"],
  ["src/custom.ts", '|| "switchyard-local"', "a fixed stand-in key for a local model server that needs none, given where a key would be"],
];

describe("this repository's own files", () => {
  test("the commit scan refuses none outside tests/, but for the lines allowed above", () => {
    const listed = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "-z"], { stdout: "pipe", stderr: "pipe" });
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout.toString().split("\0").filter((file) => file && !file.startsWith("tests/"));
    expect(files.length).toBeGreaterThan(500);
    const refused: string[] = [];
    for (const file of files) {
      let bytes: Buffer;
      try {
        if (statSync(join(ROOT, file)).size > 3_000_000) continue;
        bytes = readFileSync(join(ROOT, file));
      } catch {
        continue;
      }
      // Binary files (pictures, icons, sounds) are no text to read a line at a time.
      if (bytes.subarray(0, 8000).includes(0)) continue;
      const text = bytes.toString("utf8");
      const lines = text.split("\n");
      for (const number of refusedLines(file, text)) {
        const line = lines[number - 1] ?? "";
        if (!ALLOWED.some(([allowed, part]) => allowed === file && line.includes(part))) refused.push(`${file}:${number}: ${line.trim().slice(0, 160)}`);
      }
    }
    expect(refused).toEqual([]);
  }, 600_000);
});

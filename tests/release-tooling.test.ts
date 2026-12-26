// The release workflow and the script that publishes a release: the Rust they build with is
// fixed, only a commit on main is released, a build run again hands its own files on, and the
// update's notes end at a whole sentence. The files are read as text; nothing is run but the
// notes' own script.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("the workflows build with the Rust named in app/rust-toolchain.toml", () => {
  const pinned = /channel = "(\d+\.\d+\.\d+)"/.exec(read("app/rust-toolchain.toml"))?.[1];
  expect(pinned).toBeString();
  for (const workflow of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const named = [...read(workflow).matchAll(/toolchain: (\S+)/g)].map((match) => match[1]);
    expect(named.length, workflow).toBeGreaterThan(0);
    for (const name of named) expect(name, workflow).toBe(pinned);
  }
});

test("only a tagged commit on prod is released, and each attempt's build is handed on under its own key", () => {
  const release = read(".github/workflows/release.yml");
  const test = release.slice(release.indexOf("  test:"), release.indexOf("  build:"));
  expect(test).toContain("fetch-depth: 0");
  expect(test).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/prod');
  expect(release).toContain("key: release-${{ github.run_id }}-${{ github.run_attempt }}");
  expect(release).toContain("restore-keys: release-${{ github.run_id }}-");
});

const python = Bun.which("python") ?? Bun.which("python3");
const notesOf = (markdown: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), "switchyard-notes-")), "notes.md");
  writeFileSync(file, markdown);
  return Bun.spawnSync([python!, join(root, "tools", "lib", "update-notes.py"), "--text", file], { stdout: "pipe" }).stdout.toString().trim();
};

test.skipIf(!python)("the update's notes are the first paragraph, cut after a whole sentence", () => {
  expect(read(".github/workflows/release.yml")).toContain("python tools/lib/update-notes.py release/latest.json notes.md");
  expect(notesOf("Short and **clear**.\nSecond line.\n\n### Fixed\n- a thing\n")).toBe("Short and clear. Second line.");
  const long = `${"This sentence is about forty characters. ".repeat(20)}`;
  const cut = notesOf(long);
  expect(cut.length).toBeLessThanOrEqual(600);
  expect(cut.endsWith("characters.")).toBe(true);
  // One long sentence is cut after a whole word, with an ellipsis.
  const words = notesOf(`${"word ".repeat(200)}end.`);
  expect(words.length).toBeLessThanOrEqual(600);
  expect(words).toMatch(/word…$/);
  // No opening paragraph: the list's items, each ended as a sentence.
  expect(notesOf("### Fixed\n- one thing\n- another thing.\n")).toBe("Fixed. one thing. another thing.");
});

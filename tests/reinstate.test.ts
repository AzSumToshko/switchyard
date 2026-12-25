// A manual upgrade puts back what the old uninstaller took out (src/reinstate.ts, app/tools/hooks.nsh).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hooksToRestore, readSnapshot, toolsToRestore } from "../src/reinstate";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

test("only what was set up before is set up again, by known names only", () => {
  expect(hooksToRestore([{ tool: "claude", state: "installed" }, { tool: "codex", state: "missing" }, { tool: "cursor", state: "outdated" }, { tool: "evil", state: "installed" }])).toEqual(["claude", "cursor"]);
  expect(hooksToRestore([{ tool: "codex", state: "unreadable" }])).toEqual([]);
  expect(toolsToRestore([{ id: "claude", installed: true }, { id: "zed", installed: true }, { id: "codex", installed: false }, { id: "../x", installed: true }])).toEqual(["claude", "zed"]);
  // What an older copy prints, or nothing at all, sets up nothing.
  for (const snapshot of [null, "Usage: ...", {}, [null, 1, "claude"]]) {
    expect(hooksToRestore(snapshot)).toEqual([]);
    expect(toolsToRestore(snapshot)).toEqual([]);
  }
});

test("a snapshot that is missing or not JSON reads as nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-reinstate-"));
  writeFileSync(join(dir, "bad.json"), "Unknown command \"coord\".");
  writeFileSync(join(dir, "bom.json"), "﻿[]");
  expect(readSnapshot(join(dir, "missing.json"))).toBeNull();
  expect(readSnapshot(join(dir, "bad.json"))).toBeNull();
  expect(readSnapshot(join(dir, "bom.json"))).toEqual([]);
});

test("coord restore puts the hooks back in a temporary home, only for the tools that had them", () => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-restorehome-"));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "hooks.json"), '{\n  "hooks": {}\n}\n');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, "coord", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const before = join(home, "coord-before.json");
  writeFileSync(before, JSON.stringify([{ tool: "claude", state: "missing" }, { tool: "codex", state: "installed" }, { tool: "cursor", state: "missing" }]));
  expect(run("restore", before).exitCode).toBe(0);
  expect(JSON.parse(run("status", "--json").stdout.toString()).map((one: { state: string }) => one.state)).toEqual(["missing", "installed", "missing"]);
  // Twice changes nothing.
  const once = readFileSync(join(home, ".codex", "hooks.json"), "utf8");
  run("restore", before);
  expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toBe(once);
});

test("tools restore registers the tools server again where it was, and nowhere else", () => {
  const home = mkdtempSync(join(tmpdir(), "switchyard-restoretools-"));
  mkdirSync(join(home, ".cursor"));
  writeFileSync(join(home, ".cursor", "mcp.json"), "{}\n");
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), "");
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: join(home, "AppData", "Roaming"), CLAUDE_CONFIG_DIR: home, CODEX_HOME: join(home, ".codex") };
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, CLI, "tools", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const before = join(home, "tools-before.json");
  writeFileSync(before, JSON.stringify([{ id: "cursor", installed: true }, { id: "codex", installed: false }]));
  expect(run("restore", before).exitCode).toBe(0);
  const now = JSON.parse(run("status", "--json").stdout.toString()) as { id: string; installed: boolean }[];
  expect(now.filter((one) => one.installed).map((one) => one.id)).toEqual(["cursor"]);
});

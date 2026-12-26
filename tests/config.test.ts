import "./home";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import * as config from "../src/config";

describe("config", () => {
  test("creates a default config with the three agents", () => {
    const loaded = config.loadConfig();
    expect(Object.keys(loaded.agents)).toEqual(["claude", "codex", "cursor"]);
    expect(loaded.agents.claude!.never).toContain("image");
  });

  test("saving and loading round-trips every field", () => {
    const loaded = config.loadConfig();
    loaded.max_concurrent = 7;
    loaded.default_agent = "codex";
    loaded.agents.codex!.kinds = ["ui", "Charts ", ""];
    loaded.agents.codex!.options = { mode: "agent-full-access", fast: true, note: 'say "hi"' };
    loaded.agents.claude!.permissions = "ask";
    const saved = config.saveConfig(loaded);
    expect(saved.max_concurrent).toBe(7);
    expect(saved.default_agent).toBe("codex");
    expect(saved.agents.codex!.kinds).toEqual(["ui", "charts"]);
    expect(saved.agents.codex!.options).toEqual({ mode: "agent-full-access", fast: true, note: 'say "hi"' });
    expect(saved.agents.claude!.permissions).toBe("ask");
    expect(config.loadConfig()).toEqual(saved);
  });

  test("refuses invalid values instead of writing them", () => {
    const loaded = config.loadConfig();
    expect(() => config.saveConfig({ ...loaded, default_agent: "nobody" })).toThrow(/not in the roster/);
    expect(() => config.saveConfig({ ...loaded, max_concurrent: 0 })).toThrow(/at least 1/);
    expect(() => config.saveConfig({ ...loaded, agents: { "Bad Id": loaded.agents.claude! } })).toThrow();
  });

  test("the homelab's ssh name cannot be an option to ssh", () => {
    const loaded = config.loadConfig();
    for (const bad of ["-oProxyCommand=calc", "-home", "home box", "a;b"]) expect(() => config.saveConfig({ ...loaded, homelab_host: bad }), bad).toThrow(/ssh name/);
    for (const good of ["home", "me@homelab.tail-net.ts.net", "box-2", "_lab"]) expect(config.saveConfig({ ...loaded, homelab_host: good }).homelab_host).toBe(good);
    // One put in the file by hand is not taken either.
    writeFileSync(config.CONFIG_PATH, 'default_agent = "claude"\nhomelab_host = "-oProxyCommand=calc"\n');
    expect(config.loadConfig().homelab_host).toBe("home");
    config.saveConfig(loaded);
  });

  test("a broken file falls back to defaults and says why", () => {
    const good = config.loadConfig();
    writeFileSync(config.CONFIG_PATH, "port = = nonsense [[[");
    const fallback = config.loadConfig();
    expect(fallback.port).toBe(47615);
    expect(Object.keys(fallback.agents)).toContain("claude");
    expect(config.configError).toContain("could not be read");
    config.saveConfig(good);
    config.loadConfig();
    expect(config.configError).toBeUndefined();
  });

  test("wrong types in a hand-edited file are replaced by defaults", () => {
    writeFileSync(config.CONFIG_PATH, 'port = "abc"\nmax_depth = -3\ndefault_agent = "ghost"\n[agents.claude]\nkinds = "backend"\n');
    const loaded = config.loadConfig();
    expect(loaded.port).toBe(47615);
    expect(loaded.max_depth).toBe(2);
    expect(loaded.default_agent).toBe("claude");
    expect(Array.isArray(loaded.agents.claude!.kinds)).toBe(true);
  });
});

test("every place that states the version agrees", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = join(import.meta.dir, "..");
  const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8");
  const versions = {
    package: JSON.parse(read("package.json")).version,
    cargo: read("app", "Cargo.toml").match(/^version = "([^"]+)"/m)?.[1],
    tauri: JSON.parse(read("app", "tauri.conf.json")).version,
    daemon: read("src", "daemon.ts").match(/export const VERSION = "([^"]+)"/)?.[1],
  };
  expect(new Set(Object.values(versions)).size).toBe(1);
  expect(read("CHANGELOG.md")).toContain(`## ${versions.package}`);
});

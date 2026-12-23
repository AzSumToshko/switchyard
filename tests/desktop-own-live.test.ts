// A real Windows Sandbox, from start to end. Only with SWITCHYARD_LIVE_SANDBOX=1, on a computer where
// the feature is on and no sandbox is open: it opens a window and takes a few GB of memory meanwhile.
import { afterAll, describe, expect, test } from "bun:test";
import "./home";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnDesktops } from "../src/toolbox/desktop/own/service";
import { windowsSandbox } from "../src/toolbox/desktop/own/sandbox";
import { DesktopService } from "../src/toolbox/desktop/service";
import type { Caller } from "../src/toolbox/outputs";

const live = process.platform === "win32" && process.env.SWITCHYARD_LIVE_SANDBOX === "1" ? describe : describe.skip;

live("a real sandbox", () => {
  const project = mkdtempSync(join(tmpdir(), "own-live-"));
  const caller: Caller = { key: "task-live", label: "Live test", cwd: project, roots: [project], client: "claude" };
  const service = new DesktopService({ log: console.log, attach: () => undefined, frozen: () => undefined });
  const host = windowsSandbox();
  const own = new OwnDesktops({ log: console.log, frozen: () => undefined, settings: () => ({ memory_mb: 4096, vgpu: false }), setMode: (key, mode) => service.setMode(key, mode), mode: (who) => service.mode(who.key) }, host, { patienceMs: 240_000 });
  service.provide("own", (key, who) => own.backend(key, who));
  afterAll(async () => void (await own.stop(caller.key, "the test is over")), 90_000);

  test("starts, types into a program, is pictured, gives a file back, and is gone", async () => {
    expect(await own.health()).toMatchObject({ ready: true });
    await own.setMode(caller, "own");
    // Notepad is a Store app and not in a sandbox since Windows 11 24H2; the Character Map always is.
    const notepad = await service.launch(caller, { path: "notepad.exe" }).catch(() => undefined);
    if (notepad?.text.includes("You are in its window")) {
      await service.type(caller, { text: "typed by an agent" });
      expect((await service.snapshot(caller, {})).text).toContain("typed by an agent");
    } else {
      await service.launch(caller, { path: "charmap.exe" });
      await service.type(caller, { target: "Characters to copy", text: "typed by an agent" });
      expect((await service.snapshot(caller, {})).text).toContain("typed by an agent");
    }
    const { images } = await service.screenshot(caller, { screen: 1 });
    expect(statSync(images![0]!.path).size).toBeGreaterThan(5000);
    await service.launch(caller, { path: "cmd.exe", args: "/c ver > C:\\Switchyard\\files\\ver.txt", timeout: 3 });
    await own.tool(caller, { action: "copy_out", path: "ver.txt" });
    expect(readFileSync(join(project, "ver.txt"), "utf8")).toContain("Windows");
    await own.stop(caller.key);
    expect(await host.list()).toEqual([]);
    expect(existsSync(images![0]!.path)).toBe(true);
  }, 400_000);
});

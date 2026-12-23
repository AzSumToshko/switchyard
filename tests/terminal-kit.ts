// What the terminal tests share: a toolbox without a daemon, callers, and whether a process still runs.
import { TEST_HOME } from "./home";
import { test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Caller } from "../src/toolbox/outputs";
import { Toolbox } from "../src/toolbox/service";

export const home = TEST_HOME;
/** These need Windows' pseudo-consoles. */
export const windowsTest = process.platform === "win32" ? test : test.skip;
/** The same, for tests that share nothing and may run at the same time. */
export const windowsTogether = process.platform === "win32" ? test.concurrent : test.skip;
export const BUN = `"${process.execPath}"`;

export function kit(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  const hub = { onSettled: () => {}, get: (id: string) => ({ id, title: `Task ${id}`, cwd: dir, agent: "claude", status: "running" }), attachImage: () => {} } as any;
  const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
  const file = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    return `${BUN} ${file}`;
  };
  const caller = (id: string): Caller => box.caller({ scope: id });
  const area = (path: string, method = "GET", body: any = undefined, query = "") => box.route("terminal", { path, method, body, query: new URLSearchParams(query) }) as Promise<any>;
  return { dir, hub, box, file, caller, area };
}

/** Whether a process is there. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until something is so, or five seconds have gone. */
export async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await Bun.sleep(30);
  }
  return check();
}

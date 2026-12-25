// The daemon's place on Windows (src/daemon.ts acquireLock): a file held open with no sharing.
// Another daemon holding it is told from other failures by the Windows error, a missing home folder
// is made, and a daemon from before 0.20 (which keeps only the lock file) is asked whether it is
// busy before its place is taken. Daemons are played by small processes and a fake /health.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, holdPlace, windowsError } from "../src/daemon";

const windows = process.platform === "win32";
const DAEMON = join(import.meta.dir, "..", "src", "daemon.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  children.forEach((child) => child.kill());
  servers.forEach((server) => server.stop(true));
});

/** A process that is not a daemon, to stand for one that is alive. */
function sleeper(): number {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  children.push(child);
  return child.pid;
}

/** A daemon from before 0.20: its number in the lock file, its address in daemon.json, and what its /health says. */
function earlierDaemon(lock: string, health: () => object | undefined, at = Date.now() - 120_000): number {
  const pid = sleeper();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
    const answer = health();
    return answer ? Response.json({ ok: true, pid, ...answer }) : new Response("", { status: 503 });
  } });
  servers.push(server);
  writeFileSync(join(TEST_HOME, "daemon.json"), JSON.stringify({ pid, port: server.port, token: "t" }));
  writeFileSync(lock, JSON.stringify({ pid, at }));
  return pid;
}

describe("the daemon's place on Windows", () => {
  test("Windows errors are said by name", () => {
    expect(windowsError(32)).toContain("in use by another process");
    expect(windowsError(5)).toContain("access denied");
    expect(windowsError(0)).toContain("did not say");
  });

  test.if(windows)("a home folder that does not exist yet is made, not taken for another daemon", async () => {
    const lock = join(mkdtempSync(join(tmpdir(), "switchyard-place-")), "not", "made", "daemon.lock");
    expect(await acquireLock(lock, 0)).toBe(true);
    expect(existsSync(`${lock}.held`)).toBe(true);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
  });

  test.if(windows)("another process holding the place is told apart by its sharing violation, and is not taken over while it starts", async () => {
    const lock = join(mkdtempSync(join(tmpdir(), "switchyard-place-")), "daemon.lock");
    const child = Bun.spawn([process.execPath, "-e", `const { acquireLock } = await import(${JSON.stringify(DAEMON)}); console.log(await acquireLock(${JSON.stringify(lock)})); await Bun.sleep(60000);`], { stdout: "pipe", stderr: "ignore", env: { ...process.env }, windowsHide: true });
    children.push(child);
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("true");
    expect(await holdPlace(`${lock}.held`)).toBe("busy");
    expect(await acquireLock(lock, 0)).toBe(false);
    child.kill();
    await child.exited;
    // Its process ended: Windows let go of the place, and it is free.
    expect(await acquireLock(lock, 0)).toBe(true);
  }, 60_000);

  test.if(windows)("a daemon from before 0.20 is asked first: busy keeps its place, idle hands it over, silent and not a daemon is no one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-place-"));
    const lock = join(dir, "daemon.lock");
    let busy: boolean | undefined = true;
    const pid = earlierDaemon(lock, () => (busy === undefined ? { version: "0.19.0" } : { version: "0.19.0", busy }));
    // Busy: this one steps aside, and lets go of the held place again.
    expect(await acquireLock(lock, 0)).toBe(false);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(pid);
    expect(await holdPlace(`${lock}.held`)).toBe("held");
    // Held by this process now: the next call would see it as its own. A fresh path for the rest.
    const lock2 = join(dir, "daemon2.lock");
    writeFileSync(lock2, readFileSync(lock));
    // Too old to say whether it is busy: taken to be busy.
    busy = undefined;
    expect(await acquireLock(lock2, 0)).toBe(false);
    // Idle: the place is taken, and the lock names this daemon (the old one stops when it sees that).
    busy = false;
    expect(await acquireLock(lock2, 0)).toBe(true);
    expect(JSON.parse(readFileSync(lock2, "utf8")).pid).toBe(process.pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 60_000);

  test.if(windows)("a silent holder from before 0.20 that is still starting keeps its place; a number reused by another program does not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-place-"));
    const lock = join(dir, "daemon.lock");
    earlierDaemon(lock, () => undefined, Date.now());
    expect(await acquireLock(lock, 0)).toBe(false);
    const lock2 = join(dir, "daemon2.lock");
    const pid = earlierDaemon(lock2, () => undefined);
    expect(await acquireLock(lock2, 0)).toBe(true);
    // Not a daemon: left running.
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 60_000);
});

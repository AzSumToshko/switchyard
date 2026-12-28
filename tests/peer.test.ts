// Telling Switchyard's own programs from everything else that holds the daemon's token (src/peer.ts).
import { describe, expect, test } from "bun:test";
import { appProgram, connectionOwner, fromOwnProgram, ownerOnly, processImage } from "../src/peer";

const windows = process.platform === "win32";

describe("what only Switchyard's own programs may do", () => {
  test("changing the settings, answering for an agent, pairing a phone, applying work", () => {
    for (const path of ["/config", "/settings", "/settings/restore", "/budget", "/projects", "/schedules", "/stats/apply", "/setup/zed", "/remote/pair", "/remote/devices/forget", "/power/fix", "/power/sleep", "/toolchain/update", "/voice/command",
      "/voice/stop", "/voice/memory", "/voice/memory/forget", "/voice/reminders", "/voice/reminders/cancel", "/voice/owner/enrol", "/voice/owner/cancel", "/voice/owner/forget",
      "/tasks/t1/permission", "/tasks/t1/permissions", "/tasks/t1/apply", "/tasks/t1/commit", "/tasks/t1/commit-message", "/coord/post", "/coord/clear", "/coord/setup",
      "/tools/setup/install", "/tools/setup/remove", "/tools/asks/answer",
      // Throwing work away, clearing the record of it, and stopping the user's own sessions.
      "/tasks/t1/discard", "/plans/p1/apply", "/plans/p1/discard", "/leftovers/remove", "/leftovers/stop", "/clear", "/live/stop", "/live/stop-wait",
      // Running a schedule now (0.23.1 review).
      "/schedules/s1/run"]) {
      expect([path, ownerOnly("POST", path)]).toEqual([path, true]);
    }
  });

  test("speaking into the user's own sessions, hiding them, and retrying a plan's step are the app's", () => {
    // Once open to any holder of the token (the 0.18 audit); each was decided against the three callers.
    for (const path of ["/live/continue", "/live/resume", "/live/dismiss", "/live/undismiss", "/plans/p1/retry"]) {
      expect([path, ownerOnly("POST", path)]).toEqual([path, true]);
    }
    // What Catalina heard and said, and the record of what every agent did with the keys that tell them apart.
    for (const path of ["/voice", "/policy/actions"]) expect([path, ownerOnly("GET", path)]).toEqual([path, true]);
  });

  test("what agents and their tools need stays open to the token, on purpose", () => {
    // Each of these is decided: starting and following work, messaging a task (Hub.restrain takes back
    // what only the app gives, and the agent is told the message is not the user's), stopping work
    // (as the kill switch is open), coordinating as itself. Not running a schedule now: its task would
    // have the freedom the user gave the schedule (0.23.1 review).
    for (const path of ["/tasks", "/tasks/t1/message", "/tasks/t1/interrupt", "/tasks/t1/unpause", "/tasks/t1/resume", "/tasks/t1/cancel", "/tasks/t1/wait", "/tasks/t1/rerun", "/plans/p1/stop",
      "/coord/hook", "/coord/claim", "/coord/peers", "/stop-all", "/usage/refresh", "/custom-models/ask",
      "/tools/call/browser_open", "/tools/call/ask_user"]) {
      expect([path, ownerOnly("POST", path)]).toEqual([path, false]);
    }
    // Reading is held back only where it shows the user's own things.
    expect(ownerOnly("GET", "/config")).toBe(false);
    expect(ownerOnly("GET", "/tools/browser/extension")).toBe(false); // the steps; the pairing code is left out for anyone but the app
  });

  test("computer control: the app's own views and changes", () => {
    for (const path of ["/tools/area/secrets/list", "/tools/area/desktop/own", "/tools/browser/stream", "/voice/memory", "/voice/reminders", "/voice/owner"]) {
      expect([path, ownerOnly("GET", path)]).toEqual([path, true]);
    }
    for (const path of ["/policy/set", "/policy/reset", "/policy/mcp/save", "/tools/browser/input", "/tools/browser/extension", "/tools/browser/extension/open", "/custom-models/save"]) {
      expect([path, ownerOnly("POST", path)]).toEqual([path, true]);
    }
    for (const path of ["/policy/check", "/tools/freeze"]) expect([path, ownerOnly("POST", path)]).toEqual([path, false]);
  });

  test("one agent cannot list, watch or end what another agent runs", () => {
    for (const path of ["/tools/view", "/tools/frame"]) expect([path, ownerOnly("GET", path)]).toEqual([path, true]);
    for (const path of ["/tools/browser/stop", "/tools/serve/stop", "/tasks/t1/report/regenerate"]) expect([path, ownerOnly("POST", path)]).toEqual([path, true]);
  });

  test("run from source, every holder of the token counts as Switchyard", async () => {
    expect(await fromOwnProgram(undefined, 1)).toBe(true);
    expect(appProgram().endsWith("Switchyard.exe")).toBe(true);
  });
});

const spawn = Bun.spawn;

describe.if(windows)("who holds the other end of a connection", () => {
  test("a process is found by its executable", () => {
    expect(processImage(process.pid)?.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect(processImage(0)).toBeUndefined();
    expect(processImage(-5)).toBeUndefined();
  });

  test("the caller of a loopback request is found by its port", async () => {
    let seen: { client?: number; owner?: number; readAfter?: boolean } = {};
    let fresh = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, self) {
        const client = self.requestIP(req)?.port;
        const asked = Date.now();
        let readAt = 0;
        // Watches when netstat is started, to tell a fresh reading from one kept from before.
        (Bun as any).spawn = new Proxy(spawn, { apply: (target, self2, args) => ((readAt ||= Date.now()), Reflect.apply(target, self2, args)) });
        try {
          seen = { client, owner: client ? await connectionOwner(client, self.port!, fresh) : undefined, readAfter: readAt >= asked };
        } finally {
          (Bun as any).spawn = spawn;
        }
        return new Response("ok");
      },
    });
    try {
      await fetch(`http://127.0.0.1:${server.port}/`);
      expect(seen.client).toBeGreaterThan(0);
      expect(seen.owner).toBe(process.pid);
      // A port nobody is connected from belongs to nobody.
      expect(await connectionOwner(1, server.port!)).toBeUndefined();
      // Requests that come together share one reading of the table, and a new connection is still found.
      const [a, b] = await Promise.all([fetch(`http://127.0.0.1:${server.port}/`, { keepalive: false }), fetch(`http://127.0.0.1:${server.port}/`, { keepalive: false })]);
      expect([a.ok, b.ok, seen.owner]).toEqual([true, true, process.pid]);
      // For what only the app may do, the table is read after the request came, never taken from a reading before it.
      fresh = true;
      await fetch(`http://127.0.0.1:${server.port}/`, { keepalive: false });
      expect(seen.owner).toBe(process.pid);
      expect(seen.readAfter).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

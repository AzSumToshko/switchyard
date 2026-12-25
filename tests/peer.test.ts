// Telling Switchyard's own programs from everything else that holds the daemon's token (src/peer.ts).
import { describe, expect, test } from "bun:test";
import { appProgram, connectionOwner, fromOwnProgram, ownerOnly, processImage } from "../src/peer";

const windows = process.platform === "win32";

describe("what only Switchyard's own programs may do", () => {
  test("changing the settings, answering for an agent, pairing a phone, applying work", () => {
    for (const path of ["/config", "/settings", "/settings/restore", "/budget", "/projects", "/schedules", "/stats/apply", "/setup/zed", "/remote/pair", "/remote/devices/forget", "/power/fix", "/power/sleep", "/toolchain/update", "/voice/command",
      "/voice/stop", "/voice/memory", "/voice/memory/forget", "/voice/reminders", "/voice/reminders/cancel", "/voice/owner/enrol", "/voice/owner/cancel", "/voice/owner/forget",
      "/tasks/t1/permission", "/tasks/t1/permissions", "/tasks/t1/apply", "/tasks/t1/commit", "/coord/post", "/coord/clear", "/coord/setup",
      "/tools/setup/install", "/tools/setup/remove", "/tools/asks/answer",
      // Throwing work away, clearing the record of it, and stopping the user's own sessions.
      "/tasks/t1/discard", "/plans/p1/apply", "/plans/p1/discard", "/leftovers/remove", "/leftovers/stop", "/clear", "/live/stop", "/live/stop-wait"]) {
      expect([path, ownerOnly("POST", path)]).toEqual([path, true]);
    }
  });

  test("what agents and their tools need stays open to the token", () => {
    for (const path of ["/tasks", "/tasks/t1/message", "/tasks/t1/cancel", "/tasks/t1/wait", "/tasks/t1/rerun", "/plans/p1/stop", "/plans/p1/retry", "/live/dismiss", "/coord/hook", "/coord/claim", "/coord/peers", "/schedules/s1/run", "/stop-all", "/usage/refresh",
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

  test("run from source, every holder of the token counts as Switchyard", () => {
    expect(fromOwnProgram(undefined, 1)).toBe(true);
    expect(appProgram().endsWith("Switchyard.exe")).toBe(true);
  });
});

describe.if(windows)("who holds the other end of a connection", () => {
  test("a process is found by its executable", () => {
    expect(processImage(process.pid)?.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect(processImage(0)).toBeUndefined();
    expect(processImage(-5)).toBeUndefined();
  });

  test("the caller of a loopback request is found by its port", async () => {
    let seen: { client?: number; owner?: number } = {};
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, self) {
        const client = self.requestIP(req)?.port;
        seen = { client, owner: client ? connectionOwner(client, self.port!) : undefined };
        return new Response("ok");
      },
    });
    try {
      await fetch(`http://127.0.0.1:${server.port}/`);
      expect(seen.client).toBeGreaterThan(0);
      expect(seen.owner).toBe(process.pid);
      // A port nobody is connected from belongs to nobody.
      expect(connectionOwner(1, server.port!)).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});

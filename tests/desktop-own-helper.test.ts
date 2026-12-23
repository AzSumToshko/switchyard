// What runs inside the sandbox, run here: the real sign-in script and the real helper, listening on
// this computer's loopback address only (so no firewall rule and no question about one). It is only
// asked to look; its cursors, its hotkey and real input are off.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./home";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelperBackend, layHelper, type LinkEvents } from "../src/toolbox/desktop/helper";
import guest from "../src/toolbox/desktop/own/guest.ps1.txt";
import { Refused, dial } from "../src/toolbox/desktop/own/link";
import { freePort } from "../src/toolbox/serve";

const onWindows = process.platform === "win32" ? describe : describe.skip;

onWindows("the helper behind a socket", () => {
  const dir = mkdtempSync(join(tmpdir(), "own-guest-"));
  const [home, state, run] = ["helper", "state", "run"].map((name) => join(dir, name)) as [string, string, string];
  const token = "a token of this test";
  let port = 0;
  let script: Bun.Subprocess;
  const backends: HelperBackend[] = [];

  /** Tries until the helper is compiled and listens. */
  const reach = async (events: LinkEvents) => {
    for (const end = Date.now() + 60_000; ; await Bun.sleep(200)) {
      if (existsSync(join(state, "failed.txt"))) throw new Error(readFileSync(join(state, "failed.txt"), "utf8"));
      try {
        return await dial({ address: "127.0.0.1", port }, token, events);
      } catch (err) {
        if (err instanceof Refused || Date.now() > end) throw err;
      }
    }
  };
  const backend = () => {
    const made = new HelperBackend({ log: () => {}, onHotkey: () => {} }, reach);
    backends.push(made);
    return made;
  };

  beforeAll(async () => {
    for (const folder of [home, state]) mkdirSync(folder);
    port = await freePort();
    layHelper(home);
    writeFileSync(join(home, "guest.ps1"), guest);
    writeFileSync(join(home, "config.json"), JSON.stringify({ token, port, listen: "127.0.0.1", firewall: false, overlay: "0", borrow: "0", run, state }));
    script = Bun.spawn(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(home, "guest.ps1")], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
  });
  afterAll(async () => {
    writeFileSync(join(state, "stop"), "");
    // The script ends once the last helper does, and that one ends with its connection.
    if (!backends.some((entry) => entry.shared)) for (const entry of backends) entry.close();
    await Promise.race([script.exited, Bun.sleep(8000)]);
    if (script.exitCode === null) Bun.spawnSync(["taskkill", "/PID", String(script.pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
  }, 20_000);

  test("it is compiled by the sign-in script, says where it is, and answers over the socket", async () => {
    const own = backend();
    const screens = await own.screens();
    expect(own.shared).toBe(false);
    expect(screens[0]!.bounds[2]).toBeGreaterThan(0);
    expect(await own.windows()).toBeArray();
    expect(JSON.parse(readFileSync(join(state, "ready.json"), "utf8"))).toEqual({ address: "127.0.0.1", port });
    // The kill switch reaches it like the one on the user's desktop.
    await own.freeze(true);
    expect(await own.closeMenus(0).then(() => "", (err) => err.message)).toBe("frozen");
    await own.freeze(false);
    // While one is connected nobody else is let in.
    expect(await dial({ address: "127.0.0.1", port }, token, { line: () => {}, ended: () => {} }, 1500).then(() => "in", () => "out")).toBe("out");
    own.close();
  }, 90_000);

  test("after a lost connection it listens again, and a wrong token stays outside", async () => {
    let said = "";
    for (const end = Date.now() + 30_000; Date.now() < end && !said; await Bun.sleep(150)) {
      said = await dial({ address: "127.0.0.1", port }, "a wrong one", { line: () => {}, ended: () => {} }).then(() => "it was let in", (err) => (err instanceof Refused ? "refused" : ""));
    }
    expect(said).toBe("refused");
    expect((await backend().screens()).length).toBeGreaterThan(0);
  }, 90_000);
});

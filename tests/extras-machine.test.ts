// The machine profile's parts: reading ssh's settings and versions, its text, and when it is made again.
import "./home";
import { describe, expect, test } from "bun:test";
import { DAY_MS, Machine, buildProfile, profileText, sshHosts, versionIn, type MachineProfile } from "../src/toolbox/extras/machine";
import type { Toolbox } from "../src/toolbox/service";

const profile = (at: number): MachineProfile => ({
  at, os: { name: "Windows 11 Pro", version: "26H2", host: "BOX", user: "ana", timezone: "Europe/Sofia" },
  hardware: { cpu: "CPU", cores: 8, memoryGb: 32, gpus: ["GPU"], disks: [{ drive: "C:", sizeGb: 476, freeGb: 52 }] },
  screens: [{ primary: false, x: 1920, y: 0, width: 1920, height: 1080, pixels: "1920x1080", scale: 100 }, { primary: true, x: 0, y: 0, width: 1536, height: 864, pixels: "1920x1080", scale: 125 }],
  tools: [{ name: "git", version: "2.47.0", path: "C:\\git.exe" }], sshHosts: [{ name: "home", address: "server" }], browsers: [{ name: "Google Chrome", version: "159", path: "c", isDefault: true }], editors: [], office: ["Excel"],
});
const box = () => ({ hooks: { log() {}, notify() {} }, onShutdown() {}, hub: { getProjects: () => [], list: () => [] } }) as unknown as Toolbox;

test("ssh hosts: names without patterns, one entry per host, never users or keys", () => {
  const hosts = sshHosts("Host home box\n  HostName server\n  User secret-user\n  IdentityFile ~/.ssh/id\nHost *\n  User other\nHost office\n  User x\nHost office\n  HostName=10.0.0.2\nMatch all\n  HostName nope\n");
  expect(hosts).toEqual([{ name: "home", address: "server" }, { name: "box", address: "server" }, { name: "office", address: "10.0.0.2" }]);
});

test("a version is the program's own", () => {
  expect(versionIn("git version 2.47.0.windows.1")).toBe("2.47.0");
  expect(versionIn("v24.16.0")).toBe("24.16.0");
  expect(versionIn('openjdk 21.0.4 2024-07-16 LTS')).toBe("21.0.4");
  expect(versionIn("ffmpeg version N-118000-gabc123 Copyright\nbuilt with gcc 14.2.0")).toBe("N-118000-gabc123");
  expect(versionIn("W\0S\0L\0 \0v\0e\0r\0s\0i\0o\0n\0:\0 \x002\0.\x003\0.\x002\0")).toBe("2.3.2");
});

test("the text leads with the user's notes and says where the screens are", () => {
  const text = profileText(profile(0), [{ name: "shop", path: "C:\\shop" }], "Use the D: drive for big files.", 3 * 3_600_000);
  expect(text.indexOf("big files")).toBeLessThan(text.indexOf("## System"));
  expect(text).toContain("- Primary: 1536x864 at 0,0 (1920x1080 pixels at 125%)\n- Other: 1920x1080 at 1920,0\n");
  expect(text).toContain("- shop: C:\\shop");
  expect(text).toContain("3 hours ago");
});

describe("when it is made", () => {
  test("once for two that ask at the same time, then kept, and again when a day old", async () => {
    let built = 0;
    let at = Date.now();
    const machine = new Machine(box(), async () => { built++; await Bun.sleep(20); return profile(at); });
    await Promise.all([machine.get(), machine.get()]);
    await machine.get();
    expect(built).toBe(1);
    // The next daemon finds it on disk.
    expect(new Machine(box(), async () => { throw new Error("should not look"); }).age()).toBeLessThan(5000);
    at = Date.now() - DAY_MS - 1000;
    await machine.refresh();
    at = Date.now();
    // An old one is answered at once and made again behind the answer.
    expect((await machine.get()).at).toBeLessThan(Date.now() - DAY_MS);
    await Bun.sleep(80);
    expect(machine.age()).toBeLessThan(5000);
    expect(built).toBe(3);
  });

  test.if(process.platform === "win32")("this computer can be looked up", async () => {
    const real = await buildProfile();
    expect(real.os.name).toContain("Windows");
    expect(real.hardware.memoryGb).toBeGreaterThan(0);
    expect(real.tools.some((tool) => tool.name === "bun")).toBe(true);
  }, 90_000);
});

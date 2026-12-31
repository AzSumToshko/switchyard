import "./home";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Power, PowerError, WAKE_PATH, broadcastOf, checkRelay, loopbackRelay, normalMac, parseAdapters, parseDeviceList, pickAdapter, relayNameOk, sleepDelay, sleepRefusal, wakeProblems, type RawAdapter } from "../src/power";
import { Remote } from "../src/remote";

const ROOT = join(import.meta.dir, "..");
const MAC = "00:00:5E:00:53:01";
/** What a magic packet for MAC is: six 0xFF bytes, then the address sixteen times. */
const MAGIC = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => Buffer.from("00005e005301", "hex"))]);

// What Windows says on a computer with a wired and a wireless adapter, neither yet armed to wake it.
// The adapters are made up; the Bluetooth one has a name in another language, as Windows gives it there.
const ADAPTERS: RawAdapter[] = parseAdapters([
  { name: "Ethernet", description: "Example Gigabit Ethernet Controller", mac: "00-00-5E-00-53-01", status: "Up", media: "802.3", magic: "1", pattern: "1" },
  { name: "Wi-Fi", description: "Example Wi-Fi Adapter", mac: "00-00-5E-00-53-02", status: "Up", media: "Native 802.11", magic: "1", pattern: "1" },
  { name: "Bluetooth-Netzwerkverbindung", description: "Bluetooth Device (Personal Area Network)", mac: "00-00-5E-00-53-03", status: "Disconnected", media: "BlueTooth", magic: null, pattern: null },
]);
const PROGRAMMABLE = parseDeviceList("Example Wi-Fi Adapter\r\nExample Gigabit Ethernet Controller\r\nExample USB-C Port Controller\r\n");
const INTERFACES = {
  Ethernet: [{ address: "192.168.0.101", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:5e:00:53:01", internal: false, cidr: "192.168.0.101/24" }],
  "Wi-Fi": [{ address: "192.168.0.104", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:5e:00:53:02", internal: false, cidr: "192.168.0.104/24" }],
  Tailscale: [{ address: "100.64.1.2", netmask: "255.255.255.255", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.64.1.2/32" }],
} as any;

describe("reading what Windows says about waking", () => {
  test("device lists, MAC addresses and broadcast addresses", () => {
    expect(parseDeviceList("NONE\r\n")).toEqual([]);
    expect(PROGRAMMABLE).toHaveLength(3);
    expect(normalMac("00-00-5e-00-53-01")).toBe(MAC);
    expect(normalMac("0000.5e00.5301")).toBe(MAC);
    expect(normalMac("00-00-00-00-00-00")).toBeUndefined();
    expect(normalMac("00-00-5E")).toBeUndefined();
    expect(broadcastOf("192.168.0.101", "255.255.255.0")).toBe("192.168.0.255");
    expect(broadcastOf("10.1.2.3", "255.255.240.0")).toBe("10.1.15.255");
    expect(broadcastOf("10.1.2.3", "nonsense")).toBeUndefined();
    // PowerShell prints a single adapter without the list around it.
    expect(parseAdapters({ name: "Ethernet", mac: "x" })).toHaveLength(1);
  });

  test("the wired adapter is chosen, with its address and broadcast, and Bluetooth never", () => {
    const adapter = pickAdapter(ADAPTERS, PROGRAMMABLE, ["Example USB-C Port Controller"], INTERFACES)!;
    expect(adapter).toMatchObject({ name: "Ethernet", mac: MAC, wired: true, up: true, address: "192.168.0.101", broadcast: "192.168.0.255", programmable: true, armed: false, magicPacket: true, pattern: true });
    // Without a cable, Wi-Fi is the only choice left, and it is said to be a poor one.
    const wifi = pickAdapter(ADAPTERS.filter((a) => a.name !== "Ethernet"), PROGRAMMABLE, [], INTERFACES)!;
    expect(wifi.name).toBe("Wi-Fi");
    expect(wakeProblems(wifi).problems.join(" ")).toContain("Wi-Fi");
    expect(pickAdapter([ADAPTERS[2]!], PROGRAMMABLE, [], INTERFACES)).toBeUndefined();
  });

  test("an adapter that is not armed gets a fix that arms it and stops ordinary traffic waking it", () => {
    const adapter = pickAdapter(ADAPTERS, PROGRAMMABLE, [], INTERFACES)!;
    const { ready, problems, fix } = wakeProblems(adapter);
    expect(ready).toBe(false);
    expect(problems).toEqual(["Ethernet (Example Gigabit Ethernet Controller) is not allowed to wake the computer."]);
    expect(fix).toContain("powercfg /deviceenablewake 'Example Gigabit Ethernet Controller'");
    expect(fix).toContain("Set-NetAdapterAdvancedProperty -Name 'Ethernet' -RegistryKeyword '*WakeOnPattern' -RegistryValue 0");
    // Magic packets are on already, so that setting is left alone.
    expect(fix).not.toContain("*WakeOnMagicPacket");
  });

  test("names with quotes stay one argument, and an armed adapter with magic packets is ready", () => {
    const odd = { ...pickAdapter(ADAPTERS, PROGRAMMABLE, [], INTERFACES)!, name: "Bob's LAN", magicPacket: false };
    expect(wakeProblems(odd).fix).toContain("-Name 'Bob''s LAN' -RegistryKeyword '*WakeOnMagicPacket' -RegistryValue 1");
    const armed = pickAdapter(ADAPTERS, PROGRAMMABLE, ["Example Gigabit Ethernet Controller"], INTERFACES)!;
    expect(wakeProblems({ ...armed, pattern: false })).toEqual({ ready: true, problems: [], fix: undefined });
    expect(wakeProblems(undefined).ready).toBe(false);
  });

  // The page can still show the old answer after the prompt was approved; a second click must not look like a failure.
  test.skipIf(process.platform !== "win32")("allowing waking when Windows allows it already runs nothing and is not an error", async () => {
    let armed = "";
    const collect = async () => ({ adapters: JSON.stringify([{ name: "Ethernet", description: "Example Gigabit Ethernet Controller", mac: "00-00-5E-00-53-01", status: "Up", media: "802.3", magic: "1", pattern: "0" }]), programmable: "Example Gigabit Ethernet Controller\r\n", armed });
    const power = new Power(() => ({ tasks: [], outside: 0 }), () => {}, collect);
    expect((await power.info()).ready).toBe(false);
    armed = "Example Gigabit Ethernet Controller\r\n"; // approved meanwhile, outside the page
    expect(await power.fix()).toEqual({ script: null, ready: true });
    expect((await power.info()).ready).toBe(true); // the fresh look is kept for the page's next read
  });
});

describe("sleeping", () => {
  test("refused while work would be cut off, and says what", () => {
    expect(sleepRefusal([{ status: "done" }, { status: "scheduled" }, { status: "paused" }], 0)).toBeUndefined();
    expect(sleepRefusal([{ status: "running" }], 0)).toBe("1 task is running in Switchyard. Sleep would cut it off.");
    expect(sleepRefusal([{ status: "running" }, { status: "needs_approval" }, { status: "queued" }], 1)).toBe("3 tasks are running in Switchyard, and 1 agent you started yourself is working. Sleep would cut them off.");
    expect(sleepRefusal([], 2)).toBe("2 agents you started yourself are working. Sleep would cut them off.");
    expect([sleepDelay(undefined), sleepDelay(0), sleepDelay(30), sleepDelay(99_999), sleepDelay("x")]).toEqual([5, 2, 30, 600, 5]);
  });

  test("answers first, suspends after the delay, and can be called off", async () => {
    let suspended = 0;
    let busy = [{ status: "running" }];
    const power = new Power(() => ({ tasks: busy, outside: 0 }), () => void suspended++, async () => ({ adapters: "[]", programmable: "", armed: "" }));
    expect(() => power.sleep()).toThrow(PowerError);
    try {
      power.sleep();
    } catch (err) {
      expect((err as PowerError).refused).toBe(true);
    }
    // Forced, it goes ahead; called off, nothing happens.
    expect(power.sleep({ force: true, delaySeconds: 2 }).at).toBeGreaterThan(Date.now());
    expect(power.cancel()).toBe(true);
    expect(power.cancel()).toBe(false);
    busy = [];
    power.sleep({ delaySeconds: 2 });
    expect(suspended).toBe(0);
    await Bun.sleep(2300);
    expect(suspended).toBe(1);
    power.stop();
  });
});

describe("the relay's settings and what a phone is given", () => {
  test("checks the address and secret, keeps the secret when only the address changes", async () => {
    expect(checkRelay("", "")).toEqual({ url: "", secret: "" });
    expect(() => checkRelay("100.64.1.2:47619", "x".repeat(20))).toThrow(PowerError);
    expect(() => checkRelay("http://100.64.1.2:47619/wake", "x".repeat(20))).toThrow(PowerError);
    expect(() => checkRelay("http://100.64.1.2:47619", "short")).toThrow(PowerError);
    expect(checkRelay("http://100.64.1.2:47619/", "s".repeat(20))).toEqual({ url: "http://100.64.1.2:47619", secret: "s".repeat(20) });
    // The secret is a bearer token: over plain http it goes only inside Tailscale (or stays on this machine).
    for (const outside of ["http://192.168.1.20:47619", "http://10.0.0.5:47619", "http://relay.example.com:47619", "http://100.128.0.1:47619", "http://8.8.8.8"]) expect(() => checkRelay(outside, "s".repeat(20))).toThrow(/Tailscale/);
    for (const fine of ["https://relay.example.com", "http://home.tail1234.ts.net:47619", "http://100.127.255.254:47619"]) expect(checkRelay(fine, "s".repeat(20)).url).toBe(fine);
    // This computer itself can neither wake itself nor be reached at 127.0.0.1 from a phone, where that address is the phone.
    for (const own of ["http://127.0.0.1:47619", "http://localhost:47619", "http://127.1.2.3:47619", "https://localhost"]) expect(() => checkRelay(own, "s".repeat(20))).toThrow(/another machine/);
    // Spellings a browser reads as another address (100.064 is octal: 100.52, a public one) are refused, not guessed at.
    for (const odd of ["http://100.064.1.2:47619", "http://0x64.64.1.2:47619", "http://100.64.258:47619", "http://1681916162:47619"]) expect(() => checkRelay(odd, "s".repeat(20))).toThrow(PowerError);

    const collect = async () => ({ adapters: JSON.stringify([{ name: "Ethernet", description: "Example Gigabit Ethernet Controller", mac: "00-00-5E-00-53-01", status: "Up", media: "802.3", magic: "1", pattern: "0" }]), programmable: "Example Gigabit Ethernet Controller\r\n", armed: "Example Gigabit Ethernet Controller\r\n" });
    const power = new Power(() => ({ tasks: [], outside: 0 }), () => {}, collect);
    power.setRelay("http://100.64.1.2:47619", "s".repeat(20));
    power.setRelay("http://100.64.1.3:47619", "");
    expect(JSON.parse(readFileSync(WAKE_PATH, "utf8"))).toEqual({ relay_url: "http://100.64.1.3:47619", relay_secret: "s".repeat(20) });
    const info = await power.info();
    expect(info.relay).toEqual({ url: "http://100.64.1.3:47619", configured: true });
    // The desktop page is never handed the secret; a paired phone is.
    expect(JSON.stringify(info)).not.toContain("s".repeat(20));
    if (process.platform === "win32") {
      expect(info.ready).toBe(true);
      expect((await power.phone()).relay).toEqual({ url: "http://100.64.1.3:47619", secret: "s".repeat(20) });
      expect((await power.phone()).mac).toBe(MAC);
    }
    power.setRelay("", "");
    expect((await power.phone()).relay).toBeNull();
    // One saved before the rule (written straight to the file) is neither handed to a phone nor tried.
    writeFileSync(WAKE_PATH, JSON.stringify({ relay_url: "http://192.168.1.20:47619", relay_secret: "s".repeat(20) }));
    expect((await power.phone()).relay).toBeNull();
    await expect(power.testRelay()).rejects.toThrow(/Tailscale/);
    // Nor one on this machine's own 127.0.0.1, saved before that was refused: a phone would post the secret to itself.
    writeFileSync(WAKE_PATH, JSON.stringify({ relay_url: "http://127.0.0.1:47619", relay_secret: "s".repeat(20) }));
    expect((await power.phone()).relay).toBeNull();
    power.setRelay("", "");
  });

  test("a .ts.net relay counts only while its name leads into Tailscale", async () => {
    const answers = (...addresses: string[]) => async () => addresses.map((address) => ({ address }));
    expect(await relayNameOk("http://home.tail1234.ts.net:47619", answers("100.101.102.103"))).toBe(true);
    expect(await relayNameOk("http://home.tail1234.ts.net:47619", answers("100.101.102.103", "fd7a:115c:a1e0::1"))).toBe(true);
    expect(await relayNameOk("http://home.tail1234.ts.net:47619", answers("100.101.102.103", "203.0.113.9"))).toBe(false);
    expect(await relayNameOk("http://home.tail1234.ts.net:47619", answers())).toBe(false);
    expect(await relayNameOk("http://home.tail1234.ts.net:47619", async () => { throw new Error("no such name"); })).toBe(false);
    // https protects itself, and an address is judged by relayAddressOk.
    expect(await relayNameOk("https://home.tail1234.ts.net", answers("203.0.113.9"))).toBe(true);
    expect(await relayNameOk("http://100.64.1.2:47619", answers("203.0.113.9"))).toBe(true);
    expect(loopbackRelay("http://127.0.0.1:1")).toBe(true);
    expect(loopbackRelay("http://[::1]:1")).toBe(true);
    expect(loopbackRelay("http://100.64.0.1:1")).toBe(false);
  });

  test("the phone page: wake details for a paired phone, and a refusal it can override", async () => {
    let forced: unknown;
    const remote = new Remote({ list: () => [], getProjects: () => [], agents: () => [] } as any, {
      live: () => [], usage: () => [], alerts: () => [], digest: async () => ({}) as any,
      power: {
        wake: async () => ({ mac: MAC, broadcast: "192.168.0.255", ready: true, relay: null }),
        sleep: (options) => {
          if (options.force !== true) throw new PowerError("1 task is running in Switchyard. Sleep would cut it off.", true);
          forced = options.force;
          return { at: 1 };
        },
      },
    });
    const at = (path: string) => new URL(`http://100.64.1.2:47617${path}`);
    expect(await remote.api(at("/api/power"), false, {})).toMatchObject({ mac: MAC, broadcast: "192.168.0.255" });
    const refused: Error = await remote.api(at("/api/power/sleep"), true, {}).then(() => new Error("not refused"), (err: Error) => err);
    // A Conflict, which the page receives as 409 and answers with "Sleep anyway?".
    expect(refused.constructor.name).toBe("Conflict");
    expect(refused.message).toContain("1 task is running");
    expect(await remote.api(at("/api/power/sleep"), true, { force: true })).toEqual({ at: 1 });
    expect(forced).toBe(true);
    // Only a real true forces it.
    await expect(remote.api(at("/api/power/sleep"), true, { force: "yes" })).rejects.toThrow("running");
  });
});

/** A Python 3 that runs, or undefined. On Windows "python3" may be a stub that opens the Store. */
function python(): string | undefined {
  for (const name of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    const path = Bun.which(name);
    if (!path) continue;
    const run = Bun.spawnSync([path, "-c", "import sys; print(sys.version_info >= (3, 8))"], { stdout: "pipe", stderr: "ignore", timeout: 15_000 });
    if (run.exitCode === 0 && run.stdout.toString().trim() === "True") return path;
  }
  return undefined;
}
const PYTHON = python();

describe.skipIf(!PYTHON)("the wake relay (tools/wake-relay)", () => {
  test("its own unit tests pass", () => {
    const run = Bun.spawnSync([PYTHON!, "-m", "unittest", "-q", "test_relay"], { cwd: join(ROOT, "tools", "wake-relay"), stdout: "pipe", stderr: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, timeout: 60_000 });
    expect(run.stderr.toString()).toContain("OK");
    expect(run.exitCode).toBe(0);
  });

  test("wakes only for the right secret, and the packet that leaves it is the magic packet", async () => {
    const received: Buffer[] = [];
    const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: (_socket, data) => void received.push(Buffer.from(data)) } });
    const dir = mkdtempSync(join(tmpdir(), "wake-relay-"));
    const secret = "test-secret-0123456789";
    writeFileSync(join(dir, "relay.json"), JSON.stringify({ bind: "127.0.0.1", port: 0, secret, macs: ["00-00-5e-00-53-01"], addresses: ["127.0.0.1"], ports: [udp.port] }));
    const relay = Bun.spawn([PYTHON!, join(ROOT, "tools", "wake-relay", "relay.py"), "--config", join(dir, "relay.json")], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1" } });
    try {
      // It prints the port it got.
      const reader = relay.stdout.getReader();
      let text = "";
      while (!/PORT \d+/.test(text)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`the relay stopped: ${await new Response(relay.stderr).text()}`);
        text += new TextDecoder().decode(value);
      }
      const base = `http://127.0.0.1:${text.match(/PORT (\d+)/)![1]}`;
      // A new connection each time: the relay closes each after one answer, and a pooled one could
      // be reused just as it closes (ECONNRESET on CI).
      const post = (path: string, key?: string) => fetch(`${base}${path}`, { method: "POST", headers: key ? { authorization: `Bearer ${key}` } : {}, keepalive: false });

      expect((await fetch(`${base}/health`, { keepalive: false })).status).toBe(200);
      expect((await post("/wake")).status).toBe(401);
      expect((await post("/wake", "test-secret-012345678X")).status).toBe(401);
      expect(received).toHaveLength(0);
      expect(await (await post("/check", secret)).json()).toEqual({ ok: true, macs: [MAC] });
      expect(received).toHaveLength(0);

      const woke = await post("/wake", secret);
      expect(woke.status).toBe(200);
      expect(await woke.json()).toMatchObject({ ok: true, macs: [MAC] });
      for (let i = 0; i < 50 && received.length < 3; i++) await Bun.sleep(20);
      expect(received.length).toBe(3); // one address and port, three times over
      for (const packet of received) expect(packet.equals(MAGIC)).toBe(true);
      // A second wake at once is refused: one is enough.
      expect((await post("/wake", secret)).status).toBe(429);

      // Switchyard's own check of the relay, as Settings runs it.
      const power = new Power(() => ({ tasks: [], outside: 0 }), () => {}, async () => ({ adapters: "[]", programmable: "", armed: "" }));
      // Written straight to the file: Settings takes no relay on this machine, which could not wake it, but the check itself works on any.
      writeFileSync(WAKE_PATH, JSON.stringify({ relay_url: base, relay_secret: secret }));
      expect(await power.testRelay()).toContain(MAC);
      writeFileSync(WAKE_PATH, JSON.stringify({ relay_url: base, relay_secret: "wrong-secret-0123456789" }));
      await expect(power.testRelay()).rejects.toThrow("does not accept this secret");
      power.setRelay("", "");
    } finally {
      relay.kill();
      udp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

const JAVAC = Bun.which("javac");
const JAVA = Bun.which("java");

describe.skipIf(!JAVAC || !JAVA)("the Android app's packet (mobile/.../WakePacket.java)", () => {
  test("is the same magic packet, and works out the Wi-Fi's broadcast address", () => {
    const dir = mkdtempSync(join(tmpdir(), "wake-java-"));
    try {
      const pkg = join(dir, "src", "dev", "switchyard", "mobile");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "WakePacket.java"), readFileSync(join(ROOT, "mobile", "app", "src", "main", "java", "dev", "switchyard", "mobile", "WakePacket.java")));
      writeFileSync(join(pkg, "Check.java"), `package dev.switchyard.mobile;
public class Check {
  public static void main(String[] args) {
    StringBuilder hex = new StringBuilder();
    for (byte b : WakePacket.build("00-00-5e-00-53-01")) hex.append(String.format("%02x", b));
    System.out.println(hex);
    System.out.println(WakePacket.broadcast(new byte[] { (byte) 192, (byte) 168, 0, 101 }, 24));
    System.out.println(WakePacket.broadcast(new byte[] { 10, 1, 2, 3 }, 20));
    try { WakePacket.build("00:00:00:00:00:00"); System.out.println("accepted"); } catch (IllegalArgumentException e) { System.out.println("refused"); }
  }
}
`);
      const compiled = Bun.spawnSync([JAVAC!, "-d", join(dir, "out"), join(pkg, "WakePacket.java"), join(pkg, "Check.java")], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      expect(compiled.stderr.toString()).toBe("");
      const run = Bun.spawnSync([JAVA!, "-cp", join(dir, "out"), "dev.switchyard.mobile.Check"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      const [packet, home, wide, zeros] = run.stdout.toString().trim().split(/\r?\n/);
      expect(packet).toBe(MAGIC.toString("hex"));
      expect(home).toBe("192.168.0.255");
      expect(wide).toBe("10.1.15.255");
      expect(zeros).toBe("refused");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

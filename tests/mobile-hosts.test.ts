// The Android app's reading of host names (mobile/.../Hosts.java), compiled and run with the JDK
// when one is installed: an address a browser reads differently from how it looks must never pass
// as a Tailscale address, since the pairing cookie goes there over plain http.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const MOBILE = join(ROOT, "mobile", "app", "src", "main", "java", "dev", "switchyard", "mobile");
const JAVAC = Bun.which("javac");
const JAVA = Bun.which("java");

/** What a browser makes of a host: the address as a number, or "name" / "invalid". The WHATWG URL parser decides. */
function browser(host: string): number | "name" | "invalid" {
  try {
    const parts = new URL(`http://${host}/`).hostname.split(".");
    return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part)) ? parts.reduce((sum, part) => sum * 256 + Number(part), 0) : "name";
  } catch {
    return "invalid";
  }
}

const HOSTS = [
  "100.64.0.1", "100.127.255.254", "100.101.102.103", "100.63.255.255", "100.128.0.1", "192.168.0.1",
  "100.064.0.1", "0100.64.0.1", "100.64.0.01", "0x64.64.0.1", "100.0x40.0.1", "100.64.1", "100.4194305", "1681915905",
  "100.64.0.1.", "100.64..1", "100.64.0.256", "1.2.3.4.5", "100.64.0.1%2e", "0x", "08.1.1.1", "pc.tail1234.ts.net", "PC.Tail1234.TS.NET",
  "ts.net", "evil.com", "x.ts.net.evil.com", "localhost", "127.0.0.1",
];

describe.skipIf(!JAVAC || !JAVA)("the Android app's host names (mobile/.../Hosts.java)", () => {
  test("reads addresses as a browser does, and accepts only the plain spelling of a Tailscale address", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosts-java-"));
    try {
      const pkg = join(dir, "src", "dev", "switchyard", "mobile");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "Hosts.java"), readFileSync(join(MOBILE, "Hosts.java")));
      writeFileSync(join(pkg, "Check.java"), `package dev.switchyard.mobile;
public class Check {
  public static void main(String[] args) {
    for (String host : args) System.out.println(Hosts.ipv4(host) + " " + Hosts.tailnet(host));
    System.out.println(Hosts.tailnetAddress(new byte[] { 100, 64, 0, 1 }) + " " + Hosts.tailnetAddress(new byte[] { 100, 52, 0, 1 }));
    byte[] six = new byte[16]; six[0] = (byte) 0xfd; six[1] = 0x7a; six[2] = 0x11; six[3] = 0x5c; six[4] = (byte) 0xa1; six[5] = (byte) 0xe0;
    byte[] other = new byte[16]; other[0] = (byte) 0xfd;
    System.out.println(Hosts.tailnetAddress(six) + " " + Hosts.tailnetAddress(other));
  }
}
`);
      const compiled = Bun.spawnSync([JAVAC!, "-d", join(dir, "out"), join(pkg, "Hosts.java"), join(pkg, "Check.java")], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      expect(compiled.stderr.toString()).toBe("");
      const run = Bun.spawnSync([JAVA!, "-cp", join(dir, "out"), "dev.switchyard.mobile.Check", ...HOSTS], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      const lines = run.stdout.toString().trim().split(/\r?\n/);
      const seen = new Map(HOSTS.map((host, i) => {
        const [value, tailnet] = lines[i]!.split(" ");
        return [host, { value: Number(value), tailnet: tailnet === "true" }];
      }));
      // The same address a browser makes of it, or the same refusal.
      for (const host of HOSTS) {
        const expected = browser(host);
        const got = seen.get(host)!.value;
        // The app refuses a host with % in it outright, where a browser would decode it first.
        if (host.includes("%")) expect({ host, got }).toEqual({ host, got: -2 });
        else if (expected === "name") expect({ host, got }).toEqual({ host, got: -1 });
        else if (expected === "invalid") expect({ host, got }).toEqual({ host, got: -2 });
        else expect({ host, got }).toEqual({ host, got: expected });
      }
      const passes = HOSTS.filter((host) => seen.get(host)!.tailnet);
      expect(passes).toEqual(["100.64.0.1", "100.127.255.254", "100.101.102.103", "pc.tail1234.ts.net", "PC.Tail1234.TS.NET"]);
      expect(lines.at(-2)).toBe("true false");
      expect(lines.at(-1)).toBe("true false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the Android app's own rules, as written", () => {
  const read = (name: string) => readFileSync(join(MOBILE, name), "utf8");

  test("plain http to Tailscale needs a VPN on, and the relay's secret never goes to the phone itself", () => {
    const net = read("Net.java");
    expect(net).toContain("NetworkCapabilities.TRANSPORT_VPN");
    expect(net).toContain("getActiveNetwork()");
    expect(read("Api.java")).toContain("Net.problem(c, server)");
    expect(read("Wake.java")).toContain("Net.relayAllowed(url)");
    expect(read("Wake.java")).toContain("Net.problem(c, url)");
    expect(read("MainActivity.java")).toContain("shouldInterceptRequest");
  });

  test("Allow goes through the unlock on every version, queued, and on threads of its own", () => {
    const notifier = read("Notifier.java");
    const allow = notifier.slice(notifier.indexOf("static PendingIntent allow("), notifier.indexOf("static PendingIntent confirm("));
    expect(allow).toContain("UnlockActivity.class");
    expect(allow).not.toContain("SDK_INT");
    const unlock = read("UnlockActivity.java");
    expect(unlock).toContain("onNewIntent");
    expect(unlock).toContain("Sync.urgent");
    expect(read("ActionReceiver.java")).toContain("Sync.urgent(work)");
    expect(read("Render.java")).toContain("hidden(n) ? \"Open\" : \"Allow\"");
  });

  test("a release build without the release key fails", () => {
    const gradle = readFileSync(join(ROOT, "mobile", "app", "build.gradle"), "utf8");
    expect(gradle).not.toMatch(/keystore \? signingConfigs\.release : signingConfigs\.debug/);
    expect(gradle).toContain("checkReleaseKey");
    expect(gradle).toContain('dependsOn checkReleaseKey');
  });
});

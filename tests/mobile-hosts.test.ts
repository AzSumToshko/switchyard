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

/** Compiles these classes of the app with a Check class and runs it; its lines of output. */
function runJava(classes: string[], check: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "mobile-java-"));
  try {
    const pkg = join(dir, "src", "dev", "switchyard", "mobile");
    mkdirSync(pkg, { recursive: true });
    for (const name of classes) writeFileSync(join(pkg, `${name}.java`), readFileSync(join(MOBILE, `${name}.java`)));
    writeFileSync(join(pkg, "Check.java"), `package dev.switchyard.mobile;\nimport java.util.*;\npublic class Check {\n  public static void main(String[] args) {\n${check}\n  }\n}\n`);
    const compiled = Bun.spawnSync([JAVAC!, "-d", join(dir, "out"), ...[...classes, "Check"].map((name) => join(pkg, `${name}.java`))], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    expect(compiled.stderr.toString()).toBe("");
    const run = Bun.spawnSync([JAVA!, "-cp", join(dir, "out"), "dev.switchyard.mobile.Check"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    expect(run.stderr.toString()).toBe("");
    return run.stdout.toString().trim().split(/\r?\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!JAVAC || !JAVA)("the Android app's address and requests (0.22 audit)", () => {
  test("the computer's address is kept one way: lower-case host, no default port, no slash at the end", () => {
    const typed: [string, string][] = [
      ["http://PC.Tail1234.TS.NET:47617/", "http://pc.tail1234.ts.net:47617"],
      ["  HTTP://100.64.0.1:47617//  ", "http://100.64.0.1:47617"],
      ["http://100.64.0.1:80", "http://100.64.0.1"],
      ["https://Switchyard.Example.com:443/", "https://switchyard.example.com"],
      ["https://example.com:8443", "https://example.com:8443"],
      ["http://100.64.0.1:0080", "http://100.64.0.1"],
      ["http://100.64.0.1:047617", "null"],
      ["http://[FD7A:115C:A1E0::1]:47617", "http://[fd7a:115c:a1e0::1]:47617"],
      ["http://user@100.64.0.1:47617", "null"],
      ["http://100.64.0.1:99999", "null"],
      ["http://100.64.0.1:47617/?x=1", "null"],
      ["ftp://100.64.0.1", "null"],
      ["100.64.0.1:47617", "null"],
      ["http://", "null"],
    ];
    const lines = runJava(["Hosts"], typed.map(([value]) => `    System.out.println(Hosts.server(${JSON.stringify(value)}));`).join("\n"));
    expect(lines).toEqual(typed.map(([, plain]) => plain));
  });

  test("a VPN counts as Tailscale only with a Tailscale address of its own", () => {
    const lines = runJava(["Hosts"], `
    byte[] tail = { 100, 101, 102, 103 };
    byte[] other = { 10, 8, 0, 2 };
    byte[] six = new byte[16]; six[0] = (byte) 0xfd; six[1] = 0x7a; six[2] = 0x11; six[3] = 0x5c; six[4] = (byte) 0xa1; six[5] = (byte) 0xe0; six[15] = 1;
    byte[] otherSix = new byte[16]; otherSix[0] = (byte) 0xfd; otherSix[15] = 1;
    System.out.println(Hosts.tailnetAmong(Arrays.asList(other, tail)));
    System.out.println(Hosts.tailnetAmong(Arrays.asList(otherSix, six)));
    System.out.println(Hosts.tailnetAmong(Arrays.asList(other, otherSix)));
    System.out.println(Hosts.tailnetAmong(new ArrayList<byte[]>()));`);
    expect(lines).toEqual(["true", "true", "false", "false"]);
  });

  test("only Tailscale's VPN: its address, its DNS, and a route to the computer (0.23 review)", () => {
    const lines = runJava(["Hosts"], `
    byte[] tail = { 100, 101, 102, 103 };
    byte[] magic = { 100, 100, 100, 100 };
    byte[] carrier = { 8, 8, 8, 8 };
    byte[] magicSix = new byte[16]; magicSix[0] = (byte) 0xfd; magicSix[1] = 0x7a; magicSix[2] = 0x11; magicSix[3] = 0x5c; magicSix[4] = (byte) 0xa1; magicSix[5] = (byte) 0xe0; magicSix[15] = 0x53;
    byte[] computer = { 100, 90, 1, 2 };
    byte[] elsewhere = { 10, 0, 0, 5 };
    List<byte[]> mine = Arrays.asList(tail);
    List<Hosts.Route> tailnet = Arrays.asList(new Hosts.Route(new byte[] { 100, 64, 0, 0 }, 10));
    List<Hosts.Route> everything = Arrays.asList(new Hosts.Route(new byte[] { 0, 0, 0, 0 }, 0));
    List<Hosts.Route> narrow = Arrays.asList(new Hosts.Route(new byte[] { 100, 101, 0, 0 }, 16));
    List<byte[]> to = Arrays.asList(computer);
    // Tailscale's VPN: the address, the DNS, a route to the computer (or to everything, with an exit node).
    System.out.println(Hosts.tailscaleNetwork(mine, Arrays.asList(magic), tailnet, to) + " " + Hosts.tailscaleNetwork(mine, Arrays.asList(carrier, magicSix), everything, to) + " " + Hosts.tailscaleNetwork(mine, Arrays.asList(magic), null, null));
    // Another VPN that gave itself a Tailscale address: no Tailscale DNS, or no route to the computer.
    System.out.println(Hosts.tailscaleNetwork(mine, Arrays.asList(carrier), tailnet, to) + " " + Hosts.tailscaleNetwork(mine, new ArrayList<byte[]>(), tailnet, to) + " " + Hosts.tailscaleNetwork(mine, Arrays.asList(magic), narrow, to) + " " + Hosts.tailscaleNetwork(mine, Arrays.asList(magic), tailnet, Arrays.asList(elsewhere)) + " " + Hosts.tailscaleNetwork(mine, Arrays.asList(magic), tailnet, new ArrayList<byte[]>()));
    // No Tailscale address at all.
    System.out.println(Hosts.tailscaleNetwork(Arrays.asList(carrier), Arrays.asList(magic), tailnet, to));
    System.out.println(Hosts.TAILSCALE + " " + Hosts.NO_TAILNET_ADDRESS + " " + Hosts.NO_TAILSCALE_DNS + " " + Hosts.NO_ROUTE);`);
    expect(lines).toEqual(["0 0 0", "2 2 3 3 3", "1", "0 1 2 3"]);
  });

  test("Allow outside the page only for a request shown whole and short; each request has a notification of its own (0.23 review)", () => {
    const lines = runJava(["Requests"], `
    String sixLines = "a\\nb\\nc\\nd\\ne\\nf", sevenLines = sixLines + "\\ng";
    System.out.println(Requests.fits("", 10, 0) + " " + Requests.fits("0123456789", 10, 1) + " " + Requests.fits("01234567890", 10, 1) + " " + Requests.fits(sixLines, 36, 6) + " " + Requests.fits(sevenLines, 36, 6));
    // Whole and short: Allow. Without the id to allow with, not whole, hidden, or too long: no Allow.
    System.out.println(Requests.mayAllowInNotification("a1", true, "Run a command", "$ npm test") + " " + Requests.mayAllowInNotification("", true, "Run a command", "$ npm test") + " " + Requests.mayAllowInNotification("a1", false, "Run a command", "$ npm test") + " " + Requests.mayAllowHere(true, "a1", true, "Run", "$ ls", 36, 3, 6) + " " + Requests.mayAllowInNotification("a1", true, "Run a command", "x".repeat(36 * 6 + 1)) + " " + Requests.mayAllowInNotification("a1", true, "Run a command", sevenLines));
    // A narrow widget card: the same words fit a wide one only.
    System.out.println(Requests.mayAllowHere(false, "a1", true, "Run a command", "$ npm run build -- --watch", 12, 2, 1) + " " + Requests.mayAllowHere(false, "a1", true, "Run a command", "$ npm run build -- --watch", 40, 2, 1));
    // Two open requests of one task: an agent's own and a tool's. Each is kept by its own id, and both are shown.
    String own = Requests.key("t1.4", "t1.4", "t1"), tool = Requests.key("qx81", "", "t1"), old = Requests.key("", "p9", "t1"), none = Requests.key("", "", "t1");
    System.out.println(own + " " + tool + " " + old + " " + none + " " + (own.hashCode() != tool.hashCode()));
    System.out.println(Requests.toShow(Arrays.asList(own, tool), new HashSet<>(), new HashSet<>()));
    // One already showing, or swiped away before, is not shown again; nor is one listed twice.
    System.out.println(Requests.toShow(Arrays.asList(own, tool, tool), new HashSet<>(Arrays.asList(own)), new HashSet<>()) + " " + Requests.toShow(Arrays.asList(own, tool), new HashSet<>(), new HashSet<>(Arrays.asList(tool))));
    // Answering the tool's request ends only its notification: the agent's own is still waiting.
    Set<String> stillWaiting = new HashSet<>(Arrays.asList(own));
    System.out.println(Requests.over(own, "t1", 500, stillWaiting, new HashSet<>(), 1000) + " " + Requests.over(tool, "t1", 500, stillWaiting, new HashSet<>(), 1000));`);
    expect(lines).toEqual(["true true false true false", "true false false false false false", "false true", "t1.4 qx81 p9 task:t1 true", "[t1.4, qx81]", "[qx81] [t1.4]", "false true"]);
  });

  test("a glance older than a request does not end it", () => {
    const lines = runJava(["Requests"], `
    Set<String> waiting = new HashSet<>(Arrays.asList("a2"));
    Set<String> none = new HashSet<>();
    // A glance from 1000 that does not list a2: a2 made at 1500 stays; one made at 500 is over.
    System.out.println(Requests.over("a3", "t1", 1500, none, none, 1000) + " " + Requests.over("a3", "t1", 500, none, none, 1000) + " " + Requests.over("a2", "t1", 500, waiting, none, 1000));
    // Hidden details: the task still asking keeps its notification.
    System.out.println(Requests.over("", "t1", 500, none, new HashSet<>(Arrays.asList("t1")), 1000) + " " + Requests.over("a3", "t1", 0, none, none, 0));
    // A late glance is not kept over a newer one; a far older one means the clock moved.
    System.out.println(Requests.newer(1000, 5000) + " " + Requests.newer(5000, 1000) + " " + Requests.newer(1000, 1000 + Requests.LATE_MS + 1) + " " + Requests.newer(0, 5000));`);
    expect(lines).toEqual(["false true false", "false true", "false true true true"]);
  });
});

describe.skipIf(!JAVAC || !JAVA)("the Android app's requests (0.23.1 review)", () => {
  test("an answer the computer calls already given keeps its notification until a glance says the request is over", () => {
    const lines = runJava(["Requests"], `
    System.out.println(Requests.afterAnswer(200) + " " + Requests.afterAnswer(204) + " " + Requests.afterAnswer(409) + " " + Requests.afterAnswer(500) + " " + Requests.afterAnswer(0));
    // An agent's own request and a tool's in one task: Allow on the tool's came back 409 from a computer that matched only the agent's.
    String own = Requests.key("t1.4", "t1.4", "t1"), tool = Requests.key("qx81", "", "t1");
    Set<String> both = new HashSet<>(Arrays.asList(own, tool)), onlyOwn = new HashSet<>(Arrays.asList(own)), none = new HashSet<>();
    System.out.println(Requests.over(tool, "t1", 500, both, none, 1000) + " " + Requests.over(tool, "t1", 500, onlyOwn, none, 1000) + " " + Requests.over(own, "t1", 500, onlyOwn, none, 1000));`);
    expect(lines).toEqual(["GONE GONE CHECK KEEP KEEP", "false true false"]);
  });

  test("Allow asks once more, with all of what will run, however long", () => {
    const lines = runJava(["Requests"], `
    String command = "$ " + "x".repeat(2000) + "\\nrm -rf build";
    String text = Requests.confirmText("Run a command", command, "Clean the build");
    System.out.println(text.contains(command) + " " + text.startsWith("Run a command\\n\\n") + " " + text.endsWith("\\n\\nTask: Clean the build"));
    System.out.println(Requests.confirmText("Open a page", "", null).replace("\\n", "|"));
    // An Allow from a notification made before the app carried what will run opens the page instead.
    System.out.println(Requests.mayConfirm(null) + " " + Requests.mayConfirm("") + " " + Requests.mayConfirm("$ ls"));
    // The guess at what fits stays the first filter: Allow is not offered for what clearly does not.
    System.out.println(Requests.mayAllowInNotification("a1", true, "Run a command", "x".repeat(36 * 6 + 1)) + " " + Requests.mayAllowInNotification("a1", true, "Run a command", "$ npm test"));`);
    expect(lines).toEqual(["true true true", "Open a page||It names nothing more to run or change.", "false true true", "false true"]);
  });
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

  test("Allow and Deny go through the unlock on every version, queued, and on threads of its own", () => {
    const notifier = read("Notifier.java");
    const answers = notifier.slice(notifier.indexOf("static PendingIntent allow("), notifier.indexOf("static PendingIntent confirm("));
    expect(answers).toContain("UnlockActivity.class");
    expect(answers).toContain("static PendingIntent deny(");
    expect(answers).not.toContain("SDK_INT");
    // Neither answer is taken from a broadcast, a notification's Deny asks for the unlock too, and a widget's goes the same way.
    expect(notifier).not.toContain("act(c, ActionReceiver.DENY");
    expect(notifier).toMatch(/deny = new Notification\.Action\.Builder\(deny\)\.setAuthenticationRequired\(true\)/);
    expect(read("Render.java")).toContain("Notifier.deny(c, askExtras(n))");
    expect(read("Render.java")).not.toContain("ActionReceiver.DENY");
    const unlock = read("UnlockActivity.java");
    // Allow is sent only from its question, which shows the request in full; Deny goes as it is tapped.
    expect(unlock).toContain('.setPositiveButton("Allow this", (dialog, which) -> send(intent))');
    expect(unlock).toContain("Requests.confirmText(");
    expect(unlock).toContain("Requests.mayConfirm(command)");
    expect(notifier).toContain('"command", command, "about", task');
    expect(read("Render.java")).toContain('"command", n.optString("command"), "about", n.optString("detail")');
    // A 409 no longer takes a request's notification away by itself.
    expect(read("ActionReceiver.java")).toContain("Requests.afterAnswer(f.status) == Requests.AfterAnswer.CHECK");
    expect(read("ActionReceiver.java")).not.toMatch(/f\.status == 409 && \(ALLOW[^\n]*\n\s*Notifier\.answered\(c, task, ask, title, null, true\)/);
    expect(unlock).toContain("onNewIntent");
    expect(unlock).toContain("Sync.urgent");
    expect(unlock).toContain("ActionReceiver.DENY.equals(intent.getAction())");
    expect(read("ActionReceiver.java")).toContain("if (ALLOW.equals(action) || DENY.equals(action)) return;");
  });

  test("0.23 review: Allow only for words shown whole, a notification per request, a failed answer keeps it, no /api/ page from outside", () => {
    const notifier = read("Notifier.java");
    expect(notifier).toContain("Requests.mayAllowInNotification(askId, e.optBoolean(\"whole\"), body, command)");
    expect(notifier).toContain("nm.notify(TAG_ASK, request.hashCode(), b.build())");
    expect(notifier).not.toContain("TAG_ASK, taskId.hashCode()");
    expect(notifier).toContain("Requests.toShow(ids, showing, notedBefore(c))");
    expect(notifier).toContain("glance.optBoolean(\"askAlerts\", false)");
    expect(notifier).toContain("Notification.Builder.recoverBuilder(c, before)");
    const render = read("Render.java");
    expect(render).toContain("Requests.mayAllowHere(hidden(n), n.optString(\"askId\"), n.optBoolean(\"whole\")");
    expect(render).toContain("else card.setViewVisibility(R.id.allow, View.GONE);");
    expect(render).toContain('button(c, row, "Open", Notifier.open(c, needRoute(n)))');
    const main = read("MainActivity.java");
    expect(main).toContain("computerOrigin(link) && pageLink(link)");
    expect(main).toContain("a different computer than the one this phone is paired with");
    const net = read("Net.java");
    expect(net).toContain("Hosts.tailscaleNetwork(addresses, dns, routes, computer)");
    expect(net).toContain("link.getDnsServers()");
    expect(net).toContain("link.getRoutes()");
  });

  test("0.22 audit: only Tailscale's VPN, the address compared one way, window.open caught, Allow only after the unlock", () => {
    const net = read("Net.java");
    expect(net).toContain("getLinkProperties(network)");
    expect(net).toContain("tailscale(cm, active, computer)");
    expect(net).toContain("default: return OTHER_VPN;");
    const main = read("MainActivity.java");
    // Hosts are compared through computerHost / computerOrigin, never by plain equals on the kept address.
    expect(main).not.toMatch(/getHost\(\)\.equals\(/);
    expect(main).not.toContain("startsWith(server()");
    expect(main).toContain("Hosts.server(typed)");
    expect(main).toContain("Hosts.server(asked)");
    expect(main).toContain("onCreateWindow");
    expect(main).toContain("!underApi(shown)");
    expect(read("Store.java")).toContain("Hosts.server(raw)");
    const receiver = read("ActionReceiver.java");
    expect(receiver).toContain("if (ALLOW.equals(action) || DENY.equals(action)) return;");
    expect(read("UnlockActivity.java")).toContain("ActionReceiver.answerUnlocked(");
    const notifier = read("Notifier.java");
    expect(notifier).toContain("Requests.over(");
    expect(notifier).toContain('"app".equals(e.optString("kind")) && BuildConfig.STORE');
    expect(read("Sync.java")).toContain("Requests.newer(");
    const live = read("LiveService.java");
    expect(live).toContain("if (shown) Sync.ack(this, seq);");
    expect(live).toContain("BuildConfig.STORE ? START_NOT_STICKY : START_STICKY");
    expect(read("BootReceiver.java")).toContain("LiveService.startInBackground(c)");
    expect(read("RefreshJob.java")).toContain("LiveService.startInBackground(c)");
    expect(readFileSync(join(ROOT, "tools", "build-mobile.ps1"), "utf8")).toContain("bundlePlayRelease");
  });

  test("a release build without the release key fails", () => {
    const gradle = readFileSync(join(ROOT, "mobile", "app", "build.gradle"), "utf8");
    expect(gradle).not.toMatch(/keystore \? signingConfigs\.release : signingConfigs\.debug/);
    expect(gradle).toContain("checkReleaseKey");
    expect(gradle).toContain('dependsOn checkReleaseKey');
  });
});

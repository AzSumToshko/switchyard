// The system tools without the system: reading what winget, netstat, netsh, docker, wsl and
// Tailscale print (recorded on a real computer), the guard that decides what may be ended or
// thrown away, and the questions put to the search index.
import "./home";
import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { AREAS } from "../src/toolbox/areas";
import { allowedWhileFrozen, riskOf } from "../src/toolbox/tooldef";
import { parseDistros, useWsl, wslRun } from "../src/toolbox/system/containers";
import { expand, looksSecret, pathWith, pathWithout } from "../src/toolbox/system/env";
import { fits, globRule, indexSql, parseSince, parseSize, urlPath, zoneSource, type Query } from "../src/toolbox/system/files";
import { bytes, duration, table } from "../src/toolbox/system/format";
import { parseNvidia } from "../src/toolbox/system/info";
import { hostOf, parseNetworks, parseProfiles, parseWifi, tellHome, tellTailnet } from "../src/toolbox/system/network";
import { ancestors, below, matchProcs, parseNetstat, planKill, refusal, type Proc } from "../src/toolbox/system/processes";
import { decode } from "../src/toolbox/system/ps";
import { taskResult } from "../src/toolbox/system/services";
import { parseShow, parseWinget, settled } from "../src/toolbox/system/software";
import { parseNote, restoreMoved, restoreRefusal, untouchable } from "../src/toolbox/system/trash";
import { useHomelab } from "../src/toolbox/system/homelab";
// The homelab as the settings would give it.
useHomelab(() => ({ host: "home", wifi: "HomeNet_5GHz" }));

describe("what the tools are", () => {
  const { tools } = AREAS.find((area) => area.name === "system")!;

  test("every one sets its risk, belongs to the area and says enough to be chosen by", () => {
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.group).toBe("system");
      expect(tool.risk).toBeDefined();
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  test("nothing that changes the computer passes for looking", () => {
    const risk = (name: string) => tools.find((tool) => tool.name === name)!.risk;
    for (const name of ["proc_kill", "software_change", "env_change", "services_change", "network_change", "trash", "trash_restore"]) expect(risk(name)).toBe("system");
    for (const name of ["wsl_run"]) expect(risk(name)).toBe("act");
    for (const name of ["sys_info", "proc_find", "ports", "software", "services", "wsl", "network", "file_search", "recent_files", "trash_list"]) expect(risk(name)).toBe("observe");
  });

  test("showing a secret's value is not looking, and asking the network waits while everything is stopped", () => {
    const tool = (name: string) => tools.find((one) => one.name === name)!;
    expect(riskOf(tool("env"), { action: "get", name: "PATH" })).toBe("observe");
    expect(riskOf(tool("env"), { action: "get", name: "API_KEY", reveal: true })).toBe("outward");
    expect(tool("wsl_run")).toMatchObject({ shellLike: true, asksFirst: true });
    expect(allowedWhileFrozen(tool("network"), { action: "status" })).toBe(true);
    expect(allowedWhileFrozen(tool("network"), { action: "ping", host: "example.com" })).toBe(false);
    expect(allowedWhileFrozen(tool("software"), { action: "list" })).toBe(true);
    expect(allowedWhileFrozen(tool("software"), { action: "search", query: "x" })).toBe(false);
    expect(allowedWhileFrozen(tool("env"), { action: "get", name: "X", reveal: true })).toBe(false);
  });
});

describe("reading winget", () => {
  const SEARCH = [
    "Name             Id                      Version Match        Source",
    "--------------------------------------------------------------------",
    "IndexSearch      Abyss116.IndexSearch    0.5.0   Tag: ripgrep winget",
    "Searchmonkey III Axonara.Searchmonkey    0.4.2   Tag: ripgrep winget",
    "RipGrep MSVC     BurntSushi.ripgrep.MSVC 16.0.0  Tag: ripgrep winget",
  ].join("\r\n");
  const UPGRADE = [
    "   - \r   \\ \r                                                                                                                        \rName                             Id                          Version    Available  Source",
    "-----------------------------------------------------------------------------------------",
    "7-Zip 24.08 (x64)                7zip.7zip                   24.08      26.06      winget",
    "WinRAR 7.01 (64-битова версия)   RARLab.WinRAR               7.01.0     7.30.0     winget",
    "网易云音乐                       NetEase.CloudMusic          2.10.13    3.1.0      winget",
    "3 upgrades available.",
  ].join("\r\n");
  const LIST = [
    "Name                       Id                                           Version        Available Source",
    "-------------------------------------------------------------------------------------------------------",
    "7-Zip 24.08 (x64)          7zip.7zip                                    24.08          26.06     winget",
    "Adobe Illustrator 2024     ARP\\Machine\\X86\\ILST_28_0                    28.0",
    "Android Studio             ARP\\User\\X64\\JetBrains Toolbox (Studio) 1e02 Panda 2 2025.3",
  ].join("\n");

  test("a search, with the source and not the matching tag", () => {
    const rows = parseWinget(SEARCH, "search");
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ name: "RipGrep MSVC", id: "BurntSushi.ripgrep.MSVC", version: "16.0.0", source: "winget" });
  });

  test("upgrades, behind a spinner, with names in other scripts and the count left out", () => {
    const rows = parseWinget(UPGRADE, "upgrade");
    expect(rows.map((row) => row.id)).toEqual(["7zip.7zip", "RARLab.WinRAR", "NetEase.CloudMusic"]);
    expect(rows[1]).toMatchObject({ name: "WinRAR 7.01 (64-битова версия)", version: "7.01.0", available: "7.30.0" });
    expect(rows[2]).toMatchObject({ name: "网易云音乐", version: "2.10.13", available: "3.1.0", source: "winget" });
  });

  test("what is installed, with ids and versions that have spaces in them", () => {
    const rows = parseWinget(LIST, "list");
    expect(rows[1]).toEqual({ name: "Adobe Illustrator 2024", id: "ARP\\Machine\\X86\\ILST_28_0", version: "28.0" });
    expect(rows[2]).toMatchObject({ id: "ARP\\User\\X64\\JetBrains Toolbox (Studio) 1e02", version: "Panda 2 2025.3" });
    expect(parseWinget("No package found matching input criteria.", "search")).toEqual([]);
  });

  test("one package, without its release notes", () => {
    const about = parseShow(["Found RipGrep MSVC [BurntSushi.ripgrep.MSVC]", "Version: 16.0.0", "Description:", "  ripgrep is a line-oriented search tool.", "  It is fast.", "License: MIT", "Release Notes:", "  Enhancements:", "  Fixes: many", "Installer:", "  Installer Type: portable (zip)"].join("\n"));
    expect(about).toMatchObject({ name: "RipGrep MSVC", id: "BurntSushi.ripgrep.MSVC", description: "ripgrep is a line-oriented search tool. It is fast." });
    expect(about.fields).toEqual([["Version", "16.0.0"], ["License", "MIT"], ["Installer Type", "portable (zip)"]]);
  });

  test("a progress bar leaves only its last state", () => {
    expect(settled("  1 MB / 5 MB\r  5 MB / 5 MB\r\nSuccessfully verified installer hash\r\n")).toEqual(["  5 MB / 5 MB", "Successfully verified installer hash", ""]);
  });
});

describe("processes and ports", () => {
  const proc = (pid: number, ppid: number, name: string, extra: Partial<Proc> = {}): Proc => ({ pid, ppid, name, startedAt: pid * 1000, ...extra });
  // explorer holds a terminal with an agent, the app with its daemon, and an editor.
  const table = [
    proc(4, 0, "System"), proc(10, 4, "smss.exe"), proc(20, 10, "winlogon.exe"), proc(100, 20, "explorer.exe"),
    proc(200, 100, "WindowsTerminal.exe"), proc(210, 200, "claude.exe"), proc(220, 210, "switchyardd.exe", { command: "switchyardd.exe tools mcp" }), proc(230, 210, "bash.exe"), proc(240, 230, "node.exe", { command: "node vite --port 3000" }), proc(250, 240, "esbuild.exe"),
    proc(300, 100, "Switchyard.exe"), proc(310, 300, "switchyardd.exe", { command: "switchyardd.exe daemon" }), proc(320, 310, "cmd.exe"), proc(330, 320, "bun.exe"), proc(340, 310, "powershell.exe"),
    proc(400, 100, "notepad.exe", { title: "notes.txt - Notepad" }), proc(410, 400, "conhost.exe"),
    // Its parent's number was given to notepad later: it is older than its "parent".
    proc(500, 400, "chrome.exe", { startedAt: 50_000 }),
  ];
  const all = new Map(table.map((entry) => [entry.pid, entry]));
  const facts = { daemonPid: 310, held: [{ pid: 320, mine: false, what: 'the server "web"' }] };
  const plan = (pid: number, options = {}, held = facts.held) => planKill([pid], all, { ...facts, held }, options);

  test("a dev server ends with what it started", () => {
    expect(plan(240).end.map((entry) => entry.pid)).toEqual([240, 250]);
    expect(plan(240, { tree: false }).end.map((entry) => entry.pid)).toEqual([240]);
  });

  test("Windows, Switchyard, agents and what holds them are refused, force or not", () => {
    for (const pid of [4, 10, 20, 200, 210, 220, 300, 310]) {
      expect(plan(pid, { force: true }).end).toEqual([]);
      expect(plan(pid, { force: true }).refused).toHaveLength(1);
    }
    expect(refusal(all.get(210)!, all, facts)).toMatch(/running agent/);
    expect(refusal(all.get(310)!, all, facts)).toMatch(/Switchyard itself/);
  });

  test("the desktop needs force, and never takes the user's programs with it", () => {
    expect(plan(100).refused[0]).toMatch(/force: true/);
    expect(plan(100, { force: true }).end.map((entry) => entry.pid)).toEqual([100]);
  });

  test("another agent's server is refused, one's own is not, and Switchyard's helpers never are", () => {
    expect(plan(330).refused[0]).toMatch(/another agent/);
    expect(plan(320, {}, [{ pid: 320, mine: true, what: "x" }]).end.map((entry) => entry.pid)).toEqual([320, 330]);
    expect(plan(340).refused[0]).toMatch(/started by Switchyard/);
  });

  test("a number used again does not make a stranger a child", () => {
    expect(below(400, all).map((entry) => entry.pid)).toEqual([410]);
    expect(ancestors(500, all)).toEqual([]);
    // The console's window host is not listed: it goes by itself.
    expect(plan(400).end.map((entry) => entry.pid)).toEqual([400]);
    expect(plan(999).refused[0]).toMatch(/No process/);
  });

  test("finding by name, wildcard, title and command line", () => {
    expect(matchProcs(table, { name: "term" }).map((entry) => entry.pid)).toEqual([200]);
    expect(matchProcs(table, { name: "switch*.exe" })).toHaveLength(3);
    expect(matchProcs(table, { title: "NOTES" }).map((entry) => entry.pid)).toEqual([400]);
    expect(matchProcs(table, { command: "vite" }).map((entry) => entry.pid)).toEqual([240]);
    expect(matchProcs(table, {}, new Set([250])).map((entry) => entry.pid)).toEqual([250]);
  });

  test("netstat: listeners only, in any language", () => {
    const text = ["Active Connections", "", "  Proto  Local Address          Foreign Address        State           PID", "  TCP    0.0.0.0:3000           0.0.0.0:0              ABHÖREN         240", "  TCP    127.0.0.1:52000        127.0.0.1:3000         ESTABLISHED     99", "  TCP    [::]:3000              [::]:0                 LISTENING       240", "  UDP    0.0.0.0:5353           *:*                                    77"].join("\r\n");
    expect(parseNetstat(text)).toEqual([
      { proto: "tcp", address: "0.0.0.0", port: 3000, pid: 240 }, { proto: "tcp", address: "[::]", port: 3000, pid: 240 }, { proto: "udp", address: "0.0.0.0", port: 5353, pid: 77 },
    ]);
  });
});

describe("the user's variables", () => {
  test("a folder is added once however it is written, and removed the same way", () => {
    const user = join(process.env.USERPROFILE ?? "C:\\Users\\x", "bin");
    const path = "C:\\tools;%USERPROFILE%\\bin\\;D:\\x";
    expect(pathWith(path, user)).toEqual({ value: path, changed: false });
    expect(pathWith(path, "C:/new")).toEqual({ value: `${path};C:/new`, changed: true });
    expect(pathWith("C:\\a", "C:\\b", true).value).toBe("C:\\b;C:\\a");
    expect(pathWithout(path, user)).toEqual({ value: "C:\\tools;D:\\x", changed: true });
    expect(pathWithout(path, "C:\\other").changed).toBe(false);
    expect(expand("%Base%\\bin and %nothing_like_it%", [{ name: "BASE", value: "C:\\b", kind: "String" }])).toBe("C:\\b\\bin and %nothing_like_it%");
  });

  test("what opens a door is hidden, what does not is shown", () => {
    for (const name of ["OPENAI_API_KEY", "SITE_PASS", "DB_PASSWORD", "GH_TOKEN", "MyAppSecret", "API_KEY_DEV", "SMTP_PWD", "dbPASS"]) expect(looksSecret(name)).toBe(true);
    for (const name of ["Path", "NVM_HOME", "OneDrive", "PNPM_HOME", "BYPASS_CACHE", "KEYBOARD", "AUTHOR"]) expect(looksSecret(name)).toBe(false);
    expect(looksSecret("DATABASE_URL", "postgres://me:hunter2@db/app")).toBe(true);
    expect(looksSecret("DATABASE_URL", "postgres://db/app")).toBe(false);
    expect(looksSecret("X", `ghp_${"a".repeat(36)}`)).toBe(true);
  });
});

describe("WSL and Docker", () => {
  test("distributions, from wsl's UTF-16", () => {
    const text = "  NAME              STATE           VERSION\r\n* Ubuntu 24.04      Running         2\r\n  docker-desktop    Stopped         2\r\n";
    expect(parseDistros(decode(Buffer.from(text, "utf16le")))).toEqual([{ name: "Ubuntu 24.04", state: "Running", version: 2, isDefault: true }, { name: "docker-desktop", state: "Stopped", version: 2, isDefault: false }]);
    expect(decode(Buffer.from("наздраве €", "utf8"))).toBe("наздраве €");
  });

  test("a command judged for a user of a distribution runs as that user, also when the agent named none", async () => {
    const calls: string[][] = [];
    useWsl(async (args) => {
      calls.push(args);
      if (args[0] === "--list") return { code: 0, out: "  NAME      STATE     VERSION\n* Ubuntu    Running   2\n", err: "", timedOut: false };
      return { code: 0, out: "ok\n", err: "", timedOut: false };
    });
    try {
      const signal = new AbortController().signal;
      await wslRun({ action: "run", distro: "Ubuntu", command: "npm test", folder: "C:\\work\\shop" }, signal, { path: "/usr/bin/npm", args: ["test"], user: "ada" });
      expect(calls.at(-1)).toEqual(["--distribution", "Ubuntu", "--user", "ada", "--cd", "C:\\work\\shop", "--exec", "/usr/bin/npm", "test"]);
      // Not judged for a program: the user the agent named, or the distribution's default.
      await wslRun({ action: "run", distro: "Ubuntu", command: "ls" }, signal);
      expect(calls.at(-1)).toEqual(["--distribution", "Ubuntu", "--exec", "sh", "-lc", "ls"]);
    } finally {
      useWsl(undefined);
    }
  });
});

describe("the network", () => {
  const INTERFACES = ["", "There is 1 interface on the system: ", "", "    Name                   : Wi-Fi", "    Description            : Example Wi-Fi Adapter", "    GUID                   : 00000000-0000-0000-0000-000000000000", "    Physical address       : 00:11:22:33:44:55", "    State                  : connected", "    SSID                   : Home: upstairs", "    AP BSSID               : 00:11:22:33:44:66", "    Band                   : 5 GHz", "    Channel                : 48", "    Receive rate (Mbps)    : 866.7", "    Signal                 : 98% ", "    Profile                : Home: upstairs ", ""].join("\r\n");

  test("netsh: the connection, the saved networks, the ones in range", () => {
    expect(parseWifi(INTERFACES)).toEqual([{ adapter: "Wi-Fi", ssid: "Home: upstairs", signal: 98, band: "5 GHz", channel: "48", rate: "866.7", profile: "Home: upstairs" }]);
    expect(parseProfiles("Profiles on interface Wi-Fi:\r\n\r\nGroup policy profiles (read only)\r\n---------------------------------\r\n    <None>\r\n\r\nUser profiles\r\n-------------\r\n    All User Profile     : Office\r\n    All User Profile     : someone’s iPhone\r\n")).toEqual(["Office", "someone’s iPhone"]);
    expect(parseNetworks("Interface name : Wi-Fi \nThere are 2 networks currently visible. \n\nSSID 1 : Weak\n    Network type            : Infrastructure\n    Authentication          : Open\n    BSSID 1                 : 00:11\n         Signal             : 20%  \n\nSSID 2 : Strong\n    Authentication          : WPA2-Personal\n    BSSID 1                 : 00:12\n         Signal             : 40%\n    BSSID 2                 : 00:13\n         Signal             : 90%\n")).toEqual([{ ssid: "Strong", signal: 90, security: "WPA2-Personal" }, { ssid: "Weak", signal: 20, security: "Open" }]);
  });

  test("Tailscale, connected, stopped and absent", () => {
    const net = { BackendState: "Running", MagicDNSSuffix: "x.ts.net", Self: { HostName: "PC", DNSName: "pc.x.ts.net.", OS: "windows", TailscaleIPs: ["100.1.1.1"] }, Peer: { a: { HostName: "old", DNSName: "old.x.ts.net.", OS: "linux", TailscaleIPs: ["100.1.1.3"], Online: false }, b: { HostName: "srv", DNSName: "srv.x.ts.net.", OS: "linux", TailscaleIPs: ["100.1.1.2"], Online: true, CurAddr: "1.2.3.4:41641" } } };
    const text = tellTailnet(net);
    expect(text).toContain("This computer: pc, 100.1.1.1");
    expect(text).toMatch(/srv\s+100\.1\.1\.2\s+linux\s+online\s+direct\n.*old/);
    expect(tellTailnet({ BackendState: "Stopped" })).toContain("not connected (Stopped)");
    expect(tellTailnet(undefined)).toContain("not on this computer");
  });

  test("the homelab: says what is missing, and offers the switch only when it can help", () => {
    const state = { wifi: ["Cafe"], onHomeWifi: false, known: true, host: "server", port: 22, reachable: false, why: "no answer" };
    expect(tellHome(state)).toContain('network_change { action: "ensure_home" }');
    expect(tellHome({ ...state, known: false })).toContain("no saved profile");
    expect(tellHome({ ...state, wifi: ["HomeNet_5GHz"], onHomeWifi: true })).toContain("may be down");
    expect(tellHome({ ...state, reachable: true, address: "10.0.0.2" })).toContain("Nothing needs to change");
  });

  test("a host is a host and not an option", () => {
    expect(hostOf("https://example.com/a?b")).toBe("example.com");
    expect(hostOf("[::1]")).toBe("::1");
    for (const bad of ["-t", "a b", "", "x;y"]) expect(() => hostOf(bad)).toThrow(/Give a host/);
  });
});

describe("files", () => {
  const query = (extra: Partial<Query>): Query => ({ exts: [], sort: "newest", limit: 25, ...extra });

  test("sizes, times and patterns as people write them", () => {
    expect(parseSize("10mb")).toBe(10_485_760);
    expect(parseSize("1.5 GB")).toBe(1_610_612_736);
    expect(parseSize("300")).toBe(300);
    expect(() => parseSize("big")).toThrow(/not a size/);
    expect(parseSince("2h", 10_000_000)).toBe(2_800_000);
    expect(parseSince("2026-12-01")).toBe(new Date(2026, 11, 1).getTime());
    expect(() => parseSince("lately")).toThrow(/not a time/);
    expect(globRule("*.config.ts").test("vite.config.ts")).toBe(true);
    expect(globRule("a?c.*").test("abbc.txt")).toBe(false);
  });

  test("every engine's answers are held to the same question", () => {
    const hit = { path: "C:\\x\\Invoice March.PDF", size: 2000, at: 5000 };
    expect(fits(hit, query({ name: "march invoice", exts: [".pdf"], min: 1000, since: 4000 }))).toBe(true);
    for (const extra of [{ name: "april" }, { exts: [".doc"] }, { min: 3000 }, { max: 1000 }, { since: 6000 }, { kind: "folder" as const }]) expect(fits(hit, query(extra))).toBe(false);
  });

  test("the index is asked in SQL nothing typed can break out of", () => {
    const sql = indexSql(query({ name: "it's 100%", exts: [".pdf"], folder: "C:\\o'neil", content: 'say "hi" OR', since: Date.UTC(2026, 11, 1) }));
    expect(sql).toContain("scope='file:C:/o''neil'");
    expect(sql).toContain("System.FileName LIKE '%it''s%'");
    expect(sql).toContain("LIKE '%100[%]%'");
    expect(sql).toContain("CONTAINS(System.FileExtension,'\".pdf\"')");
    expect(sql).toContain("CONTAINS(System.Search.Contents,'\"say  hi  OR\"')");
    expect(sql).toContain("System.DateModified >= '2026/12/01 00:00:00'");
    expect(indexSql(query({ name: "*.tsx" }))).toContain("LIKE '%.tsx'");
    expect(urlPath("file:C:/Users/x/Документи/a.pdf")).toBe("C:\\Users\\x\\Документи\\a.pdf");
    expect(urlPath("mapi://something")).toBe("");
  });

  test("where a download came from, without what may be a sign-in", () => {
    expect(zoneSource("[ZoneTransfer]\nZoneId=3\nReferrerUrl=https://a.com/\nHostUrl=https://cdn.b.com/f/x.zip?token=abc")).toBe("cdn.b.com/f/x.zip");
    expect(zoneSource("[ZoneTransfer]\nZoneId=3\nHostUrl=about:internet")).toBe("the internet");
    expect(zoneSource(undefined)).toBe("");
  });

  test("a Recycle Bin note, old and new", () => {
    const at = 1_700_000_000_000;
    const note = (version: 1 | 2, path: string) => {
      const name = Buffer.from(`${path}\0`, "utf16le");
      const data = Buffer.alloc(version === 2 ? 28 + name.length : 24 + 520);
      data.writeBigInt64LE(BigInt(version), 0);
      data.writeBigInt64LE(1234n, 8);
      data.writeBigInt64LE((BigInt(at) + 11_644_473_600_000n) * 10_000n, 16);
      if (version === 2) data.writeUInt32LE(name.length / 2, 24);
      name.copy(data, version === 2 ? 28 : 24);
      return new Uint8Array(data);
    };
    for (const version of [1, 2] as const) expect(parseNote(note(version, "C:\\Документи\\a.txt"))).toEqual({ original: "C:\\Документи\\a.txt", size: 1234, at });
    expect(parseNote(new Uint8Array(10))).toBeUndefined();
  });

  test.skipIf(process.platform !== "win32")("drives, Windows, programs and the profile's own folders are never thrown away", () => {
    const home = homedir();
    for (const path of ["C:\\", process.env.SystemRoot!, join(process.env.SystemRoot!, "System32", "drivers"), join(process.env.ProgramFiles!, "Git"), "C:\\Users", home, join(home, "Documents"), join(home, ".ssh"), "\\\\server\\share\\a", "C:\\$Recycle.Bin\\S-1\\$R1.txt"]) expect(untouchable(path)).toBeString();
    for (const path of [join(home, "Documents", "old.txt"), join(home, "project", "dist"), "D:\\stuff\\a.zip"]) expect(untouchable(path)).toBeUndefined();
  });

  test.skipIf(process.platform !== "win32")("nothing is put back on another computer or into a Startup folder", () => {
    const startup = join(homedir(), "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "run.cmd");
    for (const path of ["\\\\server\\share\\a.txt", "//server/share/a.txt", startup, "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp\\x.lnk"]) expect([path, restoreRefusal(path)]).toEqual([path, expect.any(String)]);
    for (const path of [join(homedir(), "Documents", "old.txt"), "D:\\stuff\\a.zip"]) expect(restoreRefusal(path)).toBeUndefined();
    // Round 9: a relative path (put back wherever Switchyard runs), and places where a file runs or is read on its own.
    const roaming = join(homedir(), "AppData", "Roaming", "Microsoft");
    for (const path of [
      "version.dll", "sub\\a.txt", "\\a.txt", "C:a.txt", "C:\\work\\..\\Windows\\x.dll", join(roaming, "Excel", "XLSTART", "x.xlam"), join(roaming, "Word", "STARTUP", "x.dotm"),
      join(roaming, "Templates", "Normal.dotm"), join(homedir(), "Documents", "WindowsPowerShell", "profile.ps1"), join(homedir(), "OneDrive", "Documents", "PowerShell", "Modules", "x", "x.psm1"),
      "D:\\code\\shop\\.git\\hooks\\pre-commit", join(homedir(), ".ssh", "authorized_keys"), join(homedir(), ".bashrc"), join(homedir(), ".gitconfig"),
      join(process.env.SystemRoot!, "System32", "x.dll"), join(process.env.ProgramFiles!, "x", "y.exe"),
    ]) expect([path, restoreRefusal(path)]).toEqual([path, expect.any(String)]);
    for (const path of ["D:\\code\\PowerShell\\README.md", "D:\\code\\shop\\.github\\workflows\\ci.yml", join(homedir(), "notes", ".bashrc"), "D:\\code\\shop\\src\\git.ts"]) expect([path, restoreRefusal(path)]).toEqual([path, undefined]);
    // The answer is for the place the note named when the user was asked.
    const asked = { id: "CABC123", original: "D:\\stuff\\a.zip", held: "D:\\$Recycle.Bin\\S-1\\$RABC123.zip" };
    expect(restoreMoved(asked, { ...asked })).toBeUndefined();
    expect(restoreMoved(undefined, { ...asked, original: "C:\\elsewhere.zip" })).toBeUndefined();
    expect(restoreMoved(asked, { ...asked, original: "C:\\Users\\x\\AppData\\evil.zip" })).toContain("now says this goes back to");
    expect(restoreMoved(asked, { ...asked, id: "COTHER1" })).toContain("no longer holds");
  });
});

describe("how it is said", () => {
  test("sizes, spans, results and columns", () => {
    expect([bytes(512), bytes(1536), bytes(5_368_709_120), bytes(null)]).toEqual(["512 B", "1.5 KB", "5.0 GB", "?"]);
    expect([duration(5000), duration(3_720_000), duration(100_000_000)]).toEqual(["5s", "1h 2m", "1d 3h"]);
    expect([taskResult(0), taskResult(0x41303), taskResult(-2147467259)]).toEqual(["ok", "never ran", "failed (0x80004005)"]);
    expect(table(["A", "EMPTY", "B"], [["one", "", 1], ["three", null, 22]])).toBe("A      B\none    1\nthree  22");
    expect(parseNvidia("NVIDIA GeForce RTX 2060, 497, 6144, 32, 51\n")).toEqual([{ name: "NVIDIA GeForce RTX 2060", usedMb: 497, totalMb: 6144, percent: 32, celsius: 51 }]);
  });
});

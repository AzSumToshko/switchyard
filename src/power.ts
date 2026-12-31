// Sleep and wake: the phone can put this computer to sleep, and wake it again.
//
// Sleeping is the easy half: the daemon answers, waits a few seconds, and asks Windows to suspend.
// Waking cannot go through the daemon, which is asleep by then. The Android app does it itself with
// a Wake-on-LAN "magic packet": broadcast on the home Wi-Fi when the phone is at home, and through a
// small relay on an always-on machine on the same network (tools/wake-relay) when it is away, since
// a broadcast cannot cross Tailscale. What the phone needs for that (the wired adapter's MAC address,
// the network's broadcast address, and the relay's address and secret) it copies from here while
// the computer is awake.
//
// Windows only lets a network adapter wake the computer when it is "armed" for it (powercfg) and
// listens for magic packets (an advanced adapter property). Both need an administrator, so this file
// only reads them; changing them is one script the user approves with Windows' own prompt.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { HOME } from "./config";
import { readJson, writeJson, writeText } from "./store";

/** Where the relay's address and secret are kept. Not in config.toml: the secret is sent to phones, never to the desktop page. */
export const WAKE_PATH = join(HOME, "wake.json");
/** The script that lets the adapter wake the computer, written here so the Windows prompt can name it. */
export const WAKE_FIX_PATH = join(HOME, "wake-fix.ps1");

/** A refusal the caller can override (tasks are running), or a request it got wrong. */
export class PowerError extends Error {
  constructor(message: string, readonly refused = false) {
    super(message);
  }
}

/** One network adapter as Windows describes it. */
export interface RawAdapter {
  name: string;
  description: string;
  mac: string;
  status: string;
  /** "802.3" for a wired adapter, "Native 802.11" for Wi-Fi. */
  media: string;
  /** The adapter's "*WakeOnMagicPacket" setting, "1" or "0"; null when it has none. */
  magic: string | null;
  pattern: string | null;
}

export interface WakeAdapter {
  /** Windows' name for the connection ("Ethernet"). */
  name: string;
  /** The device's name, which is what powercfg knows it by. */
  description: string;
  mac: string;
  wired: boolean;
  up: boolean;
  address?: string;
  broadcast?: string;
  /** The device can be allowed to wake the computer. */
  programmable: boolean;
  /** It is allowed to. */
  armed: boolean;
  /** It wakes on a magic packet; null when the driver does not say. */
  magicPacket: boolean | null;
  /** It also wakes on other traffic addressed to the computer, which wakes it far too often. */
  pattern: boolean | null;
}

export interface WakeInfo {
  /** The adapter a magic packet should reach, or none when the computer has none that can wake it. */
  adapter?: WakeAdapter;
  /** True when that adapter will wake the computer as things stand. */
  ready: boolean;
  /** What stands in the way, in words. */
  problems: string[];
  /** The script that clears the problems, when they are of the kind a script can clear. */
  fix?: string;
  relay: { url: string; configured: boolean };
  /** Why sleep would be refused right now, when it would be. */
  refusal?: string;
  /** When a sleep that was asked for will happen. */
  sleepAt?: number;
  checkedAt: number;
}

/** What the phone keeps so it can wake the computer later. Only paired phones are given this. */
export interface PhoneWake {
  mac?: string;
  broadcast?: string;
  address?: string;
  ready: boolean;
  relay: { url: string; secret: string } | null;
}

interface RelaySettings {
  relay_url?: string;
  relay_secret?: string;
}

// ---- reading what Windows says ----

/** The device names powercfg lists, one per line; "NONE" means none. */
export function parseDeviceList(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^none$/i.test(line));
}

/** A MAC address as six upper-case pairs joined by colons, or undefined when it is not one. */
export function normalMac(text: string): string | undefined {
  const hex = String(text ?? "").replace(/[^0-9a-f]/gi, "");
  if (hex.length !== 12 || /^0+$/.test(hex) || /^f+$/i.test(hex)) return undefined;
  return hex.toUpperCase().match(/../g)!.join(":");
}

/** The broadcast address of the network `address` is on. */
export function broadcastOf(address: string, netmask: string): string | undefined {
  const parts = (text: string) => {
    const nums = text.split(".").map(Number);
    return nums.length === 4 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : undefined;
  };
  const a = parts(address), m = parts(netmask);
  if (!a || !m) return undefined;
  return a.map((n, i) => (n | (~m[i]! & 255)) & 255).join(".");
}

/** Reads the adapter list the collector script printed. PowerShell prints one object without the array around it. */
export function parseAdapters(json: unknown): RawAdapter[] {
  const list = Array.isArray(json) ? json : json && typeof json === "object" ? [json] : [];
  const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));
  return list.filter((item) => item && typeof item === "object").map((item: any) => ({
    name: text(item.name), description: text(item.description), mac: text(item.mac), status: text(item.status), media: text(item.media),
    magic: item.magic === null || item.magic === undefined || item.magic === "" ? null : text(item.magic),
    pattern: item.pattern === null || item.pattern === undefined || item.pattern === "" ? null : text(item.pattern),
  }));
}

type Interfaces = ReturnType<typeof networkInterfaces>;

/**
 * Chooses the adapter to wake the computer through, and says how it stands. A wired adapter is
 * preferred: almost no computer wakes from sleep over Wi-Fi. Among those, one that is connected and
 * can be armed comes first. Its address and broadcast come from the operating system's own list,
 * matched by MAC address.
 */
export function pickAdapter(adapters: RawAdapter[], programmable: string[], armed: string[], interfaces: Interfaces = {}): WakeAdapter | undefined {
  const same = (list: string[], name: string) => list.some((entry) => entry.toLowerCase() === name.toLowerCase());
  const candidates = adapters
    .map((raw) => ({ raw, mac: normalMac(raw.mac) }))
    .filter((entry) => entry.mac && !/bluetooth/i.test(entry.raw.media + entry.raw.description))
    .map(({ raw, mac }) => {
      const wired = /802\.3/.test(raw.media) && !/802\.11|wireless|wi-?fi/i.test(raw.media + raw.description);
      const ipv4 = Object.values(interfaces).flat().find((net) => net && net.family === "IPv4" && !net.internal && normalMac(net.mac) === mac);
      return {
        name: raw.name, description: raw.description, mac: mac!, wired, up: /^up$/i.test(raw.status),
        address: ipv4?.address, broadcast: ipv4 ? broadcastOf(ipv4.address, ipv4.netmask) : undefined,
        programmable: same(programmable, raw.description), armed: same(armed, raw.description),
        magicPacket: raw.magic === null ? null : raw.magic === "1", pattern: raw.pattern === null ? null : raw.pattern === "1",
      } satisfies WakeAdapter;
    })
    // Only devices that can wake the computer at all, unless the driver reports nothing either way.
    .filter((adapter) => adapter.programmable || adapter.armed || adapter.magicPacket !== null);
  const score = (a: WakeAdapter) => (a.wired ? 8 : 0) + (a.up ? 4 : 0) + (a.programmable || a.armed ? 2 : 0) + (a.address ? 1 : 0);
  return candidates.sort((a, b) => score(b) - score(a))[0];
}

/** Text safe inside single quotes in PowerShell. */
const psQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** What stands between this adapter and a wake from the phone, in words, and the lines that fix it. */
export function wakeProblems(adapter: WakeAdapter | undefined): { ready: boolean; problems: string[]; fix?: string } {
  if (!adapter) return { ready: false, problems: ["No network adapter on this computer can wake it. Wake-on-LAN needs a wired network adapter that supports it."] };
  const problems: string[] = [];
  const lines: string[] = [];
  const label = `${adapter.name} (${adapter.description})`;
  if (!adapter.wired) problems.push(`Only ${label} was found, which is Wi-Fi. Most computers cannot be woken over Wi-Fi; connect a network cable.`);
  if (!adapter.up) problems.push(`${label} is not connected. A magic packet reaches the computer only through a connected cable.`);
  if (!adapter.armed) {
    problems.push(`${label} is not allowed to wake the computer.`);
    if (adapter.programmable) lines.push(`powercfg /deviceenablewake ${psQuote(adapter.description)}`);
  }
  if (adapter.magicPacket === false) {
    problems.push(`${label} does not listen for magic packets.`);
    lines.push(`Set-NetAdapterAdvancedProperty -Name ${psQuote(adapter.name)} -RegistryKeyword '*WakeOnMagicPacket' -RegistryValue 1`);
  }
  // Waking on "pattern" means waking for ordinary traffic addressed to the computer, Tailscale's
  // keep-alives included, so a computer armed for it hardly stays asleep. Only the magic packet should wake it.
  if (adapter.pattern === true) {
    if (adapter.armed) problems.push(`${label} also wakes for ordinary traffic addressed to this computer, so it may not stay asleep.`);
    lines.push(`Set-NetAdapterAdvancedProperty -Name ${psQuote(adapter.name)} -RegistryKeyword '*WakeOnPattern' -RegistryValue 0`);
  }
  const ready = adapter.armed && adapter.magicPacket !== false && adapter.up;
  return { ready, problems, fix: lines.length ? wakeFixScript(adapter, lines) : undefined };
}

/** The script an administrator runs once. Each line can also be typed by hand in an administrator PowerShell. */
export function wakeFixScript(adapter: WakeAdapter, lines: string[]): string {
  return [
    `# Lets this computer be woken from sleep by a magic packet that reaches ${adapter.name} (${adapter.description}).`,
    "# Written by Switchyard and run only after you approve the Windows prompt.",
    "# Changing an adapter setting restarts the adapter, so the network drops for a few seconds.",
    "$ErrorActionPreference = 'Continue'",
    ...lines,
    "Write-Host ''",
    "Write-Host 'Done. Switchyard can wake this computer from the phone now.'",
    "Start-Sleep -Seconds 5",
    "",
  ].join("\r\n");
}

// ---- sleeping ----

/** Statuses of a Switchyard task that sleep would cut off. A scheduled or paused task simply waits. */
const BUSY = new Set(["running", "needs_approval", "queued"]);

/** Why the computer should not go to sleep now, or undefined when nothing would be cut off. */
export function sleepRefusal(tasks: { status: string }[], outside: number): string | undefined {
  const running = tasks.filter((task) => BUSY.has(task.status)).length;
  const parts: string[] = [];
  if (running) parts.push(`${running} ${running === 1 ? "task is" : "tasks are"} running in Switchyard`);
  if (outside > 0) parts.push(`${outside} ${outside === 1 ? "agent you started yourself is" : "agents you started yourself are"} working`);
  if (!parts.length) return undefined;
  return `${parts.join(", and ")}. Sleep would cut ${running + outside === 1 ? "it" : "them"} off.`;
}

/** How long to wait before suspending, so the answer reaches the phone first. */
export function sleepDelay(asked: unknown): number {
  const seconds = Number(asked);
  return Number.isFinite(seconds) ? Math.min(Math.max(Math.round(seconds), 2), 600) : 5;
}

/** Asks Windows to suspend (S3). Wake events stay allowed, or the magic packet could not wake it. */
export const SUSPEND_COMMAND = ["powershell", "-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"];

// ---- the relay ----

/** Checks the relay's address and secret as typed in Settings. Throws a PowerError that says what is wrong. */
export function checkRelay(url: string, secret: string): { url: string; secret: string } {
  const address = String(url ?? "").trim().replace(/\/+$/, "");
  const key = String(secret ?? "").trim();
  if (!address && !key) return { url: "", secret: "" };
  if (!/^https?:\/\/[^\s/]+(:\d+)?$/.test(address)) throw new PowerError("The relay's address is like http://100.101.102.103:47619, with nothing after the port.");
  // A browser, and the phone's app, read 100.064.0.1 as octal (100.52.0.1, a public address): only the plain spelling is taken.
  const typed = address.replace(/^https?:\/\//i, "").replace(/:\d+$/, "").toLowerCase();
  let parsed: string;
  try {
    parsed = new URL(address).hostname;
  } catch {
    throw new PowerError("The relay's address is like http://100.101.102.103:47619, with nothing after the port.");
  }
  if (parsed !== typed) throw new PowerError("Write the relay's address plainly: four numbers from 0 to 255 without leading zeros, like http://100.101.102.103:47619, or its name.");
  // A relay on this computer cannot wake it (it sleeps too), and its 127.0.0.1 would mean the phone itself on the phone.
  if (loopbackRelay(address)) throw new PowerError("The relay runs on another machine that stays on, not on this computer. Use that machine's Tailscale address.");
  if (!relayAddressOk(address)) throw new PowerError("Over plain http the relay has to be on your Tailscale network: an address from 100.64.0.0 to 100.127.255.255, or a name ending in .ts.net. Otherwise use https.");
  if (key.length < 16 || /\s/.test(key)) throw new PowerError("The relay's secret is at least 16 characters, without spaces. install.sh prints it.");
  return { url: address, secret: key };
}

/**
 * Whether the relay's secret may be sent to this address. The phone and this computer send it as
 * a bearer token, so over plain http it goes only inside Tailscale, which encrypts the way itself,
 * or to the same machine (127.x), where it never travels at all.
 */
export function relayAddressOk(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".ts.net") || host === "localhost") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 127 || (a === 100 && b >= 64 && b <= 127);
}

/**
 * True when the relay is this machine itself (127.x, localhost, ::1). The computer may use such a
 * relay, but a phone must never be handed it: on the phone that address is the phone, where any app
 * could be listening for the secret.
 */
export function loopbackRelay(address: string): boolean {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** True for an address Tailscale gives: 100.64.0.0/10, or fd7a:115c:a1e0::/48. */
export function tailnetIp(ip: string): boolean {
  const v4 = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) return Number(v4[1]) === 100 && Number(v4[2]) >= 64 && Number(v4[2]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(ip);
}

/**
 * Whether a .ts.net name leads into Tailscale right now: every address it resolves to is one
 * Tailscale gives. With Tailscale off the name may resolve elsewhere, or not at all. Other hosts
 * are left to relayAddressOk.
 */
export async function relayNameOk(address: string, resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true })): Promise<boolean> {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (new URL(address).protocol !== "http:" || !host.endsWith(".ts.net")) return true;
  try {
    const found = await resolve(host);
    return found.length > 0 && found.every((one) => tailnetIp(one.address));
  } catch {
    return false;
  }
}

// ---- the service ----

/** Lists the physical adapters with their wake settings, as JSON. */
const COLLECT = `$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
@(Get-NetAdapter -Physical | ForEach-Object {
  $a = $_
  $magic = Get-NetAdapterAdvancedProperty -Name $a.Name -RegistryKeyword '*WakeOnMagicPacket'
  $pattern = Get-NetAdapterAdvancedProperty -Name $a.Name -RegistryKeyword '*WakeOnPattern'
  [pscustomobject]@{
    name = $a.Name; description = $a.InterfaceDescription; mac = $a.MacAddress; status = [string]$a.Status; media = [string]$a.PhysicalMediaType
    magic = if ($magic) { [string]@($magic.RegistryValue)[0] } else { $null }
    pattern = if ($pattern) { [string]@($pattern.RegistryValue)[0] } else { $null }
  }
}) | ConvertTo-Json -Depth 3 -Compress`;

/** Windows' own PowerShell by its full path, never whichever "powershell" is first on PATH. */
const POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");

/** Runs a program and gives back what it printed. Slow on a busy computer: powercfg alone can take seconds. */
async function output(command: string[], timeoutMs = 60_000): Promise<string> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true, timeout: timeoutMs });
  const out = await new Response(child.stdout).text();
  await child.exited;
  return out;
}

/** What Windows says about waking: the adapters, and the devices that can be and are allowed to wake it. Run side by side. */
async function collectWindows(): Promise<{ adapters: string; programmable: string; armed: string }> {
  const [adapters, programmable, armed] = await Promise.all([
    output([POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(COLLECT)]),
    output(["powercfg", "/devicequery", "wake_programmable"]),
    output(["powercfg", "/devicequery", "wake_armed"]),
  ]);
  return { adapters, programmable, armed };
}

export class Power {
  private cached?: { at: number; info: Promise<Omit<WakeInfo, "relay" | "refusal" | "sleepAt">> };
  /** Reading the adapters takes seconds; what was read is kept this long. Fixing something reads again. */
  static readonly KEEP_MS = 5 * 60_000;
  private pending?: { timer: ReturnType<typeof setTimeout>; at: number };

  constructor(
    /** What is running now: Switchyard's tasks, and agents started outside it that are working. */
    private busy: () => { tasks: { status: string }[]; outside: number },
    private suspend: () => void = () => void Bun.spawn(SUSPEND_COMMAND, { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true }),
    private collect: () => Promise<{ adapters: string; programmable: string; armed: string }> = collectWindows,
  ) {}

  private settings(): RelaySettings {
    return readJson<RelaySettings>(WAKE_PATH, {});
  }

  /** How the computer can be woken, looked up at most every few minutes unless `fresh`. */
  async info(fresh = false): Promise<WakeInfo> {
    if (fresh || !this.cached || Date.now() - this.cached.at > Power.KEEP_MS) {
      const info = this.read();
      this.cached = { at: Date.now(), info };
      // A failed look is not kept: the next one tries again.
      info.catch(() => { if (this.cached?.info === info) this.cached = undefined; });
    }
    const found = await this.cached.info;
    const relay = this.settings();
    const work = this.busy();
    return { ...found, relay: { url: relay.relay_url ?? "", configured: Boolean(relay.relay_url && relay.relay_secret) }, refusal: sleepRefusal(work.tasks, work.outside), sleepAt: this.pending?.at };
  }

  private async read(): Promise<Omit<WakeInfo, "relay" | "refusal" | "sleepAt">> {
    if (process.platform !== "win32") return { ready: false, problems: ["Waking from the phone is set up on Windows only."], checkedAt: Date.now() };
    const found = await this.collect();
    let adapters: unknown;
    try {
      adapters = JSON.parse(found.adapters.trim() || "[]");
    } catch {
      throw new Error("Windows did not say which network adapters this computer has.");
    }
    const adapter = pickAdapter(parseAdapters(adapters), parseDeviceList(found.programmable), parseDeviceList(found.armed), networkInterfaces());
    return { adapter, ...wakeProblems(adapter), checkedAt: Date.now() };
  }

  /** What a paired phone keeps to wake this computer later, the relay's secret included. */
  async phone(): Promise<PhoneWake> {
    const info = await this.info().catch(() => undefined);
    const relay = this.settings();
    return {
      mac: info?.adapter?.mac, broadcast: info?.adapter?.broadcast, address: info?.adapter?.address, ready: info?.ready ?? false,
      // A relay saved before plain http was held to Tailscale is not handed out: its secret would travel in the open.
      // Nor is one on this machine's own 127.0.0.1: on the phone that address is the phone itself.
      relay: relay.relay_url && relay.relay_secret && relayAddressOk(relay.relay_url) && !loopbackRelay(relay.relay_url) ? { url: relay.relay_url, secret: relay.relay_secret } : null,
    };
  }

  /**
   * Puts the computer to sleep after `delaySeconds`, once the caller has its answer. Refused while
   * work is running, unless `force`. Asking again moves the moment.
   */
  sleep(options: { delaySeconds?: unknown; force?: unknown } = {}): { at: number } {
    const work = this.busy();
    const refusal = sleepRefusal(work.tasks, work.outside);
    if (refusal && options.force !== true) throw new PowerError(refusal, true);
    const delay = sleepDelay(options.delaySeconds);
    this.cancel();
    const at = Date.now() + delay * 1000;
    const timer = setTimeout(() => {
      this.pending = undefined;
      try {
        this.suspend();
      } catch (err) {
        console.error(`[${new Date().toISOString()}] could not put the computer to sleep:`, err);
      }
    }, delay * 1000);
    this.pending = { timer, at };
    return { at };
  }

  /** Calls off a sleep that has not happened yet. True when there was one. */
  cancel(): boolean {
    if (!this.pending) return false;
    clearTimeout(this.pending.timer);
    this.pending = undefined;
    return true;
  }

  /** Saves the relay's address and secret. An empty secret keeps the one already saved. */
  setRelay(url: unknown, secret: unknown): { url: string; configured: boolean } {
    const before = this.settings();
    const given = String(secret ?? "").trim();
    const checked = checkRelay(String(url ?? ""), given || (String(url ?? "").trim() ? before.relay_secret ?? "" : ""));
    writeJson(WAKE_PATH, checked.url ? { relay_url: checked.url, relay_secret: checked.secret } : {}, { pretty: true, mode: 0o600 });
    return { url: checked.url, configured: Boolean(checked.url) };
  }

  /** Asks the relay whether it knows the secret and which computers it wakes, without waking anything. */
  async testRelay(): Promise<string> {
    const { relay_url: url, relay_secret: secret } = this.settings();
    if (!url || !secret) throw new PowerError("No relay is set yet.");
    if (!relayAddressOk(url)) throw new PowerError("The relay's address is plain http outside your Tailscale network, so its secret is not sent there. Set an address on Tailscale, or one with https.");
    if (!(await relayNameOk(url))) throw new PowerError("The relay's name does not lead to an address on your Tailscale network right now, so its secret is not sent there. Is Tailscale on on this computer?");
    let response: Response;
    try {
      response = await fetch(`${url}/check`, { method: "POST", headers: { authorization: `Bearer ${secret}` }, redirect: "error", keepalive: false, signal: AbortSignal.timeout(8000) });
    } catch {
      throw new PowerError(`The relay at ${url} did not answer. Check that the machine it runs on is on, and that this computer reaches it over Tailscale.`);
    }
    if (response.status === 401) throw new PowerError("The relay does not accept this secret.");
    if (response.status === 429) throw new PowerError("The relay is refusing for a while after too many attempts. Try again in a few minutes.");
    if (!response.ok) throw new PowerError(`The relay answered with an error (${response.status}).`);
    const body = (await response.json().catch(() => ({}))) as { macs?: string[] };
    const macs = (body.macs ?? []).map((mac) => normalMac(mac)).filter(Boolean);
    const own = (await this.info().catch(() => undefined))?.adapter?.mac;
    if (own && !macs.includes(own)) return `The relay answers, but it wakes ${macs.join(", ") || "no computer"}, not this one (${own}). Install it again with --mac ${own}.`;
    return `The relay answers and wakes this computer (${own ?? macs.join(", ")}).`;
  }

  /**
   * Writes the fix script and starts it elevated: Windows asks the user first. Nothing is changed
   * until they agree. Returns the script, so it can be shown.
   */
  async fix(): Promise<{ script: string | null; ready: boolean }> {
    const info = await this.info(true);
    // Allowed already (often by an earlier prompt whose answer the page had not seen yet): nothing to run, and no error.
    if (!info.fix && info.ready) return { script: null, ready: true };
    if (!info.fix) throw new PowerError(info.problems.join(" "));
    // With a byte-order mark, or Windows PowerShell reads an adapter's non-English name in the wrong code page.
    const script = `﻿${info.fix}`;
    writeText(WAKE_FIX_PATH, script);
    // The file is in the user's own folder, where any program can rewrite it between the question
    // Windows asks and the moment the script runs with administrator rights. So the elevated
    // PowerShell is told what the script must hash to: it reads the file once, compares, and runs
    // exactly the bytes it compared, or nothing.
    const digest = createHash("sha256").update(Buffer.from(script, "utf8")).digest("hex").toUpperCase();
    const guarded = [
      `$b = [IO.File]::ReadAllBytes(${psQuote(WAKE_FIX_PATH)})`,
      `$h = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-', '')`,
      `if ($h -ne '${digest}') { Write-Host 'The script was changed after Switchyard wrote it. Nothing was done.'; Start-Sleep -Seconds 8; exit 1 }`,
      `Invoke-Expression ([Text.Encoding]::UTF8.GetString($b).TrimStart([char]0xFEFF))`,
    ].join("; ");
    const start = `Start-Process -FilePath ${psQuote(POWERSHELL)} -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', '${encoded(guarded)}')`;
    Bun.spawn([POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(start)], { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true });
    this.cached = undefined;
    return { script: info.fix, ready: false };
  }

  stop(): void {
    this.cancel();
  }
}

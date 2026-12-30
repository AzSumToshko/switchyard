// Whether an ssh host can be reached right now, and what is likely wrong when it cannot.
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { homelab } from "../system/homelab";
import { hostName, sshPath } from "./shells";
import { existsSync, which } from "../../files";

/**
 * What the user said about their own hosts, given with every answer about one: the homelab's name is
 * found locally only on its home Wi-Fi (both from the settings), and through Tailscale from anywhere else.
 */
function hostRule(name: string): { ssid: string; rule: string } | undefined {
  const home = homelab();
  if (!home.wifi || name !== home.host.toLowerCase()) return undefined;
  return { ssid: home.wifi, rule: `The user's rule: "${home.host}" (the homelab) is found locally only on the Wi-Fi network "${home.wifi}", and through Tailscale from anywhere else. Do not switch networks yourself: tell the user, or ask them to.` };
}

export interface RunResult {
  code: number | null;
  out: string;
  err: string;
}

/** What host_check asks the computer; the tests answer in its place. */
export interface HostDeps {
  /** Runs a program. A program that is not there answers with code null and nothing else. */
  run(command: string[], timeoutMs: number): Promise<RunResult>;
  resolve(name: string): Promise<string[]>;
  connect(address: string, port: number, timeoutMs: number): Promise<"open" | "refused" | "no answer">;
  ssh?: string;
  tailscale?: string;
  configHosts(): string[];
}

/** The names in ~/.ssh/config an agent can use, without patterns. */
export function namesIn(config: string): string[] {
  return [...new Set([...config.matchAll(/^[ \t]*Host[ \t=]+(.+)$/gim)].flatMap((match) => match[1]!.trim().split(/\s+/)).filter((name) => !/[*?!]/.test(name)))];
}

export const realDeps = (): HostDeps => ({
  async run(command, timeoutMs) {
    try {
      const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: timeoutMs, killSignal: "SIGKILL" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code: child.signalCode ? null : code, out, err };
    } catch (err) {
      return { code: null, out: "", err: (err as Error).message };
    }
  },
  resolve: async (name) => (await lookup(name, { all: true })).map((entry) => entry.address),
  connect: (address, port, timeoutMs) => new Promise((done) => {
    const socket = createConnection({ host: address, port });
    const finish = (answer: "open" | "refused" | "no answer") => {
      clearTimeout(timer);
      socket.destroy();
      done(answer);
    };
    const timer = setTimeout(() => finish("no answer"), timeoutMs);
    socket.once("connect", () => finish("open"));
    socket.once("error", (err: NodeJS.ErrnoException) => finish(err.code === "ECONNREFUSED" ? "refused" : "no answer"));
  }),
  ssh: sshPath(),
  tailscale: which("tailscale") ?? [join(process.env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")].find((path) => existsSync(path)),
  configHosts: () => {
    try {
      return namesIn(readFileSync(join(homedir(), ".ssh", "config"), "utf8"));
    } catch {
      return [];
    }
  },
});

/** The Wi-Fi network from `netsh wlan show interfaces`: its name, null when not on one, undefined when it cannot be told. */
export function ssidFrom(result: RunResult): string | null | undefined {
  const ssid = /^\s*SSID\s*:\s*(.+?)\s*$/m.exec(result.out)?.[1];
  if (ssid) return ssid;
  if (result.code !== 0 || /location/i.test(result.out)) return undefined;
  return null;
}

interface Tailnet {
  text: string;
  up: boolean;
}

/** Tailscale's state from `tailscale status --json`, and what it knows of the host by its address or name. */
export function tailnetFrom(result: RunResult, target: string): Tailnet {
  let status: any;
  try {
    status = JSON.parse(result.out);
  } catch {
    return { text: "Tailscale is installed but did not say how it is (its service may be stopped)", up: false };
  }
  const up = status.BackendState === "Running";
  if (!up) return { text: `Tailscale is ${status.BackendState === "Stopped" ? "switched off" : status.BackendState === "NeedsLogin" ? "signed out" : `not running (${status.BackendState ?? "unknown"})`}`, up };
  const wanted = target.toLowerCase();
  const peer = Object.values((status.Peer ?? {}) as Record<string, any>).find((entry) => {
    const dns = String(entry?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
    return String(entry?.HostName ?? "").toLowerCase() === wanted || dns === wanted || dns.split(".")[0] === wanted || (entry?.TailscaleIPs ?? []).includes(target);
  });
  return { text: `Tailscale is on${peer ? `, and ${target} is ${peer.Online ? "online" : "offline"} there (${peer.TailscaleIPs?.[0] ?? "no address"})` : `, and does not know ${target}`}`, up };
}

/** What ssh's own words mean for someone who has to do something about it. */
export function sshProblem(err: string): string {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(err)) return "The host answers, but its key is not the one known from before: it was set up anew, or something else answers in its place. Ask the user before trusting it.";
  if (/host key verification failed/i.test(err)) return "The host answers, but its key is not known here yet. Ask the user whether to trust it; term_open with this host shows ssh's question.";
  if (/permission denied/i.test(err)) return "The host answers, but does not take this computer's key: it wants a password, or the key is missing or locked. term_open with this host shows the prompt; the password is the user's to give.";
  if (/could not resolve/i.test(err)) return "ssh could not find the host's address.";
  if (/refused/i.test(err)) return "The host is there, but nothing listens on the ssh port.";
  if (/timed out|timeout/i.test(err)) return "The host did not answer in time.";
  return "ssh could not sign in.";
}

export async function checkHost(given: string, deps: HostDeps = realDeps()): Promise<{ reachable: boolean; text: string }> {
  const host = hostName(given);
  const known = hostRule(host.split("@").at(-1)!.toLowerCase());
  const steps: string[] = [];
  let problem = "";
  let reachable = false;

  if (!deps.ssh) problem = "There is no ssh on this computer (Settings, Optional features, OpenSSH Client).";
  // What ssh itself makes of the name: its address and port from ~/.ssh/config. Asks nobody.
  const settings = deps.ssh ? (await deps.run([deps.ssh, "-G", host], 5000)).out : "";
  const setting = (name: string) => new RegExp(`^${name} (.+)$`, "im").exec(settings)?.[1]?.trim();
  const target = setting("hostname") ?? host.split("@").at(-1)!;
  const port = Number(setting("port")) || 22;
  const through = [setting("proxyjump"), setting("proxycommand")].find((value) => value && value !== "none");
  const wifiAsked = deps.run(["netsh", "wlan", "show", "interfaces"], 5000);
  const tailscaleAsked = deps.tailscale ? deps.run([deps.tailscale, "status", "--json"], 5000) : undefined;

  if (!problem && through) steps.push(`goes through ${through}, so its address is not looked up from here`);
  else if (!problem) {
    const addresses = await Promise.race([deps.resolve(target).catch(() => []), Bun.sleep(6000).then(() => [] as string[])]);
    if (!addresses.length) {
      steps.push(`${target}: no address found`);
      problem = `The name ${target} is not known on this network.`;
    } else {
      steps.push(`${target} is ${addresses.slice(0, 3).join(", ")}`);
      const answers = await Promise.all(addresses.slice(0, 3).map((address) => deps.connect(address, port, 4000)));
      const answer = answers.includes("open") ? "open" : answers.includes("refused") ? "refused" : "no answer";
      steps.push(`port ${port}: ${answer}`);
      if (answer === "refused") problem = `The computer is there, but nothing listens on port ${port}: its ssh server is not running, or uses another port.`;
      if (answer === "no answer") problem = "It has an address but does not answer: it is off or asleep, on another network, or a firewall is in the way.";
    }
  }
  if (!problem) {
    const result = await deps.run([deps.ssh!, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, "true"], 12_000);
    const said = result.err.trim().split(/\r?\n/).filter((line) => line.trim() && !/^\*\*|^Warning: Permanently/i.test(line)).at(-1)?.trim();
    // A code of its own means the host was reached and signed in to; `true` just does not exist there.
    reachable = result.code !== null && result.code !== 255;
    steps.push(reachable ? "ssh signs in without asking" : `ssh: ${said || (result.code === null ? "no answer in time" : `code ${result.code}`)}`);
    if (!reachable) problem = result.code === null ? "The host took the connection but ssh did not finish in time." : sshProblem(result.err);
  }

  const ssid = ssidFrom(await wifiAsked);
  const tailnet = tailscaleAsked ? tailnetFrom(await tailscaleAsked, target) : undefined;
  const network = `This computer is ${ssid ? `on the Wi-Fi network "${ssid}"` : ssid === null ? "not on Wi-Fi (or on a cable)" : "on a network whose Wi-Fi name could not be read"}. ${tailnet ? `${tailnet.text}.` : "Tailscale is not installed."}`;
  const lines = [reachable ? `${host} can be reached: term_open with host "${host}" opens a shell there.` : `${host} cannot be used right now. ${problem}`, `Checked: ${steps.join("; ") || "nothing"}.`, network];
  if (known) {
    lines.push(known.rule);
    const away = ssid !== known.ssid;
    if (!reachable && /not known on this network|does not answer/.test(problem)) {
      lines.push(away && !tailnet?.up ? `Likely the cause: this computer is not known to be on "${known.ssid}", and Tailscale is not on.` : away ? `This computer is not known to be on "${known.ssid}"; Tailscale is on, so the server itself, or Tailscale on it, may be off.` : `This computer is on "${known.ssid}", so the network is right: the server itself may be off.`);
    }
  }
  if (!reachable && /no address found/.test(steps.join())) {
    const names = deps.configHosts();
    if (names.length && !names.some((name) => name.toLowerCase() === host.toLowerCase())) lines.push(`Hosts in ~/.ssh/config: ${names.slice(0, 20).join(", ")}.`);
  }
  return { reachable, text: lines.join("\n") };
}

// The network: this computer's addresses, Wi-Fi, Tailscale, and the questions asked of it (does a
// name resolve, does a host answer, is a port open, which way do packets go).
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { ToolError, type ToolResult } from "../outputs";
import { ago, clamp, count, cut, table } from "./format";
import { homelab } from "./homelab";
import { cli, list, program, type Shell } from "./ps";

// The user's homelab: its ssh name and the Wi-Fi network it is found on without Tailscale come from
// the settings (homelab.ts), never from here.

// ---- Wi-Fi, through netsh ----

export interface Wifi { adapter: string; ssid?: string; signal?: number; band?: string; channel?: string; rate?: string; profile?: string }

/** `netsh wlan show interfaces`. An adapter's block starts at its "Name" line, the first one after an empty line. */
export function parseWifi(text: string): Wifi[] {
  return text.split(/\r?\n\s*\r?\n/).flatMap((block): Wifi[] => {
    const fields = block.split(/\r?\n/).map((line) => /^\s{2,}(\S.*?)\s*: (.*)$/.exec(line)).filter((match): match is RegExpExecArray => Boolean(match)).map((match) => [match[1]!, match[2]!.trim()] as const);
    if (fields.length < 4) return [];
    const get = (name: RegExp) => fields.find(([key]) => name.test(key))?.[1];
    const signal = get(/^Signal$/i) ?? fields.find(([, value]) => /^\d+%$/.test(value))?.[1];
    return [{ adapter: fields[0]![1], ssid: get(/^SSID$/), signal: signal ? parseInt(signal, 10) : undefined, band: get(/^Band$/i), channel: get(/^Channel$/i), rate: get(/^Receive rate/i), profile: get(/^Profile$/i) }];
  });
}

/** `netsh wlan show profiles`: the names after the colon, whatever the language of the words before it. */
export const parseProfiles = (text: string): string[] => text.split(/\r?\n/).flatMap((line) => /^\s{4}\S.*?\s: (.+?)\s*$/.exec(line)?.[1] ?? []);

/** `netsh wlan show networks mode=bssid` */
export function parseNetworks(text: string): Array<{ ssid: string; signal: number; security: string }> {
  return text.split(/^(?=SSID \d+)/m).flatMap((block) => {
    const ssid = /^SSID \d+\s*: (.*)$/m.exec(block);
    if (!ssid) return [];
    const signals = [...block.matchAll(/: (\d+)%/g)].map((match) => Number(match[1]));
    return [{ ssid: ssid[1]!.trim() || "(hidden)", signal: signals.length ? Math.max(...signals) : 0, security: /^\s*Authentication\s*: (.*)$/m.exec(block)?.[1]?.trim() ?? "" }];
  }).sort((a, b) => b.signal - a.signal);
}

const netsh = (...args: string[]) => cli(["netsh", "wlan", ...args], { timeoutMs: 15_000 });
export const wifiNow = async (): Promise<Wifi[]> => parseWifi((await netsh("show", "interfaces")).out);
const profilesNow = async () => parseProfiles((await netsh("show", "profiles")).out);
const wifiLine = (wifi: Wifi) => (wifi.ssid ? `${wifi.adapter}: connected to "${wifi.ssid}"${wifi.signal !== undefined ? `, signal ${wifi.signal}%` : ""}${wifi.band ? `, ${wifi.band}` : ""}${wifi.rate ? `, ${wifi.rate} Mbps` : ""}` : `${wifi.adapter}: not connected`);

// ---- Tailscale ----

interface Peer { HostName: string; DNSName: string; OS: string; TailscaleIPs?: string[]; Online?: boolean; Active?: boolean; LastSeen?: string; ExitNode?: boolean; CurAddr?: string; Relay?: string }
export interface Tailnet { BackendState: string; Self?: Peer; Peer?: Record<string, Peer>; Health?: string[] | null; MagicDNSSuffix?: string }

export async function tailscale(): Promise<Tailnet | undefined> {
  const path = program("tailscale", ["C:\\Program Files\\Tailscale\\tailscale.exe"]);
  if (!path) return undefined;
  const result = await cli([path, "status", "--json"], { timeoutMs: 10_000 });
  try {
    return JSON.parse(result.out) as Tailnet;
  } catch {
    return { BackendState: cut(result.err || result.out, 120) || "not answering" };
  }
}

export function tellTailnet(net: Tailnet | undefined): string {
  if (!net) return 'Tailscale is not on this computer. software { action: "info", id: "Tailscale.Tailscale" } shows how to add it.';
  if (net.BackendState !== "Running") return `Tailscale is installed but not connected (${net.BackendState}).`;
  const name = (peer: Peer) => (peer.DNSName ? peer.DNSName.split(".")[0]! : peer.HostName);
  const peers = Object.values(net.Peer ?? {}).sort((a, b) => Number(b.Online ?? false) - Number(a.Online ?? false) || name(a).localeCompare(name(b)));
  return [
    `Tailscale is connected. This computer: ${net.Self ? name(net.Self) : "?"}, ${net.Self?.TailscaleIPs?.join(", ") ?? "no address"}${net.MagicDNSSuffix ? ` (names end in .${net.MagicDNSSuffix})` : ""}`,
    ...(net.Health?.length ? [`It warns: ${cut(net.Health.join("; "), 300)}`] : []),
    peers.length ? table(["DEVICE", "ADDRESS", "OS", "STATE", "PATH"], peers.map((peer) => [name(peer), peer.TailscaleIPs?.[0], peer.OS, peer.Online ? "online" : `offline${peer.LastSeen && !peer.LastSeen.startsWith("0001") ? `, seen ${ago(Date.parse(peer.LastSeen))}` : ""}`, `${peer.ExitNode ? "exit node " : ""}${peer.CurAddr ? "direct" : peer.Active && peer.Relay ? `relay ${peer.Relay}` : ""}`.trim()])) : "No other devices.",
  ].join("\n");
}

// ---- questions ----

const HOST = /^[a-z0-9_](?:[a-z0-9._:%-]*[a-z0-9.])?$/i;
export function hostOf(given: string | undefined): string {
  const text = (given ?? "").trim().replace(/^[a-z]+:\/\//i, "").replace(/[/?#].*$/, "").replace(/^\[(.*)\]$/, "$1");
  if (!HOST.test(text) && !text.includes("::")) throw new ToolError("Give a host: a name such as example.com, or an address.");
  return text;
}

export function tryPort(host: string, port: number, timeoutMs = 3000): Promise<{ open: boolean; ms: number; why?: string }> {
  const since = Date.now();
  return new Promise((done) => {
    const socket = connect({ host, port });
    const end = (open: boolean, why?: string) => {
      clearTimeout(timer);
      socket.destroy();
      done({ open, ms: Date.now() - since, why });
    };
    const timer = setTimeout(() => end(false, "no answer (a firewall may be dropping it)"), timeoutMs);
    socket.once("connect", () => end(true));
    socket.once("error", (err: NodeJS.ErrnoException) => end(false, err.code === "ECONNREFUSED" ? "refused: the host answers, nothing listens there" : err.code === "ENOTFOUND" ? "the name does not resolve" : err.code ?? err.message));
  });
}

const ADAPTERS = `param($a)
@([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { [string]$_.NetworkInterfaceType -ne 'Loopback' -and ($a.all -or [string]$_.OperationalStatus -eq 'Up') } | ForEach-Object { $p=$_.GetIPProperties()
  @{name=$_.Name; about=$_.Description; up=([string]$_.OperationalStatus -eq 'Up'); mbps=[int64]($_.Speed/1000000)
    ips=@($p.UnicastAddresses | Where-Object { -not $_.Address.IsIPv6LinkLocal } | ForEach-Object { "$($_.Address)/$($_.PrefixLength)" })
    gateway=(@($p.GatewayAddresses | ForEach-Object { [string]$_.Address } | Where-Object { $_ -ne '0.0.0.0' -and $_ -ne '::' }) -join ', ')
    dns=(@($p.DnsAddresses | Where-Object { [string]$_.AddressFamily -eq 'InterNetwork' } | ForEach-Object { [string]$_ }) -join ', ')} })`;

// By name and through Windows, as ssh would: a computer on the same network may answer with an
// address that only means something together with the adapter it was heard on.
const REACH = `param($a)
try{ $ips=@([Net.Dns]::GetHostAddresses($a.host)) }catch{ return @{open=$false; ips=@(); why="$($a.host) does not resolve"} }
$tries=@($ips | ForEach-Object { $c=New-Object Net.Sockets.TcpClient ($_.AddressFamily); @{ip=[string]$_; c=$c; t=$c.ConnectAsync($_,[int]$a.port)} })
$until=(Get-Date).AddMilliseconds(4000); $open=$null
while(-not $open -and (Get-Date) -lt $until -and @($tries | Where-Object { -not $_.t.IsCompleted }).Count){ Start-Sleep -Milliseconds 50; $open=$tries | Where-Object { [string]$_.t.Status -eq 'RanToCompletion' } | Select-Object -First 1 }
if(-not $open){ $open=$tries | Where-Object { [string]$_.t.Status -eq 'RanToCompletion' } | Select-Object -First 1 }
$refused=@($tries | Where-Object { $_.t.IsFaulted }).Count
foreach($t in $tries){ $t.c.Close() }
@{open=[bool]$open; address=$(if($open){$open.ip}else{[string]$ips[0]}); why=$(if($refused){'the connection was refused or there is no way to it'}else{'no answer'})}`;

const PING = `param($a)
$p=New-Object Net.NetworkInformation.Ping
@(for($i=0;$i -lt $a.count;$i++){ if($i){ Start-Sleep -Milliseconds 300 }; $r=$p.Send($a.host,2000); @{ok=($r.Status -eq 'Success'); status=[string]$r.Status; ms=$r.RoundtripTime; address=[string]$r.Address} })`;

// Every distance is asked at the same time, so a route of thirty steps takes seconds and not minutes.
const TRACE = `param($a)
$to=[Net.Dns]::GetHostAddresses($a.host) | Sort-Object { $_.AddressFamily -ne 'InterNetwork' } | Select-Object -First 1
$data=New-Object byte[] 32
$rounds=@(1..$a.hops | ForEach-Object { $o=New-Object Net.NetworkInformation.PingOptions($_,$true); $w=New-Object Net.NetworkInformation.Ping; @{hop=$_; ping=$w; task=$w.SendPingAsync($to,2500,$data,$o)} })
try{ [void][Threading.Tasks.Task]::WaitAll(@($rounds | ForEach-Object { $_.task }),6000) }catch{}
@{ to=[string]$to; hops=@(foreach($r in $rounds){ $x=$(if($r.task.Status -eq 'RanToCompletion'){ $r.task.Result }); $s=[string]$x.Status; if($s -eq 'TtlExpired' -or $s -eq 'Success'){ @{hop=$r.hop; address=[string]$x.Address; end=($s -eq 'Success')} } else { @{hop=$r.hop; address=''; end=$false} } }) }`;

const DNS = `param($a)
$q=@{Name=$a.name; Type=$a.type; DnsOnly=$true}; if($a.server){ $q.Server=$a.server }
@(Resolve-DnsName @q | ForEach-Object { $v=$(if($_.IPAddress){$_.IPAddress}elseif($_.NameExchange){"$($_.Preference) $($_.NameExchange)"}elseif($_.NameHost){$_.NameHost}elseif($_.Strings){$_.Strings -join ''}elseif($_.PrimaryServer){$_.PrimaryServer}else{''}); @{name=$_.Name; type=[string]$_.Type; ttl=$_.TTL; value=[string]$v} })`;

async function publicIp(): Promise<string> {
  for (const url of ["https://api.ipify.org", "https://checkip.amazonaws.com", "https://icanhazip.com"]) {
    try {
      const text = (await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text()).trim();
      if (/^[\d.]+$|^[0-9a-f:]+$/i.test(text)) return text;
    } catch {
      // the next one
    }
  }
  throw new ToolError("The public address could not be found out: no answer from outside. The computer may be offline.");
}

// ---- the homelab ----

export interface HomeState { wifi: string[]; onHomeWifi: boolean; known: boolean; host: string; port: number; address?: string; reachable: boolean; why?: string }

/** Where ssh goes for a name: the address and port its own configuration gives. */
async function sshTarget(name: string): Promise<{ host: string; port: number }> {
  const ssh = program("ssh");
  if (ssh) {
    const result = await cli([ssh, "-G", name], { timeoutMs: 5000 });
    const host = /^hostname (.+)$/m.exec(result.out)?.[1]?.trim();
    if (host) return { host, port: Number(/^port (\d+)$/m.exec(result.out)?.[1] ?? 22) };
  }
  return { host: name, port: 22 };
}

async function homeState(shell: Shell): Promise<HomeState> {
  const home = homelab();
  const [adapters, profiles, target] = await Promise.all([wifiNow(), profilesNow(), sshTarget(home.host)]);
  const wifi = adapters.flatMap((entry) => (entry.ssid ? [entry.ssid] : []));
  const answer = await shell.run<{ open: boolean; address?: string; why?: string }>(REACH, { host: target.host, port: target.port }, 20_000);
  return { wifi, onHomeWifi: Boolean(home.wifi) && wifi.includes(home.wifi), known: Boolean(home.wifi) && profiles.includes(home.wifi), host: target.host, port: target.port, address: answer.address ?? undefined, reachable: answer.open, why: answer.why };
}

export function tellHome(state: HomeState): string {
  const home = homelab();
  const where = `ssh ${home.host} goes to ${state.host}${state.address && state.address !== state.host ? ` (${state.address})` : ""}, port ${state.port}`;
  const wifi = state.wifi.length ? `Wi-Fi is on "${state.wifi.join('", "')}"` : "Wi-Fi is not connected";
  if (state.reachable) return `The homelab can be reached: ${where}, and it answers. ${wifi}. Nothing needs to change.`;
  if (state.onHomeWifi) return `The homelab does not answer although Wi-Fi is on its network "${home.wifi}": ${where}; ${state.why}. The server itself, or its ssh, may be down.`;
  if (!home.wifi) return `The homelab does not answer: ${where}; ${state.why}. ${wifi}. No home Wi-Fi network is set for it (Settings, Advanced, "Homelab Wi-Fi"), so only Tailscale or the network it is on can reach it.`;
  return `The homelab does not answer: ${where}; ${state.why}. ${wifi}, and without Tailscale it is only reached on "${home.wifi}". ${state.known ? 'network_change { action: "ensure_home" } switches to it.' : "This computer has no saved profile for it; the user has to join it once."}`;
}

// ---- the tools ----

export type NetworkRead = { action?: "status" | "wifi" | "tailscale" | "dns" | "ping" | "trace" | "port" | "public_ip" | "ensure_home"; host?: string; port?: number; type?: string; server?: string; count?: number; all?: boolean };

export async function networkRead(shell: Shell, args: NetworkRead): Promise<ToolResult> {
  switch (args.action ?? "status") {
    case "status": {
      const [adapters, wifi, net] = await Promise.all([shell.run<Array<{ name: string; about: string; up: boolean; mbps: number; ips: string[]; gateway: string; dns: string }>>(ADAPTERS, { all: args.all ?? false }, 40_000), wifiNow(), tailscale()]);
      // The one with a way out first: that is the one people mean.
      const rows = list(adapters).sort((a, b) => Number(Boolean(b.gateway)) - Number(Boolean(a.gateway)));
      return { text: [table(["ADAPTER", "ADDRESSES", "GATEWAY", "DNS", "SPEED", "WHAT"], rows.map((row) => [row.name, row.up ? list(row.ips).join(" ") : "(down)", row.gateway, cut(row.dns, 50), row.up ? `${row.mbps} Mbps` : "", cut(row.about, 45)])), wifi.length ? wifi.map(wifiLine).join("; ") : "No Wi-Fi adapter.", net ? `Tailscale: ${net.BackendState === "Running" ? `connected, ${net.Self?.TailscaleIPs?.[0] ?? "no address"}, ${Object.values(net.Peer ?? {}).filter((peer) => peer.Online).length} of ${count(Object.keys(net.Peer ?? {}).length, "other device")} online` : net.BackendState}` : "Tailscale: not installed"].join("\n") };
    }
    case "wifi": {
      const [wifi, profiles, networks] = await Promise.all([wifiNow(), profilesNow(), netsh("show", "networks", "mode=bssid").then((result) => parseNetworks(result.out))]);
      if (!wifi.length) return { text: "This computer has no Wi-Fi adapter, or it is switched off." };
      const known = new Set(profiles);
      return { text: [wifi.map(wifiLine).join("\n"), networks.length ? `In range:\n${table(["NETWORK", "SIGNAL", "SECURITY", "SAVED"], networks.slice(0, 25).map((row) => [row.ssid, `${row.signal}%`, row.security, known.has(row.ssid) ? "yes" : ""]))}` : "", `Saved networks: ${profiles.join(", ") || "none"}`, "(Windows refreshes the list of networks in range only now and then.)"].filter(Boolean).join("\n") };
    }
    case "tailscale": return { text: tellTailnet(await tailscale()) };
    case "public_ip": return { text: `This computer is seen from outside as ${await publicIp()}.` };
    case "ensure_home": return { text: tellHome(await homeState(shell)) };
    case "dns": {
      const name = hostOf(args.host);
      const type = (args.type ?? "").toUpperCase();
      if (type && !/^(?:A|AAAA|CNAME|MX|TXT|NS|SOA|SRV|PTR|CAA)$/.test(type)) throw new ToolError("type is one of A, AAAA, CNAME, MX, TXT, NS, SOA, SRV, PTR.");
      if (!type && !args.server) {
        // As programs here see it: the hosts file, the VPN's names and the DNS server together.
        const found = await lookup(name, { all: true }).catch(() => []);
        return { text: found.length ? `${name} is ${found.map((entry) => entry.address).join(", ")}` : `${name} does not resolve on this computer.`, isError: !found.length };
      }
      const rows = list(await shell.run<Array<{ name: string; type: string; ttl: number; value: string }>>(DNS, { name, type: type || "A", server: args.server ? hostOf(args.server) : undefined }, 20_000).catch((err) => {
        throw new ToolError(`No answer for ${name}${args.server ? ` from ${args.server}` : ""}: ${cut((err as Error).message, 200)}`);
      }));
      return { text: rows.length ? table(["NAME", "TYPE", "TTL", "VALUE"], rows.map((row) => [row.name, row.type, row.ttl, cut(row.value, 300)])) : `${name} has no ${type || "A"} record.` };
    }
    case "ping": {
      const host = hostOf(args.host);
      const rows = list(await shell.run<Array<{ ok: boolean; status: string; ms: number; address: string }>>(PING, { host, count: clamp(args.count, 4, 1, 20) }, 60_000).catch(() => {
        throw new ToolError(`${host} cannot be pinged: the name does not resolve, or there is no network.`);
      }));
      const good = rows.filter((row) => row.ok);
      if (!good.length) return { text: `${host} did not answer ${count(rows.length, "ping")} (${rows[0]?.status ?? "no reply"}). Many servers ignore pings; action "port" says whether a service is up.`, isError: true };
      const times = good.map((row) => row.ms);
      return { text: `${host} (${good[0]!.address}) answered ${good.length} of ${rows.length}: ${Math.min(...times)} to ${Math.max(...times)} ms, ${Math.round(times.reduce((sum, ms) => sum + ms, 0) / times.length)} ms on average.` };
    }
    case "trace": {
      const host = hostOf(args.host);
      const route = await shell.run<{ to: string; hops: Array<{ hop: number; address: string; end: boolean }> }>(TRACE, { host, hops: clamp(args.count, 24, 1, 30) }, 25_000).catch(() => {
        throw new ToolError(`No route could be traced: ${host} does not resolve, or there is no network.`);
      });
      const hops = list(route.hops);
      const end = hops.findIndex((hop) => hop.end);
      let shown = end >= 0 ? hops.slice(0, end + 1) : hops;
      if (end < 0) while (shown.length && !shown.at(-1)!.address) shown = shown.slice(0, -1);
      return { text: `To ${host} (${route.to}): ${end >= 0 ? `reached in ${count(end + 1, "step")}` : `not reached; the last that answered is step ${shown.at(-1)?.hop ?? 0}`}\n${shown.map((hop) => `${String(hop.hop).padStart(2)}  ${hop.address || "(no answer)"}`).join("\n")}` };
    }
    case "port": {
      const host = hostOf(args.host);
      if (!args.port || args.port < 1 || args.port > 65_535) throw new ToolError("Give the port to try.");
      const answer = await tryPort(host, args.port, 5000);
      return { text: answer.open ? `${host}:${args.port} is open (${answer.ms} ms).` : `${host}:${args.port} is not reachable: ${answer.why}.` };
    }
  }
}

async function join(profile: string): Promise<{ joined: boolean; said: string }> {
  const result = await netsh("connect", `name=${profile}`);
  if (result.code !== 0) return { joined: false, said: cut(result.out || result.err, 200) };
  for (let round = 0; round < 30; round++) {
    await Bun.sleep(500);
    const now = (await wifiNow()).find((entry) => entry.profile === profile || entry.ssid === profile);
    if (now?.ssid) return { joined: true, said: wifiLine(now) };
  }
  return { joined: false, said: "it did not connect within 15 seconds; it may be out of range" };
}

export async function networkChange(shell: Shell, args: { action: "wifi_connect" | "ensure_home"; profile?: string }): Promise<ToolResult> {
  if (args.action === "ensure_home") {
    const state = await homeState(shell);
    if (state.reachable || state.onHomeWifi || !state.known) return { text: tellHome(state), isError: !state.reachable };
  }
  if (args.action === "ensure_home" && !homelab().wifi) throw new ToolError('No home Wi-Fi network is set for the homelab. The user sets it in Settings, Advanced, "Homelab Wi-Fi".');
  const profile = args.action === "ensure_home" ? homelab().wifi : args.profile?.trim();
  if (!profile) throw new ToolError('Give the saved network\'s name; network { action: "wifi" } lists them.');
  const [profiles, before] = await Promise.all([profilesNow(), wifiNow()]);
  if (!before.length) throw new ToolError("This computer has no Wi-Fi adapter, or it is switched off.");
  if (!profiles.includes(profile)) throw new ToolError(`"${profile}" is not a saved network. Saved: ${profiles.join(", ") || "none"}. A new one the user has to join themselves, with its password.`);
  const was = before.find((entry) => entry.ssid);
  if (was && (was.profile === profile || was.ssid === profile)) return { text: `Already on it. ${wifiLine(was)}` };
  const back = was?.profile ?? was?.ssid;
  const result = await join(profile);
  if (!result.joined) {
    const returned = back ? (await wifiNow()).some((entry) => entry.ssid === was!.ssid) || (await join(back)).joined : false;
    return { text: `Could not switch to "${profile}": ${result.said}. ${back ? (returned ? `The computer is on "${back}" as before.` : `It was on "${back}" and did not get back there; the user should look at their Wi-Fi.`) : ""}`.trim(), isError: true };
  }
  const home = args.action === "ensure_home" ? `\n${tellHome(await homeState(shell))}` : "";
  return { text: `Switched. ${result.said}.${back ? ` It was on "${back}" before; network_change { action: "wifi_connect", profile: ${JSON.stringify(back)} } goes back.` : ""}${home}` };
}

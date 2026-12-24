// Processes and ports: what runs, what listens, and ending one safely.
//
// Ending goes through one guard, whatever led to the process (a pid, a name, a port): Windows' own
// processes, Switchyard, the agents and what other agents started are refused, and the answer names
// exactly what ended.
import { listProcesses, processStartTime, filetimeToMs } from "../../procs";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import type { Toolbox } from "../service";
import { ago, bytes, clamp, count, cut, duration, limited, table } from "./format";
import { cli, list, type Shell } from "./ps";

export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  /** Null where Windows does not show it (a process of the system, or of another user). */
  command?: string | null;
  path?: string | null;
  /** Working set, in bytes. */
  memory?: number;
  /** Processor time used so far, in milliseconds. */
  cpuMs?: number;
  startedAt?: number | null;
  title?: string;
  /** Percent of the whole computer, where it was measured. */
  cpu?: number;
  owner?: string;
  session?: number;
}

export interface Listener {
  proto: "tcp" | "udp";
  address: string;
  port: number;
  pid: number;
}

const PROCESSES = `param($a)
$t=@{}; foreach($p in [Diagnostics.Process]::GetProcesses()){ try{ if($p.MainWindowTitle){ $t[$p.Id]=$p.MainWindowTitle } }catch{} }
@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath,WorkingSetSize,KernelModeTime,UserModeTime,CreationDate,SessionId | ForEach-Object {
  @{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; command=$_.CommandLine; path=$_.ExecutablePath; memory=$_.WorkingSetSize; cpuMs=[int64](($_.KernelModeTime+$_.UserModeTime)/10000); startedAt=(ms $_.CreationDate); title=$t[[int]$_.ProcessId]; session=$_.SessionId } })`;

const OWNERS = `param($a)
@(foreach($id in $a.pids){ $p=Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$id)"; if($p){ $o=Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue; if($o -and $o.User){ @{pid=[int]$id; owner="$($o.Domain)\\$($o.User)"} } } })`;

export async function processes(shell: Shell): Promise<Proc[]> {
  return list(await shell.run<Proc[]>(PROCESSES, {}, 40_000));
}

/** `netstat -ano`: TCP lines in LISTENING state and every UDP line. The state is matched by its zero remote port, since Windows translates the word. */
export function parseNetstat(text: string): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const proto = parts[0]?.toLowerCase();
    if (proto !== "tcp" && proto !== "udp") continue;
    if (proto === "tcp" && !/:0$/.test(parts[2] ?? "")) continue;
    const at = parts[1]!.lastIndexOf(":");
    const entry: Listener = { proto, address: parts[1]!.slice(0, at), port: Number(parts[1]!.slice(at + 1)), pid: Number(parts.at(-1)) };
    if (!Number.isInteger(entry.port) || !Number.isInteger(entry.pid)) continue;
    const key = `${entry.proto} ${entry.address} ${entry.port} ${entry.pid}`;
    if (!seen.has(key)) out.push(entry);
    seen.add(key);
  }
  return out;
}

export async function listeners(): Promise<Listener[]> {
  const result = await cli(["netstat", "-ano"], { timeoutMs: 20_000 });
  if (result.code !== 0) throw new ToolError(`netstat did not answer: ${cut(result.err || result.out, 200)}`);
  return parseNetstat(result.out);
}

// ---- the family tree ----

/**
 * Whether `child` can be a child of `parent`. A parent's number outlives it and Windows hands it out
 * again, so a "parent" that started later is a stranger.
 */
const related = (parent: Proc, child: Proc) => !parent.startedAt || !child.startedAt || parent.startedAt <= child.startedAt + 1000;

export function ancestors(pid: number, all: Map<number, Proc>): Proc[] {
  const out: Proc[] = [];
  const seen = new Set([pid]);
  for (let at = all.get(pid); at; ) {
    const parent = all.get(at.ppid);
    if (!parent || seen.has(parent.pid) || !related(parent, at)) break;
    seen.add(parent.pid);
    out.push(parent);
    at = parent;
  }
  return out;
}

export function below(pid: number, all: Map<number, Proc>): Proc[] {
  const byParent = new Map<number, Proc[]>();
  for (const proc of all.values()) byParent.set(proc.ppid, [...(byParent.get(proc.ppid) ?? []), proc]);
  const out: Proc[] = [];
  const seen = new Set([pid]);
  const queue = [all.get(pid)];
  while (queue.length) {
    const parent = queue.shift();
    if (!parent) continue;
    for (const child of byParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || !related(parent, child)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

// ---- the guard ----

/** Ending one of these stops Windows or signs the user out. Never, not even with force. */
const CRITICAL = new Set(["system", "system idle process", "registry", "secure system", "memory compression", "smss.exe", "csrss.exe", "wininit.exe", "winlogon.exe", "services.exe", "lsass.exe", "lsaiso.exe", "svchost.exe", "fontdrvhost.exe", "dwm.exe", "logonui.exe", "sihost.exe", "msmpeng.exe", "ntoskrnl.exe", "vmmem", "vmmemwsl", "vmcompute.exe", "vmms.exe", "spoolsv.exe", "audiodg.exe", "conhost.exe", "ctfmon.exe", "taskhostw.exe", "runtimebroker.exe", "userinit.exe"]);
/** Windows' shell: the taskbar and the desktop. It comes back, so force is enough. */
const SHELL = new Set(["explorer.exe", "startmenuexperiencehost.exe", "shellexperiencehost.exe", "searchhost.exe", "textinputhost.exe"]);

export interface GuardFacts {
  /** The process that runs this code: the daemon. */
  daemonPid: number;
  /** Processes the toolbox keeps for callers, by pid. A caller may end its own. */
  held?: Array<{ pid: number; mine: boolean; what: string }>;
}

/** True for Switchyard's own programs: its app, its daemon, and the MCP process every agent that uses it runs. */
const isSwitchyard = (proc: Proc) => /^switchyardd?\.exe$/i.test(proc.name) || /[\\/]src[\\/]cli\.ts"?\s+(?:daemon|mcp|tools\s+mcp)\b/i.test(proc.command ?? "");

/**
 * Why a process may not be ended, or undefined when it may. An agent runs Switchyard's MCP process
 * as a child, so everything above one of those is an agent, or the terminal an agent lives in.
 */
export function refusal(proc: Proc, all: Map<number, Proc>, facts: GuardFacts, force = false): string | undefined {
  const name = proc.name.toLowerCase();
  if (proc.pid <= 4 || CRITICAL.has(name)) return `${proc.name} (${proc.pid}) belongs to Windows; ending it can stop the computer or sign the user out`;
  // Everything the user opened hangs below the desktop, agents too, but it does not end with it.
  if (SHELL.has(name)) return force ? undefined : `${proc.name} (${proc.pid}) is the Windows desktop and taskbar; pass force: true if ending it is really what is needed (Windows starts it again)`;
  if (proc.pid === facts.daemonPid || isSwitchyard(proc)) return `${proc.name} (${proc.pid}) is Switchyard itself, or an agent's connection to it`;
  if (ancestors(facts.daemonPid, all).some((up) => up.pid === proc.pid)) return `${proc.name} (${proc.pid}) runs Switchyard's daemon`;
  if (below(proc.pid, all).some((child) => child.pid !== facts.daemonPid && isSwitchyard(child))) return `${proc.name} (${proc.pid}) is a running agent, or holds one (perhaps you)`;
  const line = [proc, ...ancestors(proc.pid, all)];
  const held = (facts.held ?? []).find((entry) => line.some((up) => up.pid === entry.pid));
  if (held) return held.mine ? undefined : `${proc.name} (${proc.pid}) belongs to ${held.what}, which another agent started`;
  if (proc.ppid === facts.daemonPid && all.has(facts.daemonPid) && related(all.get(facts.daemonPid)!, proc)) return `${proc.name} (${proc.pid}) was started by Switchyard; use the tool that started it (serve_stop and the like) to end it`;
  return undefined;
}

export interface KillPlan {
  end: Proc[];
  refused: string[];
}

/** What would end for these pids, and what is refused. A tree with one refused process in it is refused whole. */
export function planKill(targets: number[], all: Map<number, Proc>, facts: GuardFacts, options: { tree?: boolean; force?: boolean } = {}): KillPlan {
  const end = new Map<number, Proc>();
  const refused: string[] = [];
  for (const pid of [...new Set(targets)]) {
    const proc = all.get(pid);
    if (!proc) {
      refused.push(`No process has the number ${pid} (it may have ended already)`);
      continue;
    }
    // Never everything below the desktop: that is every program the user has open.
    const family = options.tree === false || SHELL.has(proc.name.toLowerCase()) ? [proc] : [proc, ...below(pid, all)];
    // A console's window host ends with its console; it is not a reason to refuse.
    const members = family.filter((member) => member.pid === pid || member.name.toLowerCase() !== "conhost.exe");
    const why = members.map((member) => refusal(member, all, facts, options.force)).find(Boolean);
    if (why) refused.push(why);
    else for (const member of members) end.set(member.pid, member);
  }
  return { end: [...end.values()], refused };
}

const sameStart = (proc: Proc): boolean => {
  const now = processStartTime(proc.pid);
  if (now === null) return false;
  if (now === undefined || !proc.startedAt) return true;
  return Math.abs(filetimeToMs(now) - proc.startedAt) < 2000;
};

const running = (pid: number) => processStartTime(pid) !== null;

const describe = (proc: Proc) => `${proc.name} (${proc.pid})${proc.command ? `: ${cut(proc.command, 110)}` : ""}`;

/** Which processes the toolbox holds for whom, so agents cannot end each other's servers. */
export function heldBy(box: Pick<Toolbox, "serve">, caller: Caller): GuardFacts {
  return { daemonPid: process.pid, held: box.serve.list().filter((entry) => entry.state === "running" || entry.state === "starting").map((entry) => ({ pid: entry.pid, mine: entry.owner === caller.key, what: `the server "${entry.name}"` })) };
}

export async function procKill(box: Toolbox, shell: Shell, caller: Caller, args: { pid?: number | number[]; port?: number; tree?: boolean; force?: boolean }): Promise<ToolResult> {
  const pids = list(args.pid);
  if (!pids.length && args.port === undefined) throw new ToolError("Give the pid to end (proc_find shows them), or the port whose listener should end.");
  let owners: number[] = [];
  if (args.port !== undefined) {
    owners = [...new Set((await listeners()).filter((entry) => entry.port === args.port && entry.proto === "tcp").map((entry) => entry.pid))];
    if (!owners.length && !pids.length) return { text: `Nothing listens on TCP port ${args.port}; it is free.` };
  }
  const all = new Map((await processes(shell)).map((proc) => [proc.pid, proc]));
  const plan = planKill([...pids, ...owners], all, heldBy(box, caller), args);
  if (!plan.end.length) throw new ToolError(`Nothing was ended. ${plan.refused.join(". ")}.`);
  // Children first, so a parent that restarts what it loses has nothing to notice.
  const failed: Proc[] = [];
  const ended: Proc[] = [];
  for (const proc of [...plan.end].reverse()) {
    if (!sameStart(proc)) {
      ended.push(proc); // gone with an earlier one, or its number is someone else's by now
      continue;
    }
    try {
      process.kill(proc.pid, "SIGKILL");
    } catch {
      // checked below
    }
  }
  for (let round = 0; round < 15; round++) {
    if (!plan.end.some((proc) => running(proc.pid) && sameStart(proc))) break;
    await Bun.sleep(100);
  }
  for (const proc of plan.end) {
    if (ended.includes(proc)) continue;
    (running(proc.pid) && sameStart(proc) ? failed : ended).push(proc);
  }
  const lines: string[] = [];
  if (ended.length) lines.push(`Ended ${count(ended.length, "process", "processes")}:`, ...plan.end.filter((proc) => ended.includes(proc)).map((proc) => `  ${describe(proc)}`));
  if (failed.length) lines.push(`Still running, Windows did not allow ending ${failed.length === 1 ? "it" : "them"} (it may belong to another user or to an administrator; the user can end it in Task Manager run as administrator):`, ...failed.map((proc) => `  ${describe(proc)}`));
  if (plan.refused.length) lines.push(`Left alone: ${plan.refused.join(". ")}.`);
  if (args.port !== undefined) {
    // Windows lists a port under a process that just ended for a moment after it is gone: look
    // again for up to two seconds before calling the port held by one of those.
    const gone = new Set(ended.map((proc) => proc.pid));
    let still = (await listeners()).filter((entry) => entry.port === args.port && entry.proto === "tcp");
    for (let round = 0; round < 10 && still.length && still.every((entry) => gone.has(entry.pid)); round++) {
      await Bun.sleep(200);
      still = (await listeners()).filter((entry) => entry.port === args.port && entry.proto === "tcp");
    }
    lines.push(still.length ? `Port ${args.port} is still held, by pid ${[...new Set(still.map((entry) => entry.pid))].join(", ")}: something may have started it again.` : `Port ${args.port} is free now.`);
  }
  return { text: lines.join("\n"), isError: !ended.length };
}

// ---- finding ----

export interface FindArgs {
  name?: string;
  pid?: number;
  port?: number;
  title?: string;
  command?: string;
  tree?: boolean;
  sort?: "memory" | "cpu" | "started";
  limit?: number;
}

const has = (text: string | null | undefined, part: string) => (text ?? "").toLowerCase().includes(part.toLowerCase());

export function matchProcs(all: Proc[], args: FindArgs, portPids?: Set<number>): Proc[] {
  return all.filter((proc) => proc.pid !== 0
    && (args.pid === undefined || proc.pid === args.pid)
    && (args.name === undefined || (/[*?]/.test(args.name) ? new RegExp(`^${args.name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(proc.name) : has(proc.name, args.name)))
    && (args.title === undefined || has(proc.title, args.title))
    && (args.command === undefined || has(proc.command, args.command))
    && (portPids === undefined || portPids.has(proc.pid)));
}

/** A process with what it started, indented. */
export function drawTree(root: Proc, all: Map<number, Proc>, max = 60): string[] {
  const out: string[] = [];
  const seen = new Set<number>();
  const walk = (proc: Proc, depth: number) => {
    if (seen.has(proc.pid) || out.length > max) return;
    seen.add(proc.pid);
    out.push(`${"  ".repeat(depth)}${proc.pid} ${proc.name} ${bytes(proc.memory)}${proc.command ? `  ${cut(proc.command, 100)}` : ""}`);
    for (const child of all.values()) if (child.ppid === proc.pid && child.pid !== proc.pid && related(proc, child)) walk(child, depth + 1);
  };
  walk(root, 0);
  if (out.length > max) out.push("…");
  return out;
}

export async function procFind(shell: Shell, args: FindArgs): Promise<ToolResult> {
  const now = Date.now();
  const [rows, holders] = await Promise.all([processes(shell), args.port === undefined ? undefined : listeners()]);
  const all = new Map(rows.map((proc) => [proc.pid, proc]));
  const wanted = holders ? new Set(holders.filter((entry) => entry.port === args.port).map((entry) => entry.pid)) : undefined;
  if (wanted && !wanted.size) return { text: `Nothing listens on port ${args.port}.` };
  const matches = matchProcs(rows, args, wanted);
  if (!matches.length) return { text: `No process matches${args.title !== undefined ? " (titles are only known for windows on the user's desktop)" : ""}. ${rows.length} are running.` };
  const limit = clamp(args.limit, 15, 1, 100);
  const sort = args.sort ?? "memory";
  // The busiest now needs two looks; only asked for when the order is by processor use, or few match.
  if (sort === "cpu" || matches.length <= limit) {
    const before = new Map(matches.map((proc) => [proc.pid, proc.cpuMs ?? 0]));
    await Bun.sleep(400);
    const later = new Map((await processes(shell)).map((proc) => [proc.pid, proc.cpuMs ?? 0]));
    const took = Date.now() - now;
    const cores = navigator.hardwareConcurrency || 1;
    // The two readings are taken inside their calls, so the time between them is close to half of it all.
    const between = Math.max(400, took / 2);
    for (const proc of matches) if (later.has(proc.pid)) proc.cpu = Math.min(100, Math.max(0, ((later.get(proc.pid)! - before.get(proc.pid)!) / between / cores) * 100));
  }
  matches.sort((a, b) => (sort === "cpu" ? (b.cpu ?? 0) - (a.cpu ?? 0) : sort === "started" ? (b.startedAt ?? 0) - (a.startedAt ?? 0) : (b.memory ?? 0) - (a.memory ?? 0)));
  const { rows: shown, more } = limited(matches, limit);
  if (shown.length <= 15) {
    const owners = await shell.run<Array<{ pid: number; owner: string }>>(OWNERS, { pids: shown.map((proc) => proc.pid) }, 15_000).catch(() => [] as Array<{ pid: number; owner: string }>);
    for (const row of list(owners)) {
      const proc = all.get(row.pid);
      if (proc) proc.owner = row.owner;
    }
  }
  const total = matches.reduce((sum, proc) => sum + (proc.memory ?? 0), 0);
  const lines = [`${count(matches.length, "process", "processes")}, ${bytes(total)} of memory together`, table(["PID", "NAME", "MEMORY", "CPU", "CPU TIME", "STARTED", "OWNER", "PARENT", "WINDOW", "COMMAND"], shown.map((proc) => [
    proc.pid, proc.name, bytes(proc.memory), proc.cpu === undefined ? "" : `${proc.cpu.toFixed(1)}%`, duration(proc.cpuMs ?? 0), ago(proc.startedAt, now), proc.owner?.split("\\").at(-1), `${all.get(proc.ppid)?.name ?? "?"} (${proc.ppid})`, cut(proc.title, 50), cut(proc.command ?? proc.path, shown.length <= 5 ? 400 : 120),
  ])) + more];
  if (args.tree) {
    for (const proc of shown.slice(0, 3)) {
      const up = ancestors(proc.pid, all).map((entry) => `${entry.name} (${entry.pid})`);
      lines.push("", `Started by: ${up.join(" < ") || "a process that has ended"}`, ...drawTree(proc, all));
    }
  }
  return { text: lines.join("\n") };
}

// ---- ports ----

/** Ports of Windows itself and of its services, which are noise when the question is about a project. */
const systemPort = (entry: Listener, proc?: Proc) => entry.pid <= 4 || CRITICAL.has((proc?.name ?? "").toLowerCase()) || entry.port >= 49_664;

export async function ports(shell: Shell, args: { port?: number; proto?: "tcp" | "udp"; name?: string; all?: boolean; limit?: number }): Promise<ToolResult> {
  const [entries, rows] = await Promise.all([listeners(), processes(shell)]);
  const all = new Map(rows.map((proc) => [proc.pid, proc]));
  const wanted = entries.filter((entry) => (args.port === undefined || entry.port === args.port)
    && (args.proto ? entry.proto === args.proto : args.port !== undefined || entry.proto === "tcp")
    && (args.name === undefined || has(all.get(entry.pid)?.name, args.name) || has(all.get(entry.pid)?.command, args.name)));
  const plain = args.all || args.port !== undefined || args.name !== undefined ? wanted : wanted.filter((entry) => !systemPort(entry, all.get(entry.pid)));
  if (args.port !== undefined && !plain.length) return { text: `Port ${args.port} is free: nothing listens on it.` };
  if (!plain.length) return { text: "Nothing listens that matches." };
  // The same port on IPv4 and IPv6, or on several addresses, is one line.
  const grouped = new Map<string, Listener & { addresses: string[] }>();
  for (const entry of plain) {
    const key = `${entry.proto} ${entry.port} ${entry.pid}`;
    const known = grouped.get(key);
    if (known) known.addresses.push(entry.address);
    else grouped.set(key, { ...entry, addresses: [entry.address] });
  }
  const sorted = [...grouped.values()].sort((a, b) => a.port - b.port);
  const { rows: shown, more } = limited(sorted, clamp(args.limit, 40, 1, 300));
  const reach = (addresses: string[]) => (addresses.some((address) => address === "0.0.0.0" || address === "[::]") ? "network" : addresses.every((address) => /^127\.|^\[::1\]/.test(address)) ? "this pc" : cut(addresses.join(","), 40));
  const text = table(["PORT", "PROTO", "OPEN TO", "PID", "PROCESS", "COMMAND"], shown.map((entry) => {
    const proc = all.get(entry.pid);
    return [entry.port, entry.proto, reach(entry.addresses), entry.pid, proc?.name ?? "(ended)", cut(proc?.command ?? proc?.path, shown.length <= 4 ? 400 : 110)];
  }));
  const hidden = wanted.length - plain.length;
  return { text: `${text}${more}${args.port !== undefined ? `\nTo end what holds it: proc_kill { port: ${args.port} }.` : hidden ? `\nWindows' own ports are left out; all: true shows them.${args.proto ? "" : ' UDP: proto "udp".'}` : ""}` };
}

/** For the app's summary: listening ports that look like someone's server. Asks Windows without starting PowerShell. */
export async function devPorts(): Promise<Array<{ port: number; pid: number; name: string }>> {
  const names = new Map((listProcesses() ?? []).map((entry) => [entry.pid, entry.name]));
  const out = new Map<number, { port: number; pid: number; name: string }>();
  for (const entry of await listeners()) {
    const name = names.get(entry.pid) ?? "";
    if (entry.proto !== "tcp" || entry.port < 1024 || systemPort(entry, { pid: entry.pid, ppid: 0, name })) continue;
    if (/^(?:bun|node|deno|python\w*|java|ruby|php|go|dotnet|cargo|nginx|httpd|caddy|postgres|mysqld|redis-server|mongod|com\.docker\.backend|wslrelay|uvicorn|gunicorn)(?:\.exe)?$/i.test(name)) out.set(entry.port, { port: entry.port, pid: entry.pid, name });
  }
  return [...out.values()].sort((a, b) => a.port - b.port).slice(0, 40);
}

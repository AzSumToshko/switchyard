// Linux on this computer: WSL's distributions, and whether Docker's engine runs in one.
import { isAbsolute, join, resolve } from "node:path";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import type { WslFound } from "../scopes";
import type { ProgramRun } from "../tooldef";
import { clamp, count, cut, limited, table } from "./format";
import { cli, program, type CliResult } from "./ps";
import { existsSync } from "../../files";

const EXTRA = { WSL_UTF8: "1" };
const failed = (result: CliResult, what: string): never => {
  throw new ToolError(result.timedOut ? `${what} took too long and was stopped.` : `${what} failed: ${cut(result.err || result.out, 500) || `code ${result.code}`}`);
};
/** A name handed to docker or wsl can never be read as one of their options. */
const safeName = (name: string | undefined, what: string): string => {
  const text = name?.trim() ?? "";
  if (!/^[\w][\w.\-/:@ ()]*$/.test(text)) throw new ToolError(`Give the ${what}, as the list shows it.`);
  return text;
};

// ---- WSL ----

export interface Distro { name: string; state: string; version: number; isDefault: boolean }

export function parseDistros(text: string): Distro[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = /^(\*| )\s+(\S.*?)\s{2,}(\S+)\s+([12])\s*$/.exec(line);
    return match ? [{ isDefault: match[1] === "*", name: match[2]!, state: match[3]!, version: Number(match[4]) }] : [];
  });
}

function wslPath(): string {
  const path = program("wsl");
  if (!path) throw new ToolError("WSL is not on this computer. The user can add it with: wsl --install (as administrator).");
  return path;
}

type WslCli = (args: string[], options: { timeoutMs?: number; signal?: AbortSignal }) => Promise<CliResult>;
const realWsl: WslCli = (args, options) => cli([wslPath(), ...args], { ...options, env: EXTRA });
let wsl: WslCli = realWsl;
/** For tests: what answers in place of wsl.exe, given its arguments. */
export function useWsl(fake: WslCli | undefined): void {
  wsl = fake ?? realWsl;
}

async function distros(): Promise<Distro[]> {
  return parseDistros((await wsl(["--list", "--verbose"], { timeoutMs: 20_000 })).out);
}

export async function wslRead(): Promise<ToolResult> {
  const [all, version] = await Promise.all([distros(), wsl(["--version"], { timeoutMs: 15_000 })]);
  const release = /(\d+\.\d+[\d.]*)/.exec(version.out)?.[1];
  if (!all.length) return { text: `WSL${release ? ` ${release}` : ""} is here, without any distribution. The user can add one with: wsl --install -d Ubuntu` };
  const own = all.every((distro) => /^docker-desktop/.test(distro.name));
  return { text: `WSL${release ? ` ${release}` : ""}, ${count(all.length, "distribution")}\n${table(["NAME", "STATE", "WSL", "DEFAULT"], all.map((distro) => [distro.name, distro.state.toLowerCase(), distro.version, distro.isDefault ? "yes" : ""]))}${own ? "\nThese belong to Docker Desktop; there is no distribution of the user's own to work in." : ""}` };
}

/** What each distribution said, by distribution, user and program, for a few minutes: asking WSL takes a moment. */
const probed = new Map<string, { at: number; found?: WslFound }>();
const PROBE_MS = 5 * 60_000;

/**
 * Who a command in a distribution runs as (by number and name), and the file a program's name finds
 * there, through a shell that reads no profile, as the command itself then starts it. For the tool
 * permissions (wslProgramFacts): an answer is never given for root, and is bound to that file.
 */
export async function probeWsl(distro: string, user: string | undefined, name: string): Promise<WslFound | undefined> {
  const key = `${distro.toLowerCase()}|${user ?? ""}|${name}`;
  const known = probed.get(key);
  if (known && Date.now() - known.at < PROBE_MS) return known.found;
  if (!/^[\w.+-]{1,40}$/.test(name)) return undefined;
  const result = await wsl(["--distribution", distro, ...(user ? ["--user", user] : []), "--exec", "/bin/sh", "-c", 'id -u; id -un; command -v "$1" || true', "sh", name], { timeoutMs: 15_000 });
  const [uid, who, program] = result.out.split(/\r?\n/).map((line) => line.trim());
  const found = result.code === 0 && /^\d+$/.test(uid ?? "") && who ? { uid: Number(uid), user: who, ...(program ? { program } : {}) } : undefined;
  if (probed.size > 200) probed.clear();
  probed.set(key, { at: Date.now(), found });
  return found;
}

export async function wslRun(args: { action: "run" | "stop" | "shutdown"; distro?: string; command?: string; user?: string; folder?: string; timeout_seconds?: number; force?: boolean }, signal: AbortSignal, bound?: ProgramRun): Promise<ToolResult> {
  const all = await distros();
  if (args.action === "shutdown") {
    const running = all.filter((distro) => /^running$/i.test(distro.state));
    if (!running.length) return { text: "No distribution is running." };
    const docker = running.some((distro) => /^docker-desktop/.test(distro.name));
    if (docker && !args.force) throw new ToolError("Docker Desktop runs in WSL: shutting WSL down stops every container on this computer. Pass force: true if that is meant, or stop one distribution with action stop.");
    const result = await wsl(["--shutdown"], { timeoutMs: 60_000, signal });
    if (result.code !== 0) failed(result, "wsl --shutdown");
    return { text: `Shut down WSL. Stopped: ${running.map((distro) => distro.name).join(", ")}.` };
  }
  const known = args.distro ? all.find((distro) => distro.name.toLowerCase() === args.distro!.toLowerCase()) : all.find((distro) => distro.isDefault);
  if (!known) throw new ToolError(all.length ? `There is no distribution "${args.distro}". Here: ${all.map((distro) => distro.name).join(", ")}.` : "WSL has no distribution on this computer.");
  if (args.action === "stop") {
    if (/^docker-desktop/.test(known.name) && !args.force) throw new ToolError(`${known.name} is Docker Desktop's: stopping it stops every container. Pass force: true if that is meant.`);
    const result = await wsl(["--terminate", known.name], { timeoutMs: 30_000, signal });
    if (result.code !== 0) failed(result, `Stopping ${known.name}`);
    return { text: `Stopped ${known.name}.` };
  }
  if (!args.command?.trim()) throw new ToolError("Give the command to run.");
  // A command judged for the user the distribution named runs as that user, whoever is its default by now.
  const asUser = bound?.user ?? args.user;
  const user = asUser ? ["--user", safeName(asUser, "user's name")] : [];
  const folder = args.folder ? ["--cd", args.folder.startsWith("-") ? `./${args.folder}` : args.folder] : [];
  // A command judged as a program's everyday one starts that program's file there, without a shell or the login profile.
  const run = bound ? ["--exec", bound.path, ...bound.args] : ["--exec", "sh", "-lc", args.command];
  const result = await wsl(["--distribution", known.name, ...user, ...folder, ...run], { timeoutMs: clamp(args.timeout_seconds, 60, 1, 600) * 1000, signal });
  const show = (text: string) => (text.length > 8000 ? `${text.slice(0, 3000)}\n… ${text.length - 7000} characters left out …\n${text.slice(-4000)}` : text).trimEnd();
  const out = [show(result.out), result.err.trim() ? `stderr:\n${show(result.err)}` : ""].filter(Boolean).join("\n");
  return { text: `${result.timedOut ? "Stopped: it ran out of time" : signal.aborted ? "Stopped" : `Code ${result.code}`} (${known.name})\n${out || "(it printed nothing)"}`, isError: result.code !== 0 };
}

// ---- Docker ----

/** The version of Docker's engine, or undefined when it is not running. What agents do with Docker is in ../docker. */
export async function dockerUp(timeoutMs = 10_000): Promise<string | undefined> {
  const path = program("docker");
  if (!path) return undefined;
  const result = await cli([path, "version", "--format", "{{.Server.Version}}"], { timeoutMs });
  return result.code === 0 && result.out.trim() ? result.out.trim() : undefined;
}

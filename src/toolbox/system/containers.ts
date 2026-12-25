// Linux on this computer: WSL's distributions, and whether Docker's engine runs in one.
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ToolError, type Caller, type ToolResult } from "../outputs";
import { clamp, count, cut, limited, table } from "./format";
import { cli, program, type CliResult } from "./ps";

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

async function distros(): Promise<Distro[]> {
  return parseDistros((await cli([wslPath(), "--list", "--verbose"], { timeoutMs: 20_000, env: EXTRA })).out);
}

export async function wslRead(): Promise<ToolResult> {
  const [all, version] = await Promise.all([distros(), cli([wslPath(), "--version"], { timeoutMs: 15_000, env: EXTRA })]);
  const release = /(\d+\.\d+[\d.]*)/.exec(version.out)?.[1];
  if (!all.length) return { text: `WSL${release ? ` ${release}` : ""} is here, without any distribution. The user can add one with: wsl --install -d Ubuntu` };
  const own = all.every((distro) => /^docker-desktop/.test(distro.name));
  return { text: `WSL${release ? ` ${release}` : ""}, ${count(all.length, "distribution")}\n${table(["NAME", "STATE", "WSL", "DEFAULT"], all.map((distro) => [distro.name, distro.state.toLowerCase(), distro.version, distro.isDefault ? "yes" : ""]))}${own ? "\nThese belong to Docker Desktop; there is no distribution of the user's own to work in." : ""}` };
}

export async function wslRun(args: { action: "run" | "stop" | "shutdown"; distro?: string; command?: string; user?: string; folder?: string; timeout_seconds?: number; force?: boolean }, signal: AbortSignal): Promise<ToolResult> {
  const all = await distros();
  if (args.action === "shutdown") {
    const running = all.filter((distro) => /^running$/i.test(distro.state));
    if (!running.length) return { text: "No distribution is running." };
    const docker = running.some((distro) => /^docker-desktop/.test(distro.name));
    if (docker && !args.force) throw new ToolError("Docker Desktop runs in WSL: shutting WSL down stops every container on this computer. Pass force: true if that is meant, or stop one distribution with action stop.");
    const result = await cli([wslPath(), "--shutdown"], { timeoutMs: 60_000, env: EXTRA, signal });
    if (result.code !== 0) failed(result, "wsl --shutdown");
    return { text: `Shut down WSL. Stopped: ${running.map((distro) => distro.name).join(", ")}.` };
  }
  const known = args.distro ? all.find((distro) => distro.name.toLowerCase() === args.distro!.toLowerCase()) : all.find((distro) => distro.isDefault);
  if (!known) throw new ToolError(all.length ? `There is no distribution "${args.distro}". Here: ${all.map((distro) => distro.name).join(", ")}.` : "WSL has no distribution on this computer.");
  if (args.action === "stop") {
    if (/^docker-desktop/.test(known.name) && !args.force) throw new ToolError(`${known.name} is Docker Desktop's: stopping it stops every container. Pass force: true if that is meant.`);
    const result = await cli([wslPath(), "--terminate", known.name], { timeoutMs: 30_000, env: EXTRA, signal });
    if (result.code !== 0) failed(result, `Stopping ${known.name}`);
    return { text: `Stopped ${known.name}.` };
  }
  if (!args.command?.trim()) throw new ToolError("Give the command to run.");
  const user = args.user ? ["--user", safeName(args.user, "user's name")] : [];
  const folder = args.folder ? ["--cd", args.folder.startsWith("-") ? `./${args.folder}` : args.folder] : [];
  const result = await cli([wslPath(), "--distribution", known.name, ...user, ...folder, "--exec", "sh", "-lc", args.command], { timeoutMs: clamp(args.timeout_seconds, 60, 1, 600) * 1000, env: EXTRA, signal });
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

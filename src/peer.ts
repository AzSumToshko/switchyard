// Who is on the other end of a connection to the daemon.
//
// The daemon's token is in a file any program of the user's can read (~/.switchyard/daemon.json):
// the command line and the MCP server need it. An agent can read that file too. So the token
// alone must not be enough to change what keeps agents in check: the settings, the answers to
// their permission requests, pairing a phone. Those are done only for Switchyard's own programs,
// and this is how the daemon tells: it looks up which process holds the other end of the
// connection and where that process's executable is.
//
// This holds against an agent that calls the API with the token. It does not hold against a
// program that takes over one of Switchyard's own processes; nothing running as the same user can.
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compiled } from "./self";

interface Kernel {
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  QueryFullProcessImageNameW(handle: unknown, flags: number, buffer: Uint8Array, size: Uint8Array): number;
  CloseHandle(handle: unknown): number;
}

let kernel: Kernel | null | undefined;
function load(): Kernel | null {
  if (kernel !== undefined) return kernel;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      QueryFullProcessImageNameW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    kernel = lib.symbols as unknown as Kernel;
  } catch {
    kernel = null;
  }
  return kernel;
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

/** The full path of a running process's executable. */
export function processImage(pid: number): string | undefined {
  const k = load();
  if (!k || !Number.isInteger(pid) || pid <= 0) return undefined;
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return undefined;
  try {
    const buffer = new Uint8Array(32768 * 2);
    const size = new Uint8Array(new Uint32Array([32768]).buffer);
    if (!k.QueryFullProcessImageNameW(handle, 0, buffer, size)) return undefined;
    const length = new Uint32Array(size.buffer)[0]!;
    return new TextDecoder("utf-16le").decode(buffer.subarray(0, length * 2));
  } finally {
    k.CloseHandle(handle);
  }
}

/** The process that holds the local end `clientPort` of a loopback connection to `serverPort`. */
export function connectionOwner(clientPort: number, serverPort: number): number | undefined {
  const netstat = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "netstat.exe");
  if (!existsSync(netstat)) return undefined;
  const run = Bun.spawnSync([netstat, "-ano", "-p", "TCP"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  if (run.exitCode !== 0) return undefined;
  for (const line of run.stdout.toString().split("\n")) {
    // "  TCP    127.0.0.1:51234    127.0.0.1:47615    ESTABLISHED    4321"
    const row = line.trim().split(/\s+/);
    if (row.length >= 5 && row[1] === `127.0.0.1:${clientPort}` && row[2] === `127.0.0.1:${serverPort}`) {
      const pid = Number(row[4]);
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    }
  }
  return undefined;
}

const sameFile = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/**
 * Switchyard's own programs: this executable (the daemon, which is also the command line and the
 * MCP server), a copy of it an update moved aside, and the desktop app installed beside it.
 */
export function ownPrograms(): string[] {
  const dir = dirname(process.execPath);
  return [process.execPath, join(dir, "switchyardd.exe"), join(dir, "Switchyard.exe")];
}

/**
 * Whether a request came from one of Switchyard's own programs. Run from source (under bun) there
 * are no programs of its own to tell apart, and every holder of the token counts: that is a
 * developer's setup, not an installed one.
 */
export function fromOwnProgram(clientPort: number | undefined, serverPort: number): boolean {
  if (!compiled || process.platform !== "win32") return true;
  if (!clientPort) return false;
  const pid = connectionOwner(clientPort, serverPort);
  const image = pid ? processImage(pid) : undefined;
  if (!image) return false;
  if (ownPrograms().some((own) => sameFile(own, image))) return true;
  // An update renames the running daemon to switchyardd.old-<n>.exe in the same folder.
  return sameFile(dirname(image), dirname(process.execPath)) && /^switchyardd\.old-\d+\.exe$/i.test(basename(image));
}

/**
 * What only Switchyard's own programs may do with the daemon's token: change the settings, answer
 * or switch off an agent's permission requests, pair or forget a phone, change how the computer
 * sleeps, install or roll back tools, drive the voice assistant.
 */
export function ownerOnly(method: string, path: string): boolean {
  if (method !== "POST") return false;
  if (["/config", "/budget", "/projects", "/stats/apply", "/schedules", "/setup/zed", "/notify-test"].includes(path)) return true;
  if (/^\/(remote|power|toolchain|voice)\//.test(path)) return true;
  // Applying or committing an agent's work is the review the person does; an agent must not do it for itself.
  return /^\/tasks\/[^/]+\/(permission|permissions|apply|commit)$/.test(path);
}

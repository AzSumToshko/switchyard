// Keeps the processes Switchyard starts (agents, checks, screenshots) from outliving it.
//
// On Windows every such process is put in one Job Object created with "kill on close": when the
// daemon ends for any reason, a crash included, Windows closes the job's handle and ends every
// process in it, with the processes those started. Where that is not available, the process ids
// are written down and the next daemon ends whatever of them is still running.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { writeJson } from "./store";

const PIDS_PATH = join(HOME, "workers.json");

type Kernel = {
  CreateJobObjectW(attributes: null, name: null): unknown;
  SetInformationJobObject(job: unknown, infoClass: number, info: unknown, length: number): number;
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  AssignProcessToJobObject(job: unknown, process: unknown): number;
  CloseHandle(handle: unknown): number;
};

let kernel: Kernel | undefined;
let job: unknown;
let tried = false;

/** Creates the job once. Returns false when it cannot be had (not Windows, or the call failed). */
function ensureJob(): boolean {
  if (tried) return Boolean(job);
  tried = true;
  if (process.platform !== "win32" || process.env.SWITCHYARD_NO_JOB === "1") return false;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    kernel = lib.symbols as unknown as Kernel;
    const created = kernel.CreateJobObjectW(null, null);
    if (!created) return false;
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64; LimitFlags sits at offset 16.
    const info = new Uint8Array(144);
    new DataView(info.buffer).setUint32(16, 0x2000 /* JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE */, true);
    if (!kernel.SetInformationJobObject(created, 9 /* JobObjectExtendedLimitInformation */, ptr(info), info.length)) {
      kernel.CloseHandle(created);
      return false;
    }
    // Never closed: the handle has to live exactly as long as this process does.
    job = created;
    return true;
  } catch {
    kernel = undefined;
    return false;
  }
}

/** Pids handed out to processes that could not be put in the job, so a later daemon can end them. */
const recorded = new Map<number, { pid: number; what: string; at: number }>();

function saveRecorded(): void {
  try {
    if (recorded.size) writeJson(PIDS_PATH, [...recorded.values()]);
    else rmSync(PIDS_PATH, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Ties a process (and everything it starts afterwards) to the daemon's life. Returns how: "job"
 * when Windows will end it with the daemon, "recorded" when the next daemon will.
 */
export function guard(pid: number | undefined, what: string): "job" | "recorded" | "none" {
  if (!pid) return "none";
  if (ensureJob() && kernel) {
    const handle = kernel.OpenProcess(0x0001 /* PROCESS_TERMINATE */ | 0x0100 /* PROCESS_SET_QUOTA */, 0, pid);
    if (handle) {
      const ok = kernel.AssignProcessToJobObject(job, handle);
      kernel.CloseHandle(handle);
      if (ok) return "job";
    }
  }
  recorded.set(pid, { pid, what, at: Date.now() });
  saveRecorded();
  return "recorded";
}

/** The process ended normally; it no longer needs ending later. */
export function release(pid: number | undefined): void {
  if (pid && recorded.delete(pid)) saveRecorded();
}

/** True when the job is in use, for the health page. */
export function jobActive(): boolean {
  return ensureJob();
}

/**
 * Ends processes a previous daemon recorded and that are still running. A pid is only ended when
 * its process started before the record was written: a pid Windows has since handed to another
 * program belongs to a process that started later, and is left alone.
 */
export function reapLeftovers(): number {
  if (!existsSync(PIDS_PATH)) return 0;
  let list: { pid: number; what: string; at: number }[] = [];
  try {
    list = JSON.parse(readFileSync(PIDS_PATH, "utf8"));
  } catch {
    list = [];
  }
  rmSync(PIDS_PATH, { force: true });
  let ended = 0;
  for (const entry of Array.isArray(list) ? list : []) {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 4) continue;
    const started = processStart(entry.pid);
    // Started before it was recorded (it is the same process), and not more than two days before.
    if (started === undefined || started > entry.at + 5000 || entry.at - started > 2 * 86_400_000) continue;
    if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(entry.pid), "/T", "/F"], { windowsHide: true });
    else {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    ended++;
  }
  return ended;
}

/** When a process started, in ms since the epoch, or undefined when it is not running. */
function processStart(pid: number): number | undefined {
  try {
    if (process.platform === "win32") {
      const out = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`], { windowsHide: true, stdout: "pipe", stderr: "ignore" });
      const value = Number(out.stdout.toString().trim());
      return Number.isFinite(value) && value > 0 ? value : undefined;
    }
    process.kill(pid, 0);
    return Date.now() - 1; // cannot tell on this platform; trust the record
  } catch {
    return undefined;
  }
}

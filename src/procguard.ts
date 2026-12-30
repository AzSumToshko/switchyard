// Keeps the processes Switchyard starts (agents, checks, screenshots) from outliving it.
//
// On Windows every such process is put in one Job Object created with "kill on close": when the
// daemon ends for any reason, a crash included, Windows closes the job's handle and ends every
// process in it, with the processes those started. Where that is not available, the process ids
// are written down and the next daemon ends whatever of them is still running.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { writeJson } from "./store";
import { existsSync, rmSync } from "./files";

const PIDS_PATH = join(HOME, "workers.json");

type Kernel = {
  CreateJobObjectW(attributes: null, name: null): unknown;
  SetInformationJobObject(job: unknown, infoClass: number, info: unknown, length: number): number;
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  AssignProcessToJobObject(job: unknown, process: unknown): number;
  TerminateJobObject(job: unknown, exitCode: number): number;
  CloseHandle(handle: unknown): number;
  CreateToolhelp32Snapshot(flags: number, pid: number): unknown;
  Process32FirstW(snapshot: unknown, entry: unknown): number;
  Process32NextW(snapshot: unknown, entry: unknown): number;
  GetProcessTimes(process: unknown, creation: unknown, exit: unknown, kernelTime: unknown, userTime: unknown): number;
};

let kernel: Kernel | undefined;
let job: unknown;
let tried = false;
let loaded = false;
let pointer: ((view: Uint8Array) => unknown) | undefined;

/** Loads the few kernel32 calls used here, once. Undefined where they are not available. */
function loadKernel(): Kernel | undefined {
  if (loaded) return kernel;
  loaded = true;
  if (process.platform !== "win32" || process.env.SWITCHYARD_NO_JOB === "1") return undefined;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    kernel = lib.symbols as unknown as Kernel;
    pointer = (view) => ptr(view);
  } catch {
    kernel = undefined;
  }
  return kernel;
}

/** A new job whose processes all end when its last handle is closed, the daemon's included when it dies. */
function killOnCloseJob(k: Kernel): unknown {
  const created = k.CreateJobObjectW(null, null);
  if (!created) return undefined;
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64; LimitFlags sits at offset 16.
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, 0x2000 /* JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE */, true);
  if (!k.SetInformationJobObject(created, 9 /* JobObjectExtendedLimitInformation */, pointer!(info), info.length)) {
    k.CloseHandle(created);
    return undefined;
  }
  return created;
}

/** Puts a running process in a job. */
function assign(k: Kernel, target: unknown, pid: number): boolean {
  const handle = k.OpenProcess(0x0001 /* PROCESS_TERMINATE */ | 0x0100 /* PROCESS_SET_QUOTA */, 0, pid);
  if (!handle) return false;
  const ok = k.AssignProcessToJobObject(target, handle);
  k.CloseHandle(handle);
  return Boolean(ok);
}

/** Creates the daemon-wide job once. Returns false when it cannot be had (not Windows, or the call failed). */
function ensureJob(): boolean {
  if (tried) return Boolean(job);
  tried = true;
  const k = loadKernel();
  if (!k) return false;
  try {
    // Never closed: the handle has to live exactly as long as this process does.
    job = killOnCloseJob(k);
    return Boolean(job);
  } catch {
    return false;
  }
}

/**
 * Every running process with its parent, from a Toolhelp snapshot. PROCESSENTRY32W is 568 bytes
 * on x64: the process id sits at offset 8, the parent's at offset 32.
 */
function processTable(k: Kernel): { pid: number; parent: number }[] {
  const snapshot = k.CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
  // INVALID_HANDLE_VALUE is -1; FFI hands it back as a large number or a negative one.
  if (!snapshot || Number(snapshot) === -1 || Number(snapshot) >= 2 ** 64 - 2) return [];
  const out: { pid: number; parent: number }[] = [];
  try {
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, entry.length, true);
    for (let ok = k.Process32FirstW(snapshot, pointer!(entry)); ok; ok = k.Process32NextW(snapshot, pointer!(entry))) {
      out.push({ pid: view.getUint32(8, true), parent: view.getUint32(32, true) });
    }
  } finally {
    k.CloseHandle(snapshot);
  }
  return out;
}

/** When a running process was created, as a Windows file time, or undefined when it cannot be asked. */
function createdAt(k: Kernel, pid: number): bigint | undefined {
  const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
  if (!handle) return undefined;
  try {
    const [created, exited, inKernel, inUser] = [0, 1, 2, 3].map(() => new Uint8Array(8)) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    if (!k.GetProcessTimes(handle, pointer!(created), pointer!(exited), pointer!(inKernel), pointer!(inUser))) return undefined;
    return new DataView(created.buffer).getBigUint64(0, true);
  } finally {
    k.CloseHandle(handle);
  }
}

/**
 * The running processes started by `pid`, and by those. A parent id outlives its process and
 * Windows hands it out again, so a process only counts as a child when it was created after its
 * parent: otherwise a program that has run since long before (whose parent once had this
 * number) would be taken for one, and ended with the agent.
 */
export function descendants(pid: number): number[] {
  const k = loadKernel();
  if (!k) return [];
  const rootTime = createdAt(k, pid);
  if (rootTime === undefined) return [];
  const table = processTable(k);
  const found: number[] = [];
  const frontier: [number, bigint][] = [[pid, rootTime]];
  while (frontier.length) {
    const [parent, parentTime] = frontier.pop()!;
    for (const row of table) {
      if (row.parent !== parent || row.pid === pid || found.includes(row.pid)) continue;
      const time = createdAt(k, row.pid);
      if (time === undefined || time < parentTime) continue;
      found.push(row.pid);
      frontier.push([row.pid, time]);
    }
  }
  return found;
}

/** A process and everything it starts, as one unit that can be ended at once. */
export interface ProcessTree {
  /** How the tree is held: its own job ("tree"), the daemon's job, a record for the next daemon, or not at all. */
  how: "tree" | "job" | "recorded" | "none";
  /** Ends every process in the tree, including those whose parent has already exited. Safe to call twice. */
  kill(): void;
  /**
   * Stops every process in the tree where it is (true), or lets them go on (false). What they start
   * meanwhile is stopped too. False when it could not be done: only a tree with a job of its own can.
   */
  freeze(on: boolean): boolean;
}

/**
 * Ties a process and everything it starts to one handle. On Windows the process gets a job of
 * its own, created with "kill on close": `kill()` ends the whole tree in one call, children whose
 * parent already exited included (which `taskkill /T` cannot find, as it follows parent links),
 * and if the daemon dies Windows closes the handle and ends the tree just the same. Elsewhere,
 * or when the job cannot be had, it falls back to `guard` and to ending the tree by its links.
 *
 * Processes the child started before it was put in the job (a .cmd shim starts node within
 * milliseconds) are found by their parent links and put in the job too.
 */
export function guardTree(pid: number | undefined, what: string): ProcessTree {
  if (!pid) return { how: "none", kill: () => {}, freeze: () => false };
  const k = loadKernel();
  let own: unknown;
  if (k) {
    try {
      own = killOnCloseJob(k);
      if (own && !assign(k, own, pid)) {
        k.CloseHandle(own);
        own = undefined;
      }
      if (own) for (const child of descendants(pid)) assign(k, own, child);
    } catch {
      own = undefined;
    }
  }
  const how = own ? "tree" : guard(pid, what);
  let ended = false;
  return {
    how,
    freeze: (on) => {
      if (ended || !own || !k) return false;
      // JOBOBJECT_FREEZE_INFORMATION, 16 bytes: which operation (1: freeze) at 0, on or off at 4.
      // Not in the SDK's documentation, but what Windows containers are paused with since Windows 8.
      const info = new Uint8Array(16);
      new DataView(info.buffer).setUint32(0, 1, true);
      info[4] = on ? 1 : 0;
      return Boolean(k.SetInformationJobObject(own, 18 /* JobObjectFreezeInformation */, pointer!(info), info.length));
    },
    kill: () => {
      if (ended) return;
      ended = true;
      if (own && k) {
        // Also by its links, for anything that slipped out of the job before it was assigned
        // (links only lead anywhere while the first process is still there).
        for (const child of descendants(pid)) assign(k, own, child);
        k.TerminateJobObject(own, 1);
        k.CloseHandle(own);
        return;
      }
      endTree(pid);
      release(pid);
    },
  };
}

/** Ends a process and its children by their parent links. */
function endTree(pid: number): void {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
    return;
  }
  // Workers are started in a process group of their own, so the group is the tree.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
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

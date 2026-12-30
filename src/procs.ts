// Facts about processes on this computer that Switchyard did not start: whether one is still
// running, when it started, which processes it started, and ending one with everything it started.
//
// The questions asked on every look at the live agents (is this process running, is it still the
// one that started then, is any Codex running at all) are answered by Windows itself through
// kernel32, which takes well under a millisecond. Command lines are only asked for when the user
// stops a command, through PowerShell, which takes a second but is exact. The folder a process
// works in is read from its own memory, and a file is deleted only when no process holds it open
// (the editor's clean-up after a git it stopped, src/ide/gitrun.ts).
import { unlinkSync } from "node:fs";
import { existsSync } from "./files";

const FILETIME_EPOCH_MS = 11_644_473_600_000n;

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** The executable's file name, for example "claude.exe". */
  name: string;
}

type Kernel = {
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  GetProcessTimes(handle: unknown, created: unknown, exited: unknown, kernel: unknown, user: unknown): number;
  GetExitCodeProcess(handle: unknown, code: unknown): number;
  GetLastError(): number;
  CloseHandle(handle: unknown): number;
  CreateToolhelp32Snapshot(flags: number, pid: number): unknown;
  Process32FirstW(snapshot: unknown, entry: unknown): number;
  Process32NextW(snapshot: unknown, entry: unknown): number;
  ReadProcessMemory(process: unknown, address: bigint, buffer: unknown, size: bigint, read: unknown): number;
  CreateFileW(name: unknown, access: number, share: number, security: unknown, disposition: number, flags: number, template: unknown): unknown;
};

type Ntdll = { NtQueryInformationProcess(process: unknown, kind: number, info: unknown, length: number, returned: unknown): number };

let ntdll: Ntdll | undefined;

let kernel: Kernel | undefined;
let pointer: ((view: ArrayBufferView) => unknown) | undefined;
let loaded = false;

function load(): Kernel | undefined {
  if (loaded) return kernel;
  loaded = true;
  if (process.platform !== "win32") return undefined;
  try {
    // Loaded lazily: bun:ffi is only needed, and only present, where this runs.
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.ptr },
      Process32FirstW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      ReadProcessMemory: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
    });
    kernel = lib.symbols as unknown as Kernel;
    pointer = ptr as (view: ArrayBufferView) => unknown;
    try {
      ntdll = dlopen("ntdll.dll", { NtQueryInformationProcess: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 } }).symbols as unknown as Ntdll;
    } catch {
      ntdll = undefined;
    }
  } catch {
    kernel = undefined;
  }
  return kernel;
}

/**
 * When the process started, as a Windows FILETIME (100 ns steps since 1601), which is how Claude
 * Code writes it in its session files. `null` when no such process is running; `undefined` when
 * this cannot be told here (another system, or a process this user may not look at).
 */
export function processStartTime(pid: number): bigint | null | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const k = load();
  if (!k || !pointer) return undefined;
  const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
  if (!handle) return k.GetLastError() === 5 /* access denied: it exists */ ? undefined : null;
  try {
    const code = new Uint32Array(1);
    // A process that ended can linger while something still holds a handle to it.
    if (k.GetExitCodeProcess(handle, pointer(code)) && code[0] !== 259 /* STILL_ACTIVE */) return null;
    const created = new BigUint64Array(1);
    const [a, b, c] = [new BigUint64Array(1), new BigUint64Array(1), new BigUint64Array(1)];
    if (!k.GetProcessTimes(handle, pointer(created), pointer(a), pointer(b), pointer(c))) return undefined;
    return created[0]!;
  } finally {
    k.CloseHandle(handle);
  }
}

/** A FILETIME as milliseconds since the epoch. */
export const filetimeToMs = (filetime: bigint): number => Number(filetime / 10_000n - FILETIME_EPOCH_MS);

/** Two start times this close are the same start: Windows and the tools round them differently. */
const SAME_START = 10_000_000n; // one second

/** True when `procStart` (a FILETIME, as text) is when the process `pid` started. */
export function startedAt(pid: number, procStart: string | undefined): boolean | undefined {
  const start = processStartTime(pid);
  if (start === null) return false;
  if (start === undefined || !procStart || !/^\d+$/.test(procStart)) return undefined;
  const expected = BigInt(procStart);
  return (start > expected ? start - expected : expected - start) < SAME_START;
}

/**
 * True when the process `pid` is running and is the one that started at `procStart`, so a number
 * Windows has since given to another program does not count. Where the start time cannot be read,
 * a running process with that number is taken at its word.
 */
export function sameProcess(pid: number, procStart?: string): boolean {
  const verdict = startedAt(pid, procStart);
  if (verdict !== undefined) return verdict;
  if (processStartTime(pid) === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Every process running now, with its parent. `undefined` where this cannot be had without starting a program. */
export function listProcesses(): ProcessEntry[] | undefined {
  const k = load();
  if (!k || !pointer) return undefined;
  const snapshot = k.CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
  // INVALID_HANDLE_VALUE comes back as -1, which a pointer reads as a huge number.
  if (!snapshot || Number(snapshot) === -1 || Number(snapshot) >= 2 ** 63) return undefined;
  try {
    // PROCESSENTRY32W on x64: 568 bytes; the pid at 8, the parent's at 32, the file name from 44.
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, entry.length, true);
    const out: ProcessEntry[] = [];
    for (let ok = k.Process32FirstW(snapshot, pointer(entry)); ok; ok = k.Process32NextW(snapshot, pointer(entry))) {
      const nameBytes = entry.subarray(44, 44 + 520);
      let end = 0;
      while (end < nameBytes.length && (nameBytes[end] || nameBytes[end + 1])) end += 2;
      out.push({ pid: view.getUint32(8, true), ppid: view.getUint32(32, true), name: Buffer.from(nameBytes.subarray(0, end)).toString("utf16le") });
      if (out.length > 20_000) break;
    }
    return out;
  } finally {
    k.CloseHandle(snapshot);
  }
}

/**
 * The processes `pid` started, and the ones those started, from a list of every process. A process
 * keeps the number of a parent that has ended, and Windows hands that number out again: one that
 * started before the process now holding its parent's number is not that process's child, and is
 * left out with what it started. `startOf` reads when a process started (processStartTime); where
 * either time is not known the process is taken at its word, as `related` in
 * src/toolbox/system/processes.ts does.
 */
export function descendants(pid: number, all: ProcessEntry[], startOf: (pid: number) => bigint | null | undefined = processStartTime): ProcessEntry[] {
  const byParent = new Map<number, ProcessEntry[]>();
  for (const entry of all) if (entry.pid !== entry.ppid) byParent.set(entry.ppid, [...(byParent.get(entry.ppid) ?? []), entry]);
  const starts = new Map<number, bigint | null | undefined>();
  const start = (id: number) => {
    if (!starts.has(id)) starts.set(id, startOf(id));
    return starts.get(id);
  };
  const child = (parent: number, entry: ProcessEntry) => {
    const [above, below] = [start(parent), start(entry.pid)];
    return typeof above !== "bigint" || typeof below !== "bigint" || below >= above;
  };
  const out: ProcessEntry[] = [];
  const seen = new Set<number>([pid]);
  for (let queue = (byParent.get(pid) ?? []).map((entry) => [pid, entry] as const); queue.length; ) {
    const [parent, next] = queue.shift()!;
    if (seen.has(next.pid) || !child(parent, next)) continue;
    seen.add(next.pid);
    out.push(next);
    queue.push(...(byParent.get(next.pid) ?? []).map((entry) => [next.pid, entry] as const));
  }
  return out;
}

/** The command lines of these processes. Starts PowerShell once, so it is for a click, not for a scan. */
export async function commandLines(pids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))].slice(0, 200);
  if (!wanted.length || process.platform !== "win32") return out;
  const filter = wanted.map((pid) => `ProcessId=${pid}`).join(" OR ");
  try {
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
    const text = (await new Response(child.stdout).text()).trim();
    if (!text) return out;
    const parsed = JSON.parse(text);
    for (const row of Array.isArray(parsed) ? parsed : [parsed]) if (row && typeof row.CommandLine === "string") out.set(Number(row.ProcessId), row.CommandLine);
  } catch {
    // not answered: nothing is known
  }
  return out;
}

/** A handle Windows did not give: null, or INVALID_HANDLE_VALUE (-1), which a pointer reads as a huge number. */
const noHandle = (handle: unknown): boolean => !handle || Number(handle) === -1 || Number(handle) >= 2 ** 63;

/**
 * The folder a process works in, read from its own memory (its process parameters), as Windows
 * keeps it for the process. `undefined` when it cannot be read: another system, a process of
 * another user or one running elevated, or one that ended.
 */
export function processCwd(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const k = load();
  if (!k || !pointer || !ntdll) return undefined;
  const handle = k.OpenProcess(0x0400 /* PROCESS_QUERY_INFORMATION */ | 0x0010 /* PROCESS_VM_READ */, 0, pid);
  if (noHandle(handle)) return undefined;
  const read = (address: bigint, bytes: number): Uint8Array | undefined => {
    const out = new Uint8Array(bytes);
    const done = new BigUint64Array(1);
    return k.ReadProcessMemory(handle, address, pointer!(out), BigInt(bytes), pointer!(done)) && done[0] === BigInt(bytes) ? out : undefined;
  };
  try {
    // PROCESS_BASIC_INFORMATION on x64: the address of the process's PEB at 8.
    const basic = new Uint8Array(48);
    if (ntdll.NtQueryInformationProcess(handle, 0, pointer(basic), basic.length, null) !== 0) return undefined;
    const peb = new DataView(basic.buffer).getBigUint64(8, true);
    if (!peb) return undefined;
    // The PEB holds the address of the process parameters at 0x20; they hold the working folder
    // (CurrentDirectory.DosPath, a UNICODE_STRING: its length at 0x38, its text's address at 0x40).
    const at = read(peb + 0x20n, 8);
    if (!at) return undefined;
    const params = new DataView(at.buffer).getBigUint64(0, true);
    const name = params ? read(params + 0x38n, 16) : undefined;
    if (!name) return undefined;
    const view = new DataView(name.buffer);
    const length = view.getUint16(0, true);
    if (!length || length % 2 || length > 65_534) return undefined;
    const text = read(view.getBigUint64(8, true), length);
    if (!text) return undefined;
    const folder = Buffer.from(text).toString("utf16le");
    // Windows keeps the trailing backslash (C:\work\); only a drive's root needs it.
    return /^[A-Za-z]:\\$/.test(folder) ? folder : folder.replace(/\\+$/, "");
  } catch {
    return undefined;
  } finally {
    k.CloseHandle(handle);
  }
}

/**
 * Deletes a file only if no process has it open: Windows opens it for this process alone (no
 * sharing), which fails while any other handle to it exists, and deletes it when that handle is
 * closed. "open" when another process holds it; "gone" when it was deleted (or was not there);
 * "failed" when it could not be deleted for another reason. Elsewhere than Windows the file is
 * simply deleted.
 */
export function deleteUnlessOpen(path: string): "gone" | "open" | "failed" {
  const k = load();
  if (!k || !pointer) {
    try {
      unlinkSync(path);
      return "gone";
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "failed";
    }
  }
  const name = Buffer.from(`${path}\0`, "utf16le");
  // DELETE access, no sharing, OPEN_EXISTING, FILE_FLAG_DELETE_ON_CLOSE.
  const handle = k.CreateFileW(pointer(name), 0x0001_0000, 0, null, 3, 0x0400_0000, null);
  if (noHandle(handle)) {
    const error = k.GetLastError();
    if (error === 2 || error === 3) return "gone";
    return error === 32 /* ERROR_SHARING_VIOLATION */ ? "open" : "failed";
  }
  k.CloseHandle(handle);
  return existsSync(path) ? "failed" : "gone";
}

/** Ends a process and everything it started. True when Windows said it did. */
export function killTree(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid) return false;
  if (process.platform === "win32") return Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/** Is any Codex program running (its command line, its app's server, or its editor adapter)? `undefined` when this cannot be told. */
export function codexRunning(list = listProcesses()): boolean | undefined {
  if (!list) return undefined;
  // codex.exe, codex-acp.exe, and the npm package's codex-x86_64-pc-windows-msvc.exe.
  return list.some((entry) => /^codex(?:[-.]|$)/i.test(entry.name));
}

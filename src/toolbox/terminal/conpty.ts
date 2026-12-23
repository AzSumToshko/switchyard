// A real terminal on Windows: a pseudo-console (ConPTY), made with kernel32 through bun:ffi.
//
// Bun has `Bun.spawn({ terminal })`, but 1.3.11 answers "not supported on this platform" on
// Windows, so the calls are made here. Reading is done by asking the pipe how much waits in it
// (PeekNamedPipe) on a short timer: a plain ReadFile would hold up the whole daemon until the
// program prints something. One timer serves every terminal and stops when none is open.
import { release } from "node:os";
import { guardTree, type ProcessTree } from "../../procguard";
import { ToolError } from "../outputs";

type Kernel = {
  CreatePipe(read: unknown, write: unknown, attributes: null, size: number): number;
  CreatePseudoConsole(size: number, input: unknown, output: unknown, flags: number, console: unknown): number;
  ResizePseudoConsole(console: unknown, size: number): number;
  ClosePseudoConsole(console: unknown): void;
  InitializeProcThreadAttributeList(list: unknown, count: number, flags: number, size: unknown): number;
  UpdateProcThreadAttribute(list: unknown, flags: number, attribute: bigint, value: unknown, size: bigint, previous: null, returned: null): number;
  DeleteProcThreadAttributeList(list: unknown): void;
  CreateProcessW(app: null, command: unknown, processAttributes: null, threadAttributes: null, inherit: number, flags: number, env: unknown, cwd: unknown, startup: unknown, info: unknown): number;
  ResumeThread(thread: unknown): number;
  TerminateProcess(process: unknown, code: number): number;
  WaitForSingleObject(handle: unknown, ms: number): number;
  GetExitCodeProcess(process: unknown, code: unknown): number;
  PeekNamedPipe(pipe: unknown, buffer: null, size: number, read: null, available: unknown, left: null): number;
  ReadFile(pipe: unknown, buffer: unknown, size: number, read: unknown, overlapped: null): number;
  WriteFile(pipe: unknown, buffer: unknown, size: number, written: unknown, overlapped: null): number;
  SetNamedPipeHandleState(pipe: unknown, mode: unknown, collect: null, timeout: null): number;
  SetConsoleCtrlHandler(handler: null, add: number): number;
  CloseHandle(handle: unknown): number;
  GetLastError(): number;
};

let kernel: Kernel | undefined;
let ptr: (view: Uint8Array | Uint32Array | BigUint64Array) => number;

function load(): Kernel {
  if (kernel) return kernel;
  if (process.platform !== "win32") throw new ToolError("Terminals work on Windows only for now. proc_start runs a command in the background.");
  const ffi = require("bun:ffi") as typeof import("bun:ffi");
  const { ptr: p, u32, i32, u64, void: nothing } = ffi.FFIType;
  ptr = ffi.ptr as unknown as typeof ptr;
  try {
    kernel = ffi.dlopen("kernel32.dll", {
      CreatePipe: { args: [p, p, p, u32], returns: i32 },
      CreatePseudoConsole: { args: [u32, p, p, u32, p], returns: i32 },
      ResizePseudoConsole: { args: [p, u32], returns: i32 },
      ClosePseudoConsole: { args: [p], returns: nothing },
      InitializeProcThreadAttributeList: { args: [p, u32, u32, p], returns: i32 },
      UpdateProcThreadAttribute: { args: [p, u32, u64, p, u64, p, p], returns: i32 },
      DeleteProcThreadAttributeList: { args: [p], returns: nothing },
      CreateProcessW: { args: [p, p, p, p, i32, u32, p, p, p, p], returns: i32 },
      ResumeThread: { args: [p], returns: u32 },
      TerminateProcess: { args: [p, u32], returns: i32 },
      WaitForSingleObject: { args: [p, u32], returns: u32 },
      GetExitCodeProcess: { args: [p, p], returns: i32 },
      PeekNamedPipe: { args: [p, p, u32, p, p, p], returns: i32 },
      ReadFile: { args: [p, p, u32, p, p], returns: i32 },
      WriteFile: { args: [p, p, u32, p, p], returns: i32 },
      SetNamedPipeHandleState: { args: [p, p, p, p], returns: i32 },
      SetConsoleCtrlHandler: { args: [p, i32], returns: i32 },
      CloseHandle: { args: [p], returns: i32 },
      GetLastError: { args: [], returns: u32 },
    }).symbols as unknown as Kernel;
  } catch (err) {
    throw new ToolError(`This Windows has no pseudo-console (it needs Windows 10 1809 or later): ${(err as Error).message}`);
  }
  return kernel;
}

export const WINDOWS_BUILD = process.platform === "win32" ? Number(release().split(".")[2]) || 0 : 0;
/** From this build on, ClosePseudoConsole answers at once instead of waiting for the programs to end. */
const CLOSE_RETURNS_AT_ONCE = 26_100;

const PIPE_BYTES = 128 * 1024;
const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
/** COORD, passed by value: columns in the low half, rows in the high one. */
const coord = (cols: number, rows: number) => ((rows << 16) | cols) >>> 0;

/** One argument as Windows programs take a command line apart (CommandLineToArgvW's rules). */
export function quoteArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** The environment as CreateProcessW takes it: NAME=value, each ended by a zero, sorted, and one more zero. */
function envBlock(env: Record<string, string>): Buffer {
  const names = Object.keys(env).filter((name) => name && !/[=\0]/.test(name));
  names.sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1));
  return Buffer.from(`${names.map((name) => `${name}=${String(env[name]).replace(/\0/g, "")}\0`).join("")}\0`, "utf16le");
}

function pipe(k: Kernel): [read: number, write: number] {
  const read = new BigUint64Array(1);
  const write = new BigUint64Array(1);
  if (!k.CreatePipe(ptr(read), ptr(write), null, PIPE_BYTES)) throw new ToolError(`Windows made no pipe for the terminal (error ${k.GetLastError()}).`);
  return [Number(read[0]), Number(write[0])];
}

export interface PtyOptions {
  commandLine: string;
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  /** What it is, for the record of processes to end. */
  what: string;
  onData(bytes: Uint8Array): void;
  /** Called once, after the last output, when the program ended or the terminal was closed. */
  onExit(code: number | undefined): void;
  /** True while the reader is behind; output then waits in the pipe, and the program with it. */
  busy?(): boolean;
}

const open = new Set<Pty>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Looks at every terminal: often while something is going on, seldom while all are quiet. */
function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = open.size
    ? setTimeout(() => {
        timer = undefined;
        const now = Date.now();
        for (const pty of [...open]) pty.tick();
        schedule([...open].some((pty) => pty.active(now)) ? 8 : 40);
      }, ms)
    : undefined;
}

export class Pty {
  readonly pid: number;
  /** When it last printed anything. */
  lastData = Date.now();
  private readonly tree: ProcessTree;
  private console: number;
  private input: number;
  private output: number;
  private process: number;
  private queue: Buffer[] = [];
  private exitCode: number | undefined;
  private exitedAt: number | undefined;
  private consoleClosedAt: number | undefined;
  private lastWrite = 0;
  private closeBy: number | undefined;
  private finished = false;
  private broken = false;

  constructor(private readonly options: PtyOptions) {
    const k = load();
    const [childIn, ourIn] = pipe(k);
    const [ourOut, childOut] = pipe(k);
    const made = new BigUint64Array(1);
    const failed = k.CreatePseudoConsole(coord(options.cols, options.rows), childIn, childOut, 0, ptr(made));
    // The console has its own copies of these two.
    k.CloseHandle(childIn);
    k.CloseHandle(childOut);
    const drop = () => {
      k.CloseHandle(ourOut);
      k.CloseHandle(ourIn);
    };
    if (failed) {
      drop();
      throw new ToolError(`Windows made no terminal (0x${(failed >>> 0).toString(16)}).`);
    }
    this.console = Number(made[0]);
    this.input = ourIn;
    this.output = ourOut;
    // A write that does not fit in the pipe comes back at once and is tried again, instead of holding up the daemon.
    k.SetNamedPipeHandleState(ourIn, ptr(new Uint32Array([1 /* PIPE_NOWAIT */])), null, null);

    const size = new BigUint64Array(1);
    k.InitializeProcThreadAttributeList(null, 1, 0, ptr(size));
    const list = new Uint8Array(Number(size[0]));
    k.InitializeProcThreadAttributeList(ptr(list), 1, 0, ptr(size));
    k.UpdateProcThreadAttribute(ptr(list), 0, 0x20016n /* PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE */, this.console, 8n, null, null);
    // STARTUPINFOEXW, 112 bytes on x64: size at 0, flags at 60, the attribute list at 104. The flag
    // STARTF_USESTDHANDLES with no handles keeps the program from getting the daemon's own output.
    const startup = new Uint8Array(112);
    const view = new DataView(startup.buffer);
    view.setUint32(0, startup.length, true);
    view.setUint32(60, 0x100, true);
    view.setBigUint64(104, BigInt(ptr(list)), true);
    const info = new Uint8Array(24);
    const [command, cwd, env] = [wide(options.commandLine), wide(options.cwd), envBlock(options.env)];
    // A daemon started detached ignores Ctrl+C, and what it starts inherits that: without this
    // line Ctrl+C typed into a terminal would do nothing.
    k.SetConsoleCtrlHandler(null, 0);
    // Suspended, so it is in its job before it can start anything itself.
    const flags = 0x80000 /* EXTENDED_STARTUPINFO_PRESENT */ | 0x400 /* CREATE_UNICODE_ENVIRONMENT */ | 0x4; /* CREATE_SUSPENDED */
    const ok = k.CreateProcessW(null, ptr(command), null, null, 0, flags, ptr(env), ptr(cwd), ptr(startup), ptr(info));
    const error = ok ? 0 : k.GetLastError();
    k.DeleteProcThreadAttributeList(ptr(list));
    if (!ok) {
      k.CloseHandle(ourOut);
      k.ClosePseudoConsole(this.console);
      k.CloseHandle(ourIn);
      throw new ToolError(error === 2 ? "The program was not found." : `Windows did not start the program (error ${error}).`);
    }
    const handles = new DataView(info.buffer);
    this.process = Number(handles.getBigUint64(0, true));
    const thread = Number(handles.getBigUint64(8, true));
    this.pid = handles.getUint32(16, true);
    this.tree = guardTree(this.pid, options.what);
    k.ResumeThread(thread);
    k.CloseHandle(thread);
    open.add(this);
    schedule(8);
  }

  /** Something was typed or printed a moment ago, or it is ending: worth looking at often. */
  active(now: number): boolean {
    return now - this.lastData < 1000 || now - this.lastWrite < 1000 || this.queue.length > 0 || this.exitedAt !== undefined || this.closeBy !== undefined;
  }

  write(text: string): void {
    if (this.finished || this.exitedAt !== undefined || !text) return;
    const bytes = Buffer.from(text, "utf8");
    for (let at = 0; at < bytes.length; at += 4096) this.queue.push(bytes.subarray(at, at + 4096));
    this.pump();
    schedule(8);
  }

  /** Forgets what was typed and has not reached the program yet. */
  dropInput(): void {
    this.queue = [];
  }

  private pump(): void {
    const k = load();
    const written = new Uint32Array(1);
    while (this.queue.length) {
      const chunk = this.queue[0]!;
      const ok = k.WriteFile(this.input, ptr(chunk), chunk.length, ptr(written), null);
      if (!ok || !written[0]) return; // full: the next look tries again
      this.lastWrite = Date.now();
      if (written[0] < chunk.length) this.queue[0] = chunk.subarray(written[0]);
      else this.queue.shift();
    }
  }

  /** Takes what the program printed since the last look. */
  private read(): void {
    const k = load();
    const available = new Uint32Array(1);
    const got = new Uint32Array(1);
    for (let total = 0; total < 512 * 1024 && !this.options.busy?.(); ) {
      if (!k.PeekNamedPipe(this.output, null, 0, null, ptr(available), null)) {
        this.broken = true;
        return;
      }
      if (!available[0]) return;
      const buffer = new Uint8Array(Math.min(available[0], 64 * 1024));
      if (!k.ReadFile(this.output, ptr(buffer), buffer.length, ptr(got), null) || !got[0]) {
        this.broken = true;
        return;
      }
      total += got[0];
      this.lastData = Date.now();
      this.options.onData(buffer.subarray(0, got[0]));
    }
  }

  /** One look: type what waits, take what was printed, and see whether the program is still there. */
  tick(): void {
    if (this.finished) return;
    const k = load();
    const now = Date.now();
    this.pump();
    this.read();
    if (this.exitedAt === undefined && k.WaitForSingleObject(this.process, 0) === 0) {
      const code = new Uint32Array(1);
      if (k.GetExitCodeProcess(this.process, ptr(code))) this.exitCode = code[0]! | 0;
      this.exitedAt = now;
    }
    if (this.exitedAt === undefined && this.closeBy !== undefined && now > this.closeBy) this.tree.kill();
    if (this.exitedAt === undefined) return;
    // The program ended. Let its last output through, end what it left behind, close the console
    // (which sends what it still held back), and take that too.
    if (this.consoleClosedAt === undefined && (now - Math.max(this.lastData, this.exitedAt) > 60 || now - this.exitedAt > 1500)) {
      this.tree.kill();
      this.closeConsole();
    } else if (this.consoleClosedAt !== undefined && (this.broken || now - this.consoleClosedAt > 500)) this.finish();
  }

  private closeConsole(): void {
    if (this.consoleClosedAt !== undefined) return;
    this.consoleClosedAt = Date.now();
    load().ClosePseudoConsole(this.console);
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    open.delete(this);
    this.tree.kill(); // what the program left running, when the terminal was closed gently
    const k = load();
    for (const handle of [this.output, this.input, this.process]) k.CloseHandle(handle);
    this.options.onExit(this.exitCode);
  }

  resize(cols: number, rows: number): void {
    if (!this.finished && this.consoleClosedAt === undefined) load().ResizePseudoConsole(this.console, coord(cols, rows));
  }

  freeze(on: boolean): boolean {
    return !this.finished && this.tree.freeze(on);
  }

  /**
   * Closes the terminal. Gently, the programs in it are told as when a person closes the window
   * and get two seconds to end; with `force` they are ended at once. Older Windows would make the
   * daemon wait for them, so there it is always at once.
   */
  close(force = false): void {
    if (this.finished || this.exitedAt !== undefined) return;
    this.queue = [];
    if (force || WINDOWS_BUILD < CLOSE_RETURNS_AT_ONCE) this.tree.kill();
    else {
      this.closeBy = Date.now() + 2000;
      this.closeConsole();
    }
    schedule(8);
  }

  /** Ends everything now, without waiting for last words: the daemon is going away. */
  destroy(): void {
    if (this.finished) return;
    this.finished = true;
    open.delete(this);
    this.tree.kill();
    const k = load();
    // The reading end first: a console with nobody to write to does not wait for anyone.
    k.CloseHandle(this.output);
    if (this.consoleClosedAt === undefined) k.ClosePseudoConsole(this.console);
    k.CloseHandle(this.input);
    k.CloseHandle(this.process);
    if (!open.size) schedule(0);
  }
}

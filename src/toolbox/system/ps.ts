// How the system tools reach Windows: one or more hidden PowerShell processes that stay open and
// answer one JSON line per question, and plain runs of command-line programs (winget, docker, wsl).
//
// Starting PowerShell costs half a second or more, a question to one that is open a few
// milliseconds. What a caller typed always travels as data next to the script, never inside it.
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { guard, guardTree, release } from "../../procguard";
import { processStartTime } from "../../procs";
import { ToolError } from "../outputs";
import { programName, which } from "../../files";

/** Reads {i, s, a} lines (a number, a script, its input) and answers {i, r} or {i, e}. Input is plain ASCII, so the console's code page does not matter. */
const LOOP = `
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $WarningPreference='SilentlyContinue'
$o=New-Object IO.StreamWriter([Console]::OpenStandardOutput(),(New-Object Text.UTF8Encoding($false))); $o.AutoFlush=$true
$blocks=@{}
function ms($d){ if($d){ [int64](([datetime]$d).ToUniversalTime()-[datetime]'1970-01-01').TotalMilliseconds } }
while($null -ne ($l=[Console]::In.ReadLine())){
  $q=$l|ConvertFrom-Json
  try{
    if(-not $blocks.ContainsKey($q.s)){ $blocks[$q.s]=[scriptblock]::Create($q.s) }
    $r=& $blocks[$q.s] $q.a
    $o.WriteLine((ConvertTo-Json @{i=$q.i;r=$r} -Depth 7 -Compress))
  }catch{ $o.WriteLine((ConvertTo-Json @{i=$q.i;e=[string]$_.Exception.Message;h=$_.Exception.HResult} -Compress)) }
}`;

const ascii = (text: string) => text.replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** PowerShell answered with an error of its own; the message is Windows' words. */
export class PsError extends Error {
  constructor(message: string, readonly hresult?: number) {
    super(message);
  }
  /** Windows refused because the daemon does not run as administrator. */
  get denied(): boolean {
    return this.hresult === -2147024891 || /access(?: to .*)? is denied|access denied|requires elevation|administrator|cannot open .* service/i.test(this.message);
  }
}

/** PowerShell writes "nothing" as {} wherever a script gave none; no script here answers with an empty object on purpose. */
const noEmpty = (_key: string, value: unknown) => (value && typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length ? null : value);

interface Helper {
  child: ReturnType<typeof spawnHelper>;
  busy: boolean;
  dead: boolean;
  waiting?: { id: number; done(value: unknown): void; fail(err: Error): void };
  idle?: ReturnType<typeof setTimeout>;
}

function spawnHelper() {
  return Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(LOOP, "utf16le").toString("base64")], { stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true });
}

const MAX_HELPERS = 3;
const IDLE_MS = 5 * 60_000;

/** The open PowerShell processes: up to three, so one slow question does not hold up the others; each ends after five idle minutes. */
export class Shell {
  private helpers: Helper[] = [];
  private queue: Array<() => void> = [];
  private seq = 0;
  private closed = false;

  private start(): Helper {
    const child = spawnHelper();
    guard(child.pid, "system tools helper");
    const helper: Helper = { child, busy: false, dead: false };
    this.helpers.push(helper);
    void this.read(helper);
    return helper;
  }

  private async read(helper: Helper): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    try {
      for await (const chunk of helper.child.stdout as unknown as AsyncIterable<Uint8Array>) {
        rest += decoder.decode(chunk, { stream: true });
        for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
          const text = rest.slice(0, end).trim();
          rest = rest.slice(end + 1);
          let answer: { i?: number; r?: unknown; e?: string; h?: number };
          try {
            answer = JSON.parse(text, noEmpty);
          } catch {
            continue; // something a script printed on its own
          }
          const waiting = helper.waiting;
          if (!waiting || waiting.id !== answer.i) continue;
          helper.waiting = undefined;
          if (answer.e !== undefined) waiting.fail(new PsError(answer.e.trim(), answer.h));
          else waiting.done(answer.r);
        }
      }
    } catch {
      // the pipe closed
    }
    this.drop(helper, new Error("The PowerShell helper ended unexpectedly; the next call starts a new one."));
  }

  private drop(helper: Helper, why: Error): void {
    if (helper.dead) return;
    helper.dead = true;
    clearTimeout(helper.idle);
    this.helpers = this.helpers.filter((other) => other !== helper);
    helper.waiting?.fail(why);
    helper.waiting = undefined;
    try {
      helper.child.kill();
    } catch {
      // already gone
    }
    release(helper.child.pid);
    this.queue.shift()?.();
  }

  private async take(): Promise<Helper> {
    for (;;) {
      if (this.closed) throw new Error("The system tools are shutting down.");
      // One that ended since its last answer may not have closed its pipe yet; it must not get the question.
      for (const helper of this.helpers.filter((entry) => !entry.busy && processStartTime(entry.child.pid) === null)) this.drop(helper, new Error("ended"));
      const free = this.helpers.find((helper) => !helper.busy && !helper.dead) ?? (this.helpers.length < MAX_HELPERS ? this.start() : undefined);
      if (free) {
        free.busy = true;
        clearTimeout(free.idle);
        return free;
      }
      await new Promise<void>((done) => this.queue.push(done));
    }
  }

  /**
   * Runs a script with `args` as its first parameter (`param($a)`) and gives back what it returned.
   * A helper that does not answer in time is ended, script and all, and replaced on the next call.
   */
  async run<T = unknown>(script: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (process.platform !== "win32") throw new ToolError("This tool needs Windows.");
    const helper = await this.take();
    const id = ++this.seq;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((done, fail) => {
        helper.waiting = { id, done: done as (value: unknown) => void, fail };
        timer = setTimeout(() => this.drop(helper, new ToolError(`Windows did not answer within ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
        const stdin = helper.child.stdin as unknown as { write(text: string): void; flush(): void };
        try {
          stdin.write(`${ascii(JSON.stringify({ i: id, s: script, a: args }))}\n`);
          stdin.flush();
        } catch (err) {
          this.drop(helper, err as Error);
        }
      });
    } finally {
      clearTimeout(timer);
      helper.busy = false;
      if (!helper.dead) {
        helper.idle = setTimeout(() => this.drop(helper, new Error("idle")), IDLE_MS);
        (helper.idle as { unref?(): void }).unref?.();
      }
      this.queue.shift()?.();
    }
  }

  get size(): number {
    return this.helpers.length;
  }

  /** For tests: the process ids of the open helpers. */
  get pids(): number[] {
    return this.helpers.map((helper) => helper.child.pid);
  }

  close(): void {
    this.closed = true;
    for (const helper of [...this.helpers]) this.drop(helper, new Error("The system tools are shutting down."));
    for (const waiting of this.queue.splice(0)) waiting();
  }
}

/** PowerShell gives one item bare and none as null; the tools always want a list. */
export const list = <T>(value: T | T[] | null | undefined): T[] => (value === null || value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** wsl.exe answers in UTF-16 without saying so; everything else here is UTF-8. */
export function decode(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes);
  if (buffer.length >= 2) {
    const sample = buffer.subarray(0, Math.min(buffer.length, 200));
    let zeros = 0;
    for (let index = 1; index < sample.length; index += 2) if (sample[index] === 0) zeros++;
    if ((buffer[0] === 0xff && buffer[1] === 0xfe) || zeros > sample.length / 4) return buffer.toString("utf16le").replace(/^\ufeff/, "");
  }
  return buffer.toString("utf8").replace(/^\ufeff/, "");
}

export interface CliResult {
  /** Null when it could not be started at all, or was ended. */
  code: number | null;
  out: string;
  err: string;
  timedOut: boolean;
}

/** Runs a program without a shell in between, ended with everything it started when it takes too long. */
export async function cli(command: string[], options: { timeoutMs?: number; cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<CliResult> {
  let child: ReturnType<typeof Bun.spawn>;
  // A program's name longer than any file can have would end Bun itself, past catching (programName).
  if (!programName(command[0])) return { code: null, out: "", err: "That program's name is too long.", timedOut: false };
  try {
    child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, cwd: options.cwd, env: { ...process.env, ...options.env } });
  } catch (err) {
    return { code: null, out: "", err: (err as Error).message, timedOut: false };
  }
  const tree = guardTree(child.pid, command[0]!);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    tree.kill();
  }, options.timeoutMs ?? 30_000);
  const stop = () => tree.kill();
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener("abort", stop, { once: true });
  const read = async (stream: unknown) => decode(new Uint8Array(await new Response(stream as ReadableStream).arrayBuffer())).replace(/\r\n/g, "\n");
  try {
    const [out, err, code] = await Promise.all([read(child.stdout), read(child.stderr), child.exited]);
    return { code, out, err, timedOut };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    // Closes the tree's job handle; the program has ended, so there is nothing left to end but strays.
    tree.kill();
  }
}

/** Where a Store program's link leads, since Bun cannot start the link itself; any other path as it is. */
export function realProgram(path: string): string {
  if (!/\\Microsoft\\WindowsApps\\[^\\]+$/i.test(path)) return path;
  try {
    return readlinkSync(path);
  } catch {
    return path;
  }
}

const found = new Map<string, { path: string | null; at: number }>();
/** Where a program is, or null; asked again after a minute, since a tool may be installed meanwhile. */
export function program(name: string, places: string[] = []): string | null {
  const known = found.get(name);
  if (known && Date.now() - known.at < 60_000) return known.path;
  // The Store's programs (winget) are links that seem not to exist when followed, so the link itself is looked at.
  const alias = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", `${name}.exe`);
  const at = which(name) ?? [...places, alias].find((place) => lstatSync(place, { throwIfNoEntry: false })) ?? null;
  const path = at && realProgram(at);
  found.set(name, { path, at: Date.now() });
  return path;
}

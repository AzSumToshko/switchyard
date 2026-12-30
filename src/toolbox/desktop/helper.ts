// The helper process: C# compiled by PowerShell on first use, kept running, spoken to in JSON lines.
// It is started by the first call that needs it, started again when it dies, and ends with the daemon.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guard, release } from "../../procguard";
import { TOOLS_DIR } from "../outputs";
import { BackendError, type Acted, type AppEntry, type Borrowed, type BorrowStep, type Box, type CursorLook, type DesktopBackend, type Doing, type Manage, type OcrLine, type Point, type Screen, type Shot, type Tree, type UserState, type WindowInfo } from "./protocol";
import boot from "./helper/boot.ps1.txt";
import core from "./helper/core.cs.txt";
import door from "./helper/door.cs.txt";
import input from "./helper/input.cs.txt";
import overlay from "./helper/overlay.cs.txt";
import see from "./helper/see.cs.txt";
import uia from "./helper/uia.cs.txt";
import windows from "./helper/windows.cs.txt";
import { copyFileSync, existsSync, rmSync } from "../../files";

const SOURCES: Record<string, string> = { core, door, input, overlay, see, uia, windows };

export interface HelperOptions {
  /** Draw the agents' cursors. */
  overlay: boolean;
  /** Register Ctrl+Alt+Shift+Esc as the stop hotkey. */
  hotkey: boolean;
  /** Allow taking the real pointer and keyboard at all. */
  borrow: boolean;
  log(message: string): void;
  /** The user pressed the stop hotkey. The helper has already stopped. */
  onHotkey(): void;
}

/** Where the compiled helper is kept: one folder per version of its source. */
export function helperDir(): string {
  const hash = createHash("sha256").update(boot + Object.entries(SOURCES).flat().join("\0")).digest("hex").slice(0, 16);
  return join(TOOLS_DIR, "desktop", hash);
}

function writeSources(dir: string): void {
  const home = join(TOOLS_DIR, "desktop");
  mkdirSync(dir, { recursive: true });
  // The clean-up of old outputs goes by age, and this folder is in use for as long as Switchyard is.
  utimesSync(home, new Date(), new Date());
  for (const old of readdirSync(home)) {
    if (!/^[0-9a-f]{16}$/.test(old) || join(home, old) === dir) continue;
    try {
      rmSync(join(home, old), { recursive: true, force: true });
    } catch {
      // another daemon still runs that version
    }
  }
  if (existsSync(join(dir, "helper.dll"))) return;
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(dir, `${name}.cs`), text);
}

/** Lays the helper out in a folder for another desktop to run: its source, and what is compiled already, which saves that desktop the time. */
export function layHelper(dir: string): void {
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(dir, `${name}.cs`), text);
  writeFileSync(join(dir, "boot.ps1"), boot);
  for (const name of ["Interop.UIA.dll", "helper.dll"]) if (existsSync(join(helperDir(), "helper.dll"))) copyFileSync(join(helperDir(), name), join(dir, name));
}

type Pending = { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

/** A running helper, however it is reached: the pipes of a process here, or a socket into a sandbox. */
export interface Link {
  /** The helper's process, when it is one of this computer's. */
  pid?: number;
  write(line: string): void;
  end(): void;
}

export interface LinkEvents {
  /** One line the helper wrote. */
  line(text: string): void;
  /** It is over, and why, as far as that is known. Said once. */
  ended(why: string): void;
}

/** Starts or reaches a helper. What it throws as a BackendError is told to the agent as it is. */
export type Connect = (events: LinkEvents) => Promise<Link>;

export class HelperBackend implements DesktopBackend {
  readonly shared: boolean;
  private readonly connect: Connect;
  private running: Promise<Link> | undefined;
  private waiting = new Map<number, Pending>();
  private seq = 0;
  private closed = false;
  private frozen = false;
  /** When it last died soon after its start, so a helper that cannot run is not started over and over. */
  private failed: { at: number; why: string } | undefined;

  private readonly options: Pick<HelperOptions, "log" | "onHotkey">;

  constructor(options: HelperOptions);
  /** With `elsewhere` it is the desktop at the other end of that link, which nobody else uses; without, the user's own. */
  constructor(options: Pick<HelperOptions, "log" | "onHotkey">, elsewhere: Connect);
  constructor(options: Pick<HelperOptions, "log" | "onHotkey">, elsewhere?: Connect) {
    this.options = options;
    this.shared = !elsewhere;
    this.connect = elsewhere ?? ((events) => startHere(options as HelperOptions, events));
  }

  /** The helper's process id while it runs; for tests and the app. */
  pid: number | undefined;

  private start(): Promise<Link> {
    if (this.closed) return Promise.reject(new BackendError("The desktop tools have stopped."));
    if (this.running) return this.running;
    if (this.shared && process.platform !== "win32") return Promise.reject(new BackendError("The desktop can only be driven on Windows."));
    if (this.failed && Date.now() - this.failed.at < 5000) return Promise.reject(new BackendError(`The desktop helper did not start: ${this.failed.why}`));
    const started = this.open();
    this.running = started;
    started.catch(() => {
      if (this.running === started) this.running = undefined;
    });
    return started;
  }

  private open(): Promise<Link> {
    let link: Link | undefined;
    let ready = false;
    let up = false;
    let over = false;
    let why = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<Link>((resolve, reject) => {
      const begin = () => {
        if (!link || !ready || up || over) return;
        up = true;
        clearTimeout(timer);
        this.pid = link.pid;
        this.failed = undefined;
        if (this.closed) return link.end();
        if (this.frozen) link.write(`${JSON.stringify({ op: "freeze" })}\n`);
        resolve(link);
      };
      const line = (text: string) => {
        let message: any;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (message.event === "ready") {
          ready = true;
          begin();
        } else if (message.event === "failed") why = String(message.text);
        else if (message.event === "log") this.options.log(`desktop: ${message.text}`);
        else if (message.event === "hotkey") {
          this.frozen = true;
          this.options.onHotkey();
        } else if (typeof message.id === "number") this.settle(message);
      };
      const ended = (reason: string) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.pid = undefined;
        this.running = undefined;
        if (!up) {
          this.failed = { at: Date.now(), why: why || reason };
          this.options.log(`desktop: the helper did not start: ${this.failed.why}`);
          reject(new BackendError(`The desktop helper did not start: ${this.failed.why}`));
        } else if (!this.closed) this.options.log(`desktop: the helper ended (${reason}); the next call starts it again`);
        for (const [id, entry] of this.waiting) {
          clearTimeout(entry.timer);
          this.waiting.delete(id);
          entry.reject(new BackendError("The desktop helper ended in the middle of this. Look at the window and try again."));
        }
      };
      this.connect({ line, ended }).then((made) => {
        link = made;
        if (over) return;
        // Compiling takes a few seconds the first time; a minute means it is stuck.
        timer = setTimeout(() => {
          why = "it took more than a minute";
          made.end();
        }, 60_000);
        begin();
      }, (err) => (err instanceof BackendError ? reject(err) : ended((err as Error).message)));
    });
  }

  private settle(message: { id: number; ok: boolean; result?: unknown; error?: string; kind?: string; at?: string }): void {
    const entry = this.waiting.get(message.id);
    if (!entry) return;
    this.waiting.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) return entry.resolve(message.result);
    if (message.kind) this.options.log(`desktop: ${message.kind}: ${message.error} ${String(message.at ?? "").trim().split("\n")[0]}`);
    entry.reject(new BackendError(message.error ?? "failed"));
  }

  private async call<T>(op: string, args: Record<string, unknown> = {}, ms = 15_000): Promise<T> {
    const running = await this.start();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new BackendError("hung"));
      }, ms);
      this.waiting.set(id, { resolve, reject, timer });
      try {
        running.write(`${JSON.stringify({ id, op, ...args })}\n`);
      } catch {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(new BackendError("The desktop helper is not answering. Try again."));
      }
    });
  }

  /** For what is only worth doing when the helper runs already: hiding a cursor starts nothing. */
  private async ifRunning(op: string, args: Record<string, unknown> = {}): Promise<void> {
    if (this.running && !this.closed) await this.call(op, args, 5000).catch(() => {});
  }

  screens = () => this.call<Screen[]>("screens");
  windows = () => this.call<WindowInfo[]>("windows");
  user = () => this.call<UserState>("user");
  snapshot = (window: number, options: { root?: string; max?: number; ms?: number } = {}) => this.call<Tree>("snapshot", { window, ...options }, (options.ms ?? 5000) + 15_000);
  act = (window: number, element: string, doing: Doing, options = {}) => this.call<Acted>("act", { window, element, do: doing, ...options });
  text = (window: number, text: string, options = {}) => this.call<Acted>("text", { window, text, ...options }, 60_000);
  keys = (window: number, chords: number[][], options = {}) => this.call<Acted>("keys", { window, chords: chords.map((vks) => ({ vks })), ...options }, 30_000);
  wheel = (window: number, at: Point, delta: number, options = {}) => this.call<Acted>("wheel", { window, at, delta, ...options });
  closeMenus = async (window: number) => void (await this.call("closemenus", { window }));
  borrow = (window: number, steps: BorrowStep[], options: { key: string; idleMs: number }) => this.call<Borrowed>("borrow", { window, steps, key: options.key, idle: options.idleMs }, 30_000);
  manage = (window: number, what: Manage, options: { idleMs: number }) => this.call<{ gone?: boolean; window?: WindowInfo }>("manage", { window, ...what, idle: options.idleMs });
  apps = () => this.call<AppEntry[]>("apps", {}, 25_000);
  launch = ({ timeoutMs, ...what }: Parameters<DesktopBackend["launch"]>[0]) => this.call<Awaited<ReturnType<DesktopBackend["launch"]>>>("launch", { ...what, timeout: timeoutMs }, timeoutMs + 15_000);
  screenshot = (what: { window?: number; region?: Box; path: string; marks?: { label: string; box: Box }[]; inline?: number }) => this.call<Shot>("screenshot", what, 30_000);
  ocr = (what: { window?: number; region?: Box; language?: string }) => this.call<{ lines: OcrLine[]; blank: boolean; origin: Point; size: Point }>("ocr", what, 45_000);
  async cursor(look: CursorLook, at: Point, options: { window?: number; ripple?: boolean; text?: string } = {}): Promise<void> {
    // A cursor that cannot be drawn is no reason not to act.
    await this.call("cursor", { ...look, x: Math.round(at[0]), y: Math.round(at[1]), ...options }, 3000).catch(() => {});
  }
  bubble = (key: string, text: string | undefined) => this.ifRunning("bubble", { key, text });
  hideCursor = (key: string, remove = false) => this.ifRunning("hide", { key, remove });
  stop = (key?: string) => this.ifRunning("stop", { key });
  async freeze(on: boolean): Promise<void> {
    this.frozen = on;
    await this.ifRunning(on ? "freeze" : "resume");
  }

  close(): void {
    this.closed = true;
    void this.running?.then((running) => running.end()).catch(() => {});
  }
}

/** Starts the helper as a hidden process on the user's desktop, spoken to through its pipes. */
async function startHere(options: HelperOptions, events: LinkEvents): Promise<Link> {
  const dir = helperDir();
  writeSources(dir);
  const flag = (on: boolean) => (on ? "1" : "0");
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", boot], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, cwd: dir,
    env: { ...process.env, SY_LISTEN: "", SY_DIR: dir, SY_OVERLAY: flag(options.overlay), SY_HOTKEY: flag(options.hotkey), SY_BORROW: flag(options.borrow) },
  });
  guard(child.pid, "desktop helper");
  let said = "";
  void readLines(child.stdout, events.line).catch(() => {});
  void new Response(child.stderr).text().then((text) => (said = text.trim().split("\n")[0] ?? "")).catch(() => {});
  void child.exited.then(async (code) => {
    release(child.pid);
    await Bun.sleep(20);
    events.ended(said || `it ended with code ${code}`);
  });
  return {
    pid: child.pid,
    write: (line) => {
      child.stdin.write(line);
      child.stdin.flush();
    },
    end: () => child.kill(),
  };
}

/** Takes text in pieces and gives it on line by line. */
export function lineReader(onLine: (line: string) => void): (chunk: Uint8Array) => void {
  const decoder = new TextDecoder();
  // Pieces are joined only when a line ends: a snapshot arrives in many.
  let parts: string[] = [];
  return (chunk) => {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    for (let i = 0; i < lines.length - 1; i++) {
      parts.push(lines[i]!);
      const line = parts.join("").trim();
      parts = [];
      if (line) onLine(line);
    }
    if (lines.at(-1)) parts.push(lines.at(-1)!);
  };
}

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const take = lineReader(onLine);
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) take(chunk);
}

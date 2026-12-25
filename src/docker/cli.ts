// The docker command, for what the engine has no question for: compose, builds, and Docker
// Desktop itself. Always a list of arguments, never a line for a shell.
import { join } from "node:path";
import { guardTree } from "../procguard";
import { program } from "../toolbox/system/ps";
import { DockerError, sentence } from "./engine";

const PROGRAMS = process.env.ProgramFiles ?? "C:\\Program Files";
export const DESKTOP_DIR = join(PROGRAMS, "Docker", "Docker");

export function dockerProgram(): string | null {
  return program("docker", [join(DESKTOP_DIR, "resources", "bin", "docker.exe")]);
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Written to its input, which is then closed. */
  input?: string;
  /** Every line it prints, of both streams, without colours, as it prints it. */
  onLine?(line: string, err: boolean): void;
}
export interface RunResult { code: number; out: string; err: string }

const KEEP = 4 * 1024 * 1024;
const COLOURS = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const plain = (text: string): string => text.replace(COLOURS, "");

/** Runs a program and gives back what it printed. Ends it, and what it started, when `signal` says so. */
export async function run(command: string[], options: RunOptions = {}): Promise<RunResult> {
  options.signal?.throwIfAborted();
  const child = Bun.spawn(command, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdin: options.input === undefined ? "ignore" : new TextEncoder().encode(options.input), stdout: "pipe", stderr: "pipe", windowsHide: true });
  // docker starts its plugins (compose, buildx) as programs of their own: they are ended with it.
  const tree = guardTree(child.pid, "docker");
  let ended: "stopped" | "late" | undefined;
  const end = (why: "stopped" | "late") => { ended ??= why; tree.kill(); };
  const stop = () => end("stopped");
  options.signal?.addEventListener("abort", stop, { once: true });
  const late = options.timeoutMs ? setTimeout(() => end("late"), options.timeoutMs) : undefined;
  const read = async (stream: ReadableStream<Uint8Array>, err: boolean): Promise<string> => {
    const decoder = new TextDecoder();
    let all = "";
    let rest = "";
    for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
      const text = decoder.decode(part, { stream: true });
      if (all.length < KEEP) all += text;
      if (!options.onLine) continue;
      // A line drawn over itself (a progress bar) counts as a new one each time.
      const rows = (rest + text).split(/\r?\n|\r/);
      rest = rows.pop()!;
      for (const row of rows) { const line = plain(row).trimEnd(); if (line) options.onLine(line, err); }
    }
    const last = plain(rest).trimEnd();
    if (last) options.onLine?.(last, err);
    return all;
  };
  try {
    const [out, err, code] = await Promise.all([read(child.stdout, false), read(child.stderr, true), child.exited]);
    if (ended === "stopped") throw new DockerError("Stopped.", 499);
    if (ended === "late") throw new DockerError(`It took longer than ${Math.round(options.timeoutMs! / 1000)} seconds and was ended.`, 504);
    return { code, out, err };
  } finally {
    clearTimeout(late);
    options.signal?.removeEventListener("abort", stop);
    tree.kill();
  }
}

/** Runs docker. `context` is the engine to ask; an answer other than success is an error with docker's own last words. */
export async function docker(context: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const path = dockerProgram();
  if (!path) throw new DockerError("The docker command is not on this computer.", 503);
  const result = await run([path, ...(context && context !== "default" ? ["--context", context] : []), ...args], options);
  if (result.code !== 0) throw new DockerError(lastWords(result) || `docker ${args[0]} ended with code ${result.code}.`);
  return result;
}

/** What a failed command had to say: its last lines, without the noise before them. */
export function lastWords(result: RunResult, lines = 3): string {
  const rows = plain(result.err || result.out).split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
  const error = rows.filter((row) => /error|failed|denied|not found|invalid|no such|cannot/i.test(row));
  return sentence((error.length ? error : rows).slice(-lines).join(" ").slice(0, 700));
}

// Runs a project's check command (tests, build, lint) after a task and keeps the end of its output.
import { guard, release } from "./procguard";

const OUTPUT_TAIL_CHARS = 6000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface CheckResult {
  command: string;
  status: "running" | "passed" | "failed";
  exitCode?: number;
  /** The last part of the command's combined output. */
  output?: string;
  durationMs?: number;
  /** When it started, while it runs: what the task is waiting on, and for how long. */
  startedAt?: number;
}

/**
 * Runs `command` through the shell in `cwd`. Never throws: a command that cannot start is a failed
 * check. `signal` stops it early (the task was stopped); it then counts as failed, "stopped".
 */
export async function runCheck(command: string, cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<CheckResult> {
  const started = Date.now();
  const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", `"${command}"`] : ["sh", "-c", command];
  try {
    const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, windowsVerbatimArguments: true });
    guard(child.pid, `check: ${command}`);
    let ended: "" | "timeout" | "stopped" = "";
    // The shell's children do the real work, so the whole tree has to go.
    const end = (why: "timeout" | "stopped") => {
      if (ended) return;
      ended = why;
      if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill();
    };
    const timer = setTimeout(() => end("timeout"), timeoutMs);
    const onAbort = () => end("stopped");
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    release(child.pid);
    const combined = `${out}${err ? `\n${err}` : ""}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
    const tail = combined.slice(-OUTPUT_TAIL_CHARS);
    const why = ended as "" | "timeout" | "stopped";
    const output = why === "timeout" ? `${tail}\n(stopped after ${Math.round(timeoutMs / 60_000)} minutes)` : why === "stopped" ? `${tail}\n(stopped with the task)` : tail;
    return { command, status: exitCode === 0 && !why ? "passed" : "failed", exitCode, output, durationMs: Date.now() - started };
  } catch (err) {
    return { command, status: "failed", output: `The check could not be started: ${(err as Error).message}`, durationMs: Date.now() - started };
  }
}

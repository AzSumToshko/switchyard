// Runs a project's check command (tests, build, lint) after a task and keeps the end of its output.
const OUTPUT_TAIL_CHARS = 6000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface CheckResult {
  command: string;
  status: "running" | "passed" | "failed";
  exitCode?: number;
  /** The last part of the command's combined output. */
  output?: string;
  durationMs?: number;
}

/** Runs `command` through the shell in `cwd`. Never throws: a command that cannot start is a failed check. */
export async function runCheck(command: string, cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CheckResult> {
  const started = Date.now();
  const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", `"${command}"`] : ["sh", "-c", command];
  try {
    const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, windowsVerbatimArguments: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // The shell's children do the real work, so the whole tree has to go.
      if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill();
    }, timeoutMs);
    const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    const combined = `${out}${err ? `\n${err}` : ""}`.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
    const output = timedOut ? `${combined.slice(-OUTPUT_TAIL_CHARS)}\n(stopped after ${Math.round(timeoutMs / 60_000)} minutes)` : combined.slice(-OUTPUT_TAIL_CHARS);
    return { command, status: exitCode === 0 && !timedOut ? "passed" : "failed", exitCode, output, durationMs: Date.now() - started };
  } catch (err) {
    return { command, status: "failed", output: `The check could not be started: ${(err as Error).message}`, durationMs: Date.now() - started };
  }
}

// The command Claude Code, Codex and Cursor run at their hook points: "switchyard hook <tool> [event]".
//
// It reads the hook's JSON from stdin, hands it to the daemon (src/coord.ts decides what to say),
// and prints the daemon's answer for the tool to read. It runs before every file edit, so it has to
// be quick and must never be in the way: it imports almost nothing, never starts the daemon, gives
// the daemon a fraction of a second, and when anything goes wrong (no daemon, a slow one, bad
// input) it prints nothing and exits 0, which every tool takes as "go ahead".
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The whole hook, start to finish, stays inside this many milliseconds (the process's own start comes on top). */
const BUDGET_MS = 220;
/** How long to wait for the tool to finish writing its JSON. It writes it at once and closes the pipe. */
const STDIN_MS = 120;

async function readInput(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => (timer = setTimeout(() => resolve(""), STDIN_MS)));
  try {
    return await Promise.race([Bun.stdin.text(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one hook. Never throws; resolves once the answer (if any) is written. */
export async function runHook(tool: string, event?: string): Promise<void> {
  const started = performance.now();
  const budget = Number(process.env.SWITCHYARD_HOOK_MS) || BUDGET_MS;
  try {
    const text = await readInput();
    const input = text.trim() ? JSON.parse(text) : {};
    const name = event || (typeof input.hook_event_name === "string" ? input.hook_event_name : "");
    if (!name || !["claude", "codex", "cursor"].includes(tool)) return;
    const home = process.env.SWITCHYARD_HOME ?? join(homedir(), ".switchyard");
    const info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8")) as { port?: number; token?: string };
    if (!info.port || !info.token) return;
    const left = budget - (performance.now() - started);
    if (left < 15) return;
    const res = await fetch(`http://127.0.0.1:${info.port}/coord/hook`, {
      method: "POST",
      headers: { "x-switchyard-token": info.token, "content-type": "application/json" },
      body: JSON.stringify({ tool, event: name, input }),
      signal: AbortSignal.timeout(left),
    });
    if (!res.ok) return;
    const answer = (await res.json()) as { output?: unknown };
    if (answer?.output) await Bun.write(Bun.stdout, JSON.stringify(answer.output));
  } catch {
    // Fails open: no daemon, a slow one, or input it did not understand. The edit goes ahead untold.
  }
}

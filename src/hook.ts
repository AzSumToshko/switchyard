// The command Claude Code, Codex and Cursor run at their hook points: "switchyard hook <tool> [event]".
//
// It reads the hook's JSON from stdin, hands it to the daemon (src/coord.ts decides what to say),
// and prints the daemon's answer for the tool to read. It runs before every file edit, so it has to
// be quick and must never be in the way: it imports almost nothing, never starts the daemon, gives
// the daemon a fraction of a second, and when anything goes wrong (no daemon, a slow one, bad
// input) it prints nothing and exits 0, which every tool takes as "go ahead".
//
// Except for what the user forbade. When the daemon is running but does not answer in time (busy,
// or just restarting), a tool the user turned off in the tool permissions is still refused, and one
// they want to be asked about is still asked about: the hook applies the copy of those rules the
// daemon keeps beside daemon.json (src/hookpolicy.ts). Being slow never lets such a tool through,
// and neither does the tool's input coming late: then the hook waits longer, or refuses.
// Nor does being gone: when Switchyard was quit, daemon.json is deleted but the copy of the rules
// stays, and the hook applies it all the same (the kill switch, off, ask).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fallbackVerdict, readSnapshot, refusal, restricts } from "./hookpolicy";

/** The whole hook, start to finish, stays inside this many milliseconds (the process's own start comes on top). */
const BUDGET_MS = 220;
/** How long to wait for the tool to finish writing its JSON. It writes it at once and closes the pipe. */
const STDIN_MS = 120;

/**
 * Until when to wait for it before a tool is used, when the user has rules that could refuse it, in
 * milliseconds since this process started. A busy computer can be slower than STDIN_MS, and without
 * the input the hook cannot tell which tool it is. The tools end a hook after 5 s (hooksetup.ts) and
 * then let the call through, and the shell and this process's own start count towards those: so the
 * wait ends well before, and a refusal is always written in time.
 */
const LATE_STDIN_UNTIL_MS = 2500;
/** The points where a tool is about to be used, which the user's rules can refuse. */
const BEFORE_A_TOOL = new Set(["pretooluse", "beforeshellexecution"]);

/** The tool's input, or undefined when it has not come within `ms`. */
async function within(reading: Promise<string>, ms: number): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
  try {
    return await Promise.race([reading, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parsed input, or undefined when it is not a JSON object. */
function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Runs one hook. Never throws; resolves once the answer (if any) is written. */
export async function runHook(tool: string, event?: string): Promise<void> {
  const started = performance.now();
  const budget = Number(process.env.SWITCHYARD_HOOK_MS) || BUDGET_MS;
  /** What is said when the daemon, which is meant to be running, does not answer: only the rules the user set. */
  let unanswered: (() => Promise<void>) | undefined;
  try {
    const home = process.env.SWITCHYARD_HOME ?? join(homedir(), ".switchyard");
    const reading = process.stdin.isTTY ? Promise.resolve("") : Bun.stdin.text().catch(() => "");
    let text = await within(reading, STDIN_MS);
    let input = text?.trim() ? parse(text) : undefined;
    // Before a tool is used, a call the hook cannot read is not let through when the user has rules
    // that could refuse it (the kill switch, a tool turned off or asked about): wait longer for the
    // input, and refuse if it still does not come or cannot be read. Without such rules nothing is
    // in the way, as before.
    if (!input && event && BEFORE_A_TOOL.has(event.toLowerCase()) && ["claude", "codex", "cursor"].includes(tool)) {
      const snapshot = readSnapshot(home);
      if (snapshot && restricts(snapshot)) {
        if (text === undefined) text = await within(reading, Math.max(0, LATE_STDIN_UNTIL_MS - performance.now()));
        input = text?.trim() ? parse(text) : undefined;
        if (!input) {
          await Bun.write(Bun.stdout, JSON.stringify(refusal(tool, event, "Switchyard could not read which tool this is in time, so it was not used. Make exactly the same call again.")));
          return;
        }
      }
    }
    input ??= {};
    const name = event || (typeof input.hook_event_name === "string" ? input.hook_event_name : "");
    if (!name || !["claude", "codex", "cursor"].includes(tool)) return;
    const answerFromRules = (gone: boolean) => async () => {
      const snapshot = readSnapshot(home);
      const verdict = snapshot ? fallbackVerdict(tool, name, input, snapshot, gone) : undefined;
      if (verdict) await Bun.write(Bun.stdout, JSON.stringify(verdict));
    };
    // Switchyard quit (or never wrote its address): nobody can be asked, but what the user set still holds.
    unanswered = answerFromRules(true);
    let info: { port?: number; token?: string };
    try {
      info = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    } catch {
      return await unanswered();
    }
    if (!info?.port || !info.token) return await unanswered();
    unanswered = answerFromRules(false);
    const left = budget - (performance.now() - started);
    if (left < 15) return await unanswered();
    const res = await fetch(`http://127.0.0.1:${info.port}/coord/hook`, {
      method: "POST",
      headers: { "x-switchyard-token": info.token, "content-type": "application/json" },
      body: JSON.stringify({ tool, event: name, input }),
      signal: AbortSignal.timeout(left),
    });
    if (!res.ok) return await unanswered();
    const answer = (await res.json()) as { output?: unknown };
    if (answer?.output) await Bun.write(Bun.stdout, JSON.stringify(answer.output));
  } catch {
    // No daemon, a slow one, or input it did not understand: the edit goes ahead untold, unless the
    // user's own rules say otherwise.
    try {
      await unanswered?.();
    } catch {
      // nothing more to say
    }
  }
}

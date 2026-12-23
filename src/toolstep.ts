// What a task's log keeps about one step of an agent besides its title: which kind of step it is,
// what it was called with, what came back and when it ended. All of it is the agent's text, data to
// be shown and nothing else, and it is cut short: the log is read again every second while a task
// is looked at, and written to disk with the task. The full text is in the task's report.
import { outputOf } from "./report";
import type { LogEntry } from "./types";
import { commandOf } from "./waits";

const ARG_CHARS = 200;
const ARGS_CHARS = 1000;
const RESULT_CHARS = 1600;
/** How much of a long result is kept from its start; the rest is kept from its end, where a test run says how it went. */
const RESULT_HEAD = 400;
const ENDED = new Set(["completed", "failed"]);
const KIND = /^[a-z_]{1,20}$/;

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What a step was called with, as JSON. A command is not repeated here: the log has it as `detail`. */
function argsOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || !Object.keys(input).length || commandOf(input)) return undefined;
  try {
    return shorten(JSON.stringify(input, (_key, value) => (typeof value === "string" ? shorten(value, ARG_CHARS) : value)), ARGS_CHARS);
  } catch {
    return undefined;
  }
}

function resultOf(update: unknown): string | undefined {
  // A terminal the agent only pointed at has nothing to show here.
  const text = outputOf(update).text.replace(/^\(terminal [^)]*\)$/gm, "")
    // Colours a program wrote for a terminal, and the code fence some adapters put around the whole output.
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, "$1")
    .trimEnd();
  if (!text.trim()) return undefined;
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_HEAD)}\n…\n${text.slice(RESULT_HEAD - RESULT_CHARS)}` : text;
}

/** What an update about a step adds to its log entry. `entry` is what the log has so far; only new facts are returned. */
export function stepFacts(update: any, entry: Partial<LogEntry> = {}, now = Date.now()): Partial<LogEntry> {
  const facts: Partial<LogEntry> = {};
  if (typeof update.kind === "string" && KIND.test(update.kind)) facts.kind = update.kind;
  const args = entry.args ? undefined : argsOf(update.rawInput);
  if (args) facts.args = args;
  if (ENDED.has(update.status)) {
    const result = resultOf(update);
    if (result) facts.result = result;
    // A step that is reported as ended twice ended the first time.
    if (!entry.endedAt) facts.endedAt = now;
  }
  return facts;
}

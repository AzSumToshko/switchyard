// What an agent is waiting on right now: the commands, checks and tool calls it started that have
// not come back yet. A long test run looks the same as a stuck agent from the outside; naming the
// command, and how long it has been running, tells the two apart.
import { redact, redactCut } from "./reportkit";
import type { Task } from "./types";

export type WaitKind = "test" | "build" | "lint" | "typecheck" | "install" | "command" | "web" | "tool" | "wait" | "check";

export interface Wait {
  /** The tool call's own id, so the same wait keeps its place from one look to the next. */
  id: string;
  kind: WaitKind;
  /** A few words: "bun test", "Fetch example.com", "Waiting for task tm1". */
  label: string;
  /** The whole command, when there is one. */
  detail?: string;
  /** When it started, ms since the epoch. */
  since: number;
  /** Left running in the background: the agent's turn goes on (or has ended) without it. */
  background?: boolean;
}

/** An agent rarely waits on more than a few things at once; past this the list is cut. */
export const MAX_WAITS = 6;
const DETAIL_CHARS = 2000;
const LABEL_CHARS = 60;

const RULES: [WaitKind, RegExp][] = [
  ["install", /\b(?:(?:npm|pnpm|bun|yarn)\s+(?:install|i|ci|add)\b|yarn\s*$|pip3?\s+install|uv\s+(?:sync|pip\s+install)|poetry\s+install|cargo\s+install|go\s+mod\s+download|winget\s+install|choco\s+install|bundle\s+install|composer\s+install|dotnet\s+restore)/i],
  ["test", /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?|bunx?\s+test|pytest|py\.test|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|nextest)|go\s+test|jest|vitest|mocha|playwright\s+test|dotnet\s+test|phpunit|rspec|ctest|gradlew?(?:\.bat)?\b[^|;&]*\b(?:test|check|connectedAndroidTest)\b|mvnw?\b[^|;&]*\b(?:test|verify)\b|deno\s+test|swift\s+test|mix\s+test|tox)\b/i],
  ["typecheck", /\b(?:tsc|vue-tsc|mypy|pyright|cargo\s+check|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|check-types|tsc)|flow\s+check)\b/i],
  ["lint", /\b(?:eslint|biome\s+(?:lint|check|ci)|ruff|flake8|pylint|cargo\s+clippy|clippy|prettier\s+[^|;&]*--check|stylelint|golangci-lint|rubocop|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|format:check))\b/i],
  ["build", /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|bun\s+build|cargo\s+(?:build|tauri\s+build)|tauri\s+build|go\s+build|dotnet\s+(?:build|publish)|msbuild|make|cmake\s+--build|ninja|vite\s+build|next\s+build|webpack|rollup|esbuild|gradlew?(?:\.bat)?\b[^|;&]*\b(?:assemble\w*|build|bundle\w*)\b|mvnw?\b[^|;&]*\b(?:package|install|compile)\b|docker\s+build|xcodebuild)\b/i],
  ["web", /^\s*(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i],
];

/** What kind of command this is, judged by its text. */
export function classifyCommand(command: string): WaitKind {
  for (const [kind, rule] of RULES) if (rule.test(command)) return kind;
  return "command";
}

// A wait is shown on the map, in GET /live and on the phone, so what it says of a command, an
// address or a description has its secrets taken out (src/reportkit.ts), before it is cut short
// while they are still whole: a background `curl -H "Authorization: ..."` or a fetched ?key=.
const oneLine = (text: unknown, max: number) => redact(String(text ?? "").slice(0, 4000)).replace(/\s+/g, " ").trim().slice(0, max);
const ellipsis = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** A command as the hub's log keeps it, for the owner's own app: whole, but not endless. */
const cut = (text: string) => ellipsis(text, DETAIL_CHARS);
/** A command or address as a wait shows it. */
const shown = (text: string) => redactCut(text, DETAIL_CHARS, ellipsis);

/** A command as one short line: its first line, without a leading `cd somewhere &&`. */
function commandLabel(command: string): string {
  const clean = redact(command.slice(0, 4000));
  const first = clean.split("\n").find((line) => line.trim()) ?? clean;
  return oneLine(first.replace(/^\s*cd\s+("[^"]*"|\S+)\s*(?:&&|;)\s*/i, ""), LABEL_CHARS);
}

/** A wait from elsewhere (the toolbox's servers and terminals) as it may be shown: with its secrets taken out. */
export function shownWait(wait: Wait): Wait {
  return { ...wait, label: redact(wait.label), ...(wait.detail ? { detail: shown(wait.detail) } : {}) };
}

/** Tools that finish in a moment: never worth a place on the map. */
const INSTANT = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookRead", "Grep", "Glob", "LS", "TodoWrite", "TodoRead", "ToolSearch", "Skill", "EnterPlanMode", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
/** Tools whose work is drawn as an agent of its own (a sub-agent), not as a wait. */
const AGENTS = new Set(["Agent", "Task"]);

/**
 * A tool call from a Claude Code log as a wait, or undefined when it is not worth showing. The
 * command tools carry their command; Switchyard's own tools say which task they wait for.
 */
export function claudeWait(id: string, name: string, input: any, since: number, background = false): Wait | undefined {
  if (INSTANT.has(name) || AGENTS.has(name)) return undefined;
  const base = { id, since, ...(background ? { background: true } : {}) };
  const command = typeof input?.command === "string" ? input.command : undefined;
  if (command && /^(Bash|PowerShell|Shell|BashOutput)$/i.test(name)) {
    const kind = classifyCommand(command);
    return { ...base, kind, label: oneLine(input?.description, LABEL_CHARS) || commandLabel(command), detail: shown(command) };
  }
  if (name === "WebFetch" || name === "WebSearch") {
    const target = name === "WebFetch" ? hostOf(input?.url) : oneLine(input?.query, LABEL_CHARS - 7);
    return { ...base, kind: "web", label: `${name === "WebFetch" ? "Fetch" : "Search"} ${target}`.trim(), detail: shown(String(input?.url ?? input?.query ?? "")) || undefined };
  }
  if (name === "AskUserQuestion" || name === "ExitPlanMode") return { ...base, kind: "wait", label: "Waiting for your answer" };
  if (name === "Monitor" || name === "Sleep") return { ...base, kind: "wait", label: oneLine(input?.description ?? input?.command, LABEL_CHARS) || name, detail: typeof input?.command === "string" ? shown(input.command) : undefined };
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const [, server, tool] = mcp as unknown as [string, string, string];
    if (server === "switchyard" && /^task_wait$/.test(tool)) return { ...base, kind: "wait", label: `Waiting for task ${oneLine(input?.task_id ?? input?.id, 24)}`.trim() };
    return { ...base, kind: "tool", label: oneLine(`${tool.replace(/_/g, " ")} (${server.replace(/^claude_ai_/, "").replace(/_/g, " ")})`, LABEL_CHARS) };
  }
  return { ...base, kind: "tool", label: oneLine(input?.description ?? name, LABEL_CHARS) || name };
}

const hostOf = (url: unknown) => {
  try {
    return new URL(String(url)).host;
  } catch {
    return oneLine(url, 40);
  }
};

/**
 * The command inside a Codex tool call. Codex runs shell commands through a few different tools: a
 * plain `shell` call with an argument list, `exec_command` with `cmd`, or a script that calls
 * `tools.exec_command({cmd: ...})`.
 */
export function codexCommand(name: string, input: unknown): string | undefined {
  let value: any = input;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{")) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        // a script, not arguments
      }
    }
  }
  if (typeof value === "string") {
    const inScript = /\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(value);
    if (inScript) {
      try {
        return JSON.parse(`"${inScript[1]}"`);
      } catch {
        return inScript[1];
      }
    }
    return /^(shell|exec|exec_command|local_shell)$/i.test(name) ? value : undefined;
  }
  const raw = value?.cmd ?? value?.command;
  if (typeof raw === "string") return raw;
  // ["powershell", "-Command", "<the command>"]: the last part is what the user would recognise.
  if (Array.isArray(raw)) return raw.length > 2 && /^(?:-c|-Command|\/c)$/i.test(String(raw.at(-2))) ? String(raw.at(-1)) : raw.join(" ");
  return undefined;
}

/** The command in a tool call's input as an agent adapter reports it, if it carries one. */
export function commandOf(input: unknown): string | undefined {
  const command = input && typeof input === "object" ? codexCommand("", input) : undefined;
  return command ? cut(command) : undefined;
}

/** A Codex tool call as a wait. */
export function codexWait(id: string, name: string, input: unknown, since: number): Wait | undefined {
  const command = codexCommand(name, input);
  if (command) return { id, since, kind: classifyCommand(command), label: commandLabel(command), detail: shown(command) };
  if (/apply_patch|update_plan|view_image/i.test(name)) return undefined; // done in a moment
  if (/web|search|fetch/i.test(name)) return { id, since, kind: "web", label: oneLine(name.replace(/_/g, " "), LABEL_CHARS) };
  if (/task_wait$/.test(name)) return { id, since, kind: "wait", label: "Waiting for a Switchyard task" };
  return { id, since, kind: "tool", label: oneLine(name.replace(/_/g, " "), LABEL_CHARS) || "tool" };
}

/** Newest first, the background ones after the ones the turn is blocked on, and no more than a few. */
export function sortWaits(waits: Wait[]): Wait[] {
  return [...waits].sort((a, b) => Number(Boolean(a.background)) - Number(Boolean(b.background)) || a.since - b.since).slice(0, MAX_WAITS);
}

/**
 * What one of Switchyard's own tasks is waiting on: the tool calls its agent has in progress, the
 * project's check run after the turn, the picture of the preview, or the reviewer in a loop.
 */
export function taskWaits(task: Pick<Task, "id" | "status" | "phase" | "check" | "pipeline" | "log">, startedAt: (taskId: string) => number | undefined = () => undefined, now = Date.now()): Wait[] {
  if (!["running", "needs_approval"].includes(task.status)) return [];
  const out: Wait[] = [];
  if (task.phase === "checking" && task.check?.status === "running") {
    out.push({ id: `${task.id}:check`, kind: "check", label: `Check: ${commandLabel(task.check.command)}`, detail: shown(task.check.command), since: task.check.startedAt ?? now });
  } else if (task.phase === "capturing") {
    out.push({ id: `${task.id}:capture`, kind: "tool", label: "Taking a picture of the preview", since: task.log.at(-1)?.t ?? now });
  }
  // Tool calls the agent reported and has not finished. Only the recent part of the log can hold one.
  for (const entry of task.log.slice(-60)) {
    if (entry.type !== "tool" || (entry.status !== "pending" && entry.status !== "in_progress") || !entry.toolId) continue;
    const command = entry.detail ?? stripTicks(entry.text);
    const named = entry.detail || looksLikeCommand(entry.text);
    if (!named && /^(read|edit|write|grep|glob|find|search|list|view|todo)/i.test(entry.text)) continue;
    out.push(named
      ? { id: entry.toolId, kind: classifyCommand(command), label: commandLabel(command), detail: shown(command), since: entry.t }
      : { id: entry.toolId, kind: /fetch|web|http/i.test(entry.text) ? "web" : /task_wait|waiting/i.test(entry.text) ? "wait" : "tool", label: oneLine(entry.text, LABEL_CHARS), since: entry.t });
  }
  if (task.pipeline?.state === "reviewing" && task.pipeline.reviewId) {
    out.push({ id: `${task.id}:review`, kind: "wait", label: "Waiting for the review", since: startedAt(task.pipeline.reviewId) ?? now });
  }
  return sortWaits(out);
}

/** ACP adapters title a shell call with the command in backticks, or as "Run: <command>". */
const stripTicks = (text: string) => text.trim().replace(/^`+|`+$/g, "").replace(/^(?:Run|Running|Execute)[: ]\s*/i, "").trim();
const looksLikeCommand = (text: string) => /^`[^`]+`$/.test(text.trim()) || /^(?:Run|Running|Execute)[: ]/i.test(text);

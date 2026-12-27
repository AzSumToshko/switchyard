// The "terminal" part of the toolbox: terminals an agent keeps open the way a person does, commands
// left running in the background, and whether an ssh host can be reached. See docs/tools-terminal.md.
import { z } from "zod";
import { ToolError, type Caller } from "../outputs";
import type { Toolbox } from "../service";
import { programFacts } from "../scopes";
import type { ToolArea } from "../tooldef";
import { checkHost } from "./hosts";
import { TerminalService } from "./service";
import { SHELLS } from "./shells";

const service = (box: Toolbox) => box.service("terminal", () => new TerminalService(box));

const id = () => z.string().optional().describe("Its id (t1) or name. May be left out when you have only one.");
const env = () => z.record(z.string(), z.string()).optional().describe("Extra environment variables.");
const secretEnv = () => z.record(z.string(), z.string()).optional().describe('Environment variables filled from the user\'s stored secrets, by name: {"DB_PASSWORD": "shop-db"}. You never see the values; they are hidden in all output.');

const FINISHED = ["done", "failed", "cancelled", "interrupted"];

/** The agent the user opens a terminal for: a running task, or a session that already has something open. */
function ownerFor(box: Toolbox, key: string, cwd: string | undefined): Caller {
  if (key.startsWith("task-")) {
    const task = box.hub.get(key.slice(5));
    if (!task) throw new ToolError(`There is no task ${key.slice(5)}.`);
    if (FINISHED.includes(task.status)) throw new ToolError("That task has ended; a terminal opened for it would have nobody to use it.");
    return box.caller({ scope: task.id });
  }
  if (!/^session-[\w-]+$/.test(key)) throw new ToolError("Say which agent it is for (owner): task-<id> or session-<id>.");
  return { key, label: service(box).labelOf(key) ?? "An agent", cwd, roots: cwd ? [cwd] : [] };
}

export const area: ToolArea = {
  name: "terminal",
  // A terminal or a background process runs whatever it is given, as the agent's own shell does:
  // both ask first, and follow what the user set for that shell. Checking a host reaches the network.
  tools: [
    {
      name: "term_open", risk: "act", shellLike: true, asksFirst: true, group: "terminal", title: "Open a terminal",
      // Bound to the program's file, the shell, and no host: a command over ssh runs on another computer.
      facts: (_box, caller, args) => programFacts(caller, { command: args.command, cwd: args.cwd, env: args.env, secret_env: args.secret_env, shell: typeof args.shell === "string" ? args.shell : "powershell", host: args.host, ...(args.shell === "wsl" ? { wsl: {} } : {}) }),
      description: "Open a real terminal that stays open between your calls, for anything that asks, prompts or keeps state: a REPL, an ssh session, an installer, a database shell, npm init, an editor. " +
        "Without a command you get a shell (PowerShell unless you name another); with one, the terminal ends when it does. host opens ssh to a host from the user's ~/.ssh/config. You get its id and first screen. " +
        "Other agents cannot see it, and it is closed when your task ends. For a command that just runs, use your own shell tool; for one that runs on with nothing to type, proc_start.",
      schema: {
        command: z.string().optional().describe('What to run in it, e.g. "python", "npm init", "git rebase -i HEAD~3". Default: just the shell.'),
        cwd: z.string().optional().describe("Folder to start in (default: your working folder)."),
        name: z.string().optional().describe("What to call it (default: from the command)."),
        shell: z.enum(SHELLS).optional().describe("The shell, or the shell that runs the command. bash is Git's. Default powershell (5.1: no &&). PowerShell starts without the user's profile; `. $PROFILE` loads it."),
        env: env(),
        secret_env: secretEnv(),
        cols: z.number().int().optional().describe("Width in characters (default 120)."),
        rows: z.number().int().optional().describe("Height in lines (default 32)."),
        host: z.string().optional().describe('An ssh host, e.g. "home". host_check tells whether it can be reached.'),
      },
      maxSeconds: 120, run: (box, caller, args) => service(box).termOpen(caller, args),
    },
    {
      // Typing into an open shell is running commands: it follows the agent's own command rule, so
      // turning "Run commands" off (or to ask) also covers terminals that are already open.
      name: "term_send", risk: "act", shellLike: true, group: "terminal", title: "Type into a terminal",
      facts: (box, caller, args) => service(box).sendFacts(caller, args),
      description: "Type text and press keys in a terminal you opened, and get what that changed. The text goes first, exactly as written (a new line in it is Enter), then the keys, then Enter with enter: true. " +
        "The answer comes after a moment of quiet; for something slower follow with term_wait. Never type a password you were not given for this.",
      schema: {
        id: id(),
        text: z.string().optional().describe("Typed literally."),
        keys: z.union([z.string(), z.array(z.string())]).optional().describe('Keys by name: "enter", "ctrl+c", "ctrl+d", "up", "tab", "esc", "f2", "shift+tab"; several as a list, or with spaces between them: "down down enter".'),
        enter: z.boolean().optional().describe("Press Enter at the end."),
      },
      run: (box, caller, args) => service(box).termSend(caller, args),
    },
    {
      name: "term_read", risk: "observe", group: "terminal", title: "Read a terminal",
      description: "Read a terminal you opened: its screen as a person sees it, with the cursor's position and what is highlighted; only what is new since you last read; or the lines that have scrolled away.",
      schema: {
        id: id(),
        what: z.enum(["screen", "new", "scrollback"]).optional().describe("screen (default): what is visible now. new: only what changed since your last look. scrollback: the last lines, also those no longer visible."),
        lines: z.number().int().optional().describe("For scrollback: how many lines (default 200)."),
      },
      run: (box, caller, args) => service(box).termRead(caller, args),
    },
    {
      name: "term_wait", risk: "observe", group: "terminal", title: "Wait for a terminal",
      description: "Wait until a terminal prints something (for), has been quiet a while (quiet_ms), or its program ends (exit), whichever comes first, and get what it printed. " +
        "for looks at everything after your last term_send, without the echo of what you typed, so output that was quicker than your call still counts. Always returns when the program ends. Without any of them it waits for a second of quiet.",
      schema: {
        id: id(),
        for: z.string().optional().describe('A regular expression, any case, ^ and $ per line: "PS .*> $", "password:", "BUILD (SUCCESS|FAILED)".'),
        quiet_ms: z.number().int().optional().describe("Return when nothing was printed for this long."),
        exit: z.boolean().optional().describe("Wait for the program to end."),
        timeout_seconds: z.number().optional().describe("How long to wait at most (default 60, up to 840). Running out is not an error; call again."),
      },
      maxSeconds: 860, run: (box, caller, args) => service(box).termWait(caller, args),
    },
    {
      name: "term_list", risk: "observe", group: "terminal", title: "List your terminals",
      description: "Your terminals: id, name, whether each is running, its command and folder, and the last line on its screen. Includes any the user opened for you.",
      schema: {},
      run: (box, caller) => service(box).termList(caller),
    },
    {
      name: "term_resize", risk: "act", group: "terminal", title: "Resize a terminal",
      description: "Change a terminal's size in characters, for a table that is cut off at the edge or a full-screen program that needs more room.",
      schema: { id: id(), cols: z.number().int().optional().describe("Width, 20 to 400."), rows: z.number().int().optional().describe("Height, 5 to 200.") },
      run: (box, caller, args) => service(box).termResize(caller, args),
    },
    {
      name: "term_close", risk: "act", group: "terminal", title: "Close a terminal",
      description: "Close a terminal, with every program started in it. They get two seconds to end by themselves, as when a person closes the window; force ends them at once.",
      schema: { id: id(), force: z.boolean().optional() },
      run: (box, caller, args) => service(box).termClose(caller, args),
    },
    {
      name: "proc_start", risk: "act", shellLike: true, asksFirst: true, group: "terminal", title: "Run something in the background",
      facts: (_box, caller, args) => programFacts(caller, { command: args.command, cwd: args.cwd, env: args.env, secret_env: args.secret_env, shell: "cmd" }),
      description: "Start a long-running command that needs no typing and is not a web server: a watcher, a long build, a tunnel, docker compose up. It keeps running after this call, with its output kept to read; you are told at once if it fails right away. " +
        "It runs in cmd, as npm scripts do, and is stopped when your task ends. For a web server use serve_start; for something you type into, term_open.",
      schema: {
        command: z.string().describe('The command, as in a shell: "bun test --watch", "ssh -N -L 5433:localhost:5432 home".'),
        cwd: z.string().optional().describe("Folder to run in (default: your working folder)."),
        name: z.string().optional().describe("What to call it (default: from the command)."),
        env: env(),
        secret_env: secretEnv(),
        ready_pattern: z.string().optional().describe("Wait until its output matches this regular expression."),
        timeout_seconds: z.number().optional().describe("How long to wait for ready_pattern (default 60)."),
      },
      maxSeconds: 920, run: (box, caller, args) => service(box).procStart(caller, args),
    },
    {
      name: "proc_logs", risk: "observe", group: "terminal", title: "Read a process's output",
      description: "The latest output of something you started with proc_start, with its state. filter keeps only matching lines; new gives only what came since you last read.",
      schema: {
        id: z.string().optional().describe("Its id (p1) or name. May be left out when you have only one."),
        filter: z.string().optional().describe("Only lines matching this regular expression, e.g. error|warn."),
        new: z.boolean().optional().describe("Only lines you have not read yet."),
        lines: z.number().int().optional().describe("How many lines at most (default 40, up to 400)."),
      },
      run: (box, caller, args) => service(box).procLogs(caller, args),
    },
    {
      name: "proc_stop", risk: "act", group: "terminal", title: "Stop a process",
      description: "Stop something you started with proc_start, at once and with everything it started. Something that must be asked to end (Ctrl+C) belongs in term_open.",
      schema: { id: z.string().optional().describe("Its id (p1) or name.") },
      run: (box, caller, args) => service(box).procStop(caller, args),
    },
    {
      name: "proc_list", risk: "observe", group: "terminal", title: "List your processes",
      description: "What you started with proc_start: id, name, whether each is running or how it ended, its command and folder, and its last line of output.",
      schema: {},
      run: (box, caller) => service(box).procList(caller),
    },
    {
      name: "host_check", risk: "observe", reachesOut: true, group: "terminal", title: "Check an ssh host",
      description: "Whether an ssh host can be reached right now, and if not, what is likely wrong: its address, its port, whether ssh signs in without asking, and the Wi-Fi network and Tailscale state of this computer. Changes nothing. Use it before term_open with a host, or when ssh fails.",
      schema: { host: z.string().describe('A name from ~/.ssh/config, e.g. "home", or user@address.') },
      maxSeconds: 60, run: async (_box, _caller, args) => ({ text: (await checkHost(String(args.host ?? ""))).text }),
    },
  ],

  init(box) {
    const terminals = service(box);
    box.onTaskEnd((key, taskId) => {
      void terminals.endOwner(key).then((ended) => ended && box.hooks.log(`closed ${ended} terminal${ended === 1 ? "" : "s"} or processes of task ${taskId}`)).catch((err) => box.hooks.log(`closing the terminals of task ${taskId}: ${(err as Error).message}`));
    });
    box.onShutdown(() => terminals.shutdown());
    box.onFreeze((frozen) => terminals.freeze(frozen));
    box.onWaits((taskId) => terminals.waitsFor(taskId));
  },

  view: (box) => service(box).view(),

  async route(box, { path, method, body, query }) {
    const terminals = service(box);
    if (method === "GET" && path === "list") return terminals.view();
    if (method === "GET" && path === "screen") return await terminals.screenOf(query.get("id") ?? "");
    if (method !== "POST") return undefined;
    if (path === "input") return terminals.userInput(String(body?.id ?? ""), { text: body?.text, keys: body?.keys, enter: Boolean(body?.enter) });
    if (path === "close") return await terminals.userClose(String(body?.id ?? ""));
    if (path === "open") {
      const cwd = typeof body?.cwd === "string" && body.cwd ? body.cwd : undefined;
      return await terminals.userOpen(ownerFor(box, String(body?.owner ?? ""), cwd), { command: body?.command, cwd, name: body?.name, shell: body?.shell, host: body?.host });
    }
    return undefined;
  },
};

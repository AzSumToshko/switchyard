# Terminals, background processes and hosts

Part 3 of [the computer-control plan](computer-control.md), in `src/toolbox/terminal/`. An agent's
own shell tool runs a command and hands back its output; it cannot answer a prompt or keep a program
open. These tools can: an agent opens a terminal, types into it, reads its screen and comes back to
it later, as a person does.

## The tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `term_open` | act | Opens a terminal: a shell (`powershell` by default, `pwsh`, `cmd`, `bash`, `wsl`), one command, or `ssh` to a `host`. Answers with its id and first screen. Asks first by default, and follows the agent's own shell tool when that is off or ask. |
| `term_send` | act | Types `text`, then presses `keys`, then Enter with `enter: true`. Answers with what that changed. |
| `term_read` | observe | The `screen` with the cursor and what is highlighted, only what is `new` since the last look, or the `scrollback`. |
| `term_wait` | observe | Waits for a pattern (`for`), for quiet (`quiet_ms`) or for the end (`exit`), whichever is first. |
| `term_list`, `term_resize`, `term_close` | observe, act, act | The caller's terminals; their size; closing one with everything started in it. |
| `proc_start` | act | Runs a command in the background, for what needs no typing: watchers, builds, tunnels, `docker compose up`. Asks first by default, like `term_open`. |
| `proc_logs`, `proc_list`, `proc_stop` | observe, observe, act | Its output (`filter`, `new`), the list, and stopping it. |
| `host_check` | observe | Whether an ssh host can be reached now, and what is likely wrong if not. |

Which to use: something that asks or keeps state, `term_open`; something that only runs on,
`proc_start`; a web server, `serve_start`, which also finds a port.

## Examples

A REPL:

```
term_open  { command: "python" }                      -> t1, ">>> "
term_send  { id: "t1", text: "6*7", enter: true }     -> New: 42
```

A slow command in a shell. The echo of what was typed is not taken for the answer, so waiting for
the prompt waits for the next one:

```
term_open  { host: "home" }
term_send  { id: "t1", text: "sudo apt update", enter: true }
term_wait  { id: "t1", for: "password|\\$ $", timeout_seconds: 120 }
```

A menu: `term_send { keys: "down down enter" }`. What is chosen is often shown by colour alone, so
the screen ends with a line such as `[highlighted: row 4 "gamma"]`.

Keys: `enter`, `tab`, `esc`, `space`, `backspace`, `delete`, `insert`, `home`, `end`, `pageup`,
`pagedown`, the arrows, `f1` to `f12`, any single character, each with `ctrl+`, `alt+`, `shift+`.
A new line inside `text` is Enter.

## How it works

**The pseudo-console** (`conpty.ts`). Three ways were considered:

1. Bun's own `Bun.spawn({ terminal })`. In 1.3.11 it fails on Windows with "terminal option is not
   supported on this platform", although the documentation of later versions describes it. When
   Switchyard moves to a Bun that has it, `conpty.ts` is the only file to replace.
2. `bun:ffi` to `kernel32`: used. `src/procguard.ts` already works this way, there is no helper
   process to keep alive, and starting a terminal costs the daemon a few system calls.
3. A C# helper compiled with `Add-Type`: not needed, and one more process that can die.

Details that matter if you change it:

- Output is read by asking the pipe how much waits in it, every 8 ms while something happens and
  every 40 ms while all is quiet. A plain `ReadFile` would block the daemon. Four idle terminals
  cost about 1% of one core.
- The program is started suspended and put in its job object before it runs, so nothing it starts
  can escape. If the daemon dies, Windows closes the job and ends it all.
- A process started detached ignores Ctrl+C, and its children inherit that. The daemon is such a
  process, so `SetConsoleCtrlHandler(NULL, FALSE)` is called before each start; without it Ctrl+C
  does nothing in a terminal.

**The screen** (`screen.ts`) is `@xterm/headless`, 120x32 with 5000 lines of scrollback. It also
answers programs that ask the terminal what it is. "New" is found by comparing with the last look:
everything from the first line that changed.

**The user's shell stays theirs.** PowerShell opens without the user's profile (its logo and prompt
would cost seconds and hide where the prompt is; `. $PROFILE` loads it), and what an agent types is
not saved to the user's command history.

## Whose they are, and when they end

A caller sees and touches only its own. Up to 8 terminals and 8 processes can run for one caller;
ended ones stay readable until newer ones push them out. All end when the task ends and when the
daemon stops; an outside session's stay until it closes them or the daemon stops. A running task's
terminals and processes show on the map as things it has running.

The kill switch pauses every program where it stands and lets it go on afterwards, so an open
database shell is not lost. A program on another host cannot be paused from here, so its terminal
gets a Ctrl+C first.

## Secrets

`secret_env: { DB_PASSWORD: "shop-db" }` fills a variable from the stored secrets. The value is asked
from the secrets part (`box.service("secrets")`, `resolveForEnv(caller, name, purpose)`) when the program
starts; without that part the call says that secrets are not set up, and nothing starts. The exact
value is replaced by `[redacted]` in everything the caller and the app are shown and in the log
files, also where the edge of the screen breaks it in two.

The broader rules reports use for things that merely look like secrets are applied to the app's list
and the map, not to what the agent reads: they would hide parts of code and settings, and the agent
would work on from a wrong text.

## For the app

Under `/tools/area/terminal/`; the same list is in `GET /tools/view` as `areas.terminal`.

| Request | Body or query | Answer |
| --- | --- | --- |
| `GET list` | | Every terminal and process: `id`, `kind`, `name`, `owner`, `ownerLabel`, `taskId`, `command`, `cwd`, `state`, `exitCode`, `startedAt`, `endedAt`, `lastLine`, `byUser`, and for a terminal `cols`, `rows`, `title` |
| `GET screen` | `?id=t1` | `text`, `cursor: { row, col }` counted from 1, `cols`, `rows`, `title`, `fullScreen`, `state`. For a process, its last 200 lines as `text` |
| `POST input` | `{ id, text?, keys?, enter? }` | The user types into an agent's terminal; the agent is told so at its next look |
| `POST open` | `{ owner, command?, cwd?, name?, shell?, host? }` | `{ id }`. `owner` is `task-<id>` or `session-<id>` |
| `POST close` | `{ id }` | Closes a terminal or stops a process |

## Limits

- Windows only. Elsewhere `term_open` says so; `proc_start` and `host_check` do not need it.
- Hiding a secret works on its exact text. A program that prints it encoded, reversed or cut in
  pieces defeats it, and values under four characters are not hidden.
- `proc_stop` ends a program at once; it cannot be asked nicely, as it has no terminal. What needs a
  Ctrl+C to finish properly belongs in `term_open`.
- `env` and `secret_env` do not travel over ssh.
- Text from a program that moves its content sideways, or colours that carry meaning without a
  background, are not described.
- Closing gently needs Windows 11 24H2; on older versions programs are ended at once.
- `host_check` can read the Wi-Fi name only when Windows lets apps see the location; otherwise it
  says that it could not.

# Computer control: the plan

Switchyard's agents get the whole computer to work with: the desktop (mouse, keyboard, windows,
apps), terminals that stay open, the system (processes, ports, software, network), stored secrets,
every MCP server the user has, and a better browser. The user decides, in one panel, which agent
may use which tool. This page is the shared design every part is built to; each part documents
itself in `docs/tools-<area>.md`.

## Decisions the user made (2026-12-23)

- **The agent's own cursor, two ways, chosen per task or agent** (`desktop_mode`: `shared` or `own`):
  - `shared`: the agent works on the user's real desktop with a **drawn cursor of its own** (a
    click-through, always-on-top overlay labelled with the agent's name, e.g. "Claude"), acting in
    parallel with the user through UI Automation patterns (Invoke, Value, Toggle, Selection,
    ExpandCollapse, Scroll...) and background window messages, which do not move the user's pointer
    or take the keyboard focus. When an app only takes real input (browsers' content, games, canvas
    apps), the agent **borrows** the real pointer for a split second (move, click, put it back
    exactly where it was, restore the foreground window) and only while the user is not using that
    window.
  - `own`: the agent gets **a desktop of its own**, a Windows Sandbox (or Hyper-V VM) shown as a
    window, with its own mouse and keyboard; the same `desktop_*` tools drive it.
- **No dedicated screen.** The agent works wherever its window is. When the user's pointer is over
  the window the agent needs, or the user typed into it in the last few seconds, the agent waits
  and says so with a bubble under its drawn cursor ("Waiting for you to move away…"); it goes on
  by itself when the user leaves. The user can have two screens (laptop 1536×864 primary, monitor
  1920×1080 to its right); coordinates are virtual-screen coordinates.
- **Safe defaults** (decided for 1.0, replacing "every tool on"). Tools that only look, or act in the
  agent's own space (its browser, its own desktop), are on. Tools that change the computer, reach
  outside or use a secret (`system`, `outward`) ask first. So do the tools that run programs as a
  shell does (`term_open`, `proc_start`, `serve_start`, `wsl_run`, `app_launch`, `open_for_user`),
  working in the user's own browser (`browser_attach`), sending mail, and clicking or typing on the
  user's own screen (the shared desktop). When the user sets the agent's own command tool (Bash,
  `shell`, `Shell`) to off or ask, the shell-like tools are off or ask too. A rule the user saved
  always wins over a default. The tool-permissions panel lets the user change any of it, globally,
  per agent (claude, codex, cursor, custom models) and per project.
- **The user's "own desktop" setting binds.** When `[desktop] mode = "own"` (or the user chose it
  for an agent in the app), `desktop_mode "shared"` is refused: only the user puts an agent on
  their screen.
- **Backend on the `computer-control` branch** (off `main`); **the panels are built in the React
  interface on the `ade` branch**, after the backend exists.

## How a part is built

- Each area lives in `src/toolbox/<area>/` (`desktop`, `terminal`, `system`, `secrets`, `extras`)
  and exports `area: ToolArea` from `index.ts` (see `src/toolbox/tooldef.ts`). It is already listed
  in `src/toolbox/areas.ts`; do not change that list or `tooldef.ts` unless the part truly needs it
  (and say so in the final report).
- Every tool sets `risk`: `observe` (only looks), `act` (does something in its own space or on
  screen), `system` (changes the computer), `outward` (reaches people or services outside, or uses
  a secret). The central gate (`Toolbox.call` in `src/toolbox/service.ts`) refuses everything but
  `observe` while the kill switch is on, and asks the policy for the rest. A tool that only looks
  but still sends a request out or takes the focus sets `reachesOut`, and waits while the kill
  switch is on too. `asksFirst` and `shellLike` set its default (see above).
- Services that live as long as the daemon: `box.service(name, make)`. Clean-up when a task ends:
  `box.onTaskEnd((key, taskId) => …)` (`key` is the caller key, `task-<id>`); at shutdown
  `box.onShutdown`; on the kill switch `box.onFreeze((frozen) => …)`: stop moving, typing and
  running at once. Requests from the app: `area.route(box, { path, method, body, query })`, served
  at `/tools/area/<name>/<path>` (desktop app only); what the app shows: `area.view(box)`, merged
  into `GET /tools/view` under `areas.<name>`.
- A caller (`Caller` in `outputs.ts`) is a task (`task-<id>`) or an outside session
  (`session-<id>`). What one caller starts belongs to it: other callers cannot see or touch it, and
  it ends with the task. An outside session's tools server sends a secret of its own (`proof`) with
  every call; the first to use a session's name keeps it, and another program naming itself the
  same gets a key beside it (`Toolbox.bind`). The lists of every caller's browsers, servers and
  terminals (`/tools/view`, `/tools/frame`, stopping one) are for the app only.
- Files a tool makes go to `outputPath(caller, …)` (`~/.switchyard/tools/<caller>/`); a copy into
  the caller's project only with `save_to` through `saveCopy`. Pictures for a task's report go
  through the toolbox's attach (see `screenCapture` in `misc.ts`).
- Answers are short and say what happened and what to do next, in plain words, like the browser
  tools. Mistakes the agent can fix are thrown as `ToolError` with a message it can act on.

## Platform

- Windows 11 Pro, Bun 1.3.11. **No .NET SDK**: native code is C# compiled at run time by
  PowerShell's `Add-Type` (the in-box .NET Framework compiler), run in a long-lived helper process
  that reads JSON lines on stdin and answers on stdout, so a call costs milliseconds and not a new
  PowerShell. `bun:ffi` against `user32`/`kernel32` is fine for small things. Rust lives only in the
  desktop app (`app/`), which is not always running, so the daemon must not depend on it.
- PowerShell 5.1 (`powershell`) is always there; `pwsh` may not be.
- Helper processes run with `windowsHide: true`, are ended with the daemon, and are started again
  when they die.

## Safety while building and testing

This is the user's own working computer, in use while you work.

- Tests never move the real mouse, type, kill a process they did not start, install or remove
  software, change network settings, or touch the user's browsers, credentials or files. Anything
  that would is behind an environment variable (`SWITCHYARD_LIVE_DESKTOP=1` and the like) and
  skipped by default; test it against windows and processes the test starts itself (a Notepad, a
  WinForms test window from `Add-Type`, a child `bun` process).
- Never restart or replace the user's running Switchyard daemon or app, and never run
  `switchyard tools install`. Run a daemon of your own with `SWITCHYARD_HOME` set to a temporary
  folder when a test needs one (see `tests/coord-e2e.test.ts` and `dev/tools-test.ts`).
- `bunx tsc --noEmit` and the tests you add (`bun test tests/<file>`) pass before you finish; the
  whole suite (`bun run test`) should too.

## Writing

- Code comments and docs in the repository's voice: plain words, what a thing does and why,
  no marketing. Commit messages are one sentence describing the behaviour (see `git log`), with
  `Co-Authored-By: Claude <noreply@anthropic.com>` at the end.
- Document your part in `docs/tools-<area>.md` (tools table, examples, limits). Do not edit
  `docs/features.md`, `CHANGELOG.md` or `README.md`: they are merged once at the end.
- Commit your work in your copy before you finish, and end with a report: what was built, what
  was tested and how, what does not work yet, and every file outside your area you changed.

## The parts

1. **desktop** (`src/toolbox/desktop/`): the shared-desktop mode. Helper, UI Automation
   snapshots, drawn cursors, borrowing, waiting for the user, windows and apps, OCR, the kill
   switch hotkey.
2. **desktop, own** (`src/toolbox/desktop/own/`): the agent's own desktop in Windows Sandbox or a
   VM, driven by the same tools. Built after part 1.
3. **terminal** (`src/toolbox/terminal/`): terminals agents keep open, long-running processes,
   remote hosts over ssh.
4. **system** (`src/toolbox/system/`): processes, ports, system info, software, services,
   WSL and Docker, network and Wi-Fi, file search, the Recycle Bin, downloads.
5. **secrets** (`src/toolbox/secrets/`): a broker that uses stored secrets without the model
   ever seeing them.
6. **policy and MCP hub** (`src/policy.ts`, `src/mcphub.ts`): the tool catalogue, the user's
   on/ask/off settings and their enforcement for toolbox tools, agents' built-in tools and other
   MCP servers, in workers and in sessions started elsewhere; every MCP server reaching every
   worker; `switchyard tools call`; the action log.
7. **browser** (`src/toolbox/browser.ts`): the user's own signed-in browser, handing a tab to the
   user for a login, downloads, a live view the user can click into, recorded flows as scripts.
8. **extras** (`src/toolbox/extras/`): speaking and listening, schedules started by events, the
   machine profile, Office through COM.
9. **panels** (on `ade`, React): tool permissions, agents' desktops and cursors, terminals, MCP
   servers, secrets, the action log and the kill switch.

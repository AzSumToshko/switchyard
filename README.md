<p align="center"><img src="app/icons/source/icon.png" width="96" alt=""></p>
<h1 align="center">Switchyard</h1>
<p align="center">A local hub that lets your coding agents hand work to each other,<br>and shows you what every one of them is doing.</p>
<p align="center">
  <a href="https://github.com/AzSumToshko/switchyard/releases/latest"><img src="https://img.shields.io/github/v/release/AzSumToshko/switchyard?label=release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-blue" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/Android-11%2B-green" alt="Android 11 and later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--or--later-lightgrey" alt="GPL-3.0-or-later"></a>
</p>

![The map: every agent at work, grouped by project](docs/images/desktop-map.png)

An agent you are talking to in Zed (say Claude) can delegate a task to another agent (say
Codex) that is better at it. You can also start, review, compare and schedule tasks yourself
from a small app in the tray, and follow all of it from your phone.

It runs on your computer. Agents use the sign-ins you already have, and Switchyard stores
none of its own. Apart from looking for its own updates here on GitHub, it sends nothing anywhere
unless you turn it on: push notifications to the address you set, and, if you allow it, a request
to each provider for your usage limits. There is no telemetry. The details are in [PRIVACY.md](PRIVACY.md).

## What you get

- **Delegation between agents.** Tools for Claude Code, Codex, Cursor and Zed's agent panel
  (`delegate`, `task_wait`, `task_status`, `stop` and more) and a roster that says which agent
  is preferred for which kind of work. Agents whose subscription limit is used up are skipped.
  Stopping a task ends everything its agent started.
- **One map of everything running.** Switchyard's own tasks and the agents you started
  yourself in Zed or a terminal, with their sub-agents, drawn around the project each works
  on. It flags two agents editing the same file, and anything that waits for you.
- **Work that cannot collide.** A task can run in its own git worktree; nothing reaches the
  project until you apply it. Compare two agents on the same task and keep the better one.
- **Plans.** Describe a larger goal; an agent drafts the steps, you approve them, and the
  steps run in parallel where they can, each merged into the plan before the next builds on it.
- **Reviews and checks.** Hand a finished task to another agent, or run build, review, fix
  as a loop. A project's check command runs before a task counts as done.
- **A memory they share.** Claude, Codex and Cursor write down what the next agent should know
  and are given it when it fits. You see the notes as a graph, a universe of linked stars or a list, and can change
  them, as you can every instruction Switchyard gives agents.
- **Docker, without Docker Desktop's window.** Containers, compose stacks with a map of their
  services, logs of a whole stack in one stream, images, volumes, networks, builds and a careful
  clean-up, live and in one page. The engine starts and stops from here too. Agents have the same
  as tools, and "Ask an agent why this fails" hands a broken container to one.
- **Usage at a glance.** Session and weekly limits for Claude, Codex and Cursor, a forecast
  of when a limit runs out, and tasks that wait for a reset instead of failing.
- **Your phone, as the remote control.** Start tasks with any agent, model and option; read
  the whole conversation; interrupt an agent with a new instruction; pause, resume, stop or
  kill it; answer its permission requests with the exact command in front of you; look at the
  changes, the pictures it took and, if you allow it, the computer's screen; commit and push;
  and carry on a conversation you started in Zed or a terminal. Served only on your Tailscale
  address, to phones you pair, in a browser or the Android app.
  The app adds home screen widgets and notifications with Allow and Deny.
- **Pictures to check by eye.** A task can photograph the app it works on before and after,
  agents can attach screenshots and images they made, and a finished task can photograph the
  screen. All of it shows with the task, on the computer and on the phone.
- **Updates by themselves.** See [Updates](#updates).

The full list, with where each lives in the code, is in [docs/features.md](docs/features.md).

<p align="center"><img src="docs/images/phone.png" width="300" alt="The phone page: what needs an answer, what is working, what just finished"></p>

## Install

Windows 10 or 11, 64-bit.

1. Download `Switchyard_<version>_x64-setup.exe` from the
   [latest release](https://github.com/AzSumToshko/switchyard/releases/latest) and
   run it. It installs for the current user, without administrator rights.
2. Start Switchyard. The first run shows which agents it found, offers to add its tools to
   Zed, and asks whether delegated agents should wait for your approval.

What it needs on the computer:

- **At least one agent**: Claude Code, Codex or Cursor, installed and signed in. Switchyard
  starts them through the adapters Zed installs (Agent panel, External Agents). Without Zed,
  install the Claude and Codex adapters on the Versions page (that needs Node.js); Cursor's
  own CLI (`cursor-agent`) speaks the protocol itself and is found where Cursor's installer
  puts it. Settings > Health says which agents were found and what to do about the others.
- **Git**, for isolated copies, plans, commits and pull requests.
- **Zed** is optional: the app and the command line work without it.

The installer is signed with the project's own self-signed certificate, which Windows does not
recognise, so SmartScreen asks for confirmation the first time. A certificate from SignPath
Foundation has been applied for and will replace it ([CODE_SIGNING.md](CODE_SIGNING.md)).

### On your phone

The phone talks to your computer over [Tailscale](https://tailscale.com), so both need to be
on your tailnet.

1. In Switchyard, open Settings, turn on **Phone page** and press **Pair a phone**. It shows
   an address and a code.
2. On the phone, open that address in the browser. To use the page there, type the code and
   you are done.
3. For the Android app, tap **Get the Android app** on the same page and install the
   download, then tap **Open in the app**. Android asks once whether your browser may
   install apps.
4. Allow notifications and running in the background when the app asks. Notifications then
   arrive at once, and the widgets (touch and hold the home screen, then **Widgets**,
   **Switchyard**) stay current. On a Samsung phone, also set Settings > Apps > Switchyard >
   Battery to **Unrestricted**.

## Updates

- **Desktop**: Switchyard looks for a newer release when it starts and every few hours and asks
  before installing it; it waits while tasks run or unsaved work is open. Each update is verified
  against the project's key first. Settings, Updates can install them without asking.
- **Phone**: nothing to do. What the app shows is served by your computer, so it is current
  the moment the computer is. The app itself is only a thin shell and rarely changes; when
  it does, it shows a card with one button, and your browser downloads the new one.

## Use

- **In Zed, Claude Code, Codex or Cursor**: ask the agent to delegate, for example "have
  Codex build the settings page". The tools (an MCP server, `switchyardd mcp`):

| Tool | What it does |
| --- | --- |
| `delegate` | Hands a task to another agent: routed by `kind` or a named `agent`, optionally `isolate`d in its own copy, reviewed by another agent (`review_by`), with `context_files` to read first. `wait_seconds: 0` returns at once, for parallel work. A call repeated after a timeout gets the task already started. |
| `task_wait` | Waits for one task or several (`ids`, `mode` any or all). Never fails for lack of time: it says what each task still working is doing. |
| `task_status` | What a task is doing right now (its current command, how long, whether it waits for approval), or every working task. |
| `task_message` | A follow-up in the same session; with `interrupt` it stops a working task and redirects it. |
| `task_cancel`, `stop` | Stop a task with everything it started. `stop` also takes `all`, or the id of an agent running outside Switchyard. |
| `list_tasks`, `list_agents`, `list_live` | Tasks, the roster with limits, and every agent running on the computer with what it waits on. |

- **In the app**: New task, or Plan for a larger change that several agents work on.
- **From a shell** (`switchyardd` is in the install folder):

```
switchyardd run "<task>" --kind ui      delegate a task and follow it (--detach to return at once)
switchyardd ps                          what is working: tasks and outside agents, with what they wait on
switchyardd status <id>                 what a task is doing right now
switchyardd logs <id> -f                follow a task's log until it ends
switchyardd wait <id...> --timeout 600  wait for tasks to end
switchyardd message <id> "<text>"       follow up in the same session (--interrupt to redirect it now)
switchyardd stop <id...|all>            stop tasks with everything they started (--now: at once)
switchyardd open <id>                   bring up the app for a task, and print where it stands
switchyardd agents                      agents and whether they are available
switchyardd tasks                       recent tasks
switchyardd memory search <words>       notes agents keep for each other (also list, show, add)
switchyardd ui                          dashboard in the terminal
switchyardd shutdown                    stop the daemon and its agents
```

The task commands take `--json`. Exit codes: 0 done, 1 failed or stopped, 2 wrong usage, 3 no
daemon running, 124 a wait ran out of time.

## Documentation

- [Features](docs/features.md): everything it does.
- [Tools for agents](docs/browser-mcp.md): the browser and toolbox agents get, and how they map from Playwright's.
- [Docker](docs/docker.md): the Docker page, the engine, and the agents' Docker tools.
- [Blender](docs/blender.md): how agents model, animate and render, and their Blender tools.
- [Architecture](docs/architecture.md): the daemon, the apps, routing and security.
- [Development](docs/development.md): building, testing and releasing.
- [Privacy](PRIVACY.md): what leaves your computer, and when.
- [Changelog](CHANGELOG.md)

## Known limits

- The installer is signed with a self-signed certificate, which Windows does not recognise.
- Windows x64 only.
- Plans and isolated copies need a git repository with at least one commit.
- Usage limits and session history depend on the tools' private formats (see Security).
  Reading usage limits is off until you turn it on.
- Agents run as you. Switchyard gives each one a key that only reaches its own tasks, but an
  agent that can run commands can also read anything else your account can, including the
  service's own address file. Use "Ask me before it acts" for work you do not trust.
- Not built: a "Conductor" agent selectable in Zed's agent panel, and a Zed extension
  that packages the tools entry.

## License

Switchyard is free software under the [GNU General Public License](LICENSE), version 3 or
later, and comes with no warranty. Its editor reuses parts of Zed, which are under the same
licence ([ui/zed/NOTICE.md](ui/zed/NOTICE.md)). This repository is the source of every release,
at its tag ([SOURCE.md](SOURCE.md)). Versions up to 0.16.0 were released under the MIT licence.

Security problems are reported privately ([SECURITY.md](SECURITY.md)); how releases are signed is
in [CODE_SIGNING.md](CODE_SIGNING.md).

The agent marks shown in the interface belong to their owners; see [ui/NOTICE.md](ui/NOTICE.md).

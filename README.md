# Switchyard

Switchyard lets your coding agents hand work to each other and shows you what each one is
doing. An agent you are talking to in Zed (say Claude) can delegate a task to another agent
(say Codex) that is better at it; you can also start, review, compare and schedule tasks
yourself from a small desktop app in the tray.

It runs entirely on your computer. Agents use the sign-ins you already have; Switchyard
stores no credentials and sends nothing anywhere except the push notifications you set up.

## Install

Windows 10 or 11, 64-bit.

1. Run `Switchyard_<version>_x64-setup.exe` from the releases page. It installs for the
   current user, without administrator rights.
2. Start Switchyard. The first run shows which agents it found, offers to add its tools to
   Zed, and asks whether delegated agents should wait for your approval.

What it needs on the computer:

- **At least one agent**: Claude Code or Codex, installed and signed in. Switchyard starts
  them through the adapters Zed installs (Agent panel, External Agents). Without Zed it
  fetches the published adapters with `npx`, which needs Node.js.
- **Git**, for isolated copies, plans, commits and pull requests.
- **Zed** is optional: the app and the command line work without it.

The installer is signed with the project's own certificate, which Windows does not know, so
SmartScreen asks for confirmation the first time. Updates are signed with the project's own key and verified before they are installed.

## Use

- **In Zed**: ask the agent to delegate, for example "have Codex build the settings page".
- **In the app**: New task, or Plan for a larger change that several agents work on.
- **From a shell** (`switchyardd` is in the install folder):

```
switchyardd run "<task>" --kind ui     delegate a task
switchyardd agents                     agents and whether they are available
switchyardd tasks                      recent tasks
switchyardd ui                         dashboard in the terminal
switchyardd stop                       stop the daemon and its agents
```

## How it fits together

```
Zed agent panel (Claude) --MCP--> switchyard mcp --HTTP--> daemon (hub) --ACP--> worker (Codex)
Zed terminal tab: switchyard ui ------------------HTTP------^
```

- **Daemon** (`src/daemon.ts`, `src/hub.ts`): owns the roster, routing, tasks and worker
  processes. Starts on demand, listens on `127.0.0.1` with a per-run token.
- **Workers** (`src/worker.ts`): each task runs one agent over the Agent Client Protocol,
  using the adapters Zed already installed (same versions and logins as the agent panel).
- **MCP server** (`src/mcp.ts`): `delegate`, `task_wait`, `task_message`, `task_cancel`,
  `list_tasks`, `list_agents`.
- **Dashboard** (`src/tui.tsx`): task tree, live activity, approvals, cancel.

## Desktop app

`app/` is a small Tauri tray app on top of the daemon. It adds no orchestration logic of
its own; every action goes through the daemon's local API.

The sections from here on describe how it is built, for people working on it.

- **Usage gauge** (`app/ui/gauge.js`): an always-on-top strip with each agent's session
  and weekly usage and the number of working agents. Its position and whether it is shown
  are kept in `~/.switchyard/gauge.json`.
- **Tray icon**: left-click for the quick look (usage rings, running tasks, approve/cancel,
  a quick-task box); right-click for the menu.
- **Main window**: the manager/worker graph, per-task detail (prompt, model, effort, mode,
  tool calls, files, context, cost, live activity), follow-ups, cancel, approvals, a
  new-task form, the usage page and the roster/routing settings.
- **Usage** (`src/usage.ts`, served by the daemon): Claude, Codex and Cursor subscription
  limits, read with each tool's own stored login. Nothing is refreshed or written.

Build and install:

```
pwsh app/tools/install.ps1
```

It compiles the daemon into one executable (`bun tools/build-daemon.ts`), builds the app
and an installer that carries the daemon along (`cargo tauri build`), runs the installer for
the current user and sets the app to start with Windows in the tray.

The installer, `app/target/release/bundle/nsis/Switchyard_<version>_x64-setup.exe`, is
self-contained: the PC it runs on needs neither bun nor this repository. It installs to
`%LOCALAPPDATA%\Switchyard` (`Switchyard.exe` and the daemon, `switchyardd.exe`, which is
also the CLI and the MCP server). Agent adapters come from Zed if it is installed, and are
otherwise fetched with `npx`, which needs Node.js. After installing on a new PC, open
Settings > Health and copy the shown entry into Zed's `context_servers`.

The interface follows a written set of layout rules (4px spacing grid, one gutter per
surface, a five-step type ramp, fixed control heights); they are at the top of
`app/ui/style.css` and new UI should stay inside them.

Work on the UI in a browser without rebuilding: `bun spike/ui-dev.ts`, then open
`http://127.0.0.1:47616/index.html` or `/popup.html`.

The app starts the daemon installed beside it. Run from the build folder instead, it
falls back to this repository's source under bun (override with `SWITCHYARD_CLI`).

## Routing

`~/.switchyard/config.toml` holds the roster. Each agent lists the `kinds` of work it is
preferred for and the kinds it must `never` get. A task is routed by, in order: the agent
the manager named, the task's `kind`, then `default_agent`. Naming an agent for a kind it
must never get is rejected with a pointer to the right one.

Other settings: `permissions` (`allow` auto-approves worker prompts, `ask` parks them in
the dashboard), `options` (ACP session options such as mode and effort), `max_depth`
(how deep workers may delegate further), `max_concurrent`, `idle_minutes`.

Restart the daemon after editing the config: `switchyard stop`.

## Development

```
bun install
bunx tsc --noEmit
bun src/cli.ts ui --snapshot           print one dashboard frame
bun spike/acp-ping.ts codex            check an adapter answers over ACP
bun spike/manager-test.ts claude <dir> "<prompt>"   run a manager with the MCP tools attached
```

## Features worth knowing

- **Isolated copies**: a task can run in its own git worktree and branch
  (`~/.switchyard/worktrees`), so parallel agents cannot overwrite each other. Nothing
  reaches the project until you press Apply, which adds the changes as uncommitted edits
  and is refused, changing nothing, if they no longer fit. Agents can ask for this with
  `delegate(isolate: true)`.
- **Changes**: every file edit an agent reports is kept as before/after text and shown as
  a diff per file.
- **Reviews**: any finished task can be handed to another agent for review; the review is
  listed under the task, and its findings can be sent back to the original agent's session.
- **Limit-aware routing**: an agent whose subscription limit is used up is skipped when
  another agent may take the work. `list_agents` tells managers the same.
- **Limit alerts**: a notification when a limit passes 80% and 95%.
- **Templates**: reusable task prompts, built in and saved from your own tasks.
- **Health** (Settings): what Switchyard found on this machine, including whether Zed is
  set up to give its agents the tools.
- **Review loop**: a task can run as build, review, fix. The reviewer answers with a
  verdict line; findings go back to the builder until it is ready or the rounds run out.
  Agents can ask for it with `delegate(review_by: "...")`.
- **Project profiles** (`~/.switchyard/projects.json`, edited in Settings): notes added to
  every worker's brief, a check command run after each task, a preview page for
  before/after screenshots, a default agent, and isolated copies by default.
- **Checks**: the profile's command runs after the agent's turn and before the task counts
  as finished. Inside a loop a failing check goes straight back to the builder.
- **Waiting for a limit**: a task for an agent with no quota left is scheduled for just
  after the reset instead of failing. Tasks can also be given a start time.
- **Budget mode**: saves one agent's limit by routing everything except its reserved kinds
  to the other agents, and lowering its effort.
- **Usage by project** (`src/insights.ts`): tokens per day and per project for the last 7
  days, read from Claude Code's and Codex's own session logs in a separate process.
- **Compare agents**: the same task in two isolated copies, viewed side by side; applying
  one discards the other.
- **Commit and PR**: commits only the task's files, with a message written by the helper
  agent; optionally on a new branch, pushed, with a pull request through `gh`.
- **Batch**: the same task started once per folder.
- **Send from Zed**: the task "Switchyard: send to an agent" (ctrl-alt-shift-d) hands the
  current file and selection to the New task dialog. Context travels in Zed's `ZED_*`
  environment variables, never through a shell.
- **Alerts** (`src/alerts.ts`): the daemon watches the live agents every five seconds and
  raises an alert when one it did not start finishes, gets stuck, or edits the same file as
  another. The app shows alerts as notifications; they also go to the phone.
- **Forecast** (`forecast` in `src/usage.ts`): when a limit is reached at the pace of the
  last half hour, if that is before it resets.
- **Cleanup** (`src/leftovers.ts`): leftover working copies, branches and servers. It only
  ever removes an item it has itself just listed.
- **Today** (`src/digest.ts`): the day's conversations, finished tasks and commits per project.
- **Live agents and the map** (`src/live.ts`, `app/ui/map.js`): agents Switchyard did not
  start are found by reading the ends of the session logs Claude Code and Codex write
  (`~/.claude/projects`, `~/.codex/sessions`): a log written to in the last minutes is a live
  session, its last lines say what it is doing, and Claude Code's `subagents` folders give
  the sub-agents with their descriptions and branches. The Map page draws all of it, with
  Switchyard's own tasks, around the project each agent works on. These are the tools'
  private formats; see Security.
- **Plans** (`src/plans.ts`): describe a larger goal; an agent reads the project and drafts
  steps, which you edit and approve. Steps without a dependency run at the same time, each
  in its own copy taken from the plan's integration copy, and each finished step is merged
  into it so later steps build on earlier ones. A step that fails or does not merge can be
  retried. Nothing reaches the project until you apply the plan.
- **Schedules** (`src/schedules.ts`): recurring tasks (daily, weekdays, weekly, every N
  hours). A run is skipped while the previous one is still working, and runs missed while
  the daemon was off are not replayed.
- **History** (`src/insights.ts`): every Claude Code and Codex session of the last 30 days,
  wherever it was started, searchable by what you asked, with the command to resume it.
- **How the agents are doing** (`src/stats.ts`, on the Usage page): per agent and kind of
  work, how often the first attempt stood, typical time and tokens. When another agent is
  clearly better at a kind (at least four tasks each), it offers to change the routing.
- **Android app** (`mobile/`, `app/mobile/mobile.html.txt`): a small native shell around the
  mobile interface the daemon serves on the Tailscale address. The shell keeps the pairing
  cookie, knows the computer's address, and explains what is wrong when the computer cannot be
  reached; everything else is the page. `pwsh tools/build-mobile.ps1` builds it and puts it at
  `~/.switchyard/mobile/Switchyard.apk`, served as `/app.apk`.
- **Phone** (`src/remote.ts`): a page served only on the Tailscale address that can watch
  tasks, answer permission requests and stop a task. A phone is paired once with a
  ten-minute, single-use code from Settings and then recognised by a cookie; the address
  itself holds nothing secret. Optional ntfy push notifications, with an access token for
  servers that require one.
- **Updates**: the app checks for a newer signed release when it starts and installs it
  from Settings, refusing while tasks are running.

## Tests

```
bun run test          unit tests and end-to-end flows (about 40 seconds)
bunx tsc --noEmit     typecheck
```

`tests/e2e.test.ts` drives whole flows (tasks, isolated copies, the review loop, plans with
failing and conflicting steps) through `tests/fake-agent.ts`, a stand-in agent that speaks
the real protocol and does what directives in the prompt tell it. `tests/hardening.test.ts`
covers state files, schedules, phone pairing and git output. The `spike/` scripts run the
same flows against real agents.

## Releasing

1. Set the same version in `package.json`, `app/Cargo.toml`, `app/tauri.conf.json` and
   `VERSION` in `src/daemon.ts` (a test fails if they differ), and add it to `CHANGELOG.md`.
2. Commit, then push a tag: `git tag v0.5.0 && git push origin v0.5.0`.

The release workflow builds the installer, signs it and the update, and publishes them with
`latest.json` in this (private) repository. `tools/publish-release.sh <tag>` then copies the
files to the public repository `switchyard-releases`, which is where installed copies look
for updates; the workflow does that itself when the secret `RELEASES_TOKEN` is set.

Executables are signed with a self-signed certificate (`CN=Switchyard`), kept in the Windows
certificate store of the machine that created it and in the secrets `WINDOWS_CERTIFICATE`
and `WINDOWS_CERTIFICATE_PASSWORD`. Windows does not trust such a certificate, so SmartScreen
still asks on a first install; it does let anyone check that a file came from this project. The signing key lives in the
repository secret `TAURI_SIGNING_PRIVATE_KEY` and in `~/.tauri/switchyard.key` on the
machine that created it; whoever holds it can publish updates that installed copies accept,
so keep it private and back it up. Installed copies can only download updates if the
releases are publicly reachable.

To build and install locally instead: `pwsh app/tools/install.ps1`.

## Security

- The daemon listens on `127.0.0.1` only. Every call needs a token that is created at each
  start and stored in `~/.switchyard/daemon.json`; the desktop app never exposes it to its
  own web content.
- Agents run with the permissions of their own configuration. With "ask" set for an agent,
  its permission requests wait for you in the app; with "allow" they are approved
  automatically.
- The usage numbers are read with each tool's stored sign-in, from endpoints those tools
  use themselves. These are not public interfaces and can stop working after an update;
  when that happens the app says so instead of showing old numbers as current.
- To report a problem privately, open a security advisory on the repository.

## Known limits

- The installer is signed with a self-signed certificate, which Windows does not recognise.
- Windows x64 only.
- Plans and isolated copies need a git repository with at least one commit.
- Usage limits and session history depend on the tools' private formats (see Security).
- Not built: a "Conductor" agent selectable in Zed's agent panel, and a Zed extension
  that packages the tools entry.

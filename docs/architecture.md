# How it fits together

```
Zed agent panel (Claude) --MCP--> switchyard mcp --HTTP--> daemon (hub) --ACP--> worker (Codex)
Zed terminal tab: switchyard ui ------------------HTTP------^
```

- **Daemon** (`src/daemon.ts`, `src/hub.ts`): owns the roster, routing, tasks and worker
  processes. Starts on demand, listens on `127.0.0.1` with a per-run token.
- **Workers** (`src/worker.ts`): each task runs one agent over the Agent Client Protocol.
  `resolveLaunch` (`src/config.ts`) starts the newest adapter copy it finds among Zed's
  (`%LOCALAPPDATA%\Zed\external_agents\registry`) and Switchyard's own
  (`~/.switchyard/adapters`, see `src/adapters.ts`), skipping copies marked broken, honouring
  a rollback pin in `adapters/state.json`, and falling back to `npx`. An
  `agents.<id>.command` in the config always wins.
- **Toolchain** (`src/toolchain.ts`): finds the agents' tools and adapters, checks for newer
  releases and applies updates when nothing is using the tool (state in
  `~/.switchyard/toolchain.json`). An adapter update installs into a `.partial` folder that is
  renamed only once it is complete, and the two newest copies are kept for rollback. Routes:
  `GET /toolchain`, `POST /toolchain/check`, `/update {tool|"all"}`, `/rollback {tool}`,
  `/auto {tool, enabled}`, `/models` (ask the adapters again) and `GET /models`.
- **MCP server** (`src/mcp.ts`): `delegate`, `task_wait`, `task_message`, `task_cancel`,
  `list_tasks`, `list_agents`.
- **Dashboard** (`src/tui.tsx`): task tree, live activity, approvals, cancel.

## Desktop app

`app/` is a small Tauri tray app on top of the daemon. It adds no orchestration logic of
its own; every action goes through the daemon's local API.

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
also the CLI and the MCP server). Agent adapters come from Zed if it is installed or from
Switchyard's own copies (installed with npm, which needs Node.js), and are otherwise fetched
with `npx`. After installing on a new PC, open
Settings > Health and copy the shown entry into Zed's `context_servers`.

The interface follows a written set of layout rules (4px spacing grid, one gutter per
surface, a five-step type ramp, fixed control heights); they are at the top of
`app/ui/style.css` and new UI should stay inside them.

Work on the UI in a browser without rebuilding: `bun dev/ui-dev.ts`, then open
`http://localhost:47616/index.html` or `/popup.html` (`UI_PORT` picks another port, `DEMO=1`
shows made-up data).

The app starts the daemon installed beside it. Run from the build folder instead, it
falls back to this repository's source under bun (override with `SWITCHYARD_CLI`).

## Phone

`src/remote.ts` serves a second, much smaller interface on the computer's Tailscale address
only. A phone is paired once with a ten-minute, single-use code and then recognised by a
cookie; only a hash of it is stored. The page (`app/mobile/mobile.html.txt`) is compiled into
the daemon, so it always matches the daemon's version.

The Android app in `mobile/` is a plain Activity with a WebView, no libraries. It asks for
the computer's address on first start (or takes it from a `switchyard://connect` link on the
pairing page) and shows the page. It holds one permission, internet access. In particular it
cannot install packages: Play Protect treats a sideloaded app that can as harmful, and the
app does not need it, because what it shows comes from the computer. When the shell itself
has to be replaced, the page offers the newer one and the phone's browser downloads it.

## Routing

`~/.switchyard/config.toml` holds the roster. Each agent lists the `kinds` of work it is
preferred for and the kinds it must `never` get. A task is routed by, in order: the agent
the manager named, the task's `kind`, then `default_agent`. Naming an agent for a kind it
must never get is rejected with a pointer to the right one.

Other settings: `permissions` (`allow` auto-approves worker prompts, `ask` parks them in
the dashboard), `options` (ACP session options such as mode and effort), `max_depth`
(how deep workers may delegate further), `max_concurrent`, `idle_minutes`.

Restart the daemon after editing the config: `switchyard stop`.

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
- The phone page is served on the Tailscale address only, so it is reachable from your own
  devices and no others. Pairing codes are single-use, expire after ten minutes and are
  withdrawn after five wrong guesses.
- Updates for the desktop app are verified against the project's key before they are
  installed. Android accepts a newer app only when it is signed with the key the installed
  one was signed with.

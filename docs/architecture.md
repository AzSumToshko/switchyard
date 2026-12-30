# How it fits together

```
Zed agent panel (Claude) --MCP--> switchyard mcp --HTTP--> daemon (hub) --ACP--> worker (Codex)
Zed terminal tab: switchyard ui ------------------HTTP------^
```

- **Daemon** (`src/daemon.ts`, `src/hub.ts`): owns the roster, routing, tasks and worker
  processes. Starts on demand, listens on `127.0.0.1` with a per-run token.
- **Workers** (`src/worker.ts`): each task runs one agent over the Agent Client Protocol,
  using the adapters Zed already installed (same versions and logins as the agent panel).
- **MCP server** (`src/mcp.ts`): `delegate`, `task_wait`, `task_status`, `task_message`,
  `task_cancel`, `stop`, `list_tasks`, `list_agents`, `list_live`. A worker's own server gets
  the task tools for what it delegates, `attach_image` and `capture_page`, and no `stop` or
  `list_live`. What the tools and the command line say about a task is written in one place,
  `src/taskview.ts`.
- **Process trees** (`src/procguard.ts`): each agent and check gets a Windows job object of
  its own, so a stop ends everything it started and a crashed daemon takes them all with it.
- **Workers** (`src/worker.ts`): each task runs one agent over the Agent Client Protocol.
  `resolveLaunch` (`src/config.ts`) starts the newest adapter copy it finds among Zed's
  (`%LOCALAPPDATA%\Zed\external_agents\registry`) and Switchyard's own
  (`~/.switchyard/adapters`, see `src/adapters.ts`), skipping copies marked broken, honouring
  a rollback pin in `adapters/state.json`. When there is no copy the task fails and says where
  to install one; an adapter is never fetched as a task starts. An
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

- **Usage gauge** (`ui/src/windows/gauge`): an always-on-top strip with each agent's session
  and weekly usage and the number of working agents. Its position and whether it is shown
  are kept in `~/.switchyard/gauge.json`.
- **Catalina on the screen** (`ui/src/windows/jarvis`, `app/src/jarvis_window.rs`): off until
  turned on (Settings > Catalina, or the button in the sidebar's Catalina box). A transparent,
  always-on-top, unfocusable window with the picture of Catalina and a bubble of what she heard
  and says. Clicks go through it except on the places the page names as solid; the app checks
  the mouse against them a few times a second. Its position and settings are kept in
  `~/.switchyard/jarvis-window.json`.
- **Catalina's display** (`ui/src/windows/display`, `app/src/display_window.rs`): the window with
  the answers that do not fit in a spoken sentence. The daemon decides when it is on the screen; the
  app waits on `GET /voice/display` and opens or closes it, without taking the keyboard. The page
  may read the cards, close itself, stop her speaking and answer her question, and nothing else.
- **Tray icon**: left-click for the quick look (usage rings, running tasks, approve/cancel,
  a quick-task box); right-click for the menu.
- **Main window**: the manager/worker graph, per-task detail (prompt, model, effort, mode,
  tool calls, files, context, cost, live activity), follow-ups, cancel, approvals, a
  new-task form, the usage page and the roster/routing settings.
- **Terminal** (`app/src/terminal.rs`, `ui/src/windows/terminal`): the one part of the app that
  runs programs itself rather than through the daemon, because it is interactive and belongs to
  the person at the screen. Each tab is a pseudo-terminal (the `portable-pty` crate; ConPTY on
  Windows) drawn with xterm.js in a window of its own. A separate window rather than a panel in
  the main one: it can sit beside the app or on another screen, and the main window, which is
  destroyed when closed, can come and go without ending what runs in it. Output is decoded and
  sent in numbered pieces down a channel that the page of the tab's window hands in for that tab
  (`terminal_attach`), and the last 512 KB of each tab is kept, so a window that opens late shows
  everything once. Nothing the app tells a window goes as a Tauri event, which a page may hear
  when it was sent to another window: each window hands in a channel of its own, its feed
  (`app/src/feeds.rs`), for the daemon's state, a tab that was added and the questions it is asked,
  and only the main window has the event API at all (for its own resize and dropped files). Only the Claude, Codex and Cursor tools and a shell can be started; the
  app finds them itself (PATH, then the usual install folders; an npm `.cmd` wrapper is run as
  `node <script>` to keep cmd.exe's quoting out of the way), and session ids are checked before
  they reach a command line. Every tab runs in a Windows job object that ends its process tree
  when the tab closes, when the app quits or updates, and when the app dies. Programs with
  windows of their own started from a tab (`code .`, `start chrome`, Start-Process) and what they
  started are left running when the tab closes or the app quits or updates, as in Windows
  Terminal; they do not count as work in the tab. A browser started without windows
  (`--headless`, as Playwright and Puppeteer run one) is not spared: it and its helpers end with
  the tab, and count as work while they run. The automatic update waits while a tab runs, and
  looks again after the download, right before it installs; unsaved changes in the editor are
  asked about only after the download (`app/src/updating.rs`). Each terminal belongs to one window: the tabs of the terminal window,
  and the plain shells the main window docks under its editor. A window can list, read, write
  and close only its own, which Rust checks on every call.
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
Switchyard's own copies (installed on the Versions page with npm, which needs Node.js). After
installing on a new PC, open
Settings > Health and copy the shown entry into Zed's `context_servers`.

The interface follows a written set of layout rules (4px spacing grid, one gutter per
surface, a five-step type ramp, fixed control heights); they are at the top of
`ui/src/styles/desktop.css` and new UI should stay inside them.

The interface itself is one React and TypeScript codebase in `ui/`, built by bun
(`ui/build.ts`) into `ui/dist/desktop`, which the app shows, and `ui/dist/phone/index.html`,
which the daemon serves to phones. Each window is a page of its own (`ui/desktop/*.html`);
each is granted only the commands it uses (`app/build.rs`, `app/capabilities`). The interface
typechecks against the daemon's own types, so a change to what the daemon answers shows up as
a type error in the page that reads it. `ui/README.md` has the conventions.

Work on the UI in a browser without rebuilding the app: `bun dev/ui-dev.ts`, then open
`http://127.0.0.1:47616/index.html` or `/popup.html` (`PORT` picks another port, `DEMO=1`
shows made-up data).

The app starts the daemon installed beside it. Run from the build folder instead, it
falls back to this repository's source under bun (override with `SWITCHYARD_CLI`).

## Phone

`src/remote.ts` serves a second, much smaller interface on the computer's Tailscale address
only. A phone is paired once with a ten-minute, single-use code and then recognised by a
cookie; only a hash of it is stored. The page (`ui/src/phone`, built into the single file `ui/dist/phone/index.html`) is compiled
into the daemon, so it always matches the daemon's version. It is sent with a content policy
that names its own script and style by their hashes, so nothing else can run in it.

Its Settings screen is drawn from the list the daemon sends (`GET /api/settings`), so a setting
added to `src/settings.ts` appears on the phone and in the desktop's search without further work.

The Android app in `mobile/` is a plain Activity with a WebView, no libraries. It asks for
the computer's address on first start (or takes it from a `switchyard://connect` link on the
pairing page) and shows the page. It holds seven permissions (`mobile/app/src/main/AndroidManifest.xml`):
internet access and the network's state, to reach the computer; showing notifications; a
foreground service and its special-use type, the connection to the computer that notifications
arrive through; starting again after the phone restarts; and asking once to be left out of
battery optimisation, so that connection survives the phone idling. In particular it cannot
install packages: Play Protect treats a sideloaded app that can as harmful, and the app does
not need it, because what it shows comes from the computer. When the shell itself has to be
replaced, the page offers the newer one and the phone's browser downloads it.

Over plain http the app talks only to a Tailscale address (100.64.0.0/10 or a `*.ts.net`
name) or to the phone itself (127.0.0.1, for the emulator through `adb reverse`); any other
http address is refused before a page is loaded, a cookie sent or the wake relay's secret
used. https is taken from any host. Android's network security config cannot name address
ranges, so this is checked in the app's code (`Net.java`). The pairing cookie is renewed by the
computer once a day while the phone is used (`src/remote.ts`), so a phone in use stays paired.
Allowing a permission request from a notification or a widget needs the phone unlocked: through
Android's own setting from Android 12, and through `UnlockActivity` on Android 11. The app's
data is left out of cloud backups and device transfers.

Waking the computer is the one thing the app does without the page, because a sleeping computer
cannot serve it. While the computer is on, the app copies what waking needs (`GET /api/power`: the
wired adapter's MAC and broadcast address, and the wake relay's address and secret). To wake it,
the app broadcasts a magic packet on the Wi-Fi it is on, and posts to the relay, a small Python
server on an always-on Linux machine on the home network (`tools/wake-relay`), which broadcasts it
there. A broadcast cannot cross Tailscale, so the relay is what makes waking work from away.
## Voice (Catalina)

```
microphone -> speech service (Python) --JSON lines--> daemon (src/jarvis.ts) --claude -p--> Claude
                    ^ speak, mute, push-to-talk <--------'   '--> daemon's own API (tasks, stop, sleep)
```

- **Speech service** (`voice/jarvis_voice.py`): one Python process. Silero VAD cuts the
  microphone's audio into utterances; each is transcribed with Whisper (faster-whisper,
  CTranslate2, GPU with a CPU fallback) or GovorBG (ONNX, on the processor) and checked for the
  wake word; the command after it is sent as `final {text, lang}`. It also speaks replies: with a
  voice of this computer (Piper, or one of the packs in `voice/packs.json`), or with Edge TTS
  when chosen. Voices that need the graphics card run in a child process with an environment of
  its own (`voice/gpu/worker.py`), so PyTorch is only there for who downloads one. Audio
  stays in memory for one utterance. It ends when its stdin closes, so it never outlives the
  daemon.
- **Supervision** (`Supervisor` in `src/jarvis.ts`): started when `[voice] enabled = true` and
  voice is installed; restarted after a crash with a pause that doubles up to a minute; not
  retried after a fatal error (no model, no microphone) until the settings change. It is in the
  daemon's job object, like the agents.
- **Brain**: each command goes to `claude -p` (Haiku, low effort, no tools, no settings, a JSON
  schema for the answer) with a short summary of the state and the last few exchanges. One such
  process is kept open between commands (`src/jarvis-brain.ts`) and replaced when the five minutes
  of conversation it remembers are over; when it fails, one is started for the command. The
  answer is what to say and at most one action, which the daemon carries out through its own
  local API with its own token. Stopping and sleeping wait for a yes, and so does
  setting an agent to work unless `confirm_tasks` is off. Endpoints that this
  version does not have (`/live/stop`, `/power/sleep`) are answered with "not available".
- **Installing** (`POST /voice/install`): the service's files are compiled into the daemon and
  written to `~/.switchyard/voice/app`; uv makes the environment from the bundled lock file
  (adding the CUDA libraries when the card's own cannot be found), then the model and voices
  are downloaded. The running service works offline (`HF_HUB_OFFLINE=1`).
- **More voices and models** (`Voices` in `src/jarvis-voices.ts`): one download at a time, the
  others wait. What can be fetched is a fixed list in this repository, each file of a pack with
  its size and SHA-256; a request names an entry, never an address.
- **The picture of Catalina** (`ui/src/components/jarvis-avatar`): `state.ts` turns `GET /voice`
  into one of twelve states (offline, starting, sleeping, woken, listening, thinking, speaking,
  confirm, acting, done, error, muted); `renderer.ts` draws it with WebGL 2 and two small
  shaders, at most 20 pictures a second while it sleeps, none while muted, off or hidden, and
  60 while something happens. Without a graphics card, or with reduced motion, a flat SVG
  (`FlatJarvis.tsx`) is shown. The daemon adds `rev` and `signals` to the status
  (`src/jarvis-signals.ts`), and `GET /voice?since=<rev>` waits for the next change. The
  speech service reports how loud each sentence is (`loudness`, a digit every 50 ms) just before
  it plays, and the mouth follows it; when the user stops Catalina, it closes at once.
- **API**: `GET /voice`, `GET /voice/mics`, `POST /voice/{enable,disable,mute,unmute,stop,say,install,ptt,confirm,command}`;
  memory, reminders and the owner's voice have their own, listed in [jarvis.md](jarvis.md) with
  the settings and events.
- Measure it without a microphone: `bun dev/voice-test.ts --speak clip.wav ...` runs recorded
  commands through the service and the brain and reports times, without acting on anything.

## Coordination

`src/coord.ts` keeps, per project (`projectRoot` in `src/roots.ts`), who is working there, the
files each one claimed, and the messages between them; the daemon serializes every change, so
there are no races between agents. State is in `~/.switchyard/coord.json` and bounded: 500
claims, 300 messages (a day at most), 300 agents heard of by their hooks.

- **Who is who.** A task is `task:<id>`, recognised by its scoped token. A session started
  elsewhere is `claude:<session id>`, `codex:<thread id>` or `cursor:<conversation id>`, and a
  sub-agent `claude:<session>/<agent id>`. Claude Code tells its MCP servers the session in
  `CLAUDE_CODE_SESSION_ID`; Codex sends it with each tool call (`_meta`). Without either, a
  tool call may say who it is with `as`, else it is taken to be the newest live session of
  that tool in the project. A session and its sub-agents, and a task and whoever delegated it,
  count as one team: their claims never clash.
- **Claims** last 30 minutes (up to 4 hours when asked), are renewed every few seconds while
  their agent works, and end when it ends: a task when it settles, a session at its
  `SessionEnd` hook or when its log shows it gone. A file an agent edits is an implicit claim
  for 15 minutes. Claims in two copies of a project (isolated worktrees) are shown but do not
  refuse each other.
- **Messages** are delivered once per recipient: through the `inbox` tool, in hook output, and
  at the start of a task's next turn. Broadcasts to a project last an hour.
- **Routes.** `POST /coord/peers|claim|release|send|inbox` (MCP tools; a worker's scoped token
  may call these, as itself), `POST /coord/hook {tool, event, input}` (full token only),
  `GET /coord[?project=]`, `POST /coord/post {to, message, project}` (from you),
  `POST /coord/clear {id}`, `GET|POST /coord/setup {action, tool}`. `/state` carries
  `coord: {claims, conflicts}` for the map.
- **Hooks.** `switchyard hook <tool> [event]` (`src/hook.ts`) reads the event from stdin,
  asks the daemon within 220 ms (`SWITCHYARD_HOOK_MS`), prints what the daemon answers and exits
  0. Any failure (no daemon, a slow one, bad input) prints nothing: the agent goes on as if
  there were no hook. It is started before the rest of the command line is loaded, so it costs
  about a Bun start. The answer per tool: Claude Code gets `additionalContext` (and
  `permissionDecision` `ask` or `deny` in the stricter modes); Codex the same without `ask`;
  Cursor `additional_context` after an edit and `permission: deny` before one only when the
  mode is `block`, since its `preToolUse` cannot show text otherwise.
- **Installer** (`src/hooksetup.ts`, `switchyard coord install|remove|status [--tool]
  [--dry-run]`): reads the settings file, adds or replaces only Switchyard's entries (those
  that run `switchyard … hook <tool>`), keeps every other key and hook, the file's indentation
  and final newline, writes a dated copy beside it first (the newest five are kept) and writes
  atomically. A file it cannot parse is left alone. Files: Claude Code
  `%CLAUDE_CONFIG_DIR%\settings.json` or `~/.claude/settings.json`; Codex `%CODEX_HOME%\hooks.json`
  or `~/.codex/hooks.json`; Cursor `~/.cursor/hooks.json`.

## Memory

`src/memory.ts` keeps the notes, `src/memoryagent.ts` decides what agents see of them and when.

- **Files.** A note is one Markdown file with a header (`~/.switchyard/memory/<project>/<id>.md`,
  `global/` for those that hold everywhere), so it can be read and edited with anything, Obsidian
  included; the daemon looks for changes every few seconds, and header lines it does not know
  stay. The id is the file's name and what `[[links]]` use; it never changes. Earlier versions are
  in `.history/<id>/`, deleted notes in `.trash/`, how often agents read each note in `.usage.json`.
- **Finding.** Words are weighed by how rare they are (BM25, the title, tags and files counting
  more), in memory, with no model and no network: a question over a thousand notes takes
  milliseconds. The same weights find notes that say much the same, which is how an agent about to
  save a second note on a subject is shown the first, and what the map draws as "similar".
- **Who sees what.** A caller sees the notes of its project (`projectRoot`, so an isolated copy
  counts as the project it was made from) and the global ones, never another project's. Agents
  may not change pinned notes or the journal. Only a task's turn the app asked for, or the app
  proven by its proof, writes or changes the global notes; anyone else with the daemon's token (the
  command line, a tools server, any program) keeps to its project. A note an agent writes is
  signed with its name as `agent-<name>` unless it is a known agent, so no name it gives itself
  reads as the user's or Switchyard's.
- **When.** `hub.memoryBrief` puts pinned and fitting notes in the brief, up to `brief_chars`.
  After a turn that changed files or used many tools, and in which nothing was saved,
  `hub.remember` sends one more message in the same session (phase `remembering`); only the memory
  tools are allowed in it, and its words do not become the task's result. Outside sessions
  are told through the hooks of [Coordination](#coordination).
- **Routes.** `GET /memory`, `/memory/note`, `/memory/search`, `/memory/brief`, `/memory/trash`,
  `/memory/import`; `POST /memory/save|delete|restore|revert|import` for the desktop app alone.
- **Instructions.** `src/prompts.ts` holds every text sent to agents, with `{{names}}` filled in when
  it is sent. A text that must keep something to work (a verdict line, `{{task}}`) is refused
  without it. `GET /prompts`, `/prompts/preview`; `POST /prompts/save|reset` for the desktop app alone.
- **The graph** (`ui/src/desktop/memory/GraphView.tsx`, `graph/`). `graph/layout.ts` settles the
  notes of each project with d3-force-3d in two dimensions, notes of one type leaning to the same
  side, then pushes the cards apart as rectangles so none overlap, and packs the regions to the
  shape of a window. `graph/draw.ts` draws it on a 2D canvas in the colours of the theme and takes
  the pointer. How near the view is decides what a note is: a dot, a badge with its name, or a
  card. What was moved by hand stays until the window is closed.
- **What both pictures share** is in `relations.ts`: links, unwritten notes, what the filters leave.
- **The universe** (`ui/src/desktop/memory`). `layout.ts` places the notes with d3-force-3d before
  anything is drawn: a tilted disc per project, a round cluster in the middle for what holds in
  every project. The same notes give the same sky, filters dim or hide notes without moving the
  others, and one more note only nudges its neighbours. `space/engine.ts` draws it with three.js
  and knows nothing of the page; `space/shaders.ts` has the sky, the galaxies and the stars, all
  worked out from noise, so no picture is loaded. `UniverseView.tsx` decides what is lit, where the
  camera goes and which names fit.
- **What it costs.** It draws every picture only while something moves, about 30 a second while
  space drifts, about ten while another window is in front, and none when the drift is off or the
  system asks for less motion. A computer that cannot keep up gets a less sharp picture, a step at
  a time. Without a usable graphics card the page says so and offers the list.

## Docker

`src/docker/` asks Docker's engine over the named pipe it listens on and keeps what it says current by
listening to its events; the desktop's Docker page and the agents' docker tools both ask it. How it
works, and how Docker Desktop's window stays closed, is in [docker.md](docker.md).

## Blender

`src/blender/` keeps a Blender per agent, spoken to over its standard input, and a line of renders in
Blenders of their own; the tools in `src/toolbox/blender` and the Computer page's Blender tab ask it.
See [blender.md](blender.md).

## Tools for agents

`src/toolbox/` is the browser and the tools agents work with ([browser-mcp.md](browser-mcp.md)
lists them). The state is the daemon's: the MCP server an agent starts (`switchyard tools mcp`,
`src/toolbox/mcp.ts`) only forwards each call to `POST /tools/call/<name>`, so it can come and
go, and a restarted daemon picks up where the last one stopped.

- **Engine.** The daemon starts the Edge or Chrome already on the computer without a window and
  speaks the DevTools protocol to it over one WebSocket (`cdp.ts`). No library sits in between
  and nothing is downloaded: Playwright's library did not start a browser under Bun here (the
  launch hung, from source and compiled), and would have added about 7 MB and a second process
  model for what is JSON over a socket. A helper process in Node was ruled out for the same
  reason the daemon is one executable. The cost is that waiting, targeting and snapshots are
  Switchyard's own code: `page.js.txt` runs inside each page in a world of its own (the page's
  scripts cannot see or change it) and reads the page, hands out refs and checks that an
  element can be acted on; `snapshot.ts` turns what it read into text, finds a target and says
  what changed, with no browser involved, which is what the unit tests cover.
- **Who is who.** A worker's call carries its task's scoped token, so it is `task-<id>`
  whatever it says. Any other caller holds the daemon's token and names its session: the id
  Claude Code or Codex gives it (the same one coordination knows it by), else one per MCP
  process. That key picks the browser context (`Target.createBrowserContext`: own cookies,
  storage and cache), the output folder, and the servers a caller may see and stop. Tab ids and
  refs mean nothing outside their owner. One browser process serves all callers; a named
  profile gets a process of its own with its folder in `~/.switchyard/browser/profiles/`.
- **Lifetime.** A browser context closes two minutes after its task ends, after 30 idle minutes,
  on `close_all`, or with the daemon; the browser and every server started with `serve_start`
  are tied to the daemon's process and die with it. Each caller's open addresses and cookies
  are written to `tools/<key>/browser.json` a moment after they change and put back on its
  next call after a restart, with a note that refs and typed text are gone. Outputs older than
  seven days are removed.
- **Servers** (`serve.ts`): the command runs in a shell in the caller's folder with `PORT` set
  (and `{port}` replaced), counted as up when the port answers or a line of output matches.
  `hub.onSettled` stops a task's servers; while they run they are among the task's waits.
- **Registering** (`install.ts`): each program's file is edited as text, so comments, key order
  and indentation stay: one entry named `switchyard-tools` is added, replaced or removed, a
  copy of the file as it was is kept beside it, a file that cannot be read is left alone, and
  nothing else in it is touched. Playwright's server is pointed out when it is registered in the
  same file, with how to turn it off; that is left to you.
- **Routes**: `POST /tools/call/<name> {args, caller}`; `GET /tools/view` (browsers, servers,
  open questions), `GET /tools/frame?key=` (what a browser shows now), `POST /tools/browser/stop
  {key}`, `/tools/serve/stop {id}`, `/tools/asks/answer {id, answer}`; `GET /tools/setup`,
  `POST /tools/setup/install|remove {targets}`; `GET /tools/playwright`. A scoped token reaches
  `/tools/call/*` only. Installing, removing and answering a question are done for the desktop
  app alone (`ownerOnly` in `src/peer.ts`), whoever holds the token.

## Editor

The Code page is an editor for the folders you open: a file tree, tabs and split panes, search
across files, git, and language servers. [editor.md](editor.md) is its own page: how it is built,
what comes from Zed and what is not there yet. In short:

- **The daemon does everything that touches the disk or runs a program** (`src/ide/`, routes
  under `/ide/`): listing, reading and writing files, watching for changes, finding and searching,
  git, and starting language servers and passing their messages along. Every path is made into
  the file system's own spelling and must lie inside a folder that is open in the editor; the
  open folders are kept in `~/.switchyard/ide.json`.
- **The page draws and edits** (`ui/src/desktop/code/`): CodeMirror 6 for the text, tree-sitter
  compiled to WebAssembly for the syntax tree, and Zed's own queries, themes, icons and keymap
  (`ui/zed/`) on top.
- **There is no socket between them.** The daemon answers plain requests, so what arrives on its
  own (a file changed on disk, a language server's message) is fetched by a request that waits up
  to 20 seconds for something to give back (`GET /ide/events`, `GET /ide/lsp/receive`).
- **Agents and the editor share the folders.** A file an agent changes is reloaded in the editor
  when it has no unsaved edits, and marked as changed on disk when it has; a save is refused
  when the file is no longer what was opened, and the editor offers to compare.
- **The agent panel is a view of a task.** A conversation started beside the code is created,
  followed and answered through the same routes as any task, so Tasks and the Map show it and
  can stop, answer or continue it; the panel adds nothing of its own to the daemon but the
  agent's request to show a file (`open_for_user`, an event the page hears like a file change).
- **Shells under the editor** belong to the main window (`terminal_dock`); see the terminal
  above for why an agent's conversation is never one of them.
- **For the desktop app only.** Every `/ide/` route, reading included, is refused to a program
  that only holds the token (see Security).

## Routing

`~/.switchyard/config.toml` holds the roster. Each agent lists the `kinds` of work it is
preferred for and the kinds it must `never` get. A task is routed by, in order: the agent
the manager named, the task's `kind`, then `default_agent`. Naming an agent for a kind it
must never get is rejected with a pointer to the right one.

Other settings: `permissions` (`allow` auto-approves worker prompts, `ask` parks them in
the dashboard), `options` (ACP session options such as mode and effort), `max_depth`
(how deep workers may delegate further), `max_concurrent`, `idle_minutes`.

Restart the daemon after editing the config: `switchyard shutdown`.

## Security

- The daemon listens on `127.0.0.1` only, and answers only requests addressed to that
  address. Every call needs a token that is created at each start and stored in
  `~/.switchyard/daemon.json`; the desktop app never exposes it to its own web content.
- The token is not enough for what keeps agents in check. Changing the settings, answering or
  switching off an agent's permission requests, applying or committing its work, pairing a
  phone, installing tools, power and voice are done only for the desktop app and the daemon
  itself: the daemon looks up the process behind the connection and checks its executable
  (`src/peer.ts`). The command line and the MCP server keep everything else. This stops an
  agent that reads the token and calls the API; it does not separate agents from your Windows
  account. Security reports go privately to the maintainer ([SECURITY.md](../SECURITY.md)).
- A worker's own token reaches only its own tasks, and what it may send when it delegates is
  a fixed list of fields: it cannot give a sub-task more freedom than it has itself.
- Work started or continued with the token but not from the app asks before it acts: a task, every
  step of a plan (retries too), and the reviewer and the fix turns of a build, review and fix loop
  that such a message started. A turn that hit a usage limit goes on after it the same way.
- Agents run with the permissions of their own configuration. With "ask" set for an agent,
  its permission requests wait for you in the app, and so does the project's check before it
  runs; only "allow" approves them automatically.
- The terminal window runs the agents' own tools and a shell with your permissions, as any
  terminal would. The app's web content can only name one of those tools and a folder; the
  executable is chosen by the app.
- The usage numbers are read with each tool's stored sign-in, from endpoints those tools
  use themselves. These are not public interfaces and can stop working after an update;
  when that happens the app says so instead of showing old numbers as current.
- Catalina sends the words said after her name to Claude, with a short summary of what is
  running (titles, project names, limits), and, with the online voice chosen, the reply's text
  to Microsoft. A spoken command that starts or messages a task, stops one or puts the computer
  to sleep is carried out only after a spoken yes to a question Catalina words herself. The microphone's audio is never written to disk, and
  muting closes the microphone.
- To report a problem privately, open a security advisory on the repository.
- Coordination hooks run in the agents' own processes with your permissions. The hook command
  only talks to the daemon on `127.0.0.1`, with the token from `~/.switchyard/daemon.json`;
  `/coord/hook` needs that full token, so a worker's scoped token cannot speak for another
  agent, and a worker's coordination calls are always taken as its own task. What a hook prints
  is text Switchyard wrote from the agents' claims and messages; messages are clipped and shown
  as a message from that agent, not as an instruction from you. Hooks fail open: they never
  stop an agent unless you chose `block` (or `ask`, which asks you). Installing and removing
  touch only Switchyard's own entries and keep a copy of the file; Codex additionally asks you to
  trust new hooks.
- The agents' browser (`src/toolbox`) reaches what this computer reaches: any web address,
  `localhost` and the local network included, as the agents' own shells already do. Files it
  opens only from the caller's project folders. Each caller's cookies and storage are its own;
  one agent cannot read another's tabs, pictures, servers or questions, and a worker cannot
  claim to be another task. The browser's debugging port listens on `127.0.0.1` on a port picked
  at start, and the browser runs with a profile under `~/.switchyard/browser`, never yours: it
  has none of your sign-ins, extensions or history. Cookies kept for a restart are in
  `~/.switchyard/tools/<caller>/browser.json`; a named profile is shared by every agent that asks for it by name, and keeps its sign-in on disk until
  you delete its folder. Outputs are written under `~/.switchyard/tools/<caller>/`, and a copy
  only inside the caller's project. `screen_capture` and `clipboard` show an agent what is on
  your screen and clipboard, and `http_request` sends what the agent gives it: they are for
  agents you already let run commands as you. `ask_user` answers are taken from the app only.
  The page script and axe-core (MPL-2.0, unchanged, inside the executable) run in the page; no
  page content is sent anywhere but back to the agent that asked.
- The phone page is served on the Tailscale address only, so it is reachable from your own
  devices and no others. A paired phone can do what the desktop app can, in any project the
  computer knows; the folder list is a convenience, not a boundary. Of the settings it changes only
  those `src/settings.ts` lists for it, and what gives agents more freedom it can take back, not grant. A picture of the screen is
  given only while that is switched on, and a forgotten phone is disconnected at once. Pairing codes are single-use, expire after ten minutes and are
  withdrawn after five wrong guesses.
- The wake relay (`tools/wake-relay`) listens only on its machine's Tailscale address, and the
  installer stops when there is none. It wakes only the MAC addresses it was installed with, only
  for a caller with the shared secret (compared in constant time), at most once every few seconds,
  and locks an address out for a minute after five wrong secrets. The secret is kept in
  `~/.switchyard/wake.json` and in the relay's own settings file (both readable by their owner
  only), is never shown by the desktop page, and is given to paired phones only. The worst a stolen
  secret allows is waking the computer. Allowing the network adapter to wake the computer needs an
  administrator; Switchyard writes the script (`~/.switchyard/wake-fix.ps1`) and Windows asks before
  it runs; the elevated PowerShell runs it only if it still has the hash Switchyard wrote.
- Updates for the desktop app are verified against the project's key before they are
  installed. Android accepts a newer app only when it is signed with the key the installed
  one was signed with.
- The editor's routes (`/ide/*`) read and write your files, so they are for the desktop app
  alone, reading included: an agent that holds the token cannot use them to read a folder it was
  not started in. They reach only the folders open in the editor, links and `..` followed first,
  and never a path on another computer. The app proves itself once per daemon
  (`POST /owner/session`, answered only to the app's own executable) and shows that proof with
  each request, because looking up the calling process for each of the editor's many requests
  is slow; the proof stays in the app's Rust side, like the token. Language servers are started
  by the daemon from Zed's installation or the `PATH`, never downloaded; some of them
  (rust-analyzer, with a project's build scripts and macros) run code from the project they are
  pointed at, as they do in any editor, and there is no question about trusting a folder yet.
  What a server sends for a hover is reduced to plain tags with no attributes before it is shown.

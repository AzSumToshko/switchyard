# Features

What Switchyard does, with the file to start reading in for each.

- **Isolated copies**: a task can run in its own git worktree and branch
  (`~/.switchyard/worktrees`), so parallel agents cannot overwrite each other. Nothing
  reaches the project until you press Apply, which adds the changes as uncommitted edits
  and is refused, changing nothing, if they no longer fit. Agents can ask for this with
  `delegate(isolate: true)`.
- **Docker** (`src/docker`, `ui/src/desktop/docker`, [docker.md](docker.md)): the Docker page does
  what Docker Desktop's window is for (containers, stacks, logs, terminals, files, images, volumes,
  networks, builds, disk use, events, the engine itself), so that window can stay closed. Agents get
  it as tools (`src/toolbox/docker`), and a container that fails can be handed to an agent with
  everything it needs to find out why.
- **Blender** (`src/blender`, `src/toolbox/blender`, [blender.md](blender.md)): agents model, texture, rig,
  animate, simulate and render in a Blender of their own, step by step, with a picture from any side
  whenever they ask; the Computer page shows each scene and its renders.
- **Changes**: every file edit an agent reports is kept as before/after text and shown as
  a diff per file.
- **Reports** (`src/report.ts`, the Report tab in `ui/src/desktop/tasks/Report.tsx`): every task that ends
  (done, failed or stopped; a review loop once the loop ends) gets a report in
  `~/.switchyard/reports/<task id>/`: a short summary and how to try the change, written by the
  helper agent (Claude when it has quota, made from the facts when no agent can), the changed
  files with their diffs and commits, the project's check and the test commands the agent ran,
  the before and after pictures and every picture the agent attached (the preview page is
  photographed for it when nobody did), and the full activity log, with what each tool was given
  and gave back and how long it took, as `log.jsonl` and `log.md`. `report.json` lists every part
  and whether it was made, failed or had nothing to show; `report.html` is the whole report as one
  file. Reports are made in the background, one at a time, with time and size limits, and never
  hold up or fail a task; one cut off by a restart is made on the next start. Any finished task,
  old ones included, can have one made from the Report tab or the phone. Finish notifications
  carry its one line, and worker briefs ask agents to photograph visible work.
- **What a report leads with** (`src/reportkit.ts`, `src/reportshots.ts`): the kind of work is
  read from the prompt, the files, the commands and the agent's last message (a deploy or release
  command makes it a deploy; fix words a bug fix; only docs, docs; new or visible files a
  feature), and the helper agent may correct it. Links are taken from the last message and from
  command output (only deploy, release and pull request commands count for outside addresses),
  each once, live ones first and named for what they are. A bug fix lists the cause and the line
  ranges of each change; a deploy its version, tags, servers and services, and how to check it is
  live. The helper agent is asked for HEADLINE, KIND, SUMMARY, CAUSE, TRY and OPEN; each falls
  back to one made from the facts. Automatic screenshots (desktop 1280 px, phone 390 px, through
  the toolbox's browser) try, in order: a live link, a server the task left running or a local
  address it printed that still answers, the project's preview page, its dev server (started
  through the toolbox's server tool for a known setup, and always stopped again), and a page on
  disk; they stop after about 90 seconds and are skipped for tasks another task started.
  Everything a report writes goes through `redact()`, which takes out tokens, keys, passwords
  and credentials in addresses.
- **Reports of outside sessions** (`src/turnlog.ts`): a Claude Code or Codex session started
  elsewhere gets a report when it was busy, then waits for its user with its log unchanged for 20
  seconds, and that turn edited files or deployed, released, pushed or opened a pull request.
  The turn is read from the session's log: the prompt, the final message, each edited file with
  its text before the turn, commands with their output and exit codes, what its sub-agents did,
  and screenshots it took. Sub-agents never get their own. The report has an id of its own
  (`out-…`), is listed by `GET /reports/sessions` (`?live=<agent id>`, `?since=<ms>`), shows on
  the session's map panel and on Today, and is announced as "Report ready" on the computer and
  the phone (unless notices about outside sessions are off).
- **Reviews**: any finished task can be handed to another agent for review; the review is
  listed under the task, and its findings can be sent back to the original agent's session.
- **Limit-aware routing**: an agent whose subscription limit is used up is skipped when
  another agent may take the work. `list_agents` tells managers the same. Without a limit
  reading (reading is off, or failed), an agent whose last task ran into its limit in the
  last 20 minutes is skipped the same way; named explicitly, it is still used.
- **Tools for managers** (`src/mcp.ts`, `src/taskview.ts`): the MCP server that Claude Code,
  Codex, Cursor and Zed's agents use. `delegate` (with `context_files` to read first, and a
  call repeated after a timeout getting the task already started instead of a second one),
  `task_wait` on one task or several (any or all; when time runs out it says what each is
  doing instead of failing, and a question or pause it already reported does not end the next
  wait), `task_status` (the current command and for how long, quiet time, plan), `task_message`
  (with `interrupt` to redirect a working task), `task_cancel`, `stop` (a task, `all`, or an
  agent running outside Switchyard, through `/live/stop`), `list_live`, `list_tasks`,
  `list_agents`. Results say what changed, how the check went, where isolated work is, what
  to do next, and link the written report when there is one. The default wait fits each
  client: about four minutes for Claude Code, 45 seconds for clients that give a tool call a minute.
- **Command line** (`src/cli.ts`): `run`, `ps`, `status`, `logs -f`, `wait`, `message`,
  `stop`, `report`, `open`, with `--json` and exit codes scripts can tell apart.
- **Stopping for real** (`src/procguard.ts`, `src/worker.ts`): on Windows every agent and
  every check runs in a job object of its own. Stopping a task ends the whole tree at once,
  including processes whose parent has already exited (which `taskkill /T` cannot find);
  if the daemon dies, Windows ends the trees with it. A stop while the agent is still starting
  ends it at once, a cancelled task's agent is not kept waiting for a follow-up (the session
  is resumed when one comes), and a check that leaves a server running still finishes.
- **Cursor**: its agent CLI speaks the protocol itself (`cursor-agent acp`) and is found in
  Zed's registry, in Cursor's own install folder or on PATH. When it is missing, Health and
  `list_agents` say how to install it, and no work is routed to it.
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
- **Usage between readings** (`src/activity.ts`): Anthropic's usage endpoint asks for a pause
  when it is read often. Between its answers the Claude limits move with what this computer uses,
  counted from Claude Code's session logs as they grow and converted to percent at a rate learned
  from the readings themselves. Such values are marked as estimated and replaced by the next
  reading; use on other devices only shows at that reading.
- **Forecast** (`forecast` in `src/usage.ts`): when a limit is reached at the pace of the
  last half hour, if that is before it resets.
- **Cleanup** (`src/leftovers.ts`): leftover working copies, branches and servers. It only
  ever removes an item it has itself just listed.
- **Today** (`src/digest.ts`): the day's conversations, finished tasks and commits per project.
- **Live agents and the map** (`src/live.ts`, `ui/src/desktop/map`): agents Switchyard did not
  start are found by reading the ends of the session logs Claude Code and Codex write
  (`~/.claude/projects`, `~/.codex/sessions`): a log written to in the last minutes is a live
  session, its last lines say what it is doing, and Claude Code's `subagents` folders give
  the sub-agents with their descriptions and branches. The Map page draws all of it, with
  Switchyard's own tasks, around the project each agent works on. These are the tools'
  private formats; see Security.
- **Which sessions are really open** (`src/live.ts`, `src/procs.ts`): a fresh log is not
  enough. Claude Code writes a file per running session (`~/.claude/sessions/<pid>.json`)
  with its process id, start time and whether a turn is in progress; a session whose process
  has ended is dropped with its sub-agents, and that busy or idle beats a guess from the log.
  The pid is only believed when the process started exactly when the file says (a reused pid
  started later). A session with no such file counts only while its log is under two minutes
  old; where the folder does not exist the logs alone decide, as before. A thread closed in
  Zed (`sidebar_threads.archived` in Zed's database) leaves at once; Codex threads archived in
  `~/.codex/state_*.sqlite`, and every Codex session when no Codex program runs, leave too.
  Both databases are opened read-only. A session waiting for you leaves the map after ten
  minutes without activity (the time a short break takes; it stays in History). **Dismiss**
  takes one off the map sooner; it comes back as soon as it is busy again (kept in
  `~/.switchyard/dismissed.json`). The session of a task that was cleared away is not shown as
  an agent of yours while it waits.
- **What an agent waits on** (`src/waits.ts`): the tool calls an agent started that have not
  come back (Claude Code `tool_use` without its result, Codex calls without their output, the
  commands it left running in the background, a Switchyard task's unfinished commands, its
  project check and its reviewer) are drawn on the map as small cards under the agent, each
  named by its command, marked test, build, lint, typecheck, install, web and so on, with how
  long it has run. An agent waiting on a long command is not called quiet. The agent's panel
  and the phone list the whole commands.
- **Stopping agents Switchyard did not start** (`src/outside.ts`): **Stop session** ends a
  Claude Code session's process and everything under it (`taskkill /T`), after checking the
  pid against the session's file and its start time; when that cannot be confirmed nothing is
  ended and the answer says why. A sub-agent has no process of its own, so stopping it stops
  its session, and the button says so. A Codex session can be stopped when it runs in a
  terminal and one Codex program can be told to run it. **Stop command** ends one command
  only: the shell under the session's process whose command line matches it, or failing that
  the one that started when the command did. Daemon routes: `POST /live/stop {id}`,
  `/live/stop-wait {id, waitId}`, `/live/dismiss {id}`, `/live/undismiss {id}`; `GET /live`
  lists `waits` and `pid` per agent. The phone has the same buttons, each confirmed first.
- **Agents working together** (`src/coord.ts`, `src/hook.ts`, `src/hooksetup.ts`, the
  Coordination page in `ui/src/desktop/pages/CoordPage.tsx`): every agent working on a project knows about the
  others there, Switchyard's tasks and sessions started in Zed, a terminal or Cursor alike. An
  agent can **claim** the files it is changing (paths or globs such as `src/ui/**`, with a
  reason); a claim lasts 30 minutes, is renewed while the agent works and ends with it. A claim
  on a file another agent holds is refused, and the holder is told who asked; editing a file is
  an implicit claim for 15 minutes. Agents send each other **messages** (to one agent, a task id,
  or `all` in the project), each delivered once. Tools: `peers`, `claim`, `release`, `send`,
  `inbox` in the MCP server. Workers get the others in their brief and messages at the start of
  their next turn; when two edit the same file, both are told. Sessions outside Switchyard take
  part through hooks (`switchyard coord install`, or Settings > Agent coordination): at start
  and at each prompt they hear who else is working and what is claimed, before an edit they are
  warned about a file someone else holds (or asked, or stopped: `coordination_mode` = `warn`,
  `ask`, `block`), and after it the edit is recorded. A hook answers within about a quarter of a
  second and, if Switchyard is not running, does nothing. The map shows each card's claims and
  draws two agents reaching for the same file; the Coordination page lists who is working,
  their claims (which you can clear) and their messages, and lets you write to one agent or all
  of them; the phone shows the same in short. Codex runs new hooks only once you trust them
  (`/hooks` in Codex). Cursor's hooks can warn only after an edit; set to stop, they refuse it.
- **Memory** (`src/memory.ts`, `src/memoryagent.ts`, the Memory page in `ui/src/desktop/memory`,
  Settings > Memory): one long-term memory for all agents. Notes have a type (preference,
  decision, trap, how-to, knowledge, reference), tags, the files they are about, and `[[links]]`
  to each other; each belongs to a project or holds everywhere. A task is told of the pinned
  notes and those that fit its prompt; `memory_search`, `memory_read`, `memory_save`,
  `memory_edit` and `memory_forget` do the rest, without asking for permission unless Tool
  permissions say otherwise. A task that did real work and saved nothing is asked once at its end what is
  worth keeping; its report stays the report of the work. A journal per project gets a line for
  each task. Sessions with Switchyard's hooks are told of the notes at their start, and of the
  ones about a file when they change it. Deleted notes wait in a trash, and earlier versions are kept.
- **Agent instructions** (`src/prompts.ts`, Settings > Agent instructions): every text Switchyard
  sends to agents by itself, with the names it fills in, can be edited and put back. Edits are in
  `~/.switchyard/prompts.json`; when the built-in text changes later, the edit stays and says so.
- **Tools for agents** (`src/toolbox/`, Settings > Tools for agents in
  `ui/src/desktop/settings/tools.tsx`, [browser-mcp.md](browser-mcp.md)): a second MCP server,
  `switchyard-tools`, that every worker has and that sessions started elsewhere get with `switchyard tools install` (Claude Code,
  Codex, Cursor, Zed). **A browser of its own for every agent**: each task and each outside
  session has its own tabs, cookies and storage in the Edge or Chrome already installed, run
  without a window; a named profile keeps a sign-in when asked for. Pages are read as a compact
  snapshot within a budget (a few hundred tokens where Playwright's is a few thousand), elements
  are named by ref, visible text, role and name, label, placeholder, selector or point, an
  action waits until its element can be acted on and answers with what changed, and a target
  that matches several elements, or none, says which or what is closest. One call checks a page
  (picture, console errors, failed requests); others take screenshots at several sizes and in
  light and dark, compare before and after pixel by pixel, check accessibility with axe-core,
  record a flow, read console and network, fill a form, emulate a device, offline or a slow
  network. Files go to `~/.switchyard/tools/<task or session>/` (and, on request, into the
  caller's project only), come back inline, and a task's pictures join its report. **Servers**:
  `serve_start` runs a dev server on a free port, waits until it answers and keeps its output;
  it shows on the map as one of the agent's waits and stops when the task ends. Also: a free
  port, an HTTP request, a picture of the screen or a window, the clipboard, opening a file or
  address for the user, a notification, and **a question with buttons** that waits for the
  user's answer in the app. Settings lists the browsers and servers running now, lets you look
  on at an agent's browser (a picture a second; nothing is touched) and stop either. What is
  open survives a restart of the daemon: tabs and cookies are put back on the next call.
- **Custom models** (`src/custom.ts`, Settings > Custom models in `ui/src/desktop/settings/custom-models.tsx`): model
  servers you run yourself (Ollama, LM Studio, llama.cpp, vLLM, on this computer or another one
  on the network or Tailscale) become agents. Each has a name, the kind of API it speaks
  (OpenAI-compatible, Anthropic-compatible or Ollama's own), an address, an optional key, its
  models (listed from the server, or typed) and a context window. Test lists the models, sends a
  tiny prompt and checks the API the agent running its tasks needs, with the time each took and
  what went wrong in words. Tasks on it are run by Claude Code (Anthropic-compatible and Ollama
  servers, through `ANTHROPIC_BASE_URL` and the model variables) or Codex (OpenAI-compatible
  servers, through a `model_provider` given in `CODEX_CONFIG`), each in a home of its own under
  `~/.switchyard/custom/`; your own Claude and Codex settings are not touched and the work does
  not count against your plans. It is chosen like any agent: in the new-task dialog and on the
  phone (with its models), `switchyard run --agent <name>`, the MCP `delegate` tool, and routing
  by kind. Every minute each server is asked whether it answers; one that does not is passed over
  by routing with the reason, refused when named, and shown in Settings > Health. `switchyard ask
  "<question>" [--model <name>]` (and the MCP tool `ask_model`) puts a quick question to one, and
  Catalina can use one as her brain with Claude as the fallback. Endpoints live in `config.toml`
  under `[custom_models.<id>]`; keys live in `~/.switchyard/model-keys.json` and are shown only
  masked.
- **Open in terminal** (`app/src/terminal.rs`, `ui/src/windows/terminal`, `ui/src/desktop/terminal-open.tsx`):
  any agent's conversation (a task, a live session on the map, a session in History) opens in
  Switchyard's own terminal window, in the folder it was held in, to be taken over by hand:
  `claude --resume <id>`, `codex resume <id>` or Cursor's `agent --resume=<id>`. When the session
  is still open elsewhere (working in Zed, waiting in another terminal, running as a task) it asks
  first and offers a copy instead (`claude --resume <id> --fork-session`, `codex fork <id>`), so
  two programs never write to one conversation. Closing a tab or the window while a program still
  runs asks first, and ends it with everything it started; quitting the app does the same. A
  project's menu on the map also has "New terminal here". Outside the desktop app the button shows
  the command to copy; when the built-in terminal cannot start, Windows Terminal is offered.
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
- **Android app** (`mobile/`, `ui/src/phone`): a small native shell around the
  mobile interface the daemon serves on the Tailscale address. The shell keeps the pairing
  cookie, knows the computer's address, and explains what is wrong when the computer cannot be
  reached; everything else is the page, so the app is current whenever the computer is. The
  installer carries the app and the daemon serves it as `/app.apk`. The shell has a version of
  its own (`mobile/version.json`); when the computer carries a newer one, the app offers it.
- **Phone widgets** (`mobile/.../Widgets.java`, `Render.java`): nine home screen widgets
  (overview, needs you, working now, limits, today, quick actions, plans, schedules, recent
  results), 29 sizes in all, drawn from one small summary the daemon serves (`/api/glance`).
  Permission requests can be answered and schedules run from the widget itself.
- **Phone notifications** (`mobile/.../LiveService.java`, `Notifier.java`): the app keeps a
  connection open to the daemon (`/api/events`) and shows approvals, results, plans and alerts
  as its own notifications, with Allow and Deny on approvals. It catches up on what it missed
  while away. ntfy is used only while no app is connected.
- **Sleep and wake from the phone** (`src/power.ts`, `mobile/.../Wake.java`, `tools/wake-relay`):
  the phone page and the Quick actions widget put the computer to sleep, after asking, and say so
  when work would be cut off. Waking is the Android app's own work, since a sleeping computer
  cannot answer: its "can't reach" screen, the widget and the ongoing notification send a
  Wake-on-LAN magic packet on the home Wi-Fi, and ask the wake relay to send one when the phone is
  away, then wait until the computer answers. The app copies the computer's MAC and broadcast
  address and the relay's address while the computer is on. Settings, Health says whether the
  wired adapter may wake the computer and fixes it with one administrator prompt; the relay is a
  Python script for an always-on Linux machine at home, installed over ssh with
  `tools/wake-relay/install.sh` as a user service.
- **Phone** (`src/remote.ts`): a page served only on the Tailscale address. It can do
  most of what the desktop does to give, steer and judge work: start tasks with pictures and
  templates or in several projects, answer permission requests and agents' questions, write to
  Catalina (`src/phone-voice.ts`), run reviews, change plans and schedules. A task's page shows
  what its agent is doing now, its steps, its cost and the files it changed; tap a file to read its
  lines, and apply or discard the work there. Two agents' work is compared side by side, every task
  can be searched, and the computer page shows the agents, projects and setup; settings are
  changed on a screen of their own, below. A phone is paired once with a
  ten-minute, single-use code from Settings and then recognised by a cookie; the address
  itself holds nothing secret. Optional ntfy push notifications, with an access token for
  servers that require one, for a phone without the app.
- **Settings** (`ui/src/desktop/settings/`, `src/settings.ts`): one list describes every plain
  setting (name, text, range, default, whether a phone may change it), and both the desktop's
  newer sections and the phone's screen are drawn from it. An overview, search over all sections
  (Ctrl+F), what differs from a new installation, Review before saving, a history of the last 30
  changes with a way back (`src/settings-history.ts`), and a file to take along. Unsaved changes
  outlive a look at another page, and are put over what was changed elsewhere meanwhile.
- **Notification rules** (`[notifications]`, `src/notify-rules.ts`): for each kind of news the
  computer, the phone, both or neither; quiet hours that permission requests may pass; how full a
  limit is when it is told and its bar changes colour; hiding what a notification is about.
- **Settings on the phone** (`ui/src/phone/Settings.tsx`, `GET`/`POST /api/settings`): the gear
  beside the title. The phone's own display (theme, text size, rows, clock, first tab, how often
  it refreshes; `ui/src/phone/prefs.ts`) and the computer's settings in nine groups, with search and what was
  changed. What gives agents more freedom can only be taken back there, never granted
  `remote.settings` turns changes from phones off.
- **Versions** (`src/toolchain.ts`, `ui/src/desktop/pages/VersionsPage.tsx`): every agent's command-line tool
  and ACP adapter, where each is installed and how (npm, native installer, Zed, Switchyard),
  the version in use, the newest release (npm registry, cached for an hour) and its release
  notes. Works offline and with tools missing; what cannot be read is said, not guessed.
- **Automatic updates** (`[updates]` in `config.toml`, on by default with a switch per tool):
  checked when the daemon starts and every 6 hours. An adapter update installs a new copy in
  `~/.switchyard/adapters/<name>/<version>` beside the one in use, so a running task never
  loses its adapter; new tasks take the newest. A command-line tool is updated only when no
  Switchyard task uses it and none of its programs is running (Windows cannot replace a
  program in use); until then it waits and is tried again every 10 minutes. Every attempt is
  logged with what the installer printed, and success or failure raises an alert. Update
  now, Update all and Roll back (to the previous copy, or to Zed's) are on the Versions page;
  the phone shows the versions and Update all on its Usage tab. Try it from a terminal with
  `bun dev/toolchain.ts`.
- **Models** (`src/models.ts`): each adapter is asked which models it offers (initialize and a
  new session in an empty temporary folder, no prompt) after every adapter update and daily.
  The answer is kept in `~/.switchyard/models.json` and completes the model lists in the new
  task form; a model that was not there before is marked New for three days and announced
  once. `GET /models` returns the list.
- **Updates**: the app looks for a newer signed release when it starts and every few hours,
  and asks once per version whether to install it now; a yes installs it as soon as no task
  is running and nothing runs in a terminal, a no leaves it to Settings, Updates. With
  "Install updates automatically" on (off by default) it does not ask, and installs it when no
  task is running and its window is closed.
- **Catalina** (`src/jarvis.ts`, `voice/jarvis_voice.py`, `ui/src/desktop/settings/voice.tsx`): a voice assistant
  in Bulgarian and English. Say "Catalina" (or "Каталина") and a command: what is running, start
  a task in a project, send a running task a follow-up, stop a task or an agent started
  elsewhere, stop everything, put the computer to sleep. Listening, the wake word and speech
  recognition (Whisper large-v3-turbo, on the graphics card when there is one, or GovorBG, made for
  Bulgarian, on the processor) happen on this
  computer and nothing is recorded; the words after the name go to Claude Code (`claude -p`,
  Haiku) to be understood. Replies are spoken (Piper offline by default, Microsoft's online
  voices if chosen, and more offline women's voices for Bulgarian to download) and shown in the sidebar and as a notification. Stopping work and sleeping
  always ask first, by voice or with Yes and No in the sidebar. A follow-up within a few
  seconds needs no name, and the last few minutes of conversation are kept for it. The sidebar
  also has mute and hold-to-talk. Catalina has a face: a glass orb with eyes and rings of light
  in the sidebar (click to mute, hold to talk) and, if turned on in Settings > Catalina, in a
  small window on top of the others. Each state has its own colour, face and motion (asleep,
  woken, listening, thinking, speaking with a mouth that follows the voice, waiting for yes or
  no with the time left, doing something, done, error, muted, starting, offline). What does not fit
  in a sentence she shows on a display that opens by itself: recipes and lists, the weather or the news
  she looked up on the web with where it came from, and what a task she started came back with. She
  also opens web pages and programs, and controls music and sound. Installed from Settings > Catalina into `~/.switchyard/voice`
  (Python by uv, the model and two voices, about 2 GB). Why these models:
  [voice research](voice-research.md).
- **Code page** (`src/ide/`, `ui/src/desktop/code/`, [editor.md](editor.md)): an editor in the
  same window as the tasks. Open one folder or several at once, from the folder picker, the
  recent list or the projects in the settings; the file tree shows them all with git marks, and
  files can be made, renamed, copied and deleted there. Files open in tabs and in panes side by
  side, with syntax colours, an outline, folding, several cursors, find and replace, and search
  and replace across all open folders. Language servers give errors as you type, completion,
  hover, go to definition, references, rename and formatting, for the languages whose server Zed
  already installed or is on the `PATH`. Git has a panel of its own: what changed, each change
  side by side, stage, commit, branches, fetch, pull and push. Go to file (Ctrl+P), the command
  list (Ctrl+Shift+P), go to symbol and go to line work as in Zed, with Zed's keys, themes and
  file icons. One changed part of a file can be staged or put back by itself, and each line
  says who last changed it. The language server's quick fixes and refactorings are on Ctrl+.,
  and its inlay hints are written between the code. A Markdown file can be shown as it reads,
  and Alt+Left goes back to where the cursor was. Shells are docked under the editor (Ctrl+`).
  An **agent panel** beside the code holds a conversation that is an ordinary task: it is on the
  Tasks page and the Map from its first message, shows each step, check, review, question and
  permission request as it happens, and its edits land in the open files with Keep and Undo.
  "Open in the editor" on a task or a Map node goes the other way, files carry the mark of the
  agent working on them, and an agent can show you a file or its changes. A file an agent
  changes while it is open is reloaded, or marked when you have unsaved edits of your own.

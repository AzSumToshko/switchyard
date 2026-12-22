# Features

What Switchyard does, with the file to start reading in for each.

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
- **Phone** (`src/remote.ts`): a page served only on the Tailscale address that can watch
  tasks, answer permission requests and stop a task. A phone is paired once with a
  ten-minute, single-use code from Settings and then recognised by a cookie; the address
  itself holds nothing secret. Optional ntfy push notifications, with an access token for
  servers that require one, for a phone without the app.
- **Updates**: the app looks for a newer signed release when it starts and every few hours,
  and installs it by itself when no task is running and its window is closed. With
  "Install updates automatically" off (Settings) it only tells you, and you install it there.
- **Jarvis** (`src/jarvis.ts`, `voice/jarvis_voice.py`, `app/ui/jarvis.js`): a voice assistant
  in Bulgarian and English. Say "Jarvis" (or "Джарвис") and a command: what is running, start
  a task in a project, send a running task a follow-up, stop a task or an agent started
  elsewhere, stop everything, put the computer to sleep. Listening, the wake word and speech
  recognition (Whisper large-v3-turbo, on the graphics card when there is one) happen on this
  computer and nothing is recorded; the words after the name go to Claude Code (`claude -p`,
  Haiku) to be understood. Replies are spoken (Piper offline by default, Microsoft's online
  voices if chosen) and shown in the sidebar and as a notification. Stopping work and sleeping
  always ask first, by voice or with Yes and No in the sidebar. A follow-up within a few
  seconds needs no name, and the last few minutes of conversation are kept for it. The sidebar
  also has mute and hold-to-talk. Installed from Settings > Voice into `~/.switchyard/voice`
  (Python by uv, the model and two voices, about 2 GB). Why these models:
  [voice research](voice-research.md).

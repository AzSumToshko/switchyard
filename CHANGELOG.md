# Changelog

## 0.7.0

- Usage gauge: a small strip that stays on top of other windows and shows each agent's
  session and weekly usage live, and how many agents are working. It can be dragged anywhere
  and remembers its place; its arrow (or a double click) opens Switchyard. Turn it off in
  Settings or in the tray menu.

## 0.6.2

- Usage limits are read again every 30 seconds (they were read every 5 minutes while idle).
  The interval is a setting: Settings, "Refresh usage every (seconds)".
- A read that fails is tried again after one interval instead of five minutes later, and
  everything is read at once when the computer wakes from sleep, so an hours-old reading no
  longer stays on screen.

## 0.6.1

- Fixed: opening the main window from the tray popup (New task, or a task in the list) while
  the window was closed froze the whole app with a blank window.

## 0.6.0

- Agents started outside Switchyard are now visible: Claude Code sessions in Zed or a
  terminal, the sub-agents those sessions spawn, and Codex sessions. They are found from the
  logs the tools write, so nothing has to be set up; Switchyard shows what each is doing but
  cannot stop or message agents it did not start.
- Map: a new page that draws every working agent around the project it works on, with the
  agents each one started branching off it. Tasks started in Switchyard and agents started
  elsewhere appear together.
- The sidebar counts agents working outside Switchyard, and the Tasks page points to the
  map while any are.
- Updating no longer takes Switchyard's tools away from editor sessions that are open: only
  the background service is restarted.

## 0.5.0

Reliability and safety work; no change to how tasks are started or routed.

- State files are written atomically (temporary file, flushed, renamed). A file that cannot
  be parsed is set aside as `<name>.corrupt-<time>` and reported in the app instead of being
  overwritten. The state folder carries a format number, and a build refuses to run against
  data written by a newer one.
- Git operations no longer block the daemon, and changes to one repository are made one at
  a time. Diffs and file lists no longer depend on the user's git settings, and file names
  with spaces or non-ASCII characters are handled.
- Plans: copies of failed or unmerged steps are removed when a plan is applied or discarded;
  retrying a step that is still stopping is safe; a plan started in a sub-folder works in
  that sub-folder; the planner runs in a throwaway copy, so it cannot change the project.
- Schedules: saving from the app no longer postpones other schedules; a run the computer
  slept through is skipped rather than started late; a schedule whose folder is missing at
  start-up is kept.
- Tasks stopped while their agent is still starting no longer run. Tasks whose isolated copy
  still exists are never dropped from the list or pruned from history.
- Phone page: a phone is paired with a one-time code and then recognised by a cookie. The
  address no longer contains a key, and an Allow or Deny only applies to the request it was
  shown for. Push notifications can use an ntfy access token.
- The desktop app replaces an idle daemon left over from another version, no longer repeats
  a request that may already have been carried out, and waits long enough for plan drafts
  and commits.
- First-run setup: shows which agents were found, adds the tools entry to Zed's settings
  (keeping comments and a backup), and asks whether agents should wait for approval.
- Updates: the app checks for a newer signed version at start and installs it from Settings.
- Tests: an end-to-end suite drives whole task, review-loop and plan flows through a fake
  agent. Continuous integration runs the tests and builds on every push; a version tag
  publishes a signed release.

## 0.4.0

- Self-contained Windows installer (`switchyardd.exe` carries the daemon, CLI and MCP server).
- Plans, schedules, session history and routing statistics.

## 0.3.0

- Review loop, project profiles, checks, waiting for a limit reset, budget mode, usage by
  project, compare agents, commit and pull request, batch, send from Zed, phone page,
  before/after screenshots.

## 0.2.0

- Desktop app redesign, isolated copies, per-file diffs, reviews, limit-aware routing,
  templates, health check.

## 0.1.0

- Daemon, MCP tools for Zed, terminal dashboard, usage tracking, tray app.

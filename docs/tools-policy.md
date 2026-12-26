# Tool permissions, the MCP hub, the kill switch and the action log

Every tool, MCP server and instrument an agent can use is in one list, and the user decides, for each
of them, whether agents may use it: **on**, **ask** or **off**. Until the user says otherwise, an
agent's built-in tools and other MCP servers are on (their programs ask by themselves), and so are
Switchyard's own tools that only look or work in the agent's own space. Switchyard's tools that
change the computer, reach outside or use a secret ask first, and so do those that run programs
like a shell (`term_open`, `proc_start`, `serve_start`, `wsl_run`, `app_launch`, `open_for_user`),
`browser_attach`, sending mail in Outlook, and clicking or typing on the user's own screen. When
the agent's own command tool (`builtin:claude:Bash`, `builtin:codex:shell`, `builtin:cursor:Shell`)
is off or ask, the shell-like tools are off or ask as well. A rule the user saved wins over every
default; `GET /policy/effective` marks a value that comes from a default with `by: "default"`, and
one that follows the command tool with `by: "shell"`. A choice can be made for everyone, for one agent (Claude, Codex, Cursor, each custom model),
for one project, or for one agent in one project.

This is a guard rail, not a sandbox. An agent with a shell and the daemon's token could change the
rules, or reach a tool by another way than the one Switchyard watches. It keeps honest agents from
using what the user does not want used, and tells them so in a sentence they can act on.

## What is in the list (`GET /policy/catalog`)

Each entry has an id, a title, a description, a group, a risk (`observe`, `act`, `system`, ...) and the
agents that can have it.

| Group | Ids |
| --- | --- |
| Switchyard's coordination server (`switchyard`) | `mcp:switchyard:delegate`, `mcp:switchyard:claim`, ... |
| Switchyard's tools (`switchyard-tools`), one group per area | `mcp:switchyard-tools:browser_click`, `mcp:switchyard-tools:desktop_click`, ... New areas appear by themselves, from the toolbox's registry. |
| Each program's own tools | `builtin:claude:Bash`, `builtin:codex:shell`, `builtin:cursor:Shell`, ... A tool nobody listed is added once it is seen in use. |
| Every other MCP server | `mcp:<server>:*` for the whole server, and `mcp:<server>:<tool>` for each tool once its tools have been listed. |

A rule's capability may also be a pattern: `mcp:github:*`, `mcp:*`.

## The rules (`~/.switchyard/policy.json`)

```json
{ "rules": [ { "capability": "builtin:claude:Bash", "scope": { "agent": "codex", "project": "C:/work/shop" }, "value": "ask" } ] }
```

The most specific scope wins: agent and project, then project, then agent, then everyone. Within one
scope a whole name beats a pattern, and a longer pattern beats a shorter one. A project is its
repository's root, so a sub-folder or an isolated copy counts as the same project. "on" is kept only
where it overrides another rule or may cover one of Switchyard's own tools (some of which ask by
default); otherwise it simply removes the rule.

API (with the daemon's token):

| Route | |
| --- | --- |
| `GET /policy` | the rules, and whether everything is stopped |
| `POST /policy/set` | `{capability, scope?, value}`, or `{rules: [...]}` for several at once; a wrong one is refused with the reason and nothing changes |
| `POST /policy/reset` | `{capability?, scope?}`: removes the matching rules; `{}` removes all |
| `GET /policy/effective?agent=&project=` | the value of every entry for that agent in that project, and the rule it comes from |
| `GET /policy/catalog` | the list above |
| `GET /policy/frozen` | the kill switch's state |
| `GET /policy/actions?since=&until=&task=&caller=&limit=` | the action log, newest first, from `since` up to but not including `until` |
| `GET /policy/mcp`, `POST /policy/mcp/list|set|save|remove` | the MCP hub (below) |

Changing a rule answers questions that wait for the user about something that is now simply on or off.

## The MCP hub (`src/mcphub.ts`)

Switchyard reads the MCP servers the user already set up, in Claude Code (`~/.claude.json`,
`~/.claude/settings.json`, a project's `.mcp.json`), Codex (`config.toml`), Cursor (`mcp.json`) and Zed
(`context_servers`). It only ever reads those files. The same server set up in several programs is one
entry. Its own list, `~/.switchyard/mcp.json`, holds servers added in Switchyard and what the user chose
for each server: on or off, for which agents, for which projects.

- **Listing tools.** A server is started only when its tools are asked for (`POST /policy/mcp/list`),
  with a time limit; the answer is kept in `~/.switchyard/mcp-tools.json` until the server's settings
  change. A server that fails is shown with its error and never stops anything else. A server that
  signs in through a browser window (such as `mcp-remote`) is never started just to be listed. A
  project's server that Claude Code has not been told to trust is off until the user turns it on,
  since listing it would run a command from a repository.
- **Secrets.** Env values and headers are kept as they are in the source file and given to the worker
  that starts the server, as its own program would. The app only sees their names, masked, and a server saved again
  with a mask in it keeps the value that was there; values a
  server repeats in its tool descriptions are masked too.

### Which servers a worker is given

**A worker is given every enabled server that its agent does not already load by itself, unless the
user turned that server off for that agent or project.** So Codex, Cursor and custom models work with
the same servers as Claude:

- Claude Code loads what is in its own settings; it is given the servers from Codex, Cursor, Zed and
  Switchyard's list. Codex likewise gets those of Claude, Cursor, Zed and Switchyard. And so on.
- A custom model runs with Switchyard's settings, not the user's, so it is given all of them.
- Not passed: a server with its own working folder (an agent cannot be told one), one whose command is
  not found, one that needs signing in, and an HTTP or SSE server for an agent that cannot use those
  (each skipped server is noted in the task's log).

## Where the rules are enforced

| Where | off | ask |
| --- | --- | --- |
| Switchyard's tools (`switchyard-tools`) | refused with a sentence | a question in the app and on the phone: "Allow once", "Allow for this task" (or "session"), "Deny". The call waits 25 s; if no answer yet, the agent is told to call again with the same arguments, which waits for the same question; "Allow once" lets one call through, also when the same call was made several times at once. A "Deny" is remembered for 2 minutes. Where the call has one place, an answer can hold for it alone: a site, a folder, a program on the screen, or a program's everyday commands in this project ("Allow for git commands": only its common commands with plain options, never an install, and started by the program's file, not its name). Opening a file that may run with the program Windows has for it is asked about every time. |
| Coordination tools (`switchyard`) | the server asks the daemon before each call; the daemon also refuses a worker's direct request | same as above |
| Switchyard's workers, their own tools | Claude: `disallowedTools`; Codex: its config switches; and always in the permission request | the request reaches the user even when the agent's permissions are "allow" |
| Sessions outside Switchyard (hooks on every tool) | denied | Claude Code: its own question. Codex and Cursor's other tools: refused while the question waits in Switchyard; the identical call goes through once allowed. Cursor's shell and MCP calls: its own question. |
| MCP servers off for an agent | not given to its workers; their tools denied through the hook | |

The hook answers from memory, with no file read per call, well within its 220 ms budget, and allows
the call when the daemon does not answer in time. The hook entries changed (they now run for every
tool), so installed hooks show as outdated until they are installed again; Codex needs its hooks
trusted.

## The kill switch

`POST /tools/freeze` (or `switchyard stop-all [reason]`) stops everything:

- running tasks are paused, and no waiting task starts;
- Switchyard's tools only look at this computer: opening or checking a page, a picture of one
  window (it comes to the front), revealing an environment variable, Outlook, and asking the
  network about a host wait too;
- sessions outside get every tool that is not read-only denied through their hook;
- the user is told on the computer and the phone.

It outlives a restart of the daemon. `POST /tools/freeze {"frozen": false}` releases it and resumes
exactly the tasks it paused. Stopping is open to anything that holds the token; releasing is the app's
alone (it is in `ownerOnly`), so an agent cannot let itself go on. `switchyard go-on` works only with a
daemon run from source, where every holder of the token counts as the app.

## The action log (`~/.switchyard/actions/<yyyy-mm-dd>.jsonl`)

Every call of Switchyard's tools, every refusal, every permission decision and every hook denial, with
who made it, its task, its arguments and its outcome. Passwords, tokens and keys are taken out; typed
text and clipboard contents are kept only as their length. Days older than 30 are removed. A task's
report has a "Computer actions" section with what it did (calls that only looked are left out).

## Command line

```
switchyard tools list [--agent <id>]              every entry, with its value for this folder
switchyard tools call <tool> [--json '{...}' | --json -] [--as <session name>]
switchyard stop-all [reason]
switchyard go-on
```

An agent that runs these counts as itself: what is off for it is off here too.

## Limits

- Changes reach a running worker's own tools through its permission requests and the hook; the lists
  given to Claude (`disallowedTools`) and Codex (its config) apply from the next session.
- Some tools cannot be removed by configuration (Codex's `view_image` and `update_plan`, for example);
  "off" for those works only where Codex asks first or its hook runs.
- "off" for one tool of a server passed to a Codex or Cursor worker depends on their hook or permission
  requests.
- Zed has no hooks: only Switchyard's own servers are checked there.
- The phone is told of an outside session's question; the answer is given in the app.
- The command line in a worker's shell counts as a session, not as the task.

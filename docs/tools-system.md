# System tools

What agents use to see and manage the computer itself: processes, ports, software, variables,
services, WSL and Docker, the network, files and the Recycle Bin. Answers are short lines and
aligned columns, made to be read, instead of PowerShell's own output.

The code is in `src/toolbox/system/`; the plan it belongs to is
[computer-control.md](computer-control.md).

## The tools

Looking and changing are separate tools, since a tool has one risk: the user can let agents look and
still be asked before anything changes, and the kill switch leaves the looking ones working.

| Tool | Risk | What it does |
| --- | --- | --- |
| `sys_info` | observe | Windows, uptime, processor and load, memory, graphics cards, disks, battery, power plan, screens, user, locked or not |
| `proc_find` | observe | Processes by name, pid, port, window title or command line; with `tree`, what started them and what they started |
| `proc_kill` | system | Ends a process and what it started, by pid or by port |
| `ports` | observe | Who listens on which port, and whether the network can reach it |
| `software` | observe | `list` installed, `where` a command comes from, `search` and `info` in winget, `upgrades`, `job` to wait for an installation |
| `software_change` | system | `install`, `upgrade`, `uninstall` with winget; `cancel` |
| `env` | observe (`reveal`: outward) | The user's variables: `list`, `get`, `path` entry by entry. Showing a value that looks like a secret asks first by default. |
| `env_change` | system | `set`, `unset`, `path_add`, `path_remove`, for the user only |
| `services` | observe | Services, scheduled tasks and startup programs: `list`, `status` |
| `services_change` | system | `start`, `stop`, `restart`, `enable`, `disable` one of them |
| `wsl` | observe | Linux distributions and their state |
| `wsl_run` | act | Runs a command in a distribution; `stop` one, `shutdown` all. Asks first by default, and follows the agent's own shell tool when that is off or ask. |
| `docker` | observe | `status`, `containers`, `images`, `projects`, `logs`, `stats` |
| `docker_control` | act | `start`, `stop`, `restart` a container or compose project, `compose_up`, `start_docker` |
| `docker_remove` | system | Removes a container, image, volume, network or project, or unused images |
| `network` | observe | `status`, `wifi`, `tailscale`, `dns`, `ping`, `trace`, `port`, `public_ip`, `ensure_home` (only reports; those that ask the network wait while the kill switch is on) |
| `network_change` | system | `wifi_connect` to a saved network, `ensure_home` (switches when it has to) |
| `file_search` | observe | Files anywhere: name, extension, size, date, content |
| `recent_files` | observe | Newest downloads with the site they came from, and files the user opened lately |
| `trash` | system | Moves files and folders to the Recycle Bin; to be used instead of `rm` |
| `trash_list` | observe | What is in the Recycle Bin |
| `trash_restore` | system | Puts something back where it was |

## Examples

```
ports { port: 3000 }                                    who holds 3000
proc_kill { port: 3000 }                                end it, and say what ended
proc_find { command: "vite", tree: true }
software { action: "search", query: "ripgrep" }
software_change { action: "install", id: "BurntSushi.ripgrep.MSVC" }
software { action: "job" }                              wait for it
env_change { action: "path_add", folder: "C:\\tools" }
services { kind: "task" }                               scheduled tasks, without Windows' own
docker { action: "logs", name: "api", since: "10m", contains: "error" }
network { action: "ensure_home" }                       can "ssh home" be reached, and if not, why
file_search { ext: "pdf", since: "7d" }
trash { paths: ["dist", "old.log"] }
```

## What is refused

- **Ending processes.** Windows' own processes, Switchyard's app and daemon, running agents and the
  terminals they live in (the caller's own included), and servers other agents started with
  `serve_start`. What the daemon itself started is ended with the tool that started it. The Windows
  desktop needs `force`, and then only the desktop ends and not the programs opened from it. When
  one process below the one named is refused, nothing ends. An agent is recognised by the Switchyard
  MCP process it runs. A parent's number that Windows has given to another program is not taken for
  a parent.
- **Services** the computer, its network or its protection cannot do without; Switchyard's own
  startup entry; uninstalling Switchyard.
- **The Recycle Bin.** Drives, Windows' and programs' folders, the profile and its main folders,
  Switchyard's data, the folder the caller works in, wildcards, and anything the bin would not keep
  (too large, a drive without one, the bin switched off): Windows would delete those for good.
  All paths are checked before the first one is moved.
- **Variables of the whole computer**, and PATH as one value: entries are added and removed one at a
  time, and how PATH was is written to a file in the caller's folder.
- **WSL shutdown** while Docker runs in it, unless `force`.

Switchyard does not run as administrator. What needs one changes nothing, and the answer has the
command the user can run. An installer can still make Windows ask for permission; the user gets a
notification saying which agent started it.

Variables that look like secrets, by their name or by their value, show as `(hidden: 53 characters)`.
`env { action: "get", name, reveal: true }` shows one.

## How it works

- **PowerShell** stays open (`ps.ts`): up to three hidden processes that read a JSON line and answer
  one, so a question does not pay for starting PowerShell. What a caller typed travels as data beside
  the script, never in it. One that does not answer in time is ended and replaced; idle ones end
  after five minutes, all of them with the daemon.
- **Installations** are jobs. When the task ends, or the kill switch is pressed, one that is still
  downloading is cancelled; once its installer runs it is left to finish, because half an
  installation is worse. For the same reason they are not tied to the daemon's life.
- **File search** uses Everything's `es.exe` when it is there, else the Windows Search index, else it
  reads the folders for up to 15 seconds. The answer says which one it was and what that leaves out.
- **The Recycle Bin** is read from `$Recycle.Bin` directly: every thing in it has a note with its old
  path, size and date.
- **For the app**: `GET /tools/view` has `areas.system` with `summary` (processor, memory, dev
  servers' ports, Docker, Wi-Fi, Tailscale) and `installing`. The summary is the last one taken, at
  most half a minute old while someone looks, `null` the first time. `GET /tools/area/system/summary`
  waits for a fresh one.

## Limits

- Windows only. Without winget, Docker, WSL, Tailscale or Everything their tools say so.
- `netsh` is read by its English words for the band, rate and security of a network; the name and the
  signal are found in any language.
- The index only covers the folders Windows indexes, and matches whole words in contents.
- `docker` takes some seconds on a computer with many containers; that is Docker's own time.
- Another agent's processes are only told apart when they are its servers from `serve_start`. What it
  started in a shell of its own looks like any other program.
- `public_ip` asks a public service (ipify, else Amazon or icanhazip), which sees this computer's
  address and nothing else.

## Tests

`tests/system.test.ts` reads recorded output and checks the guards. `tests/system-live.test.ts` runs
the tools on this computer: it looks at everything, and changes only processes, files and one
variable of its own. Installing, services, the network, Docker and WSL are never changed by a test.

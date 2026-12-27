# Extras: voice, the machine profile, Office, and schedules started by events

Part 8 of [computer control](computer-control.md). The code is in `src/toolbox/extras/`.

| Tool | Risk | What it does |
| --- | --- | --- |
| `speak` | act | Says a text out loud on the computer, in English or Bulgarian. |
| `listen` | act | Asks a question out loud and returns the answer as text. |
| `machine_profile` | observe | What this computer is and has. Also the resource `switchyard://machine`. |
| `excel` | observe / act | Reads and changes the workbooks open in the user's Excel. |
| `word` | observe / act | Reads and changes the documents open in the user's Word. |
| `outlook` | observe / act / outward | Mail and calendar. Sending and calendar entries are outward, and ask first by default. Nothing of it runs while the kill switch is on. |
| `powerpoint` | observe / act | Reads and exports the presentations open in PowerPoint. |

A tool with several risks says the risk of each call through `riskFor(args)` in its definition
(`src/toolbox/tooldef.ts`), so reading a sheet still works while the kill switch is on. Its `risk`
is the highest of them.

## Voice

Both tools go through Catalina (`src/jarvis.ts`), which decides whose turn it is. An agent waits up to
45 seconds while the user gives Catalina a command or Catalina answers; two agents speak one after the
other. What the user answers an agent is never handled as a command, and after an agent's words
Catalina does not listen on for one.

`speak { text, voice?, language? }`

| Voice installed? | What is used |
| --- | --- |
| Yes, Catalina on | Catalina's service |
| Yes, Catalina off | Catalina's voice, loaded for this one text (some seconds more); the microphone stays closed |
| No | The voices of Windows, and the answer says so. Windows often has no Bulgarian voice; the answer says that too |

`voice: "windows"`, or a part of a Windows voice's name, uses that voice. When spoken replies are set
to "Do not speak, only show", nothing is said and the agent is pointed to `notify_user`.

`listen { prompt?, seconds?, language? }` needs Catalina on and not muted. It never opens the microphone
by itself: with Catalina off, muted or not installed it is refused, with the reason and a pointer to
`ask_user`. `seconds` (2 to 60, default 10) is how long to wait for the answer to begin; the answer
ends at a pause of 1.3 seconds or after 28 seconds. The recording is never written to disk. Holding
the talk button, muting, the kill switch and the end of the task all end the question.

## Machine profile

Windows and hardware, screens and their place on the desktop, developer tools with versions, ssh
hosts (names and addresses only), projects, browsers, editors, Office. Kept in
`~/.switchyard/machine-profile.json`, made again when it is a day old or with `refresh: true`
(about 15 seconds). Projects and the user's notes are read each time.

The notes are the user's own words about the computer, in `~/.switchyard/machine-notes.md`, and come
first in what agents read:

```markdown
The homelab (its ssh name and the Wi-Fi network it is found on without Tailscale are set in Settings, Advanced) resolves locally only on that network.
```

## Office

The tools work in the programs the user has open, through COM: unsaved changes are seen, and the
user sees each change as it is made. A hidden PowerShell process compiles `office.cs.txt` once and
then answers in milliseconds; it ends after ten idle minutes.

- Nothing is saved until `save`, and no document or program is ever closed.
- `open` uses the running program and starts one only when there is none. `outlook` starts Outlook
  without a window when it is not running.
- `open` in Excel and Word takes a file inside the agent's project only, and opens it with its macros
  switched off (`AutomationSecurity` set to force-disable for the moment it opens, then put back). A
  file that is not a plain workbook or document (`.xlsx`, `.xltx`, `.csv`, `.tsv`, `.txt`, `.ods`;
  `.docx`, `.dotx`, `.txt`, `.odt`) may hold macros, and opening it is asked about every time.
- A document that was never saved needs `path`, inside the agent's project. One that has a file is
  saved there and not moved. PDFs go to the agent's own folder, with a copy at `save_to`.
- Word's changes are one step each in its undo. Excel's undo does not cover changes made this way.
- A program that is not installed is named in the answer.

```jsonc
excel { "action": "write_range", "range": "B2", "values": [["Name", "Total"], ["Ana", 12.5], ["Sum", "=SUM(C3:C3)"]] }
word { "action": "insert", "text": "Summary\n", "at": "start", "style": "Heading 1" }
outlook { "action": "draft", "reply_to": "mail-3", "body": "Thank you, Thursday works." }
```

Limits: only one running Excel is seen when several run apart from each other. Files in Protected
View are not seen. Word's `replace` does not search headers, footers and text boxes. The new Outlook
from the Store has no COM, so only the classic one works; Outlook may ask the user to allow access to
mail when Windows finds no current antivirus. A dialog open in the program makes a call fail after a
few seconds, or after the call's time limit, with a message saying so.

## Schedules started by events

A schedule with a `trigger` is started by an event instead of the clock; `every`, `time`, `weekday`
and `hours` are then ignored and `nextRunAt` is 0. The rules are those of timed schedules: nothing
starts while the previous run is still working, and nothing missed is caught up on. While the kill
switch is on nothing starts either. `lastNote` says why a run was skipped.

| `trigger` | Starts the task when |
| --- | --- |
| `{ "type": "file", "path": "~/Downloads/*.pdf", "on": "add", "settleSeconds": 3 }` | a matching file appears (`add`, the default), changes (`change`) or either (`any`), and has stayed the same for `settleSeconds`. `**` looks in subfolders. Files that arrive together are one run |
| `{ "type": "webhook" }` | its web address is called |
| `{ "type": "check", "command": "bun test", "minutes": 15, "once": false }` | the command, run in the schedule's folder, ends with a code other than 0. `once: true` starts only when it goes from passing to failing |
| `{ "type": "process", "name": "blender.exe" }` | the program starts and was not running |
| `{ "type": "window", "title": "Invoice" }` | a window with this in its title opens and there was none |

What happened is added to the task's prompt: the file paths, the request's body, or the end of the
command's output. It is marked as data from outside, not instructions, and cut at 20000 characters.

Without `once`, a check that stays broken starts a task again on every failing run after the last
task has ended. Use `once: true` where that would cost too much.

### API

`GET /schedules` and `POST /schedules { schedules: [...] }` (the whole list) as before, with
`trigger` in each schedule; leave it out, or send `null`, for one that runs by the clock.

A webhook's secret is made by Switchyard and returned as `trigger.secret`, to the Switchyard app
only; anything else that asks gets it hidden. It stays the same when the schedule is saved again,
whatever secret is sent; an empty one (`"secret": ""`) makes a new one. Running a schedule now
(`POST /schedules/<id>/run`) is the app's too.

A task started by a web request asks before it acts and runs without the agent's usual options that
let it act unasked (such as a mode that skips its permission prompts), as a task started outside the
app does: what the request sends goes into its prompt, and any program holding the token and the
address can send it. There is no setting that lets such a task act unasked; a schedule that must
runs at its time.

Like every route of the daemon, it needs the daemon's token (`x-switchyard-token`, from
`~/.switchyard/daemon.json`), and the daemon listens only on 127.0.0.1: the callers are programs on
this computer. Another computer (a homelab) cannot call it directly.

```sh
curl -X POST -H "x-switchyard-token: <token>" --data '{"service":"shop"}' http://127.0.0.1:<port>/hooks/<schedule id>/<secret>
```

| Answer | Meaning |
| --- | --- |
| `202 { "started": true, "task": "<id>" }` | the task was started |
| `200 { "started": false, "reason": "…" }` | skipped, and why |
| `401` | no token, or not the daemon's own |
| `404` | no such address (a wrong id and a wrong secret look the same) |

The address needs no other token, so treat it like a password. The port is in
`~/.switchyard/daemon.json` and may change when the usual one is taken. The daemon listens on this
computer only. Another computer, such as a homelab server, reaches it through a tunnel, for example
`ssh -R 7777:127.0.0.1:<port> home` from this computer, and then calls port 7777 on itself.

## For the app

| Request | Answer |
| --- | --- |
| `GET /tools/area/extras/profile` | `{ profile, projects, notes, text }` |
| `POST /tools/area/extras/profile/refresh` | the same, looked up again |
| `GET /tools/area/extras/notes` | `{ notes }` |
| `POST /tools/area/extras/notes { notes }` | saves them (at most 20000 characters) |

`GET /tools/view` has, under `areas.extras`: `voice` (`available`, `jarvis`, `speaking`, `problem`),
`office` (`installed`: names, or `null` until looked up) and `profile` (`at`, `ageMs`, `refreshing`,
`notes`).

## Tests

`bun test tests/extras-*.test.ts` (run the files side by side). No sound and no microphone. The Office
tests start hidden programs of their own and end them; they are skipped without Office.

- `SWITCHYARD_LIVE_VOICE=1`: Windows speaks one sentence.
- `SWITCHYARD_LIVE_OFFICE=1`: one Outlook draft is made and deleted again, and folders, mail and
  calendar are read. Only while Outlook is not running. Nothing is ever sent.

## What the interface needs (for the React panels on `ade`)

The old interface (`app/ui`) got only what keeps it from showing wrong times: a schedule with a
trigger is described in words, says "Waiting for it to happen" instead of a next run, keeps its
trigger when edited, and is not drawn on the map as about to start. The panels still to be built:

- Schedules: a choice between "at a time" and "when something happens", with a form for each
  trigger type above; for a webhook, the full address with a copy button and a "new secret" button
  (save with `"secret": ""`); `lastNote` shown as why the last event started nothing.
- Settings or the machine panel: the profile (`GET profile`, its `text` is ready to show), a refresh
  button (`POST profile/refresh`, about 15 s), and an editor for the notes (`GET`/`POST notes`).
- The toolbox view: from `areas.extras`, whether voice is there (`voice.problem` says why not), an
  agent speaking right now (`voice.speaking`), which Office programs were found, the profile's age.

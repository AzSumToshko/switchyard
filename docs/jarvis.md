# Jarvis: how it listens, answers and speaks up

The overview is in [architecture.md](architecture.md#voice-jarvis). This page has what an interface
or another part needs: what Jarvis does by itself, its settings, routes and events. Several ideas
come from [Open Ultron](https://github.com/codeWithNitish01/OpenUltron); the voice check also uses
its code (`voice/NOTICE.md`).

## What it does

- **A yes is a whole yes.** Stopping work, sleeping and, unless `confirm_tasks` is off, starting a task
  or messaging one wait for it. "Yes", "да, моля" and a yes that
  only repeats the question ("yes, stop the export") count. "Yes, cancel" is a no. "Yes, but not that
  one" and "да, ама не сега" are new commands, and the question lapses. (`confirmation` in
  `src/jarvis-words.ts`)
- **What a command can do.** Start a task in a project, message, stop, pause or let a task go on,
  stop a session or everything, put the computer to sleep, set a reminder, answer a question an agent
  put to you, allow or refuse what a task asks permission for, and open a page or a task in the app
  ("show me the map", "open that task"). The brain is told what each waiting task asks, what the
  three newest finished ones said at their end and how many files they changed, and the questions
  agents wait on, so "what did it do?" and "what does it want?" have answers. (`routeAction` and
  `summarize` in `src/jarvis.ts`)
- **The desk.** Work that belongs to no project ("find out when the shop opens") starts in
  `voice/desk` under the Switchyard home, made the first time it is used. The brain knows it as the
  project "desk".
- **Permission requests** (`approve`, off by default). "Allow it" or "refuse it" reads out what the
  agent asked, in the request's own words (its title and the command, file or address), and waits for
  a yes. The yes answers that one request, once: a standing "always" is never given by voice, and
  when the request changed while Jarvis asked, nothing is answered. With the setting on, Jarvis also
  asks by itself when a task comes to need approval. With it off the same words are answered with
  where to turn it on.
  A request to use one of Switchyard's own tools (the browser, the desktop) waits as a question
  with fixed answers; Jarvis treats it as the permission it is: the same setting, the request's
  own words read out, and only "Allow once" or "Deny", whatever the brain called the action.
- **An agent's question** is answered with one of its choices, matched from what was said, or in
  free words where the question allows that. Asked about first unless `confirm_tasks` is off.
  When an agent puts a question and news is on (or the task was started by voice), Jarvis reads
  the question and its choices out and listens; what is said next is a command like any other
  ("tell it Postgres").
- **Typed commands.** `POST /voice/command` takes text as the user's own words. It works without the
  speech service, and its answers are shown and not said, the question and its outcome alike; a
  question is answered with Yes and No on the screen (`POST /voice/confirm`) or by typing.
- **How its own work ended.** A task started by a spoken command is told aloud when it finishes,
  fails or needs approval, whatever `announce` says. One such task comes back with its answer:
  what the agent wrote at the end, without code, links, tables or Markdown marks and cut to a few
  whole sentences (`speakable` in `src/jarvis-words.ts`), so "find out … and tell me" is answered
  aloud. In the quiet hours only when the user spoke to
  Jarvis in the last 15 minutes. Tasks started by typing follow `announce` like any other.
- **Claude is kept open** between commands (`src/jarvis-brain.ts`). Measured with
  `bun dev/brain-latency.ts`, six commands each way, in turns: the middle answer took 1.6 s instead of
  3.7 s. A custom model as the brain is a server that is already running, so nothing changes for it.
- **It can be interrupted.** While it speaks it listens for stop words only: "stop", "quiet", "enough",
  "спри", "стоп", "тихо", "стига", also after its name. Its own words, heard through loudspeakers,
  are taken out first, so it does not stop itself; when the reply itself has the word "stop" in it,
  say "Jarvis, stop". Measured on
  synthesised speech (`tests/jarvis-stop-live.py`): through headphones every stop word tried was heard,
  and speech ended 1.3 to 2.0 s after the word began. Over loudspeakers only one or two of three were:
  speech recognition writes down the louder of two voices, and Jarvis does not guess. Cancelling the
  echo would need a filter of its own. The app has `POST /voice/stop`, and holding to talk stops it too.
- **Two short sounds**, made in the service: one when it heard only its name and waits, one when it has
  stopped listening.
- **Instant commands** need no Claude: the time, mute and unmute, what is running, what needs me, stop
  everything and sleep (both still ask first). Only the whole sentence counts.
- **Names.** Whisper is told the agents' and projects' names, but may only use one where something
  that sounds like it was heard. A small table puts known mistakes right ("cloud code", "store front").
- **It starts speaking with the first sentence** while the rest is being made.
- **Memory** (off by default): "remember that …", "forget …", "what do you remember". At most 200 facts
  in `~/.switchyard/jarvis-memory.json`; the 40 that fit a command best go to the brain with it.
  Anything that looks like a secret is refused. The brain itself cannot add a fact.
- **Reminders** (off by default): "remind me at 7 to …", "напомни ми след 10 минути да …". Plain ones are
  understood here, harder ones by the brain. "At 7" is the next seven o'clock, and Jarvis repeats the
  time it took. One missed by more than ten minutes is shown, not read out.
- **News** (off by default): says when a task finishes, fails or needs approval, not in the quiet hours.
- **Voice check** (off by default): a spoken yes counts only in the owner's voice. A bare "yes" is too
  short to judge, so it takes a longer one ("yes, please do it now") or the Yes on the screen. Any
  doubt (no voiceprint, no model, an error) needs the screen. It is a hurdle for others in the room,
  not a lock: a good recording could pass. The threshold was tried on synthesised English and
  Bulgarian voices, not yet on many people.

## Settings (`[voice]` in config.toml)

| Setting | Default | What it does |
| --- | --- | --- |
| `interrupt` | `true` | Listen for stop words while speaking |
| `chimes` | `true` | The two short sounds |
| `confirm_tasks` | `true` | Ask before a spoken command starts a task or messages one |
| `memory` | `false` | Remember what the user asks to |
| `reminders` | `false` | Say reminders at their time |
| `announce` | `false` | Say when tasks finish, fail or need approval. Work started by voice is told when it ends even with this off |
| `quiet_from`, `quiet_to` | `"22:00"`, `"08:00"` | No news between these; both `""` = always. Reminders keep their time |
| `owner_check` | `false` | A spoken yes counts only in the owner's voice |
| `approve` | `false` | A command may allow or refuse a permission request, once, after a yes; Jarvis asks by itself when a task needs approval |

They are saved through `POST /config` like the others, which restarts the speech service.

## In Settings, Voice

The section is in five groups: Listening, Understanding, Speaking, What it may do, What it keeps.
Every setting in the table above has a switch there and is saved with Save changes. Three lists sit
under their switches and change the daemon at once, without Save changes:

- **What Jarvis remembers** (`/voice/memory`): the facts, each with Change and Forget, "Forget
  everything" behind a confirmation, and a field to add one. A refusal (a secret, more than 300
  characters, the 200 limit) is shown under the field in the daemon's words.
- **Reminders** (`/voice/reminders`): soonest first with the time written out, Cancel for each, and
  a text with a date-time field to add one. The page sends `lang: "bg"` when the text is in
  Cyrillic. While the saved settings have reminders off, none can be added.
- **Your voice** (`/voice/owner`): whether a voice is known, "Learn my voice" (asked once a second
  while it lasts: the phrase to read, how many are in, why one was not taken or why it ended),
  Cancel, and "Forget my voice" behind a confirmation. Jarvis has to be on and not muted; otherwise
  the page says which and offers no button.

With a switch off, its list is still shown while something is kept, so it can be removed. With
"Answer permission requests by voice" on and the voice check off, the page warns and points at the
check. `DEMO=1 bun dev/ui-dev.ts` has made-up answers for all three (`dev/demo-voice.ts`):
`?memory=empty|error`, `?reminders=empty|error`,
`?owner=none|listening|short|different|downloading|fails|refuses`, `?voice=off`.

## Routes

All need the daemon's own token (the desktop app). A worker's token is refused, and the phone page has
none of them.

| Route | |
| --- | --- |
| `POST /voice/stop` | Ends what is being said: `{ stopped }`, false when nothing was |
| `POST /voice/command` | `{ text, lang?, aloud? }`: a typed command. Answered in `recent` and `reply` of `GET /voice`; said as well only with `aloud: true` |
| `POST /voice/confirm` | `{ yes }`: the answer on the screen to the question in `pending` |
| `GET /voice/memory` | `{ enabled, max, sent, facts: [{ id, text, at }] }` |
| `POST /voice/memory` | `{ text }` adds a fact, `{ id, text }` changes one; 400 with the reason when it is refused |
| `POST /voice/memory/forget` | `{ id }`, or `{ all: true }` |
| `GET /voice/reminders` | `{ enabled, reminders: [{ id, text, at, lang }] }` |
| `POST /voice/reminders` | `{ text, at, lang? }`, `at` in milliseconds or local `YYYY-MM-DDTHH:MM`; also returns `say` |
| `POST /voice/reminders/cancel` | `{ id }` |
| `GET /voice/owner` | `{ enabled, enrolled, model, phrases: { en, bg }, enrolling }` |
| `POST /voice/owner/enrol` | `{ lang? }`: Jarvis has to be on and not muted. Read `enrolling` from `GET /voice/owner` |
| `POST /voice/owner/cancel`, `/forget` | Calls it off; deletes the voiceprint |

`enrolling` is `{ state, step, phrases, problem }`: `state` is `downloading`, `listening`, `done` or
`failed`; `step` counts the phrases that are in, so `phrases[step]` is the one to read now; `problem`
says why the last one was not taken (`short`, `different`) or why it ended (`silence`, `muted`, …).

`GET /voice` also has `speaking` (show a Stop button), `interrupted: { at, by }` and, in `pending`,
`refused` (`short`, `no` or `unknown`): a yes was said but not taken, so point at the Yes button.
`pending.action` says what the yes would do (`delegate`, `approve`, `deny`, `answer`, …). `recent` is
the last twelve exchanges, oldest first, `{ at, heard, reply, action, outcome }`; `heard` is empty where
Jarvis spoke first, and `outcome` says what became of the action: `asked` (a question before doing
it), `done` or `failed` (the reply says why). `show` is `{ at, target }`, the page (`map`, `code`, …) or `task:<id>` a command last
asked to see: the main window opens it and comes to the front when `at` is new to it
(`ui/src/lib/voice-show.ts`).

## Events of the speech service

The earlier events are unchanged. New ones, and new fields:

| Event | When |
| --- | --- |
| `loudness { levels, step_ms }` | As the sound of each sentence begins: a digit from 0 to 9 for every 50 ms. A reply has one for each sentence, not one for all of it. In `GET /voice` it is `signals.speech`, which is null from the moment Jarvis is stopped |
| `interrupted { by, text }` | The user cut Jarvis off: `voice`, `app` or `ptt`. `spoken` follows |
| `spoken { …, stopped }` | `stopped: true` when it was cut off |
| `listening { mode: "enrol" }` | It waits for a phrase to be read aloud |
| `enrol { step, ok, reason, done }` | How learning the voice goes |
| `final { …, owner }` | `yes`, `no`, `short` or `unknown`; only with the voice check on, while a yes is waited for |

New commands to the service: `names { names }`, `enrol`, `cancel_enrol`, and `confirm` (seconds) in
`speak`.

## Testing

`bun test tests/jarvis*.test.ts tests/extras-voice.test.ts` makes no sound and opens no microphone; the
service's own logic runs with the installed voice's Python, and is skipped where there is none. With
`SWITCHYARD_LIVE_VOICE=1`, `tests/jarvis-service.test.ts` also runs the real Whisper, interrupting and the real voice
check on speech synthesised into memory, still without a sound.

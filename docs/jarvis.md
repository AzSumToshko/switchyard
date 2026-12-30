# Catalina: how she listens, answers and speaks up

The overview is in [architecture.md](architecture.md#voice-catalina). This page has what an interface
or another part needs: what Catalina does by herself, her settings, routes and events. Several ideas
come from [Open Ultron](https://github.com/codeWithNitish01/OpenUltron); the voice check also uses
its code (`voice/NOTICE.md`).

She was called Jarvis until 0.17. Files, routes, events and the window's label keep that name; only
what a person reads or hears changed.

## Who she is

- **Her name** (`name`, "Catalina") is used in everything she says and shows, in Cyrillic when she
  speaks Bulgarian. A command may begin with her name or any of her wake words, in Latin or Cyrillic
  letters. She wakes to `wake_word` only, so renaming her does not by itself change what wakes her.
  For "catalina" and "jarvis" the usual mishearings count too; any other name is written over into
  the other alphabet.
- **How she talks** (`style`): warm, brief, playful or formal ("Вие" in Bulgarian). `call_me` is what
  she calls the user now and then. Both names go to the brain quoted, as data.
- **The greeting** (`greet`, off by default): her first answer of a day opens with a greeting for the
  hour and one sentence on what is waiting. She never greets unprompted. The day is kept in
  `jarvis-greeted.json`.

## Her voices

Each language has an engine and a voice. `tts` is the engine; `tts_bg` and `tts_en` choose another for
one language.

- **On this computer** (`piper`, after the first of them) sends nothing out. Beside Piper's own voices
  there are the packs below, which have women's voices for Bulgarian.
- **Edge** is online: what she says is sent to Microsoft to be spoken. Kalina is its only Bulgarian
  woman. Its voices "for many languages" are listed for English only: in Bulgarian, Ava and Emma were
  taken for Russian by a language detector in ten sentences of ten.
- **Windows** uses the one voice Windows has for the language.

By default English is Piper's Amy and Bulgarian is Edge's Kalina, so out of the box **what she says in
Bulgarian leaves the computer**; `tts_bg = "piper"` keeps it here, with a man's voice (Dimitar).
`rate`, `pitch` (Edge only) and `volume` shape all of them. The catalogue is `src/jarvis-voices.ts`,
checked against both services' lists. When she is on and the voice of this computer she is set to use is
not downloaded, the daemon fetches it, and another downloaded voice of that language speaks until it is
there. One for the graphics card is several GB, so it comes only when asked for.

### Packs

A pack is a set of files that makes one or more voices, or a model to hear with. `voice/packs.json` names
every file with its address (at a fixed revision), its size and its SHA-256; the speech service fetches
them (`voice/packs.py`), goes on where a broken download stopped, and refuses a file that is not the one
in the list. `ready` in the pack's folder is written last and holds the list's version, so a pack counts
only when it is whole and current. `voice/engines.py` speaks with them.

Before a pack is loaded it is checked again (`packs.check`): every file that is code or settings by its
sum, the weights by their size, and a file that is not in the list is refused with the whole pack. The
speech service, which runs the package, and the process on the graphics card, which runs code that came with
a model, get only the environment variables they need (`serviceSurroundings` in `src/jarvis.ts`,
`surroundings` in `voice/engines.py`), so no token, key or password. A variable that a new library needs has
to be added there. No pack may bring a library for ONNX Runtime to load.

A voice on the graphics card also takes ordinary memory: 7.4 GB while GovorBG's loads. With less than 9 GB
left to give out it is not begun, because the program that ends for want of memory could be any other.
Another voice speaks instead, and Settings says why.

| Pack | Voices | Size | Runs on |
| --- | --- | --- | --- |
| `glas` | `glas-1`, `glas-2`, `glas-3` (Bulgarian only) | 64 MB | Processor, about 1 s a sentence |
| `supertonic` | `supertonic-f1`, `-f2`, `-f3`, `-f5` | 400 MB | Processor, about 2 s |
| `omnivoice` | `omnivoice-a`, `omnivoice-b`, and `-fast` of each | 3.3 GB | NVIDIA card, about 3 s, fast 1 s |
| `zonos` | `ginevra`, `ximena` | 2.4 GB | NVIDIA card, 4 to 10 s |
| `govorbg` | none: it hears | 680 MB | Processor, about a third of a second |

The times are from one computer. The voices for the graphics card need PyTorch, so they run in a process
and a Python environment of their own (`voice/gpu`, `~/.switchyard/voice/venv-gpu`): about 3 GB to
download and 6.5 GB on the disk, once for both packs, and removed with the last of them. The first
sentence after a start waits for the model, 15 to 20 seconds. OmniVoice speaks like a sample it is given;
those samples are made from Glas BG's voices when the pack is set up, never from a recording of a person.

### When a voice cannot speak

Edge has four seconds for its first sound and is asked twice. When the chosen voice still cannot, another
speaks, for the next two minutes as well, so that she does not go to and fro between two: one of the
same language that is on this computer, or else Windows' own. That is told, not hidden: `voiceNote` in
`GET /voice` says who spoke instead and why until the chosen one speaks again, and Settings shows it.

`answer_in` keeps her to one language: with `"bg"` or `"en"` every answer is in it, whichever was spoken
to her, so one voice speaks them all.

## What she hears with

`model` is one of Whisper's (`large-v3-turbo` and others) or `govorbg`, NVIDIA's Parakeet trained on for
Bulgarian by GovorBG and converted for the processor. Each is downloaded and removed under Hearing.
GovorBG cannot be told the names of agents and projects, as Whisper is, so an unusual one may be misheard
more often. It writes down "Каталина" as "Катерина" at times, so with it she answers to that as well.

A new voice, engine, speed, pitch or loudness reaches the running service between two replies, without
loading the speech model again; a new name, style or `call_me` needs nothing but a new brain. A change
of model, device, languages, wake word, microphone, follow-up time, interrupting, sounds or voice
check restarts the service.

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
- **Her display** (`display`, on by default). She says the gist; a list, figures, steps, what she found
  on the web and what a task came back with stand on a card in a window of its own. It opens by itself
  at the top right, above the other windows, and does not take the keyboard. "Hide it" and "show me
  that again" work, and a question that needs a press is shown there with Yes and No. A task's result
  waits in the quiet hours unless the user spoke or typed to her here in the last 15 minutes. The last
  twelve cards are kept, in memory only. With the setting off everything is only said. (`Display` in
  `src/jarvis-display.ts`, `app/src/display_window.rs`, `ui/src/windows/display`)
- **Looking things up.** The weather, news, a price, opening hours: she says that she is looking and
  comes back with the answer, usually in 10 to 25 seconds. The search is a second Claude Code with web
  search and no other tool. It gets the question, the date, the time and the time zone, and not the
  state of Switchyard, because a web page can say anything. The question is worded by her brain, which
  is told to leave out the user, their projects and their tasks. What the search brings back is said
  and shown, and never read as a decision. With a custom model as the brain it runs only when Claude
  may step in (`brain_fallback`). (`src/jarvis-lookup.ts`)
- **Opening things.** A web page, or a program from the Start menu. Well-known sites open at once
  as a plain page or with their own search; any other address, theirs or not, is shown and asked about
  first, since an address can carry something out of here. So is a program whose name says it removes
  or resets something. What she opens is in the record of actions on the Computer page. (`src/jarvis-open.ts`)
- **Music and sound.** Play or pause, next, previous, louder, quieter, mute, or a level ("volume to
  thirty"). On Windows these are the media keys; on Linux `playerctl`, and `wpctl` or `pactl`.
- **The desk.** Work that belongs to no project ("find out when the shop opens") starts in
  `voice/desk` under the Switchyard home, made the first time it is used. The brain knows it as the
  project "desk".
- **Permission requests** (`approve`, off by default). "Allow it" or "refuse it" reads out what the
  agent asked, in the request's own words (its title and the command, file or address), and waits for
  a yes. The yes answers that one request, once: a standing "always" is never given by voice, and
  when the request changed while Catalina asked, nothing is answered. With the setting on, Catalina also
  asks by herself when a task comes to need approval. With it off the same words are answered with
  where to turn it on.
  A request to use one of Switchyard's own tools (the browser, the desktop) waits as a question
  with fixed answers; Catalina treats it as the permission it is: the same setting, the request's
  own words read out, and only "Allow once" or "Deny", whatever the brain called the action.
- **An agent's question** is answered with one of its choices, matched from what was said, or in
  free words where the question allows that. Asked about first unless `confirm_tasks` is off.
  When an agent puts a question and news is on (or the task was started by voice), Catalina reads
  the question and its choices out and listens; what is said next is a command like any other
  ("tell it Postgres").
- **Typed commands.** `POST /voice/command` takes text as the user's own words. It works without the
  speech service, and its answers are shown and not said, the question and its outcome alike; a
  question is answered with Yes and No on the screen (`POST /voice/confirm`) or by typing.
- **How her own work ended.** A task started by a spoken command is told aloud when it finishes,
  fails or needs approval, whatever `announce` says. One such task comes back with its answer:
  what the agent wrote at the end, without code, links, tables or Markdown marks and cut to a few
  whole sentences (`speakable` in `src/jarvis-words.ts`), so "find out … and tell me" is answered
  aloud. In the quiet hours only when the user spoke to
  Catalina in the last 15 minutes. Tasks started by typing follow `announce` like any other.
- **Claude is kept open** between commands (`src/jarvis-brain.ts`). Measured with
  `bun dev/brain-latency.ts`, six commands each way, in turns: the middle answer took 1.6 s instead of
  3.7 s. A custom model as the brain is a server that is already running, so nothing changes for it.
- **She can be interrupted.** While she speaks she listens for stop words only: "stop", "quiet", "enough",
  "спри", "стоп", "тихо", "стига", also after her name. Her own words, heard through loudspeakers,
  are taken out first, so she does not stop herself; when the reply itself has the word "stop" in it,
  say "Catalina, stop". Measured on
  synthesised speech (`tests/jarvis-stop-live.py`): through headphones every stop word tried was heard,
  and speech ended 1.3 to 2.0 s after the word began. Over loudspeakers only one or two of three were:
  speech recognition writes down the louder of two voices, and Catalina does not guess. Cancelling the
  echo would need a filter of its own. The app has `POST /voice/stop`, and holding to talk stops it too.
- **Two short sounds**, made in the service: one when she heard only her name and waits, one when she has
  stopped listening.
- **Instant commands** need no Claude: the time, mute and unmute, what is running, what needs me, stop
  everything and sleep (both still ask first). Only the whole sentence counts.
- **Names.** Whisper is told the agents' and projects' names, but may only use one where something
  that sounds like it was heard. A small table puts known mistakes right ("cloud code", "store front").
- **She starts speaking with the first sentence** while the rest is being made.
- **Memory** (off by default): "remember that …", "forget …", "what do you remember". At most 200 facts
  in `~/.switchyard/jarvis-memory.json`; the 40 that fit a command best go to the brain with it.
  Anything that looks like a secret is refused. The brain itself cannot add a fact.
- **Reminders** (off by default): "remind me at 7 to …", "напомни ми след 10 минути да …". Plain ones are
  understood here, harder ones by the brain. "At 7" is the next seven o'clock, and Catalina repeats the
  time she took. One missed by more than ten minutes is shown, not read out.
- **News** (off by default): says when a task finishes, fails or needs approval, not in the quiet hours.
- **Voice check** (off by default): a spoken yes counts only in the owner's voice. A bare "yes" is too
  short to judge, so it takes a longer one ("yes, please do it now") or the Yes on the screen. Any
  doubt (no voiceprint, no model, an error) needs the screen. It is a hurdle for others in the room,
  not a lock: a good recording could pass. The threshold was tried on synthesised English and
  Bulgarian voices, not yet on many people. While it is on and no voice was learned, no spoken yes can
  count: she says so, opens the place to learn it, and Settings shows a warning.

## Settings (`[voice]` in config.toml)

| Setting | Default | What it does |
| --- | --- | --- |
| `name` | `"Catalina"` | What she is called: letters, digits, spaces, `-` and `'` |
| `call_me` | `""` | What she calls you |
| `style` | `"warm"` | `warm`, `brief`, `playful` or `formal` |
| `greet` | `false` | A greeting with the first answer of a day |
| `wake_word` | `"catalina"` | What she wakes to; several with commas |
| `tts`, `tts_bg`, `tts_en` | `"piper"`, `"edge"`, `""` | The engine (`piper`, `edge`, `windows`, or `off` for all), and another one for a language |
| `voice_bg`, `voice_en` | Kalina, Ava | Edge voices |
| `piper_bg`, `piper_en` | Dimitar, Amy | The voices of this computer: Piper's, or one of a pack |
| `answer_in` | `""` | The language of every answer: `bg`, `en`, or empty for the one she was spoken to in |
| `model` | `"large-v3-turbo"` | What she hears with: a Whisper model or `govorbg` |
| `rate`, `pitch`, `volume` | `0`, `0`, `100` | Percent (-50 to 100), Hz (-50 to 50, Edge only), percent (0 to 100) |
| `interrupt` | `true` | Listen for stop words while speaking |
| `chimes` | `true` | The two short sounds |
| `confirm_tasks` | `true` | Ask before a spoken command starts a task or messages one |
| `memory` | `false` | Remember what the user asks to |
| `reminders` | `false` | Say reminders at their time |
| `announce` | `false` | Say when tasks finish, fail or need approval. Work started by voice is told when it ends even with this off |
| `display` | `true` | Show answers on her display |
| `quiet_from`, `quiet_to` | `"22:00"`, `"08:00"` | No news between these; both `""` = always. Reminders keep their time |
| `owner_check` | `false` | A spoken yes counts only in the owner's voice |
| `approve` | `false` | A command may allow or refuse a permission request, once, after a yes; Catalina asks by herself when a task needs approval |

They are saved through `POST /config` like the others. Settings that hold no `name` are from before
0.17: a wake word of "jarvis" and the two men's voices that were the defaults are moved to hers, once.

## In Settings, under her name

The section carries her configured name; its id is still `voice`. The top shows what she is doing,
turns her on and mutes her, and says where your words go. Below are eight parts:

| Part | What is there |
| --- | --- |
| About her | Her name, what she calls you, the words she answers to, how she talks, the greeting |
| Voice | Saying answers aloud, the language she answers in, a sentence to try, speed, pitch and loudness, and for each language the engine and its voices, each with a sample |
| Hearing | Microphone, languages, follow-up time, stopping her, the short sounds, the voice check, the speech service and its models |
| Mind | The model that answers, and memory |
| Speaking up | News of tasks, quiet hours, reminders |
| What she may do | Asking before she starts work, permission requests by voice, and what you can ask her |
| On screen | Her display, her small window, and what each of her faces means |
| Activity | A field to write to her, and the last exchanges with what came of each |

A sample uses the speed, pitch and loudness on the page, saved or not. A voice that is not on this
computer can be downloaded there, or just chosen: she then fetches it herself, unless it is one for the
graphics card. Downloads wait for each other; each can be stopped, and what is here and not in use can be
removed. The voices of a pack come and go together. Renaming her also
changes the word she wakes to, where that was her old name. Settings count when saved with Save
changes; three lists change the daemon at once:

- **What Catalina remembers** (`/voice/memory`): the facts, each with Change and Forget, "Forget
  everything" behind a confirmation, and a field to add one. A refusal (a secret, more than 300
  characters, the 200 limit) is shown under the field in the daemon's words.
- **Reminders** (`/voice/reminders`): soonest first with the time written out, Cancel for each, and
  a text with a date-time field to add one. The page sends `lang: "bg"` when the text is in
  Cyrillic. While the saved settings have reminders off, none can be added.
- **Your voice** (`/voice/owner`): whether a voice is known, "Learn my voice" (asked once a second
  while it lasts: the phrase to read, how many are in, why one was not taken or why it ended),
  Cancel, and "Forget my voice" behind a confirmation. Catalina has to be on and not muted; otherwise
  the page says which and offers no button.

With a switch off, its list is still shown while something is kept, so it can be removed. With
"Answer permission requests by voice" on and the voice check off, the page warns and points at the
check. `DEMO=1 bun dev/ui-dev.ts` has made-up answers for all three (`dev/demo-voice.ts`):
`?memory=empty|error`, `?reminders=empty|error`,
`?owner=none|listening|short|different|downloading|fails|refuses`, `?voice=off`.

## Routes

All need the daemon's own token (the desktop app). A worker's token is refused, and the phone page has
none of them. A paired phone writes to her through routes of its own (`/api/voice`,
`src/phone-voice.ts`): always silently, and held to what the phone may do by itself, so she does not
turn her microphone on or off, remember, or set a reminder for it, nor open things, change the sound or
use the display at the computer. A card made for a phone's command is shown on that phone and not on
the computer.

| Route | |
| --- | --- |
| `POST /voice/stop` | Ends what is being said: `{ stopped }`, false when nothing was |
| `POST /voice/command` | `{ text, lang?, aloud? }`: a typed command. Answered in `recent` and `reply` of `GET /voice`; said as well only with `aloud: true` |
| `POST /voice/confirm` | `{ yes }`: the answer on the screen to the question in `pending` |
| `GET /voice/display` | `{ rev, open, at, question }`: whether her display should be on the screen. The app opens the window when `at` is new to it. With `?since=<rev>` the answer waits for the next change |
| `POST /voice/display` | `{ open, id? }`: hides it, or brings it back at a card; 400 when there is nothing to show |
| `GET /voice/cards` | The same with `id` (the card in front) and `cards: [{ id, at, kind, state, lang, asked, title, facts: [{ label, value }], text, sources: [{ title, url }], taskId?, agent? }]`, oldest first. `kind` is `answer`, `web` or `task`; `state` is `working`, `ready` or `failed`. All of it is data: drawn as text, never as HTML. `?since=` works here too |
| `POST /voice/open` | `{ url }` opens a page in the browser. `{ program, start }` finds a program of the Start menu and starts it with `start: true`; `{ name }`, or `{}` when there is none. Used by her alone, which asks first where she has to |
| `POST /voice/media` | `{ target }`: `play_pause`, `next`, `previous`, `louder`, `quieter`, `silence` or `volume:0` to `volume:100` |
| `GET /voice/voices` | `{ voices: [{ id, engine, lang, name, gender, accent, online, installed, sizeMb?, note?, pack?, card? }], models: [{ id, name, sizeMb, note, installed }], downloads: [{ id, pack?, waiting, message, progress }], installing, error? }`. A voice for both languages is there twice |
| `POST /voice/voices/install` | `{ id }`: fetches a voice of this computer or a model to hear with, from the catalogue and no other, or puts it behind the one being fetched; `downloads` says how it goes. 409 when it does not fit on the disk |
| `POST /voice/voices/stop` | `{ id }`: ends that download and deletes what it had fetched |
| `POST /voice/voices/remove` | `{ id }`: deletes it from this computer, with the other voices of its pack. 409 for one in use, or one that another is built on |
| `POST /voice/preview` | `{ lang, engine, voice, text?, rate?, pitch?, volume? }`: a sample as `{ mime, audio }` (base64 WAV). Never played by the daemon, and the file is deleted. With an Edge voice the text goes to Microsoft |
| `GET /voice/memory` | `{ enabled, max, sent, facts: [{ id, text, at }] }` |
| `POST /voice/memory` | `{ text }` adds a fact, `{ id, text }` changes one; 400 with the reason when it is refused |
| `POST /voice/memory/forget` | `{ id }`, or `{ all: true }` |
| `GET /voice/reminders` | `{ enabled, reminders: [{ id, text, at, lang }] }` |
| `POST /voice/reminders` | `{ text, at, lang? }`, `at` in milliseconds or local `YYYY-MM-DDTHH:MM`; also returns `say` |
| `POST /voice/reminders/cancel` | `{ id }` |
| `GET /voice/owner` | `{ enabled, enrolled, model, phrases: { en, bg }, enrolling }` |
| `POST /voice/owner/enrol` | `{ lang? }`: Catalina has to be on and not muted. Read `enrolling` from `GET /voice/owner` |
| `POST /voice/owner/cancel`, `/forget` | Calls it off; deletes the voiceprint |

`enrolling` is `{ state, step, phrases, problem }`: `state` is `downloading`, `listening`, `done` or
`failed`; `step` counts the phrases that are in, so `phrases[step]` is the one to read now; `problem`
says why the last one was not taken (`short`, `different`) or why it ended (`silence`, `muted`, …).

`GET /voice` also has `speaking` (show a Stop button), `interrupted: { at, by }` and, in `pending`,
`refused` (`short`, `no`, `unknown` or `unlearned`): a yes was said but not taken, so point at the Yes button.
`learned` says whether she knows the owner's voice; with the voice check on and this false, no spoken yes counts.
`pending.action` says what the yes would do (`delegate`, `approve`, `deny`, `answer`, …). `recent` is
the last twelve exchanges, oldest first, `{ at, heard, reply, action, outcome, card }`; `card` is the id of what she showed with it, `heard` is empty where
Catalina spoke first, and `outcome` says what became of the action: `asked` (a question before doing
it), `done` or `failed` (the reply says why). `show` is `{ at, target }`, the page (`map`, `code`, …) or `task:<id>` a command last
asked to see: the main window opens it and comes to the front when `at` is new to it
(`ui/src/lib/voice-show.ts`).

## Events of the speech service

The earlier events are unchanged. New ones, and new fields:

| Event | When |
| --- | --- |
| `loudness { levels, step_ms }` | As the sound of each sentence begins: a digit from 0 to 9 for every 50 ms. A reply has one for each sentence, not one for all of it. In `GET /voice` it is `signals.speech`, which is null from the moment Catalina is stopped |
| `interrupted { by, text }` | The user cut Catalina off: `voice`, `app` or `ptt`. `spoken` follows |
| `spoken { …, stopped }` | `stopped: true` when it was cut off |
| `listening { mode: "enrol" }` | It waits for a phrase to be read aloud |
| `enrol { step, ok, reason, done }` | How learning the voice goes |
| `spoken { …, instead: { voice, why } }` | Another voice than the chosen one spoke, and why |
| `sample { id, error }` | The sample asked for is in its file, or why not |
| `final { …, owner }` | `yes`, `no`, `short` or `unknown`; only with the voice check on, while a yes is waited for |

New commands to the service: `sample { id, voice, lang, text, out, rate, volume }`, `voice { tts, tts_bg, …, volume }`, `names { names }`, `enrol`, `cancel_enrol`, and `confirm` (seconds) in
`speak`.

## Testing

`bun dev/brain-choices.ts` puts everyday commands to the real brain and prints what it decides, without
doing any of it. The display with made-up cards: `DEMO=1 bun dev/ui-dev.ts`, then
`/display.html?display=web|answer|task|working|failed|long|question|empty` (`question` with `&jarvis=confirm`).

`bun test tests/jarvis*.test.ts tests/extras-voice.test.ts` makes no sound and opens no microphone; the
service's own logic runs with the installed voice's Python, and is skipped where there is none. With
`SWITCHYARD_LIVE_VOICE=1`, `tests/jarvis-service.test.ts` also runs the real Whisper, interrupting and the real voice
check on speech synthesised into memory, still without a sound.

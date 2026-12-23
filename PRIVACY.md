# Privacy

Switchyard runs on your computer. It has no account, no server of its own and no telemetry.
This page lists everything that can leave your computer because of it, and what it keeps.

## What leaves your computer

| What | Where to | When | What is sent |
| --- | --- | --- | --- |
| The agents' own work | Anthropic, OpenAI, Cursor, through the agents' own tools | Whenever an agent works | Whatever that agent sends. Switchyard starts the tool; it does not see or change that traffic. |
| Update check | `github.com/AzSumToshko/switchyard-releases` | At start and every few hours, unless updates are turned off | An ordinary download request. Nothing about you or your tasks. |
| Usage limits | `api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api/wham/usage`, `cursor.com/api/usage-summary` | Only after you turn on **Read usage limits** (Settings, Behaviour). Off by default. | A request for your plan's usage, signed with the sign-in the agent's own tool saved on this computer. The sign-in goes only to the provider that issued it. |
| Commands to Jarvis | Anthropic, through Claude Code (or your own model, when you chose one as Jarvis's brain) | Only while Jarvis, the voice assistant, is on, for each command it cannot answer by itself | The words of the command as text, a short summary of your tasks and projects, the last few minutes of the conversation, and, **if you turned memory on, the facts you asked Jarvis to remember** (the 40 that fit the command best). Never sound: speech is turned into text on this computer. |
| Installing voice | `pypi.org`, `huggingface.co` and `github.com` | When you install or repair voice, and once when you first teach Jarvis your voice, if that model is missing | Ordinary downloads of Python packages, the speech models and the voice check's model. Nothing about you. |
| Jarvis's replies | Microsoft's speech service | Only when you choose the online voice (the offline one is the default) | The text of the reply. |
| Push notifications | The ntfy address you enter | Only when you enter one | The title of the task or alert and a line about it: which agent, what happened. |
| The phone page | Phones you paired, over your Tailscale network | Only while **Phone page** is on | What the page shows: tasks, their conversations, changes, pictures, and, if you allow it, a picture of the screen. |

Nothing else is sent. Switchyard does not report crashes, usage of its features, or anything
about your projects to anyone.

## What it keeps, and where

Everything is under `%USERPROFILE%\.switchyard` on your computer:

- **Tasks**: what was asked, the agent's answers and activity, the files it changed, and
  pictures attached to the task. The most recent tasks are kept; you can clear finished ones
  in the app.
- **Pictures**: screenshots of pages taken for a task, images an agent attached, and screen
  pictures a task took when it finished, kept with that task. A picture of the screen taken
  from the phone is deleted after an hour.
- **Settings** (`config.toml`), and the paired phones: for each, a name such as "Pixel 9", when
  it was paired and last used, and a hash of its key. A phone that has not been used for 30
  days (configurable) has to be paired again.
- **The service's address file** (`daemon.json`): the local port and a key that changes on
  every start. Any program running as you can read it; see the note below.

- **What Jarvis remembers** (`jarvis-memory.json`): only what you asked it to with "remember
  that …" or typed in the settings, at most 200 facts, and only while memory is on (off by
  default). What looks like a password, a key or a card number is refused. Remembered facts go to
  the brain with each command, as the table above says. You can see, change and remove them, or
  say "forget …".

- **Reminders** (`jarvis-reminders.json`): those you asked Jarvis for, until they are said or
  cancelled. Reminders and spoken news of tasks are off by default; when on, titles are read out
  loud, so set the quiet hours if others are around.

- **Your voiceprint** (`voice/owner.npy`), only if you teach Jarvis your voice for the voice check
  (off by default): 256 numbers computed on this computer from three phrases you read aloud. That is
  biometric data. It never leaves this computer, is used only to tell whether a spoken "yes" was
  yours, and is deleted at once with **Forget my voice** (or by deleting the file). The phrases
  themselves are not kept. The check makes it harder for someone else in the room to confirm
  something; a good recording of you could still pass it.

Jarvis keeps no sound. What the microphone hears is held in memory for one utterance and dropped.

Switchyard reads, but does not copy, the session files the agents' own tools write (for the
map and history), and, when usage reading is on, their saved sign-ins.

## Screen pictures

Seeing the screen from the phone is off until you turn it on in Settings, Phone. When it is
on, a paired phone can take a picture of everything on this computer's screens when asked.
Nothing is recorded continuously. Anyone holding a paired phone can then see your screen, so
leave it off on a computer others use, and remove phones you no longer have (Settings, Phone,
Paired phones).

## Agents run as you

Agents started by Switchyard run under your Windows account, with your files. Each one gets a
key that only reaches its own tasks in Switchyard, but an agent that can run commands can read
anything your account can, including `daemon.json`. "Ask me before it acts" makes an agent wait
for your answer before it runs a command or edits a file.

## Questions

Open an issue in the project's repository, or see [SECURITY.md](SECURITY.md) to report a
security problem privately.

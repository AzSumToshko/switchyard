# Privacy

Switchyard runs on your computer. It has no account, no server of its own and no telemetry.
This page lists everything that can leave your computer because of it, and what it keeps.

## What leaves your computer

| What | Where to | When | What is sent |
| --- | --- | --- | --- |
| The agents' own work | Anthropic, OpenAI, Cursor, through the agents' own tools | Whenever an agent works | Whatever that agent sends. Switchyard starts the tool; it does not see or change that traffic. |
| Update check | `github.com/AzSumToshko/switchyard` | At start and every few hours, unless updates are turned off | An ordinary download request. Nothing about you or your tasks. |
| Usage limits | `api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api/wham/usage`, `cursor.com/api/usage-summary` | Only after you turn on **Read usage limits** (Settings, Limits and safety). Off by default. | A request for your plan's usage, signed with the sign-in the agent's own tool saved on this computer. The sign-in goes only to the provider that issued it. |
| Commands to Catalina | Anthropic, through Claude Code (or your own model, when you chose one as Catalina's brain) | Only while Catalina, the voice assistant, is on, for each command it cannot answer by itself | The words of the command as text, a short summary of your tasks and projects, the last few minutes of the conversation, and, **if you turned memory on, the facts you asked Catalina to remember** (the 40 that fit the command best). Never sound: speech is turned into text on this computer. |
| Installing voice | `pypi.org`, `huggingface.co` and `github.com` | When you install or repair voice, and once when you first teach Catalina your voice, if that model is missing | Ordinary downloads of Python packages, the speech models and the voice check's model. Nothing about you. |
| Catalina's replies | Microsoft's speech service | When the voice for that language is an online one (Edge). **Bulgarian is, by default**; English is offline by default. You can choose an offline voice for each language in Settings, and download more of them there | The text of the reply. |
| A voice sample | Microsoft's speech service | When you play a sample of an online voice in Settings | The sentence of the sample. |
| Downloading a voice or a speech model | `huggingface.co`, `github.com`, and `pypi.org` with `files.pythonhosted.org`; for a voice that runs on the graphics card also `download.pytorch.org` and `download-r2.pytorch.org` | When you press Download on one, and once when Catalina is on and the offline voice chosen for her is missing | An ordinary download. Nothing about you. |
| Push notifications | The ntfy address you enter | Only when you enter one, and only when the phone app did not take the notification itself | By default only what kind of thing happened ("A task finished", "An agent needs your approval"), with no title, command or result, because the ntfy server reads every message. Choose **Show details** (Settings, Notifications, Hide what it is about) to send the title of the task or alert and a line about it. The Android app, reached over your Tailscale network, is shown the details unless you hide them on the phone too. |
| Tool updates | `registry.npmjs.org`, and the agents' own update servers | Every few hours, unless turned off (Versions) | A request for the newest version of each agent tool, and its download when it is installed. |
| Voice (Catalina) | Anthropic, through the Claude tool on this computer; Microsoft, for a language with an Edge voice (Bulgarian by default) | Only while **Catalina** is on. Off by default. | Listening and recognising speech happen on this computer. What you said after the wake word goes to Claude together with a short summary of Switchyard's state: the titles of running and recent tasks and of agents working outside Switchyard, project names, how much of each limit is used, and the last few exchanges. With the Edge voices, the text of each spoken reply goes to Microsoft. |
| Docker images | The registry an image is on (Docker Hub, `ghcr.io`, or your own), through Docker itself | When you or an agent pull, push, or run an image that is not on this computer | What Docker sends for it, signed in with the login Docker has saved, if there is one. A push sends the image. |
| Looking for images | Docker Hub (`hub.docker.com`) | When you type in the search of the pull or run form, or an agent searches | The words you typed, and the name of the repository whose tags are listed. Names of images made on this computer are not sent. |
| Scanning an image | Docker, through Docker Scout | Only when you or an agent scan an image | The list of packages in the image, with the account Docker is signed in to. |
| The phone page | Phones you paired, over your Tailscale network | Only while **Phone page** is on | What the page shows: tasks, their conversations, changes, pictures, and, if you allow it, a picture of the screen. |

Nothing else is sent. Switchyard does not report crashes, usage of its features, or anything
about your projects to anyone.

## What it keeps, and where

Everything is under `%USERPROFILE%\.switchyard` on your computer:

- **Tasks**: what was asked, the agent's answers and activity, the files it changed, and
  pictures attached to the task. The most recent tasks are kept; you can clear finished ones
  in the app.
- **Docker** (`docker.json`, `docker/compose-backups`): the compose stacks seen on this computer (their
  names, files and folders), and the text of a compose file from before each time you saved it on
  the Docker page (the newest 20). What you typed into one and have not saved is kept in the app's
  own storage until you do. Logs, environment values and logins are never kept.
- **Pictures**: screenshots of pages taken for a task, images an agent attached, and screen
  pictures a task took when it finished, kept with that task. A picture of the screen taken
  from the phone is deleted after an hour.
- **Settings** (`config.toml`), and the paired phones: for each, a name such as "Pixel 9", when
  it was paired and last used, and a hash of its key. A phone that has not been used for 30
  days (configurable) has to be paired again.
- **Settings as they were** (`settings-history/`): a copy of `config.toml` from before each of
  the last 30 changes, with who made it (this computer, or the phone's name), so a change can be
  taken back. The copies hold what the file holds, the notification token included.
- **How a window or the phone looks** (theme, text size, the tab it opens on): kept in that
  window or on that phone, not in the settings file.
- **The service's address file** (`daemon.json`): the local port and a key that changes on
  every start. Any program running as you can read it; see the note below.

- **What Catalina remembers** (`jarvis-memory.json`): only what you asked it to with "remember
  that …" or typed in the settings, at most 200 facts, and only while memory is on (off by
  default). What looks like a password, a key or a card number is refused. Remembered facts go to
  the brain with each command, as the table above says. You can see, change and remove them, or
  say "forget …".

- **Reminders** (`jarvis-reminders.json`): those you asked Catalina for, until they are said or
  cancelled. Reminders and spoken news of tasks are off by default; when on, titles are read out
  loud, so set the quiet hours if others are around.

- **Your voiceprint** (`voice/owner.npy`), only if you teach Catalina your voice for the voice check
  (off by default): 256 numbers computed on this computer from three phrases you read aloud. That is
  biometric data. It never leaves this computer, is used only to tell whether a spoken "yes" was
  yours, and is deleted at once with **Forget my voice** (or by deleting the file). The phrases
  themselves are not kept. The check makes it harder for someone else in the room to confirm
  something; a good recording of you could still pass it.

Catalina keeps no sound. What the microphone hears is held in memory for one utterance and dropped.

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

The key in `daemon.json` is not enough to change what keeps agents in check. Changing the
settings, answering an agent's request, pairing a phone, applying or committing an agent's work
and the like are done only when the desktop app itself asks (or your paired phone). This stops
an agent that calls Switchyard directly. It does not make agents strangers to your account: a
program running as you can still change files in your profile, Switchyard's own among them. Run
agents you do not trust at all under another Windows account or in a virtual machine. The full
list of what was checked, fixed and left open is in
[SECURITY.md](SECURITY.md).

## Questions

Open an issue in the project's repository, or see [SECURITY.md](SECURITY.md) to report a
security problem privately.

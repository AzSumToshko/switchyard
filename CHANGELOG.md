# Changelog

## 0.24.2

### Computer control
- In a spreadsheet, a HYPERLINK handed on as a function, as in `=MAP(A1:A3,HYPERLINK)`, counts as
  reaching outside the workbook, as one whose address is made from cells already did.

### Steadier
- With a long PATH, Switchyard no longer pauses for up to a second or two again and again: where
  each agent's program is found is remembered for a minute instead of searched for on every update.
- The Code page shows a file an agent wrote in a subfolder at once, also when Windows names only
  the folder for its first write: an open file showed the old text, and a new one was missing from
  the tree, until something else changed there.
- A schedule's trigger that watches a project's top folder no longer leaves the Code page without
  news of changes in that project's subfolders.
- When the helper that runs agents' search patterns cannot be started twice in a row, searches no
  longer wait up to 15 seconds each: for two minutes a plain word or phrase is searched without it,
  and any other pattern is refused at once with the reason.
- A page in an agent's browser that logs or sends requests without pause no longer holds up
  Switchyard: its messages are handled a few milliseconds at a time, and past 20,000 waiting its
  logging and network news are left out.
- The wake relay (tools/wake-relay) says that it closes each connection after its answer, so a
  check of it from Settings does not fail now and then on a connection being closed.

## 0.24.1

Fixes from four more reviews of computer control and of agents' search patterns.

### Computer control
- In Excel, the text of the cell being edited is read from the formula bar just before a key, a
  click, a ribbon button or the end of a call could enter it. A formula that reaches the internet,
  another program or a file is cancelled with Esc, and the agent is told. When the text cannot be
  read, Esc is pressed as well. Ordinary editing works: typing values, F2 to fix a typo, backspace
  in a formula, text such as "Totals (draft)".
- Typing many cells in Excel brings it to the front once per call, not once per cell: the cell is
  checked between the keys while the agent has the keyboard.
- In Excel's dialogs, such as a new name or a validation or formatting rule, the formula fields
  are read before OK and at the end of every call. One that reaches outside the workbook, or a
  text field that cannot be read, cancels the dialog. A name such as `=Age` or `=History` in such a
  field is taken as written. An empty field passes; one whose text could not be read does not.
- A dialog that the agent's keys open, from the sheet (Ctrl+F3 for names) or from another dialog
  (Name Manager's New), is checked the same way before a key that may accept it and at the end of
  the call: it is not left holding a formula that reaches outside.
- When you move the mouse or type while an agent works in Excel, its call stops, and once you let
  go the cell it was editing is checked as at the end of a call.
- A HYPERLINK whose address is made from cells counts as reaching outside the workbook.
- In other spreadsheet programs, keys that move the caret inside a cell (f2, home, end, the arrows
  while editing, backspace, delete) can no longer be mixed with typing letters or a formula sign in
  the same cell. Typing values and moving between cells work as before.
- In a spreadsheet, Replace, Text to Columns and AutoCorrect are not used on the screen; the excel
  tool changes cells instead.
- In a spreadsheet, a key, click or menu entry that may paste is judged by what is on the clipboard,
  so a paste option such as "Keep Text Only" or a letter in a right-click menu is judged too. The
  clipboard is read only for those, and again only when it has changed. More than a million
  characters on it are not pasted.
- The clipboard tool takes ordinary code again, such as CSS `translate(`, Python `exec(` or SQL
  `EXEC(`. It refuses only text that would be a formula reaching the internet once pasted. Notes
  with links, lists such as `- web`, CSS `@import url(...)` and lists of paths can be pasted.
- Words such as "Macronutrients" or "Macroeconomics" in a cell, or 宏 in a Chinese name, no longer
  count as Office's macro commands. On a desktop of the agent's own, "Collage", "Tempel" or "Pegar"
  counts as Paste only as the name of a paste command, not inside a longer name.

### Steadier
- Checking what an agent types or pastes into a spreadsheet takes time in proportion to its length,
  however the text is made; long crafted text could hold up Switchyard for minutes.
- More search patterns that could run for minutes are refused, including ones that use `(?s:…)`
  or `(?i:…)` or characters outside ASCII.
- Which characters two parts of a search pattern can both match is now worked out exactly, also
  for letters that match without regard to case, instead of being tried on a sample. Checking a
  pattern takes a few milliseconds, even when it nests groups deeply.
- Searches run in two small helper programs. One that runs too long is stopped at once, which frees
  its processor and memory, and other agents' waits go on working meanwhile. Its pattern is refused
  to that agent for ten minutes, and to every agent once it ran too long for two of them.
- A program's name longer than any file name is refused before it is looked up, and so is a
  program path that is too long together with the folder it starts in.

## 0.24.0

Bulgarian voices for Catalina, a display of her own, and a thirteenth review's fixes. Phones do not need to pair again;
the Android app goes to 0.22.5.

### Catalina's voices and hearing
- Women's voices for Bulgarian that run on this computer, to download in Settings: three of Glas BG
  (64 MB, about a second a sentence), four of Supertonic, and with an NVIDIA graphics card OmniVoice
  and GovorBG's own. Most of them speak English as well.
- She can hear with GovorBG, a speech model made for Bulgarian. It needs no graphics card.
- Each voice and speech model has its own Download, with how far it is, Stop and Remove. Start
  several and they follow one another. A speech model no longer needs "Install again".
- "Answers in": the language you speak, always Bulgarian, or always English.
- She stops changing her voice without a word. An online voice that does not answer is asked again,
  and when another voice has to speak instead, Settings says which one and why.
- A voice that was downloaded is checked again before it is loaded, and one for the graphics card is
  not loaded when the computer is short of memory: it takes more than 7 GB for a moment.
- Microsoft's voices for many languages are no longer offered for Bulgarian, which Ava and Emma
  spoke with a Russian sound. If you had chosen one, it stays until you choose another.

### Catalina shows, finds and opens
- A display of her own: she says the gist, and a recipe, a list, figures or what a task came back
  with stand in a window that opens by itself and does not take the keyboard. "Hide it" and "show me
  that again" work. It can be turned off in Settings, under On screen.
- She looks things up on the web: the weather, news, a price, opening hours, with where it was found.
- She opens web pages and programs from the Start menu. An address she does not know is asked about
  first.
- Play, pause, next, louder, quieter, mute, or "volume to thirty".
- With the voice check on and no voice learned, no spoken yes could ever count, and nothing said why.
  Now she says so and opens the place to learn it.
- A phone that writes to her sees the same cards in the answer.
- When she asks whether to start a task, she says it in your language and in fewer words.
- Her 3D picture is made in the background. A page with it no longer stands still at its start, for
  seconds on a busy computer.

### Catalina on the desktop
- While you use Switchyard's window, her picture on the desktop steps aside, as the usage bar
  does; she is in the window's sidebar. She comes back when you switch to something else.

### Steadier
- The app's service is built with Bun 1.3.14. The version before could stop the service without
  warning while matching some kinds of text.
- A very long file or folder name, in a request, a tool's call or a container's labels, no longer
  stops the service. It is answered as a name that is not there.
- A copy a tool is asked to save under a path too long for Windows (a screenshot, a download,
  Docker, Blender, Switchyard's own desktop) is refused with a short reason. Folders are made,
  copied and removed with the same care.
- Docker: compose files and folders named by a container are looked for only on this computer.
- A working copy whose .git file names a git folder on another computer gets no git at all: git
  would follow the file there as it starts. Places on another computer named in a tool's result, a
  memory note or a folder a tool is asked to run or search in are not looked at.
- Deleting a folder open in the editor, watched by a schedule or holding the memory notes no longer
  keeps a processor core busy; the editor shows the folder as gone.
- A program name, or a folder in PATH, too long for Windows no longer stops the service when a
  program is started or looked for. An agent's PATH with such a folder is refused.

### Memory use
- The service no longer grows by tens of megabytes each time it looks for tool updates, or each time
  an agent waits for a pattern in a program's output: the helper threads for these are kept and
  shared.
- A pattern an agent waits for or searches with that could take minutes on a long line (repeats
  such as .*.* that can match the same text) is refused with the reason. A search that still runs
  long is answered as too slow and left to finish, instead of leaving a busy thread and its memory
  behind. Output is searched line by line, and a server's log newest first, all of it.
- Patterns with `\u`, `\x`, `\c` or `\p` are read as JavaScript reads them, and a pattern the check
  cannot read is refused. A search that ran too long no longer holds up other agents' waits for
  half a minute: they get a fresh helper at once.
- Short pieces kept from long outputs, prompts and log lines no longer keep the whole text in memory.
- The agent's browser keeps only the type and size of pictures given inline, not the pictures.
- A phone that stops reading its live connection (an app Android has frozen) is let go after about
  a megabyte; the app connects again by itself and catches up.
- Reports of sessions outside Switchyard keep a limited number of turns in memory.
- Once an hour the service's log says how much memory it uses and how much it keeps, in numbers only.
- Closing a browser nobody used no longer writes an error to the log when Windows still holds its
  folder; the folder is removed later.

### Reports and the terminal
- A secret that wraps onto the next row of a terminal is hidden as a whole.
- More kinds of keys and addresses are hidden: database addresses without a scheme (the whole
  password, also when it holds @, / or a bracket), npm tokens,
  Telegram bot addresses, signed cloud storage links, and Linear, Slack app, Vault and GitLab
  runner tokens.
- A report of a very large change says that it was cut short, and its list of files is whole.
- A GitHub address keeps its host and path when only its token is hidden.

### Commits
- Ordinary lines such as `self.api_key = api_key`, and placeholders in READMEs and example files,
  are no longer taken for secrets. Real keys still are.
- A commit made from the app without pushing is checked again once it is made, and undone if a
  secret came in meanwhile. So is one made from the phone on a new branch, after its hooks ran.
- Comments and pull requests on GitHub are allowed per repository, not for every repository at once.

### Computer control
- Opening Office's macro editor or macro list, or typing a formula that reaches the internet into a
  spreadsheet, counts as running a command: "Allow in Excel" no longer covers it.
- More programs that run whatever they are given count as command windows (IDLE, gvim, Emacs,
  Sublime Text, RStudio, Spyder, Thonny), and so do LibreOffice's and WPS Office's macro editors
  and their shortcuts.
- A paste into a spreadsheet (ctrl+v, shift+insert, a Paste button or menu) is judged by what is on
  the clipboard, as typing it would be. So is any entry chosen from a right-click menu there, as
  Excel names its paste options "Values" or "Match Destination Formatting".
- The clipboard tool does not take a formula that reaches the internet.
- Paste and macro buttons are known in more of Office's languages, Russian, Bulgarian, Japanese,
  Chinese and Korean among them.
- Copying files to and from Switchyard's own desktop checks each place again right before writing.

### Asking before acting
- Catalina's Yes, on her display and in her window, can be pressed a second after a question
  appears, as on the phone: a click meant for the window under it no longer answers.
- A tool you turned off, or any tool while all agents are stopped, stays refused when a busy
  computer hands Switchyard's check the tool's details late.

### Custom models
- Agents and programs can ask only for the models you chose in Settings. The app can still use any.

### Memory
- A note for all projects that was not made through Switchyard stays out of task briefs until you
  trust it on the Memory page.
- A program without a session's proof can change or forget only the notes it saved itself.

### Phone
- On Android, each Allow and Continue waits a second before it can be pressed.

### Releases
- A release is made only from a version tag, and only from a draft its own run made, holding
  exactly the release's files. Once published, its files are listed again, and the run fails
  loudly, naming any file that is extra or missing.
- Building the service locally (tools/build-daemon.ts, and so the install script) stops when Bun is
  not the version releases are built with, unless SWITCHYARD_ANY_BUN=1 is set.
- The packed service reads no settings or variables from the folder it is started in, and each
  build checks that it does not.

## 0.23.5

Not released on its own: everything below came out in 0.24.0.

A twelfth review looked again at everything; this release closes what it found. Phones do not need
to pair again.

### Commits
- Lock files and manifests commit again: package names like `cookie` or `jsonwebtoken`, version
  ranges and integrity hashes are no longer taken for secrets. So are typed function signatures,
  .NET `publicKeyToken`, `base64url`, comparisons such as `cookie == null`, and label files where a
  key's value is just its own name ("Password").
- More secrets are found and hidden: a default after an upper-case name (`SECRET_KEY =
  os.environ.get("SECRET_KEY", "…")`), Postgres role passwords, PHP `define`, environment values
  set by a call (`os.Setenv`, `set_var`, `System.setProperty`, `Set-Item Env:`), header setters in
  any case, `curl --cookie`, credential pairs, `smtp.login`, MySQL `SET PASSWORD` and values over
  several lines in triple quotes.
- The terminal shown in the app hides secrets the same way the terminal list does.

### Asking before acting
- If a program added words to a task, resuming it from the app no longer lets those words act
  without asking. Only your own message does that.
- A permission question is never cut where you cannot see it: what is asked for and where it goes
  come first, long task titles are shortened, and a question too long to show whole can only be
  allowed once, at the computer.
- A session started elsewhere that is busy or waiting is not sent a second message.

### Memory
- No program can save a note in your name or Switchyard's, and only the app can save, change or
  forget notes for every project. Notes from your own Claude Code outside Switchyard now stay in
  their project.

### Phone
- "Show all" counts only for the request it was pressed on, and Allow waits a second after a new
  request appears, so a late tap cannot allow something you have not seen.

### Custom models
- A question refused because all agents together reached their share no longer counts against the
  agent that asked.

## 0.23.4

An eleventh review looked again at everything; this release closes what it found. Phones do not
need to pair again.

### Secrets kept out of commits, reports and the phone
- More ways of writing a secret are recognised and hidden: a default after `||` or `??`, Rails'
  `secret_key_base`, PowerShell's `ConvertTo-SecureString`, quoted strings with a prefix (`b"…"`,
  `@"…"`, `r#"…"#`) or in triple quotes, YAML blocks, values in shell scripts, Makefiles and
  Dockerfiles, `setx`, environment variables set by index, SQL passwords, every cookie in a header,
  PGP private keys, header pairs, and flags in argument lists or with their value on the next line.
- Ordinary code is no longer refused: `` `Bearer ${token}` ``, names of storage keys such as
  `TOKEN_KEY = "auth_token"`, `tokens[0]`, `nextToken()`, form rules, `${{ secrets.X }}` and error
  messages that mention a token.
- A large commit or push no longer makes Switchyard stop answering while it is read through for
  secrets: big ones are read in the background. If that reading fails, nothing is sent.
- Hiding secrets is faster: a megabyte of ordinary text takes about a fifth of the time it did.

### Phone
- Allow is offered only once you have read the whole request: scrolled to its end, opened with
  "Show all", or short enough to fit. Long runs of blank lines or spaces are shown as a count.

### Agents
- A note an agent saves during a turn you did not start in the app stays in its project; it cannot
  become a note for every project.
- Questions to your own models from agents and programs are limited in size, and each agent gets a
  smaller share, so a stuck one cannot run up a bill.
- More browsers are known as browsers, so a password is typed into them only after you allow it
  that once. The reason an agent gives for wanting a secret is shown on one line.

### Releases
- The practice run of a release also checks the version numbers and the changelog.

## 0.23.3

A tenth review looked again at everything; this release closes what it found. Phones do not need to
pair again.

### Commits and pushes
- A file with one very long line (a minified bundle, a source map, a one-line JSON file) no longer
  breaks committing or pushing. Such a line is still read through for secrets.
- A name in code such as `oauth2Token` or `sha256Hash` is no longer taken for a password.
- A web token written right after a dash or an underscore is found and hidden.

### Excel
- Ordinary workbooks that use names like `PY`, table columns or sheet names such as `'Call log'`
  can be written and saved again.
- A sheet whose formulas cannot be read, such as a protected one, is no longer passed over: the
  workbook is refused instead.

### Computer control
- One drive letter on PATH with nothing behind it (an unplugged disk, say) no longer makes every
  program you allowed ask again.
- A password is typed into any browser, and any window Switchyard cannot identify, only after you
  allow it that once. Apps built like a browser (VS Code, Slack) are treated the same way.

### Phone and Catalina
- Going on with a task from the phone, through Catalina, keeps a program's turn as careful as the
  phone's own button does.
- This computer's name on the tailnet is trusted only under the tailnet's own suffix.
- Hidden format characters are found the same way everywhere, from one shared list.

### Privacy
- Passwords in XML settings files, in command-line flags and in `.netrc` entries are hidden by
  readers of their own; ordinary text about logins and passwords is left as it was.
- The app learns only that a notification token is saved, never the token itself.
- What an event hands a schedule is kept apart from the instructions with a word made for each run.
- A program may fill in the New Task form at most once in ten seconds, and a long reason given for
  a secret no longer pushes the warnings out of view.

### Faster
- The editor's git views are quicker: the repository's filter list is read again only when its
  settings change.

### Releases
- The practice run of a release now goes through the publish steps as well, with read rights only,
  so a mistake there shows before a release is approved.

## 0.23.2

A seventh, an eighth and a ninth review looked again for every way around what Switchyard promises; this
release closes what they found. Phones pair again once (see below).

### Asking before acting
- A message from a program that waits for a free slot, or is paused, still asks before it acts when
  you later resume the task from the app. Resuming no longer gives it your freedom.
- Everything a schedule's event starts (a file, a window, a check, a webhook) asks before it acts.
  A schedule can be set to act without asking in the app; webhooks always ask.
- A New Task form filled in by a program says so ("Filled in by a program. Read it before you
  start."). Started unchanged, it asks before acting.
- Changing a rule in Tool permissions no longer answers questions that are waiting for you.
- Sending an Outlook draft shows who it goes to, its subject and its attachments, and sends only
  that draft as shown. Attachments come from the project.
- One answer about a secret covers only the place it was given for: typing it into a window is
  asked about apart from using it in a program, per window.
- A terminal opened for one program can't be turned into a shell: pagers and editors are switched
  off there, and typing into it asks.
- Restoring from the Recycle Bin shows where the file goes; network shares and Startup folders are
  refused. Excel formulas that reach the network or run programs are refused.
- The agent's own browser opens files only inside the project, however it is led there, including
  tabs and frames a page opens itself.
- Restoring from the Recycle Bin puts a file back only at a whole path shown in the question, and
  never into startup, template, profile, .git or .ssh folders.
- Agents can't read Switchyard's own window, and it hides the phone's pairing code and secret
  fields from screen pictures before showing them.
- Answers are bound to what they were given for: a push to its branch, addresses, commit and tags;
  a pull request to its repository and branches; a Recycle Bin restore to its file and place; an
  Outlook send to its recipients, text and attachments (shown in the question).
- Excel workbooks open with links and calculation held, and are refused before calculating when a
  formula reaches the network or runs programs.
- A program can't start a task early that you scheduled to act without asking, or make a commit
  message with a helper agent. A form it fills in never closes your open dialogs or takes your
  typing, can't be started for a moment, and stays marked as a program's until you press
  "It's mine now".

### Git
- Switchyard's own git work (isolated copies, reports, cleanup) never runs filter programs a
  repository sets up.
- The secret check before a commit or push can't be switched off by git settings, checks every
  address a push goes to, and pushes exactly the commit it checked. Pushing tags is asked about each
  time. Fewer false alarms: code that only names a secret (process.env.TOKEN) is not refused,
  while passwords in settings files, XML and .NET config, connection strings and command lines
  still are. Encrypted values (SOPS, Ansible Vault) pass, and every check is timed against hostile
  input.
- Commits from the commit dialog and from the phone are checked for secrets too, before anything
  is committed. Deleting a secret file and committing ordinary binaries (PDFs, archives) are fine.
- A repository whose top folder is outside the project is refused, and branches such as trunk,
  stable and release/* are treated as shared.

### The phone (app 0.22.4)
- Pair each phone again once. A pairing now holds a second key that only the phone's page can
  read, and requests from the computer itself are refused, so a page served on another port can't
  act as your phone. Update the Android app to 0.22.4 too; older versions lose notifications and
  widgets after pairing again.
- Allow is offered only for a request shown whole, on the page as in notifications; hidden
  characters are written out, long requests can be read in full, and the map opens the task
  instead of answering it.
- The screen picture from the phone goes through the same password-window check, answers reach the
  phone with keys hidden, and the widget's Continue asks first.
- Turning off "Ask me before it acts" on the phone never approves a request the phone couldn't show
  whole, and isn't offered for work started outside the app. Every way the phone answers (the
  page, notifications, voice) allows one request at a time, and only what it showed whole,
  including questions about using a stored secret. The phone server answers only devices
  on your tailnet, never this computer or a virtual machine on it.

### Safer starts and folders
- Folders must be on a local drive: mapped network drives, links that lead to a share (however the
  path is spelled) and parts of a path that can't be read are refused like network paths, and
  routes that only look at a folder check that first. The editor's own git never runs a
  repository's filter programs when it only reads.
- Redaction knows Docker's and npm's stored logins, .netrc passwords and auth headers in JSON and
  Python, and .netrc entries however they are shown. Every rule, and the check on text a schedule's
  event brings in, is timed against hostile input so no text can stall the service.
- The pairing code and secret fields show only after Windows has confirmed the window is hidden
  from screen pictures, and no secret field has a button that shows its value.
- The app starts system programs from the Windows folder by full path, opens folders without
  going through Explorer's command line, and accepts only updates whose signature names their
  version.

### Releases
- Published releases can't be changed. Each release lists the SHA-256 of every file and carries
  GitHub's build provenance (`gh attestation verify`).
- A dry run (`gh workflow run release.yml --ref dev`) builds and signs with throwaway keys and
  publishes nothing.
- The signature check accepts a self-signed certificate only for that reason, so a damaged
  timestamp or a changed file fails the release.

## 0.23.1

Two reviews of 0.23.0 and of this release looked for every way around what Switchyard promises;
this release closes what they found. Releases are also built without secrets and signed in a step of
their own.

### Asking before acting
- A plan started from the command line or by an agent asks before each of its steps acts, as a
  task started that way already does. A review loop started by a message from outside the app
  asks before its reviewer or its fixes act, and so does a task from outside the app that goes on
  after its usage limit.
- Helper jobs (plan drafts, commit messages, summaries) run without the options that let an agent
  act unasked, and no Claude Code that Switchyard starts updates itself.
- Tasks started from the command line, by other programs or by a schedule's web address ask before
  they act, even when Claude or Codex is set to act without asking in Settings.
- Only the Switchyard app can take a picture of your screen, run a schedule right away or see a
  schedule's web address secret; no picture is taken while agents are stopped or a password window
  is open. Task folders must be on one of this computer's drives.
- Catalina only allows a request by voice when she can read the whole request out.

### Computer control and the git tools
- Git's looking tools no longer start filter programs that a repository's own settings name.
- Clicks, double-clicks and "Open" in File Explorer, Start, Task Manager, launchers and any
  program's Open or Save dialog count as running commands.
- When an agent borrows the keyboard, it stops if another window comes to the front.
- In your own browser, an allowed action runs only on the tab and site you were asked about.
- A WSL command you allowed runs as the user it was allowed for; starting an allowed program runs
  the program file itself, not a shortcut's extra arguments; an option's folder must stay in the
  project.
- A push is checked against where git really sends it; pushes to main and to dev, uat or
  prod-style branches are refused when GitHub's rules can't be read. Commits and pushes are checked
  for secrets in UTF-16 and binary files too, and in what a commit hook adds.
- Reading another GitHub repository asks first. Paths to network shares are not opened before you
  answer. Taking back a standing answer also cancels the calls it had already let through.
- Pushing also checks merges, set-aside work, commit and tag messages and files kept by Git LFS for
  secrets, and asks the remote what it already has. A branch is never made from a stash, and a push
  to a protected GitHub branch is refused when its protection can't be read.
- Excel and Word open files from your project only, with macros switched off, and ask every time
  before opening a file that can hold macros. Browser uploads take files from your project only.
- Clicks in code editors, file managers and launchers count as commands, and a list of keys stops
  after a shortcut that opens an Open, Save or Print dialog.

### Secrets
- Passwords that contain "@" are hidden whole in settings, reports and logs. Very long lines are
  never split inside a quoted password, and more ways of giving one are hidden: PowerShell's
  ConvertTo-SecureString, docker, az and sqlcmd logins, zip, 7-Zip, redis-cli, ssh-keygen, openssl
  and Go code.
- A custom model's server that redirects is reported instead of followed, and moving a model to
  another server removes the key kept for the old one.
- A note you delete leaves nothing behind that a planted copy could use to pass as yours.
- Reports and logs also hide addresses with a token as the user or a password without one, and
  passwords given to net use, net user, gh secret set, ldapsearch, keytool, smbclient, mongo and
  htpasswd. A custom model's key is only ever sent to the server it was entered for, is hidden in
  reports, and is not passed to programs the agent starts.

### The app and the editor
- The terminal window and the small windows can no longer hear what Switchyard sends to other
  windows.
- Automatic updates ask about unsaved changes after the download, so changes made while it
  downloads are not lost.
- Closing a terminal under the editor asks first while a program still runs in it; browsers that
  tests start without a window close with their tab.
- Paths such as `\/server/share` are recognised as network paths and never opened. Cleaning up
  git's lock files leaves them alone while WSL or Docker runs.
- Folders are opened only from this computer's own drives, in the editor, the terminal and the Open
  buttons. Quitting from the tray is no longer cancelled when an automatic update asks at the same
  moment.

### The phone (app 0.22.3)
- A permission request's notification and the "Needs you" widget show what the agent wants to run.
  Allow is offered there only when all of it is shown; otherwise use Deny, or open Switchyard.
  Update the phone app too: an older app offers no Allow outside the page.
- Deny from a notification or widget asks you to unlock the phone first, and is never "deny
  always". Two requests from one task each get their own notification, and a failed answer leaves
  the notification with the reason.
- Committing from the phone never creates or pushes onto a main, shared or existing branch, and a
  failed commit leaves no branch behind. Turning off "Read usage limits" from the phone is refused
  when it would send work to an agent that asks less often.
- Pictures taken from the phone are limited to this computer's pages, the project's preview and the
  task's folder; reports opened on the phone no longer link to other services on your computer.
- The app counts a VPN as Tailscale only when it uses Tailscale's DNS and reaches your computer.
  Links from other apps can't open the app's internal pages, and a link that points it at another
  computer warns first.
- Allow from a notification or widget shows the whole request and asks once more ("Allow this").
  When an agent and one of Switchyard's tools both wait in one task, both reach the phone.
- The phone refuses network paths; its pictures show only this computer's pages, the preview and
  the task's own files; work is pushed from the phone only on a new branch; tool updates are started
  at the computer.

### Releases
- Releases are built without secrets or cached files, and signed in a separate step that checks
  every file first and runs only after the owner approves it.
- The program that makes and signs the installer is built on its own; built files pass between the
  release's steps within one run only; signatures are checked against the project's certificate.


## 0.23.0

Switchyard is now an open repository on GitHub, and it is where releases and updates come from. A
fourth review closed what 0.22 left open. Agents also get their own git and GitHub tools.

### One repository
- **The code, the releases and the updates live in one place**: github.com/AzSumToshko/switchyard.
  The app looks for updates there; older versions are sent on automatically.
- Releases are made from the `prod` branch. Changes come as pull requests to `dev` and are merged
  only with the owner's approval. Bugs and ideas have issue forms; security problems are reported
  privately.
- The homelab's ssh name and Wi-Fi are settings (Settings, Advanced), not built in.

### Git and GitHub tools for agents
- **New: `git_*` and `gh_*` tools**: status, log, diff, show, branches and blame; staging,
  committing, switching, branches and stashes; push and fast-forward pull; the GitHub repository,
  workflow runs, releases, issues and pull requests through your signed-in `gh`, plus commenting
  and opening pull requests. Pushing, pulling and anything sent to GitHub is asked about first.
- A commit is refused when a staged file or an added line looks like it holds a secret, naming the
  files and lines. A push never forces, never sends tags unless named, never creates a `main`
  beside dev, uat and prod, and refuses a branch whose GitHub rules require pull requests.

### Computer control
- **"Allow for <program> commands"** is offered only for a program's everyday commands with plain
  options, never for installs, and the program's own file is started.
- WSL command answers need a named distribution and a user that is not root.
- Each step of a saved browser script is checked like the agent's own call.
- The desktop tools refuse Windows-key shortcuts and keys after a shortcut that switches windows;
  Explorer, Start, search and Task Manager count as places where typing runs commands.
- Opening a file that may run with its Windows program is asked about every time. One "Allow once"
  lets one call through, and desktop calls act on the window that was checked.

### The service, memory and Catalina
- Tasks started from the command line, MCP or other programs ask before they act. A turn from
  outside the app never approves by itself, even when the agent is set to "allow".
- Agent updates hold back dependencies too: nothing newer than 48 hours, or than the release
  itself. Claude Code doesn't update itself while Switchyard keeps it current. Version checks reuse
  the registry's answer when it hasn't changed.
- Hiding secrets never splits a long line between a secret's name and its value, and catches
  Python typed settings, Ruby `=>`, R `<-` and capitalised values with digits.
- Memory: "Trust them again" on the Memory page. Agents can't change your notes after the memory
  loses its signatures; restoring from the trash keeps the writer and unpins the note.
- Cleanup offers copies whose deletion was cut short.
- Catalina: a phone's conversation closes after 10 idle minutes, and a question is answered only
  where it was asked.
- Custom models: testing a changed address never sends the stored key; addresses with an `@` in the
  password are masked fully, and editing a masked address keeps the password only on the same
  server.

### The app and the editor
- Programs with their own windows started from a terminal tab (`code .`, `start chrome`) stay open
  when the tab closes or Switchyard quits or updates.
- An update is downloaded first; if work starts during the download, the update waits instead of
  ending it.
- A second Quit no longer goes ahead while the unsaved-changes question is on screen, and Quit
  never answers an update question.
- After a git command that took too long is stopped, only lock files it surely left are removed; a
  lock another git program holds is never removed.
- Deleting a folder that only partly went to the Recycle Bin says how much went.

### The phone (app 0.22.1)
- A settings change is refused if it would send any work to an agent that asks less often than the
  one doing it now.
- Phone commits no longer use the computer's `node_modules` in the temporary checkout; hooks find
  the project's tools on PATH. Leftover checkouts are cleaned when Switchyard starts.
- Reports opened from the phone are shown as plain documents.
- The Android app connects only through Tailscale's own VPN, remembers the computer's address in
  one form, clears an approval notification only when that request is answered, and opens links in
  the browser. The Play version starts its connection only from the app.

## 0.22.0

A third review found what 0.20 left open; this release closes it. Permissions you give hold for
exactly what you meant, nothing Switchyard deletes can reach through a link, and the phone and the
app keep your work and your freedom safe in the corners that were left.

### Computer control
- **"Allow for git commands" means that git**: the answer is tied to the program file found on
  PATH and to this project, and is never offered for ssh hosts, other settings, interpreters, or a
  line that runs more than the program. A short list of everyday tools can be allowed this way.
- "Allow in Explorer" no longer covers the Run box, and the terminals inside editors count as
  consoles. Opening a script or shortcut for you is always asked about; folder answers are never
  offered for Windows, AppData or `.ssh`.
- In your own browser, running code and reading storage are asked about apart from clicking, and a
  new page is judged by where it goes. Tasks set to "allow" still ask before acting on your screen,
  in your browser, or sending things out.
- An answer you give lands only on the call it was asked for, even if the agent tries again
  elsewhere. A lookup that fails is refused, not trusted.
- **New: Computer, Permissions** lists everything you allowed for more than one use, and takes it
  back.
- A quiet session keeps its terminals and browser while its agent still runs; the Docker compose
  question lists what the file mounts and grants.

### The service, memory and Catalina
- **Discarding, applying or cleaning up an agent's copy never follows a link** inside it: a folder
  an `npm link` or junction points to keeps its contents. A task's record can no longer make
  Switchyard delete a copy or branch that isn't the task's own.
- Automatic tool updates install only a release that has itself been out for 48 hours.
- With Switchyard quit, your tool permissions and "Stop all agents" still apply to agents.
- A memory whose signatures or key were lost trusts no note as yours; pinning an agent's note or
  marking it outdated keeps the agent as its author; notes of the same name in two projects keep
  their own history.
- Custom-model keys are never erased or written in plain text when Windows' protection falters,
  and server addresses never show a token.
- Hiding secrets is fast on any text and no longer hides ordinary code (`password: string;`, test
  results); every log line, report and phone view is covered.
- A program that resumes or messages a task is named, and only that turn asks first; an agent
  writing to a task it delegated is labelled as that agent.
- Catalina keeps a separate conversation per place, checks the voice that answers an agent, names
  the task before messaging it, and asks again after "yes, but also…".

### The app and the editor
- Update checks again for running work after you answer about unsaved changes, and each question
  is matched to its answer.
- The close question says which unsaved files are kept and which are not; a failed copy is tried
  again. Moving to the Recycle Bin never deletes for good, and says why when it can't.
- A commit stopped by its time limit no longer leaves git locked; the editor's temporary save
  files never show or get committed; replace in files writes each file whole.
- "Start with Windows" follows the app to a new folder; terminals with profile helpers no longer
  hold back updates; every drawn button works with Enter and Space.
- The Code page's panel buttons sit in its top bar.

### The phone (app 0.20.1)
- **Allow only ever allows once**; a request that can't be allowed once says so.
- A commit from the phone is a normal git commit in a temporary checkout: every hook and commit
  signing apply, and nothing of yours is touched. The desktop's commit dialog no longer waits for
  the remote.
- From the phone, routing settings only move work toward agents that ask at least as often.
- The page answers to the computer's Tailscale name; no duplicate ntfy for a phone with the app;
  answered requests don't come back after a reconnect; clearer messages when Tailscale or Android
  holds the network back; the app's bridge answers only the computer's pages. A Google Play build
  is possible.

### Releases and keys
- A tag is released only from main; Rust is pinned; update notes end at a whole sentence; the
  licence check fails on an unknown licence.
- The Android keystore password is kept in the Windows Credential Manager, not beside the key.

## 0.21.0

Agents get Blender: they model, texture, rig, animate and render 3D scenes step by step, looking at
their work from every side, in a Blender of their own.

### Blender
- **Seventeen tools** (`blender`, `blender_look`, `blender_mesh`, `blender_material`, `blender_rig`,
  `blender_simulate`, `blender_render`…) for the Blender installed on this computer (4.1 or newer).
  Nothing is downloaded, no port is opened, and no add-on is needed.
- **It looks before it goes on**: pictures of the scene from any side in under a second, with edges,
  bones, x-ray, UV checker or real light, also beside a photograph to model after.
- **Every step can be undone**, a step that fails leaves nothing behind, and after a crash of Blender
  the scene is there again.
- Materials by name (gold, oak, marble, wicker, silk…), textures baked to picture files, skeletons
  with inverse kinematics, cloth, sand and grass, and a check that finds holes, stretched UVs and
  points no bone moves.
- **Renders run beside the work** on the graphics card: pictures, animations and turntables as mp4.
- The Computer page has a **Blender tab**: each agent's scene as it grows, what it is doing, and the
  renders with their progress, to look at or stop.
- Agents' Python in Blender asks first, as their shell does; files stay inside their project, and
  scripts hidden in a .blend are never run.
- `switchyard tools mcp --only blender` serves just these.

### Fixed
- A tool call that waits longer than five minutes (a render, `term_wait`) is no longer cut off.

## 0.20.0

Fewer questions and more that holds: agents ask once for a site, a program or a folder, nothing
an agent sends is taken for you, the memory stays fast with thousands of notes, and the phone
only ever takes freedom away. A full review of 0.18 found these; this release closes them.

### Computer control
- **Fewer questions**: a permission question offers "Allow on <site>", "Allow in <program>",
  "Allow in <folder>" or "Allow for <program> commands" for the task or the session. Allowing a
  mild call never covers a riskier one of the same tool. A stored secret asks once. Tasks you let
  act without asking are no longer stopped by default questions.
- The question shows the **whole call**, typed text included.
- An agent keeps its browser, terminals, servers and answers when it restarts its tools.
- Typing into a terminal window follows "Run commands". **Password managers, Windows password
  prompts and UAC are off limits**, and reading the screen stops with "Stop all agents".
- Acting in your own browser asks per site. The per-agent desktop choice applies to Claude Code
  and Codex started outside Switchyard too.
- A web request goes to exactly the address that was checked; secrets never go to this computer's
  own addresses. Agents' search patterns are stopped after 1.5 s, cancelled tasks stop their
  tools, and servers and terminals of ended sessions are closed.

### The service
- Messages, resumes and interruptions sent by programs or other agents are **marked as not yours**,
  and a task they continue asks before it acts. Agents and the command line can set only the model,
  the effort and modes that still ask.
- Continuing or resuming a session you started outside Switchyard, hiding one from the map,
  retrying a plan step, Catalina's transcript and the agents' action log are the app's alone.
  Questions to your own models are limited per caller. The settings, read by anything but the
  app, hide tokens, keys and passwords.
- **One Switchyard service, enforced by Windows**: its place is a file Windows lets only one
  process hold, released when that process ends.
- Pausing a task as it finishes no longer stops its next turn; a turn stopped by the time limit
  sends a notice; a task that continues after its limit no longer reports itself finished.
- Task history is read in the background, git calls have time limits, copies never run the
  repository's hooks, cleanup deletes only inside agents' own copy folders, daemon.log hides
  secrets and is trimmed while running, and "Run now" waits for a schedule's previous run.
- Coordination: block mode refuses every attempt, agents cannot act as each other or end
  another's claims, and messages between agents are quoted as data.

### Memory
- Stays quick with **thousands of notes** (the page answers in well under a second; which notes
  are alike is worked out in the background).
- When Switchyard is busy or restarting, tools you turned off **stay off** and tools you want to
  be asked about still ask.
- One project's notes never stand in for another's; only notes you saved in Switchyard count as
  yours or pinned by you; agents see who wrote each note and cannot change yours; at the end of a
  task an agent can only save notes.
- Import from Claude Code asks which folder when a name fits more than one, and saving a note no
  longer overwrites an agent's change made meanwhile.

### Reports and Catalina
- Reports hide many more kinds of secrets (Azure keys and SAS signatures, unsigned JWTs,
  `curl -u`, `mysql -p`, AWS files, webhook URLs, SendGrid and Google tokens, `.env` names like
  `DB_PASS`), in titles, errors and file names too; `.env` and key files keep no text in a report.
- Automatic tool updates wait 48 hours from the first newer version; Switchyard's helper jobs
  no longer appear as your sessions.
- Catalina **shows the whole text** before you say yes, names the task she would stop or pause and
  asks before pausing. With the voice check on, a voice that is not yours changes nothing by
  itself. She keeps no facts from what she read out, agents speak as themselves, and each phone
  has its own conversation. The voice install can be stopped and started again; Claude answers
  for your own brain model only if you turn that on.
- Custom-model keys are encrypted with Windows' DPAPI, and addresses with a password are masked.

### The app and the editor
- Upgrading by running a new setup keeps Switchyard in Claude Code, Codex, Cursor and Zed and
  keeps "Start with Windows"; upgrades from older versions put back what their uninstaller removed.
- The main window's first load is **0.6 MB instead of 2.1 MB**.
- Quit from the tray and installing an update ask about unsaved changes first; an idle terminal
  no longer holds back updates; a docked terminal no longer shows in the terminal window.
- Deleting in the editor moves files to the **Recycle Bin**; saving replaces a file in one step and
  keeps it hidden and its dates; unsaved text of a deleted file comes back in its tab.
- Everything clickable works from the keyboard, field edges are easier to see, and the popup,
  gauge and terminal follow Windows light/dark with the main window closed. No window has more
  of Tauri than it uses.

### The phone (app 0.19.1)
- Your pairing is sent **only while Tailscale is on**; addresses written in unusual ways are
  refused; a relay on the computer itself is never handed to a phone.
- Allow from a widget asks you to unlock; widgets hide details when the phone does.
- Each phone confirms notifications for itself, and missed ones survive a restart.
- From the phone, settings only get more careful, commits never land on the default, develop,
  trunk or release branches, and Catalina keeps each phone's conversation apart.
- Android release builds need the release key.

### Releases
- Publishing to the public releases page is automatic, and the update key has a password.

## 0.19.0

Docker without Docker Desktop's window: containers, compose stacks, logs, images, volumes and the
engine itself on one page, for you and, as tools, for your agents. Docker Desktop stays installed for
its engine and never has to be opened.

### Docker
- **A Docker page**: everything Docker Desktop's window is opened for, so that window can stay closed
  (one click keeps it so). The engine starts, stops and restarts from the page.
- **Containers** grouped by stack, with live processor and memory lines, ports that open in the
  browser, and actions on one or many. Each opens beside the list: logs, charts, a terminal, files,
  and everything about it, with passwords hidden until you ask.
- **Stacks**: a live map of a compose project's services and what waits for what, up, down, restart,
  pull, build and scale, its compose file in an editor that checks it as you type, and the logs of
  all its services in one stream.
- **Logs** of any containers together: search, levels, a strip that shows when it got busy, and
  jumping back in time.
- **Images, volumes, networks, builds, events**: pull with progress, run with a form, layers, back up,
  restore and copy volumes, look into a volume nothing uses, build history and its cache.
- **Disk use** says what each kind of cleaning removes before it does, and never ticks your data.
- **Ask an agent why this fails** opens a task with the state, the health checks and the last lines of
  a container or a stack.
- **For agents**: `docker` sees everything the page does and explains a failure in one call (`why`);
  new `docker_compose`, `docker_exec`, `docker_run`, `docker_image`, `docker_build`, `docker_push`,
  `docker_files` and `docker_volume`. What an agent does shows on the page under its name. Only its own project's
  folders can be mounted, secrets are hidden, and what runs programs asks you first.
  `switchyard tools mcp --only docker` serves just these.
- Catalina opens the Docker page when asked to.

## 0.18.0

Ready for others to use: safe defaults for everything an agent can do on the computer, nothing in
the editor that loses work, a phone that only takes freedom away, releases that carry their source
and licences, and a calmer, cleaner look with the window's own title bar.

### Look
- The main window has its own slim **title bar** with the app name, the open page and the window
  buttons, in place of the Windows one.
- A **calmer look in every theme**: one set of surfaces from the sidebar to the cards, thin solid
  edges instead of dotted ones, consistent corners and quieter scrollbars.
- The **sidebar** marks the open page quietly and leaves out sections with nothing in them.
- The **Map** is easier to read: cards on a gently dotted canvas, thin solid lines between them,
  and the "…" button only when you point at a card. Usage limits at its top are grouped, each
  with its agent's mark.
- The main window opens faster: the Code and Memory pages load when you first open them.
- A dialog no longer covers the title bar: the window can be moved, minimized and closed while
  one is open.
- A permission request shows "allow once" first everywhere (Today, the task inspector, the
  popup); a lasting "allow always" comes last.

### Computer control
- **Safe by default**: tools that change the computer, reach the internet, use a password or key,
  or run programs ask you first, and so does clicking on your own screen. Your saved choices
  still count.
- Turning off "Run commands" (or setting it to ask) also covers terminals, background processes,
  dev servers, Linux commands, starting programs and opening things for you.
- A stored secret is never used without asking when it has no sites, nor given to a program or
  typed into a window without asking. New secrets ask before each use. A secret is never sent to
  this computer itself.
- Agents' web requests never reach link-local addresses or Switchyard itself; redirects are
  checked at every step and large answers are cut at 20 MB.
- While all agents are stopped, they can only look at this computer: no pages, window pictures,
  mail or network checks.
- An agent can no longer see or stop another agent's browsers and servers, or pose as another
  agent's session.
- If you choose a desktop of its own for an agent, it stays there; only you can put it on your
  screen.
- Opening a file in VS Code or Cursor no longer goes through the command prompt.
- Typing into a terminal that is already open follows "Run commands" too.
- Switchyard's own browser starts when Edge hands its start over to another window of itself.
- Report pictures start a project's own dev server only in a project you registered, or for a task
  you let act without asking.

### The editor
- **Closing the window no longer loses unsaved files**: Switchyard asks first, and unsaved changes
  come back in their tabs the next time you open the Code page.
- Saving keeps a file's **encoding** (UTF-16, UTF-8 with or without its byte order mark) and each
  line's own **ending**. Files in older encodings open read-only, so they are never changed by
  mistake.
- Files between 2 and 4 MB can now be saved. Larger files get a plain message.
- **Replace in all files** leaves alone files that changed since the search, files with unsaved
  changes and files that are not plain text, and says which.
- **"Commit all"** commits only the changes in the folder you opened.
- Fetch, pull and push stop after 5 minutes instead of waiting for ever.
- **Undoing an agent's edit** puts back only the part it changed, never the lines around it, or
  tells you it can't.
- Deleting or renaming a **link or junction** in the file tree affects only the link, never the
  folder it points to.
- **Find and replace with a pattern** keeps each line's own ending and changes only text the
  search showed.

### The phone
- The Android app (0.18.0) talks over plain http only to your **Tailscale** address; any other
  http address is refused with a plain message (https still works).
- On Android 11, **Allow** from a notification or a widget asks you to unlock the phone first.
- A phone you use **stays paired**: its sign-in is renewed daily while you use it.
- Notifications through **ntfy** say only what happened, not the command or task title, unless you
  choose "Show details" (Settings, Notifications).
- From the phone, work is **never committed onto your main branch**: it goes on a new branch made
  beside the one your computer has open, without switching it.
- From the phone, "Stop a turn after" and "Call a task stuck after" can only be made shorter.
- The wake relay's address must be on Tailscale unless it uses https.
- Two phones asking for the screen at once both get the picture, and Catalina's conversation
  typed on one phone is not shown on another.
- Running a task again from the phone asks first, unless the computer lets that agent act by
  itself; "allow always" and other lasting answers are given only at the computer.
- With details hidden, an approval reaches the Android app as a plain notice that stays, instead
  of vanishing.

### The service and the app
- Agents can no longer throw away a task's or a plan's work, apply a plan, clear the task list,
  clean up leftovers or stop your own sessions outside Switchyard: do these in the app. A task an
  agent runs again asks before it acts.
- **Cleanup** never offers branches you made, branches that are checked out, or branches whose
  commits exist nowhere else. Removing an agent's copy keeps its branch when it holds work.
- The usage strip, the tray popup and Catalina's window can do only their own jobs.
- An agent can no longer post, claim files or read messages as you in coordination.
- When something goes wrong in the app it is written to `~/.switchyard/app.log`, and
  notifications keep coming after an internal fault.
- Updating by hand waits while Switchyard's service is busy and not answering.
- **Uninstalling** also removes Switchyard's hooks and tools from Claude Code, Codex, Cursor and
  Zed. Your data in `~/.switchyard` stays.

### Updates, source and licences
- Updates are still looked for automatically, but Switchyard **asks before installing** one,
  unless "Install updates automatically" is on (off for new installs).
- Each release on the public releases page has its **complete source** attached beside the
  installer, back to 0.17.0.
- The installer carries **THIRD-PARTY-NOTICES.txt**, the other free software inside Switchyard
  and their licences; Settings, Updates opens it with "Licences".
- Releases: every test, the desktop app's Rust tests and the licence list must pass before
  anything is built; signing keys reach only the steps that sign; the update key can have a
  password.

## 0.17.2

- **Only one Switchyard service runs.** On a busy computer the app could take a slow service for
  a stopped one and start another, many times over; several of them then each believed they were
  the only one. Twenty of them, about 800 MB each, could fill the computer's memory until other
  programs failed to start ("0xc000012d"). The app now starts the service only when nothing is
  listening at all, one start at a time, and waits longer for a busy one; a service that is not
  the one in charge always stops itself.

## 0.17.1

Fixes from a review of 0.17.0, most of them about what an agent or a phone may decide.

### Security
- **An agent could pass for the app** by sending a web request through its own `http_request`
  tool to Switchyard's service, which took requests from its own process for the app's. It no
  longer does; Catalina, the only part that calls the service from inside, shows the app's proof.
- **Allow on the phone answers "once"**: in the notification, the widgets, the map and the task
  sheet it no longer picks "Yes, and use auto mode" when a plan asks to be approved. The `a` key
  of the terminal dashboard is fixed the same way.
- **A phone takes freedom back, it never grants it**: "Don't ask", a mode that acts unasked, and
  switching asking off for a running task are offered on the phone only for an agent that the
  computer already lets act by itself. Delegation depth and "When an agent reaches for another's
  file" can only be made stricter there.
- **A phone pushed out by a ninth pairing** stops receiving events at once.
- **More secrets are hidden** in logs and reports: names such as `db_password`, `github_token`,
  `clientSecret` and `myApiKey`, not only the bare words.

### Fixes
- **Undo in the editor's agent panel** no longer deletes a file that Claude wrote over: when the
  agent's record does not say what a file held before and git knows the file, it is left for the
  Git panel.
- **Continuing after a usage limit** no longer ends a review loop as "did not finish": the loop
  goes on when the continued turn ends.
- **Quick start in the tray window** starts one task, however often Enter is pressed while it
  starts.
- **The tray app no longer stops updating** (usage, notifications) when a usage reading comes with
  an empty provider name.
- The task list loads on a first start with no task folder yet.
- Ending what holds a port no longer reports the port as still held a moment after its process
  ended.

## 0.17.0

Switchyard becomes a whole development environment. It has an editor beside the agents, the
voice assistant is Catalina with a woman's voice and does the work you ask for, and the phone can
give, steer and judge work as the computer can. Agents share a long-term memory, and Settings has
room for everything, on the computer and on the phone.

### Settings
- **A much larger Settings page**: an overview, search over everything (Ctrl+F), and new sections
  for notifications, new tasks, reports, limits and safety, appearance, shortcuts, data and
  storage, privacy, backup and history, and advanced settings.
- **Notifications by topic**: for each kind of news the computer, the phone, both or neither;
  quiet hours; when a limit warns; and hiding what a notification is about.
- **What a new task starts with**, how often a task is continued after a limit, how much of a
  limit is left for your own sessions, and what reports hold and how many are kept.
- **Appearance**: size, row height, accent colour, motion, clock, the first page and what the
  sidebar lists. More settings for the editor and the terminal.
- **History**: the last 30 changes with who made them, each with a way back. Settings can be saved to a
  file and read in again, without keys.
- Changes you have not saved are still there after you look at another page, and saving keeps
  what was changed elsewhere meanwhile.
- **Settings on the phone** (the gear): theme, text size, first tab and refresh for the phone, and
  the computer's settings with search. What gives agents more freedom can be taken back from a
  phone, but only granted at the computer. "Change settings from the phone" (Settings, Phone)
  turns it off.
### Memory
- Claude, Codex and Cursor share a **long-term memory**. A task starts with the notes of its
  project that fit what you asked for, looks up more while it works, and writes down what the
  next agent should know: what you prefer, what was decided and why, traps, steps that work. An
  agent that did real work and wrote nothing is asked once, before the task ends. Notes of one
  project are never given to agents working on another.
- A **Memory page** shows the notes in three ways. The **graph** has a region for each project and
  a badge for each note, which opens into a card you can read as you zoom in; links are curved
  lines, notes can be dragged and draw their neighbours along, and a small picture of the whole
  shows where you are. The **universe** is the same as a sky to fly through: projects are
  galaxies, notes are stars. The **list** can be sorted. In both pictures, pointing at a note
  lights up what it is linked with, and a search lights up what it found. Filter by project, type, tag, or what is pinned, outdated, not linked or never read;
  search as the agents do; write, link, pin, correct and delete notes; see what a note said
  before and put it back. The notes are Markdown files in `~/.switchyard/memory`.
- **Import from Claude Code** brings in the notes it keeps for each project by itself.
- `switchyardd memory list|search|show|add|path` does the same from a shell.
- **Settings > Agent instructions**: every text Switchyard sends to agents by itself, 21 in all,
  can be read, edited, compared with the original and put back, and the whole message a task
  starts with can be previewed.

### Computer control
- Agents can work the **whole computer**, not only files and a browser
  ([docs/computer-control.md](docs/computer-control.md)). Each tool says what it risks (looks,
  acts, changes the system, reaches outside), and **Settings, Tool permissions** sets every tool,
  MCP server and secret to on, ask or off, for everyone, one agent, one project or one agent in one
  project. Everything is on until you say otherwise; one switch (or Ctrl+Alt+Shift+Esc)
  stops them all, and every action is in a log.
- **The desktop**, two ways per agent: on your own screen with a **drawn cursor of its own** that
  works windows through UI Automation without taking your pointer or keyboard, and waits while you
  use the window it needs; or on **a desktop of its own** in Windows Sandbox, with files passed in
  and out through one shared folder.
- **Terminals that stay open** (type, read the screen, come back later), background processes and
  hosts; **system tools** for processes, ports, software, services, WSL and Docker, the network,
  files and the Recycle Bin; **secrets** used by name from Windows Credential Manager without the
  value ever reaching the agent; extras for the machine's profile, Office and schedules started by
  events; a **browser extension** that lets an agent work in your own browser after a pairing code.
- **MCP hub**: the MCP servers set up in Claude Code, Codex, Cursor and Zed are listed in one place
  and offered to every agent, each on or off per agent and project.
- The **Computer** page shows agents' desktops, browsers, terminals and actions as they happen.

### The editor
- A **Code** page: Switchyard is an editor as well. Open one folder or several, browse and
  change files in a tree, edit in tabs and side-by-side panes with syntax colours, search and
  replace across folders, see errors, completion, definitions and renames from language servers,
  and stage, commit, pull and push in a git panel. Agents' edits show up in open files as they
  happen. [docs/editor.md](docs/editor.md) says what is there and what Zed has that is not yet.
- It reuses Zed's work where that carries over: the language definitions and highlighting
  queries for 18 languages, 11 themes, the file icons, the default keys (Ctrl+P, Ctrl+Shift+P,
  Ctrl+Shift+F and the rest; Ctrl+N stays "new task") and the fuzzy matcher. It uses the
  language servers and extension grammars Zed has already installed, and downloads none.
- An **agent panel** on the Code page (Ctrl+Shift+/): talk to an agent beside the code. Each
  conversation is an ordinary task, on the Tasks page and the Map from the moment it starts.
  The panel shows the agent's thinking, each step with its result, the plan, the project's
  check, the review by a second agent, the agents it started, and its questions and permission
  requests as cards you answer in place. Its edits land in the open folder as they are made,
  with Keep and Undo for each file. With Review on, every turn that changed files is checked
  and reviewed before it is shown as ready.
- **Tasks, the Map and the editor are linked**: "Open in the editor" on a task or a Map node
  opens its folder, conversation and changed files; a file an agent is working on carries its
  mark in the tree and on its tab; an agent can show you a file or its changes in the editor.
- **Staging part of a file, and blame.** A changed part opens in place (Ctrl+', or a click on
  its mark) with Stage and Restore; Alt+Y stages it and goes to the next. The side-by-side
  view has a Stage or Unstage button for each part. The line under the cursor says who last
  changed it and when; Alt+G B shows that for every line.
- **Quick fixes and refactorings** from the language server (Ctrl+.), and **inlay hints**:
  parameter names and worked-out types written small between the code (Ctrl+Shift+; hides them).
- **Markdown preview** (Ctrl+Shift+V, or Ctrl+K V for beside the text), following the text as
  you type. Links to files open them; a web link shows its address before it opens in the
  browser; pictures on the internet are not fetched.
- **Back and forward** through the places the cursor has been (Alt+Left, Alt+Right, or the
  mouse's side buttons).
- **Ask an agent from the text.** Ctrl+Enter opens a one-line box under the selection: say how
  the code should change. Ctrl+. on a line with a problem offers "Ask an agent to fix this",
  and the Problems panel hands over one problem, a file's or all of them. Commands explain,
  test, document and review the selection. The spark in the Git panel writes the commit
  message from what will be committed.
- **Run a script** (Alt+Shift+T, Alt+T for the last one again): the scripts of `package.json`,
  cargo, make, go and pytest, typed into a terminal under the editor.
- **Go to a symbol in the project** (Ctrl+T, or `#` in the file box).
- **More of git**: a file's history, a commit as a tab with what it changed, the file as it
  was at a commit, merge conflicts with "keep current, incoming or both" in the text, and
  stash. A click on a blame note opens that commit.
- **Sticky scroll** (the lines of the class and function you are in stay at the top),
  **indent guides**, and a **minimap** (off until switched on).
- Settings has an **Editor** section: theme, font size, wrapping, autosave, format on save,
  inlay hints, sticky scroll, indent guides, minimap, ignored files.
- The command box lists the commands run lately first, the file box the files opened lately,
  and a quick fix can make a new file ("Move to a new file").
- The editor **asks before it trusts a folder**: language servers start only in a registered
  project or a folder you trusted, and a bar says so otherwise. In a folder that is not
  trusted the run list offers nothing and no agent writes the commit message. The TypeScript
  server uses a trusted project's own TypeScript when it has one.
- **A keymap file of your own**, in Zed's format, opened and saved from a tab that lists what
  is wrong with it and every command with its key (Ctrl+K Ctrl+S). Your keys win over the
  defaults and work the moment you save.
- **Snippets of your own**, from a snippets file in the format VS Code and Zed share, offered
  among the completions with tab stops, file name and date variables, and a scope by language.
- A **terminal docked under the editor** (Ctrl+`): your own shell and prompt, several tabs,
  coloured by the theme. This changes an earlier rule: the main window may now write to the
  shells it docked (and only those; see E11 in the security audit).
- **Licence**: Switchyard is now under the GNU General Public License, version 3 or later (it
  was MIT; earlier versions stay MIT). The editor reuses parts of Zed, which are under the GPL,
  and a build that contains them has to be given out under it. Whoever has a copy may have the
  source of that version: [SOURCE.md](SOURCE.md) says how to ask, and Settings, Updates says it
  too.
- The routes behind it (`/ide/*`) are for the desktop app only and reach only the folders you
  opened. The phone has no editor yet.

### Interface
- A design pass over every page, after an outside audit. Comments, line numbers and small grey
  text are lifted to a contrast that can be read in every theme, the keyboard's focus ring is
  the theme's accent, and panels, heads and the status bar share their heights.
- **Settings** shows one section at a time, chosen in a list under five headings; a dot marks
  a section with unsaved changes, the save bar appears only where something waits to be saved,
  and a narrow window gets a section select instead of losing the list. Projects are a list
  that unfolds. Disabled fields and buttons have a look of their own instead of fading.
- The **sidebar** keeps "Stop all agents", Catalina and the service line in sight in a short
  window, marks the open page with a stripe, and lists Schedules with the other pages.
- **Tasks, the Map, the tray popup** and the activity pages are easier to read and to use
  from the keyboard: the popup offers the agent's own answers to a request, the Map fits the
  window with larger cards and can be walked with the keys, tabs look the same on every page,
  and a limit turns amber at 80% used and red at 95%.
- **Computer**: rows show their state in one column, the picture of your screens can be folded
  away, and an agent's desktop picture opens at full size on a click.
- In a narrow window the agent panel on the Code page opens over the editor instead of
  squeezing it, and the file panel steps aside while it is open.
- The desktop app's windows and the phone's page are one React and TypeScript codebase (`ui/`),
  typechecked against the daemon's own types and bundled by Bun.
  The plain-JavaScript files under `app/ui` and `app/mobile` are gone.
- The two Python scripts that drew the icons and illustrations are Bun scripts now
  (`tools/build-assets.ts`, `tools/apply-icon.ts`); building needs no Python.

### The phone
- **Give work as on the computer**: a new task takes pictures (with the new Android app),
  templates, recent prompts, review rounds, several projects, and shows which agent would get it.
  Change a task and run it again, or add to one that is waiting.
- **Agents' questions** are shown on Now and answered there, with their choices or in your own
  words, and a permission request has every choice the agent offers.
- **Write to Catalina** from the phone: "start a review of billing" and she does it. She answers in
  writing, the computer stays silent, and she can do no more than the phone itself may.
- **Read a task's changes** file by file and apply or discard them, follow an agent's work live, and
  open any step to see what it ran. Compare two agents' work and keep one.
- Ask for a **review** with a note, send its findings back, or end the review loop.
- **Plans** are changed step by step before they start, and a failed step is tried again.
  **Schedules** are opened, changed and followed.
- **Search every task**, reread past conversations, see who works on which files in every project
  and write to them, stop all agents and let them go on, and see where the tokens went.
- A pull request always gets a branch of its own. The app's update offer and pull to refresh no
  longer interrupt typing.
- The Android app is 0.17.0: it can choose pictures. Install it from the phone's page.

### Catalina (until now Jarvis)
- The voice assistant is called **Catalina**. She answers to "Catalina" and "Каталина", and
  settings from before move to her name and her voice by themselves. Any other name works too.
- **She speaks with a woman's voice**, and each language can have its own: 44 to choose from, with
  a sample to hear first, and her speed, pitch and loudness. English is spoken on this computer
  (Amy, downloaded once). There is no such voice for Bulgarian, so by default **what she says in
  Bulgarian is sent to Microsoft to be spoken** (Kalina); choose Dimitar to keep it here.
- She can be **warm, brief, playful or formal**, call you by a name you choose, and open her first
  answer of a day with a greeting and what is waiting.
- She does more of the work from a sentence. She can pause a task and let it go on, answer a
  question an agent put to you with one of its choices, open a page or a task in the app
  ("show me the map"), and tell you what a finished task said and how many files it changed.
- Work that belongs to no project goes to **the desk**, a folder of her own: "find out
  when the shop opens tomorrow" starts an agent there.
- **Permission requests by voice** (off by default): "allow it" reads out what the agent asked
  and waits for your yes, and with the setting on she asks by herself when a task needs
  approval. She allows or refuses once, never "always". A request to use one of Switchyard's
  own tools is answered the same way.
- When an agent asks you a question, she **reads it out with its choices** and listens for
  what you say (with news of tasks on, or for work you started by voice).
- A task you started by voice is told aloud when it ends, even with news turned off, and
  comes back with its answer: "find out … and tell me" is answered in a few sentences. In the
  quiet hours only if you spoke to her in the last quarter of an hour.
- You can **type to her** instead of speaking, from her block in the sidebar. The answer is
  shown and not said, and it works while the microphone and the speech service are off.
- The sidebar shows the **conversation** with her (folded to one line when it has been
  quiet), a waiting **question with buttons that say what they do** and the seconds left, and
  "Stop speaking" while she talks.
- She is **one blue orb** in every state; what she is doing shows in the colour and shape of
  its rings and glow. Her window has a visible microphone button, "Hold to talk" and a handle
  to drag it by, and the speech bubble has a tail, more room and scrolls when it is long.
- Settings has a **section of her own**, under her name, in eight parts: about her, voice,
  hearing, mind, speaking up, what she may do, on screen and activity. Voices are heard before
  one is chosen, and renaming her also changes the word she wakes to.
- Settings shows **what she remembers** (change or forget a fact, forget everything, add
  one), lists her **reminders** soonest first (cancel one, or add one with a date and time),
  and **teaches her your voice**: the phrase to read, how many are in, why one was not taken.

### Security
A full security review was done, with what was fixed and what is open. In short:
- The key in `daemon.json` is no longer enough to change the settings, answer an agent's
  permission request, apply or commit its work, pair a phone, install tools or speak as you to
  other agents: the daemon does those only for the desktop app. An agent that reads the key and
  calls the API is refused. The terminal dashboard can therefore no longer answer permission
  requests; use the app or the phone.
- **Source control is off in a folder until you trust it**, so a downloaded repository cannot run
  its own programs just by being opened. The app starts no agent there either, and offers to trust
  the folder; a terminal opened for it starts in your home folder and says why.
- An adapter is never fetched with `npx` as a task starts (it ran in the task's project
  folder). Install adapters on the Versions page or in Zed.
- Catalina asks "shall I?" before a spoken command starts a task or messages one (Settings,
  Catalina, to turn that off), and treats titles as data.
- "Ask before it acts" now also asks before the project's check runs. Only the word `allow`
  approves automatically; anything else asks.
- A worker can pass only a fixed list of fields when it delegates, and cannot give a sub-task
  more freedom than it has.
- Each window of the app may call only the commands it uses. The phone's page runs only its
  own script (hashes in its content policy). A forgotten phone is disconnected at once, and
  cannot photograph the screen unless that is switched on.
- Automatic tool updates wait until a version has been the newest for two days.
- The wake fix runs elevated only if the script still has the hash Switchyard wrote.
- GitHub Actions are pinned to commits.

### Fixes
- A folder named by its short Windows name (`RUNNER~1`) is the same folder as its long name
  (`runneradmin`) for the memory's projects, copies saved into a project, the agent's own desktop's
  shared folder and the Recycle Bin, whose items could not be put back by path or found by id.

## 0.16.0

Switchyard becomes the orchestrator for every agent on the computer: it shows what each one
waits on, stops anything from anywhere, keeps agents on one project out of each other's way, and
gives them a browser and tools of their own. It also listens: Jarvis takes spoken commands in
Bulgarian and English.

### The map
- Closed threads leave the map at once: Claude Code's own session files, Zed's closed threads
  and archived Codex threads are read, not guessed from log times. Idle sessions leave after 10
  minutes, and any agent can be dismissed by hand.
- What an agent waits on is drawn as its own node, like a spawned agent: tool calls, background
  commands, checks and reviews, each with a timer. Each can be stopped by itself.

### Stop anything, from anywhere
- Switchyard tasks, outside Claude and Codex sessions and single commands can be stopped from
  the map, the phone, the CLI and the MCP tools. Stopping a task ends everything it started.
- `switchyard ps`, `status`, `logs -f`, `wait`, `stop`, `report`, `open` and `shutdown`, all with
  `--json` and exit codes scripts can tell apart. The MCP tools wait on several tasks at once
  and can stop outside agents.

### Reports
- Every finished task gets a report: a summary, the diff, check and test results, screenshots of
  what changed, and the full log, on its page, on the phone, and as one HTML file to share.
- The report is the first tab of a finished task, and a task watched while it finishes turns to
  it. It leads with the kind of work (feature, bug fix, deploy, refactor, docs) and what that
  kind calls for: the links the work left, live ones first (Vercel, Netlify, Cloudflare, Fly and
  other deploy addresses, GitHub releases, pull requests, servers on this computer); for a bug
  fix, the cause and each changed stretch of lines, which opens the diff there; for a deploy,
  the version, tags, where it runs and how to check that it is live. Then what to test, what is
  left open, the agent's own final message in full, the tasks it handed work to, and the
  commands that deployed, released or pushed.
- When the work changed something people see and nobody attached pictures, Switchyard takes
  screenshots at desktop and phone width itself: of the deployed site, a server the work left
  running, the project's dev server (started for this and stopped again) or a page on disk,
  within about 90 seconds. When it cannot, the report says why.
- Sessions started outside Switchyard get a report too, once a turn that changed files or
  deployed something ends: from the session's own log, with the same parts. It shows on the
  session's panel on the map, on Today, and as a "Report ready" notification on the computer
  and the phone. Turns that only answered a question get none.
- Tasks another task started no longer announce their own end while the parent works; the
  parent's report lists them. Tokens, keys and passwords are taken out of everything a report
  keeps.

### Terminal
- "Open in terminal" resumes a Claude, Codex or Cursor session in a terminal inside Switchyard,
  or forks it when the session is still open elsewhere.

### Sleep and wake
- Put the computer to sleep from the phone, the widget or the app (it asks first when work is
  running). The Android app wakes it with Wake-on-LAN on the home network, or through a small
  relay on another always-on machine when away. Settings > Health arms the network card.
- The Android app is now 0.16.0.

### Jarvis
- An always-on voice assistant: Whisper large-v3-turbo on the GPU hears Bulgarian and English,
  Claude Haiku answers, Piper speaks. It starts, lists and stops tasks, reports usage and puts
  the computer to sleep. Off until turned on in Settings > Voice.

### Agents that know about each other
- Agents on the same project see each other, claim the files they are about to change, and
  message each other. Hooks for Claude Code, Codex and Cursor warn, ask or block before an edit
  to a file another agent holds (`switchyard coord install`).

### Tools for agents
- A `switchyard-tools` MCP server replaces the Playwright MCP: a browser per agent driven over
  the DevTools protocol, compact page snapshots (about a tenth of Playwright's size), clicking by
  visible text, page checks, screenshots at several sizes, visual diffs, accessibility checks,
  dev servers, HTTP requests, and questions to you that also reach the phone
  (`switchyard tools install`).

### Custom models
- Your own model servers (Ollama, LM Studio, llama.cpp, vLLM, here or on another computer) can
  be added, tested, turned off and removed in Settings > Custom models. A task on one is run by
  Claude Code or Codex talking to your server, with settings given only to that run, so it does
  not use your plan. Choose one in the new-task dialog, on the phone, with `run --agent`, through
  `delegate`, or by routing; a server that does not answer is skipped with the reason.
- `switchyard ask "<question>"` and the `ask_model` MCP tool put a quick question to one, and
  Jarvis can use one to understand commands, falling back to Claude.

### Versions and models
- A Versions page shows the installed and latest Claude Code, Codex and Cursor CLIs and agent
  adapters, and updates them when nothing is running. New models, such as Opus 5.6, are found
  from the adapters themselves.

### Usage
- Usage refreshes every 30 seconds, and Claude's bars follow local use between readings instead
  of freezing while the provider asks Switchyard to wait. Estimated values are marked.

### Fixes
- Cursor's agent installed by Zed shows on the Versions page, and Cursor's usage and sign-in come
  from the agent's own sign-in, so the Cursor editor is no longer needed for them.
- "Allow waking" in Health turns green by itself once Windows has the change.
- Tests no longer leave thousands of temporary folders behind.
- `switchyard tools install --help` printed nothing and installed instead; a flag a command does
  not know now stops it.

## 0.15.0

Switchyard becomes the remote control for your agents: everything can be done from the phone,
and every agent can be steered, paused and stopped from both screens. The Android app gets
home screen widgets and its own notifications that you can answer.

### Widgets and notifications
- Nine widgets, each in several sizes from one cell to a 4×4 block, and each resizable:
  - **Overview**: what is working, what needs you, done and failed today.
  - **Needs you**: permission requests with Allow and Deny, work to review, and work a limit
    stopped, with Continue.
  - **Working now**: every agent at work, with what it is doing and for how long.
  - **Limits**: session and weekly limits, with when they reset or run out.
  - **Today**: tasks, commits, sessions and tokens, per project.
  - **Quick actions**: new task, new plan, the map, stop all, usage, schedules and history.
  - **Plans**: step by step, and the ones ready to apply.
  - **Schedules**: when each runs next, with Run now.
  - **Recent results**: what finished or failed, and what waits for review.

  Every row opens the matching page in the app. Stopping work and running a schedule ask first,
  over the home screen. The widgets follow the phone's light and dark mode and its corner
  radius. When the computer cannot be reached they keep the last state and say since when.
- Notifications come from the app itself, at once, over a connection the app keeps open to the
  computer (`/api/events`). A permission request has Allow (after unlocking the phone), Deny
  and Open; a request answered elsewhere disappears from the phone. Finished and failed work,
  plans, alerts and new versions each have their own channel, which Android lets you mute
  separately. A quiet ongoing notification says how many things need you.
- ntfy is only a fallback now: it is used while no app is connected, and what it delivered is
  not repeated when the app comes back.
- The app asks for notifications on first start, and once for permission to run in the
  background. More > Day has a "This phone" section showing both, the live connection with an
  off switch, a test notification and a button to add a widget.
- The widgets and the ongoing notification also refresh every 15 minutes and after the phone
  restarts.
- The Android app is now 0.15.0. Phones on 0.14 are offered it.

### From the phone
- A task's page shows the whole conversation and follows it live. While the agent works, you
  can interrupt it with a new instruction; it stops, reads it and carries on.
- Pause, resume (optionally with a message), stop, and kill a task that does not stop. Run it
  again with the same or another agent, have another agent review it, see its changes as a
  diff, and commit them with a written message, on a new branch, pushed, with a pull request.
- Permission requests show exactly what the agent wants to do (the command, the file, the
  address) and every answer it offers, including "always allow".
- "Ask me before it acts" can be switched on or off for each task while it runs.
- New task has the agent's models, effort and modes, ask-first, an isolated copy, a review
  loop, a race between two agents, pictures when it finishes, and a start time. Tasks can also
  be started in folders you open to the phone in Settings, with a folder browser.
- A conversation you started in Zed or a terminal can be carried on from the phone once it
  has stopped, as a task you can steer.
- Pictures: before and after shots of the app, screenshots and images agents attach, and, if
  you allow it, a picture of the computer's screen at any moment.
- A notification about a task opens that task.

### On the computer
- Pause, resume and kill next to Stop; typing while an agent works interrupts it.
- Permission requests show their detail, and an answer can no longer land on the next request.
- A Pictures tab with everything a task photographed or attached.
- Settings, Phone lists the paired phones with when each was last used, and can forget one.
  It also has screen sharing, the folders open to the phone, and how long a pairing lasts.
- Settings, Behaviour: reading usage limits (now off until you turn it on), a limit on how long
  one turn may run, and when a quiet task is reported as stuck.

### The map
- Many agents no longer make one tall column. Every group of agents, including the dozens one
  agent hands out, spreads over as many columns as fit the window's height, and projects fill
  the room other projects leave free.

### Safer by default
- New installs ask before agents act, and Claude starts in "accept edits" instead of
  "bypass permissions". Existing settings are not changed.
- Agents end with the service: on Windows they run in a job that closes with it, and any left
  over from a crash are ended at the next start. Checks are stopped with their task.
- Workers' access to Switchyard is limited to their own tasks, with a key of their own.
- The phone page checks that it is really on Tailscale, rejects requests for other host names,
  expires phones unused for 30 days, and keeps a list of them.
- After a crash, tasks that were running are marked interrupted and their isolated copies are
  saved.
- `PRIVACY.md` lists everything that leaves the computer. The README no longer says "nothing".

### Fixes
- A "Retry-After" date from a provider no longer turns into a wait of NaN.
- Cursor on an unlimited plan no longer shows as an error.
- Text that merely mentions a limit is no longer taken for a usage limit being hit.
- A request that may have been carried out is no longer sent twice when the reply is lost.
- An MCP call without a folder now says so instead of working in whatever folder the service
  happened to start in.
- File names are passed to git literally.
- The tray polls less often while no window is open; the session scan skips day-old sessions.

## 0.14.3

- The map shows who really delegated a task. A task handed out through the tools used to be
  drawn under whichever session of that agent was active last in the project, which was wrong
  as soon as two sessions worked there. Switchyard now reads the call in the delegating
  session's own log, keeps the answer with the task, and guesses nothing: when that session is
  gone, the task stands under the project.
- The map grows downwards. A project sits on top with its agents below it and the agents they
  started one step further in, like the roots of a tree. A project with many agents is spread
  over a few columns. Lines no longer run on top of one another.

## 0.14.2

- After an update the desktop app could show "not connected" for up to a minute: two copies of
  the service started at once, and the one that stepped aside took the address file with it.
  The one that stays now writes it again.

## 0.14.1

- Opening Switchyard on the computer now offers a newer version in a dialog, with "Update now"
  and "Later". The automatic install is unchanged.
- Opening the Android app does the same when the computer carries a newer app, and the phone
  gets a notification about it once. The card on Now stays until the app is updated.
- A new icon in black and white: a white track crossing a grey one on a black tile.

## 0.14.0

Switchyard now keeps itself current, on the computer and on the phone.

- The desktop app installs updates by itself. It looks for a newer release when it starts and
  every few hours, and installs it when no task is running and its window is closed. Settings >
  Updates has a switch to be told and asked instead.
- The installer carries the Android app, and the phone gets it from your computer
  (`/app.apk`), so the two always match. Releases build it, signed with the project's own key.
- The Android app has a version of its own, which changes only when the app itself does: what
  it shows is served by the computer and is current whenever the computer is. When the computer
  carries a newer app, the phone shows a card with one button and the browser downloads it.
  The app deliberately cannot install anything itself; Play Protect blocks sideloaded apps
  that can.
- The Android app no longer has one computer's address built in. It asks on first start, and
  the pairing page has "Open in the app", which hands over the address and the code.
- Notifications open the app (`switchyard://open`) once every paired phone uses it.
- This version of the Android app is signed with a new key, so the previous one has to be
  removed from the phone once before installing it.
- The repository has a licence (MIT), a rewritten README with screenshots of made-up work,
  and separate pages for features, architecture and development. `spike/` is now `dev/`, with
  a demo mode for the desktop preview (`DEMO=1 bun dev/ui-dev.ts`).

## 0.13.1

- Icon polished: the amber track now visibly passes under the ivory one instead of ending in
  two pointed stubs, the mark fills more of the tile, and the tile has a slight gradient.

## 0.13.0

The map is now a place to work from, on the computer and on the phone.

- Act from the map. Right-click a card, or use the buttons that appear on it: allow or deny
  what an agent asks, continue work a limit stopped, review and apply, stop, open in Zed, copy
  the command that resumes a session. A project offers "New task here" and "Stop all here".
  On the phone a long press on a card or a project opens the same list.
- What needs you stands out: a strip above the map counts it, steps through it card by card,
  and answers a permission request in place. On the phone those cards are pinned to the top.
  Work that waits to be applied and two agents in one file count as needing you too.
- Selecting a card opens a panel beside the map instead of a dialog: what it was asked, what
  it is doing, its latest steps, the files it edited, tokens and times, with a box to send a
  follow-up. Arrow keys move from agent to agent while it is open; Esc closes it.
- Files and clashes: a card says how many files its agent edited, a red line joins two agents
  that edited the same file and names it, and an agent working in its own copy is marked.
- "Now / Last hour / Today" replaces "Show finished". Finished work and conversations that
  are over stay as faded cards. Each project says what the day brought: tasks, commits, tokens.
- Filter by what needs you, by what is working, by agent, or search by title, project or file.
  A project can be folded away, shown alone, and moved earlier or later; the map remembers.
- A running plan is a branch of its own with its steps in order, the ones not started yet
  drawn dotted with an arrow from the step they wait for. A schedule due within a day is shown
  where it will run.
- Each agent's limit is shown above the map, and a card says so when its agent's limit will
  run out within 45 minutes at the current pace.
- Cards say how long an agent has been working, and turn amber when it has been quiet for
  two minutes.
- "Tell me when it stops" on an agent started outside Switchyard: one notification, on the
  computer and the phone, when it finishes, waits for you, gets stuck or runs out of its
  limit, whatever the notification settings say. A pause to wait for its own sub-agents does
  not count as stopping.
- Zoom with Ctrl and the wheel or the buttons, "Fit all", drag the background to move. Cards
  slide to their new place instead of the whole map being redrawn.
- Phone: the map is a tree with connecting lines, projects fold, and pulling down refreshes.
- Today no longer lists Switchyard's own working copies (the planner's) as projects.

## 0.12.0

- New app icon: two tracks that cross over, one handing off to the other. Drawn with Codex;
  the six candidates of this round are in `docs/audit/icons/v2/`.
- Phone: plans and schedules can be made there. "New plan" asks an agent to read the project
  and write the steps; you read them and start the plan, or change the goal. "New schedule"
  takes a task, a project, an agent and a rhythm; a schedule can also be deleted. As with
  tasks, only in projects the computer already knows.
- The usage gauge no longer covers the main window while you use it: it slides behind the
  window and comes back when you leave it. Nothing is shown, hidden or activated to do this.
- Settings: the save bar counts unsaved changes, and changing a setting back is no longer one.
- When a refresh fails, Today, Cleanup and History keep what they showed and say since when
  it is old. The offline banner says the same.
- Arrow keys move through History and across the cards of the map.
- Fixed, phone: every action that asks first (Stop task, Discard, Discard plan, Apply what is
  merged, Stop all, Remove this phone) did nothing inside the Android app, which cannot show
  a browser's confirmation box. The page now asks itself, and Back cancels the question.
- Inline styles replaced by classes throughout the interface.

## 0.11.2

- A Claude session whose turn is over but that left a command running in the background (a
  build, a release, an install) is shown as working, with "In the background: ..." as what it
  is doing, until the command reports back. It used to be shown as waiting for you, and after
  twenty quiet minutes it left the map altogether. It is also no longer reported as stuck.

## 0.11.1

- Fixed: the main window lost and regained focus about once a second (its shadow flickered).
  The cause was the usage gauge hiding itself while the main window was in use, added in
  0.10.0; that behaviour is removed and the gauge stays where it is, as before.

## 0.11.0

The rest of the joint design audit (`docs/ui-audit.md`).

- New task: the prompt is a proper field, and the kind of work is chosen with chips.
- Settings is split into nine sections with a list on the left to reach them. Settings that
  apply at once are apart from the ones that are saved.
- History has column headers; sessions started in the home folder are listed as "Home folder".
- Cleanup lists copies that hold work one by one and gathers the ones that hold nothing into
  one row per project.
- Usage shows how fresh each reading is beside the agent's name, and Refresh says what changed.
- The tray popup shows, and lets you choose, the project a quick task starts in. (It used to
  read the last folder in a form the service could not use.)
- A page that fails to load says so and offers Try again; it no longer looks empty.
- Rows that act as buttons can be reached and pressed with the keyboard.
- Phone: plans (follow, stop, apply, discard), schedules (run now, pause, resume), history
  search, "Remove this phone", and the action that applies pinned at the bottom of each page.

## 0.10.0

- Projects are shown by their name everywhere: the name from a project profile, else the
  repository's folder. Work started in a sub-folder such as `api`, or in a copy of the
  repository, is listed under the project it belongs to.
- Continue after a usage limit: a task stopped because its agent ran out of quota is marked
  as such and can be continued in the same session, at once or, when the limit has not reset,
  by itself when it does (Settings, "Continue after a usage limit"). A session started in Zed
  or a terminal that its limit stopped can be continued from Switchyard as a task.
- Phone app rebuilt: a Map of projects, agents and the agents they started; a first screen
  ordered by what needs you; pages for outside agents; continue, start now, stop all;
  the agents' real marks; a clear state when the computer cannot be reached.
- Desktop: the Tasks header no longer clips (actions and filters have a row each), the
  sidebar is grouped, Today collapses long commit lists, the map never shrinks below a
  readable size, and the usage gauge steps aside while the main window is in use.
- New app icon.
- `docs/ui-audit.md`: the joint design audit by Claude and Codex, with what was done and
  detailed instructions for what remains.

## 0.9.1

- Fixed: on a heavily loaded computer a newly started background service could take over
  from one that was only slow to answer, leaving several running at once; the older ones kept
  the phone page's port, so the phone could not connect. A slow service is now given time, a
  hung one is stopped before another takes its place, and a service that finds it is no
  longer the owner stops itself. The phone page also keeps trying if its port is busy at start.
- A pairing link opened while the pairing screen is already showing now pairs.
- The task view on the phone no longer shows stray text.

## 0.9.0

- Android app (`mobile/`): Switchyard on the phone, connected to the computer over Tailscale.
  It shows what every agent is doing, starts tasks in the projects the computer knows,
  answers approvals, follows up on a task, stops it, applies or discards its isolated work,
  and shows usage and the daily summary. It is a live view of the computer, so the two are
  always in step. Build it with `pwsh tools/build-mobile.ps1`; the phone downloads it from
  the computer's phone page at `/app.apk`.
- The phone page is now that same interface in a browser. A paired phone can do more than
  before, so pair only phones you trust; it still cannot change settings or name folders.

## 0.8.1

- A session that is quiet because its own sub-agents are busy is no longer reported as
  stuck, and is not announced as waiting for you until those sub-agents have finished.

## 0.8.0

- Notifications for agents started outside Switchyard: when a session in Zed or a terminal
  finishes its turn, when one of its sub-agents finishes, and when one goes quiet in the
  middle of a turn. On the desktop and, if set up, on the phone. Can be turned off in Settings.
- Limit forecast: the gauge shows how long a limit lasts at the pace of the last half hour,
  and a notification warns when it would run out within 30 minutes.
- Tokens used by each session and sub-agent, on the map.
- Warning when two agents edit the same file at the same time.
- Cleanup page: servers still running from your project folders, and working copies and
  branches agents left behind, each with what it still holds and a button to remove it.
- Today page: per project, what agents were asked, which tasks ended, what was committed and
  what is still open, for any day; can be copied as text.
- The tray popup lists agents working outside Switchyard. The map and the Today page open a
  project in Zed. A click on the gauge's working count unfolds what each agent is doing.
- Updates are now read from a public releases repository, so installed copies can update
  themselves. The app, the daemon and the installer are signed with the project's own
  (self-signed) certificate.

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

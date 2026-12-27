# The editor

Switchyard's Code page: folders, files, an editor, search, git and language servers, in the same
window as the tasks. This page says how it is built, what comes from Zed, and what Zed has that
is not here yet.

## How it is built

Zed's editor is written in Rust for Zed's own interface toolkit (GPUI). It cannot run inside
Switchyard's interface, which is a web page in a Tauri window and the same code on the phone. So
the editor here is [CodeMirror 6](https://codemirror.net), and what is reused from Zed is the
part of an editor that is not tied to its toolkit:

| From Zed | Used for |
| --- | --- |
| Language settings and tree-sitter queries for 18 languages | highlighting, the outline, code inside code, comments, brackets |
| Themes (One, Ayu, Gruvbox: 11 themes) | the Code page's colours and the syntax colours |
| File icons and the table of which file gets which | the file tree, tabs, lists |
| The default keymap for Windows | every shortcut: commands here carry Zed's action names |
| The fuzzy matcher | "go to file", ported to TypeScript |
| The language servers and extension grammars Zed has installed on this computer | used where they are, nothing is downloaded |

`ui/zed/` holds what was copied, unchanged, with `NOTICE.md` on the licences. `bun
tools/import-zed.ts <zed checkout>` brings in a newer Zed; `ui/zed/VERSION.json` says which one
is in.

The other way to get there was to fork Zed and build Switchyard into it. That gives all of Zed
at once, but the interface would be Rust and GPUI: none of it could be shared with the phone, it
could not be restyled with the tools the rest of Switchyard uses, and every Zed release would be
a merge. It is still open if the web editor turns out not to be enough.

### The parts

```
src/ide/                 the daemon's side: everything that touches the disk or runs a program
  workspace.ts           the open folders; every path is checked to be inside one
  files.ts               list, read, write (refused if the file changed on disk), create, rename, copy, delete;
                         a save keeps the file's encoding, byte order mark and line endings, line by line
  unsaved.ts             copies of unsaved text, so closing the window does not lose it (never written to the file)
  watch.ts               what changed on disk and in git, handed out to a call that waits for it
  finder.ts, fuzzy.ts    the list of files and Zed's matcher
  search.ts              search and replace across files (ripgrep when installed, else built in)
  git.ts                 status, both versions of a file, stage, commit, branches, fetch, pull, push,
                         a file's history, a commit's contents, stash
  commitmessage.ts       what an agent is asked when it writes a commit message
  lsp.ts                 language servers: started here, their messages passed to and from the editor
  trust.ts               whether a folder is trusted, and why (language servers, git and agents start only in one that is)
  gitrun.ts              the one place git is started, only for a trusted folder
  userfiles.ts           the user's own keymap and snippets files, under the Switchyard home
  languages.ts           the languages of Zed extensions installed on this computer
  service.ts             the routes under /ide/
ui/src/desktop/code/     the Code page
  api.ts                 the calls to /ide/, typed
  state.ts, workbench.tsx   what is open, and everything that changes it
  buffers.ts, editing.ts    one CodeMirror editor per open file; saving, reloading
  treesitter.ts, highlight.ts, languages.ts, theme.ts   syntax trees, Zed's queries and themes
  lsp.ts, lspmore.ts     CodeMirror's language-server client over the daemon; code actions and inlay hints
  hunks.ts, blame.ts     the changed parts of a file against git, and who last changed each line
  conflicts.ts, history.tsx, SideBySide.tsx   merge conflicts in the text, a file's history, a commit
  sticky.ts, guides.ts, minimap.ts   the lines pinned at the top, the indent guides, the overview at the right edge
  commands.ts            every command by Zed's action name, and the keys in force
  trust.ts, TrustBar     the bar and the status bar's note for a folder that is not trusted
  userfiles.tsx, snippets.ts   the keymap and snippets tabs, and snippets among the completions
  run.ts                 what the open folders offer to run, typed into a docked terminal
  recent.ts              the commands and files used last, for the pickers
  agent.ts, AgentPanel   the agent panel: a conversation that is an ordinary task
  asks.ts, inlineask.ts  asking an agent from the text: fix, explain, test, document, review, change this
  terminal.ts, TerminalPanel   the shells docked under the editor
  MarkdownPreview        a Markdown file as it reads
  CodePage, Explorer, EditorArea, Picker, SearchPanel, GitPanel, panels   what is drawn
ui/src/lib/places.ts     where the cursor has been, for going back and forward
ui/src/lib/              what needs no page and has tests of its own: runnables.ts (what a folder offers
                         to run), symbols.ts and symbolkind.ts (kinds of symbols), agentasks.ts (the words
                         of a request to an agent), conflicts.ts, editor-surface.ts (sticky scroll, guides,
                         minimap), contrast.ts (colours that can be read), recent.ts, foldertrust.ts,
                         keymap.ts (Zed's keys and the user's over them), snippets.ts, jsonc.ts
ui/zed/                  what comes from Zed
```

The page never touches the disk itself. Each thing it does is a call to the daemon, which checks
that the path is inside an open folder. The routes are for the desktop app alone
(see [SECURITY.md](../SECURITY.md)).

Agents and the editor work in the same folders at the same time. The daemon watches the open
folders; when a file changes on disk, an open editor with no unsaved text takes the new text,
and one with unsaved text is marked and asks which version to keep. A save is refused if the
file changed since it was read, for the same reason.

## What is there

- **Folders.** Several open side by side, from the projects in Settings, recent ones, or any
  folder. They are remembered, with the open tabs.
- **File tree.** Read a folder at a time. Git's state by colour and letter, ignored files
  dimmed (or hidden), new file, new folder, rename, duplicate, delete, copy path, "new agent task
  here", "open a terminal here". Arrow keys, F2, Delete.
- **Editor.** Tabs with preview tabs, two panes side by side, drag tabs to reorder or move.
  Multiple cursors, column selection, bracket matching and closing, comment toggling, moving
  and duplicating lines, folding by indentation, find and replace in the file, line wrapping,
  indentation taken from the file. Pictures are shown; files over 4 MB and files that are not
  text are not opened. UTF-8 (with or without its mark) and UTF-16 files are saved as they were,
  each line keeping its own ending; a file in an older encoding opens read-only, as a save could
  change its characters. Unsaved changes are kept a moment after typing stops: closing the window
  asks first, and they come back, still unsaved, when the Code page opens again (a file that
  changed on disk meanwhile is marked, to compare before saving).
- **Highlighting.** Tree-sitter with Zed's queries: Bash, C, C++, CSS, Go, HTML, JavaScript,
  JSDoc, JSON, JSONC, Markdown, Python, Regex, Rust, TSX, TypeScript, YAML, and the languages of
  the Zed extensions installed on this computer (TOML, SQL, Dockerfile, …).
- **Go to file** (Ctrl+P, `name:12` for a line), **commands** (Ctrl+Shift+P), **go to line**
  (Ctrl+G), **symbols of the file** (Ctrl+Shift+O), **symbols of the project** (Ctrl+T, or `#`
  in the file box; from the language servers that are running), themes, branches, projects.
  With nothing typed, the file box lists the open files and then the ones opened lately, and
  the command box the commands run lately. Go to line starts on the cursor's line.
- **Run a script** (Alt+Shift+T; Alt+T runs the last one again). The scripts of `package.json`
  (with the project's own package manager), cargo's usual commands, a Makefile's targets, go's
  commands and pytest, for every open folder. The line is typed into a new terminal docked
  under the editor, where it can be read, stopped and run again. A script whose name is more
  than letters, digits and `: . _ -` is left out.
- **Search in all files** (Ctrl+Shift+F) with match case, whole word, patterns, include and
  exclude, and replace all.
- **Git.** Changed files, stage and unstage, discard, commit (Ctrl+Enter), switch and create
  branches, fetch, pull, push, recent commits. A side-by-side view of what changed in a file,
  with each side's name over it, and marks in the editor beside changed lines. The spark beside
  the message box has an agent read what will be committed and write the message; nothing is
  committed by it.
- **History.** "Git: history of this file" (also on a tab and in the tree): the commits that
  touched the file, and for the chosen one what it changed in it. A commit in Recent commits
  opens as a tab with its message, its files and what changed in each. Any of them opens the
  file as it was then, read-only.
- **Merge conflicts.** Files in a conflict have a group of their own in the Git panel. In the
  text each conflict is coloured and has buttons above it: keep the current lines, the incoming
  ones, or both. Commands go to the next conflict and the one before.
- **Stash.** "Stash the changes" in the Git panel's menu puts everything away, new files
  included, with a note to find it by; Stashes lists them with Apply, Pop and Drop.
- **Changed parts ("hunks").** A click on a mark, or Ctrl+', opens that part in place: what
  git has above the lines as they are now, with Stage and Restore (Ctrl+" opens them all).
  Alt+Y stages the part under the cursor and goes to the next, Ctrl+K Ctrl+R puts it back as
  it was (undo brings it back), Alt+. and Alt+, go to the next part and the one before. In the
  side-by-side view each part has its own Stage button, and in the view of what is staged its
  own Unstage. Only that part goes into, or out of, what will be committed; the file on disk
  is not touched.
- **Blame.** After the line the cursor is on: who last changed it, when, and that commit's
  first line. Alt+G B shows the same for every line in a column. It is worked out for the text
  in the editor, so lines not committed yet say so. A click on either opens the file's history
  at that commit.
- **Language servers.** Problems in the editor and in a list, completions, hover, signature
  help, go to definition, declaration, type and implementation, find references, rename,
  format (also on save). Servers: vtsls, rust-analyzer, basedpyright, JSON, CSS, HTML, YAML,
  Bash, gopls, clangd: the copies Zed installed, or the ones on the `PATH`. A jump that leads
  into a library outside the open folders opens that file read-only.
- **Quick fixes and refactorings** (Ctrl+.). What the language server offers for the selection
  or the cursor's line, fixes first. The change is made in the editor, in every file it
  reaches (a file that is not open is opened), and can be undone there; nothing is saved by
  itself. An action may make a new file inside the open folders ("Move to a new file"); one
  that would rename or delete a file, or write over one, is refused with a message. After
  "extract to a constant" and the like, the rename box opens on the new name. Where the line
  has a problem, the same menu offers "Ask an agent to fix this".
- **Inlay hints.** The names of parameters and the types the server worked out, written small
  between the code (TypeScript, JavaScript, Rust, Go and any other server that has them).
  Ctrl+Shift+; hides and shows them.
- **Sticky scroll.** The lines that open the class, function or heading the top of the screen
  is inside stay pinned at the top, up to five, in their own colours. A click on one goes to
  it. They come from the outline, so they are there for every language with one. On by default.
- **Indent guides.** A thin line at each level of indentation, with tabs or spaces, by the
  file's own indent; the one of the block the cursor is in is stronger. On by default.
- **Minimap.** An overview of the whole file at the right edge: a bar for each run of text in
  the code's colours, a box over the part on screen, changed lines marked on its left edge and
  problems on its right. Click or drag in it to scroll. Off by default; hidden when the editor
  is narrower than 600 pixels.
- **Markdown preview** (Ctrl+Shift+V; Ctrl+K V puts it beside the text). Headings, lists, task
  lists, tables, quotes, code in the editor's colours, and pictures from the open folders. It
  follows the text as it is typed. A link to a file opens the file (`#L12` goes to the line), a
  link to a heading scrolls there, and a web link names its address and opens it in the browser
  only when that is chosen. Pictures on the internet are not fetched, and HTML written in the
  file is not run: its pictures and line breaks are kept and its other tags dropped.
- **Back and forward** (Alt+Left and Alt+Right, Alt+- and Alt+=, or the mouse's side buttons).
  Back to where the cursor was before a jump: another file, a definition, a search result, or
  more than ten lines away in the same file.
- **Terminal** (Ctrl+`). Shells docked under the editor, one tab each, in the open folder or
  the folder picked in the tree; Ctrl+Shift+` opens another. They are real consoles run by the
  desktop app, with your own shell profile and prompt, coloured by the editor's theme. They
  keep running while the panel is hidden or another page is shown. In a terminal the keys a
  shell uses (Ctrl+R, Ctrl+W, Ctrl+E and the like) go to the shell, as in Zed; Ctrl+Shift+W
  closes the terminal, Ctrl+Tab goes to the next; closing one while a program runs in it asks
  first. An agent's own conversation still opens in the separate terminal window. An update
  waits while a program started in a shell runs; a shell that only waits at its prompt does not
  hold it back, and is closed when the app restarts into the new version.
- **Outline** of the open file, with the kind of each symbol and folding; **problems** panel,
  where a problem, a file's problems or all of them can be handed to an agent; a status bar
  with the branch, problems, servers, the cursor, line endings, encoding and language.
- **Asking an agent from the text.** Ctrl+Enter opens a one-line box under the selection or
  the cursor's line: say how the code should change, and an agent changes it. Commands explain
  the selection, write tests for it, document it or review it. Each is a conversation in the
  agent panel and an ordinary task. After a turn that changed files, the panel says how many
  problems the language servers now find in them.
- **Settings, Editor.** Theme, font size, line wrapping, saving automatically, formatting on
  save, inlay hints, sticky scroll, indent guides, the minimap and ignored files, each taking
  effect in the open files at once.
- **Agent panel** (Ctrl+Shift+/, or the Agent button). A conversation with an agent beside the
  code. Each conversation is an ordinary Switchyard task: it is on the Tasks page and the Map
  the moment it starts, and can be steered, paused, stopped or answered from any of the three.
  The panel shows what the agent does as it happens: its thinking, each tool it runs with a
  spinner that turns into a check mark, its plan with the step it is on, the project's check
  running and its result, the review by a second agent and the findings sent back, the agents
  it started and how far they are, and its questions and permission requests as cards answered
  in place. The agent edits the open folder directly, so its changes appear in the open files;
  the panel lists the files it changed with Keep and Undo for each. Auto picks the agent; a
  picker sets the agent, model and effort. The open file or the selection goes along with a
  message unless the chip is switched off. With Review on, each turn that changed files is
  checked and reviewed before it is shown as ready; nothing is committed.
- **Agents in the editor.** A file an agent is working on carries that agent's mark in the tree
  and on its tab; a folder with such a file carries a dot. The status bar lists the agents
  working in the project. A click on any of them opens its conversation in the panel.
- **From a task to the code.** "Open in the editor" on a task (Tasks page, Map, the task's
  menu) opens its folder, its conversation and, from the list of changes, the file. An agent
  can ask for the same with its `open_for_user` tool: the file, or its changes side by side,
  opens in a preview tab without taking the keyboard, and a notice says who asked.

- **Trusting a folder.** Language servers start only in a trusted folder: a project registered
  in Switchyard, a folder you trusted, or one inside either. For any other open folder a bar over
  the editor says so, with "Trust this folder" and "Not now"; the status bar shows "Not trusted"
  and offers the same on a click. Ctrl+Shift+Alt+S (Zed's `workspace::ToggleWorktreeSecurity`)
  trusts the current folder or stops trusting it, asking first. Stopping ends the folder's
  servers. What waits for trust: language servers, source control, the
  list of scripts to run, and agents started from the app. A terminal asked for there starts in
  your home folder. Reading, editing, search, the outline and highlighting do not wait.
- **The project's TypeScript.** In a trusted folder with `node_modules/typescript/lib`, the
  TypeScript server uses that copy, as Zed does; elsewhere it uses its own.
- **Your own keys.** `keymap.json` in the `editor` folder of the Switchyard home holds your keys
  in Zed's format: a list of blocks, each with `bindings` from keys to command names, and an
  optional `context` (`Editor` for while typing in a file; none for anywhere on the Code page).
  Comments and trailing commas are fine. Two keys in a row are written with a space
  (`"ctrl-k ctrl-l"`), and `null` takes a default key away. Your keys win over the defaults. Open
  it with "Keys: your keymap, and every command with its key" (Ctrl+K Ctrl+S): the tab has the
  text, a Save button, a list of what is wrong with the text, and every command with its name and
  key. Saving puts the keys in use at once. A text that cannot be read is saved only if you say
  so, and the keys from before stay in use.
- **Your own snippets.** `snippets.json` beside the keymap holds snippets in the format VS Code
  and Zed share: a name, a `prefix` to type, a `body` (one text or a list of lines), and
  optionally a `description` and a `scope` of languages. `$1`, `$2` are the places Tab goes to,
  `${1:name}` has a text to start from, `$0` is where the cursor ends. `TM_FILENAME`,
  `TM_FILENAME_BASE`, `CURRENT_YEAR`, `CURRENT_MONTH` and `CURRENT_DATE` are filled in. Snippets
  appear among the completions beside the language server's. Open the file with "Snippets: open
  your snippets file".

Shortcuts are Zed's defaults for Windows, with your keymap over them. One differs: Ctrl+N stays
"new task" (New file is in the command palette and the tree).

## What Zed has that is not here yet

| Zed | Here |
| --- | --- |
| Panes: any number, split any way, the same file in two | two panes side by side; a file is open in one |
| Multibuffers (search results and diagnostics as one editable text) | lists that open the file |
| A commit graph, cherry-pick, rebase; staged parts marked apart from unstaged ones | a list of commits; the marks are against what is staged |
| Semantic tokens, call hierarchy, code lenses | not yet |
| Code actions that rename or delete files | refused; do it in the tree |
| Installing language servers by itself | uses the ones Zed installed or on the `PATH` |
| Restricted mode also holds back a folder's git hooks and settings | the same: git is not run at all until the folder is trusted |
| Indentation and folding from the syntax tree | by the line above, and by indentation |
| Tasks with arguments and a run mark beside each test, debugger, REPL and notebooks | scripts and the usual commands of a folder, typed into a terminal; the rest not yet |
| Collaboration, channels, calls | not planned |
| Remote development (SSH, WSL, dev containers) | not yet |
| Extensions and their store, theme and icon extensions, snippets from extensions | reads the languages of installed Zed extensions; snippets from your own file |
| Vim and Helix modes, key contexts as deep as Zed's, a settings file | your keymap over Zed's default keys, in the contexts the page has; settings in Settings and as commands |
| Edit predictions | not yet; the inline box and the agent panel are Switchyard's own, with its tasks and agents |
| Markdown preview: Mermaid diagrams, maths, HTML layout, scrolling together with the text | not yet |
| The Code page on the phone | not yet |

## Licences

Zed's source is under GPL-3.0-or-later, and a build that includes `ui/zed/` and
`src/ide/fuzzy.ts` has to be passed on under the GPL. So Switchyard as a whole is under
GPL-3.0-or-later from the first version with the editor (0.17.0); it was MIT before.
`ui/zed/NOTICE.md` has the table of what came from Zed under which licence, and `SOURCE.md` is
the offer of the source to whoever has a copy.

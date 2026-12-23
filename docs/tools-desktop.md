# Desktop tools: working on the user's Windows desktop

Agents can read and work the windows on the user's desktop while the user works there too. Each
agent has a **drawn cursor** of its own: a small labelled arrow ("Claude", "Codex"...) that glides
to where it acts and shows a bubble when it waits. It never takes the focus or a click. The user's
own pointer and keyboard stay theirs: controls are worked through UI Automation and window messages,
and the real pointer is only **borrowed** for a split second when a program takes nothing else.

This is part 1 of [computer-control.md](computer-control.md), the `shared` desktop mode. Part 2 (an
agent's own desktop in a sandbox or VM) drives the same tools through the protocol at the end of
this page.

## The tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `desktop_windows` | observe | Screens, and the open windows front to back: id (`w1a2b`), title, program, pid, screen, place and size, minimized, in front |
| `desktop_snapshot` | observe | One window's controls as compact text with refs (`d12`): role, name, value, state; its open menus and dialogs too. `find`, `scope`, `changes_only`, `offset`, `budget`, `boxes` |
| `desktop_click` | act | Click a control (pressed without the pointer when the program allows it), a point `x,y`, right click to read a context menu, `choose` to pick from it, `double` |
| `desktop_type` | act | Type into a field (replaced) or a document (added at the caret), or where the caret is; `submit` presses enter; `secret` types a stored secret by name |
| `desktop_press` | act | Keys and shortcuts: `enter`, `ctrl+s`, `alt+f4`, `["down","down","enter"]` |
| `desktop_action` | act | `menu` ("File > Save As"), `select`, `expand`/`collapse`, `toggle`, `set_value` (text, number, dropdown entry, on/off), `scroll`, `focus`, `invoke`, `drag` |
| `desktop_wait` | observe | Until a window appears, a text or control shows in a window, or one of them is gone |
| `desktop_screenshot` | observe | A window (also from behind other windows), a screen or a region; `marks` paints the refs on the controls. Shown inline, kept in the caller's folder, added to a task's report |
| `desktop_ocr` | observe | The text drawn in a window, line by line with boxes, by Windows' own text recognition, for programs that expose nothing to read |
| `window_manage` | act | `focus`, `minimize`, `maximize`, `restore`, `move` (to a point or a screen), `resize`, `close` |
| `app_launch` | act | Start a program by its Start-menu name (Store apps too) or path, and get its window |

Targets are written as for the browser tools: a ref (`d12`, or `#12` as painted by `marks`), the
visible text (`Save`), role and name (`button "Save"`), the automation id (`id=saveButton`), or a
screen point (`-1200,340`; screens left of or above the primary one have negative coordinates).
Several matches are answered with the list and where each is; none with the closest names.
Windows are named by their id, a part of the title, the program's name, or `pid=1234`; without one,
a call works in the window the agent last worked in.

Every action answers with what changed in the window (`~ d7 textbox "Name" "Ann" -> "Bob"`,
`+ d84 button "Yes"`), windows the program opened, and whether the pointer was borrowed.

## Beside the user

- **Waiting for the user.** A window is the user's while their pointer is on it (what is seen
  there: a window wholly behind the user's own is free), while it is in front and they typed or
  clicked in the last 3 seconds, or while they drag anything. An action then waits (60 s by default,
  `wait_seconds`), its cursor saying "Waiting for you to move away…", and goes on by itself when
  they leave. If they stay, the answer says so and nothing is done. Borrowing asks for more: the
  pointer outside the window's rectangle even when it is covered, and no input anywhere for 1.5 s.
- **Acting without the pointer.** Buttons, checkboxes, tabs, list entries, tree items, dropdowns,
  sliders, menus and scroll areas are worked through UI Automation patterns (Invoke, Toggle,
  SelectionItem, ExpandCollapse, Value, RangeValue, Scroll, ScrollItem, LegacyIAccessible's default
  action). Text goes in through ValuePattern, `EM_REPLACESEL` for edit boxes, or `WM_CHAR`; keys
  through posted `WM_KEYDOWN`/`WM_KEYUP` to the focused control; the wheel through `WM_MOUSEWHEEL`.
  `alt+f4` is `WM_CLOSE`. A window that jumps to the front by itself is sent back behind the user's.
  Windows Forms buttons and menu entries are pressed past UI Automation (`BM_CLICK`, MSAA's
  default action), so a dialog they open does not keep every window of the program from being read.
- **Borrowing the pointer.** When nothing else works (canvas, games, browser content, a right
  click), or with `real: true`: one agent at a time (a lock in the daemon), only while the user is
  still and not on that window; the helper saves the pointer and the front window, brings the window
  forward (`AttachThreadInput` when needed), sends the input with `SendInput` and puts both back,
  usually within 50–150 ms. If the user moves the mouse in the middle, it stops and leaves the
  pointer to them. The answer says "borrowed the pointer and keyboard for N ms".
- **Agents apart.** A window one agent acted in is left to it for 30 s; another is told who works
  there. Each caller has its own refs, cursor and colour; the cursor hides after 20 s idle and goes
  when the task ends, with the caller's refs.
- **Never.** Switchyard's own windows (where the user sets what agents may do) can be looked at,
  not worked. Programs running as administrator cannot be driven and say so. `win+l`,
  `ctrl+alt+del` and the stop hotkey are refused as keys.

## Stopping

**Ctrl+Alt+Shift+Esc** anywhere is the stop hotkey: the helper stops itself first (every waiting
or running desktop action ends, cursors hide), then calls `box.freeze("the stop hotkey")`, which
refuses every tool but those that only look until the user lets agents go on. If another program
holds the hotkey, the daemon's log says so. From the app:

- `GET /tools/area/desktop/cursors` → `{ cursors: [{ key, label, color, position, window, doing, waiting, visible, mode }], borrowing }` (also in `GET /tools/view` under `areas.desktop`).
- `POST /tools/area/desktop/stop {key}` stops one caller's desktop work: `{ stopped: true }` when it was doing something.
- `POST /tools/area/desktop/mode {key, mode}` sets a caller's desktop: `"shared"` (default) or `"own"`.

Settings (environment of the daemon, all on by default): `SWITCHYARD_DESKTOP_CURSORS=0` draws no
cursors, `SWITCHYARD_DESKTOP_HOTKEY=0` registers no hotkey, `SWITCHYARD_DESKTOP_BORROW=0` never
takes the real pointer or keyboard.

## Examples

```
desktop_windows  {}
  -> Screen 1 (primary): 1920x1080 at 0,0, scale 125%
     w2f04 "Untitled - Notepad" Notepad pid 4120, screen 2 at 2100,80 900x700
desktop_type     { "window": "Notepad", "text": "Shopping:\n- milk\n" }
  -> Typed 19 characters into the focused control.
desktop_action   { "action": "menu", "menu": "File > Save as" }
  -> Chose "File" > "Save as".  Opened: w1a99 "Save as" Notepad ...
desktop_type     { "window": "w1a99", "target": "File name:", "text": "list.txt", "submit": true }
desktop_click    { "window": "Paint", "target": "640,420" }
  -> Clicked 640,420 (borrowed the pointer and keyboard for 74 ms).
desktop_click    { "window": "Explorer", "target": "report.pdf", "choose": "Open with > Microsoft Edge" }
desktop_screenshot { "window": "Calculator", "marks": true }   -> numbered refs on every button
```

## How it is built

`src/toolbox/desktop/`:

| File | What it holds |
| --- | --- |
| `index.ts` | The tools, the area's view and routes, and the service made once per daemon (`box.service("desktop")`) |
| `service.ts` | `DesktopService`: callers' seats (cursor, window, refs), finding targets, waiting for the user, choosing pattern / message / borrow, the answers |
| `tree.ts` | The compact tree: leaving out wrappers, writing within a budget, diffs, target matching, marks. Plain lists, tested without a desktop |
| `inuse.ts` | `userIn()` (is the user in the window: a pure function) and the borrow `Lock` |
| `keys.ts` | Shortcuts as virtual key codes |
| `protocol.ts` | `DesktopBackend`, the seam every desktop implements, and its types |
| `helper.ts` | `HelperBackend`: the helper process for the user's own desktop |
| `helper/*.cs.txt`, `boot.ps1.txt` | The helper's C# source and the PowerShell that compiles and starts it |

The helper is C# compiled at run time by PowerShell 5.1's `Add-Type` (there is no .NET SDK on the
machine), into `~/.switchyard/tools/desktop/<hash of the source>/helper.dll`; UI Automation's COM
interfaces are generated once from Windows' own type library (`Interop.UIA.dll`). The first start
takes 5–10 s, later ones about 1 s. It runs as a hidden `powershell -NoProfile -STA` process with a
message loop on its main thread (the cursors and the hotkey live there); requests run on worker
threads. It is started by the first call that needs it, started again when it dies, put in the
daemon's job object (ended with the daemon, a crash included), and closed at shutdown.

Snapshots read the whole tree in one cached UI Automation request (about 70–350 ms for an ordinary
window), and fall back to walking it level by level with a time limit when a program is too big or
slow for that. Refs stay the same as long as a control lives, from one look to the next.

## The protocol (for part 2)

The tools see one interface, `DesktopBackend` in `protocol.ts`. The service asks for the backend of
a caller's mode (`service.provide(mode, key => backend)`; part 2 calls
`desktopService(box).provide("own", …)` from `src/toolbox/desktop/own/`). A backend whose
`shared` is false is nobody else's: calls do not wait for the user and do not borrow under a lock.

`HelperBackend` speaks to its helper in **JSON lines** over stdin and stdout; the same helper can
run inside a sandbox with a TCP socket in place of the pipes. Each request is one line with an
`id` and an `op`:

```
→ {"id":7,"op":"snapshot","window":132426,"max":1500}
← {"id":7,"ok":true,"result":{"window":{…},"items":[{"id":"20554/2a.4f1","role":"button","name":"Save","depth":2,"box":[300,36,90,26],"can":["invoke"]}],"truncated":false,"ms":84}}
← {"id":8,"ok":false,"error":"stale"}
```

Requests run side by side and are answered in any order. Besides answers, the helper writes events:
`{"event":"ready","version":1,"hotkey":true}` once it is up, `{"event":"log","text":…}`,
`{"event":"hotkey"}` when the stop hotkey was pressed, and `{"event":"failed","text":…}` when it
could not be compiled. Errors are a word the service explains (`gone`, `stale`, `disabled`,
`denied`, `hung`, `minimized`, `frozen`, `stopped`, `busy: <why>`, `covered: <title>`,
`unreadable: <why>`, `busy inside`) or a sentence. Window handles are numbers; coordinates are
physical pixels of the virtual screen.

| op | Arguments | Result |
| --- | --- | --- |
| `ping` | | `{pid}` |
| `screens` | | `[{number, primary, bounds, work, scale}]` |
| `windows` | `all?` | `[WindowInfo]` front to back |
| `user` | | `{pointer, over, foreground, idleMs, buttons}`: what `userIn()` decides from |
| `snapshot` | `window, root?, max?, ms?` | `{window, items: [Node], truncated, ms}` |
| `act` | `window, element, do, value?, amount?, append?, add?, timeout?` | `{did}` or `{no, options?}`; `pending` when it has not returned (a dialog opened); `kept` when the user's window was put back in front. `do`: click, double, invoke, toggle, select, expand, collapse, into_view, scroll, set_value, choose, focus |
| `text` | `window, text, control?, clear?` | `{did}` or `{no}` |
| `keys` | `window, chords: [{vks}], control?` | `{did}` or `{no}` |
| `wheel` | `window, at, delta, control?, across?` | `{did}` |
| `closemenus` | `window` | how many were closed |
| `borrow` | `window, key, idle, stay?, steps: [{move?, down?, up?, wheel?, across?, chord?, text?, pick?, sleep?}]` | `{ms, cut, menu, pointerBack, frontBack}` |
| `manage` | `window, action, x?, y?, width?, height?, idle` | `{window}` or `{gone}`; action: focus, minimize, maximize, restore, close, place |
| `apps` | | `[{name, id, path}]` from the Start menu (shell:AppsFolder) |
| `launch` | `app? \| path?, args?, cwd?, process?, focus?, timeout, key` | `{pid, window?, sure, kept}` |
| `screenshot` | `window? \| region?, path, marks?: [{label, box}], inline?` | `{origin, size, blank, data?, scale?}`; the picture is written to `path` |
| `ocr` | `window? \| region?, language?` | `{lines: [{text, box}], blank, origin, size}` |
| `cursor` | `key, label, color, x, y, window?, ripple?, text?, wait?` | when the cursor is there |
| `bubble` | `key, text?` | |
| `hide` | `key, remove?` | |
| `stop` | `key?` | what that caller has under way stops |
| `freeze` / `resume` | | nothing that acts runs between them |

## Tests

- `tests/desktop.test.ts`: the tree, target matching, diffs, `userIn()` with made-up users, the
  borrow lock, keys, window and program matching, and the whole service against a desktop of plain
  objects: waiting and going on, giving up, borrowing again when the user came back, another agent's
  window, stopping one caller, the kill switch, a task's end, modes, the app's routes.
- `tests/desktop-window.test.ts`: compiles and starts the helper and works a WinForms form of its
  own (kept behind every window, never activated) through UI Automation and messages: reading,
  typing, checkboxes, dropdowns, sliders, lists, menus three deep, a modal dialog, waiting,
  screenshots with marks, OCR, the kill switch, a helper that dies, moving and closing. Borrowing,
  cursors and the hotkey are off, and the user's pointer is never read into a decision.
- `tests/desktop-live.test.ts`, only with `SWITCHYARD_LIVE_DESKTOP=1`: real clicks, a context
  menu, real typing, the drawn cursor, waiting for the real pointer. It moves the mouse for a moment.

## Limits

- Programs that draw everything themselves (games, some Electron and Qt apps, Zed) expose no
  controls: use `desktop_ocr` and `desktop_screenshot`, then points.
- A Windows Forms or Win32 program that shows a modal dialog from a pressed button holds UI
  Automation for its whole process until the dialog closes; Windows Forms buttons and menus are
  pressed in a way that avoids this, others answer "busy inside" and the dialog can still be found
  with `desktop_windows` and answered.
- Shortcuts with ctrl or alt go to a background window only where the program reads them as
  messages (most edit boxes: ctrl+a, ctrl+z); otherwise the keyboard is borrowed.
- Some programs draw blank when pictured from behind (`blank` is said); a screen picture works then.
- A window running as administrator cannot be driven while Switchyard is not.

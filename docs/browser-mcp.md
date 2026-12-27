# Tools for agents: the browser and the toolbox

The `switchyard-tools` MCP server gives an agent a browser of its own and a few tools that save
it shell work. Workers started by Switchyard have it already. For sessions you start yourself,
register it once: Settings, Tools for agents, or `switchyard tools install`.

## What is different from Playwright's server

- **Your browser is yours.** Each task, and each outside session, has its own tabs, cookies and
  storage. Another agent cannot navigate your tab or sign you out.
- **Pages are small.** A snapshot is a few hundred tokens: controls with refs, headings, text cut
  short, long lists summed up. `browser_find` answers a question; after every action you are told
  what changed, so a new snapshot is rarely needed.
- **Say what you see.** Targets are a ref (`e12`), visible text (`Save`), role and name
  (`button "Save"`), `label=Email`, `placeholder=Search`, a CSS selector (`css=.primary`, `#save`)
  or a point (`120, 340`). When several match you are told which; when none does, the closest.
- **Files land where you can find them.** Pictures and downloads go to
  `~/.switchyard/tools/<task or session>/`, come back inline, and a task's pictures join its
  report. `save_to` puts a copy inside your project, and nowhere else.
- **No port juggling.** `serve_start` picks a free port, waits until the server answers, keeps its
  output, and stops it when the task ends.

## The tools

Browser:

| Tool | What it does |
| --- | --- |
| `browser_check` | Open a page and report on it in one call: screenshot, console errors, failed requests, load time, snapshot |
| `browser_open` | Open an address (or go back, forward, reload) and read the page |
| `browser_snapshot` | The page as compact text within a budget; `offset` reads on, `scope` reads a part, `text: "full"` leaves nothing out |
| `browser_find` | Elements by text, role or selector, instead of reading everything |
| `browser_click` | A real click, after scrolling into view and waiting until it can be clicked |
| `browser_type` | Type into a field named by its label, placeholder, ref or selector |
| `browser_fill` | A whole form in one call (text, checkboxes, selects, files, dates), with submit |
| `browser_press` | A key or shortcut, or several in a row |
| `browser_action` | hover, select, check, uncheck, scroll, drag, upload (files of your project only), focus |
| `browser_wait` | Until text or an element appears or goes, the address changes, or the network is quiet |
| `browser_screenshot` | Window, full page, one element or PDF; several sizes and light/dark in one call |
| `browser_diff` | Picture and structure before and after a change, with the differences marked |
| `browser_console` | Console messages and uncaught errors, filtered |
| `browser_network` | Requests with status, time and size, filtered; one response's body |
| `browser_eval` | Run JavaScript in the page, optionally on one element |
| `browser_tabs` | List, open, switch to and close your own tabs |
| `browser_emulate` | Device or size, colour scheme, reduced motion, print, offline, slow network, location, time zone, locale |
| `browser_storage` | Cookies, localStorage and sessionStorage: read, set, remove, clear |
| `browser_dialog` | How alerts, confirms and prompts are answered (accepted by default, and reported) |
| `browser_a11y` | An accessibility check with axe-core, most serious first |
| `browser_record` | Record a flow as a strip of frames, one per step |
| `browser_script` | Keep a flow as a named script, run it again with other values, write it out as a Playwright test |
| `browser_downloads` | What the browser downloads: progress, waiting until one is complete, a copy into the project |
| `browser_handoff` | Put a page in front of the user (login, second factor, captcha, payment) and go on when they are done |
| `browser_attach`, `browser_detach` | Work in the user's own signed-in browser, and leave it again |

Toolbox:

| Tool | What it does |
| --- | --- |
| `serve_start` | Start a dev server on a free port and wait until it answers |
| `serve_logs` | Its latest output, filtered, or only what is new |
| `serve_stop` | Stop it and everything it started |
| `free_port` | A port nothing listens on |
| `http_request` | Call an HTTP API; the body comes back indented and cut to a budget |
| `screen_capture` | A picture of the screen or of one window by its title |
| `notify_user` | A notification on the computer and the phone |
| `ask_user` | A question with buttons, shown in the app; waits for the answer |
| `clipboard` | Read or write the user's clipboard |
| `open_for_user` | Open an address, a file at a line, a file's changes, or a folder on the user's screen. A file of a folder open on the Code page opens there; otherwise in Zed, VS Code or Cursor |

`switchyard tools mcp --only browser` (or `--only toolbox`) serves one half.

## Examples

Check a page you just changed:

```
serve_start   { "command": "bun run dev" }                  -> "web" is up at http://127.0.0.1:51734
browser_check { "url": "http://127.0.0.1:51734/checkout" }  -> picture, console errors, failed requests, snapshot
```

Fill a form and see what it did:

```
browser_fill { "fields": [ { "target": "Email", "value": "a@b.c" },
                           { "target": "Newsletter", "value": true },
                           { "target": "Plan", "value": "Pro" } ],
               "submit": "button \"Save\"" }
```

The answer lists what was typed and chosen, then what changed on the page, then any new console
errors and failed requests.

See what a change did to the layout:

```
browser_diff { "action": "baseline" }
... edit the code, or click something ...
browser_diff { "action": "compare" }    -> "8.7% of the picture differs", where, and a marked picture
```

Desktop and phone, light and dark, in one call:

```
browser_screenshot { "viewports": ["desktop", "phone"], "schemes": ["light", "dark"], "caption": "Checkout" }
```

A site that needs a sign-in you want kept between tasks: `browser_open { "url": "...", "profile": "shop-admin" }`
uses a named profile, kept in `~/.switchyard/browser/profiles/`. Without `profile`, a browser
starts clean and is forgotten when its task or session ends.

## Handing a page to the user

`browser_handoff { "reason": "Sign in to GitHub, with the code from your phone" }` asks the user in the
app and by notification, with **Done** and **Cancel**, and opens a real browser window at the page.
The agent's browser has no window and cannot get one while it runs, so this is a second browser on a
throwaway profile that starts with the agent's cookies and the page's own storage. When the user presses
Done, or closes the window, the cookies and storage are carried back and the agent's tab opens where
the user ended. The call waits (`wait_seconds`, default 50); after that it returns an id to wait on
again. Until the user is done the agent cannot act on that tab.

A site that keeps its sign-in in IndexedDB (some Firebase apps) is not carried over; use
`browser_attach` for those. Closing the window within a second of signing in may lose the last step:
Done never does.

## The user's own browser

`browser_attach` lets an agent work in the Edge or Chrome you use, signed in as you are. It is off
until you connect the browser, once:

1. Run `switchyard tools browser` (or `switchyard tools browser edge`, which also opens the browser and
   the folder). It prints the steps and your pairing code.
2. Open `edge://extensions` or `chrome://extensions`, turn on Developer mode, press **Load unpacked** and
   choose the folder it printed (`~/.switchyard/browser/extension`). A browser opens that page only when
   you type or paste its address yourself.
3. Press the Switchyard button in the toolbar, paste the code, press **Pair**.

After an update of Switchyard that changes the extension, press its reload button on that page.

What an agent gets there:

- **Tabs it opens itself**, in a tab group with its name ("Claude", "Codex") and a colour, and tabs
  those pages open when it clicks. It does not take you away from the tab you are in.
- **Tabs you share**: press the Switchyard button on the page and choose the agent. Nothing else is
  ever listed, read or touched; the extension itself refuses, whatever it is asked.
- Not your cookies, your other tabs, history, files on disk, or browser settings. A page it works in
  is signed in as you, though, so it can read and do there what you can.
- Questions a page asks (confirm, prompt) wait for a deliberate answer in your browser; in an agent's
  own browser they are accepted.

The browser shows its "is debugging this browser" bar all the while. Pressing **Cancel** on it, or
**Stop all agents** in the popup, takes every tab back and keeps agents out until you press **Let agents
in again**. When a task ends your browser is given back at once and its tabs stay open for you.

A browser runs tabs nobody sees at the lowest priority. When the computer is so busy that the agent's
tab gets no turn, its group is moved to a window of its own, without the focus. A tab you shared is
never moved, so bring it to the front if it does not answer.

There, downloads go to your Downloads folder and are not followed by `browser_downloads`; pages are
web addresses only, no files; and `browser_record` sees frames only while the tab is in view.

How the connection is kept to Switchyard: the extension connects to 127.0.0.1 only. A web page cannot
connect (its address is refused), and both sides prove that they know the pairing code without sending
it. `switchyard tools browser new-code` ends every pairing.

## Scripts

Every action that works is remembered with its element named by role and text. `browser_script` turns
them into something to keep:

```
browser_script { "action": "save", "name": "sign-in", "params": { "email": "a@b.c" } }
browser_script { "action": "run", "name": "sign-in", "params": { "email": "x@y.z", "password": "…" } }
browser_script { "action": "export", "name": "sign-in", "save_to": "tests/sign-in.spec.ts" }
```

A run stops at the first step that fails, says why and shows the page; `from_step` goes on from there. A
password typed into a password field is never written down: it becomes a parameter. Scripts belong to
the project (`~/.switchyard/tools/scripts/<project>/`), so every agent working on it has them.
An exported test is written from the names and has not been run.

## Watching, and taking over

For the desktop app, with the daemon's own token (a worker's is refused):

| Request | What it does |
| --- | --- |
| `GET /tools/browser/stream?key=&tab=` | Server-sent events: `frame` `{ data (JPEG, base64), width, height }`, `page` `{ tab, url, title, width, height, user, handoff, lastAction }`, `end`. Without `tab` it follows the agent |
| `POST /tools/browser/input` | `{ key, tab?, type, … }`: `click` (`x`, `y`, `button`, `double`), `down`, `move`, `up`, `wheel` (`dx`, `dy`), `key` (`keys`: "Control+A"), `text`, `take`, `release` |
| `GET /tools/browser/extension` | The extension's folder, the pairing code, connected browsers, the steps. `POST` with `action: "new_code"` makes a new code |
| `POST /tools/browser/extension/open` | Opens the browser (`browser`: edge or chrome) and the folder; answers with the address to paste |
| `GET /tools/view` | `browsers` (with `where`: own or user) and `browserExtras`: `connected`, `attached`, `handoffs`, `downloads` |

`x` and `y` are in the page's own pixels: the frame's `width` and `height`, not the picture's size. While
the user clicks or types in a tab, and for four seconds after, the agent's actions on it wait and it is
told so; `take` holds the tab for two minutes, `release` lets go. A handoff is answered like any question:
`POST /tools/asks/answer { id, answer: "Done" }`.

## Values an agent may use and not see

Secrets are typed by the secrets broker's `secret_fill` (`docs/tools-secrets.md`), through
`box.browser.fillSecret`, which checks the page's site and sets the value in one step inside the page.
The browser adds to it:

- it waits while the user is using the tab, and refuses while the tab is with the user or agents are stopped;
- `hideValue(caller, value)`: from then on the value is taken out of what that caller's browser answers and
  of the text files it writes (response bodies, long `browser_eval` results, reports), the app's view and
  saved scripts. The toolbox's redactor already cleans every answer; the files are what this adds;
- a saved script keeps the field, not the value. Run again, it stops at that step and says to use
  `secret_fill`, then go on with `from_step`.

An agent that runs JavaScript in the page can still transform a value and read that; the page has it.

## From Playwright's tools to these

`switchyard tools playwright` prints this, and how to turn Playwright's server off in each
program where it is registered. Switchyard never turns it off for you.

| Playwright MCP | Switchyard |
| --- | --- |
| `browser_navigate`, `browser_navigate_back` | `browser_open` (url, or action back/forward/reload) |
| `browser_snapshot` | `browser_snapshot` |
| `browser_find` | `browser_find` |
| `browser_click`, `browser_hover`, `browser_drag`, `browser_drop`, `browser_select_option`, `browser_file_upload` | `browser_click`; `browser_action` |
| `browser_type`, `browser_fill_form` | `browser_type`; `browser_fill` |
| `browser_press_key` | `browser_press` |
| `browser_wait_for` | `browser_wait` |
| `browser_take_screenshot`, `browser_resize` | `browser_screenshot`; `browser_emulate` |
| `browser_console_messages` | `browser_console` (new errors come with every answer) |
| `browser_network_requests`, `browser_network_request` | `browser_network` |
| `browser_evaluate`, `browser_run_code_unsafe` | `browser_eval` |
| `browser_handle_dialog` | `browser_dialog` |
| `browser_tabs`, `browser_close` | `browser_tabs` |
| `browser_emulate_media` | `browser_emulate` |
| (nothing) | `browser_check`, `browser_diff`, `browser_a11y`, `browser_record`, `browser_storage`, the toolbox |

## Registering it

`switchyard tools status` shows where it is registered; `install` and `remove` take any of
`claude codex cursor zed` (all that are set up on this computer, when none is named). Each adds
or removes one entry called `switchyard-tools`, leaves every other server alone, and keeps a
copy of the file as it was beside it (`<file>.before-switchyard-tools`):

| Program | File | Entry |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `mcpServers["switchyard-tools"]` |
| Codex | `~/.codex/config.toml` | `[mcp_servers.switchyard-tools]` |
| Cursor | `~/.cursor/mcp.json` | `mcpServers["switchyard-tools"]` |
| Zed | Zed's `settings.json` | `context_servers["switchyard-tools"]` |

Restart the program afterwards. The browser is the Edge or Chrome already on the computer; set
`SWITCHYARD_BROWSER` to the path of another Chromium-based browser to use that one.

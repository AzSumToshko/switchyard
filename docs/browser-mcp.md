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
| `browser_action` | hover, select, check, uncheck, scroll, drag, upload, focus |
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

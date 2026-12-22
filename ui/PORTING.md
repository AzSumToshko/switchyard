# Porting the interface to React + TypeScript

Temporary working notes for the port. Read all of it before writing code.

## What is happening

The desktop interface (`app/ui/*.js`, plain global-scope JavaScript that builds DOM with an `h()`
helper) and the phone page (`app/mobile/mobile.html.txt`, one HTML file with inline script) are
being rewritten as ONE React 19 + strict TypeScript codebase in `ui/src`, bundled by Bun
(`ui/build.ts`). Several agents port different parts at the same time, in the same folder. Each
owns the files listed for it and must not edit files owned by someone else.

The old files stay in place while you work (they are your specification) and are deleted when the
port is complete. The stylesheets were already moved: `ui/src/styles/desktop.css` (was
`app/ui/style.css`) and `ui/src/styles/terminal.css`.

## The rule: same behaviour, same look

This is a port, not a redesign. A user must not be able to tell the difference.

- Keep the DOM structure, element types, class names, ids that CSS or other code relies on, ARIA
  attributes, titles, and every user-visible string EXACTLY (punctuation and the "…" and "−"
  characters included). The CSS is shared and unchanged, so the same markup gives the same look.
- Keep every behaviour: keyboard handling, focus moves, scroll position kept or pinned, what is
  remembered in localStorage (same keys), polling intervals, optimistic updates, debounce, the
  order of API calls and their exact paths and bodies, every edge case branch. If the old code has
  a comment explaining a subtle choice, the choice (and a comment) carries over.
- Do not add features, do not "improve" copy, do not drop anything that looks unused without
  proving it is unused.
- The old code avoids re-rendering with hand-made "signature" strings and `dataset.key` checks.
  React makes those unnecessary: drop the signatures, keep what they protected (a text field that
  must keep its content and caret, a scroll position, an open/closed state, a pressed button that
  must not be redrawn mid-press). Use component state, refs and effects for that.
- Text from tasks, agents, files and git is untrusted. It only ever goes in as React text
  children. Never use `dangerouslySetInnerHTML`, never build HTML strings, never put such text in
  `href`/`src`.

## Code style

- Strict TypeScript, `noUncheckedIndexedAccess` on. No `any` except where the daemon's answer is
  not described by a type yet (`bridge.get<T>` lets you name it; prefer a small interface next to
  the code that uses it, or a type imported from `ui/src/lib/types.ts`, which re-exports the
  daemon's own types from `../src`). No `@ts-ignore`, no `as unknown as` to silence real errors.
- Function components and hooks only. No new dependencies. No CSS-in-JS: classes from the
  stylesheet; inline `style` only where the old code set a style from data.
- Comments in the repo's voice: plain sentences that say why, above the thing they explain. Carry
  the old file's comments over where the code they explain survives. Start each file with a short
  comment saying what it is.
- Names: components `PascalCase` in `PascalCase.tsx` when the file is one component, otherwise a
  lower-case file name. Keep the old function names where a function survives as a function
  (`openReview`, `reviewPrompt`), so the old code can be found from the new.
- Lines may be long; this codebase does not wrap at 80. Do not reformat files you do not own.

## What already exists (use it, do not duplicate it)

`ui/src/lib/`
- `types.ts`: `DaemonState`, `TaskRow` (list item), `TaskDetail` (GET /tasks/:id), `AnyTask`,
  `AgentInfo`, `LiveAgent`, `Plan`, `UsageSnapshot`, `LimitWindow`, `Wait`, `Config`, `Report`, …
- `bridge.ts`: `bridge.get<T>(path)`, `bridge.post<T>(path, body)`, `bridge.invoke<T>(command, args)`
  (Tauri commands; resolves `null` in a browser), `bridge.listen(event, handler)` (returns the
  unlisten function), `bridge.pickFolder(start)`, `bridge.subscribe(onState, onOffline)`, `inApp`.
- `store.ts`: `createStore`, `useStore`, and `useNow(everyMs = 1000)`: the current time, re-rendering
  the component on that beat. Use it for anything that shows a running duration or "5m ago".
- `format.ts`: `cap`, `agentName`, `baseName`, `resumeCommand`, `isActive`, `STATUS`, `statusMeta`,
  `activityLabel`, `taskModel`, `taskEffort`, `formatDuration`, `formatSpan`, `taskElapsed`,
  `formatAgo`, `formatClock`, `formatTokens`, `percent`, `usageLive`, `ESTIMATE_NOTE`, `level`, `pace`.
- `diff.ts`: `lineDiff`, `diffWindow`. `storage.ts`: `saved.get(key, fallback)`, `saved.set(key, value)`
  (the old `store.get/set`; same localStorage keys). `keys.ts`: `arrowList(el, selector)`,
  `arrowSurface(el, selector)`, `trapFocus`, `pressKey(run)` (Enter/Space as click for `role="button"`).

`ui/src/components/`
- `icons.tsx`: `<Icon name size />` (the old `icon(name, size)`), `ICONS`, `IconName`. Add an icon
  to `ICONS` if your part defined one.
- `basics.tsx`: `<AgentMark id size />`, `<AgentLabel id />`, `<StatusIcon status />`,
  `<Meter used tick className />`, `<Ticking start />`, `<ElapsedLabel task />` (replaces the old
  `[data-start]` ticker), `<IconButton icon label onClick className />`, `<Toggle checked onChange label />`,
  `<ListState kind title text action />`, `<StaleNote readAt retry />`, `<Skeleton widths />`.
- `Markdown.tsx`: `<Markdown source />`. `ChangeView.tsx`: `<ChangeView change basePath open />`.
- `overlay.tsx`: `openDialog((close) => <X close={close} />, extraClass)`, `confirmAction(title, text, label, run)`,
  `openMenu(anchorElement, items)`, `toast(message, kind)`, `attempt(action, successMessage)`,
  `copyText(text, what)`, `dialogOpen()`, `menuOpen()`, `closeDialogs()`. A dialog's own state lives
  in a component you pass to `openDialog`; put `autoFocus` on the field that the old code focused.
  The old `document.querySelector(".overlay")` checks become `dialogOpen()`.

`ui/src/desktop/` (main window)
- `state.ts`: the store `app` (`app.get()`, `app.set({...})`), `useApp((s) => s.tasks)`, the
  `AppState` fields (`loaded, online, readAt, notice, agents, tasks, usage, plans, live, alerts,
  collisions, watches, budget, screenShare, view, filter, project, query, selectedId, detail, tab`),
  `select(id)`, `closeInspector()`, `refreshDetail()`, `selectedTask(state)`, `projectOf(task)`,
  `outsideAgents()`, `openFolder(path)`, `VIEWS`. The old global `state.x` is `useApp((s) => s.x)`
  in a component and `app.get().x` in an event handler. Never mutate what the store holds.
- `navigate.ts`: `setView(view)`, `navigate(target)`.
- `App.tsx`, `Sidebar.tsx`, `update-offer.tsx`: the shell. App renders the open page inside
  `<section className="page on" id="page-<view>">`; a page component returns what goes INSIDE that
  section (the `<header className="page-head">` and the rest). The Tasks page stays mounted while
  another page is open; every other page is mounted when opened and unmounted when left, so data a
  page must keep between visits lives in a module-level cache, as the old code kept it in globals.

## Who owns what

Stub files exist for everything another part imports. Replace your stubs; keep the exported names
and signatures listed here, because other parts import them.

| Part | Old source | New files (under `ui/src/`) | Must export |
| --- | --- | --- | --- |
| A | `app.js` 113–702 (tree, inspector, reviews), `features.js` 1–210 (task banners, pictures, commit, compare), `report.js` | `desktop/tasks/TasksPage.tsx`, `desktop/tasks/Inspector.tsx`, `desktop/tasks/actions.tsx`, `desktop/tasks/banners.tsx`, `desktop/tasks/pictures.tsx`, `desktop/tasks/commit.tsx`, `desktop/tasks/compare.tsx`, `desktop/tasks/Report.tsx` | `TasksPage()`; from `actions.tsx`: `taskMenu(task, anchor)`, `openReview(task)`, `runAgain(task)`, `settingName(task, id)`, `effortName(task)`; `openCommit(task)`, `openCompare(task)`, `openPicture(...)` |
| B | `app.js` 704–948 (templates, new-task dialog), `more.js` 190–325 (plans), `terminal-open.js` | `desktop/tasks/NewTask.tsx`, `desktop/tasks/plans.tsx`, `desktop/terminal-open.tsx` | `openNewTask(prefill?: { prompt?: string; cwd?: string })`, `saveTemplate(prompt, kind?)`; `visiblePlans(tasks: TaskRow[]): Plan[]` (plans to list, given the tasks the tree shows), `<PlanBlocks renderRow={(row: { task: TaskRow; guides: string[] }) => ReactNode} />`, `openPlan()`; `terminalAction(task): MenuEntry`, `<TerminalButton task />`, `elsewhere`, `openInTerminal`, `openShellHere` |
| C | `map.js` | `desktop/map/*` (`MapPage.tsx` plus files you split it into) | `MapPage()` |
| D | `app.js` 950–1262 (usage, settings), `features.js` 211–350 (insights, budget toggle, project blocks, routing extras), `more.js` 326–529 (performance, phone, setup, updates), `power.js`, `jarvis.js` | `desktop/usage/*`, `desktop/settings/*` | `UsagePage()`, `SettingsPage()`, `BudgetToggle()` in `settings/budget.tsx`, `VoiceBlock()` in `settings/voice.tsx` (the sidebar block; it polls by itself), `openSetup(): Promise<void>` in `settings/setup.tsx` |
| E | `more.js` 1–189 (history, schedules), `today.js` (today, cleanup), `versions.js` | `desktop/pages/HistoryPage.tsx`, `SchedulesPage.tsx`, `TodayPage.tsx`, `CleanupPage.tsx`, `VersionsPage.tsx` | those five components |
| F | `popup.js` + `popup.html`, `gauge.js` + `gauge.html`, `terminal.js` + `terminal.html` + `vendor/xterm` | `windows/popup/*`, `windows/gauge/*`, `windows/terminal/*`, `ui/desktop/popup.html`, `gauge.html`, `terminal.html` | (entry pages) |
| G | `app/mobile/mobile.html.txt` | `phone/*`, `ui/phone/index.html`, `styles/phone.css` | (entry page) |

If you need something from another part that is not in the table, import it by the obvious name
from the obvious file of that part, add a line under "Cross-part requests" at the bottom of this
file saying who must export what, and carry on. If another part needs something from yours, it
will be listed there: check before you finish.

The global keyboard shortcuts of `app.js` (lines 1350–1371) are split: App.tsx handles Ctrl+N.
Part A handles the Tasks page's keys ("/" focuses the search, Escape, Up/Down through the rows);
part E handles "/" on the History page.

## Stylesheet

`ui/src/styles/desktop.css` is shared by all main-window parts and the popup/gauge. Do not
restructure or reformat it. The old code set many one-off inline styles through utility classes
that already exist in it (`margin-top-8px`, `width-150px`, …): keep using the same class names.
If you truly need a new rule, append it at the end under a comment naming your part.

## Checking your work

From the worktree root (`C:\Users\you\Desktop\repositories\MISC\switchyard\.claude\worktrees\ade-foundation`):

- `bunx tsc --noEmit -p ui` must report no errors in YOUR files. Other parts are being written at
  the same time, so errors in files you do not own can appear and disappear; ignore those, but
  never leave one of your own. Filter with `| grep "src/desktop/tasks/"` (your folder).
- Look at it. The old interface is running, with made-up data, at `http://127.0.0.1:47700/`
  (`index.html`, `popup.html`, `gauge.html`). Serve the new one on a port of your own:
  `DEMO=1 PORT=<your port> bun dev/ui-dev.ts` (run it in the background; it rebuilds when a page is
  requested after a source change; if the build fails the page shows the error). Then take
  pictures of both and compare them with the Read tool:
  `bun dev/shot.ts "http://127.0.0.1:47700/index.html#map" C:/Users/you/AppData/Local/Temp/<you>-old-map.png`
  `bun dev/shot.ts "http://127.0.0.1:<your port>/index.html#map" C:/Users/you/AppData/Local/Temp/<you>-new-map.png`
  The part after `#` opens a page (`#usage`, `#settings`, …) or a task (`#task:d1`; the made-up
  tasks are in `dev/demo.ts`). A third argument sets the window size (`1280x800` by default).
  Compare carefully: spacing, missing elements, wrong text. Fix differences until the pictures match.
  Never use ports 47616, 47617, 47700 or 47701. Stop your server when you are done.
- The picture tool cannot click. For dialogs, menus and other things that need a click, reason
  from the code, and where it matters add a TEMPORARY effect that opens the dialog on load, take
  the picture, and remove it. Say in your report what you could not check by eye.
- Do not run `bun ui/build.ts` (it writes the shared `ui/dist`); the dev server builds into a
  folder of its own. Do not run the test suite. Do not commit. Do not touch files outside your part
  except `ui/src/components/icons.tsx` (adding an icon) and the bottom of this file.

## When you finish

Report: the files you wrote, anything the old code did that you could not carry over exactly and
why, anything you could not check by eye, cross-part requests you made, and any bug you noticed in
the old code (do not fix old bugs silently: port the behaviour and report it).

## Cross-part requests

(add lines here: "<your part> needs <export> from <file> (part X): <signature and what it does>")
- Part D notes for the owner of `lib/store.ts` (shared): `useNow(everyMs)` returns `clock.now`, which only moves while some component is subscribed, and a 60 s subscriber is first told at the next minute boundary; a page opened after a quiet spell can get a time that is minutes old on its first draw. The Usage page reads `Date.now()` itself on each beat to avoid it; a fix in `useNow` (refresh `clock.now` when the first listener subscribes and in the snapshot) would let that go.

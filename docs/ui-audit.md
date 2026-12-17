# Switchyard UI: joint audit and instructions

Two independent audits were done on the same screenshots (`docs/audit/shots/`) and source:
one by Claude, one by Codex (`docs/audit/codex-audit.md`, 17 desktop and 12 mobile findings).
They agreed on almost everything. This file is the merged result: the rules to hold the UI
to, and for every screen what to change, exactly. Each item is marked **Done** (in 0.10.0),
or **Next** with enough detail to be picked up as it stands.

Finding numbers such as D6 or M2 refer to Codex's audit, where the reasoning is spelled out.

## The rules both audits measured against

1. **One name for a project.** The name the user gave it in a project profile; else the
   repository's folder name. Never the sub-folder an agent happened to start in, never a
   working copy's name. Resolved once, in the daemon (`src/roots.ts`), and used everywhere.
2. **One status language.** In progress: neutral ink. Finished well: green. Needs you
   (approval, usage limit, stalled, waiting to start): amber. Failed: red. Stopped by the
   user: grey. The same word, colour and icon on desktop, tray, gauge and phone.
3. **Attention first.** Anything that waits for the user sits above everything that does
   not, on every screen that lists work.
4. **Actions before reading.** What can be done about an item is visible without scrolling
   past its content.
5. **Spacing and type come from the scale** at the top of `app/ui/style.css` (4px grid; type
   11/12/13/14/16; controls 32, rows 40). On the phone: spacing 4/8/12/16/24, type
   12/14/16/20, every control at least 48 high. No one-off values.
6. **Nothing moves unless it means something.** No decorative animation; none at all in the
   gauge (a spinner there cost a CPU core).
7. **Every list has four states**: loading, empty (says what would appear and offers the
   first action), stale (says how old), error (says what failed and offers Retry).

## Desktop

| # | Where | Instruction | Status |
|---|---|---|---|
| D1 | Map hubs, Project column, popup, gauge | Show the project's name per rule 1. Tasks started in `api/` or in a copy list under the repository. | **Done** |
| D2 | Tasks header | Two rows. Row 1 (56px): title, then page actions right-aligned: outside-agents chip, Plan, New task. Row 2 (48px): status tabs left; project filter and search right. Nothing may clip at the 940px minimum width. | **Done** |
| D3 | Sidebar | Group the eight destinations: (no label) Tasks, Map; "Activity": Today, History; "Automation": Schedules; "System": Usage, Cleanup, Settings. Labels use the 12px meta style, 16px above, 4px below. | **Done** |
| D4 | Task rows, map cards, popup | One status dictionary (rule 2). A task stopped by a usage limit reads "Stopped by a usage limit" in amber, not "Done". | **Done** for limit, map and phone. **Next**: the red "x" after a task title means "its copy was discarded"; replace it with a text chip "discarded" in the muted style. |
| D5 | Map | Never scale below 0.85; a wider map scrolls. Text never falls under 11px. | **Done** |
| D6 | Gauge | Hidden while the main window has focus; back when it loses focus or closes. | **Done** |
| D8 | Today | Order per project: Still open, You asked, Tasks that ended, Commits. Commits show five with "Show all N". | **Done** |
| — | Task detail | A task stopped by a usage limit shows an amber notice with one primary button, "Continue". | **Done** |
| — | Map, outside agent dialog | A session stopped by its usage limit offers "Continue in Switchyard". | **Done** |
| — | App icon | Bold, centred symbol that reads at 16px: green three-way fork on ink. Same mark in the sidebar. | **Done** |
| D7 | New task dialog | The prompt box needs a visible field: 1px border, 8px radius, 12px padding, label "Task" above it. Move "Start from" templates under the prompt as a single row of chips with the label on the same line. "Kind of work" becomes chips (as agent is), not a select. | **Next** |
| D9 | History | Add a header row (Asked, Project, Prompts, Tokens, Last active) in the table-head style used on Tasks; right-align the numeric columns under their headers. Show "Home folder" instead of the user-name folder for sessions started in the home directory. | **Next** |
| D10 | Settings | Split the long page into sections reachable from a second-level list on the left (Agents, Routing, Projects, Phone, App, Health). Settings that apply at once (gauge, start with Windows) get no Save; the rest keep the footer bar, which states how many changes are unsaved. | **Next** |
| D11 | Cleanup | One line per copy plus a second muted line; group copies that hold nothing under a single row "5 copies with nothing to lose" with "Remove all". Copies that hold work are listed individually above them with the amber notice. The Stop and Remove confirmations name the port or branch in the title. | **Next** |
| D12 | Schedules | A failed load must not look like "No schedules yet": show the error state with Retry. | **Next** |
| D13 | Usage | Put the freshness ("updated 2 min ago", or "last known reading" in amber) beside each agent's name, same position for all. After Refresh, a toast says what changed or that nothing did. | **Next** |
| D14 | Tray popup | The quick-task box must show which project it will start in, as a select of known projects, before the Start button. | **Next** |
| D15 | Everywhere | Build the four list states (rule 7) as one helper and use it on Schedules, Settings, History, Usage, Cleanup, Today. | **Next** |
| D16 | Custom controls | Tag inputs, the project filter and map cards need visible focus rings and arrow-key movement; every clickable row is a `button` or has `role="button"`, `tabindex="0"` and Enter/Space handlers. Minimum target 32px. | **Next** |
| D17 | Stylesheet | Remove inline `style` attributes added in `more.js`, `today.js`, `map.js` in favour of classes; delete rules that are no longer referenced. | **Next** |

## Mobile

| # | Where | Instruction | Status |
|---|---|---|---|
| M1 | First tab | "Now": Needs your answer, Stopped by a usage limit, Working now, Latest, Recent tasks, in that order. Items that need the user carry the amber card treatment. | **Done** |
| M2 | Task page | Order: status, the action that applies (Continue, Start now, Apply or Discard), error, answer, what was asked, activity, then Stop or Follow up. Long text is clipped to six lines with "Show all". No stray text. | **Done** |
| M3 | Outside agents | Tappable. Their page shows state, what they are doing, tokens, last active, and the agents they started. A session stopped by its limit offers "Continue it from here". | **Done** |
| — | Map | A destination in the bottom bar. Per project: the project, the agents on it, and the agents those started, joined by lines; dashed lines for agents not started by Switchyard. | **Done** |
| M4 | New task | Prompt, Project, Agent. "Kind of work" and "Where it works" are behind "More options". | **Done** |
| M5 | Day | Title is not repeated. Per project: Still open, what was asked and done, then commits (four, with "Show all N"). | **Done** |
| M6 | Usage | Each limit shows when it resets and, when it applies, "At this pace it is used up in …" in amber. A reading that is not fresh is labelled. | **Done** |
| M7 | Status dots | Rule 2: ink working, green done, amber needs you, red failed. | **Done** |
| M8 | Connection | When the computer cannot be reached: an amber card at the top with what to check and "Try again"; the header pill says "Not connected". | **Done** |
| M9 | Touch | Every control at least 48 high (chips 44 with 8 spacing); the bottom bar 56. | **Done** |
| M11 | Tokens | Same colours and radii family as the desktop; agents shown with their real marks, not a letter. | **Done** |
| M10 | Safe areas | The Android shell owns the system-bar insets; the page must then not add its own `env(safe-area-inset-*)` padding on top. Verify on the S26 and remove one of the two. | **Next** |
| M12 | Accessibility | Sheets need `role="dialog"` and focus moved into them; the bottom bar needs `role="tablist"`; live updates of "Needs your answer" announced with `aria-live="polite"`. | **Next** |
| — | Missing | Plans (view progress, apply or discard), schedules (run now, pause), history search, and a way to un-pair from the phone. | **Next** |
| — | Sticky action | On the task page the primary action should stay pinned above the bottom edge while the content scrolls. | **Next** |

## Order for the remaining work

1. D15 (the four list states) and D12, since they remove the last places where a failure looks like emptiness.
2. D7, D14 (starting a task is the most used flow on desktop).
3. D10 (Settings structure).
4. D9, D11, D13, D4's chip.
5. D16, D17, M12, M10 (accessibility and hygiene), each checkable with the keyboard alone.
6. Mobile: sticky action, then Plans and Schedules.

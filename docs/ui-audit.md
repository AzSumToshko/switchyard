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
| D4 | Task rows, map cards, popup | One status dictionary (rule 2). A task stopped by a usage limit reads "Stopped by a usage limit" in amber, not "Done". A failed project check is a text chip, "check failed", not an unexplained red icon. | **Done** |
| D5 | Map | Never scale below 0.85; a wider map scrolls. Text never falls under 11px. | **Done** |
| D6 | Gauge | While the main window is the one in use and the gauge lies over it, the gauge is slid behind it; it returns on top of everything when the window is left, moved away, minimised or closed. Only the stacking order changes: nothing is shown, hidden or activated, and no focus event is involved (the order is looked at about three times a second). The first attempt, in 0.10.0, hid the gauge from a focus event and made the main window lose and regain focus every second; it was taken out in 0.11.1. | **Done** (0.12.0). Never show or hide a window from a focus event. |
| D8 | Today | Order per project: Still open, You asked, Tasks that ended, Commits. Commits show five with "Show all N". | **Done** |
| — | Task detail | A task stopped by a usage limit shows an amber notice with one primary button, "Continue". | **Done** |
| — | Map, outside agent dialog | A session stopped by its usage limit offers "Continue in Switchyard". | **Done** |
| — | App icon | Bold, centred symbol that reads at 16px: green three-way fork on ink. Same mark in the sidebar. | **Done** |
| D7 | New task dialog | The prompt is a visible field labelled "Task" (1px border, 8px radius, 12px padding) with the "Start from" templates directly under it. "Kind of work" is a row of chips, like the agent. | **Done** (0.11.0) |
| D9 | History | A header row (Asked, Project, Prompts, Tokens, Last active) with the numeric columns right-aligned under their headers. Sessions started in the home folder are listed under "Home folder", not the account name. | **Done** (0.11.0) |
| D10 | Settings | Nine sections (Agents, Projects, Routing, Behaviour, Phone, App, Updates, Maintenance, Health) with a list on the left that jumps to each and shows which one is on screen. App settings, which apply at once, are separate from the ones saved with Save changes, and say so. | **Done** (0.11.0); the count of unsaved changes in 0.12.0. Changing a setting back is no longer a change, and the button reads "Save 3 changes". |
| D11 | Cleanup | Copies that hold work are listed one by one with what would be lost in amber. Copies that hold nothing are one row per project, "N copies with nothing to lose", with Show and Remove all. Confirmations name the program and port, or the branch, in their title. | **Done** (0.11.0) |
| D12 | Schedules | A failed load shows the error state with Try again, never "No schedules yet". | **Done** (0.11.0) |
| D13 | Usage | Freshness sits beside each agent's name ("updated 2m ago", or "Last known reading, from 3h ago" in amber). Refresh says what changed, that nothing did, or which agent could not be read. | **Done** (0.11.0) |
| D14 | Tray popup | The quick-task box has a select of known projects ("in opengym") beside the Start button and remembers the last choice. | **Done** (0.11.0) |
| D15 | Everywhere | One helper, `listState()` in `common.js`, draws loading, empty and error (with Try again). Used on Schedules, Settings, History, Today and Cleanup. | **Done** (0.11.0). `staleNote()` added in 0.12.0: when a refresh fails, Today, Cleanup and History keep what they showed and say since when it is old, with Try again. The offline banner says the same for the whole app. |
| D16 | Custom controls | Every row that acts as a button is reachable with Tab and answers Enter and Space (built into `h()`), with the shared focus ring. | **Done** (0.11.0). Arrow keys in 0.12.0: Up, Down, Home and End in History (and Down from its search box); on the map the four arrows move to the nearest card in that direction, and the card that was reached stays reached when the map is redrawn. |
| D17 | Stylesheet | Inline `style` attributes replaced by classes in the code touched for 0.11.0 (History, Cleanup, New task). | **Done** (0.12.0). The static inline styles are classes now: named ones where the adjustment means something (`is-stale`, `span-all`, `diff-text`), utilities (`width-140px`, `flex-none`) for one-off sizes. What is left inline is computed from data: bar widths, map positions, the empty-state artwork. Every class in the stylesheet is used. |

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
| M10 | Safe areas | Checked: the Android shell consumes the system-bar insets and pads the page itself, so the page's own `env(safe-area-inset-*)` values are zero inside the app and only apply in a browser. Nothing to remove. | **Done** (no change needed) |
| M12 | Accessibility | Pages opened over a tab are `role="dialog"` and take focus when they open; the bottom bar is a tab list; a change in the number of things waiting is announced through a polite live region. | **Done** (0.11.0) |
| — | Missing | In the More tab: plans (progress per step; stop, apply, discard), schedules (run now, pause, resume), history search (and a new task from an old prompt), and "Remove this phone", which un-pairs only that phone. | **Done** (0.11.0). Since 0.12.0 a plan can be asked for, read and started from the phone, and a schedule made or deleted there; both only in projects the computer already knows. |
| — | Sticky action | On a task, plan or outside agent the action that applies now (Continue, Start now, Apply or Discard, Stop) is pinned at the bottom of the page. | **Done** (0.11.0) |

## What is still open

1. A pass on the real S26. Everything on the phone has been checked in the emulator and in a browser preview (`bun spike/phone-dev.ts`), not on the phone itself.
   Lesson from 0.12.0: the Android app shows nothing for `confirm()`, `alert()` or `prompt()` and answers no, so the page must draw its own (`ask()`); a browser preview does not catch this, the emulator does.
2. On the phone a drafted plan can be started or asked for again, but its steps cannot be edited there; that is still done on the computer.

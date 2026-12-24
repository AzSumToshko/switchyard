// Everything the Code page can be told to do, by the name Zed gives the same action
// ("workspace::Save", "editor::GoToDefinition"), and the keys for it: Zed's own default keymap
// for Windows (ui/zed/keymaps) is read, and each binding to an action that exists here is used.
// So the shortcuts are the ones a Zed user's hands already know.
import { addCursorAbove, addCursorBelow, copyLineDown, copyLineUp, cursorMatchingBracket, deleteLine, indentLess, indentMore, moveLineDown, moveLineUp, redo, selectAll, selectLine, toggleBlockComment, toggleComment, undo } from "@codemirror/commands";
import { foldAll, foldCode, unfoldAll, unfoldCode } from "@codemirror/language";
import { nextDiagnostic, previousDiagnostic } from "@codemirror/lint";
import { findReferences, formatDocument, jumpToDeclaration, jumpToDefinition, jumpToImplementation, jumpToTypeDefinition, renameSymbol, showSignatureHelp } from "@codemirror/lsp-client";
import { openSearchPanel, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import { KEYMAP_WINDOWS } from "../../../zed";
import { attempt, openMenu, toast, type MenuEntry } from "../../components/overlay";
import { SELECTION_ASKS } from "../../lib/agentasks";
import { agentPanel, newThread, toggleAgentPanel } from "./agent";
import { askAbout, askToFix, problemsAt } from "./asks";
import { applyEditorSettings } from "./buffers";
import { clientOf, openForServer } from "./lsp";
import { activePane, activeTab, code, updateSettings, type BottomPanel, type SidePanel } from "./state";
import { toggleBlameColumn } from "./blame";
import { goToConflict, takeSide } from "./conflicts";
import { goToHunk, hunkAt, hunkCount, restoreHunk, stageHunk, toggleAllHunks, toggleHunk } from "./hunks";
import { openInlineAsk } from "./inlineask";
import { actionTitle, codeActions, runCodeAction } from "./lspmore";
import { lastRun, run } from "./run";
import { newTerminal, terminalKey, toggleTerminal } from "./terminal";
import { noServerText, toggleTrust } from "./trust";
import { forget, step } from "../../lib/places";
import { activeView, closeFolder, closeTab, closeTabs, currentRoot, focusPane, newTaskHere, openFile, openHistory, openPreview, pickFolder, reopenClosed, restartServers, revertFile, saveActive, saveAll, splitRight, stepTab, terminalHere } from "./workbench";

export interface CodeCommand {
  /** Zed's name for the action; "switchyard::…" for what only Switchyard has. */
  id: string;
  title: string;
  run(): unknown;
  /** Only offered (and only answers to its keys) while an editor is the active tab. */
  editor?: boolean;
}

/** Things the page itself provides (the pickers and panels are components): set by CodePage. */
export const ui = {
  openPicker: (_mode: "files" | "commands" | "line" | "symbols" | "projectSymbols" | "themes" | "branches" | "projects" | "run", _about?: string): void => {},
  focusPanel: (_panel: SidePanel): void => {},
  newFile: (): void => {},
};

const inEditor = (command: (view: EditorView) => boolean) => () => {
  const view = activeView();
  if (!view) return false;
  view.focus();
  return command(view);
};
/** A place on the page for a menu to hang from: where the cursor is. Giving it the focus gives it to the editor. */
function cursorAnchor(view: EditorView): HTMLElement {
  let anchor = document.getElementById("code-cursor-anchor");
  if (!anchor) {
    anchor = document.body.appendChild(document.createElement("div"));
    anchor.id = "code-cursor-anchor";
    anchor.style.cssText = "position:fixed;width:0;pointer-events:none";
  }
  const at = view.coordsAtPos(view.state.selection.main.head) ?? view.dom.getBoundingClientRect();
  anchor.style.left = `${at.left}px`;
  anchor.style.top = `${at.top}px`;
  anchor.style.height = `${Math.max(0, at.bottom - at.top)}px`;
  anchor.focus = () => view.focus();
  return anchor;
}

/**
 * Asks the language server what it can do at the cursor (fix a problem, extract, organise imports) and lists it to
 * choose from. Where the lines have a problem, the list ends with handing it to an agent: that is there whatever the
 * server offers, and alone when it offers nothing.
 */
async function showCodeActions(): Promise<void> {
  const view = activeView();
  const tab = activeTab();
  if (!view || !tab) return;
  if (!clientOf(view)) return void toast(noServerText(tab.path));
  const doc = view.state.doc;
  const problems = problemsAt(view, tab.path);
  let actions: Awaited<ReturnType<typeof codeActions>> = null;
  try {
    actions = await codeActions(view);
  } catch (err) {
    if (!problems.length) return void toast(`The language server did not answer: ${String((err as { message?: string })?.message ?? err)}`, "error");
  }
  // Typed on while it was thinking: what it found is for a text that is gone.
  if (view.state.doc !== doc) return;
  if (!actions?.length && !problems.length) return void toast("The language server offers nothing here.");
  const offered: MenuEntry[] = (actions ?? []).slice(0, 40).map((action) => ({
    label: actionTitle(action),
    run: () => void attempt(() => runCodeAction(view, action, openForServer)),
  }));
  openMenu(cursorAnchor(view), [
    ...offered,
    problems.length && offered.length ? "-" : null,
    problems.length ? { label: "Ask an agent to fix this", icon: "spark", run: () => askToFix(problems) } : null,
  ], { start: true });
}

/** Back (-1) or forward (1) to where the cursor was (lib/places.ts). A file that no longer opens is passed over. */
export async function goPlace(direction: -1 | 1): Promise<void> {
  for (;;) {
    const place = step(direction);
    if (!place) return void toast(direction < 0 ? "There is nowhere to go back to." : "There is nowhere to go forward to.");
    if (await openFile(place.path, { line: place.line, column: place.column })) return;
    forget(place.path);
  }
}

export const isMarkdown = (path: string): boolean => /\.(md|markdown|mdx|mdown)$/i.test(path);
/**
 * Shows the Markdown file of the active tab as it reads: the file being edited, or the one whose
 * changes or history are shown. False (the key is left alone) for any other file.
 */
function preview(beside: boolean): boolean {
  const tab = activeTab();
  if (!tab || tab.kind === "commit" || tab.kind === "version" || !isMarkdown(tab.path)) return false;
  if (tab.kind === "preview") return true;
  openPreview(tab.path, beside);
  return true;
}

/** Opens the history of the file in the active tab: the file being edited, or the one whose changes or preview are shown. */
function fileHistory(): void {
  const tab = activeTab();
  if (!tab || tab.kind === "commit") return void toast("Open a file first.");
  openHistory(tab.path);
}

/** Settles the conflict under the cursor by keeping a side. */
const take = (side: "current" | "incoming" | "both") => () => { const view = activeView(); if (view && !takeSide(view, side)) toast(view.state.readOnly ? "This file cannot be changed here." : "The cursor is not in a conflict."); };

/** A command that needs the language server: says so when the file has none. */
const withServer = (command: (view: EditorView) => boolean) => () => {
  const view = activeView();
  if (!view) return false;
  if (!clientOf(view)) { toast(noServerText(activeTab()?.path)); return true; }
  view.focus();
  return command(view);
};

// The bottom panel comes back showing what it showed last: the terminal or the problems.
let lastBottom: BottomPanel = "terminal";
code.subscribe(() => { const { bottom } = code.get(); if (bottom) lastBottom = bottom; });
function toggleBottom(): void {
  if (code.get().bottom) { code.set({ bottom: null }); activeView()?.focus(); }
  else if (lastBottom === "terminal") toggleTerminal(currentRoot());
  else code.set({ bottom: lastBottom });
}

const toggleSide = (panel: SidePanel) => () => {
  if (code.get().side === panel && document.querySelector(".code-side")?.contains(document.activeElement)) {
    code.set({ side: null });
    activeView()?.focus();
  } else {
    code.set({ side: panel });
    ui.focusPanel(panel);
  }
};
/** Zed's key for the agent panel: it opens the panel and goes to its box, and from inside the panel it closes it. */
function toggleAgentFocus(): void {
  if (agentPanel.get().open && document.querySelector(".agent-panel")?.contains(document.activeElement)) {
    toggleAgentPanel(false);
    activeView()?.focus();
  } else toggleAgentPanel(true);
}
const fontSize = (change: number | null) => () => updateSettings({ fontSize: change === null ? 13 : Math.min(28, Math.max(9, code.get().settings.fontSize + change)) });

export const COMMANDS: CodeCommand[] = [
  { id: "file_finder::Toggle", title: "Go to file", run: () => ui.openPicker("files") },
  { id: "command_palette::Toggle", title: "Show all commands", run: () => ui.openPicker("commands") },
  { id: "go_to_line::Toggle", title: "Go to line", editor: true, run: () => ui.openPicker("line") },
  { id: "outline::Toggle", title: "Go to symbol in this file", editor: true, run: () => ui.openPicker("symbols") },
  { id: "project_symbols::Toggle", title: "Go to symbol in the project", run: () => ui.openPicker("projectSymbols") },
  { id: "theme_selector::Toggle", title: "Choose a theme", run: () => ui.openPicker("themes") },
  { id: "git::Branch", title: "Git: switch branch", run: () => ui.openPicker("branches") },
  { id: "projects::OpenRecent", title: "Open a recent project", run: () => ui.openPicker("projects") },
  { id: "workspace::Open", title: "Open a folder", run: pickFolder },
  { id: "workspace::AddFolderToProject", title: "Add a folder to the workspace", run: pickFolder },
  { id: "switchyard::CloseFolder", title: "Close the current folder", run: () => { const root = currentRoot(); if (root) void closeFolder(root); } },
  // Zed's action for its restricted mode, with Zed's key. Here it asks about the folder of the active file (src/ide/trust.ts).
  { id: "workspace::ToggleWorktreeSecurity", title: "Trust this folder, or stop trusting it", run: () => toggleTrust(currentRoot()) },
  { id: "workspace::NewFile", title: "New file", run: () => ui.newFile() },

  { id: "workspace::Save", title: "Save", editor: true, run: saveActive },
  { id: "workspace::SaveAll", title: "Save all", run: saveAll },
  { id: "editor::ReloadFile", title: "Revert file to what is on disk", editor: true, run: () => { const tab = activeTab(); if (tab) revertFile(tab.path); } },
  { id: "pane::CloseActiveItem", title: "Close tab", run: () => { const pane = activePane(); if (pane.active) void closeTab(pane.id, pane.active); } },
  { id: "pane::CloseOtherItems", title: "Close other tabs", run: () => { const pane = activePane(); void closeTabs(pane.id, (tab) => tab.id !== pane.active); } },
  { id: "pane::CloseAllItems", title: "Close all tabs", run: () => closeTabs(activePane().id, () => true) },
  { id: "pane::ReopenClosedItem", title: "Reopen closed tab", run: reopenClosed },
  { id: "pane::ActivateNextItem", title: "Next tab", run: () => stepTab(1) },
  { id: "pane::ActivatePreviousItem", title: "Previous tab", run: () => stepTab(-1) },
  { id: "pane::SplitRight", title: "Split: move tab to the other side", run: splitRight },
  { id: "pane::GoBack", title: "Go back to where the cursor was", run: () => void goPlace(-1) },
  { id: "pane::GoForward", title: "Go forward again", run: () => void goPlace(1) },
  { id: "markdown::OpenPreview", title: "Markdown: show this file as it reads", run: () => preview(false) },
  { id: "markdown::OpenPreviewToTheSide", title: "Markdown: show this file as it reads, beside its text", run: () => preview(true) },
  { id: "workspace::ActivatePaneLeft", title: "Focus left pane", run: () => focusPane(code.get().panes[0]!.id) },
  { id: "workspace::ActivatePaneRight", title: "Focus right pane", run: () => focusPane(code.get().panes[code.get().panes.length - 1]!.id) },

  { id: "project_panel::ToggleFocus", title: "Show files", run: toggleSide("files") },
  { id: "pane::DeploySearch", title: "Search in all files", run: () => { code.set({ side: "search" }); ui.focusPanel("search"); } },
  { id: "git_panel::ToggleFocus", title: "Show git changes", run: toggleSide("git") },
  { id: "outline_panel::ToggleFocus", title: "Show outline", run: toggleSide("outline") },
  { id: "diagnostics::Deploy", title: "Show problems", run: () => code.set((state) => ({ bottom: state.bottom === "problems" ? null : "problems" })) },
  { id: "workspace::ToggleLeftDock", title: "Show or hide the side panel", run: () => code.set((state) => ({ side: state.side ? null : "files" })) },
  { id: "workspace::ToggleBottomDock", title: "Show or hide the bottom panel", run: toggleBottom },
  { id: "terminal_panel::Toggle", title: "Show or hide the terminal", run: () => { if (!toggleTerminal(currentRoot())) activeView()?.focus(); } },
  { id: "workspace::NewTerminal", title: "New terminal in this folder", run: () => newTerminal(currentRoot()) },
  { id: "task::Spawn", title: "Run a script in a terminal", run: () => ui.openPicker("run") },
  // With nothing run yet there is nothing to run again: the list is shown, as Zed does.
  { id: "task::Rerun", title: "Run the last script again", run: () => { const last = lastRun(); if (last) run(last); else ui.openPicker("run"); } },
  { id: "switchyard::TerminalWindow", title: "Open a terminal window in this folder", run: terminalHere },
  { id: "switchyard::NewTaskHere", title: "New agent task about this file", run: newTaskHere },
  { id: "agent::ToggleFocus", title: "Agent: show or hide the conversation", run: toggleAgentFocus },
  { id: "workspace::ToggleRightDock", title: "Show or hide the agent panel", run: () => toggleAgentPanel() },
  { id: "agent::NewThread", title: "Agent: new conversation", run: newThread },
  { id: "agent::AddSelectionToThread", title: "Agent: ask about the selection", editor: true, run: () => { agentPanel.set({ attach: true }); toggleAgentPanel(true); } },
  // Zed's inline assistant: one line typed under the selection, sent to an agent with those lines.
  { id: "assistant::InlineAssist", title: "Agent: change this (say how, in a box under it)", editor: true, run: () => { const view = activeView(); if (view) openInlineAsk(view); } },
  // The ready-made questions: about the selection, else what the cursor is in, else the file.
  { id: "switchyard::AgentExplain", title: `Agent: ${SELECTION_ASKS.explain.title.toLowerCase()}`, editor: true, run: () => askAbout("explain") },
  { id: "switchyard::AgentWriteTests", title: `Agent: ${SELECTION_ASKS.tests.title.toLowerCase()}`, editor: true, run: () => askAbout("tests") },
  { id: "switchyard::AgentDocument", title: `Agent: ${SELECTION_ASKS.document.title.toLowerCase()}`, editor: true, run: () => askAbout("document") },
  { id: "switchyard::AgentReview", title: `Agent: ${SELECTION_ASKS.review.title.toLowerCase()}`, editor: true, run: () => askAbout("review") },

  { id: "buffer_search::Deploy", title: "Find in this file", editor: true, run: inEditor(openSearchPanel) },
  { id: "editor::Format", title: "Format file", editor: true, run: withServer(formatDocument) },
  { id: "editor::GoToDefinition", title: "Go to definition", editor: true, run: withServer(jumpToDefinition) },
  { id: "editor::GoToDeclaration", title: "Go to declaration", editor: true, run: withServer(jumpToDeclaration) },
  { id: "editor::GoToTypeDefinition", title: "Go to type definition", editor: true, run: withServer(jumpToTypeDefinition) },
  { id: "editor::GoToImplementation", title: "Go to implementation", editor: true, run: withServer(jumpToImplementation) },
  { id: "editor::FindAllReferences", title: "Find all references", editor: true, run: withServer(findReferences) },
  { id: "editor::Rename", title: "Rename symbol", editor: true, run: withServer(renameSymbol) },
  { id: "editor::ToggleCodeActions", title: "Quick fixes and refactorings here", editor: true, run: () => void showCodeActions() },
  { id: "editor::ToggleInlayHints", title: "Show or hide inlay hints (names and types from the language server)", run: () => { updateSettings({ inlayHints: !code.get().settings.inlayHints }); applyEditorSettings(); toast(code.get().settings.inlayHints ? "Inlay hints are shown" : "Inlay hints are hidden"); } },
  { id: "editor::ToggleSelectedDiffHunks", title: "Git: show or hide what was here before", editor: true, run: () => { const view = activeView(); if (view && !toggleHunk(view)) toast("Nothing is changed on this line."); } },
  { id: "editor::ExpandAllDiffHunks", title: "Git: show or hide every changed part of this file", editor: true, run: () => { const view = activeView(); if (view && !toggleAllHunks(view)) toast("This file has no changes."); } },
  { id: "editor::GoToHunk", title: "Git: go to the next changed part", editor: true, run: () => { const view = activeView(); if (view && !goToHunk(view, 1)) toast("This file has no changes."); } },
  { id: "editor::GoToPreviousHunk", title: "Git: go to the changed part before", editor: true, run: () => { const view = activeView(); if (view && !goToHunk(view, -1)) toast("This file has no changes."); } },
  { id: "git::StageAndNext", title: "Git: stage this changed part and go to the next", editor: true, run: () => {
    const view = activeView();
    if (!view) return;
    if (!hunkAt(view.state, view.state.selection.main.head)) return void toast("Nothing is changed on this line.");
    void attempt(async () => { if ((await stageHunk(view)) && hunkCount(view.state)) goToHunk(view, 1); });
  } },
  { id: "git::Restore", title: "Git: put this changed part back as it was", editor: true, run: () => { const view = activeView(); if (view && !restoreHunk(view)) toast("Nothing is changed on this line."); } },
  { id: "git::Blame", title: "Git: show or hide who changed each line", editor: true, run: () => { const view = activeView(); if (view) toggleBlameColumn(view); } },
  { id: "git::FileHistory", title: "Git: history of this file", run: fileHistory },
  { id: "switchyard::NextConflict", title: "Git: go to the next conflict", editor: true, run: () => { const view = activeView(); if (view && !goToConflict(view, 1)) toast("This file has no conflicts."); } },
  { id: "switchyard::PreviousConflict", title: "Git: go to the conflict before", editor: true, run: () => { const view = activeView(); if (view && !goToConflict(view, -1)) toast("This file has no conflicts."); } },
  { id: "switchyard::TakeCurrent", title: "Git: settle this conflict with the current lines", editor: true, run: take("current") },
  { id: "switchyard::TakeIncoming", title: "Git: settle this conflict with the incoming lines", editor: true, run: take("incoming") },
  { id: "switchyard::TakeBoth", title: "Git: settle this conflict with both sides", editor: true, run: take("both") },
  { id: "editor::ToggleGitBlameInline", title: "Git: show or hide who changed the current line", run: () => { updateSettings({ inlineBlame: !code.get().settings.inlineBlame }); applyEditorSettings(); } },
  { id: "editor::ShowSignatureHelp", title: "Show signature help", editor: true, run: withServer(showSignatureHelp) },
  { id: "editor::GoToDiagnostic", title: "Go to next problem", editor: true, run: inEditor(nextDiagnostic) },
  { id: "editor::GoToPreviousDiagnostic", title: "Go to previous problem", editor: true, run: inEditor(previousDiagnostic) },
  { id: "editor::RestartLanguageServer", title: "Restart language servers", run: restartServers },

  { id: "editor::ToggleComments", title: "Toggle comment", editor: true, run: inEditor(toggleComment) },
  { id: "editor::ToggleBlockComments", title: "Toggle block comment", editor: true, run: inEditor(toggleBlockComment) },
  { id: "editor::SelectNext", title: "Select next occurrence", editor: true, run: inEditor(selectNextOccurrence) },
  { id: "editor::SelectAllMatches", title: "Select all occurrences", editor: true, run: inEditor(selectSelectionMatches) },
  { id: "editor::AddSelectionAbove", title: "Add cursor above", editor: true, run: inEditor(addCursorAbove) },
  { id: "editor::AddSelectionBelow", title: "Add cursor below", editor: true, run: inEditor(addCursorBelow) },
  { id: "editor::MoveLineUp", title: "Move line up", editor: true, run: inEditor(moveLineUp) },
  { id: "editor::MoveLineDown", title: "Move line down", editor: true, run: inEditor(moveLineDown) },
  { id: "editor::DuplicateLineUp", title: "Duplicate line up", editor: true, run: inEditor(copyLineUp) },
  { id: "editor::DuplicateLineDown", title: "Duplicate line down", editor: true, run: inEditor(copyLineDown) },
  { id: "editor::DeleteLine", title: "Delete line", editor: true, run: inEditor(deleteLine) },
  { id: "editor::SelectLine", title: "Select line", editor: true, run: inEditor(selectLine) },
  { id: "editor::SelectAll", title: "Select all", editor: true, run: inEditor(selectAll) },
  { id: "editor::Indent", title: "Indent", editor: true, run: inEditor(indentMore) },
  { id: "editor::Outdent", title: "Outdent", editor: true, run: inEditor(indentLess) },
  { id: "editor::MoveToEnclosingBracket", title: "Go to matching bracket", editor: true, run: inEditor(cursorMatchingBracket) },
  { id: "editor::Fold", title: "Fold", editor: true, run: inEditor(foldCode) },
  { id: "editor::UnfoldLines", title: "Unfold", editor: true, run: inEditor(unfoldCode) },
  { id: "editor::FoldAll", title: "Fold all", editor: true, run: inEditor(foldAll) },
  { id: "editor::UnfoldAll", title: "Unfold all", editor: true, run: inEditor(unfoldAll) },
  { id: "editor::Undo", title: "Undo", editor: true, run: inEditor(undo) },
  { id: "editor::Redo", title: "Redo", editor: true, run: inEditor(redo) },

  { id: "editor::ToggleSoftWrap", title: "Toggle line wrapping", run: () => { updateSettings({ wrap: !code.get().settings.wrap }); applyEditorSettings(); } },
  // Zed has no action for sticky scroll (it is a setting there), so this one carries Switchyard's name.
  { id: "switchyard::ToggleStickyScroll", title: "Show or hide sticky scroll (the class and function you are in stay at the top)", run: () => { updateSettings({ stickyScroll: !code.get().settings.stickyScroll }); applyEditorSettings(); toast(code.get().settings.stickyScroll ? "Sticky scroll is on" : "Sticky scroll is off"); } },
  { id: "editor::ToggleIndentGuides", title: "Show or hide indent guides (a line at each level of indentation)", run: () => { updateSettings({ indentGuides: !code.get().settings.indentGuides }); applyEditorSettings(); toast(code.get().settings.indentGuides ? "Indent guides are shown" : "Indent guides are hidden"); } },
  { id: "editor::ToggleMinimap", title: "Show or hide the minimap (an overview of the file at the right edge)", run: () => { updateSettings({ minimap: !code.get().settings.minimap }); applyEditorSettings(); toast(code.get().settings.minimap ? "The minimap is shown where the editor is wide enough" : "The minimap is hidden"); } },
  { id: "zed::IncreaseBufferFontSize", title: "Larger text", run: fontSize(1) },
  { id: "zed::DecreaseBufferFontSize", title: "Smaller text", run: fontSize(-1) },
  { id: "zed::ResetBufferFontSize", title: "Reset text size", run: fontSize(null) },
  { id: "switchyard::ToggleAutosave", title: "Toggle saving automatically", run: () => { updateSettings({ autosave: !code.get().settings.autosave }); toast(code.get().settings.autosave ? "Files are saved a moment after you stop typing" : "Files are saved when you ask"); } },
  { id: "switchyard::ToggleFormatOnSave", title: "Toggle formatting on save", run: () => { updateSettings({ formatOnSave: !code.get().settings.formatOnSave }); toast(code.get().settings.formatOnSave ? "Files are formatted when saved" : "Files are saved as typed"); } },
  { id: "switchyard::ToggleIgnored", title: "Show or hide files git ignores", run: () => updateSettings({ showIgnored: !code.get().settings.showIgnored }) },
];

const byId = new Map(COMMANDS.map((command) => [command.id, command]));
export const commandById = (id: string): CodeCommand | undefined => byId.get(id);

/** Runs a command. Returns false when it did not apply (no editor for an editor command). */
export function runCommand(id: string): boolean {
  const command = byId.get(id);
  if (!command || (command.editor && !activeView())) return false;
  try {
    const result = command.run();
    if (result instanceof Promise) result.catch((err) => toast(String((err as Error)?.message ?? err), "error"));
    return result !== false;
  } catch (err) {
    toast(String((err as Error)?.message ?? err), "error");
    return true;
  }
}

// ---- keys ----

const MODIFIERS = ["ctrl", "alt", "shift", "cmd"] as const;

/** "shift-ctrl-P" and "ctrl-shift-p" are the same keystroke: this is the one way it is written here. */
function canonical(stroke: string): string {
  const parts = stroke.toLowerCase().split("-");
  // A keystroke that ends in "-" is the minus key itself ("ctrl--").
  let key = parts.pop() ?? "";
  if (key === "" && parts.length && parts[parts.length - 1] === "") { parts.pop(); key = "-"; }
  // Zed writes the key with Shift held as the sign it types: ctrl-" is Ctrl+Shift+'.
  if (key === '"') { key = "'"; parts.push("shift"); }
  const names = parts.map((part) => (part === "control" ? "ctrl" : part === "super" || part === "win" || part === "secondary" ? "ctrl" : part));
  return [...MODIFIERS.filter((modifier) => names.includes(modifier)), key].join("-");
}

const CODE_KEYS: Record<string, string> = {
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Slash: "/", Backquote: "`", Minus: "-", Equal: "=", Comma: ",", Period: ".", Semicolon: ";", Quote: "'",
  ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down", Escape: "escape", Enter: "enter", NumpadEnter: "enter", Backspace: "backspace", Delete: "delete",
  PageUp: "pageup", PageDown: "pagedown", Home: "home", End: "end", Tab: "tab", Space: "space", Insert: "insert",
};

/**
 * The keystroke of a key event, written as Zed's keymap writes it. Letters and signs are taken
 * from where the key is on the keyboard, not from what it types, so the shortcuts are the same
 * on a Cyrillic layout as on a Latin one.
 */
export function strokeOf(event: KeyboardEvent): string | null {
  const { code: at } = event;
  let key: string | undefined;
  if (/^Key[A-Z]$/.test(at)) key = at.slice(3).toLowerCase();
  else if (/^Digit\d$/.test(at)) key = at.slice(5);
  else if (/^F\d{1,2}$/.test(at)) key = at.toLowerCase();
  else key = CODE_KEYS[at];
  if (!key) return null;
  return [event.ctrlKey || event.metaKey ? "ctrl" : "", event.altKey ? "alt" : "", event.shiftKey ? "shift" : "", key].filter(Boolean).join("-");
}

type Scope = "page" | "editor";
interface Binding { strokes: string[]; id: string; scope: Scope }

// Zed's contexts that mean something here. A binding in any other context (the agent panel, the
// debugger, the terminal) is for a part of Zed this page does not have.
const SCOPES: Record<string, Scope> = { "": "page", Workspace: "page", Pane: "page", Editor: "editor", "Editor && mode == full": "editor", "Editor && !agent_diff": "editor", "Editor && extension == md": "editor", "!AcpThread > Editor && mode == full": "editor", "!Terminal": "page" };
// Keys that stay with Switchyard or with the text field they are typed in.
const NOT_TAKEN = new Set(["ctrl-n"]);

const bindings: Binding[] = [];
for (const section of KEYMAP_WINDOWS) {
  const scope = SCOPES[section.context ?? ""];
  if (!scope) continue;
  for (const [keys, action] of Object.entries(section.bindings)) {
    const id = typeof action === "string" ? action : Array.isArray(action) ? action[0] : null;
    if (!id || !byId.has(id)) continue;
    const strokes = keys.trim().split(/\s+/).map(canonical);
    if (strokes.length > 2 || NOT_TAKEN.has(strokes[0]!)) continue;
    bindings.push({ strokes, id, scope });
  }
}
// What Zed leaves to its menus and this page has no menu for.
for (const [keys, id] of [["ctrl-alt-n", "switchyard::NewTaskHere"], ["ctrl-shift-alt-s", "workspace::SaveAll"]] as const) {
  if (!bindings.some((binding) => binding.id === id)) bindings.push({ strokes: [keys], id, scope: "page" });
}

/** One keystroke as it is shown: "ctrl-shift-p" is "Ctrl+Shift+P". The key itself may be a minus ("ctrl--"). */
function strokeLabel(stroke: string): string {
  const minus = stroke.endsWith("-");
  const parts = (minus ? stroke.slice(0, -1) : stroke).split("-").filter(Boolean);
  if (minus) parts.push("-");
  return parts.map((part) => (part.length === 1 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1))).join("+");
}

/** The keys for a command, as shown beside it: "Ctrl+K Ctrl+S". */
export function keysFor(id: string): string {
  const binding = bindings.find((candidate) => candidate.id === id);
  if (!binding) return "";
  return binding.strokes.map(strokeLabel).join(" ");
}

/** The first keystroke of a two-key shortcut that was pressed, waiting for the second. */
let pending: { stroke: string; until: number } | null = null;
// Keys a text field needs for itself, whatever the keymap says.
const FIELD_KEYS = new Set(["ctrl-a", "ctrl-c", "ctrl-v", "ctrl-x", "ctrl-z", "ctrl-y", "ctrl-shift-z", "ctrl-left", "ctrl-right", "ctrl-backspace", "ctrl-delete", "ctrl-shift-left", "ctrl-shift-right", "ctrl-home", "ctrl-end"]);

/**
 * Looks at a key pressed somewhere on the Code page and runs the command Zed's keymap has for
 * it. Returns true when the key was used (the caller then keeps it from doing anything else).
 */
export function handleKey(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  const stroke = strokeOf(event);
  if (!stroke) return false;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.(".code-term .dock-pane")) {
    const used = terminalKey(stroke);
    if (used !== undefined) { pending = null; return used; }
  }
  // The box for an agent stands between the lines of the text, but it is a field of its own (inlineask.ts).
  const inCode = Boolean(target?.closest?.(".code-editor .cm-content")) && !target?.closest?.(".cm-ask");
  const inField = !inCode && Boolean(target?.closest?.("input, textarea, select, [contenteditable=true], .cm-content, .cm-panel"));
  if (inField && (FIELD_KEYS.has(stroke) || !/^(ctrl|alt|f\d)/.test(stroke))) { pending = null; return false; }
  const scopes: Scope[] = inCode ? ["editor", "page"] : ["page"];
  const first = pending && pending.until > Date.now() ? pending.stroke : null;
  pending = null;
  for (const scope of scopes) {
    const found = bindings.find((binding) => binding.scope === scope && (first ? binding.strokes.length === 2 && binding.strokes[0] === first && binding.strokes[1] === stroke : binding.strokes.length === 1 && binding.strokes[0] === stroke));
    if (found && runCommand(found.id)) return true;
  }
  if (first) return true;
  if (bindings.some((binding) => binding.strokes.length === 2 && binding.strokes[0] === stroke && (inCode || binding.scope === "page"))) {
    pending = { stroke, until: Date.now() + 2500 };
    return true;
  }
  return false;
}

// Asking an agent from where the user is in the editor, without typing the request out: fix
// a problem a language server found, explain, test, document or review a piece of code, or
// change it as one line says (the box of inlineask.ts). The words come from lib/agentasks.ts;
// each request is a message in the agent panel (agent.ts), so it is an ordinary task and its
// edits arrive in the open files like any other agent's.
import type { EditorView } from "@codemirror/view";
import { fixRequest, inFolder, inlineRequest, selectionRequest, type SelectionAsk } from "../../lib/agentasks";
import { agentPanel, askAgent, threadFolder, type EditorContext } from "./agent";
import { pathKey } from "./api";
import { allBuffers } from "./buffers";
import { outlineOf } from "./highlight";
import { inlineHooks } from "./inlineask";
import { activeTab, code, type Problem } from "./state";
import { activeView } from "./workbench";

// ---- problems ----

/** Starts a new conversation that asks to fix these problems: one, a file's, or all that are listed. */
export function askToFix(problems: Problem[]): void {
  const first = [...problems].sort((a, b) => a.severity - b.severity)[0];
  if (!first) return;
  // The conversation works in the folder of the worst problem's file; a file elsewhere is named by its whole path.
  const folder = threadFolder(first.path) ?? undefined;
  const oneFile = problems.every((problem) => pathKey(problem.path) === pathKey(first.path));
  void askAgent(fixRequest(problems, folder), oneFile ? { file: first.path } : null, { folder });
}

/** The problems on the lines of the selection, or on the cursor's line. */
export function problemsAt(view: EditorView, path: string): Problem[] {
  const { doc, selection } = view.state;
  const first = doc.lineAt(selection.main.from).number;
  const last = doc.lineAt(selection.main.to).number;
  return (code.get().problems[pathKey(path)] ?? []).filter((problem) => problem.line <= last && problem.endLine >= first);
}

// ---- the code a request is about ----

/** The lines from `from` to `to` of a file, as the context a message carries. `whole` takes the lines entire, not from and to the exact characters. */
function linesOf(path: string, view: EditorView, from: number, to: number, whole: boolean): EditorContext {
  const { doc } = view.state;
  const first = doc.lineAt(from);
  let last = doc.lineAt(to);
  // Something that ends at the start of a line ends, to the eye, on the line before.
  if (to > from && to === last.from) last = doc.line(last.number - 1);
  return { file: path, fromLine: first.number, toLine: last.number, selection: whole ? doc.sliceString(first.from, last.to) : doc.sliceString(from, to) };
}

/**
 * What a ready-made question is about: the selection; with none, the function, class or
 * heading the cursor is in, as the outline has it; and in a file without an outline, the file.
 */
function aboutHere(): EditorContext | null {
  const tab = activeTab();
  const view = activeView();
  if (!view || tab?.kind !== "file") return null;
  const range = view.state.selection.main;
  if (!range.empty) return linesOf(tab.path, view, range.from, range.to, false);
  // The outline is in the order of the text, an item before the ones inside it: the last one around the cursor is the innermost.
  const around = outlineOf(view).filter((item) => item.from <= range.head && item.to >= range.head).pop();
  return around ? linesOf(tab.path, view, around.from, around.to, true) : { file: tab.path };
}

const target = (context: EditorContext, folder: string | null) => ({ file: inFolder(folder, context.file ?? ""), fromLine: context.fromLine, toLine: context.toLine });

/** Starts a new conversation with one of the ready-made questions about the code at the cursor. */
export function askAbout(kind: SelectionAsk): void {
  const context = aboutHere();
  if (!context?.file) return;
  void askAgent(selectionRequest(kind, target(context, threadFolder(context.file))), context);
}

// ---- the one-line box in the text ----

inlineHooks.hasThread = () => agentPanel.get().threadId !== null;
inlineHooks.send = (view, text, current) => {
  const path = allBuffers().find((buffer) => buffer.view === view)?.path;
  if (!path) return Promise.resolve(false);
  const range = view.state.selection.main;
  // With nothing selected the request is about the line the cursor is on.
  const context = linesOf(path, view, range.from, range.to, range.empty);
  // The keyboard stays in the text: the panel opens beside it to show the agent at work.
  return askAgent(inlineRequest(text, target(context, threadFolder(path))), context, { current, focus: false });
};

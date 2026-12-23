// The one-line box for an agent that opens in the text, under the selection or the cursor's
// line (Zed's inline assistant). What is typed there goes to an agent with those lines as its
// context, and the change arrives in the editor like any other change an agent makes.
//
// The box is a block between the lines, as the old text of a changed part is (hunks.ts): it
// pushes the text down and covers none of it. It is a field of its own. The editor leaves
// alone what is typed and clicked in it, and the page's keys take it for a text field
// (handleKey in commands.ts), so the editor's shortcuts do not fire from inside it.
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";

/** What the box needs from outside the editor. Set by asks.ts, which this file must not import (it reaches the workbench). */
export const inlineHooks = {
  /** Sends what was typed. `current` means: to the open conversation, not a new one. Resolves to whether it was sent. */
  send: async (_view: EditorView, _text: string, _current: boolean): Promise<boolean> => false,
  /** Whether a conversation is open, for Shift+Enter to add to. */
  hasThread: (): boolean => false,
};

const openBox = StateEffect.define<number>();
const closeBox = StateEffect.define<null>();
let boxes = 0;

/** Where the box stands (the end of the line it is under) and which box it is; null while there is none. */
const askBox = StateField.define<{ pos: number; id: number } | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(closeBox)) return null;
      if (effect.is(openBox)) return { pos: tr.state.doc.lineAt(Math.min(effect.value, tr.state.doc.length)).to, id: ++boxes };
    }
    if (!value || !tr.docChanged) return value;
    // It stays under its line while the text changes around it (an agent's edit arriving, say).
    // A block has to stand at the end of a line, never inside one.
    const pos = tr.state.doc.lineAt(tr.changes.mapPos(value.pos, 1)).to;
    return pos === value.pos ? value : { pos, id: value.id };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => (value ? Decoration.set([Decoration.widget({ widget: new AskBox(value.id), block: true, side: 1 }).range(value.pos)]) : Decoration.none)),
});

class AskBox extends WidgetType {
  constructor(private readonly id: number) { super(); }
  // The same box keeps its element, and so what is typed in it, while the text around it changes.
  override eq(other: AskBox) { return other.id === this.id; }
  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-ask";
    const input = box.appendChild(document.createElement("input"));
    input.type = "text";
    input.placeholder = "Say what should change here";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.setAttribute("aria-label", "What an agent should change here");
    const hint = box.appendChild(document.createElement("span"));
    hint.className = "cm-ask-hint";
    hint.textContent = inlineHooks.hasThread() ? "Enter: new conversation · Shift+Enter: the open one · Esc: close" : "Enter: ask an agent · Esc: close";
    const mine = () => view.state.field(askBox, false)?.id === this.id;
    const close = () => {
      const focused = box.contains(document.activeElement);
      if (mine()) view.dispatch({ effects: closeBox.of(null) });
      // The keyboard goes back to the text, unless the user has taken it somewhere else meanwhile.
      if (focused) view.focus();
    };
    const closer = box.appendChild(document.createElement("button"));
    closer.type = "button";
    closer.textContent = "Close";
    closer.title = "Close without asking (Esc)";
    closer.addEventListener("click", () => { close(); view.focus(); });

    let sending = false;
    const waiting = (on: boolean) => {
      sending = on;
      input.readOnly = on;
      box.classList.toggle("busy", on);
    };
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
      const text = input.value.trim();
      if (!text || sending) return;
      waiting(true);
      // Not sent (no folder is open, the daemon did not answer): the words stay in the box, to try again.
      void inlineHooks.send(view, text, event.shiftKey).then((sent) => { if (sent) close(); else waiting(false); }, () => waiting(false));
    });
    // The element is not on the page yet: the caret goes into it once it is.
    requestAnimationFrame(() => requestAnimationFrame(() => { if (input.isConnected) input.focus(); }));
    return box;
  }
  override get estimatedHeight() { return 34; }
}

/**
 * Opens the box under the selection (or the cursor's line) and puts the caret in it. Asked for
 * again at the same place, it only takes the caret back; at another place, it moves there.
 */
export function openInlineAsk(view: EditorView): void {
  const { state } = view;
  const range = state.selection.main;
  let line = state.doc.lineAt(range.to);
  // A selection that ends at the start of a line ends, to the eye, on the line before.
  if (!range.empty && range.to === line.from && line.number > 1) line = state.doc.line(line.number - 1);
  if (state.field(askBox, false)?.pos === line.to) {
    const input = view.dom.querySelector<HTMLInputElement>(".cm-ask input");
    if (input) { input.focus(); return; }
  }
  view.dispatch({ effects: [openBox.of(line.to), EditorView.scrollIntoView(line.to, { y: "nearest", yMargin: 56 })] });
}

export const inlineAskExtensions: Extension = [askBox];

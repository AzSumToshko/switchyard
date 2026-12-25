// What Undo in the agent panel puts back (agent.ts). Kept apart from the panel, with no imports,
// so that it can be tested without a page.

/** How often `piece` occurs in `text`, counting no further than two. */
function occurrences(text: string, piece: string): number {
  const first = text.indexOf(piece);
  if (first < 0) return 0;
  return text.indexOf(piece, first + 1) < 0 ? 1 : 2;
}

/**
 * The text a file goes back to when an edit is undone, or the reason it cannot. `now` is the
 * file's text as it is (with "\n" line endings). For a whole-file record the file must be just
 * what the agent left. For a piece (Claude's Edit tool) the piece the agent put there must be in
 * the file exactly once, and only that piece is put back: the agent's record never holds the
 * whole file then, and writing it over the file would throw the rest of the file away. A piece is
 * put back only when both its texts came from one report of the agent (`paired`): a replaced piece
 * matched with a longer reported one would take the lines around the change with it.
 */
export function undoneText(edit: { oldText: string | null; newText: string; fragment: boolean; several: boolean; paired?: boolean }, now: string): { text: string } | { refused: string } {
  const plain = (text: string) => text.replace(/\r\n/g, "\n");
  if (edit.several) return { refused: "The agent changed this file in several places, so it cannot be put back from here. Compare it in the Git panel instead." };
  if (edit.fragment) {
    if (!edit.paired) return { refused: "This change was recorded by an older version of Switchyard, which could not say exactly where it is. Compare it in the Git panel instead." };
    const placed = plain(edit.newText);
    if (edit.oldText === null || !placed) return { refused: "The agent's record does not say where in the file its change is, so it is not undone from here. Compare it in the Git panel instead." };
    const count = occurrences(now, placed);
    if (count === 0) return { refused: "The file has changed since the agent edited it. Compare it in the Git panel instead." };
    if (count > 1) return { refused: "The agent's change appears more than once in the file, so it is not clear which one to put back. Compare it in the Git panel instead." };
    const at = now.indexOf(placed);
    return { text: now.slice(0, at) + plain(edit.oldText) + now.slice(at + placed.length) };
  }
  if (now !== plain(edit.newText)) return { refused: "The file has changed since the agent edited it. Compare it in the Git panel instead." };
  return { text: plain(edit.oldText ?? "") };
}

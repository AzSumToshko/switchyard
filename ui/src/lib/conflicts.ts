// Merge conflicts in a text: where git left its markers ("<<<<<<<", "=======", ">>>>>>>", and
// "|||||||" before the lines of the common ancestor when the diff3 style is on), and the edit
// that settles one by keeping a side. Kept apart from the editor (desktop/code/conflicts.ts) so
// it can be tried without a page.
//
// A marker is seven of its sign at the start of a line, alone on the line or followed by a space
// and a name ("<<<<<<< HEAD"). Markers that do not make a whole conflict are left alone: a start
// with no end, an end with no start, a start inside another conflict.

/** Whole lines of the text: `to` stands after the line break of the last one. The same number twice for no lines. */
export interface Span { from: number; to: number }

export interface Conflict {
  /** From the start of the "<<<<<<<" line to the end of the ">>>>>>>" line, its line break included. */
  from: number;
  to: number;
  /** The lines as they are here (git's "ours"). The "<<<<<<<" line is the one before them. */
  current: Span;
  /** The lines both sides started from, when the file has them (diff3 style). The "|||||||" line is the one before them. */
  base: Span | null;
  /** The lines that are coming in (git's "theirs"). The "=======" line is the one before them, the ">>>>>>>" line the one after. */
  incoming: Span;
  /** What git wrote after the first and the last marker: usually "HEAD" and the other branch. */
  currentName: string;
  incomingName: string;
}

export type Take = "current" | "incoming" | "both";

type Marker = { kind: "start" | "end"; name: string } | { kind: "base" | "middle" };

function markerOf(line: string): Marker | null {
  const sign = line[0];
  if (sign !== "<" && sign !== "=" && sign !== ">" && sign !== "|") return null;
  for (let i = 1; i < 7; i++) if (line[i] !== sign) return null;
  const rest = line.slice(7);
  if (sign === "=") return rest === "" ? { kind: "middle" } : null;
  // An eighth sign makes it something else (a line of a table, a longer marker another tool wrote).
  if (rest !== "" && rest[0] !== " " && rest[0] !== "\t") return null;
  if (sign === "|") return { kind: "base" };
  return { kind: sign === "<" ? "start" : "end", name: rest.trim() };
}

interface Open {
  from: number;
  name: string;
  state: "current" | "base" | "incoming";
  currentFrom: number;
  /** Where the "|||||||" line starts, and the "=======" line. */
  baseMark?: number;
  middle?: number;
  /** How many conflicts are open inside this one's base lines, and whether there ever was one. */
  depth: number;
  nested: boolean;
}

/** The conflicts of a text, in order. Line ends may be "\n" or "\r\n". */
export function findConflicts(text: string): Conflict[] {
  const found: Conflict[] = [];
  if (!text.includes("<<<<<<<")) return found;
  let open: Open | null = null;
  for (let pos = 0; pos <= text.length;) {
    const breakAt = text.indexOf("\n", pos);
    const end = breakAt < 0 ? text.length : breakAt;
    const next = breakAt < 0 ? text.length : breakAt + 1;
    const marker = end - pos >= 7 ? markerOf(text.slice(pos, end > pos && text[end - 1] === "\r" ? end - 1 : end)) : null;
    if (marker?.kind === "start") {
      // Git writes a conflict inside the common ancestor's lines when that ancestor was itself a merge. Such
      // a conflict is followed to its end and not offered: taking a "side" of it would not settle anything.
      if (open && open.depth > 0) open.depth++;
      else if (open && open.state === "base") { open.depth = 1; open.nested = true; }
      // Anywhere else a second start means the first one was never finished: it is left as it is.
      else open = { from: pos, name: marker.name, state: "current", currentFrom: next, depth: 0, nested: false };
    } else if (marker && open) {
      if (marker.kind === "end") {
        if (open.depth > 0) open.depth--;
        else {
          if (open.state === "incoming" && !open.nested) {
            const split = open.baseMark ?? open.middle!;
            found.push({
              from: open.from, to: next,
              current: { from: open.currentFrom, to: split },
              base: open.baseMark === undefined ? null : { from: lineAfter(text, open.baseMark), to: open.middle! },
              incoming: { from: lineAfter(text, open.middle!), to: pos },
              currentName: open.name, incomingName: marker.name,
            });
          }
          // An end before the "=======" line closes nothing that was a conflict.
          open = null;
        }
      } else if (open.depth === 0) {
        if (marker.kind === "base" && open.state === "current") { open.state = "base"; open.baseMark = pos; }
        else if (marker.kind === "middle" && open.state !== "incoming") { open.state = "incoming"; open.middle = pos; }
        // A second "=======" or "|||||||" is a line of the text (a heading underlined in Markdown, say).
      }
    }
    if (breakAt < 0) break;
    pos = next;
  }
  return found;
}

/** Where the line after the one that starts at `pos` starts. */
function lineAfter(text: string, pos: number): number {
  const breakAt = text.indexOf("\n", pos);
  return breakAt < 0 ? text.length : breakAt + 1;
}

/** The conflict a position is in (its markers included), if any. Ask with the start of a line: the last marker may end the text without a line break. */
export function conflictAt(conflicts: readonly Conflict[], pos: number): Conflict | undefined {
  return conflicts.find((conflict) => conflict.from <= pos && pos < conflict.to);
}

/**
 * The edit that settles a conflict: its markers (and the common ancestor's lines) go, and the
 * lines of the chosen side stay; with "both", the current lines and then the incoming ones.
 */
export function settle(text: string | { sliceString(from: number, to: number): string }, conflict: Conflict, take: Take): { from: number; to: number; insert: string } {
  const slice = (span: Span) => (typeof text === "string" ? text.slice(span.from, span.to) : text.sliceString(span.from, span.to));
  const insert = take === "current" ? slice(conflict.current) : take === "incoming" ? slice(conflict.incoming) : slice(conflict.current) + slice(conflict.incoming);
  return { from: conflict.from, to: conflict.to, insert };
}

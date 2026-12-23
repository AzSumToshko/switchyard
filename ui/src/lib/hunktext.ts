// The text sums behind staging and restoring one changed part of a file. Kept apart from the
// editor (desktop/code/hunks.ts) so they can be tried without a page.
//
// A part covers whole lines: `fromA`..`toA` in git's text and `fromB`..`toB` in the editor's,
// each end standing after the line break of its last line (one past the end of the text when
// that line is the last and has none).

export interface Part { fromA: number; toA: number; fromB: number; toB: number }
interface Doc { length: number; sliceString(from: number, to?: number): string }

/** Git's text with one part put in: that part's lines replaced by the editor's. This is what is staged. */
export function withHunk(base: Doc, doc: Doc, part: Part): string {
  let insert = doc.sliceString(part.fromB, Math.max(part.fromB, part.toB - 1));
  if (part.fromB !== part.toB && part.toA <= base.length) insert += "\n";
  return base.sliceString(0, part.fromA) + insert + base.sliceString(Math.min(base.length, part.toA));
}

/** The edit that puts a part of the editor's text back as git has it. */
export function restoring(base: Doc, doc: Doc, part: Part): { from: number; to: number; insert: string } {
  let insert = base.sliceString(part.fromA, Math.max(part.fromA, part.toA - 1));
  if (part.fromA !== part.toA && part.toB <= doc.length) insert += "\n";
  return { from: Math.min(part.fromB, doc.length), to: Math.min(doc.length, part.toB), insert };
}

// Whether a permission request can be judged from the phone, shared by the computer and the phone's
// page: the computer allows from the phone only a request that is shown whole, and the page shows
// the characters that would make a request read otherwise than it runs.

/**
 * Characters that change how text reads without showing themselves: bidirectional controls, which
 * can make a command display in another order than it runs, zero-width ones, and control characters
 * other than a tab or a line break. Also those that show as nothing or as a blank: the combining
 * grapheme joiner, the Hangul fillers, and the variation selectors (U+FE00 to U+FE0F and U+E0100 to
 * U+E01EF, the latter written as their two halves). Words that hold one are never shown as whole.
 */
export const HIDDEN_MARKS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udc7f\udd00-\uddef]/;
const EVERY_MARK = new RegExp(HIDDEN_MARKS.source, "g");

/** The text with each hidden character written out as its code (⟨U+202E⟩), so it reads in the order it runs. */
export function shownMarks(text: string): string {
  return text.replace(EVERY_MARK, (mark) => `⟨U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/**
 * True when a request may be allowed from the phone: every argument is in its detail, uncut
 * (`complete`, permissionDetail in src/hub.ts), and neither its title nor its detail holds a hidden
 * character. Anything else is allowed at the computer, or denied.
 */
export function phoneMayAllow(asked: { title?: string; detail?: string; complete?: boolean }): boolean {
  return asked.complete !== false && !HIDDEN_MARKS.test(asked.title ?? "") && !HIDDEN_MARKS.test(asked.detail ?? "");
}

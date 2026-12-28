// Whether a permission request can be judged from the phone, shared by the computer and the phone's
// page: the computer allows from the phone only a request that is shown whole, and the page shows
// the characters that would make a request read otherwise than it runs.

/**
 * Characters that change how text reads without showing themselves: bidirectional controls, which
 * can make a command display in another order than it runs, zero-width ones, and control characters
 * other than a tab or a line break. Also those that show as nothing or as a blank: the combining
 * grapheme joiner, the Hangul fillers, the blank Braille pattern (U+2800), the musical formatting
 * marks (U+1D173 to U+1D17A, written as their two halves), and the variation selectors (U+FE00 to
 * U+FE0F and U+E0100 to U+E01EF, the latter written as their two halves). Words that hold one are
 * never shown as whole.
 */
export const HIDDEN_MARKS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u2069\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udc7f\udd00-\uddef]|\ud834[\udd73-\udd7a]/;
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

/** Said when a phone gives a standing answer it may not give. */
export const PHONE_STANDING = "From the phone this can be allowed once. A standing answer is given on the computer.";
/** Said when the phone is asked to allow a request it cannot show whole (phoneMayAllow). */
export const PHONE_NOT_WHOLE = "Not all of this request can be shown on the phone, or it holds hidden characters. Allow it at the computer, or deny it here.";

/** What an answer does: allows once, allows for longer than this one request, or says no. */
export type PhoneAnswer = "once" | "standing" | "deny";

/**
 * Why a phone may not give this answer to a request to act (an agent's, a tool's, a secret's), or
 * undefined when it may. Every way a phone answers one comes here: its page's routes, and its voice
 * command's yes and her "answer", which reach the daemon's own routes (src/remote.ts,
 * Remote.phoneRefusal). A no always goes. A standing answer goes only where `standingMay` (an
 * agent the computer already lets act by itself), and anything allowed must be shown whole.
 */
export function phoneAnswerRefusal(asked: { title?: string; detail?: string; complete?: boolean }, answer: PhoneAnswer, standingMay = false): string | undefined {
  if (answer === "deny") return undefined;
  if (answer === "standing" && !standingMay) return PHONE_STANDING;
  return phoneMayAllow(asked) ? undefined : PHONE_NOT_WHOLE;
}

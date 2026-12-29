// Whether a permission request can be judged from the phone, shared by the computer and the phone's
// page: the computer allows from the phone only a request that is shown whole, and the page shows
// the characters that would make a request read otherwise than it runs.

/**
 * Characters that show as nothing or as a blank, wherever text from outside is shown or read:
 * every format character (\p{Cf}: bidirectional controls, which can make a command display in
 * another order than it runs, zero-width ones, the soft hyphen, tags), with those named again
 * whose class an older Unicode table may not know (the Arabic number signs U+0600 to U+0605,
 * U+06DD, U+070F, U+08E2, the deprecated U+206A to U+206F, the Egyptian hieroglyph controls
 * U+13430 to U+1343F, the shorthand format controls U+1BCA0 to U+1BCA3, the musical formatting
 * marks U+1D173 to U+1D17A); and others that show nothing: the combining grapheme joiner, the
 * Hangul fillers, the Khmer inherent vowels U+17B4 and U+17B5, the Mongolian and other variation
 * selectors, the line and paragraph separators, and the blank Braille pattern (U+2800).
 *
 * One list for the phone (HIDDEN_MARKS below) and for the tags around a trigger's data
 * (src/toolbox/extras/triggers.ts), so the two cannot drift apart. A character class's inside,
 * for a pattern with the "u" flag.
 */
export const UNSEEN_MARKS = String.raw`\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2028\u2029\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\uffa0\u0600-\u0605\u06dd\u070f\u08e2\u{13430}-\u{1343f}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}`;

/**
 * Characters that change how text reads without showing themselves: those above, and control
 * characters other than a tab or a line break. Words that hold one are never shown as whole.
 */
export const HIDDEN_MARKS = new RegExp(String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f` + UNSEEN_MARKS + "]", "u");
const EVERY_MARK = new RegExp(HIDDEN_MARKS.source, "gu");

/** The text with each hidden character written out as its code (⟨U+202E⟩), so it reads in the order it runs. */
export function shownMarks(text: string): string {
  return text.replace(EVERY_MARK, (mark) => `⟨U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/**
 * How long a task's title, or the name a caller gives itself, may be: it is put in requests to act
 * (src/policygate.ts, the secrets' questions), which are judged by what they show, and a long one
 * would push what the request is about out of sight or past where the question is cut.
 */
export const LABEL_MAX = 90;

/** A title or a caller's name on one line, at most `max` long, ending in "…" when it was cut. */
export function shortLabel(text: unknown, max = LABEL_MAX): string {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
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

// Runs of blanks long enough to push the rest of a request out of sight: three blank lines or
// more in a row, and 32 blank characters or more on one line. Shorter ones are how commands and
// scripts are laid out (indentation, two blank lines between functions) and are shown as they are.
const BLANK_LINES = /(^|\n)((?:[^\S\n]*\n){3,})/g;
const BLANK_RUN = /[^\S\n]{32,}/g;

/**
 * A request as the phone's page shows it: hidden characters written out (shownMarks), and each
 * long run of blank lines or blanks written as how many there are ("⟨40 blank lines⟩"), so padding
 * cannot show a harmless start while what the request really runs sits far below or to the side.
 */
export function shownRequest(text: string): string {
  return shownMarks(text)
    .replace(BLANK_LINES, (_all, before: string, lines: string) => `${before}⟨${lines.split("\n").length - 1} blank lines⟩\n`)
    .replace(BLANK_RUN, (run) => `⟨${run.length} ${/^ +$/.test(run) ? "spaces" : /^\t+$/.test(run) ? "tabs" : "blank characters"}⟩`);
}

/**
 * True when a box of text has been read to its end: all of it fits, or it was scrolled to the
 * bottom (and to the right edge, should a line be wider than the box). A request is allowed from
 * the phone's page only after that, so Allow cannot be pressed with the real command still below
 * the fold. A pixel or two is let go, for a scroll that stops on a fraction.
 */
export function readToEnd(box: { scrollTop: number; scrollHeight: number; clientHeight: number; scrollLeft: number; scrollWidth: number; clientWidth: number }): boolean {
  return box.scrollTop + box.clientHeight >= box.scrollHeight - 2 && box.scrollLeft + box.clientWidth >= box.scrollWidth - 2;
}

// What is understood of the user's words without asking the brain (src/jarvis.ts uses it all).
//
// Whatever is decided here is decided on the whole of what was said, never on its first words:
// "yes" and "yes, but not that one" begin the same way and mean opposite things.
export type Lang = "bg" | "en";

/** The words of a text, lower-cased and without punctuation. */
export const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

const NAMES = ["jarvis", "джарвис"];
/** Said out of politeness; they change nothing about an answer. */
const POLITE = ["please", "thanks", "thank you", "моля", "моля те", "благодаря", "мерси"];

/** Said while Jarvis speaks, these end it (voice/jarvis_voice.py has the same list). */
const STOP = ["stop", "stop it", "quiet", "be quiet", "enough", "спри", "спри се", "спирай", "стоп", "тихо", "стига", "млъкни"];

/** Nothing but "stop", "спри", "Jarvis, quiet please". */
export const isStop = (text: string): boolean => {
  const said = without(wordsOf(text), [...NAMES, ...POLITE]).join(" ");
  return STOP.includes(said);
};

// ---------------------------------------------------------------- yes and no

const YES = [
  "да", "давай", "добре", "потвърждавам", "потвърди", "разбира се", "със сигурност", "сигурен съм", "сигурна съм", "точно така",
  "yes", "yeah", "yep", "yup", "sure", "i'm sure", "of course", "confirm", "confirmed", "do it", "go ahead", "ok", "okay", "please do", "that's right",
];
const NO = ["не", "недей", "недейте", "отказ", "откажи", "откажи се", "отказвам се", "няма нужда", "остави", "no", "nope", "cancel", "cancel that", "cancel it", "don't", "do not", "never mind", "nevermind", "leave it"];
/** Any of these after a yes takes some of it back, whatever the rest says. */
const DOUBT = new Set([
  ..."no nope not don't dont cancel wait but except only just instead keep unless without later after first hold until if maybe what which why how when".split(" "),
  ..."не недей недейте ама но обаче чакай изчакай почакай откажи отказ без освен само по-късно после първо преди докато ако може остави защо кой коя кое кои как кога какво ли".split(" "),
]);
/** Words that point at what was asked about, without naming it. */
const POINTING = new Set("it that this them him the a my to and я го ги това тази този тях на и се си ми".split(" "));
/** What the user may call each action that is confirmed, besides the question's own words. */
const ACTION_WORDS: Record<string, string[]> = {
  stop_task: ["stop", "спри", "спирай"], stop_live: ["stop", "спри", "спирай"],
  stop_all: ["stop", "all", "everything", "спри", "спирай", "всичко", "всички"],
  sleep: ["sleep", "заспивай", "приспи", "приспивай"],
};

/** Takes the phrases off the start of the words, longest first, as often as they come. */
function dropLeading(words: string[], phrases: string[]): { rest: string[]; dropped: number } {
  const sorted = phrases.map((phrase) => phrase.split(" ")).sort((a, b) => b.length - a.length);
  let rest = words;
  let dropped = 0;
  for (;;) {
    const found = sorted.find((want) => want.every((word, i) => rest[i] === word));
    if (!found) return { rest, dropped };
    rest = rest.slice(found.length);
    dropped += found.length;
  }
}

function without(words: string[], phrases: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    const { rest, dropped } = dropLeading(words.slice(i), phrases);
    if (dropped) i = words.length - rest.length;
    else out.push(words[i++]!);
  }
  return out;
}

/** The same word, or the same word with another ending: "експорта" and "експорт", "tasks" and "task". */
function sameStem(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 4) return false;
  let same = 0;
  while (same < shorter && a[same] === b[same]) same++;
  return same >= 4 && same >= shorter - 2 && Math.max(a.length, b.length) - same <= 4;
}

/**
 * Whether an answer to "are you sure?" was yes, no, or something else (null: a new command).
 *
 * A yes is the whole of what was said ("yes", "да, моля"), or a yes that only repeats what was
 * asked ("yes, stop the export"). One word that is not in the question, or takes it back ("yes,
 * but not that one", "да, ама не сега"), and it is no yes: asking once more costs a second,
 * stopping the wrong work costs more.
 */
export function confirmation(text: string, question = "", action = ""): "yes" | "no" | null {
  // Whisper writes "по-късно" as one word; the pieces are looked at as well as the whole.
  const said = without(wordsOf(text), [...NAMES, ...POLITE]);
  const all = without(wordsOf(text), NAMES);
  if (!all.length) return null;
  const starts = (phrase: string) => phrase.split(" ").every((word, i) => said[i] === word);
  if (NO.some(starts)) return "no";
  // "please do" holds a polite word of its own, so it is looked for before those are taken out.
  if (YES.includes(all.join(" "))) return "yes";
  const { rest, dropped } = dropLeading(said, YES);
  if (!dropped) return null;
  if (!rest.length) return "yes";
  if (!without(rest, NO).length) return "no"; // "yes, cancel": the last word counts
  if (rest.some((word) => DOUBT.has(word)) || /по[\s-]?късно/i.test(text)) return null;
  const asked = wordsOf(question);
  // Bulgarian asks with "Да спра ли …?", so Jarvis hearing itself would sound like a yes.
  if (` ${asked.join(" ")} `.includes(` ${said.join(" ")} `)) return null;
  const known = [...asked, ...(ACTION_WORDS[action] ?? [])];
  return rest.every((word) => POINTING.has(word) || known.some((other) => sameStem(word, other))) ? "yes" : null;
}

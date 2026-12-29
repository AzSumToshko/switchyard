// What is understood of the user's words without asking the brain (src/jarvis.ts uses it all).
//
// Whatever is decided here is decided on the whole of what was said, never on its first words:
// "yes" and "yes, but not that one" begin the same way and mean opposite things.
import type { VoiceConfig } from "./config";

export type Lang = "bg" | "en";

/** The words of a text, lower-cased and without punctuation. */
export const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/** A name or title as it may be shown to the brain or read aloud: one line, no quotes, not long. */
export function plain(text: unknown, max = 80): string {
  const line = String(text ?? "").replace(/[\u0000-\u001f\u007f"`<>{}]/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** An agent's answer without what its program put before it: that one of the user's MCP servers did not start is no part of the answer. */
export const answerAlone = (text: unknown): string => String(text ?? "").replace(/^(?:\s*> \*\*MCP server [^\n]*(?:\n|$))+\s*/, "");

/**
 * An agent's written answer as something to say: no code, addresses, tables or Markdown marks,
 * and no more than a few whole sentences. Empty when nothing sayable is left.
 */
export function speakable(text: unknown, max = 400): string {
  const said = answerAlone(text)
    .replace(/```[\s\S]*?(```|$)/g, " ") // a block of code is looked at, not listened to
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/g, " ")
    .split(/\r?\n/)
    .filter((line) => !/^\s*\|.*\|\s*$/.test(line) && !/^\s*([-*_=]\s*){3,}$/.test(line))
    .map((line) => line.replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    // A heading or a list item is a sentence of its own when read out.
    .map((line) => (/[.!?:;,…]$/.test(line) ? line : `${line}.`))
    .join(" ")
    .replace(/[*_~`]+/g, "");
  const line = plain(said, 100_000);
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > max / 3 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" ")).trimEnd()}…`;
}

// ---------------------------------------------------------------- her name

// How the names she has had are misheard in either alphabet; voice/jarvis_voice.py has the same lists.
const KNOWN_NAMES = [
  ["catalina", "katalina", "catalena", "katalena", "cathalina", "kathalina", "cattalina", "kattalina", "catelina", "katelina", "catlina", "katlina", "catalino", "catalyna", "cataleena",
    "каталина", "катлина", "каталена", "каталино", "кателина", "катълина", "катталина", "гаталина"],
  ["jarvis", "jarvi", "jarviz", "jervis", "jarves", "jarvus", "charvis", "garvis", "джарвис", "джарвиз", "джарвес", "джервис", "жарвис", "джървис", "чарвис", "дарвис", "джарви"],
];
const GREETINGS = ["hey", "hi", "ok", "okay", "хей", "ей", "абе", "ало"];

const TO_CYRILLIC: Record<string, string> = {
  sht: "щ", dzh: "дж", sh: "ш", ch: "ч", zh: "ж", ts: "ц", th: "т", ph: "ф", ck: "к", qu: "ку", ee: "и", oo: "у", ya: "я", yu: "ю",
  a: "а", b: "б", c: "к", d: "д", e: "е", f: "ф", g: "г", h: "х", i: "и", j: "дж", k: "к", l: "л", m: "м", n: "н", o: "о", p: "п", q: "к", r: "р", s: "с", t: "т", u: "у", v: "в", w: "у", x: "кс", y: "й", z: "з",
};
const TO_LATIN: Record<string, string> = {
  дж: "j", а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ь: "y", ю: "yu", я: "ya", ы: "y", э: "e",
};
const anyOf = (table: Record<string, string>) => new RegExp(Object.keys(table).sort((a, b) => b.length - a.length).join("|"), "g");
const LATIN_LETTERS = anyOf(TO_CYRILLIC);
const CYRILLIC_LETTERS = anyOf(TO_LATIN);

/** A name, in small letters, written in the other alphabet: "luna" is "луна", "мила" is "mila". The speech service does the same (other_alphabet). */
export function otherAlphabet(name: string): string {
  if (/[Ѐ-ӿ]/.test(name)) return name.replace(CYRILLIC_LETTERS, (letters) => TO_LATIN[letters]!);
  return name.replace(/([a-df-np-z])\1/g, "$1").replace(/c(?=[eiy])/g, "s").replace(/ia(?![a-z])/g, "iya").replace(/(?<![aeiou])y(?![aeiou])/g, "i").replace(LATIN_LETTERS, (letters) => TO_CYRILLIC[letters]!);
}

/** A name as a voice of the language can read it: "Catalina" is "Каталина" in a Bulgarian sentence. */
export function nameIn(name: string, lang: Lang): string {
  if (/[Ѐ-ӿ]/.test(name) === (lang === "bg") || !/\p{L}/u.test(name)) return name;
  return otherAlphabet(name.toLowerCase()).replace(/(?<![\p{L}'])\p{L}/gu, (letter) => letter.toUpperCase());
}

/**
 * What she answers to, from the settings: her name and every wake word, each as written, in the
 * other alphabet and, for the names she is known to be misheard by, those spellings too.
 */
export function namesOf(voice: Pick<VoiceConfig, "name" | "wake_word">): string[] {
  const out: string[] = [];
  for (const entry of [voice.name, ...voice.wake_word.split(/[,;]/)]) {
    let words = wordsOf(entry);
    while (words.length > 1 && GREETINGS.includes(words[0]!)) words = words.slice(1);
    if (!words.length) continue;
    const forms = [words.join(" "), words.join("")];
    const all = [...forms, ...forms.map(otherAlphabet)];
    out.push(...all, ...KNOWN_NAMES.filter((known) => all.some((form) => known.includes(form))).flat());
  }
  return [...new Set(out)];
}

/** The name without settings to ask: the default one. */
const NAMES = namesOf({ name: "Catalina", wake_word: "catalina" });

/** The text without her name at its start, and without a greeting before that: "Hey Catalina, remind me …". */
export function afterName(text: string, names = NAMES): string {
  const forms = [...names].sort((a, b) => b.length - a.length).map((name) => name.split(" ").map((word) => word.replace(/[^\p{L}\p{N}]/gu, "\\$&")).join("[\\s-]+"));
  return text.trim().replace(new RegExp(`^(?:(?:${GREETINGS.join("|")})[\\s,]+)?(?:${forms.join("|")})(?![\\p{L}\\p{N}])[\\s,.!:]*`, "iu"), "");
}

/** What Jarvis.busy() says when there is no service to speak through; her name comes before it. */
const NOT_RUNNING = " is not running";
export const notRunning = (name: string): string => name + NOT_RUNNING;
export const isNotRunning = (busy: string | undefined): boolean => busy?.endsWith(NOT_RUNNING) === true;

// ---------------------------------------------------------------- stopping

/** Said out of politeness; they change nothing about an answer. */
const POLITE = ["please", "thanks", "thank you", "моля", "моля те", "благодаря", "мерси"];

/** Said while Jarvis speaks, these end it (voice/jarvis_voice.py has the same list). */
const STOP = ["stop", "stop it", "quiet", "be quiet", "enough", "спри", "спри се", "спирай", "стоп", "тихо", "стига", "млъкни"];

/** Nothing but "stop", "спри", "Catalina, quiet please". */
export const isStop = (text: string, names = NAMES): boolean => {
  const said = without(wordsOf(text), [...names, ...POLITE]).join(" ");
  return STOP.includes(said);
};

// ---------------------------------------------------------------- yes and no

// "Da" and "ne": a single Bulgarian word may be taken for English and written in its letters.
const YES = [
  "da", "да", "давай", "добре", "потвърждавам", "потвърди", "разбира се", "със сигурност", "сигурен съм", "сигурна съм", "точно така", "направи го",
  "yes", "yeah", "yep", "yup", "sure", "i'm sure", "of course", "confirm", "confirmed", "do it", "go ahead", "ok", "okay", "please do", "that's right",
];
const NO = ["ne", "не", "недей", "недейте", "отказ", "откажи", "откажи се", "отказвам се", "няма нужда", "остави", "no", "nope", "cancel", "cancel that", "cancel it", "don't", "do not", "never mind", "nevermind", "leave it"];
/** Any of these after a yes takes some of it back, whatever the rest says. */
const DOUBT = new Set([
  ..."no nope not don't dont cancel wait but except only just instead keep unless without later after first hold until if maybe what which why how when".split(" "),
  ..."ne не недей недейте ама но обаче чакай изчакай почакай откажи отказ без освен само по-късно после първо преди докато ако може остави защо кой коя кое кои как кога какво ли".split(" "),
]);
/** Words that point at what was asked about, without naming it. */
const POINTING = new Set("it that this them him the a my to now я го ги това тази този тях на се си ми сега".split(" "));
/**
 * Words that add to what was asked: "yes, also the tests", "да, и тестовете". Whatever follows
 * them, even words of the question, is more than was asked about, so it is no plain yes.
 */
const ADDING = new Set("also too plus and additionally besides another more extra again и също още плюс освен допълнително отново".split(" "));
/** What the user may call each action that is confirmed, besides the question's own words. */
const ACTION_WORDS: Record<string, string[]> = {
  delegate: ["start", "run", "launch", "пусни", "пускай", "започни", "започвай", "стартирай"], message_task: ["send", "tell", "изпрати", "изпращай", "кажи"],
  stop_task: ["stop", "спри", "спирай"], stop_live: ["stop", "спри", "спирай"],
  stop_all: ["stop", "all", "everything", "спри", "спирай", "всичко", "всички"],
  sleep: ["sleep", "заспивай", "приспи", "приспивай"],
  approve: ["allow", "approve", "it", "разреши", "одобри", "позволи"], deny: ["refuse", "deny", "it", "откажи", "забрани"],
  answer: ["answer", "send", "tell", "отговори", "изпрати", "кажи"], resume: ["go", "on", "continue", "resume", "продължи", "продължавай"],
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
export function confirmation(text: string, question = "", action = "", names = NAMES): "yes" | "no" | null {
  // Whisper writes "по-късно" as one word; the pieces are looked at as well as the whole.
  const said = without(wordsOf(text), [...names, ...POLITE]);
  const all = without(wordsOf(text), names);
  if (!all.length) return null;
  const starts = (phrase: string) => phrase.split(" ").every((word, i) => said[i] === word);
  if (NO.some(starts)) return "no";
  // "please do" holds a polite word of its own, so it is looked for before those are taken out.
  if (YES.includes(all.join(" "))) return "yes";
  if (!dropLeading(said, YES).dropped) return null;
  const rest = without(dropLeading(all, [...YES, ...POLITE]).rest, POLITE);
  if (!rest.length) return "yes";
  if (!without(rest, NO).length) return "no"; // "yes, cancel": the last word counts
  if (rest.some((word) => DOUBT.has(word) || ADDING.has(word)) || /по[\s-]?късно/i.test(text) || / as well$/.test(` ${rest.join(" ")}`)) return null;
  const asked = wordsOf(question);
  // Bulgarian asks with "Да спра ли …?", so Jarvis hearing itself would sound like a yes.
  if (` ${asked.join(" ")} `.includes(` ${said.join(" ")} `)) return null;
  const known = [...asked, ...(ACTION_WORDS[action] ?? [])];
  return rest.every((word) => POINTING.has(word) || known.some((other) => sameStem(word, other))) ? "yes" : null;
}

/**
 * A yes with something added to it ("yes, also the tests", "да, и тестовете"), which
 * `confirmation` takes for no yes. It is not let lapse into a new command either, where the brain
 * could make of it something else to do than was asked: the question is asked again, for a plain
 * yes or a no. A yes that takes something back ("yes, but not now") is a new command, as before.
 */
export function moreThanYes(text: string, question = "", action = "", names = NAMES): boolean {
  if (confirmation(text, question, action, names) !== null) return false;
  const said = without(wordsOf(text), [...names, ...POLITE]);
  if (!dropLeading(said, YES).dropped) return false;
  const rest = without(dropLeading(without(wordsOf(text), names), [...YES, ...POLITE]).rest, POLITE);
  if (rest.some((word) => DOUBT.has(word)) || /по[\s-]?късно/i.test(text)) return false;
  return rest.some((word) => ADDING.has(word)) || / as well$/.test(` ${rest.join(" ")}`);
}

// ---------------------------------------------------------------- commands that need no brain

/** What Jarvis can answer by itself, at once. */
export type InstantKind = "time" | "mute" | "unmute" | "running" | "needs_me" | "stop_all" | "sleep";

const NOW = "( now| right now| at the moment| currently)?";
const SEGA = "( сега| в момента| момента)?";
// Matched against the whole of what was said, without the name and politeness: "stop everything" is
// here, "stop everything in the storefront" is the brain's to understand.
const INSTANT: [InstantKind, RegExp][] = ([
  ["time", [`(what time is it|what's the time|what is the time|tell me the time)${NOW}`, `(колко е часът|колко е часа|колко часът е|колко часа е|кое време е|кажи колко е часът)${SEGA}`]],
  ["mute", ["mute|mute yourself|stop listening", "заглуши се|спри да слушаш|спри да ме слушаш|не слушай|изключи микрофона"]],
  ["unmute", ["unmute|unmute yourself|start listening", "започни да слушаш|включи микрофона"]],
  ["running", [`(what's|what is|which tasks are|which agents are|what tasks are) (running|working)${NOW}|is anything running${NOW}`, `(какво|какво се|кои задачи|кои агенти|коя задача) (работи|работят|върви|изпълнява|изпълняват)${SEGA}|(работи ли|върви ли) нещо${SEGA}`]],
  ["needs_me", [`(what needs me|what needs my (attention|approval|answer)|what is waiting for me|what's waiting for me|does anything need (me|my attention|my approval)|is anything waiting for me)${NOW}`, `(какво ме чака|какво чака мен|какво чака за мен|какво чака (моето )?одобрение|какво иска (моето )?одобрение|има ли нещо за одобрение|(нещо )?чака ли ме нещо|нещо чака ли ме|трябвам ли някъде)${SEGA}`]],
  ["stop_all", ["stop (everything|all|all tasks|all the tasks|every task)", "(спри|спирай) (всичко|всички|всички задачи|всичките задачи)"]],
  ["sleep", ["(go to )?sleep|put (the|my) (computer|pc|laptop) to sleep", "приспи (компютъра|лаптопа)|заспивай|заспи"]],
] as [InstantKind, string[]][]).map(([kind, forms]) => [kind, new RegExp(`^(?:${forms.join("|")})$`, "u")]);

/** The command that is the whole of what was said, or undefined: then it is the brain's. */
export function instant(text: string, names = NAMES): InstantKind | undefined {
  const said = without(wordsOf(text.replace(/’/g, "'")), [...names, ...POLITE]).join(" ").replace(/^(can you|could you|hey|ok|okay|хей|ей|а|и|би ли) /u, "");
  return INSTANT.find(([, form]) => form.test(said))?.[0];
}

const ACTIVE = ["queued", "scheduled", "running", "needs_approval", "paused"];
const joined = (names: string[], lang: Lang) => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} ${lang === "bg" ? "и" : "and"} ${names.at(-1)}`);
/** At most three names, and how many more there are: a list is hard to follow by ear. */
function spokenList(titles: string[], lang: Lang): string {
  const names = titles.slice(0, 3).map((title) => plain(title));
  const more = titles.length - names.length;
  if (more > 0) names.push(lang === "bg" ? `още ${more}` : `${more} more`);
  return joined(names, lang);
}

export const activeTasks = (state: any): any[] => (Array.isArray(state?.tasks) ? state.tasks : []).filter((task: any) => ACTIVE.includes(task.status));
const outside = (state: any, which: string): any[] => (Array.isArray(state?.live) ? state.live : []).filter((agent: any) => !agent.taskId && agent.kind !== "subagent" && agent.state === which);

/** What waits for the user, in one sentence, from the same state the brain is told of. Empty when the state could not be read. */
export function waitingSentence(state: any, lang: Lang, formal = false): string {
  if (!Array.isArray(state?.tasks)) return "";
  const waiting = [
    ...activeTasks(state).filter((task) => task.status === "needs_approval").map((task) => String(task.title)),
    ...(Array.isArray(state.asks) ? state.asks : []).map((ask: any) => String(ask?.question ?? "")),
    ...outside(state, "waiting").map((agent) => String(agent.title)),
  ].filter(Boolean);
  // The sentence ends once, whatever a question ends with.
  const list = spokenList(waiting.map((title) => plain(title).replace(/[.!?…]+$/, "")), lang);
  if (lang === "bg") {
    const you = formal ? "Ви" : "те";
    return !waiting.length ? `Нищо не ${you} чака.` : waiting.length === 1 ? `Едно нещо ${you} чака: ${list}.` : `${waiting.length} неща ${you} чакат: ${list}.`;
  }
  return !waiting.length ? "Nothing is waiting for you." : waiting.length === 1 ? `One thing is waiting for you: ${list}.` : `${waiting.length} things are waiting for you: ${list}.`;
}

/** "Good morning, Ivan." for the hour it is. */
export function greeting(lang: Lang, hour: number, callMe = ""): string {
  const part = hour >= 5 && hour < 12 ? 0 : hour >= 12 && hour < 18 ? 1 : 2;
  const words = lang === "bg" ? ["Добро утро", "Добър ден", "Добър вечер"][part] : ["Good morning", "Good afternoon", "Good evening"][part];
  return `${words}${callMe ? `, ${nameIn(callMe, lang)}` : ""}.`;
}

/** What Jarvis says to an instant question, from Switchyard's state. */
export function instantAnswer(kind: "time" | "running" | "needs_me", lang: Lang, state: any, now = new Date(), formal = false): string {
  const bg = lang === "bg";
  if (kind === "time") {
    const time = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }).replace(/^0/, "");
    return bg ? `Часът е ${time}.` : `It's ${time}.`;
  }
  const approvals = activeTasks(state).filter((task) => task.status === "needs_approval").map((task) => String(task.title));
  if (kind === "needs_me") {
    const waiting = outside(state, "waiting").map((agent) => String(agent.title));
    if (!approvals.length && !waiting.length) return bg ? `Нищо не ${formal ? "Ви" : "те"} чака.` : "Nothing needs you.";
    const parts: string[] = [];
    if (approvals.length) parts.push(bg ? `${approvals.length === 1 ? "Одобрение чака" : "Одобрение чакат"} ${spokenList(approvals, lang)}.` : `Waiting for your approval: ${spokenList(approvals, lang)}.`);
    if (waiting.length) parts.push(bg ? `${waiting.length === 1 ? "Отговор чака" : "Отговор чакат"} ${spokenList(waiting, lang)}.` : `Waiting for your answer: ${spokenList(waiting, lang)}.`);
    return parts.join(" ");
  }
  const running = [...activeTasks(state).filter((task) => task.status === "running"), ...outside(state, "working")].map((one) => String(one.title));
  const said = !running.length ? (bg ? "Нищо не работи в момента." : "Nothing is running.")
    : running.length === 1 ? (bg ? `Работи едно: ${spokenList(running, lang)}.` : `One is running: ${spokenList(running, lang)}.`)
    : bg ? `Работят ${running.length}: ${spokenList(running, lang)}.` : `${running.length} are running: ${spokenList(running, lang)}.`;
  if (!approvals.length) return said;
  return `${said} ${bg ? (approvals.length === 1 ? "Едно чака одобрение." : `${approvals.length} чакат одобрение.`) : approvals.length === 1 ? "One needs your approval." : `${approvals.length} need your approval.`}`;
}

// ---------------------------------------------------------------- what speech recognition gets wrong

// Mistakes seen again and again, each only where it cannot be meant: "cloud" alone may well be a cloud.
const MISHEARD: [RegExp, string][] = [
  [/(?<![\p{L}\p{N}])(?:switch[\s-]yards?|switch guard|su?witchyard|суич[\s-]?[яй]а?рд|суитч?[\s-]?[яй]а?рд|свич[\s-]?[яй]а?рд)(?![\p{L}\p{N}])/giu, "Switchyard"],
  [/(?<![\p{L}\p{N}])(?:cloud|clod|claud|clawed|клауд|клоуд|клод) (?:code|код)(?![\p{L}\p{N}])/giu, "Claude Code"],
  [/(?<=(?<![\p{L}\p{N}])(?:ask|tell|have|let|кажи на|питай|накарай) )(?:cloud|clod|claud|clawed|клауд|клоуд)(?![\p{L}\p{N}])/giu, "Claude"],
  [/(?<=(?<![\p{L}\p{N}])(?:ask|tell|have|let|кажи на|питай|накарай) )(?:codecs|codex's|kodak|кодак|кодексът)(?![\p{L}\p{N}])/giu, "Codex"],
  [/(?<![\p{L}\p{N}])(?:code x|kodex|codeks)(?![\p{L}\p{N}])/giu, "Codex"],
  // Bulgarian "Клод" comes out of speech recognition as "Код" ("code"). After "tell", "ask" and the like it can only be the agent.
  [/(?<=(?<![\p{L}\p{N}])(?:кажи на|питай|накарай|пусни|нека) )(?:код|кода|клод)(?![\p{L}\p{N}])/giu, "Claude"],
  [/(?<=(?<![\p{L}\p{N}])(?:ask|tell|кажи на|питай|накарай) )(?:the cursor|curser|курсор|курсора|кърсър)(?![\p{L}\p{N}])/giu, "Cursor"],
];

/** Puts right what was misheard: the table above, and project names heard as separate words ("store front"). */
export function corrected(text: string, projects: string[] = []): string {
  let out = MISHEARD.reduce((said, [wrong, right]) => said.replace(wrong, right), text);
  for (const name of projects) {
    // Letter for letter the project's name, only cut into pieces differently.
    const letters = name.toLowerCase().match(/[\p{L}\p{N}]/gu) ?? [];
    if (letters.length < 6) continue;
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${letters.join("[\\s._-]?")}(?![\\p{L}\\p{N}])`, "giu"), () => name);
  }
  return out;
}

/** What the speech service is told to expect: her own name, the agents, then the projects, each once. */
export const expectedNames = (projects: string[], name = "Catalina"): string[] => [...new Set(["Switchyard", name, "Claude", "Codex", "Cursor", ...projects.map((name) => name.trim()).filter((name) => name.length > 2 && name.length <= 60)])].slice(0, 30);

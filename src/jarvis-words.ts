// What is understood of the user's words without asking the brain (src/jarvis.ts uses it all).
//
// Whatever is decided here is decided on the whole of what was said, never on its first words:
// "yes" and "yes, but not that one" begin the same way and mean opposite things.
export type Lang = "bg" | "en";

/** The words of a text, lower-cased and without punctuation. */
export const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/** A name or title as it may be shown to the brain or read aloud: one line, no quotes, not long. */
export function plain(text: unknown, max = 80): string {
  const line = String(text ?? "").replace(/[\u0000-\u001f\u007f"`<>{}]/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/**
 * An agent's written answer as something to say: no code, addresses, tables or Markdown marks,
 * and no more than a few whole sentences. Empty when nothing sayable is left.
 */
export function speakable(text: unknown, max = 400): string {
  const said = String(text ?? "")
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
const POINTING = new Set("it that this them him the a my to and now я го ги това тази този тях на и се си ми сега".split(" "));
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
export function confirmation(text: string, question = "", action = ""): "yes" | "no" | null {
  // Whisper writes "по-късно" as one word; the pieces are looked at as well as the whole.
  const said = without(wordsOf(text), [...NAMES, ...POLITE]);
  const all = without(wordsOf(text), NAMES);
  if (!all.length) return null;
  const starts = (phrase: string) => phrase.split(" ").every((word, i) => said[i] === word);
  if (NO.some(starts)) return "no";
  // "please do" holds a polite word of its own, so it is looked for before those are taken out.
  if (YES.includes(all.join(" "))) return "yes";
  if (!dropLeading(said, YES).dropped) return null;
  const rest = without(dropLeading(all, [...YES, ...POLITE]).rest, POLITE);
  if (!rest.length) return "yes";
  if (!without(rest, NO).length) return "no"; // "yes, cancel": the last word counts
  if (rest.some((word) => DOUBT.has(word)) || /по[\s-]?късно/i.test(text)) return null;
  const asked = wordsOf(question);
  // Bulgarian asks with "Да спра ли …?", so Jarvis hearing itself would sound like a yes.
  if (` ${asked.join(" ")} `.includes(` ${said.join(" ")} `)) return null;
  const known = [...asked, ...(ACTION_WORDS[action] ?? [])];
  return rest.every((word) => POINTING.has(word) || known.some((other) => sameStem(word, other))) ? "yes" : null;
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
export function instant(text: string): InstantKind | undefined {
  const said = without(wordsOf(text.replace(/’/g, "'")), [...NAMES, ...POLITE]).join(" ").replace(/^(can you|could you|hey|ok|okay|хей|ей|а|и|би ли) /u, "");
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

/** What Jarvis says to an instant question, from Switchyard's state. */
export function instantAnswer(kind: "time" | "running" | "needs_me", lang: Lang, state: any, now = new Date()): string {
  const bg = lang === "bg";
  if (kind === "time") {
    const time = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }).replace(/^0/, "");
    return bg ? `Часът е ${time}.` : `It's ${time}.`;
  }
  const approvals = activeTasks(state).filter((task) => task.status === "needs_approval").map((task) => String(task.title));
  if (kind === "needs_me") {
    const waiting = outside(state, "waiting").map((agent) => String(agent.title));
    if (!approvals.length && !waiting.length) return bg ? "Нищо не те чака." : "Nothing needs you.";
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

/** What the speech service is told to expect: the agents, then the projects, each once. */
export const expectedNames = (projects: string[]): string[] => [...new Set(["Switchyard", "Claude", "Codex", "Cursor", ...projects.map((name) => name.trim()).filter((name) => name.length > 2 && name.length <= 60)])].slice(0, 30);

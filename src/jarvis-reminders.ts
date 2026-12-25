// Jarvis speaking up by itself: reminders the user asked for, and news of the agents' work.
// Both are off until the user turns them on (Settings, her section).
//
// Schedules (src/schedules.ts) start tasks; a reminder starts nothing, it is only said, so it has a
// small list of its own. Speaking goes the way an agent's words do (Jarvis.agentSpeak): it waits
// while the user is giving a command, and what is said after it is not taken for one.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { HOME, type VoiceConfig } from "./config";
import { afterName, isNotRunning, plain, type Lang } from "./jarvis-words";
import { readJson, writeJson } from "./store";

export const REMINDERS_PATH = join(HOME, "jarvis-reminders.json");
/** A reminder this late is shown, not read out: whatever it was for is over. */
export const TOO_LATE_MS = 10 * 60_000;
/** News that could not be told within this time is not news any more. */
const STALE_NEWS_MS = 2 * 60_000;
const MAX_REMINDERS = 100;

export interface Reminder {
  id: string;
  text: string;
  /** When it is said. */
  at: number;
  lang: Lang;
}

export class Reminders {
  private items: Reminder[];

  constructor(private readonly path = REMINDERS_PATH, private readonly now: () => number = Date.now) {
    const stored = readJson<Reminder[]>(path, []);
    this.items = (Array.isArray(stored) ? stored : []).filter((one) => typeof one?.id === "string" && typeof one.text === "string" && Number.isFinite(one.at));
  }

  list(): Reminder[] {
    return this.items;
  }

  add(text: string, at: number, lang: Lang): Reminder {
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean) throw new Error("Say what to remind you of.");
    if (clean.length > 300) throw new Error("That reminder is too long: at most 300 characters.");
    if (!Number.isFinite(at)) throw new Error("Say when to remind you.");
    if (at <= this.now()) throw new Error("That time has passed.");
    if (at > this.now() + 366 * 86_400_000) throw new Error("A reminder can be at most a year ahead.");
    if (this.items.length >= MAX_REMINDERS) throw new Error(`There are already ${MAX_REMINDERS} reminders.`);
    const made = { id: randomBytes(5).toString("hex"), text: clean, at, lang };
    this.save([...this.items, made].sort((a, b) => a.at - b.at));
    return made;
  }

  cancel(id: string): boolean {
    const left = this.items.filter((one) => one.id !== id);
    if (left.length === this.items.length) return false;
    this.save(left);
    return true;
  }

  due(): Reminder[] {
    return this.items.filter((one) => one.at <= this.now());
  }

  private save(items: Reminder[]): void {
    writeJson(this.path, items, { pretty: true });
    this.items = items;
  }
}

// ---------------------------------------------------------------- when

const NUMBERS: Record<string, number> = {
  one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40,
  един: 1, една: 1, едно: 1, два: 2, две: 2, три: 3, четири: 4, пет: 5, шест: 6, седем: 7, осем: 8, девет: 9, десет: 10, единайсет: 11, единадесет: 11, дванайсет: 12, дванадесет: 12, петнайсет: 15, петнадесет: 15, двайсет: 20, двадесет: 20, трийсет: 30, тридесет: 30, четирийсет: 40, четиридесет: 40,
};
const NUMBER = `\\d{1,3}|${Object.keys(NUMBERS).join("|")}`;
const HOUR = `(\\d{1,2})(?:[:.](\\d{2}))?|(${Object.keys(NUMBERS).filter((word) => NUMBERS[word]! <= 12 && word.length > 2).join("|")})`;
const number = (text: string) => NUMBERS[text] ?? Number(text);
const END = "(?![\\p{L}\\p{N}])";

const AFTER = [
  new RegExp(`(?<![\\p{L}\\p{N}])in (half an hour|(${NUMBER}) (second|minute|hour)s?)${END}`, "iu"),
  new RegExp(`(?<![\\p{L}\\p{N}])след (половин час|час|(${NUMBER}) (секунд|минут|час)\\p{L}*)${END}`, "iu"),
];
const DAY_WORDS = "today|tonight|tomorrow(?: morning| evening| afternoon)?|this evening|this afternoon|днес|довечера|утре(?: сутринта| вечерта| следобед)?";
const PART_WORDS = "am|a\\.m\\.?|pm|p\\.m\\.?|in the morning|in the afternoon|in the evening|at night|сутринта|следобед|вечерта|през нощта";
const AT = new RegExp(`(?<![\\p{L}\\p{N}])(?:(${DAY_WORDS}),? )?(?:at|в|във) (?:${HOUR})(?: o'clock| часа?)?(?: ?(${PART_WORDS})(?![\\p{L}\\p{N}]))?(?:,? (${DAY_WORDS}))?${END}`, "iu");

export interface WhenAndWhat {
  at: number;
  text: string;
}

/**
 * "Remind me at 7 to call Ivan", "напомни ми след 10 минути да проверя билда". Undefined when it is
 * no reminder, or one this does not understand; the brain is asked then. "At 7" is the next seven
 * o'clock there is, morning or evening, and Jarvis says which one it took.
 */
export function reminderIn(text: string, now: number, names?: string[]): WhenAndWhat | undefined {
  const said = afterName(text, names).replace(/[\s.!?]+$/u, "").replace(/’/g, "'");
  const asked = said.match(/^(?:please |моля те,? )?(?:remind me|set a reminder|напомни ми|подсети ме)[\s,:]+(.+)$/iu)?.[1];
  if (!asked) return undefined;
  let at: number | undefined;
  let found: RegExpMatchArray | null = null;
  for (const form of AFTER) {
    found = asked.match(form);
    if (!found) continue;
    const unit = found[3]?.toLowerCase();
    if (!found[2]) at = now + (/половин|half/i.test(found[1]!) ? 30 : 60) * 60_000;
    else at = now + number(found[2].toLowerCase()) * (/^(?:second|секунд)/.test(unit!) ? 1000 : /^(?:minute|минут)/.test(unit!) ? 60_000 : 3_600_000);
    break;
  }
  if (!found) {
    found = asked.match(AT);
    if (!found) return undefined;
    at = clockTime(found, now);
  }
  if (at === undefined) return undefined;
  const rest = (asked.slice(0, found.index!) + " " + asked.slice(found.index! + found[0].length)).replace(/\s+/g, " ").replace(/^[\s,]+|[\s,]+$/g, "");
  const what = rest.replace(/^(?:to|that|about|of|да|че|за)\s+/iu, "").trim();
  // Another time left in it ("at 7 on Monday") was not understood; half right would be wrong.
  if (!what || /(?<![\p{L}])(?:mon|tues|wednes|thurs|fri|satur|sun)day|next week|понеделник|вторник|сряда|четвъртък|петък|събота|неделя|другата седмица|вдругиден(?![\p{L}])/iu.test(rest)) return undefined;
  return { at, text: what };
}

function clockTime(found: RegExpMatchArray, now: number): number | undefined {
  const [, dayBefore, digits, minutes, word, part, dayAfter] = found;
  const day = `${dayBefore ?? dayAfter ?? ""}`.toLowerCase();
  const when = `${day} ${part ?? ""}`.toLowerCase();
  let hour = word ? NUMBERS[word.toLowerCase()]! : Number(digits);
  const minute = Number(minutes ?? 0);
  if (hour > 23 || minute > 59) return undefined;
  const late = /pm|p\.m|afternoon|evening|night|tonight|следобед|вечер|нощ/.test(when);
  const early = /am\b|a\.m|morning|сутрин/.test(when);
  if (late && hour < 12) hour += 12;
  if (early && hour === 12) hour = 0;
  // An hour up to twelve, said without more, may be either half of the day.
  const either = !late && !early && hour >= 1 && hour <= 12 && !/^0/.test(digits ?? "");
  const date = new Date(now);
  const set = (h: number, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, h, minute).getTime();
  if (/tomorrow|утре/.test(day)) return set(hour, 1);
  const today = (either ? [hour % 12, (hour % 12) + 12] : [hour]).map((h) => set(h, 0)).filter((time) => time > now);
  if (today.length) return Math.min(...today);
  // "Today at 7" when both have passed is a mistake, not tomorrow.
  if (/today|tonight|this|днес|довечера/.test(day)) return undefined;
  return set(either ? hour % 12 : hour, 1);
}

/** "19:00", "tomorrow at 7:00": how Jarvis repeats a time, so a misunderstanding is heard at once. */
export function spokenTime(at: number, now: number, lang: Lang): string {
  const time = new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }).replace(/^0(?=\d)/, "");
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  const on = days === 0 ? "" : days === 1 ? (lang === "bg" ? "утре " : "tomorrow ") : `${new Date(at).toLocaleDateString(lang === "bg" ? "bg-BG" : "en-GB", { weekday: "long", day: "numeric", month: "long" })} `;
  return lang === "bg" ? `${on}в ${time}` : `${on}at ${time}`;
}

/** Whether `now` is within the hours nothing is announced in; they may go past midnight. */
export function quietNow(from: string | undefined, to: string | undefined, now: Date): boolean {
  const minutes = (time: string | undefined) => (/^\d{2}:\d{2}$/.test(time ?? "") ? Number(time!.slice(0, 2)) * 60 + Number(time!.slice(3)) : undefined);
  const start = minutes(from);
  const end = minutes(to);
  if (start === undefined || end === undefined || start === end) return false;
  const at = now.getHours() * 60 + now.getMinutes();
  return start < end ? at >= start && at < end : at >= start || at < end;
}

// ---------------------------------------------------------------- saying it

export interface News {
  /** `question`: an agent put a question to the user; `title` is the question. */
  kind: "done" | "failed" | "approval" | "question";
  title: string;
  taskId?: string;
  /** For an approval that waits as a request to use a tool, and for a question: its id (src/toolbox/misc.ts, Ask). */
  askId?: string;
  /** The user started it by a spoken command: its news answers what they said. */
  own?: boolean;
  /** For such a task: what the agent answered at the end, ready to be said (speakable). */
  detail?: string;
  /** Who did the work ("Claude"): its words are said as its own, never as hers. */
  agent?: string;
  /** Whether it is still so when its turn comes: an approval may have been given meanwhile. */
  still?: () => boolean;
}

export interface SpokesmanDeps {
  config(): VoiceConfig;
  reminders(): Reminders;
  /** Why Jarvis cannot speak now, or undefined. */
  busy(): string | undefined;
  speak(text: string, lang: Lang): Promise<unknown>;
  /** Shown on the screen; a reminder always is, heard or not. */
  show(title: string, body: string): void;
  /** The language news is told in. */
  lang(): Lang;
  /** The user spoke to Jarvis a short while ago, so they are there to hear. */
  recent?: () => boolean;
  /** Asks whether a request may go ahead (voice.approve): a task's, or one to use a tool. False when it did not ask. */
  offer?: (what: { taskId?: string; askId?: string }) => Promise<boolean>;
  /** Reads an agent's question out and listens for the answer. False when it did not. */
  question?: (askId: string) => Promise<boolean>;
  now?: () => number;
}

/** Says reminders when they are due and news when there is some, one thing at a time. */
export class Spokesman {
  private news: { at: number; one: News }[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private speaking = false;
  private readonly now: () => number;

  constructor(private readonly deps: SpokesmanDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), 5000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Whether a piece of news is said. News of other work only when the user wants news, and not in
   * the quiet hours. News of work they started by voice always, as the answer to what they said;
   * in the quiet hours only while they are still there, having spoken a short while ago.
   */
  private may(one: News, config: VoiceConfig): boolean {
    if (!config.enabled) return false;
    const quiet = quietNow(config.quiet_from, config.quiet_to, new Date(this.now()));
    if (one.own) return !quiet || (this.deps.recent?.() ?? false);
    return config.announce === true && !quiet;
  }

  /** Something happened to a task. */
  tell(one: News): void {
    if (!this.may(one, this.deps.config())) return;
    this.news = [...this.news, { at: this.now(), one }].slice(-20);
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.speaking) return;
    this.speaking = true;
    try {
      const config = this.deps.config();
      if (config.reminders) await this.remind();
      await this.tellNews(config);
    } catch {
      // stopped by the user, or the service went away; it was shown as well
    } finally {
      this.speaking = false;
    }
  }

  private async remind(): Promise<void> {
    const reminders = this.deps.reminders();
    for (const one of reminders.due()) {
      const late = this.now() - one.at > TOO_LATE_MS;
      const busy = this.deps.busy();
      // While Jarvis is talking with the user it waits for the next look, a few seconds away.
      if (!late && busy && !isNotRunning(busy)) return;
      // Off the list first: said twice is worse than said once and cut off.
      reminders.cancel(one.id);
      const bg = one.lang === "bg";
      this.deps.show(late ? (bg ? "Пропуснато напомняне" : "Missed reminder") : bg ? "Напомняне" : "Reminder", late ? `${one.text} (${spokenTime(one.at, this.now(), one.lang)})` : one.text);
      if (!late && !busy) await this.deps.speak(`${bg ? "Напомняне" : "Reminder"}: ${one.text}.`, one.lang);
    }
  }

  private async tellNews(config: VoiceConfig): Promise<void> {
    this.news = this.news.filter(({ at, one }) => this.now() - at < STALE_NEWS_MS && (one.still?.() ?? true) && this.may(one, config));
    if (!this.news.length) return;
    if (this.deps.busy()) return;
    const all = this.news.map(({ one }) => one);
    this.news = [];
    const lang = this.deps.lang();
    // One request, and Jarvis may answer such: it asks about it, last, so that the yes can follow.
    const requests = all.filter((one) => one.kind === "approval");
    const asked = config.approve && this.deps.offer && requests.length === 1 && (requests[0]!.taskId || requests[0]!.askId) ? requests[0]! : undefined;
    // One question, and nothing else to ask about: it is read out whole, and the answer listened for.
    const questions = all.filter((one) => one.kind === "question");
    const put = !asked && this.deps.question && questions.length === 1 && questions[0]!.askId ? questions[0]! : undefined;
    const told = all.filter((one) => one !== asked && one !== put);
    if (told.length) await this.deps.speak(newsText(told, lang), lang);
    // A request to use a tool is named by its own id; the task's id is for what the task itself waits on.
    if (asked && !(await this.deps.offer!(asked.askId ? { askId: asked.askId } : { taskId: asked.taskId }))) await this.deps.speak(newsText([asked], lang), lang);
    if (put && !(await this.deps.question!(put.askId!))) await this.deps.speak(newsText([put], lang), lang);
  }
}

/** One thing by its title, several by their number: nobody wants five titles read out. */
export function newsText(news: News[], lang: Lang): string {
  const bg = lang === "bg";
  const say = (kind: News["kind"], one: (title: string) => string, many: (count: number) => string) => {
    const of = news.filter((item) => item.kind === kind);
    if (of.length !== 1) return of.length ? many(of.length) : "";
    // The one task the user asked for by voice comes back with its answer, not only with its name.
    // In her voice, but the agent's words: said as the agent's, so they are not taken for hers.
    const who = plain(of[0]!.agent, 30) || (bg ? "Агентът" : "The agent");
    return [one(plain(of[0]!.title, 100)), of[0]!.own && of[0]!.detail ? `${who} ${bg ? "казва" : "says"}: ${of[0]!.detail}` : ""].filter(Boolean).join(" ");
  };
  return [
    say("approval", (title) => (bg ? `Чака одобрение: ${title}.` : `Needs your approval: ${title}.`), (n) => (bg ? `${n} задачи чакат одобрение.` : `${n} tasks need your approval.`)),
    say("question", (title) => (bg ? `Агент пита: ${title}` : `An agent asks: ${title}`), (n) => (bg ? `${n} въпроса от агенти чакат отговор.` : `${n} questions from agents wait for your answer.`)),
    say("failed", (title) => (bg ? `Не успя: ${title}.` : `Failed: ${title}.`), (n) => (bg ? `${n} задачи не успяха.` : `${n} tasks failed.`)),
    say("done", (title) => (bg ? `Готово: ${title}.` : `Finished: ${title}.`), (n) => (bg ? `${n} задачи са готови.` : `${n} tasks finished.`)),
  ].filter(Boolean).join(" ");
}

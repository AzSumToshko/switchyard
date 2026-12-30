// The voice assistant for a paired phone: one sentence typed on the phone, done on the computer.
//
// A phone's command is the assistant's ordinary typed command (Jarvis.command, quiet), with three
// things added here, because whoever holds a paired phone must not gain anything through her:
//
// 1. It is always silent. Nothing is said aloud on the computer because a phone asked, and
//    nothing that would be said later (a reminder) can be set from a phone.
// 2. It can do only what the phone's own routes can do (src/remote.ts): start work in a project
//    the phone may use, write to a task, pause, resume or stop one, answer what an agent asks,
//    stop everything, put the computer to sleep. The assistant acts through the daemon's API;
//    while a phone's command is in hand every call she makes is checked against that list
//    (`refuses`), whatever her brain decided, and an answer she gives is held to the rules of the
//    phone's own answers (allowed once, and only what the phone shows whole). What she does
//    without the API (her microphone, what she remembers, her reminders) is turned away before
//    she is asked.
// 3. A phone sees only what was typed on it and what she answered to that: never what was said
//    to her at the computer or typed on another paired phone, and it can say yes only to a
//    question its own command raised.
//
// Her own rules stay as they are: stopping, sleeping and answering a permission request need a
// yes first, and so does starting work unless voice.confirm_tasks is off. What she is asked to
// show is offered on the phone, and does not move the window on the computer (`forDesktop`).
import { AsyncLocalStorage } from "node:async_hooks";
import type { Card, CardContent } from "./jarvis-display";
import { memoryRequest } from "./jarvis-memory";
import { reminderIn } from "./jarvis-reminders";
import { confirmation, instant, type Lang } from "./jarvis-words";

/**
 * The header her calls to the daemon carry while a phone's command is in hand (PhoneVoice.callHeaders).
 * Her calls show the owner's proof, so the daemon takes them as the app's; with this header a turn
 * she asks for in a task does not lift what was set aside for a program's turn (Hub.inAppTurn),
 * as the phone's own routes do not. It can only hold a call back, so it needs no proof of its own.
 */
export const FOR_PHONE_HEADER = "x-switchyard-for-phone";

/** Whether a call to the daemon was made for a phone's command (FOR_PHONE_HEADER). */
export function forPhone(headers: Headers): boolean {
  return headers.get(FOR_PHONE_HEADER) === "1";
}

/**
 * Whether a turn asked for in a task is the user's in the app, so it takes back a turn set aside for
 * a program (Hub.inAppTurn): it is from the app (`from` is unset), and not her call for a phone.
 */
export function continuesInApp(from: string | undefined, headers: Headers): boolean {
  return !from && !forPhone(headers);
}

/** What of the assistant this file uses (src/jarvis.ts, class Jarvis). */
export interface PhoneVoiceJarvis {
  muted: boolean;
  status(): {
    name: string;
    enabled: boolean;
    /** "thinking" while a command, from anywhere, is in hand. */
    state: string;
    show: { at: number; target: string } | null;
    recent: { at: number; heard: string; reply: string; action: string | null; outcome: string | null; card?: number | null }[];
    pending: { question: string; action: string; expiresAt: number; origin?: string } | null;
  };
  command(text: string, lang?: Lang, quiet?: boolean): Promise<void>;
  confirm(yes: boolean): Promise<void>;
  setMuted(muted: boolean): boolean;
  /** The cards she made; one made for a phone's command is never on the computer's display. */
  readonly display?: { get(id: number | undefined): Card | undefined };
}

export interface PhoneVoiceDeps {
  /** Asked for each time: the assistant is made after the phone's server. */
  jarvis: () => PhoneVoiceJarvis;
  /** Whether a phone may start work in this folder: the check the phone's own "new task" goes through. */
  mayWorkIn: (cwd: string) => boolean;
  /**
   * Why her answer to a request or a question is not one the phone may give (allowing for longer
   * than once, or allowing what the phone cannot show whole), or undefined when it is: the check the
   * phone's own answers go through (Remote.voiceAnswerRefusal).
   */
  answers: (route: string, body: unknown) => string | undefined;
  now?: () => number;
}

/** One thing typed on a phone and what she said to it. */
export interface PhoneExchange {
  id: number;
  /** The paired phone it was typed on (its id in the list of phones); kept here, never sent. */
  phone?: string;
  at: number;
  text: string;
  /** thinking: no answer yet. asked: she wants a yes first. refused: not something a phone may ask for. */
  state: "thinking" | "answered" | "asked" | "refused" | "failed";
  reply?: string;
  action?: string;
  /** What she was asked to show, when the phone has a page for it: "task:<id>", or the name of one. */
  show?: string;
  /** What she shows beside her answer: on the computer this would be on her display. */
  card?: CardContent;
}

export interface PhoneVoiceView {
  name: string;
  /** She is turned on, on the computer. Off, nothing can be asked of her here either. */
  enabled: boolean;
  /** A command from this phone is with her now; its next has to wait. */
  busy: boolean;
  exchanges: PhoneExchange[];
  /** Her "shall I?" to a phone's command, while it can still be answered. */
  /** `left`: how long it can still be answered, in milliseconds; the phone's own clock may be off. */
  pending: { question: string; action: string; expiresAt: number; left: number } | null;
}

/** How things stood before a phone's command: what it must not change, and what was there already. */
interface Before {
  muted: boolean;
  seen?: { at: number; heard: string; reply: string };
  show?: number;
}

/** The question a yes or no was meant for is gone. */
export class PhoneVoiceGone extends Error {}

/** Exchanges kept for each phone. */
const KEPT = 30;
/** Phones whose exchanges are kept at once; the one quiet longest goes first. Above the most phones that can be paired. */
const PHONES_KEPT = 16;
/** What she reads to understand a command. The phone is shown all of it already, in its own words. */
const READS = [/^\/state$/, /^\/projects$/, /^\/tools\/view$/, /^\/tasks\/[^/]+$/];
/** What she may do for a phone: each of these the phone can do itself through /api (src/remote.ts). */
const DOES = [/^\/tasks\/[^/]+\/(message|cancel|pause|unpause|resume|permission)$/, /^\/tools\/asks\/answer$/, /^\/live\/stop$/, /^\/stop-all$/, /^\/power\/sleep$/];
/** What answers a request or a question: held besides to the rules of the phone's answers. */
const ANSWERS = [/^\/tasks\/[^/]+\/permission$/, /^\/tools\/asks\/answer$/];

/** Pages of the desktop app the phone has too. */
const PHONE_PAGES = new Set(["tasks", "map", "schedules", "today", "history", "usage"]);

const NOT_FROM_PHONE = {
  off: "She is turned off. Turn her on at the computer, in Settings.",
  nothing: "She has not asked you anything that is still open.",
  page: "That page is only on the computer.",
  mic: "Her microphone is turned on and off at the computer, not from the phone.",
  reminder: "A reminder is said aloud at the computer, so it is set there and not from the phone.",
  memory: "What she remembers is read and changed at the computer, not from the phone.",
  folder: "From the phone, work starts only in the projects the phone may use.",
  computer: "That happens at the computer: its screen, its sound and its programs are not worked from the phone.",
  other: "That is not something the phone may do.",
  waiting: "She is waiting for an answer at the computer. Try again in a moment.",
  busy: "She is still on the last one. Wait for her answer.",
  elsewhere: "She is answering another phone. Try again in a moment.",
};

export class PhoneVoice {
  /** Set for as long as a phone's command (or its yes) is being carried out, through every await of it. */
  private scope = new AsyncLocalStorage<{ phone: true; id?: string }>();
  private exchanges: PhoneExchange[] = [];
  private seq = 0;
  /** The phone whose command (or yes) is in hand, if any: "" for one without an id. She takes one at a time. */
  private inHand?: string;
  /** The question a phone's command raised: the only one a phone may answer, and only that phone. */
  private own?: { question: string; expiresAt: number; phone?: string };
  /** When the command in hand began, and which of her "show" answers were given to a phone. */
  private began = 0;
  private shown = new Set<number>();

  constructor(private deps: PhoneVoiceDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** True while what runs now was asked for by a phone. */
  get active(): boolean {
    return this.scope.getStore()?.phone === true;
  }

  /** What her calls to the daemon carry besides: FOR_PHONE_HEADER while what runs now was asked for by a phone. */
  callHeaders(): Record<string, string> {
    return this.active ? { [FOR_PHONE_HEADER]: "1" } : {};
  }

  /** Where what runs now comes from: "computer", or "phone:<id>". Each keeps its own conversation with her. */
  get origin(): string {
    const store = this.scope.getStore();
    return store?.phone ? `phone:${store.id ?? ""}` : "computer";
  }

  /**
   * Why a call of hers to the daemon's API is not carried out, or undefined when it is. Checked
   * for every call the assistant makes; it says no only while a phone's command is in hand.
   */
  refuses(method: string, path: string, body?: unknown): string | undefined {
    if (!this.active) return undefined;
    const route = path.split("?")[0]!;
    if (method === "GET") return READS.some((form) => form.test(route)) ? undefined : NOT_FROM_PHONE.other;
    if (method !== "POST") return NOT_FROM_PHONE.other;
    if (route === "/tasks") {
      const cwd = (body as { cwd?: unknown } | null | undefined)?.cwd;
      return typeof cwd === "string" && cwd && this.deps.mayWorkIn(cwd) ? undefined : NOT_FROM_PHONE.folder;
    }
    if (route === "/voice/reminders") return NOT_FROM_PHONE.reminder;
    if (/^\/voice\/(display|open|media)$/.test(route)) return NOT_FROM_PHONE.computer;
    if (route === "/power/sleep") {
      // Sleep as the phone's own button asks for it: now, and never over running work.
      const asked = (body ?? {}) as Record<string, unknown>;
      return asked.force === undefined && asked.delaySeconds === undefined ? undefined : NOT_FROM_PHONE.other;
    }
    if (!DOES.some((form) => form.test(route))) return NOT_FROM_PHONE.other;
    return ANSWERS.some((form) => form.test(route)) ? this.deps.answers(route, body) : undefined;
  }

  /** The question this phone raised, while it is still the one she waits on. */
  private pending(phone?: string): PhoneVoiceView["pending"] {
    const own = this.own;
    if (!own) return null;
    const waiting = this.deps.jarvis().status().pending;
    if (!waiting || waiting.expiresAt !== own.expiresAt || waiting.question !== own.question || waiting.expiresAt < this.now || (waiting.origin !== undefined && waiting.origin !== `phone:${own.phone ?? ""}`)) {
      this.own = undefined;
      return null;
    }
    if (own.phone !== phone) return null;
    return { question: waiting.question, action: waiting.action, expiresAt: waiting.expiresAt, left: waiting.expiresAt - this.now };
  }

  /** True while a command from any phone is in hand. */
  private get busy(): boolean {
    return this.inHand !== undefined;
  }

  /** Says why this phone cannot hand her something now, or nothing when it can. */
  private refuseWhileBusy(phone?: string): void {
    if (this.inHand === undefined) return;
    throw new Error(this.inHand === (phone ?? "") ? NOT_FROM_PHONE.busy : NOT_FROM_PHONE.elsewhere);
  }

  /** What one phone sees: its own exchanges, and her question when its own command raised it. Busy is about its own command. */
  view(phone?: string): PhoneVoiceView {
    const status = this.deps.jarvis().status();
    const exchanges = this.exchanges.filter((one) => one.phone === phone).map(({ phone: _, ...one }) => one);
    return { name: status.name, enabled: status.enabled, busy: this.inHand === (phone ?? ""), exchanges, pending: this.pending(phone) };
  }

  /** Her status as the computer's windows get it: a page a phone asked her to show does not open there. */
  forDesktop<T extends { show: { at: number } | null; pending?: { origin?: string } | null }>(status: T): T {
    const hidden = status.show && (this.shown.has(status.show.at) || (this.busy && status.show.at >= this.began)) ? { ...status, show: null } : status;
    // A question a phone raised is that phone's to answer: the computer does not offer its yes.
    return hidden.pending && hidden.pending.origin !== undefined && hidden.pending.origin !== "computer" ? { ...hidden, pending: null } : hidden;
  }

  private add(phone: string | undefined, text: string, state: PhoneExchange["state"], reply?: string): PhoneExchange {
    const exchange: PhoneExchange = { id: ++this.seq, phone, at: this.now, text, state, reply };
    // Each phone keeps its own last KEPT: one phone typing a lot does not push another's out.
    const mine = this.exchanges.filter((one) => one.phone === phone);
    const dropped = new Set(mine.slice(0, Math.max(0, mine.length + 1 - KEPT)).map((one) => one.id));
    let kept = [...this.exchanges.filter((one) => !dropped.has(one.id)), exchange];
    // And only so many phones: the one heard from longest ago is forgotten first.
    const phones = [...new Set(kept.map((one) => one.phone))];
    if (phones.length > PHONES_KEPT) {
      const last = new Map(kept.map((one) => [one.phone, one.id]));
      const oldest = new Set(phones.sort((a, b) => last.get(a)! - last.get(b)!).slice(0, phones.length - PHONES_KEPT));
      kept = kept.filter((one) => !oldest.has(one.phone));
    }
    this.exchanges = kept;
    return exchange;
  }

  /** What a phone may not ask of her at all, seen from the words alone: exactly what she would do without her brain and without the API. */
  private turnedAway(text: string): string | undefined {
    // A bare yes or no is only ever an answer, and one of hers to answer here was handled before this. Were
    // it passed on, it could reach a question that was put to someone at the computer in the same moment.
    if (confirmation(text)) return NOT_FROM_PHONE.nothing;
    const known = instant(text);
    if (known === "mute" || known === "unmute") return NOT_FROM_PHONE.mic;
    if (reminderIn(text, this.now)) return NOT_FROM_PHONE.reminder;
    if (memoryRequest(text)) return NOT_FROM_PHONE.memory;
    return undefined;
  }

  /**
   * Hands her a sentence typed on a phone and returns at once: the answer is read with `view`.
   * `settled` resolves when she has answered (for tests; the phone asks again instead).
   */
  command(text: string, lang?: Lang, phone?: string): PhoneVoiceView & { settled: Promise<void> } {
    const jarvis = this.deps.jarvis();
    this.refuseWhileBusy(phone);
    if (!jarvis.status().enabled) throw new Error(NOT_FROM_PHONE.off);
    // "Yes" typed under her question is the answer to it, like the button.
    const asked = this.pending(phone);
    const answer = asked ? confirmation(text, asked.question, asked.action) : null;
    if (answer) {
      const settled = this.confirm(answer === "yes", text, phone).then(() => {});
      return { ...this.view(phone), settled };
    }
    const refusal = this.turnedAway(text);
    if (refusal) {
      this.add(phone, text, "refused", refusal);
      return { ...this.view(phone), settled: Promise.resolve() };
    }
    // A question she put to someone at the computer, or to another phone, is theirs to answer: words from this phone would be taken as the answer.
    // The same goes for a command of theirs still in hand: it may end in such a question.
    if (jarvis.status().state === "thinking" || (jarvis.status().pending && !asked)) throw new Error(NOT_FROM_PHONE.waiting);
    const exchange = this.add(phone, text, "thinking");
    const before = this.begin(phone);
    const settled = this.scope.run({ phone: true, id: phone }, () => jarvis.command(text, lang, true)).then(
      () => this.settle(exchange, text, before, phone),
      (err) => this.change(exchange, { state: "failed", reply: `She could not answer: ${(err as Error).message}` }),
    ).finally(() => { this.inHand = undefined; });
    return { ...this.view(phone), settled };
  }

  /** Yes or no to the question this phone's command raised. */
  async confirm(yes: boolean, typed?: string, phone?: string): Promise<PhoneVoiceView> {
    const jarvis = this.deps.jarvis();
    this.refuseWhileBusy(phone);
    if (!this.pending(phone)) throw new PhoneVoiceGone("That question is no longer open.");
    this.own = undefined;
    const said = yes ? "yes" : "no";
    const exchange = this.add(phone, typed ?? (yes ? "Yes" : "No"), "thinking");
    const before = this.begin(phone);
    try {
      await this.scope.run({ phone: true, id: phone }, () => jarvis.confirm(yes));
      this.settle(exchange, said, before, phone);
    } catch (err) {
      this.change(exchange, { state: "failed", reply: `She could not answer: ${(err as Error).message}` });
    } finally {
      this.inHand = undefined;
    }
    return this.view(phone);
  }

  /** Marks a phone's command as in hand, and remembers how things stood before it. */
  private begin(phone?: string): Before {
    const jarvis = this.deps.jarvis();
    const status = jarvis.status();
    this.inHand = phone ?? "";
    this.began = this.now;
    return { muted: jarvis.muted, seen: status.recent.at(-1), show: status.show?.at };
  }

  private change(exchange: PhoneExchange, fields: Partial<PhoneExchange>): void {
    this.exchanges = this.exchanges.map((one) => (one.id === exchange.id ? { ...one, ...fields } : one));
  }

  /** Reads what she answered to a phone's words, and puts right what a phone must not have changed. */
  private settle(exchange: PhoneExchange, heard: string, before: Before, phone?: string): void {
    const jarvis = this.deps.jarvis();
    const status = jarvis.status();
    const said = status.recent.filter((one) => one.heard === heard && one.at >= (before.seen?.at ?? 0)).at(-1);
    const old = before.seen;
    if (!said || (old && said.at === old.at && said.heard === old.heard && said.reply === old.reply)) {
      return this.change(exchange, { state: "failed", reply: "She gave no answer. Try again." });
    }
    const show = status.show && status.show.at !== before.show ? status.show : null;
    if (show) this.shown = new Set([...this.shown, show.at].slice(-KEPT * 4));
    if (show && !show.target.startsWith("task:") && !PHONE_PAGES.has(show.target)) return this.change(exchange, { state: "refused", reply: NOT_FROM_PHONE.page, action: "show" });
    // Her brain may decide to mute her, which no call to the API shows. The microphone goes back to how it was.
    if (!before.muted && jarvis.muted && said.action === "mute") {
      jarvis.setMuted(false);
      return this.change(exchange, { state: "refused", reply: NOT_FROM_PHONE.mic, action: "mute" });
    }
    const asked = said.outcome === "asked" && status.pending;
    if (asked) this.own = { question: status.pending!.question, expiresAt: status.pending!.expiresAt, phone };
    const shown = jarvis.display?.get(said.card ?? undefined);
    const card = shown ? { title: shown.title, facts: shown.facts, text: shown.text, sources: shown.sources } : undefined;
    this.change(exchange, { state: asked ? "asked" : said.outcome === "failed" ? "failed" : "answered", reply: said.reply, action: said.action ?? undefined, show: show?.target, card });
  }
}

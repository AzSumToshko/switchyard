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
//    (`refuses`), whatever her brain decided. What she does without the API (her microphone, what
//    she remembers, her reminders) is turned away before she is asked.
// 3. The phone sees only what was typed on a phone and what she answered to that: never what was
//    said to her at the computer, and it can say yes only to a question its own command raised.
//
// Her own rules stay as they are: stopping, sleeping and answering a permission request need a
// yes first, and so does starting work unless voice.confirm_tasks is off.
import { AsyncLocalStorage } from "node:async_hooks";
import { memoryRequest } from "./jarvis-memory";
import { reminderIn } from "./jarvis-reminders";
import { instant, type Lang } from "./jarvis-words";

/** What of the assistant this file uses (src/jarvis.ts, class Jarvis). */
export interface PhoneVoiceJarvis {
  muted: boolean;
  status(): {
    name: string;
    recent: { at: number; heard: string; reply: string; action: string | null; outcome: string | null }[];
    pending: { question: string; action: string; expiresAt: number } | null;
  };
  command(text: string, lang?: Lang, quiet?: boolean): Promise<void>;
  confirm(yes: boolean): Promise<void>;
  setMuted(muted: boolean): boolean;
}

export interface PhoneVoiceDeps {
  /** Asked for each time: the assistant is made after the phone's server. */
  jarvis: () => PhoneVoiceJarvis;
  /** Whether a phone may start work in this folder: the check the phone's own "new task" goes through. */
  mayWorkIn: (cwd: string) => boolean;
  now?: () => number;
}

/** One thing typed on a phone and what she said to it. */
export interface PhoneExchange {
  id: number;
  at: number;
  text: string;
  /** thinking: no answer yet. asked: she wants a yes first. refused: not something a phone may ask for. */
  state: "thinking" | "answered" | "asked" | "refused" | "failed";
  reply?: string;
  action?: string;
}

export interface PhoneVoiceView {
  name: string;
  /** A command from a phone is with her now; another has to wait. */
  busy: boolean;
  exchanges: PhoneExchange[];
  /** Her "shall I?" to a phone's command, while it can still be answered. */
  pending: { question: string; action: string; expiresAt: number } | null;
}

/** The question a yes or no was meant for is gone. */
export class PhoneVoiceGone extends Error {}

const KEPT = 30;
/** What she reads to understand a command. The phone is shown all of it already, in its own words. */
const READS = [/^\/state$/, /^\/projects$/, /^\/tools\/view$/, /^\/tasks\/[^/]+$/];
/** What she may do for a phone: each of these the phone can do itself through /api (src/remote.ts). */
const DOES = [/^\/tasks\/[^/]+\/(message|cancel|pause|unpause|resume|permission)$/, /^\/tools\/asks\/answer$/, /^\/live\/stop$/, /^\/stop-all$/, /^\/power\/sleep$/];

const NOT_FROM_PHONE = {
  mic: "Her microphone is turned on and off at the computer, not from the phone.",
  reminder: "A reminder is said aloud at the computer, so it is set there and not from the phone.",
  memory: "What she remembers is read and changed at the computer, not from the phone.",
  folder: "From the phone, work starts only in the projects the phone may use.",
  other: "That is not something the phone may do.",
  waiting: "She is waiting for an answer at the computer. Try again in a moment.",
  busy: "She is still on the last one. Wait for her answer.",
};

export class PhoneVoice {
  /** Set for as long as a phone's command (or its yes) is being carried out, through every await of it. */
  private scope = new AsyncLocalStorage<{ phone: true }>();
  private exchanges: PhoneExchange[] = [];
  private seq = 0;
  private busy = false;
  /** The question a phone's command raised: the only one a phone may answer. */
  private own?: { question: string; expiresAt: number };

  constructor(private deps: PhoneVoiceDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** True while what runs now was asked for by a phone. */
  get active(): boolean {
    return this.scope.getStore()?.phone === true;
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
    if (route === "/power/sleep") {
      // Sleep as the phone's own button asks for it: now, and never over running work.
      const asked = (body ?? {}) as Record<string, unknown>;
      return asked.force === undefined && asked.delaySeconds === undefined ? undefined : NOT_FROM_PHONE.other;
    }
    return DOES.some((form) => form.test(route)) ? undefined : NOT_FROM_PHONE.other;
  }

  /** The question a phone raised, while it is still the one she waits on. */
  private pending(): PhoneVoiceView["pending"] {
    const own = this.own;
    if (!own) return null;
    const waiting = this.deps.jarvis().status().pending;
    if (!waiting || waiting.expiresAt !== own.expiresAt || waiting.question !== own.question || waiting.expiresAt < this.now) {
      this.own = undefined;
      return null;
    }
    return { question: waiting.question, action: waiting.action, expiresAt: waiting.expiresAt };
  }

  view(): PhoneVoiceView {
    return { name: this.deps.jarvis().status().name, busy: this.busy, exchanges: this.exchanges, pending: this.pending() };
  }

  private add(text: string, state: PhoneExchange["state"], reply?: string): PhoneExchange {
    const exchange: PhoneExchange = { id: ++this.seq, at: this.now, text, state, reply };
    this.exchanges = [...this.exchanges, exchange].slice(-KEPT);
    return exchange;
  }

  /** What a phone may not ask of her at all, seen from the words alone: exactly what she would do without her brain and without the API. */
  private turnedAway(text: string): string | undefined {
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
  command(text: string, lang?: Lang): PhoneVoiceView & { settled: Promise<void> } {
    const jarvis = this.deps.jarvis();
    if (this.busy) throw new Error(NOT_FROM_PHONE.busy);
    const refusal = this.turnedAway(text);
    if (refusal) {
      this.add(text, "refused", refusal);
      return { ...this.view(), settled: Promise.resolve() };
    }
    // A question she put to someone at the computer is theirs to answer: words from a phone would be taken as the answer.
    if (jarvis.status().pending && !this.pending()) throw new Error(NOT_FROM_PHONE.waiting);
    const exchange = this.add(text, "thinking");
    const before = { muted: jarvis.muted, last: jarvis.status().recent.at(-1)?.at ?? 0 };
    this.busy = true;
    const settled = this.scope.run({ phone: true }, () => jarvis.command(text, lang, true)).then(
      () => this.settle(exchange, text, before),
      (err) => this.change(exchange, { state: "failed", reply: `She could not answer: ${(err as Error).message}` }),
    ).finally(() => { this.busy = false; });
    return { ...this.view(), settled };
  }

  /** Yes or no to the question a phone's command raised. */
  async confirm(yes: boolean): Promise<PhoneVoiceView> {
    const jarvis = this.deps.jarvis();
    if (this.busy) throw new Error(NOT_FROM_PHONE.busy);
    if (!this.pending()) throw new PhoneVoiceGone("That question is no longer open.");
    this.own = undefined;
    const said = yes ? "yes" : "no";
    const exchange = this.add(yes ? "Yes" : "No", "thinking");
    const before = { muted: jarvis.muted, last: jarvis.status().recent.at(-1)?.at ?? 0 };
    this.busy = true;
    try {
      await this.scope.run({ phone: true }, () => jarvis.confirm(yes));
      this.settle(exchange, said, before);
    } catch (err) {
      this.change(exchange, { state: "failed", reply: `She could not answer: ${(err as Error).message}` });
    } finally {
      this.busy = false;
    }
    return this.view();
  }

  private change(exchange: PhoneExchange, fields: Partial<PhoneExchange>): void {
    this.exchanges = this.exchanges.map((one) => (one.id === exchange.id ? { ...one, ...fields } : one));
  }

  /** Reads what she answered to a phone's words, and puts right what a phone must not have changed. */
  private settle(exchange: PhoneExchange, heard: string, before: { muted: boolean; last: number }): void {
    const jarvis = this.deps.jarvis();
    const status = jarvis.status();
    const said = status.recent.filter((one) => one.at >= before.last && one.heard === heard).at(-1);
    if (!said || (said.at === before.last && status.recent.at(-1)?.at === before.last)) {
      return this.change(exchange, { state: "failed", reply: "She gave no answer. Try again." });
    }
    // Her brain may decide to mute her, which no call to the API shows. The microphone goes back to how it was.
    if (!before.muted && jarvis.muted && said.action === "mute") {
      jarvis.setMuted(false);
      return this.change(exchange, { state: "refused", reply: NOT_FROM_PHONE.mic, action: "mute" });
    }
    const asked = said.outcome === "asked" && status.pending;
    if (asked) this.own = { question: status.pending!.question, expiresAt: status.pending!.expiresAt };
    this.change(exchange, { state: asked ? "asked" : said.outcome === "failed" ? "failed" : "answered", reply: said.reply, action: said.action ?? undefined });
  }
}

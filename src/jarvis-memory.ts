// What the user asked Jarvis to remember. Off until they turn it on (Settings, Voice).
//
// A fact gets in only when the user's own words ask for it ("remember that …") or when they type
// it in the settings; the brain cannot add one. Each command then takes the facts that fit it best
// to the brain, which is why nothing that looks like a secret is ever kept.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { HOME } from "./config";
import { wordsOf } from "./jarvis-words";
import { redact } from "./reportkit";
import { readJson, writeJson } from "./store";

export const MEMORY_PATH = join(HOME, "jarvis-memory.json");
export const MAX_FACTS = 200;
export const SENT_FACTS = 40;
const MAX_LENGTH = 300;

export interface Fact {
  id: string;
  text: string;
  at: number;
}

/** Words that announce a secret, whatever stands beside them. */
const SECRET_WORDS = /(?<![\p{L}\p{N}])(?:passwords?|passcodes?|passphrases?|pin(?: code| number)?|api[\s-]?keys?|(?:access|secret|private|recovery|security|license|encryption) (?:keys?|codes?|tokens?)|tokens?|credentials?|seed phrases?|cvv|cvc|social security|(?:credit |debit |bank )?card number|iban|парол\p{L}*|пин(?:[\s-]?код\p{L}*)?|егн|таен код|тайн\p{L}* (?:код|ключ)\p{L}*|ключ\p{L}* за (?:достъп|api)|номер\p{L}* на карт\p{L}*|карта номер|банков\p{L}* сметк\p{L}*)(?![\p{L}\p{N}])/iu;

/** Whether a text holds, or seems to hold, something that gives access. Refusing too much costs little here. */
export function looksSecret(text: string): boolean {
  if (redact(text) !== text || SECRET_WORDS.test(text)) return true;
  // A card or account number, however it is spaced.
  if (/(?:\d[\s-]?){12,}/.test(text)) return true;
  // A long word of letters and digits mixed is a key, not a word.
  return (text.match(/[\w+/=-]{16,}/g) ?? []).some((word) => /\d/.test(word) && /[a-z]/i.test(word) && !/^\d{4}-\d{2}/.test(word));
}

/** The words of a text that say what it is about, cut to their beginnings so that endings do not matter. */
const SMALL = new Set("the and that this with for are is was were has have had you your from about into not what which who when where как какво кой кои коя къде кога защо това този тази тези или при към над под без със за от до на се си ми ти му са съм сме е и в с че да не".split(" "));
const stems = (text: string): Set<string> => new Set(wordsOf(text).filter((word) => word.length > 2 && !SMALL.has(word)).map((word) => word.slice(0, 5)));

export class Memory {
  private facts: Fact[];

  constructor(private readonly path = MEMORY_PATH, private readonly now: () => number = Date.now) {
    const stored = readJson<Fact[]>(path, []);
    this.facts = (Array.isArray(stored) ? stored : []).filter((fact) => typeof fact?.id === "string" && typeof fact.text === "string").slice(-MAX_FACTS);
  }

  list(): Fact[] {
    return this.facts;
  }

  /** Keeps a fact. Throws, in words for the user, when it must not or cannot be kept. */
  add(text: string): Fact {
    const clean = this.check(text);
    const same = this.facts.find((fact) => fact.text.toLowerCase() === clean.toLowerCase());
    if (same) return same;
    if (this.facts.length >= MAX_FACTS) throw new Error(`Jarvis already remembers ${MAX_FACTS} things. Remove some first.`);
    const fact = { id: randomBytes(5).toString("hex"), text: clean, at: this.now() };
    this.save([...this.facts, fact]);
    return fact;
  }

  edit(id: string, text: string): Fact {
    const fact = this.facts.find((one) => one.id === id);
    if (!fact) throw new Error("Jarvis no longer remembers that.");
    const next = { ...fact, text: this.check(text), at: this.now() };
    this.save(this.facts.map((one) => (one.id === id ? next : one)));
    return next;
  }

  forget(id: string): boolean {
    const left = this.facts.filter((fact) => fact.id !== id);
    if (left.length === this.facts.length) return false;
    this.save(left);
    return true;
  }

  clear(): void {
    this.save([]);
  }

  /** The facts "forget …" may mean, the best first: at least half of what was said is in them. */
  matching(text: string): Fact[] {
    const want = stems(text);
    if (!want.size) return [];
    const scored = this.facts.map((fact) => ({ fact, score: this.overlap(want, fact) / want.size })).filter((one) => one.score >= 0.5);
    const best = Math.max(0, ...scored.map((one) => one.score));
    return scored.filter((one) => one.score === best).map((one) => one.fact);
  }

  /** What goes to the brain with a command: the facts that share the most with it, then the newest. */
  relevant(command: string, count = SENT_FACTS): Fact[] {
    const want = stems(command);
    return [...this.facts].map((fact) => ({ fact, score: this.overlap(want, fact) })).sort((a, b) => b.score - a.score || b.fact.at - a.fact.at).slice(0, count).map((one) => one.fact);
  }

  private overlap(want: Set<string>, fact: Fact): number {
    const has = [...stems(fact.text)];
    return [...want].filter((word) => has.some((stem) => stem.startsWith(word) || word.startsWith(stem))).length;
  }

  private check(text: string): string {
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean) throw new Error("There is nothing to remember.");
    if (clean.length > MAX_LENGTH) throw new Error(`That is too long to remember: at most ${MAX_LENGTH} characters.`);
    if (looksSecret(clean)) throw new Error("That looks like a password or a key, and Jarvis does not keep those.");
    return clean;
  }

  private save(facts: Fact[]): void {
    writeJson(this.path, facts, { pretty: true });
    this.facts = facts;
  }
}

export type MemoryRequest = { kind: "remember" | "forget"; text: string } | { kind: "list" };

const REMEMBER = [/^(?:please )?(?:remember|keep in mind|don't forget|do not forget)(?: that |:\s*|, )(.+)$/iu, /^(?:моля те,? )?(?:запомни|помни|не забравяй)(?:,? че |:\s*|, )(.+)$/iu];
const FORGET = [/^(?:please )?forget (?:about |that |the fact that )?(.+)$/iu, /^забрави(?:,? че | за |,? )(.+)$/iu];
const LIST = /^(?:what do you remember(?: about me)?|what have i told you to remember|какво помниш(?: за мен)?|какво си запомнил)$/iu;

/** Whether the user asked for something to be remembered or forgotten; the whole sentence has to. */
export function memoryRequest(text: string): MemoryRequest | undefined {
  const said = text.trim().replace(/^(?:jarvis|джарвис)[\s,.!:]*/iu, "").replace(/[\s.!?]+$/u, "").replace(/’/g, "'");
  if (LIST.test(said)) return { kind: "list" };
  const remember = REMEMBER.map((form) => said.match(form)?.[1]).find(Boolean);
  if (remember) return { kind: "remember", text: remember.trim() };
  const forget = FORGET.map((form) => said.match(form)?.[1]).find(Boolean);
  // "Forget it" takes back a question; it is not about anything remembered.
  if (forget && stems(forget).size) return { kind: "forget", text: forget.trim() };
  return undefined;
}

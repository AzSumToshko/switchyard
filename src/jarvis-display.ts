// What Catalina shows. Her voice says the gist in a sentence or two; what does not fit in that (a
// list, figures, steps, what she found on the web, what a task came back with) stands on a card,
// and the app shows the cards on her display, a window of its own (ui/src/windows/display).
//
// A card is made of words from a model, from web pages and from agents. It is data: the window
// draws it as text and never as HTML, and nothing on a card is acted on by itself.
//
// Cards are kept in memory only, and only the last few. A card made for a paired phone's command
// belongs to that phone: it is never on the computer's display (`origin`).
import type { Lang } from "./jarvis-words";

/** A figure worth seeing at a glance: "High", "10 °C". */
export interface Fact { label: string; value: string }
/** Where something was found. */
export interface Source { title: string; url: string }

export interface CardContent {
  title: string;
  facts: Fact[];
  /** Simple Markdown: paragraphs, "- " lists, "1." lists, **bold**, code. */
  text: string;
  sources: Source[];
}

export interface Card extends CardContent {
  id: number;
  at: number;
  /** answer: she knew it. web: she looked it up. task: what a task she started came back with. */
  kind: "answer" | "web" | "task";
  state: "working" | "ready" | "failed";
  lang: Lang;
  /** What the user said that this answers. */
  asked: string;
  /** For a task: its id, so it can be opened, and who did the work. */
  taskId?: string;
  agent?: string;
}

/** What GET /voice/cards answers. */
export interface DisplayView { open: boolean; at: number; id: number | null; cards: Card[] }

const KEPT = 12;
/** Room for a long answer; what is cut says so. */
const MAX_TEXT = 8000;

const line = (value: unknown, max: number): string => {
  const clean = typeof value === "string" || typeof value === "number" ? String(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() : "";
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

/** Several lines, with everything that cannot be seen taken out: only line breaks and tabs stay. */
function lines(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT).trimEnd()}…` : clean;
}

/** A web address a person could follow: http or https, a host, no name or password in it. */
export function webAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1000) return undefined;
  try {
    const url = new URL(value.trim());
    return /^https?:$/.test(url.protocol) && url.hostname && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A model's card as one that can be shown, or undefined when there is nothing on it. */
export function cardContent(raw: any): CardContent | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const facts = (Array.isArray(raw.facts) ? raw.facts : []).map((one: any) => ({ label: line(one?.label, 40), value: line(one?.value, 60) })).filter((one: Fact) => one.label && one.value).slice(0, 8);
  const seen = new Set<string>();
  const sources = (Array.isArray(raw.sources) ? raw.sources : []).flatMap((one: any): Source[] => {
    const url = webAddress(one?.url);
    if (!url || seen.has(url)) return [];
    seen.add(url);
    return [{ title: line(one?.title, 120) || new URL(url).hostname, url }];
  }).slice(0, 6);
  const text = lines(raw.text);
  if (!facts.length && !text) return undefined;
  return { title: line(raw.title, 120), facts, text, sources };
}

export class Display {
  private cards: { origin: string; card: Card }[] = [];
  private seq = 0;
  private isOpen = false;
  /** When it was last asked to be on the screen: the app opens the window when this is new to it. */
  private at = 0;
  private current: number | null = null;

  /** `computer` is the origin whose cards are on the display; every other card is only kept for the one who asked. */
  constructor(private readonly computer: string, private readonly changed: () => void = () => {}, private readonly now: () => number = Date.now) {}

  /** A new card. On the computer it comes to the front of the display, which opens when it was closed. */
  put(origin: string, card: Omit<Card, "id" | "at">): number {
    const id = ++this.seq;
    const mine = this.cards.filter((one) => one.origin === origin);
    const dropped = new Set(mine.slice(0, Math.max(0, mine.length + 1 - KEPT)).map((one) => one.card.id));
    this.cards = [...this.cards.filter((one) => !dropped.has(one.card.id)), { origin, card: { ...card, id, at: this.now() } }].slice(-KEPT * 6);
    if (origin === this.computer) this.show(id);
    return id;
  }

  /** What was being worked on is there, or was not to be had. A display closed meanwhile stays closed unless it is asked to come back. */
  settle(id: number, change: Partial<Omit<Card, "id" | "at">>, reopen = false): void {
    const found = this.cards.find((one) => one.card.id === id);
    if (!found) return;
    this.cards = this.cards.map((one) => (one === found ? { ...one, card: { ...one.card, ...change } } : one));
    if (found.origin !== this.computer) return;
    if (reopen && !this.isOpen) this.show(id);
    else this.changed();
  }

  /** Brings the display to the screen, at a card or at the last one. False when there is none. */
  show(id?: number): boolean {
    const wanted = id ?? this.current ?? this.cards.filter((one) => one.origin === this.computer).at(-1)?.card.id;
    if (wanted === undefined || !this.cards.some((one) => one.origin === this.computer && one.card.id === wanted)) return false;
    this.current = wanted;
    this.isOpen = true;
    this.at = Math.max(this.at + 1, this.now());
    this.changed();
    return true;
  }

  /** Takes it off the screen. False when it was not there. The cards stay, for "show me that again". */
  hide(): boolean {
    if (!this.isOpen) return false;
    this.isOpen = false;
    this.changed();
    return true;
  }

  get open(): boolean {
    return this.isOpen;
  }

  get(id: number | undefined): Card | undefined {
    return this.cards.find((one) => one.card.id === id)?.card;
  }

  /** Only that there is something, and since when: this goes into the state every program with the token may read. */
  glance(): { open: boolean; at: number } {
    return { open: this.isOpen, at: this.at };
  }

  view(): DisplayView {
    return { open: this.isOpen, at: this.at, id: this.current, cards: this.cards.filter((one) => one.origin === this.computer).map((one) => one.card) };
  }
}

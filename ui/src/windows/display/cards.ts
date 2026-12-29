// What is on her display: the cards as the daemon keeps them (src/jarvis-display.ts), read again at
// every change, and what the page works out from them. No drawing here.
import type { Card, DisplayView } from "../../../../src/jarvis-display";
import { bridge } from "../../lib/bridge";
import { canOpenLink } from "../../lib/report";
import { createStore } from "../../lib/store";

export type { Card, DisplayView };

export const display = createStore<{ view: DisplayView | null }>({ view: null });

/** Reads the cards, then waits for "whatever comes after what I have seen". Returns what stops it. */
export function readCards(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = async (): Promise<void> => {
    const seen = display.get().view?.rev;
    let next = 2000;
    try {
      const view = await bridge.get<DisplayView>(seen === undefined ? "/voice/cards" : `/voice/cards?since=${seen}`);
      if (!stopped) display.set({ view });
      next = 50;
    } catch {
      // The daemon is away: what is on the display stays, and it is asked again from the start.
      const { view } = display.get();
      if (view && !stopped) display.set({ view: { ...view, rev: -1 } });
    }
    if (!stopped) timer = setTimeout(() => void ask(), next);
  };
  void ask();
  return () => { stopped = true; clearTimeout(timer); };
}

/** The card on show: the one turned to, while it is there and nothing newer came to the front; otherwise the one she put up. */
export function shownCard(view: DisplayView | null, turned: { at: number; id: number } | null): { card: Card | null; index: number; count: number } {
  const cards = view?.cards ?? [];
  const wanted = turned && turned.at === view?.at && cards.some((one) => one.id === turned.id) ? turned.id : view?.id;
  const index = cards.findIndex((one) => one.id === wanted);
  const card = cards[index] ?? null;
  return { card, index, count: cards.length };
}

/** Where a source leads, short: its host. Null for an address the interface does not open. */
export function hostOf(url: string): string | null {
  return canOpenLink(url) ? new URL(url).hostname.replace(/^www\./, "") : null;
}

/** What Copy takes: the card as plain text, with where it was found. */
export function plainText(card: Card): string {
  return [card.title, card.facts.map((fact) => `${fact.label}: ${fact.value}`).join("\n"), card.text, card.sources.map((source) => `${source.title}: ${source.url}`).join("\n")].filter(Boolean).join("\n\n");
}

/** Whose words are on the card, for the line above its title. */
export function whence(card: Card, agent: (id: string) => string): string {
  if (card.kind === "task") return card.state === "failed" ? "Task that did not finish" : card.agent ? `Done by ${agent(card.agent)}` : "Task done";
  if (card.kind === "web") return card.state === "working" ? "Looking it up" : card.state === "failed" ? "Could not be looked up" : "Found on the web";
  return "Answer";
}

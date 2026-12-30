// Made-up cards for her display (ui/src/windows/display), for looking at the window in a browser:
// /display.html?display=web, answer, task, working, failed, long, question (with &jarvis=confirm) or empty.
import type { Card, DisplayView } from "../src/jarvis-display";

const ago = (minutes: number) => Date.now() - minutes * 60_000;

const CARDS: Record<string, Omit<Card, "id" | "at">> = {
  answer: {
    kind: "answer", state: "ready", lang: "bg", asked: "Дай ми рецепта за мусака", title: "Мусака с картофи",
    facts: [{ label: "Порции", value: "6" }, { label: "Печене", value: "60 мин" }, { label: "Фурна", value: "180 °C" }],
    text: "**Продукти**\n\n- 1 кг картофи, на кубчета\n- 500 г кайма\n- 1 глава лук\n- 2 яйца, 400 г кисело мляко, 2 с.л. брашно\n\n**Приготвяне**\n\n1. Запържи лука и каймата, докато се зачерви.\n2. Смеси с картофите, сол, пипер и чубрица, залей с вода.\n3. Печи 45 минути.\n4. Залей с яйцата, млякото и брашното и печи още 15.", sources: [],
  },
  web: {
    kind: "web", state: "ready", lang: "bg", asked: "Какво ще е времето утре в Пловдив?", title: "Времето в Пловдив, 30 декември",
    facts: [{ label: "Най-високо", value: "9 °C" }, { label: "Най-ниско", value: "−1 °C" }, { label: "Дъжд", value: "10 %" }, { label: "Вятър", value: "2 м/с" }],
    text: "Сутринта ще има мъгла в ниските части, след обяд предимно слънчево.\n\nВечерта температурата пада бързо, възможно е заледяване.",
    sources: [{ title: "Времето в Пловдив за 10 дни", url: "https://weather.example.com/bg/plovdiv" }, { title: "Прогноза за страната: слънчево след мъглите", url: "https://www.meteo.example.org/forecast" }],
  },
  task: {
    kind: "task", state: "ready", lang: "en", asked: "", title: "Fix the flaky cart test", taskId: "d6", agent: "codex", facts: [], sources: [],
    text: "The test waited on a real timer, so it failed on a slow machine. It now uses a fake clock.\n\n- `tests/cart.test.ts`: the clock is stepped by hand\n- `src/cart/expiry.ts`: takes the clock as an argument\n\n```\nbun test cart\n 24 pass\n 0 fail\n```",
  },
  working: { kind: "web", state: "working", lang: "en", asked: "How much is a flight to London next weekend?", title: "Flights from Sofia to London, 2 to 3 January", facts: [], text: "", sources: [] },
  failed: { kind: "web", state: "failed", lang: "en", asked: "Who won last night?", title: "Who won last night's match?", facts: [], text: "Claude took too long.", sources: [] },
  long: {
    kind: "answer", state: "ready", lang: "en", asked: "Compare Postgres and SQLite for me, with everything I should know before I choose one of them for the new invoicing service", title: "Postgres and SQLite, for a service that several people write to at once",
    facts: [{ label: "Writers at once, Postgres", value: "Many" }, { label: "Writers at once, SQLite", value: "One" }, { label: "Setup", value: "A server against one file on the disk" }],
    text: Array.from({ length: 14 }, (_, i) => `**Point ${i + 1}.** SQLite keeps everything in one file and needs no server, which suits one program on one computer. Postgres is a server many programs may write to at the same time.`).join("\n\n"), sources: [{ title: "Averylongtitlewithoutanyspacesinitthatshouldnotpushthewindowwiderthanitis".repeat(2), url: "https://a-very-long-subdomain-of-some-site.example.com/path" }],
  },
};

let closed = false;

/** GET /voice/cards and POST /voice/display in the demo; undefined for any other route. */
export function demoDisplay(path: string, post: boolean, wanted: string | null): DisplayView | undefined {
  if (path !== "/voice/cards" && !(path === "/voice/display" && post)) return undefined;
  if (post) closed = true;
  const name = wanted ?? "web";
  const shown = CARDS[name];
  const order = ["answer", "task", "web"].filter((one) => one !== name).map((one) => CARDS[one]!);
  const cards = name === "empty" || name === "question" ? [] : [...order, shown ?? CARDS.web!].map((card, index): Card => ({ ...card, id: index + 1, at: ago(9 - index * 3) }));
  return { rev: 1, open: !closed, at: 1, question: name === "question", id: cards.at(-1)?.id ?? null, cards };
}

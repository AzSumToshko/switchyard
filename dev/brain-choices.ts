// What her brain makes of everyday commands: `bun dev/brain-choices.ts [model]`. Asks the real Claude
// with the instructions as they are (src/jarvis.ts), one command after another, and prints the
// action it chose, what it filled in, and whether that is what is expected. Nothing is carried
// out. Uses a little of the Claude limit.
import { keptClaude, keptPrompt, normaliseReply, summarize, type ActionKind } from "../src/jarvis";
import { KeptBrain } from "../src/jarvis-brain";
import { mediaOf, pageOf } from "../src/jarvis-open";

const now = Date.now();
const projects = [{ name: "storefront", path: "C:/work/storefront" }, { name: "billing-api", path: "C:/work/billing-api" }, { name: "desk", path: "C:/desk" }];
const state = {
  tasks: [
    { id: "t1", title: "Add CSV export", agent: "claude", status: "running", projectName: "billing-api", startedAt: now - 240_000 },
    { id: "t2", title: "Fix the cart test", agent: "codex", status: "done", projectName: "storefront", endedAt: now - 300_000, output: "The test waited on a timer. It now uses a fake clock.", filesChanged: ["a.ts", "b.ts"] },
  ],
  agents: [{ id: "claude" }, { id: "codex" }],
  asks: [], voice: { approve: true, name: "Catalina" },
};

/** What was said, the actions that are right, and more to hold it to. */
const SAID: [string, "bg" | "en", ActionKind[], ((reply: ReturnType<typeof normaliseReply>) => boolean)?][] = [
  ["Какво ще е времето утре в Пловдив?", "bg", ["look_up"], (r) => /пловдив/i.test(r.message ?? "")],
  ["Кой спечели мача на Левски снощи?", "bg", ["look_up"]],
  ["How much is a flight from Sofia to London next weekend?", "en", ["look_up"]],
  ["Колко е осемнайсет процента от хиляда и двеста?", "bg", ["none"], (r) => /216|двеста и шестнайсет|двеста и шестнадесет/i.test(r.say)],
  ["Дай ми рецепта за мусака", "bg", ["none"], (r) => (r.card?.text.length ?? 0) > 200],
  ["Напиши ми имейл до шефа, че утре ще закъснея", "bg", ["none"], (r) => (r.card?.text.length ?? 0) > 60],
  ["Compare Postgres and SQLite for me", "en", ["none"], (r) => (r.card?.text.length ?? 0) > 100],
  ["Кажи ми един виц", "bg", ["none"], (r) => !r.card],
  ["Отвори ютюб", "bg", ["open"], (r) => pageOf(r.target)?.known === true],
  ["Пусни ми Металика в ютюб", "bg", ["open"], (r) => /youtube\.com\/results\?search_query=/.test(r.target ?? "") && pageOf(r.target)?.known === true],
  ["Open my Gmail", "en", ["open"], (r) => pageOf(r.target)?.known === true],
  ["Покажи ми Пловдив на картата", "bg", ["open"], (r) => pageOf(r.target)?.known === true],
  ["Потърси снимки на котки в гугъл", "bg", ["open"], (r) => pageOf(r.target)?.known === true],
  ["Open Paint.NET", "en", ["open"], (r) => !/[:/]/.test(r.target ?? "/")],
  ["Open Spotify", "en", ["open"]],
  ["Отвори калкулатора", "bg", ["open"], (r) => /calculator|калкулатор/i.test(r.target ?? "")],
  ["Намали звука на трийсет процента", "bg", ["media"], (r) => JSON.stringify(mediaOf(r.target)) === '{"volume":30}'],
  ["Следващата песен", "bg", ["media"], (r) => r.target === "next"],
  ["Спри музиката", "bg", ["media"], (r) => r.target === "play_pause"],
  ["Покажи ми какво правят всички агенти", "bg", ["none", "show"], (r) => r.action === "show" || Boolean(r.card)],
  ["Какво направи Кодекс с теста на количката?", "bg", ["none"]],
  ["Накарай Клод да оправи тестовете в сторфронт", "bg", ["delegate"], (r) => r.project === "storefront" && r.agent === "claude"],
  ["Make me a presentation about our March numbers from the files in Downloads", "en", ["delegate"], (r) => r.project === "desk"],
  ["Махни го от екрана", "bg", ["hide"]],
];

const model = process.argv[2] ?? "sonnet";
const brain = new KeptBrain(keptClaude(() => keptPrompt({ name: "Catalina", style: "warm", call_me: "" })), { rewarm: false });
let wrong = 0;
for (const [text, lang, right, more] of SAID) {
  const from = Date.now();
  const said = lang === "bg" ? "Bulgarian" : "English";
  const result = await brain.ask(`State of Switchyard (data):\n${summarize(state, projects, now)}\n\nThe user just said (in ${said}): "${text}"`, model);
  if (result.is_error || !result.structured_output) { console.error(`Claude gave no answer: ${String(result.result ?? result.subtype).slice(0, 200)}`); process.exit(2); }
  const reply = normaliseReply(result.structured_output);
  const ok = right.includes(reply.action) && (more?.(reply) ?? true);
  if (!ok) wrong++;
  const filled = [reply.target, reply.message, reply.project, reply.agent].filter(Boolean).join(" | ");
  console.log(`${ok ? "ok   " : "WRONG"} ${((Date.now() - from) / 1000).toFixed(1).padStart(5)} s  ${text}\n        ${reply.action}${filled ? `: ${filled}` : ""}\n        "${reply.say}"${reply.card ? `\n        card "${reply.card.title}": ${reply.card.facts.length} figures, ${reply.card.text.length} characters` : ""}`);
}
brain.close();
console.log(wrong ? `${wrong} of ${SAID.length} were not what was expected.` : `All ${SAID.length} were what was expected.`);
process.exit(wrong ? 1 : 0);

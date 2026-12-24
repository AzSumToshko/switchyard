// How long the voice assistant's brain takes: Claude Code started for each command, against one kept open.
// Asks the real Claude (Haiku, a few small prompts on your plan) and carries nothing out.
// Usage: bun dev/brain-latency.ts        about a minute
import { askClaude, keptClaude, keptPrompt, summarize, systemPrompt, type Lang } from "../src/jarvis";
import { KeptBrain } from "../src/jarvis-brain";

const now = Date.now();
const task = (id: string, title: string, agent: string, status: string, projectName: string, ago: number) => ({ id, title, agent, status, projectName, projectRoot: `C:\\work\\${projectName}`, createdAt: now - ago * 60_000, ...(status === "done" ? { endedAt: now - 60_000 } : {}) });
const state = {
  tasks: [task("d1", "Add CSV export to invoices", "claude", "needs_approval", "billing-api", 14), task("d2", "Export button on the invoices page", "codex", "running", "storefront", 9), task("d3", "Upgrade the payment library", "claude", "running", "billing-api", 31), task("d6", "Fix the flaky cart test", "claude", "done", "storefront", 80)],
  live: [{ id: "claude:s1", provider: "claude", kind: "session", title: "Checkout flow rewrite", state: "working", projectName: "storefront", project: "C:\\work\\storefront" }],
  agents: [{ id: "claude", enabled: true }, { id: "codex", enabled: true }],
};
const projects = ["storefront", "billing-api", "docs", "wake-relay"].map((name) => ({ name, path: `C:\\work\\${name}` }));
const commands: [Lang, string][] = [["en", "which task has been running the longest?"], ["bg", "какво прави Клод в момента?"], ["en", "ask codex to add dark mode to the storefront"], ["bg", "спри експорта на фактурите"], ["en", "how is the checkout rewrite going?"], ["bg", "какво приключи последно?"]];
const prompt = (lang: Lang, text: string) => `State of Switchyard at 14:00:\n${summarize(state, projects, now)}\n\nThe user just said (${lang === "bg" ? "in Bulgarian" : "in English"}): "${text}"`;
const middle = (times: number[]) => [...times].sort((a, b) => a - b)[times.length >> 1]!;

const who = { name: "Catalina", style: "warm" } as const;
const brain = new KeptBrain(keptClaude(() => keptPrompt(who)));
brain.warm("haiku");
const each: number[] = [];
const kept: number[] = [];
// Taking turns, so a slow minute at the other end is shared by both.
for (const [lang, text] of commands) {
  let at = Date.now();
  const fresh = await askClaude(prompt(lang, text), systemPrompt(lang, who), "haiku");
  each.push(Date.now() - at);
  at = Date.now();
  const result = await brain.ask(prompt(lang, text), "haiku");
  kept.push(Date.now() - at);
  console.log(`${text}\n  started for it: ${each.at(-1)} ms  ${fresh.action}: ${fresh.say}\n  kept open:      ${kept.at(-1)} ms  ${result.structured_output?.action}: ${result.structured_output?.say}`);
}
console.log(`\nmedian: ${middle(each)} ms started for each command, ${middle(kept)} ms kept open (${each.join(", ")} against ${kept.join(", ")})`);
brain.close();
process.exit(0);

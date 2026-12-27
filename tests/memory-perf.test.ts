// A large memory stays quick: 3,000 notes, as a user who imported everything and let agents write
// for months may have. The page's request and a note's write stay well inside a hook's patience,
// and what takes long (reading the folder the first time, which notes are alike) is done in the
// background without holding the daemon up. Timings are printed; the bounds are generous for a
// loaded machine, and far below what this took before (20 s for the page, 2.5 s for a write).
import "./home";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMemory } from "../src/config";
import { MemoryStore, writeNote, type Note } from "../src/memory";
import { MemoryAgent } from "../src/memoryagent";
import { memoryRoutes } from "../src/memoryroutes";

setDefaultTimeout(120_000);
const NOTES = 3000;
// GitHub's shared runners are several times slower than a desktop and are interrupted by their
// neighbours (a release run once took 1,070 ms here); there the budget is wider, so the test
// catches a stall that blocks the daemon for seconds, not a slow machine. On a desktop it stays tight.
const BUDGET_MS = process.env.CI ? 2000 : 300;

/** The longest the event loop was held up while `work` ran: what any other request would have waited. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  await work();
  clearInterval(ticker);
  return Math.max(longest, performance.now() - last);
}

const time = <T,>(work: () => T): { ms: number; value: T } => {
  const started = performance.now();
  const value = work();
  return { ms: performance.now() - started, value };
};

describe("a memory of 3,000 notes", () => {
  // Words as notes use them: some in nearly every note, most in a few.
  const common = "build test release deploy cart server client config port file folder agent task window path error fix branch docker token".split(" ");
  const rare = Array.from({ length: 5000 }, (_, i) => `term${i.toString(36)}`);
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const word = () => (random() < 0.3 ? common[Math.floor(random() * common.length)]! : rare[Math.floor(random() ** 2 * rare.length)]!);
  const projects = ["C:/work/alpha", "C:/work/beta", "C:/work/gamma", ""];
  const dir = mkdtempSync(join(tmpdir(), "vault-large-"));
  const texts: string[] = [];
  for (let i = 0; i < NOTES; i++) {
    const project = projects[i % projects.length]!;
    const folder = project ? project.split("/").pop()! : "global";
    mkdirSync(join(dir, folder), { recursive: true });
    // Now and then a note that says much the same as one before it in the same project.
    texts.push(i % 40 === 4 ? `${texts[i - 4]} ${word()} ${word()}` : Array.from({ length: 90 }, word).join(" "));
    const body = `${texts[i]}.\n\nSee [[note-${(i * 7) % NOTES}]] and [[Note ${(i * 13) % NOTES}]].`;
    const note: Note = { id: `note-${i}`, title: `Note ${i}`, type: "knowledge", project, summary: Array.from({ length: 12 }, word).join(" "), tags: [word()], files: [], pinned: false, outdated: false, created: 1, updated: 1, by: "claude", source: "", body, signed: false };
    writeFileSync(join(dir, folder, `note-${i}.md`), writeNote(note));
  }
  const store = new MemoryStore(dir);
  const agent = new MemoryAgent(store, { config: () => readMemory({}), label: (root) => root });
  const parts = { store, agent, label: (root: string) => root };
  const page = (version?: number) => memoryRoutes("/memory", false, new URLSearchParams(version === undefined ? "" : `version=${version}`), {}, parts) as any;
  const save = (body: object) => memoryRoutes("/memory/save", true, new URLSearchParams(), body, parts) as any;

  test("is read in the background, a little at a time", async () => {
    const started = performance.now();
    const stall = await longestStall(() => store.warm());
    console.log(`memory of ${NOTES}: read in ${Math.round(performance.now() - started)} ms, the daemon held up at most ${Math.round(stall)} ms at a time`);
    expect(store.all()).toHaveLength(NOTES);
    expect(stall).toBeLessThan(BUDGET_MS);
  });

  test("the page's request, and writing a note through it, stay inside the budget", async () => {
    const first = time(() => page());
    expect(first.value.notes).toHaveLength(NOTES);
    expect(first.value.edges.length).toBeGreaterThan(NOTES);
    const written = time(() => save({ title: "Fresh finding", body: "The deploy token expires after a day.", project: "C:/work/alpha" }));
    const changed = time(() => save({ id: "note-5", body: "Rewritten: the cart server port is 8080." }));
    const after = time(() => page());
    expect(after.value.notes).toHaveLength(NOTES + 1);
    const opened = time(() => memoryRoutes("/memory/note", false, new URLSearchParams("id=note-7"), {}, parts) as any);
    expect(opened.value.backlinks.length).toBeGreaterThan(0);
    const searched = time(() => memoryRoutes("/memory/search", false, new URLSearchParams("q=deploy token"), {}, parts) as any[]);
    expect(searched.value[0].id).toBe(written.value.id);
    console.log(`GET /memory ${Math.round(first.ms)} ms, again after two writes ${Math.round(after.ms)} ms; new note ${Math.round(written.ms)} ms, changed note ${Math.round(changed.ms)} ms; one note ${Math.round(opened.ms)} ms; search ${Math.round(searched.ms)} ms`);
    for (const one of [first, written, changed, after, opened, searched]) expect(one.ms).toBeLessThan(BUDGET_MS);
  });

  test("which notes are alike is worked out in the background, and the page is told when it is ready", async () => {
    const before = page();
    const stall = await longestStall(() => store.relatedNow());
    const ready = page(before.version);
    expect(ready.notes).toBeDefined(); // the version moved: the page asks again and gets the pairs
    expect(ready.related.length).toBeGreaterThan(0);
    for (const pair of ready.related) {
      const [a, b] = [store.get(pair.from)!, store.get(pair.to)!];
      // Never across two projects.
      expect(!a.project || !b.project || a.project === b.project).toBe(true);
    }
    expect(page(ready.version)).toEqual({ version: ready.version, on: true });
    console.log(`related notes: the daemon held up at most ${Math.round(stall)} ms at a time`);
    expect(stall).toBeLessThan(BUDGET_MS);
  });

  test("what an agent's hook asks of it is quick", () => {
    const who = { id: "claude:s1", cwd: "C:/work/alpha" };
    const started = time(() => agent.hook("start", who));
    const prompt = time(() => agent.hook("prompt", { ...who, prompt: "why does the cart server deploy fail with a token error?" }));
    const edit = time(() => agent.hook("edit", { ...who, files: ["src/cart.ts"] }));
    const saved = time(() => agent.save({ key: "task-t1", label: "T", taskId: "t1", cwd: "C:/work/alpha", roots: [], client: "codex" }, { title: "Docker port clash", body: "Port 5432 is taken by the local database; use 5433.", force: true }));
    console.log(`hook: start ${Math.round(started.ms)} ms, prompt ${Math.round(prompt.ms)} ms, edit ${Math.round(edit.ms)} ms; memory_save ${Math.round(saved.ms)} ms`);
    for (const one of [started, prompt, edit, saved]) expect(one.ms).toBeLessThan(BUDGET_MS);
  });
});

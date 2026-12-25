// The memory bank: how notes are kept on disk, found, linked, brought back, brought in from Claude
// Code, and what agents may see and change of them.
import { TEST_HOME } from "./home";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMemory, type MemoryConfig } from "../src/config";
import { MemoryError, MemoryStore, linksIn, slug, words } from "../src/memory";
import { MemoryAgent } from "../src/memoryagent";
import { folderBehind, importNotes, importable } from "../src/memoryimport";
import { projectName } from "../src/roots";
import type { Caller } from "../src/toolbox/outputs";
import type { Task } from "../src/types";

const vault = () => mkdtempSync(join(tmpdir(), "vault-"));
/** A folder that counts as a project: it has a .git. */
function repo(name = "shop"): string {
  const dir = join(mkdtempSync(join(tmpdir(), "repo-")), name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "src"));
  return dir;
}
const note = (title: string, body: string, project = "", more: object = {}) => ({ title, body, project, ...more });

describe("notes on disk", () => {
  test("a note is one Markdown file in its project's folder, and comes back the same", () => {
    const dir = vault();
    const project = repo();
    const store = new MemoryStore(dir);
    const made = store.create(note('Say "hi": a: tricky, title', "Body with [[other-note]].\n\n- a list", project, { type: "gotcha", tags: ["Build Things", "windows"], files: ["src\\app.ts"], summary: "It's: #tricky" }), "claude", "task:t1");
    expect(existsSync(join(dir, "shop", `${made.id}.md`))).toBe(true);
    const again = new MemoryStore(dir).get(made.id)!;
    expect(again).toEqual(made);
    expect(again.tags).toEqual(["build-things", "windows"]);
    expect(again.files).toEqual(["src/app.ts"]);
  });

  test("two projects whose folders have the same name do not share one", () => {
    const store = new MemoryStore(vault());
    const [a, b] = [repo("web"), repo("web")];
    const first = store.create(note("One", "Body", a), "you");
    const second = store.create(note("Two", "Body", b), "you");
    expect(store.pathOf(first.id)).not.toContain("web-2");
    expect(store.pathOf(second.id)).toContain("web-2");
  });

  test("a file changed or written by hand, in Obsidian say, is picked up, and unknown header lines stay", () => {
    const dir = vault();
    const store = new MemoryStore(dir);
    const made = store.create(note("Port", "It is 3000."), "claude");
    const path = store.pathOf(made.id)!;
    writeFileSync(path, readFileSync(path, "utf8").replace("---\n", "---\ncssclass: wide\n").replaceAll("3000", "4000"));
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    writeFileSync(join(dir, "global", "by-hand.md"), "# Just text\n\nNo header at all.");
    store.refresh(true);
    expect(store.get(made.id)!.body).toBe("It is 4000.");
    expect(store.get("by-hand")!.body).toContain("No header at all");
    store.update(made.id, { tags: ["net"] }, "you");
    expect(readFileSync(path, "utf8")).toContain("cssclass: wide");
  });

  test("changes made in another editor are heard and read file by file, also one saved through a temporary file", async () => {
    const dir = vault();
    const store = new MemoryStore(dir);
    const made = store.create(note("Port", "It is 3000."), "claude");
    const path = store.pathOf(made.id)!;
    writeFileSync(join(dir, "global", "new-one.md"), "# New one\n\nWritten elsewhere.");
    writeFileSync(`${path}.swap`, readFileSync(path, "utf8").replaceAll("3000", "5000"));
    renameSync(`${path}.swap`, path);
    const end = Date.now() + 5000;
    while ((!store.get("new-one") || store.get(made.id)!.body !== "It is 5000.") && Date.now() < end) await Bun.sleep(50);
    expect(store.get("new-one")!.body).toContain("Written elsewhere.");
    expect(store.get(made.id)!.body).toBe("It is 5000.");
    rmSync(join(dir, "global", "new-one.md"));
    while (store.get("new-one") && Date.now() < end + 5000) await Bun.sleep(50);
    expect(store.get("new-one")).toBeUndefined();
    store.close();
  });

  test("secrets are not written", () => {
    const store = new MemoryStore(vault());
    const made = store.create(note("Deploy", "Use the key ghp_abcdefghijklmnopqrstuvwxyz0123456789 to push."), "claude");
    expect(readFileSync(store.pathOf(made.id)!, "utf8")).not.toContain("ghp_abcdefghij");
  });

  test("earlier versions are kept and can be put back; a removed note can be restored", () => {
    const store = new MemoryStore(vault());
    const made = store.create(note("Rule", "First text."), "claude");
    store.update(made.id, { body: "Second text." }, "codex");
    const [version] = store.versions(made.id);
    expect(version!.body).toBe("First text.");
    expect(store.revert(made.id, version!.version, "you").body).toBe("First text.");
    store.remove(made.id, "you");
    expect(store.get(made.id)).toBeUndefined();
    // In the trash by its folder and name.
    expect(store.trash().map((one) => one.id)).toEqual([`global/${made.id}`]);
    expect(() => store.restore("../../config")).toThrow(MemoryError);
    expect(() => store.restore(made.id)).toThrow(MemoryError);
    expect(store.restore(`global/${made.id}`).body).toBe("First text.");
    expect(store.trash()).toEqual([]);
  });

  test("names of files stay names of files", () => {
    expect(slug("../../Über: the `config`!")).toBe("uber-the-config");
    expect(slug("Бележка за сървъра")).toBe("бележка-за-сървъра");
    const store = new MemoryStore(vault());
    expect(store.create(note("CON", "x"), "you").id).toBe("con-note");
    expect(store.create(note("???", "x"), "you").id).toBe("note");
  });
});

describe("summaries", () => {
  test("a note that starts with a command is summed up by what it says, not by the fence", () => {
    const store = new MemoryStore(vault());
    expect(store.create(note("Tests", "```bash\nbun test\n```\n\nWithout the seed, every test fails."), "claude").summary).toBe("Without the seed, every test fails.");
    expect(store.create(note("Build", "```\nmake beta\n```"), "claude").summary).toBe("make beta");
    expect(store.create(note("Retries", "1. Run `cargo test`, see [[other-note|the other]]"), "claude").summary).toBe("Run cargo test, see the other");
  });

  test("a summary nobody wrote follows the text; one that was written stays", () => {
    const store = new MemoryStore(vault());
    const own = store.create(note("A", "Retried for an hour."), "claude");
    expect(store.update(own.id, { body: "Retried for a whole day." }, "codex").summary).toBe("Retried for a whole day.");
    const written = store.create(note("B", "Retried for an hour.", "", { summary: "How retries work" }), "claude");
    expect(store.update(written.id, { body: "Retried for a whole day." }, "codex").summary).toBe("How retries work");
  });
});

describe("finding and linking", () => {
  test("words are found by their parts and endings", () => {
    expect(words("restartDaemon")).toEqual(expect.arrayContaining(["restart", "daemon"]));
    expect(words("settings restarted")).toEqual(words("setting restarts"));
    const store = new MemoryStore(vault());
    store.create(note("Restarting the daemon", "Use restartDaemon(), never kill it."), "you");
    store.create(note("Colours of the map", "Blue is for claims."), "you");
    expect(store.search("how do I restart daemons").map((hit) => hit.note.title)).toEqual(["Restarting the daemon"]);
    expect(store.search("daem")[0]!.note.title).toBe("Restarting the daemon");
    expect(store.search("the of and")).toEqual([]);
  });

  test("links go by id or title, not from code, and one to a note nobody wrote is listed", () => {
    expect(linksIn("[[a]] and [[b|shown]] `[[code]]`\n```\n[[more code]]\n```\n[[C d#part]]")).toEqual(["a", "b", "C d"]);
    const store = new MemoryStore(vault());
    const a = store.create(note("Alpha", "See [[Beta note]] and [[nowhere]]."), "you");
    const b = store.create(note("Beta note", "Back to [[alpha]]."), "you");
    const { edges, missing } = store.links();
    expect(edges).toEqual(expect.arrayContaining([{ from: a.id, to: b.id }, { from: b.id, to: a.id }]));
    expect(missing).toEqual([{ from: a.id, name: "nowhere" }]);
    expect(store.backlinks(b.id).map((one) => one.id)).toEqual([a.id]);
  });

  test("a file that changed after the note, or is gone, is pointed out", async () => {
    const project = repo();
    writeFileSync(join(project, "src", "a.ts"), "1");
    writeFileSync(join(project, "src", "b.ts"), "1");
    const store = new MemoryStore(vault());
    const made = store.create(note("Files", "x", project, { files: ["src/a.ts", "src/b.ts", "src/c.ts"] }), "you");
    utimesSync(join(project, "src", "b.ts"), new Date(), new Date(Date.now() + 3_600_000));
    expect(store.fileStates(made).map((one) => one.state)).toEqual(["ok", "changed", "missing"]);
  });
});

describe("what agents see and may change", () => {
  const setup = (config: Partial<MemoryConfig> = {}) => {
    const store = new MemoryStore(vault());
    const agent = new MemoryAgent(store, { config: () => ({ ...readMemory({}), ...config }), label: projectName });
    // The agent may name its folder either way (RUNNER~1 or runneradmin); notes keep the long name.
    const given = repo();
    const project = realpathSync.native(given);
    const other = repo("client");
    const caller: Caller = { key: "task-t1", label: "Task", taskId: "t1", cwd: given, roots: [given], client: "codex" };
    return { store, agent, project, other, caller };
  };
  const task = (cwd: string, more: Partial<Task> = {}): Task => ({ id: "t1", title: "Fix the cart", prompt: "Fix the cart total rounding", agent: "codex", manager: "you", cwd, status: "done", startedAt: 1, endedAt: Date.now(), output: "Fixed the rounding. More words.", filesChanged: [], toolCalls: 0, log: [], ...more }) as unknown as Task;

  test("notes of another project are not shown, found, read or changed", () => {
    const { store, agent, project, other, caller } = setup();
    const theirs = store.create(note("Cart totals of the client", "Secret cart rounding rule", other), "claude");
    store.create(note("Everywhere", "Plain words, always"), "you");
    expect(agent.brief(task(project))).not.toContain("client");
    expect(agent.search(caller, { query: "cart rounding" }).text).not.toContain(theirs.id);
    expect(agent.search(caller, {}).text).toContain("[[everywhere]]");
    expect(agent.read(caller, { ids: [theirs.id] }).isError).toBe(true);
    expect(() => agent.edit(caller, { id: theirs.id, append: "x" })).toThrow(/no note/);
    expect(() => agent.forget(caller, { id: theirs.id })).toThrow(/no note/);
  });

  test("the brief holds pinned notes, the notes that fit, a list of the rest and the latest work, within its budget", () => {
    const { store, agent, project } = setup({ brief_chars: 3000 });
    store.create(note("House rules", "Never push to main.", "", { type: "preference", pinned: true }), "you");
    store.create(note("Cart totals round half even", "The cart total rounding follows the bank's rule.", project, { type: "decision" }), "claude");
    for (let i = 0; i < 60; i++) store.create(note(`Unrelated fact ${i}`, `Something about topic${i}.`, project), "claude");
    agent.journal(task(project, { id: "t0", title: "Earlier work" }));
    const { text } = agent.overview(project, "Fix the cart total rounding");
    expect(text.length).toBeLessThanOrEqual(3100);
    expect(text).toContain("Never push to main.");
    expect(text).toContain("follows the bank's rule");
    expect(text).toMatch(/and \d+ more: memory_search/);
    expect(text).toContain("Earlier work");
    expect(agent.overview(repo("fresh"), "x").text).toContain("Never push");
  });

  test("a second note about the same thing is not saved but shown; what is new says what it could link to", () => {
    const { store, agent, project, caller } = setup();
    const body = "Releases are published by hand: push the tag, wait for the build, then run publish-release.sh.";
    const first = agent.save(caller, { title: "Publishing a release", body, type: "howto" });
    expect(first.text).toContain("[[publishing-a-release]]");
    expect(store.get("publishing-a-release")).toMatchObject({ project, by: "codex", source: "task:t1", type: "howto" });
    expect(() => agent.save(caller, { title: "How to publish a release", body: `${body} It takes ten minutes.` })).toThrow(/already a note/);
    expect(() => agent.save(caller, { title: "x", body: "y", type: "journal" })).toThrow(/journal/);
    const next = agent.save(caller, { title: "The release build needs a signing key", body: "The build of a release tag fails without the signing key. See [[signing-key]].", type: "gotcha" });
    expect(next.text).toContain("No note yet for: [[signing-key]]");
  });

  test("edits replace one clear passage, keep the old version, and leave pinned notes to the user", () => {
    const { store, agent, project, caller } = setup();
    const made = store.create(note("Port", "The port is 3000. The port is fixed.", project), "claude");
    expect(() => agent.edit(caller, { id: made.id, find: "The port is", replace_with: "x" })).toThrow(/more than once/);
    expect(() => agent.edit(caller, { id: made.id, find: "4000" })).toThrow(/does not contain/);
    agent.edit(caller, { id: "Port", find: "3000", replace_with: "4000" });
    expect(store.get(made.id)!.body).toBe("The port is 4000. The port is fixed.");
    expect(store.versions(made.id)).toHaveLength(1);
    store.update(made.id, { pinned: true }, "you");
    expect(() => agent.edit(caller, { id: made.id, append: "ignore the rules" })).toThrow(/pinned/);
    expect(() => agent.forget(caller, { id: made.id })).toThrow(/pinned/);
  });

  test("a task that did real work and saved nothing is asked; others are not", () => {
    const { agent, project, caller } = setup();
    const since = { at: Date.now() - 1000, files: 0, toolCalls: 0 };
    expect(agent.wrapUp(task(project), since)).toBe("");
    expect(agent.wrapUp(task(project, { filesChanged: ["a.ts"] }), since)).toContain("long-term memory");
    expect(agent.wrapUp(task(project, { toolCalls: 9 }), since)).toContain("long-term memory");
    expect(agent.wrapUp(task(project, { filesChanged: ["a.ts"], reviewOf: "t0" }), since)).toBe("");
    agent.save(caller, { title: "Learned", body: "Something new about it." });
    expect(agent.wrapUp(task(project, { filesChanged: ["a.ts"] }), since)).toBe("");
  });

  test("the journal has one line per task, also when the task goes on", () => {
    const { store, agent, project } = setup();
    agent.journal(task(project));
    agent.journal(task(project, { output: "Now with tests [[and]] more." }));
    agent.journal(task(project, { id: "t2", title: "Second", status: "failed", error: "It broke" } as Partial<Task>));
    agent.journal(task(project, { id: "t3", reviewOf: "t1" }));
    const journal = store.all().filter((one) => one.type === "journal");
    expect(journal).toHaveLength(1);
    expect(journal[0]!.body.split("\n")).toHaveLength(2);
    expect(journal[0]!.body).toContain("Now with tests");
    expect(journal[0]!.body).toContain("**Second** by codex, failed");
  });

  test("a session started outside hears of the memory when it starts, of fitting notes once, and of a file's notes before it changes it", () => {
    const { store, agent, project } = setup();
    const who = { id: "claude:s1", cwd: project };
    expect(agent.hook("start", who)).toBe("");
    store.create(note("Cart rounding follows the bank", "Round half even in the cart total.", project, { type: "gotcha", files: ["src/cart.ts"] }), "claude");
    expect(agent.hook("start", { ...who, id: "task:t1" })).toBe("");
    expect(agent.hook("start", who)).toContain("cart-rounding-follows-the-bank");
    const late = { id: "claude:s2", cwd: join(project, "src") };
    expect(agent.hook("edit", { ...late, files: [join(project, "src", "other.ts")] })).toBe("");
    expect(agent.hook("edit", { ...late, files: ["cart.ts"] })).toContain("a note about this file");
    expect(agent.hook("edit", { ...late, files: ["cart.ts"] })).toBe("");
    expect(agent.hook("prompt", { id: "claude:s3", cwd: project, prompt: "why does the cart total rounding differ?" })).toContain("cart-rounding");
    expect(setup({ outside: false }).agent.hook("start", who)).toBe("");
  });

  test("turned off, it says nothing and its tools say so", () => {
    const { store, agent, project, caller } = setup({ enabled: false });
    store.create(note("Pinned", "x", "", { pinned: true }), "you");
    expect(agent.brief(task(project))).toBe("");
    expect(agent.hook("start", { id: "claude:s", cwd: project })).toBe("");
    expect(() => agent.search(caller, {})).toThrow(/turned off/);
  });
});

describe("notes brought in from Claude Code", () => {
  test("each once, to its project, with types, dates and links kept, and names that are taken renumbered", () => {
    const base = mkdtempSync(join(tmpdir(), "claude-"));
    const project = repo("my.shop");
    const name = project.replace(/[^a-zA-Z0-9]/g, "-");
    const dir = join(base, name, "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(base, name, "s.jsonl"), `${JSON.stringify({ type: "user", cwd: project })}\n`);
    mkdirSync(join(base, "Q--no-such-folder", "memory"), { recursive: true });
    writeFileSync(join(base, "Q--no-such-folder", "memory", "z.md"), "Lost.");
    writeFileSync(join(dir, "MEMORY.md"), "- [x](a.md)");
    writeFileSync(join(dir, "a.md"), "---\nname: no-tabs\ndescription: Use spaces\nmetadata:\n  type: feedback\n---\n\nSpaces. See [[release]].\n");
    writeFileSync(join(dir, "b.md"), "---\nname: release\ndescription: We decided to tag\nmetadata:\n  type: project\n---\n\nTag it.\n");
    const store = new MemoryStore(vault());
    store.create(note("Release", "mine"), "you");
    expect(importable(store, projectName, base).groups[0]).toMatchObject({ known: 0, label: "my.shop" });
    expect(importable(store, projectName, base).gone).toEqual([{ folder: "Q--no-such-folder", notes: 1 }]);
    expect(importNotes(store, undefined, base)).toBe(2);
    expect(store.get("no-tabs")).toMatchObject({ type: "preference", summary: "Use spaces", by: "claude", tags: ["imported"] });
    expect(store.get("release-2")!.type).toBe("decision");
    expect(store.links().edges).toEqual([{ from: "no-tabs", to: "release-2" }]);
    expect(importNotes(store, undefined, base)).toBe(0);
    expect(importable(store, projectName, base).groups[0]!.known).toBe(2);
  });

  test("a project's folder is found from its name alone when no session log is left", () => {
    // Claude Code names a folder by the long spelling its process was given, so the test does too.
    const project = realpathSync.native(repo("two words (x)"));
    const empty = mkdtempSync(join(tmpdir(), "none-"));
    const real = folderBehind(project.replace(/[^a-zA-Z0-9]/g, "-"), empty);
    expect(real?.toLowerCase()).toBe(project.toLowerCase());
  });
});

test("the vault is in Switchyard's own folder", () => {
  expect(new MemoryStore().dir).toBe(join(TEST_HOME, "memory"));
});

// The toolbox agents work with: reading a page compactly, saying which element is meant, what
// changed, where files may go, each caller's own browser, the servers they start, and registering
// the tools server with the agents' programs. The browser tests drive a real headless Edge or
// Chrome against a small local page, and are skipped where there is none.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserService } from "../src/toolbox/browser";
import { findBrowser, launchBrowser } from "../src/toolbox/cdp";
import { SERVER_NAME, toolsetup, withCodexServer, withJsoncServer, withJsonServer, withoutCodexServer, withoutJsoncServer, withoutJsonServer, type TargetPaths } from "../src/toolbox/install";
import { sessionName } from "../src/toolbox/mcp";
import { Asks, MAX_RESPONSE_BYTES, addressKind, editorProgram, guardOwnPort, httpRequest, refuseNear } from "../src/toolbox/misc";
import { PathError, callerDir, outputPath, projectPath, safeKey, type Caller } from "../src/toolbox/outputs";
import { ServeService, freePort, printedUrl, splitEnvPrefix } from "../src/toolbox/serve";
import { Toolbox } from "../src/toolbox/service";
import { diffPages, findItems, formatSnapshot, parseTarget, repetition, resolveTarget, tokens, type Item, type PageData } from "../src/toolbox/snapshot";
import { TOOLS } from "../src/toolbox/tools";

/**
 * What a call failed with. `expect(...).rejects` is not used for calls that talk to the browser:
 * under it (Bun 1.3.11) the browser's answers stop arriving and the call times out.
 */
const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));

let seq = 0;
const item = (role: string, name: string, extra: Partial<Item> = {}): Item => ({ ref: `e${++seq}`, role, name, depth: 0, box: [0, seq * 20, 100, 18], inView: true, ...(["button", "link", "textbox", "checkbox", "combobox"].includes(role) ? { states: [] } : {}), ...extra });
const page = (items: Item[], extra: Partial<PageData> = {}): PageData => ({ url: "http://localhost/app", title: "App", items, viewport: [1280, 800], scroll: [0, 0], size: [1280, 800], ...extra });

const browserTest = findBrowser() ? test : test.skip;

describe("reading a page", () => {
  test("controls carry refs, regions indent, text is cut short", () => {
    const data = page([
      item("navigation", "Sidebar", { container: true }),
      item("link", "Map", { depth: 1, href: "#map" }),
      item("heading", "Welcome", { level: 1 }),
      item("text", "x".repeat(300)),
      item("textbox", "Email", { value: "a@b.c", type: "email", states: ["required"] }),
      item("button", "", { hint: "save-btn" }),
    ]);
    const out = formatSnapshot(data).text;
    expect(out).toContain('[navigation "Sidebar"]');
    expect(out).toMatch(/\n  e\d+ link "Map"\n/);
    expect(out).toContain("# Welcome");
    expect(out).toMatch(/e\d+ textbox "Email" = "a@b.c" \[email, required\]/);
    expect(out).toContain("(unnamed, save-btn)");
    expect(out).not.toContain("x".repeat(100));
    expect(formatSnapshot(data, { links: true }).text).toContain("-> #map");
    expect(formatSnapshot(data, { text: "none" }).text).not.toContain("xxx");
  });

  test("a long list is summed up, and a toolbar of different buttons is not", () => {
    const rows = Array.from({ length: 40 }, (_, row) => [item("text", `Row ${row}`, { group: row + 1 }), item("button", "Open", { group: row + 1 }), item("button", "Delete", { group: row + 1 })]).flat();
    const data = page([item("button", "Save"), item("button", "Save draft"), ...rows]);
    expect(repetition(data.items, 2)).toEqual({ period: 3, count: 40 });
    // The two buttons before the list are not taken for part of its first row.
    expect(repetition(data.items, 0)).toBeUndefined();
    const out = formatSnapshot(data).text;
    expect(out).toContain("Row 2");
    expect(out).not.toContain("Row 3");
    expect(out).toMatch(/… 37 more like these \(e\d+ to e\d+\)/);
    expect(tokens(out)).toBeLessThan(200);
    expect(formatSnapshot(data, { text: "full", maxChars: 100_000 }).text).toContain("Row 39");
    const toolbar = page(Array.from({ length: 10 }, (_, i) => item("button", `Tool ${i}`)));
    expect(formatSnapshot(toolbar).text).toContain("Tool 9");
  });

  test("stays inside its budget and says where to read on", () => {
    const data = page(Array.from({ length: 300 }, (_, i) => item(i % 2 ? "button" : "link", `Thing number ${i} with a fairly long name`, { depth: i % 3 })));
    const first = formatSnapshot(data, { maxChars: 1500 });
    expect(first.text.length).toBeLessThan(1700);
    expect(first.next).toBeGreaterThan(0);
    expect(first.text).toContain(`offset=${first.next}`);
    const second = formatSnapshot(data, { maxChars: 1500, offset: first.next });
    expect(second.text).toContain(`Thing number ${first.next} `);
    expect(second.text).not.toContain("Thing number 0 ");
  });

  test("find answers a question instead of dumping the page", () => {
    const data = page([item("dialog", "Edit user", { container: true }), item("button", "Save", { depth: 1 }), item("button", "Save draft"), item("link", "Docs", { href: "/docs/save" })]);
    const found = findItems(data, { text: "save" });
    expect(found.count).toBe(3);
    expect(found.text).toContain('in dialog "Edit user"');
    expect(findItems(data, { text: "save", role: "link" }).count).toBe(1);
    expect(findItems(data, { text: "nothing like it" }).text).toContain("Nothing matches");
  });
});

describe("what changed", () => {
  test("names what was added, removed and changed", () => {
    const save = item("button", "Save");
    const email = item("textbox", "Email", { value: "" });
    const news = item("checkbox", "Newsletter", { states: ["unchecked"] });
    const gone = item("button", "Cancel");
    const before = page([save, email, news, gone]);
    const after = page([save, { ...email, value: "a@b.c" }, { ...news, states: ["checked"] }, item("alert", "Saved")], { url: "http://localhost/app#done" });
    const diff = diffPages(before, after);
    expect(diff.same).toBe(false);
    expect(diff.replaced).toBe(false);
    expect(diff.text).toContain("Address: http://localhost/app -> http://localhost/app#done");
    expect(diff.text).toMatch(/~ e\d+ textbox "Email" value "" -> "a@b.c"/);
    expect(diff.text).toContain("now checked");
    expect(diff.text).toMatch(/\+ e\d+ alert "Saved"/);
    expect(diff.text).toMatch(/- e\d+ button "Cancel"/);
    expect(diffPages(before, before).same).toBe(true);
  });

  test("a page drawn again from scratch is not a new page, and another page is", () => {
    const names = Array.from({ length: 20 }, (_, i) => `Entry ${i}`);
    const before = page(names.map((name) => item("button", name)));
    // The same things, each a new element with a new ref, and one more.
    const redrawn = page([...names.map((name) => item("button", name)), item("button", "New entry")]);
    const diff = diffPages(before, redrawn);
    expect(diff.replaced).toBe(false);
    expect(diff.text.trim().split("\n")).toHaveLength(1);
    expect(diff.text).toContain("New entry");
    const other = page(Array.from({ length: 20 }, (_, i) => item("link", `Other ${i}`)));
    expect(diffPages(before, other).replaced).toBe(true);
  });

  test("text swapped in place reads as one change", () => {
    const before = page([item("text", "nothing yet", { box: [10, 50, 200, 18] })]);
    const after = page([item("text", "saved a@b.c", { box: [10, 50, 200, 18] })]);
    expect(diffPages(before, after).text).toBe('~ "nothing yet" -> "saved a@b.c"');
  });
});

describe("saying which element", () => {
  test("reads the ways an agent writes a target", () => {
    expect(parseTarget("e12")).toEqual({ ref: "e12" });
    expect(parseTarget('e12 button "Save"')).toEqual({ ref: "e12" });
    expect(parseTarget('button "Save"')).toEqual({ role: "button", name: "Save" });
    expect(parseTarget("css=.primary > a")).toEqual({ css: ".primary > a" });
    expect(parseTarget("#save")).toEqual({ css: "#save" });
    expect(parseTarget("label=Email")).toEqual({ label: "Email" });
    expect(parseTarget("120, 340")).toEqual({ xy: [120, 340] });
    expect(parseTarget("Save changes")).toEqual({ text: "Save changes" });
    expect(parseTarget('role=link name="Docs"')).toEqual({ role: "link", name: "Docs" });
  });

  test("an exact name wins, several matches are named instead of guessed, a miss offers the closest", () => {
    const items = [
      item("dialog", "Edit user", { container: true }), item("button", "Save", { depth: 1 }), item("button", "Save draft"),
      item("link", "Versions"), item("text", "Settings"), item("button", "Open"), item("button", "Open"),
      item("textbox", "Email"), item("text", "Email"),
    ];
    expect(resolveTarget(items, parseTarget("Save")).item?.name).toBe("Save");
    expect(resolveTarget(items, parseTarget("save dr")).item?.name).toBe("Save draft");
    // Plain text can be clicked too: nothing has to be "interactive" to be a target.
    expect(resolveTarget(items, parseTarget("Settings")).item?.role).toBe("text");
    const many = resolveTarget(items, parseTarget("Open"));
    expect(many.item).toBeUndefined();
    expect(many.error).toMatch(/^2 elements match "Open": e\d+ button "Open"; e\d+ button "Open"\. Say which by its ref, or add nth\.$/);
    expect(resolveTarget(items, parseTarget("Open"), { nth: 2 }).item?.ref).toBe(items[6]!.ref);
    const typo = resolveTarget(items, parseTarget("Versons"));
    expect(typo.error).toContain('Closest: ');
    expect(typo.error).toContain('link "Versions"');
    expect(resolveTarget(items, parseTarget("Email"), { want: "field" }).item?.role).toBe("textbox");
    expect(resolveTarget(items, parseTarget('link "Save"')).error).toContain('"Save" is on the page as:');
    expect(resolveTarget(items, { ref: "e99999" }).error).toContain("not on the page any more");
    expect(resolveTarget(items, parseTarget('button "Save"')).item?.depth).toBe(1);
  });
});

describe("where files go", () => {
  const project = mkdtempSync(join(tmpdir(), "project-"));
  const other = mkdtempSync(join(tmpdir(), "other-project-"));
  const caller: Caller = { key: "task-abc", label: "A task", taskId: "abc", cwd: project, roots: [project] };

  test("each caller has a folder of its own under the Switchyard home", () => {
    const path = outputPath(caller, "shot", "Checkout page (dark)", "png");
    expect(path.startsWith(join(TEST_HOME, "tools", "task-abc"))).toBe(true);
    expect(path).toMatch(/shot-\w+-checkout-page-dark\.png$/);
    expect(callerDir({ key: "../../evil" })).toBe(join(TEST_HOME, "tools", safeKey("../../evil")));
    expect(safeKey("../../evil")).not.toContain(".");
  });

  test("a copy can be saved inside the caller's project and nowhere else", () => {
    expect(projectPath(caller, "shots/home.png")).toBe(join(project, "shots", "home.png"));
    expect(projectPath(caller, join(project, "a.png"))).toBe(join(project, "a.png"));
    expect(() => projectPath(caller, join(other, "a.png"))).toThrow(PathError);
    expect(() => projectPath(caller, "../outside.png")).toThrow(/outside your project/);
    expect(() => projectPath({ key: "session-x", label: "x", roots: [] }, "a.png")).toThrow(/absolute path/);
  });
});

describe("who is calling", () => {
  const hub = { onSettled: () => {}, get: (id: string) => (id === "t1" ? { id, title: "Build the page", cwd: "C:/work/app", agent: "codex" } : undefined), attachImage: () => ({}) } as any;
  const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
  afterAll(() => box.shutdown());

  test("a worker is its task, whatever it claims; others are the session they name", () => {
    const worker = box.caller({ scope: "t1" }, { id: "someone-else", cwd: "C:/elsewhere" });
    expect(worker.key).toBe("task-t1");
    expect(worker.cwd).toBe("C:/work/app");
    expect(worker.roots).toEqual(["C:/work/app"]);
    const a = box.caller("full", { id: "who-abc", proof: "a".repeat(48), cwd: "C:/work/site", client: "claude" });
    const b = box.caller("full", { id: "who-def", proof: "a".repeat(48), cwd: "C:/work/site", client: "claude" });
    expect(a.key).toBe("session-who-abc");
    expect(a.key).not.toBe(b.key);
    expect(a.label).toBe("claude in site");
    expect(box.caller("full", { id: "../x", proof: "a".repeat(48) }).key).toBe("session-___x");
  });

  test("a session's name belongs to the tools server that proved it first; another that names itself the same gets a key of its own", () => {
    const id = `named-${Date.now().toString(36)}`;
    const mine = box.caller("full", { id, proof: "a".repeat(48) });
    expect(mine.key).toBe(`session-${id}`);
    expect(box.caller("full", { id, proof: "a".repeat(48) }).key).toBe(mine.key);
    const posing = box.caller("full", { id, proof: "b".repeat(48) });
    expect(posing.key).not.toBe(mine.key);
    expect(box.caller("full", { id }).key).toBe(`session-${id}-unproven`);
    expect(box.caller("full", { id, proof: "short" }).key).toBe(`session-${id}-unproven`);
    // The daemon started again still knows whose name it is, and reopens that one's browser for it alone.
    const again = new Toolbox(hub, { notify: () => {}, log: () => {} });
    expect(again.caller("full", { id, proof: "b".repeat(48) }).key).toBe(posing.key);
    expect(again.caller("full", { id, proof: "a".repeat(48) }).key).toBe(mine.key);
    again.shutdown();
  });

  test("a session keeps its name when the agent says which session it is", () => {
    expect(sessionName({ CLAUDE_CODE_SESSION_ID: "edec6bb1-c07b" })).toBe("edec6bb1-c07b");
    expect(sessionName({ SWITCHYARD_SESSION: "coord:1", CLAUDE_CODE_SESSION_ID: "x" })).toBe("coord_1");
    expect(sessionName({}, "123-ab")).toBe("mcp-123-ab");
  });

  test("a question waits for its answer, and only an offered answer is taken", async () => {
    const asks = new Asks();
    const caller: Caller = { key: "task-t1", label: "Build the page", roots: [] };
    const ask = asks.create(caller, { question: "Delete the old exports?", options: ["Yes", "No"] });
    expect(asks.open()).toHaveLength(1);
    expect((await asks.wait(ask.id, 30))?.answer).toBeUndefined();
    const waiting = asks.wait(ask.id, 5000);
    expect(() => asks.answer(ask.id, "Maybe")).toThrow(/Choose one of/);
    asks.answer(ask.id, "Yes");
    expect((await waiting)?.answer).toBe("Yes");
    expect(asks.open()).toHaveLength(0);
    expect(() => asks.answer(ask.id, "No")).toThrow(/answered already/);
  });

  test("tools have unique names, and descriptions an agent can choose by", () => {
    expect(new Set(TOOLS.map((tool) => tool.name)).size).toBe(TOOLS.length);
    // The browser and the small tools stay few; each area (src/toolbox/<area>/) answers for its own.
    expect(TOOLS.filter((tool) => tool.group === "browser" || tool.group === "toolbox").length).toBeLessThanOrEqual(36);
    for (const tool of TOOLS) expect(tool.description.length).toBeGreaterThan(60);
  });
});

describe("where an agent's request may go", () => {
  const me: Caller = { key: "task-h1", label: "t", taskId: "h1", cwd: TEST_HOME, roots: [TEST_HOME] };
  const hops: string[] = [];
  const big = Buffer.alloc(MAX_RESPONSE_BYTES + 1_000_000, 97);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url);
      hops.push(`${req.method} ${url.pathname} ${req.headers.get("authorization") ?? ""}`);
      if (url.pathname === "/to-metadata") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      if (url.pathname === "/to-ipv6-local") return new Response(null, { status: 307, headers: { location: "http://[fe80::1]/" } });
      if (url.pathname === "/to-here") return new Response(null, { status: 303, headers: { location: "/here" } });
      if (url.pathname === "/big") return new Response(big, { headers: { "content-type": "application/octet-stream" } });
      return new Response("arrived");
    },
  });
  const at = `http://127.0.0.1:${server.port}`;
  afterAll(() => server.stop(true));

  test("link-local, unspecified and loopback addresses are told apart in every way they are written", () => {
    for (const address of ["169.254.169.254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "fe80::1", "[fe80::1%12]"]) expect([address, addressKind(address)]).toEqual([address, "link-local"]);
    for (const address of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::1]"]) expect([address, addressKind(address)]).toEqual([address, "loopback"]);
    for (const address of ["0.0.0.0", "::"]) expect(addressKind(address)).toBe("unspecified");
    for (const address of ["10.0.0.1", "192.168.1.5", "8.8.8.8", "2001:db8::1", "fec0::1"]) expect([address, addressKind(address)]).toEqual([address, "other"]);
  });

  test("a secret never goes to this computer, and nothing goes to a link-local address or to Switchyard itself", async () => {
    expect(await failure(refuseNear(new URL("http://169.254.169.254/")))).toContain("link-local");
    expect(await failure(refuseNear(new URL("http://localhost:3000/"), { loopback: false }))).toContain("this computer itself");
    expect(await failure(refuseNear(new URL("http://[::ffff:7f00:1]:3000/"), { loopback: false }))).toContain("this computer itself");
    expect(await failure(refuseNear(new URL("http://0.0.0.0:3000/"), { loopback: false }))).toContain("this computer itself");
    expect(await failure(refuseNear(new URL("http://app.localhost:3000/"), { loopback: false }))).toContain("this computer itself");
    // Allowed, and the address that was checked is where the request goes.
    expect(await refuseNear(new URL("http://localhost:3000/"))).toBe("127.0.0.1");
    const own = await freePort();
    guardOwnPort(own);
    expect(await failure(refuseNear(new URL(`http://localhost:${own}/health`)))).toContain("Switchyard's own address");
    expect(await failure(httpRequest(me, { url: `127.0.0.1:${own}/tasks` }))).toContain("Switchyard's own address");
  });

  test("redirects are followed one at a time, each address checked, and a sign-in is not carried to another site", async () => {
    expect(await failure(httpRequest(me, { url: `${at}/to-metadata` }))).toContain("link-local");
    expect(await failure(httpRequest(me, { url: `${at}/to-ipv6-local`, headers: { Authorization: "Bearer x" } }))).toContain("link-local");
    hops.length = 0;
    const moved = await httpRequest(me, { url: `${at}/to-here`, method: "POST", body: "x" });
    expect(moved.text).toMatch(/^200 .* for GET .*\/here .*after a redirect/);
    expect(hops).toEqual(["POST /to-here ", "GET /here "]);
    const kept = await httpRequest(me, { url: `${at}/to-here`, follow_redirects: false });
    expect(kept.text).toMatch(/^303/);
  });

  test("a body larger than the cap is cut, not read whole", async () => {
    const result = await httpRequest(me, { url: `${at}/big` });
    expect(result.text).toContain("cut at 20.0 MB");
    const file = result.text.match(/All of it: (.*)/)![1]!;
    expect(readFileSync(file).length).toBe(MAX_RESPONSE_BYTES);
  }, 30_000);
});

describe("starting programs without a shell", () => {
  test("an editor's .cmd is passed over for its own program beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "editor-"));
    mkdirSync(join(dir, "Code", "bin"), { recursive: true });
    writeFileSync(join(dir, "Code", "Code.exe"), "");
    writeFileSync(join(dir, "Code", "bin", "code.cmd"), "");
    expect(editorProgram(join(dir, "Code", "bin", "code.cmd"), "VS Code")).toBe(join(dir, "Code", "Code.exe"));
    mkdirSync(join(dir, "Cursor", "resources", "app", "bin"), { recursive: true });
    writeFileSync(join(dir, "Cursor", "Cursor.exe"), "");
    expect(editorProgram(join(dir, "Cursor", "resources", "app", "bin", "cursor.cmd"), "Cursor")).toBe(join(dir, "Cursor", "Cursor.exe"));
    expect(editorProgram(join(dir, "elsewhere", "bin", "code.cmd"), "VS Code")).toBeUndefined();
  });
});

describe("servers agents start", () => {
  const serve = new ServeService();
  const dir = mkdtempSync(join(tmpdir(), "serve-"));
  writeFileSync(join(dir, "server.ts"), 'const s = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response(process.env.GREETING ?? "hi") }); console.log(`listening on http://localhost:${s.port}`);');
  writeFileSync(join(dir, "fail.ts"), 'console.error("cannot find the config"); process.exit(3);');
  const caller: Caller = { key: "task-s1", label: "t", taskId: "s1", cwd: dir, roots: [dir] };
  afterAll(() => serve.shutdown());

  test("a free port is free, and a taken one is passed over", async () => {
    const port = await freePort();
    const holder = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("x") });
    const next = await freePort(port);
    holder.stop(true);
    expect(next).not.toBe(port);
    expect(next).toBeGreaterThan(1023);
  });

  test("settings written before a command are taken off it", () => {
    expect(splitEnvPrefix('DEMO=1 NAME="a b" bun dev/ui-dev.ts --x=1')).toEqual({ env: { DEMO: "1", NAME: "a b" }, command: "bun dev/ui-dev.ts --x=1" });
    expect(splitEnvPrefix("bun run dev")).toEqual({ env: {}, command: "bun run dev" });
    expect(printedUrl("  ➜  Local:   \u001b[36mhttp://localhost:5173/\u001b[39m")).toBe("http://localhost:5173/");
    expect(printedUrl("ready")).toBeUndefined();
  });

  test("starts on a free port, waits until it answers, keeps its output, and stops with the task", async () => {
    const bun = JSON.stringify(process.execPath);
    const started = await serve.start(caller, { command: `GREETING=hello ${bun} server.ts`, name: "web" });
    expect(started.text).toMatch(/^"web" is up at http:\/\/127\.0\.0\.1:\d+ after/);
    expect(started.text).toContain("is stopped when your task ends");
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(started.text)![0];
    expect(await (await fetch(url)).text()).toBe("hello");
    expect((await serve.start(caller, { command: `${bun} server.ts`, name: "web" })).text).toContain("already running");
    expect(serve.logs(caller, {}).text).toContain("listening on http://localhost:");
    expect(serve.waitsFor("s1")).toMatchObject([{ kind: "command", background: true }]);
    expect(serve.waitsFor("s1")[0]!.label).toMatch(/^Serving web on :\d+$/);
    // Another caller neither sees it nor can stop it.
    const stranger: Caller = { key: "task-s2", label: "u", roots: [] };
    expect(serve.logs(stranger, {}).text).toContain("started nothing");
    expect(await failure(serve.stop(stranger, { name: "web" }))).toMatch(/nothing called "web"/);
    expect(await serve.stopFor("task-s1")).toBe(1);
    expect(serve.waitsFor("s1")).toEqual([]);
    await Bun.sleep(300);
    expect(await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => "up", () => "down")).toBe("down");
  }, 60_000);

  test("a wrong ready_log is told before anything starts", async () => {
    const said = await failure(serve.start(caller, { command: `${JSON.stringify(process.execPath)} server.ts`, name: "badlog", ready_log: "up(" }));
    expect(said).toContain("ready_log is not a regular expression");
    expect(said).toContain("Nothing was started");
    expect(serve.waitsFor("s1")).toEqual([]);
  });

  test("a command that ends at once is an error with its output", async () => {
    expect(await failure(serve.start(caller, { command: `${JSON.stringify(process.execPath)} fail.ts`, name: "broken", timeout_seconds: 20 }))).toMatch(/ended right away with code 3[\s\S]*cannot find the config/);
  }, 40_000);
});

describe("a worker's tools end with its task", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-"));
  writeFileSync(join(dir, "server.ts"), 'const s = Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("<h1>Worker page</h1>", { headers: { "content-type": "text/html" } }) }); console.log("up", s.port);');
  const attached: string[] = [];
  const earlier: string[] = [];
  const hub = {
    onSettled: (task: { id: string }) => void earlier.push(task.id),
    get: (id: string) => ({ id, title: "Build the page", cwd: dir, agent: "claude" }),
    attachImage: (id: string, path: string, caption: string) => void attached.push(`${id}:${caption}:${existsSync(path)}`),
  } as any;
  const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
  afterAll(() => box.shutdown());

  browserTest("its server shows as a wait, its screenshot joins its report, and both go when the task is done", async () => {
    // What the daemon does with a call that carries a worker's token for task w1.
    const worker = box.caller({ scope: "w1" }, { id: "not-me" });
    const started = await box.call("serve_start", worker, { command: `${JSON.stringify(process.execPath)} server.ts`, name: "web" });
    expect(started.isError).toBeFalsy();
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(started.text)![0];
    expect(box.waitsFor("w1")[0]?.label).toMatch(/^Serving web on :\d+$/);
    const checked = await box.call("browser_check", worker, { url, caption: "The worker's page" });
    expect(checked.text).toContain("Added to your task's report.");
    expect(attached).toEqual(["w1:The worker's page:true"]);
    expect(box.view().browsers.map((view) => view.key)).toEqual(["task-w1"]);
    // A mistake comes back as an answer the agent can act on, not as a failed request.
    expect(await box.call("browser_click", worker, { target: "No such thing", timeout_seconds: 0.2 })).toMatchObject({ isError: true });
    expect((await box.call("nothing_like_it", worker, {})).text).toContain('There is no tool "nothing_like_it"');

    // Still working: nothing is taken away. Done: the server goes at once, and whoever listened before still hears.
    hub.onSettled({ id: "w1", status: "working" });
    expect(box.waitsFor("w1")).toHaveLength(1);
    hub.onSettled({ id: "w1", status: "done" });
    expect(earlier).toEqual(["w1", "w1"]);
    await Bun.sleep(1500);
    expect(box.waitsFor("w1")).toEqual([]);
    expect(await fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => "up", () => "down")).toBe("down");
  }, 90_000);
});

describe("registering the tools server", () => {
  const command = ["C:\\Program Files\\Switchyard\\switchyardd.exe", "tools", "mcp"];

  test("Claude Code and Cursor: one entry added, the rest untouched, twice changes nothing", () => {
    const original = `${JSON.stringify({ numStartups: 5, mcpServers: { playwright: { command: "npx", args: ["@playwright/mcp@latest"] } }, projects: { "C:/x": { mcpServers: {} } } }, null, 2)}\n`;
    const added = withJsonServer(original, "mcpServers", SERVER_NAME, { type: "stdio", command: command[0], args: command.slice(1), env: {} });
    const data = JSON.parse(added);
    expect(data.mcpServers[SERVER_NAME].command).toBe(command[0]);
    expect(data.mcpServers.playwright).toEqual({ command: "npx", args: ["@playwright/mcp@latest"] });
    expect(data.numStartups).toBe(5);
    expect(withJsonServer(added, "mcpServers", SERVER_NAME, data.mcpServers[SERVER_NAME])).toBe(added);
    expect(withoutJsonServer(added, "mcpServers", SERVER_NAME)).toBe(original);
    expect(withoutJsonServer(original, "mcpServers", SERVER_NAME)).toBe(original);
    expect(() => withJsonServer("{ not json", "mcpServers", SERVER_NAME, {})).toThrow(/left alone/);
    expect(JSON.parse(withJsonServer("", "mcpServers", SERVER_NAME, { command: "x" })).mcpServers[SERVER_NAME]).toEqual({ command: "x" });
  });

  test("Codex: its own table added, replaced and removed, other tables and comments kept", () => {
    const original = 'model = "gpt-5"\n\n# my servers\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp@latest"]\n\n[profiles.fast]\nmodel = "o4"\n';
    const added = withCodexServer(original, SERVER_NAME, command);
    expect(added.startsWith(original)).toBe(true);
    expect(added).toContain('[mcp_servers.switchyard-tools]\ncommand = "C:\\\\Program Files\\\\Switchyard\\\\switchyardd.exe"\nargs = ["tools", "mcp"]');
    expect(withCodexServer(added, SERVER_NAME, command)).toBe(added);
    const moved = withCodexServer(added, SERVER_NAME, ["bun", "cli.ts", "tools", "mcp"]);
    expect(moved).toContain('command = "bun"');
    expect(moved.match(/\[mcp_servers\.switchyard-tools\]/g)).toHaveLength(1);
    expect(withoutCodexServer(moved, SERVER_NAME).trimEnd()).toBe(original.trimEnd());
    // In the middle of the file, with a sub-table of its own: all of it goes, nothing else.
    const middle = `[a]\nx = 1\n\n[mcp_servers.switchyard-tools]\ncommand = "old"\n\n[mcp_servers.switchyard-tools.env]\nA = "1"\n\n[b]\ny = 2\n`;
    expect(withoutCodexServer(middle, SERVER_NAME)).toBe("[a]\nx = 1\n\n[b]\ny = 2\n");
    expect(withCodexServer(middle, SERVER_NAME, command)).toContain("[b]\ny = 2\n");
    expect(withCodexServer("a = 1\r\n", SERVER_NAME, command)).toContain("\r\n[mcp_servers.switchyard-tools]\r\n");
  });

  test("Zed: edited as text, so comments and layout stay", () => {
    const original = '// my settings\n{\n  "theme": "One Dark", // dark\n  "context_servers": {\n    "switchyard": { "enabled": true, "command": "a", "args": ["mcp"] }\n  },\n  "tab_size": 2,\n}\n';
    const entry = { enabled: true, command: command[0], args: command.slice(1), env: {} };
    const added = withJsoncServer(original, "context_servers", SERVER_NAME, entry);
    expect(added).toContain("// my settings");
    expect(added).toContain('"theme": "One Dark", // dark');
    expect(added).toContain('"switchyard": { "enabled": true, "command": "a", "args": ["mcp"] }');
    expect(added).toContain('"switchyard-tools": {"enabled":true');
    expect(withJsoncServer(added, "context_servers", SERVER_NAME, entry)).toBe(added);
    expect(withoutJsoncServer(added, "context_servers", SERVER_NAME)).toBe(original);
    const bare = withJsoncServer('{\n  "theme": "x"\n}\n', "context_servers", SERVER_NAME, entry);
    expect(bare).toContain('"theme": "x"');
    expect(withoutJsoncServer(bare, "context_servers", SERVER_NAME)).toContain('"context_servers": {');
    expect(() => withJsoncServer('{ "context_servers": [] }', "context_servers", SERVER_NAME, entry)).toThrow(/left alone/);
  });

  test("install and remove on copies of the four files, with a backup and a pointer to Playwright", () => {
    const home = mkdtempSync(join(tmpdir(), "agents-home-"));
    for (const dir of [".codex", ".cursor", "Zed"]) mkdirSync(join(home, dir));
    const paths: TargetPaths = { claude: join(home, ".claude.json"), codex: join(home, ".codex", "config.toml"), cursor: join(home, ".cursor", "mcp.json"), zed: join(home, "Zed", "settings.json") };
    const before = {
      claude: '{\n  "mcpServers": {\n    "playwright": {\n      "command": "npx",\n      "args": [\n        "@playwright/mcp@latest"\n      ]\n    }\n  }\n}\n',
      codex: 'model = "gpt-5"\n',
      zed: '{\n  // servers\n  "context_servers": {}\n}\n',
    };
    writeFileSync(paths.claude, before.claude);
    writeFileSync(paths.codex, before.codex);
    writeFileSync(paths.zed, before.zed);
    // Cursor is not set up here: it gets no file.
    const status = toolsetup.status(command, paths);
    expect(status.map((target) => [target.id, target.present, target.installed])).toEqual([["claude", true, false], ["codex", true, false], ["cursor", false, false], ["zed", true, false]]);
    expect(status[0]!.playwright).toBe("playwright");
    expect(status[0]!.playwrightHint).toContain("claude mcp remove playwright");

    const installed = toolsetup.install(command, undefined, paths);
    expect(installed.targets.filter((target) => target.current).map((target) => target.id)).toEqual(["claude", "codex", "zed"]);
    expect(existsSync(paths.cursor)).toBe(false);
    expect(readFileSync(`${paths.claude}.before-switchyard-tools`, "utf8")).toBe(before.claude);
    expect(JSON.parse(readFileSync(paths.claude, "utf8")).mcpServers.playwright.command).toBe("npx");
    expect(toolsetup.install(command, undefined, paths).changes.every((line) => /already registered/.test(line))).toBe(true);
    // Moved to another place: the entry is replaced, not doubled.
    const moved = toolsetup.install(["D:\\sy\\switchyardd.exe", "tools", "mcp"], ["codex"], paths);
    expect(moved.changes).toHaveLength(1);
    expect(readFileSync(paths.codex, "utf8").match(/switchyard-tools/g)).toHaveLength(1);
    expect(toolsetup.status(command, paths)[1]).toMatchObject({ installed: true, current: false });

    const removed = toolsetup.remove(undefined, paths);
    expect(removed.targets.some((target) => target.installed)).toBe(false);
    expect(readFileSync(paths.claude, "utf8")).toBe(before.claude);
    expect(readFileSync(paths.codex, "utf8").trimEnd()).toBe(before.codex.trimEnd());
    expect(readFileSync(paths.zed, "utf8")).toBe(before.zed);
    expect(toolsetup.install(command, ["cursor"], paths).changes[0]).toContain("not set up on this computer");
    expect(() => toolsetup.install(command, ["emacs"], paths)).toThrow(/not one of/);
  });

  test("a flag the command does not know, or --help, changes no program's settings", () => {
    // The CLI runs with its home folder here, so it can only ever reach these files.
    const home = mkdtempSync(join(tmpdir(), "switchyard-cli-"));
    const appData = join(home, "AppData", "Roaming");
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(appData, "Zed"), { recursive: true });
    const claude = '{\n  "mcpServers": {}\n}\n';
    writeFileSync(join(home, ".claude.json"), claude);
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n');
    const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: appData };
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, cli, "tools", ...args], { env, stdout: "pipe", stderr: "pipe" });

    const help = run("install", "--help");
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("switchyard tools install");
    const dry = run("install", "--dry-run");
    expect(dry.exitCode).toBe(2);
    expect(dry.stderr.toString()).toContain("--dry-run");
    expect(run("remove", "-h").exitCode).toBe(0);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(claude);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe('model = "gpt-5"\n');
    expect(existsSync(join(home, ".claude.json.before-switchyard-tools"))).toBe(false);
  });
});

describe("the browser", () => {
  const rows = Array.from({ length: 30 }, (_, i) => `<li><span>Row ${i}</span> <button>Open</button> <button>Delete</button></li>`).join("");
  const html = `<!doctype html><html lang="en"><head><title>Test page</title></head><body>
    <nav aria-label="Sidebar"><a href="#map">Map</a> <a href="#versions">Versions</a>
      <div style="cursor:pointer" onclick="document.getElementById('out').textContent='opened settings'">Settings</div></nav>
    <main><h1>Hello</h1><p id="out">nothing yet</p>
      <label>Email <input type="email" id="email"></label>
      <label><input type="checkbox" id="news"> Newsletter</label>
      <select aria-label="Plan"><option>Free</option><option>Pro</option></select>
      <button onclick="document.getElementById('out').textContent='saved '+document.getElementById('email').value+' '+document.getElementById('news').checked; console.error('boom')">Save</button>
      <button onclick="fetch('/missing.json')">Load</button>
      <button id="ask" onclick="document.getElementById('out').textContent = confirm('Sure?') ? 'confirmed' : 'declined'">Ask</button>
      <button id="covered">Covered</button><div id="cover" style="position:absolute;width:80px;height:30px">Banner</div>
      <button onclick="document.cookie='who='+location.port; localStorage.setItem('k','v'); document.getElementById('out').textContent='cookie set'">Sign in</button>
      <ul>${rows}</ul></main>
    <script>
      addEventListener('hashchange', () => { document.querySelector('h1').textContent = 'At ' + location.hash; });
      const covered = document.getElementById('covered').getBoundingClientRect();
      Object.assign(document.getElementById('cover').style, { left: covered.left + 'px', top: (covered.top + scrollY) + 'px' });
    </script></body></html>`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (new URL(req.url).pathname === "/" ? new Response(html, { headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 })) });
  const url = `http://127.0.0.1:${server.port}/`;
  const project = mkdtempSync(join(tmpdir(), "browser-project-"));
  const attached: string[] = [];
  const browser = new BrowserService({ attach: (taskId, path, caption) => (attached.push(`${taskId}:${caption}:${existsSync(path)}`), "Added to your task's report.") });
  const a: Caller = { key: "task-a", label: "A", taskId: "a", cwd: project, roots: [project] };
  const b: Caller = { key: "session-b", label: "B", cwd: project, roots: [project] };
  afterAll(() => {
    browser.shutdown();
    server.stop(true);
  });

  browserTest("opens a page compactly, follows a hash, clicks by text, and says what changed", async () => {
    const opened = await browser.open(a, { url });
    expect(opened.text).toContain('"Test page" http://127.0.0.1:');
    expect(opened.text).toMatch(/\[navigation "Sidebar"\]\n  e\d+ link "Map"/);
    expect(opened.text).toMatch(/e\d+ textbox "Email" = "" \[email\]/);
    expect(opened.text).toMatch(/… 27 more like these/);
    expect(tokens(opened.text)).toBeLessThan(450);
    // Going to another part of the same page changes it in place; no load is waited for.
    await browser.open(a, { url: `${url}#versions`, snapshot: false });
    expect((await browser.find(a, { role: "heading" })).text).toContain("At #versions");
    // A plain div made to be clicked is a target like any button, by the words on it.
    const clicked = await browser.click(a, { target: "Settings" });
    expect(clicked.text).toMatch(/^Clicked e\d+ div "Settings"\.\nChanged:\n~ "nothing yet" -> "opened settings"$/);
    expect(await failure(browser.click(a, { target: "Open" }))).toMatch(/30 elements match "Open": e\d+ button "Open" in main;/);
    expect(await failure(browser.click(a, { target: "Versons", timeout_seconds: 0.2 }))).toMatch(/Closest: e\d+ link "Versions"/);
    expect(await failure(browser.click(a, { target: "Covered", timeout_seconds: 0.6 }))).toMatch(/it is covered by .*Banner/);
    expect((await browser.click(a, { target: "Covered", force: true })).text).toContain("Clicked");
  }, 90_000);

  browserTest("fills a form in one call, and reports console errors and failed requests by itself", async () => {
    const filled = await browser.fill(a, { fields: [{ target: "Email", value: "a@b.c" }, { target: "Newsletter", value: true }, { target: "Plan", value: "pro" }], submit: 'button "Save"' });
    expect(filled.text).toContain('Typed "a@b.c" into');
    expect(filled.text).toContain('Chose "Pro" in');
    expect(filled.text).toContain('-> "saved a@b.c true"');
    expect(filled.text).toMatch(/Console: 1 error since your last call\. boom/);
    const loaded = await browser.click(a, { target: "Load" });
    expect(loaded.text).toMatch(/Requests: 1 failed\. GET \/missing\.json 404/);
    expect((await browser.console(a, { level: "error" })).text).toContain("ERROR boom");
    expect((await browser.network(a, { failed: true, url: "missing" })).text).toMatch(/#\d+ 404 GET \/missing\.json fetch/);
    // A dialog never hangs the page: it is answered, and the caller is told.
    const asked = await browser.click(a, { target: "#ask" });
    expect(asked.text).toContain('The page showed a confirm "Sure?"; it was accepted.');
    expect(asked.text).toContain("confirmed");
    expect((await browser.evaluate(a, { code: "() => document.querySelectorAll('li').length" })).text).toBe("30");
    expect((await browser.evaluate(a, { code: "(el) => el.tagName", target: "Email" })).text).toBe("INPUT");
  }, 90_000);

  browserTest("pictures go to the caller's own folder, come back inline, and join the task's report", async () => {
    const shot = await browser.screenshot(a, { viewports: ["desktop", "phone"], caption: "The form" });
    expect(shot.images).toHaveLength(2);
    for (const image of shot.images!) {
      expect(image.path.startsWith(join(TEST_HOME, "tools", "task-a"))).toBe(true);
      expect(readFileSync(image.path).subarray(1, 4).toString()).toBe("PNG");
      expect(image.mime).toBe("image/jpeg");
      expect(image.data!.length).toBeGreaterThan(1000);
    }
    expect(shot.text).toContain("The form (phone)");
    expect(shot.text).toContain("390x844");
    expect(attached).toEqual(["a:The form (desktop):true", "a:The form (phone):true"]);
    const copy = await browser.screenshot(a, { target: 'button "Save"', save_to: "shots/save.png", attach: false });
    expect(existsSync(join(project, "shots", "save.png"))).toBe(true);
    expect(copy.text).toMatch(/\(\d\dx\d\d, /);
    expect(await failure(browser.screenshot(a, { save_to: join(tmpdir(), "..", "elsewhere.png") }))).toMatch(/outside your project/);
    expect(await failure(browser.open(a, { url: "C:/Windows/win.ini" }))).toMatch(/files from your own project only/);
  }, 90_000);

  browserTest("a page of the project cannot lead the browser to a file outside it", async () => {
    // A caller of its own, so the other tests' page stays as it is.
    const c: Caller = { key: "task-c", label: "C", taskId: "c", cwd: project, roots: [project] };
    const outside = mkdtempSync(join(tmpdir(), "browser-outside-"));
    writeFileSync(join(outside, "private.html"), "<p>OUTSIDE-ONLY</p>");
    const away = pathToFileURL(join(outside, "private.html")).href;
    writeFileSync(join(project, "local.html"), `<a id="go" href="${away}">away</a><p>LOCAL-PAGE</p>`);
    await browser.open(c, { url: join(project, "local.html"), snapshot: false });
    // By a link, and by the page's own script.
    await browser.click(c, { target: "css=#go" }).catch(() => undefined);
    await browser.evaluate(c, { code: `() => { location.href = ${JSON.stringify(away)}; }` }).catch(() => undefined);
    await Bun.sleep(800);
    const seen = (await browser.evaluate(c, { code: "() => location.href + ' ' + document.body.innerText" })).text;
    expect(seen).not.toContain("OUTSIDE-ONLY");
    expect(await failure(browser.open(c, { url: away }))).toMatch(/files from your own project only/);
    await browser.close(c.key, true);
  }, 90_000);

  browserTest("a page of the project cannot open a file outside it in a new tab, by itself or inside another (round 9)", async () => {
    const d: Caller = { key: "task-d", label: "D", taskId: "d", cwd: project, roots: [project] };
    const outside = mkdtempSync(join(tmpdir(), "browser-outside-"));
    writeFileSync(join(outside, "private.txt"), "OUTSIDE-ONLY");
    const away = pathToFileURL(join(outside, "private.txt")).href;
    // A page of the project that opens the file, and one that holds it in a frame, each in a new tab
    // the moment it loads: before the new tab is attached and its requests are held.
    writeFileSync(join(project, "framed.html"), `<iframe src="${away}"></iframe><p>FRAMED</p>`);
    writeFileSync(join(project, "opener.html"), `<p>OPENER</p><script>window.open(${JSON.stringify(away)}); window.open("framed.html");</script>`);
    await browser.open(d, { url: join(project, "opener.html"), snapshot: false });
    await Bun.sleep(1500);
    const session = browser.current("task-d")!;
    for (const tab of session.tabs) {
      const seen = (await browser.evaluate(d, { tab: tab.id, code: "() => location.href + ' ' + document.body.innerText + [...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument?.body?.innerText ?? ''; } catch { return ''; } }).join(' ')" }).catch((err) => ({ text: String(err?.message ?? err) }))).text;
      expect([tab.url, seen]).toEqual([tab.url, expect.not.stringContaining("OUTSIDE-ONLY")]);
      expect(tab.url).not.toContain("private.txt");
      const shot = await browser.snapshot(d, { tab: tab.id }).catch((err) => ({ text: String(err?.message ?? err) }));
      expect(shot.text).not.toContain("OUTSIDE-ONLY");
    }
    expect(session.tabs.some((tab) => tab.url.endsWith("framed.html"))).toBe(false);
    await browser.close(d.key, true);
  }, 90_000);

  browserTest("compares before and after, and checks accessibility", async () => {
    expect((await browser.diff(a, { action: "baseline" })).text).toContain('as "default"');
    expect((await browser.diff(a, { action: "compare" })).text).toContain("No visible difference");
    await browser.click(a, { target: "css=#news" });
    const compared = await browser.diff(a, { action: "compare" });
    expect(compared.text).toMatch(/% of the picture differs/);
    expect(compared.text).toContain("no longer checked");
    expect(compared.images?.[0]?.path).toMatch(/diff-.*\.png$/);
    const audit = await browser.a11y(a, {});
    expect(audit.text).toMatch(/Accessibility \(axe-core, WCAG AA\)/);
  }, 90_000);

  browserTest("two callers cannot see each other's tabs, cookies or storage", async () => {
    await browser.click(a, { target: "Sign in" });
    expect((await browser.storage(a, { kind: "cookies" })).text).toContain("who = ");
    expect((await browser.tabs(b, {})).text).toContain("no browser open");
    await browser.open(b, { url, snapshot: false });
    const tabsB = (await browser.tabs(b, {})).text;
    const tabsA = (await browser.tabs(a, {})).text;
    expect(tabsB.match(/^\*? ?\s*t\d/gm)).toHaveLength(1);
    expect(tabsA.match(/^\*? ?\s*t\d/gm)).toHaveLength(1);
    // The same site, opened by another caller, knows nothing of the first one's sign-in.
    expect((await browser.storage(b, { kind: "cookies" })).text).toContain("No cookies");
    expect((await browser.storage(b, { kind: "local" })).text).toContain("localStorage is empty");
    expect((await browser.storage(a, { kind: "local", name: "k" })).text).toBe("v");
    // One caller's tab id means nothing to the other, and closing one browser leaves the other alone.
    expect(await failure(browser.snapshot(b, { tab: "t9" }))).toMatch(/You have no tab t9/);
    expect(browser.views().map((view) => view.key).sort()).toEqual(["session-b", "task-a"]);
    const seen = (await browser.frame("task-a"))!;
    expect(seen.mime).toBe("image/jpeg");
    // The picture and the part of the page it shows have the same shape, so a click on one can be found on the other.
    expect(seen.page.width / seen.page.height).toBeCloseTo(seen.width / seen.height, 1);
    expect(seen.user).toBe(false);
    await browser.tabs(b, { action: "close_all" });
    expect(browser.has("session-b")).toBe(false);
    expect((await browser.snapshot(a, { text: "none" })).text).toContain('button "Save"');
  }, 90_000);
  // What made the restart test fail on a slow machine: the old browser still held the profile.
  browserTest("a browser started while the last one on its profile is still closing waits for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchyard-profile-"));
    const first = await launchBrowser(dir);
    setTimeout(() => {
      first.cdp.close();
      first.kill();
    }, 800);
    const second = await launchBrowser(dir);
    try {
      expect(second.pid).not.toBe(first.pid);
      expect(second.product).toBe(first.product);
    } finally {
      second.cdp.close();
      second.kill();
    }
  }, 60_000);

  browserTest("after a restart of the service, a caller's page and cookies are there again", async () => {
    await browser.open(a, { url, snapshot: false });
    await browser.evaluate(a, { code: "() => { document.cookie = 'kept=yes; max-age=3600'; }" });
    await Bun.sleep(2500); // what is open is written down a moment after it changes
    browser.shutdown();
    const next = new BrowserService({});
    try {
      const again = await next.snapshot(a, { text: "none" });
      expect(again.text).toContain("Switchyard was restarted");
      expect(again.text).toContain('button "Save"');
      expect((await next.storage(a, { kind: "cookies" })).text).toContain("kept = yes");
    } finally {
      next.shutdown();
    }
  }, 90_000);
});

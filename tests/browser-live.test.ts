// Downloads, the live view with the user's hands in it, values an agent may type and not see, and
// flows kept as scripts: against a real headless browser and a small local page.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserService } from "../src/toolbox/browser";
import { safeName } from "../src/toolbox/browser-downloads";
import { playwright } from "../src/toolbox/browser-scripts";
import { findBrowser } from "../src/toolbox/cdp";
import { SCRIPTS_DIR, TOOLS_DIR, pruneOutputs, type Caller } from "../src/toolbox/outputs";
import { TOOLS } from "../src/toolbox/tools";

const failure = (call: Promise<unknown>): Promise<string> => call.then(() => "it did not fail", (err) => String(err?.message ?? err));
const until = async (what: () => unknown, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await what()) return;
  throw new Error("it did not happen");
};
const browserTest = findBrowser() ? test : test.skip;

test("a download's name cannot leave its folder or name a device", () => {
  expect(safeName("..\\..\\evil.exe")).toBe("evil.exe");
  expect(safeName("a/b/report: final?.pdf")).toBe("report_ final_.pdf");
  expect(safeName("con.txt")).toBe("_con.txt");
  expect(safeName("...")).toBe("download");
  expect(safeName(`${"x".repeat(300)}.csv`)).toHaveLength(124);
});

test("saved scripts are not cleaned up with the folders of callers long gone", () => {
  mkdirSync(SCRIPTS_DIR, { recursive: true });
  mkdirSync(join(TOOLS_DIR, "session-old"), { recursive: true });
  pruneOutputs(Date.now() + 30 * 86_400_000);
  expect(existsSync(SCRIPTS_DIR)).toBe(true);
  expect(existsSync(join(TOOLS_DIR, "session-old"))).toBe(false);
});

test("the new tools say how much they can change", () => {
  const risks = Object.fromEntries(TOOLS.filter((tool) => ["browser_attach", "browser_detach", "browser_handoff", "browser_downloads", "browser_script"].includes(tool.name)).map((tool) => [tool.name, tool.risk ?? "act"]));
  expect(risks).toEqual({ browser_attach: "outward", browser_detach: "act", browser_handoff: "act", browser_downloads: "act", browser_script: "act" });
});

describe("in the browser", () => {
  let release: () => void = () => {};
  const site = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/report.csv") return new Response("a,b\n1,2\n", { headers: { "content-disposition": 'attachment; filename="report.csv"' } });
      if (path === "/slow.bin") return new Response(new ReadableStream({ start: (controller) => { controller.enqueue(new Uint8Array(200_000)); release = () => { controller.enqueue(new Uint8Array(100_000)); controller.close(); }; } }), { headers: { "content-disposition": "attachment; filename=slow.bin", "content-length": "300000" } });
      if (path === "/echo") return Response.json({ got: new URL(req.url).search });
      return new Response(`<!doctype html><title>Shop</title><h1>Shop</h1><p id="out">nothing</p>
        <a href="/report.csv">Report</a> <a href="/slow.bin">Slow</a>
        <label>Email <input id="email" type="email"></label> <label>Password <input type="password" id="pw"></label> <label>API key <input id="key"></label>
        <button onclick="document.getElementById('out').textContent='in as '+document.getElementById('email').value+' '+document.getElementById('pw').value.length">Sign in</button>
        <ul><li><button onclick="document.getElementById('out').textContent='first'">Add</button></li><li><button onclick="document.getElementById('out').textContent='second'">Add</button></li></ul>
        <span id="plain" style="cursor:pointer;display:inline-block;width:30px;height:20px" onclick="document.getElementById('out').textContent='plain'"></span>
        <button onclick="console.error('key is '+document.getElementById('key').value); document.getElementById('out').textContent='key '+document.getElementById('key').value; fetch('/echo?k='+encodeURIComponent(document.getElementById('key').value))">Use key</button>`, { headers: { "content-type": "text/html" } });
    },
  });
  const url = `http://127.0.0.1:${site.port}/`;
  const project = mkdtempSync(join(tmpdir(), "live-project-"));
  const browser = new BrowserService({});
  const a: Caller = { key: "task-a", label: "A", taskId: "a", cwd: project, roots: [project], client: "claude" };
  afterAll(() => {
    browser.shutdown();
    site.stop(true);
  });
  const out = async () => (await browser.evaluate(a, { code: "() => document.getElementById('out').textContent" })).text.split("\n")[0];

  browserTest("a download is followed, waited for under its own name, and saved into the project", async () => {
    await browser.open(a, { url, snapshot: false });
    expect((await browser.downloads.tool(a, { action: "list" })).text).toContain("Nothing has been downloaded");
    await browser.click(a, { target: "Report" });
    const got = await browser.downloads.tool(a, { action: "wait", save_to: "data/" });
    expect(got.text).toContain('Downloaded "report.csv" (8 B)');
    expect(readFileSync(join(project, "data", "report.csv"), "utf8")).toBe("a,b\n1,2\n");
    await browser.click(a, { target: "Slow" });
    await until(() => browser.extras().downloads[0]?.received);
    expect(browser.extras().downloads).toMatchObject([{ id: "d2", name: "slow.bin", state: "running" }]);
    expect((await browser.downloads.tool(a, { action: "wait", timeout_seconds: 0.2 })).text).toContain("Still coming: d2");
    expect(await failure(browser.downloads.tool(a, { action: "save", id: "d2", save_to: "x.bin" }))).toContain("still coming");
    release();
    expect((await browser.downloads.tool(a, { action: "wait", id: "d2" })).text).toContain("293 KB");
    await browser.click(a, { target: "Report" });
    expect((await browser.downloads.tool(a, { action: "wait" })).text).toContain("report (2).csv");
    expect((await browser.downloads.tool(a, { action: "list" })).text.split("\n")).toHaveLength(3);
    expect(await failure(browser.downloads.tool(a, { action: "save", save_to: "C:/Windows/Temp/x.csv" }))).toContain("outside your project");
  }, 60_000);

  browserTest("the user sees the page live and can take it over; the agent waits meanwhile", async () => {
    expect(browser.live.stream("nobody")).toBeUndefined();
    const reader = browser.live.stream("task-a")!.body!.getReader();
    let text = "";
    let open = true;
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      open = false;
    })();
    const frames = () => text.match(/^event: frame$/gm)?.length ?? 0;
    await until(() => frames() >= 1 && text.includes('"title":"Shop"'));
    const frame = JSON.parse(/event: frame\ndata: (.*)\n/.exec(text)![1]!);
    expect(Buffer.from(frame.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    expect([frame.width, frame.height]).toEqual([1280, 800]);
    // The user clicks where the picture shows "Sign in", and types.
    const place = async (selector: string) => JSON.parse((await browser.evaluate(a, { code: `() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); }` })).text.split("\n")[0]!) as [number, number];
    const [ex, ey] = await place("#email");
    const [bx, by] = await place("button");
    const before = frames();
    await browser.live.input({ key: "task-a", type: "click", x: ex, y: ey });
    await browser.live.input({ key: "task-a", type: "text", text: "ann@b.c" });
    await browser.live.input({ key: "task-a", type: "key", keys: "Tab" });
    await browser.live.input({ key: "task-a", type: "click", x: bx, y: by });
    // Looking is still allowed; clicking waits until the user lets go.
    expect((await browser.snapshot(a, {})).text).toContain("in as ann@b.c 0");
    await until(() => frames() > before && /"user":true/.test(text));
    await browser.live.input({ key: "task-a", type: "take" });
    const started = Date.now();
    const click = browser.click(a, { target: "Add", nth: 2 });
    await Bun.sleep(600);
    expect(await browser.live.input({ key: "task-a", type: "release" })).toEqual({ ok: true, user: false });
    const clicked = await click;
    expect(Date.now() - started).toBeGreaterThan(550);
    expect(clicked.text).toMatch(/Waited .*: the user was using this tab/);
    expect(clicked.text).toContain('-> "second"');
    // Held for longer than the agent waits, nothing is done.
    await browser.live.input({ key: "task-a", type: "take" });
    const session = browser.current("task-a")!;
    expect(await failure(browser.yieldTab(session, session.active!, 300))).toContain("The user is using this tab");
    await browser.live.input({ key: "task-a", type: "release" });
    expect(await failure(browser.live.input({ key: "task-a", type: "click" }))).toContain("Give x and y");
    expect(await failure(browser.live.input({ key: "task-a", type: "fly" }))).toContain("not something to do");
    // The kill switch: the agent may look, not act; the user's own hands still work.
    browser.frozen = true;
    expect(await failure(browser.click(a, { target: "Sign in" }))).toContain("stopped all agents");
    expect((await browser.live.input({ key: "task-a", type: "move", x: 5, y: 5 })).ok).toBe(true);
    browser.frozen = false;
    await browser.live.input({ key: "task-a", type: "release" });
    await reader.cancel();
    await until(() => !session.active!.casting);
    expect(open).toBe(false);
  }, 60_000);

  browserTest("a secret put into a page appears in nothing the agent reads, nor in files its browser writes", async () => {
    await browser.open(a, { url, snapshot: false });
    const secret = "sk-Very/Secret+123";
    // As secret_fill (src/toolbox/secrets) does it: the toolbox's redactor is not here, so this is the browser's own hiding.
    const { origin } = new URL(url);
    const filled = await browser.fillSecret(a, { target: "API key", tab: "t1", origin, value: secret, dots: true });
    expect(filled.field).toContain("API key");
    const answers = [
      JSON.stringify(filled), (await browser.snapshot(a, { text: "full" })).text, (await browser.click(a, { target: "Use key" })).text, (await browser.console(a, {})).text,
      (await browser.network(a, {})).text, (await browser.evaluate(a, { code: "() => document.getElementById('key').value + location.port" })).text,
      (await browser.find(a, { text: "key" })).text, browser.views()[0]!.lastAction ?? "", JSON.stringify(browser.current("task-a")!.steps),
    ];
    const number = /#(\d+) .*echo/.exec(answers[4]!)![1];
    const body = await browser.network(a, { body_of: Number(number) });
    answers.push(body.text, readFileSync(/All of it: (.*)$/m.exec(body.text)![1]!, "utf8"));
    for (const answer of answers) for (const form of [secret, encodeURIComponent(secret)]) expect(answer).not.toContain(form);
    expect(answers[1]).toContain("•••");
    // The page has it, and shows dots.
    expect((await browser.evaluate(a, { code: `() => document.getElementById('key').value.length + ' ' + getComputedStyle(document.getElementById('key')).webkitTextSecurity` })).text).toBe(`${secret.length} disc`);
    const session = browser.current("task-a")!;
    expect(browser.scrub(session, "value sk-Very/Sec…")).toBe("value •••…");
    expect(await failure(browser.fillSecret(a, { target: "Sign in", tab: "t1", origin, value: secret, dots: true }))).not.toContain(secret);
    // The user's hands on the tab come first, as for every other action.
    await browser.live.input({ key: "task-a", type: "take" });
    const waiting = browser.fillSecret(a, { target: "API key", tab: "t1", origin, value: secret, dots: true });
    await Bun.sleep(400);
    await browser.live.input({ key: "task-a", type: "release" });
    expect((await waiting).news).toContain("the user was using this tab");
    // The step is kept without the value; run again, a script stops there.
    expect(session.steps.at(-1)?.step).toMatchObject({ do: "secret", target: "API key" });
  }, 60_000);

  browserTest("what was done is saved, run again with other values, stopped where it fails, and exported", async () => {
    await browser.tabs(a, { action: "close_all" });
    await browser.open(a, { url, snapshot: false });
    const refs = (await browser.snapshot(a, {})).text;
    const ref = (pattern: RegExp) => pattern.exec(refs)![1]!;
    await browser.type(a, { target: ref(/(e\d+) textbox "Email"/), text: "a@b.c" });
    await browser.type(a, { target: "Password", text: "hunter22" });
    await browser.click(a, { target: ref(/(e\d+) button "Sign in"/) });
    await failure(browser.click(a, { target: "Nothing like it", timeout_seconds: 0.1 }));
    await browser.click(a, { target: /(e\d+) button "Add"[\s\S]*?(e\d+) button "Add"/.exec(refs)![2]! });
    await browser.click(a, { target: ref(/(e\d+) span/) });
    // Each step of a run is judged as its own tool's call; here, as in a task set to allow, all are.
    const allowed = async () => ({ allow: true as const });
    const saved = await browser.scripts.tool(a, { action: "save", name: "Sign in", params: { email: "a@b.c" } });
    expect(saved.text).toContain("6 steps");
    const [file] = /[A-Z]:.*\.json|\/.*\.json/.exec(saved.text)!;
    const kept = readFileSync(file, "utf8");
    expect(kept).not.toContain("hunter22");
    expect(kept).not.toMatch(/"target": "e\d+/);
    expect(kept).toContain('button \\"Sign in\\"');
    expect(kept).toContain("css=#plain");
    expect(JSON.parse(kept).params).toEqual({ password: null, email: "a@b.c" });
    expect((await browser.scripts.tool({ ...a, key: "session-other" }, { action: "list" })).text).toMatch(/^sign-in: 6 steps, params password \(needed\), email=a@b\.c/);
    expect(await failure(browser.scripts.tool(a, { action: "run", name: "sign in" }, allowed))).toContain("needs the parameter password");
    expect(await failure(browser.scripts.tool(a, { action: "run", name: "sign in", params: { mail: "x" } }, allowed))).toContain("no parameter mail");
    const ran = await browser.scripts.tool(a, { action: "run", name: "Sign in", params: { password: "12345", email: "bob@b.c" } }, allowed);
    expect(ran.isError).toBeFalsy();
    expect(ran.text).toContain("6 steps");
    expect(ran.text).not.toContain("12345");
    expect(await out()).toBe("plain");
    // A script that no longer fits stops there and shows the page.
    writeFileSync(file, kept.replace('button \\"Sign in\\"', 'button \\"Log in\\"'));
    const broken = await browser.scripts.tool(a, { action: "run", name: "sign-in", params: { password: "x" } }, allowed);
    expect(broken.isError).toBe(true);
    expect(broken.text).toContain("stopped at step 4 of 6");
    expect(broken.text).toContain('button "Sign in"');
    writeFileSync(file, kept);
    const exported = await browser.scripts.tool(a, { action: "export", name: "sign-in", save_to: "tests/" });
    const code = readFileSync(join(project, "tests", "sign-in.spec.ts"), "utf8");
    expect(exported.text).toContain("has not been run");
    expect(code).toContain(`await page.goto("${url}");`);
    expect(code).toContain('await page.getByRole("textbox", { name: "Email", exact: true }).fill(params.email);');
    expect(code).toContain("password: process.env.PASSWORD!,");
    expect(code).toContain('await page.getByRole("button", { name: "Add", exact: true }).nth(1).click();');
    expect(code).toContain('await page.locator("#plain").click();');
    expect(new Bun.Transpiler({ loader: "ts" }).transformSync(code)).toContain("toHaveTitle");
  }, 90_000);
});

test("every kind of step becomes code that can be read back", () => {
  const code = playwright({
    name: "all", params: { who: "ann" }, title: "T",
    steps: [
      { do: "open", url: "localhost:3000/{{who}}" }, { do: "open", action: "back" }, { do: "click", target: "10,20" }, { do: "click", target: 'button "Hi {{who}}"', role: "button", name: "Hi {{who}}", double: true },
      { do: "fill", fields: [{ target: "Plan", role: "combobox", name: "Plan", value: "Pro" }, { target: "News", role: "checkbox", name: "News", value: true }], submit: { target: "Save", role: "button", name: "Save" } },
      { do: "press", keys: ["Control+A"] }, { do: "action", action: "drag", at: { target: "css=#a" }, to: { target: "css=#b" } }, { do: "action", action: "upload", at: { target: "label=File" }, value: ["a.png"] },
      { do: "wait", text: "Done", url: "/ok" }, { do: "eval", code: "1 + 1" }, { do: "secret", target: "label=Key", label: "SHOP_KEY" },
    ],
  });
  expect(code).toContain("await page.goto(`http://localhost:3000/${params.who}`);");
  expect(code).toContain('getByRole("button", { name: `Hi ${params.who}`, exact: true }).dblclick();');
  expect(code).toContain('selectOption({ label: "Pro" })');
  expect(code).toContain("setChecked(true)");
  expect(code).toContain('page.locator("#a").dragTo(page.locator("#b"))');
  expect(code).toContain("process.env.SHOP_KEY!");
  expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(code)).not.toThrow();
});

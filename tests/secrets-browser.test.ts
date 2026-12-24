// Filling a secret into a page, with a real headless Edge or Chrome against a small local page.
// Skipped where there is no browser. Values are in Windows Credential Manager under a prefix of
// this test's own, removed at the end.
import { TEST_HOME } from "./home";
import { afterAll, describe, expect, test } from "bun:test";
import { findBrowser } from "../src/toolbox/cdp";
import type { Caller } from "../src/toolbox/outputs";
import { windowsVault } from "../src/toolbox/secrets/credman";
import { area } from "../src/toolbox/secrets/index";
import { Toolbox } from "../src/toolbox/service";

const PREFIX = `switchyard-test:${process.pid}-${Date.now().toString(36)}b:`;
process.env.SWITCHYARD_SECRETS_PREFIX = PREFIX;
const run = process.platform === "win32" && findBrowser() ? describe : describe.skip;

run("secret_fill", () => {
  const PASSWORD = "p4ss-W0rd!that-is-long-enough";
  const html = `<!doctype html><title>Sign in</title>
    <form onsubmit="event.preventDefault(); fetch('/login', { method: 'POST', body: JSON.stringify({ user: user.value, pass: pass.value }) }).then((r) => r.text()).then((t) => { out.textContent = t; })">
    <label>Email <input id="user"></label><label>Password <input id="pass" type="password"></label>
    <label>API key <input id="key" oninput="count.textContent = 'length ' + this.value.length"></label>
    <label>Locked <input id="locked" readonly></label><button>Sign in</button></form><p id="out"></p><p id="count"></p>`;
  const logins: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/login") return new Response(html, { headers: { "content-type": "text/html" } });
      const body = await req.text();
      logins.push(body);
      return new Response(`Welcome, you sent ${body}`);
    },
  });
  const hub = { onSettled: () => {}, get: () => undefined, attachImage: () => {} };
  const box = new Toolbox(hub as any, { notify: () => {}, log: () => {} });
  const me: Caller = { key: "task-fill", label: "Fill", taskId: "fill", cwd: TEST_HOME, roots: [TEST_HOME], client: "claude" };
  const app = (path: string, body: unknown) => area.route!(box, { path, method: "POST", body, query: new URLSearchParams() });
  const said: string[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await box.call(name, me, args);
    said.push(result.text);
    return result;
  };
  afterAll(async () => {
    server.stop(true);
    await box.browser.close(me.key, true).catch(() => {});
    box.shutdown();
    for (const target of windowsVault.targets(PREFIX)) windowsVault.remove(target);
  });

  test("signs in without the value in any answer, and only on the secret's sites", async () => {
    app("set", { name: "demo", kind: "login", username: "me@example.com", value: PASSWORD, hosts: [`127.0.0.1:${server.port}`], ask: false });
    app("set", { name: "nosite", value: "value-without-a-site" });
    expect((await call("browser_open", { url: `http://127.0.0.1:${server.port}/` })).text).toContain("Sign in");
    const user = await call("secret_fill", { name: "demo", field: "username", target: "Email" });
    expect(user.text).toContain('Filled the user name of "demo"');
    expect(user.text).not.toContain("me@example.com");
    const pass = await call("secret_fill", { name: "demo", field: "password", target: "Password" });
    expect(pass.text).toContain('Filled the value of "demo" into');
    await call("browser_click", { target: 'button "Sign in"' });
    await call("browser_wait", { text: "Welcome", timeout_seconds: 10 });
    expect(JSON.parse(logins[0]!)).toEqual({ user: "me@example.com", pass: PASSWORD });
    // The page repeats what it was sent; the snapshot, the page's script and the network answer hide it.
    const page = await call("browser_snapshot", { text: "full" });
    expect(page.text).toContain("«secret:demo»");
    await call("browser_eval", { code: "document.getElementById('pass').value" });

    // A plain text field: the page notices the change, the reader sees dots.
    await call("secret_fill", { name: "demo", field: "password", target: "API key" });
    expect((await call("browser_eval", { code: "getComputedStyle(document.getElementById('key')).webkitTextSecurity + ' ' + document.getElementById('count').textContent" })).text).toContain(`disc length ${PASSWORD.length}`);

    expect((await call("secret_fill", { name: "demo", field: "value", target: "Locked" })).text).toMatch(/read-only/);
    expect((await call("secret_fill", { name: "nosite", field: "value", target: "Password" })).text).toMatch(/no allowed sites/);
    await call("browser_open", { url: `http://localhost:${server.port}/` });
    const refused = await call("secret_fill", { name: "demo", field: "password", target: "Password" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/may not be used on http:\/\/localhost/);
    // Even past the rules, a page that is not where it was said to be gets nothing.
    const moved = await box.browser.fillSecret(me, { target: "Password", tab: "t1", origin: `http://127.0.0.1:${server.port}`, value: PASSWORD, dots: true }).then(() => "filled", (err) => String(err.message));
    expect(moved).toMatch(/nothing was filled in/);
    expect((await call("browser_eval", { code: "document.getElementById('pass').value.length" })).text).toMatch(/^0/);
    expect(said.join("\n")).not.toContain(PASSWORD.slice(0, 12));
  }, 90_000);
});

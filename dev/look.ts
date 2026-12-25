// Drives a page of the interface in the browser already on this computer (Edge or Chrome,
// headless) and takes pictures on the way. For pages that keep a request open (the Docker page
// waits for news), where dev/shot.ts waits for a quiet that never comes, and for trying what
// happens on a click.
//   bun dev/look.ts <url> [--size 1440x900] [--light] [--still] <step> <step> ...
// Steps: wait:800 (ms) · click:<css or text=Words> · dbl:<...> · right:<...> · hover:<...> · type:<words> · key:Enter (Control+A, Shift+ArrowDown)
//        shot:<file.png> · eval:<javascript> (prints the result) · size:1000x700
// Prints what the page's console said about errors. Each run has a browser of its own.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const url = args.shift();
if (!url) { console.error("usage: bun dev/look.ts <url> [--size WxH] [--light] [--still] <step> ..."); process.exit(2); }
const take = (name: string): string | undefined => { const at = args.indexOf(name); return at < 0 ? undefined : args.splice(at, 2)[1]; };
const flag = (name: string): boolean => { const at = args.indexOf(name); if (at >= 0) args.splice(at, 1); return at >= 0; };
const size = (take("--size") ?? "1440x900").split("x").map(Number) as [number, number];
const [light, still] = [flag("--light"), flag("--still")];

const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
// Chrome first: the Edge of December 2026 hands over to a second process and ends the one that was
// started, which then cannot be ended from here.
const places = [["Google", "Chrome", "Application", "chrome.exe"], ["Microsoft", "Edge", "Application", "msedge.exe"]];
const browser = places.flatMap((place) => roots.map((root) => join(root, ...place))).find((path) => existsSync(path)) ?? Bun.which("chromium");
if (!browser) { console.error("No Edge or Chrome was found."); process.exit(1); }
const profile = mkdtempSync(join(tmpdir(), "switchyard-look-"));
const child = Bun.spawn([browser, "--headless=new", "--remote-debugging-port=0", "--no-first-run", "--hide-scrollbars", `--user-data-dir=${profile}`, "about:blank"], { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true });
const over = setTimeout(() => { console.error("Took longer than 90 seconds."); child.kill(); process.exit(1); }, 90_000);

// The browser writes the port it listens on into its profile.
const portFile = join(profile, "DevToolsActivePort");
while (!existsSync(portFile) || !readFileSync(portFile, "utf8").includes("\n")) await Bun.sleep(50);
const port = readFileSync(portFile, "utf8").split("\n")[0];
const target = ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[]).find((entry) => entry.type === "page")!;
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok) => (socket.onopen = ok));
let id = 0;
const waiting = new Map<number, { ok(value: any): void; no(err: Error): void }>();
const problems: string[] = [];
socket.onmessage = (event) => {
  const message = JSON.parse(String(event.data));
  if (message.id) { const wait = waiting.get(message.id); waiting.delete(message.id); if (message.error) wait?.no(new Error(message.error.message)); else wait?.ok(message.result); return; }
  // "Leave this page?" and the like would hold everything up: they are answered with yes.
  if (message.method === "Page.javascriptDialogOpening") void send("Page.handleJavaScriptDialog", { accept: true });
  if (message.method === "Runtime.exceptionThrown") problems.push(`uncaught: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
  if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") problems.push(`console: ${message.params.args.map((arg: any) => arg.value ?? arg.description ?? "").join(" ").slice(0, 600)}`);
};
const send = (method: string, params: object = {}): Promise<any> => new Promise((ok, no) => { waiting.set(++id, { ok, no }); socket.send(JSON.stringify({ id, method, params })); });
const run = async (code: string): Promise<any> => { const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: code, awaitPromise: true, returnByValue: true }); if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text); return result.value; };
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

const resize = ([width, height]: number[]) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
await send("Runtime.enable");
await send("Page.enable");
await resize(size);
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: light ? "light" : "dark" }, { name: "prefers-reduced-motion", value: still ? "reduce" : "no-preference" }] });
await send("Page.navigate", { url });

/** The middle of what a step names, once it is there and has stopped moving. */
async function place(what: string): Promise<{ x: number; y: number }> {
  const find = what.startsWith("text=")
    ? `[...document.querySelectorAll("button, a, [role], label, summary, h1, h2, h3, strong, span, td, dt, dd")].filter((el) => el.offsetParent && el.textContent.trim() === ${JSON.stringify(what.slice(5))}).at(-1) ?? [...document.querySelectorAll("button, a, [role=menuitem], [role=tab], label")].find((el) => el.offsetParent && el.textContent.includes(${JSON.stringify(what.slice(5))}))`
    : `[...document.querySelectorAll(${JSON.stringify(what)})].find((el) => el.getClientRects().length)`;
  let before = "";
  for (let turn = 0; turn < 60; turn++) {
    const at = await run(`(() => { const el = ${find}; if (!el) return null; el.scrollIntoView({ block: "nearest", inline: "nearest" }); const box = el.getBoundingClientRect(); return [box.left + box.width / 2, box.top + box.height / 2]; })()`);
    if (at && JSON.stringify(at) === before) return { x: at[0], y: at[1] };
    before = JSON.stringify(at);
    await pause(80);
  }
  throw new Error(`There is no ${what} on the page.`);
}
async function click(what: string, button: "left" | "right" = "left", count = 1): Promise<void> {
  const at = await place(what);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
  for (let turn = 1; turn <= count; turn++) for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button, clickCount: turn });
}
const CODES: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, " ": 32, Space: 32 };
async function key(name: string): Promise<void> {
  const parts = name.split("+");
  const last = parts.pop()!;
  const modifiers = parts.reduce((sum, part) => sum + ({ Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 }[part] ?? 0), 0);
  const press = last === "Space" ? " " : last;
  const code = CODES[last] ?? last.toUpperCase().charCodeAt(0);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: press, windowsVirtualKeyCode: code, modifiers, ...(press.length === 1 && !(modifiers & 2) ? { text: press } : press === "Enter" ? { text: "\r" } : {}) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: press, windowsVirtualKeyCode: code, modifiers });
}

let failed = false;
try {
  await pause(1500);
  for (const step of args) {
    const at = step.indexOf(":");
    const [verb, rest] = at < 0 ? [step, ""] : [step.slice(0, at), step.slice(at + 1)];
    if (verb === "wait") await pause(Number(rest));
    else if (verb === "click") await click(rest);
    else if (verb === "dbl") await click(rest, "left", 2);
    else if (verb === "right") await click(rest, "right");
    else if (verb === "hover") await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...(await place(rest)) });
    else if (verb === "type") await send("Input.insertText", { text: rest });
    else if (verb === "key") await key(rest);
    else if (verb === "size") await resize(rest.split("x").map(Number));
    else if (verb === "eval") console.log(JSON.stringify(await run(rest)));
    else if (verb === "shot") { await Bun.write(resolve(rest), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64")); console.log(resolve(rest)); }
    else throw new Error(`No such step: ${step}`);
    if (["click", "dbl", "right", "key", "type"].includes(verb!)) await pause(250);
  }
} catch (err) {
  failed = true;
  console.error((err as Error).message);
}
if (problems.length) console.log(`The page reported:\n${[...new Set(problems)].slice(0, 12).join("\n")}`);
clearTimeout(over);
await send("Browser.close").catch(() => {});
await Promise.race([child.exited, pause(2000)]);
child.kill();
await pause(150);
try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the browser lets go of it a moment later; it is in the temp folder */ }
process.exit(failed ? 1 : 0);

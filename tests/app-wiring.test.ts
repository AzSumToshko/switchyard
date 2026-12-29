// The desktop app's commands are named in four places that nothing else ties together: the list
// in app/build.rs (which makes Tauri refuse an unlisted one), generate_handler! in app/src/main.rs,
// the capability files that grant them per window (app/capabilities), and the pages' invoke()
// calls. A name missing from one of them fails only when the window is used. These tests read the
// files as text and check that they agree, and that the main window's first script stays free of
// the editor. The same for what the app tells each window through its feed (feeds::tell) and what
// its page listens for, and that no window can hear what is sent to another. Nothing is built or
// started.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const listed = [...read("app/build.rs").match(/const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)![1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
const handled = read("app/src/main.rs").match(/generate_handler!\[([\s\S]*?)\]\)/)![1]!.split(",").map((name) => name.trim().split("::").pop()!).filter(Boolean);

interface Capability { identifier: string; windows: string[]; permissions: string[] }
const capabilities: Capability[] = readdirSync(join(root, "app/capabilities")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(read(`app/capabilities/${name}`)));
/** "allow-terminal-write" is the command terminal_write; plugin and core permissions have a colon. */
const commandOf = (permission: string) => (permission.startsWith("allow-") ? permission.slice(6).replace(/-/g, "_") : null);
const granted = (window: string) => new Set(capabilities.filter((cap) => cap.windows.includes(window)).flatMap((cap) => cap.permissions));

/** Each window's label and the script its page starts (ui/desktop/*.html). */
const WINDOWS: Record<string, string> = { main: "index.html", popup: "popup.html", gauge: "gauge.html", terminal: "terminal.html", jarvis: "jarvis.html", display: "display.html" };
const entryOf = (page: string) => resolve(join(root, "ui/desktop"), read(`ui/desktop/${page}`).match(/<script type="module" src="([^"]+)"/)![1]!);

const transpiler = new Bun.Transpiler({ loader: "tsx" });
const EXTENSIONS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
/** The modules of ours a script reaches, by static imports only or by dynamic ones too; npm packages as "npm:<name>". */
function reach(entry: string, dynamic: boolean): Set<string> {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift()!;
    if (!/\.tsx?$/.test(file)) continue;
    for (const found of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (found.kind === "dynamic-import" && !dynamic) continue;
      const target = found.path.startsWith(".") ? EXTENSIONS.map((ending) => resolve(dirname(file), found.path) + ending).find((candidate) => existsSync(candidate) && /\.\w+$/.test(candidate)) : `npm:${found.path}`;
      if (target && !seen.has(target)) { seen.add(target); queue.push(target); }
    }
  }
  return seen;
}

/** The app's commands a set of modules invokes: bridge.invoke("x"), TAURI.core.invoke("x"). */
function invoked(modules: Set<string>): Set<string> {
  const names = new Set<string>();
  for (const file of modules) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(/\binvoke(?:<[^>()]*>)?\(\s*"([^"]+)"/g)) names.add(match[1]!);
  }
  return names;
}

test("build.rs lists exactly the commands main.rs handles", () => {
  expect([...listed].sort()).toEqual([...handled].sort());
  expect(new Set(listed).size).toBe(listed.length);
});

test("every command a capability grants exists, and every command is granted to some window", () => {
  for (const cap of capabilities) for (const permission of cap.permissions) {
    const command = commandOf(permission);
    if (command) expect(listed, `${cap.identifier}: ${permission}`).toContain(command);
  }
  const grantedSomewhere = new Set(capabilities.flatMap((cap) => cap.permissions.map(commandOf)).filter(Boolean));
  for (const command of listed) expect(grantedSomewhere.has(command), command).toBe(true);
});

test("no window is given core:default: each gets only the core permissions it uses", () => {
  for (const cap of capabilities) {
    expect(cap.permissions, cap.identifier).not.toContain("core:default");
    expect(cap.permissions.filter((permission) => /^core:(tray|menu|app|path|image|resources)|^core:event:(default|allow-emit)/.test(permission)), cap.identifier).toEqual([]);
  }
});

/**
 * Calls the scan finds in a window's modules that that window never makes: shared code that asks
 * only in the main window (lib/prefs.ts sets the zoom when started with `main: true`), and the
 * daemon's API in lib/bridge.ts, which the terminal window carries for bridge.invoke but is kept
 * away from (it is refused there, app/capabilities/terminal.json). Her display is told nothing by
 * the app, so it never asks for a feed.
 */
const NOT_MADE: Record<string, string[]> = { popup: ["window_zoom"], gauge: ["window_zoom"], jarvis: ["window_zoom"], display: ["window_zoom", "window_feed"], terminal: ["window_zoom", "api"] };

test("each window's pages call only commands that window is granted, and each window uses what it is granted", () => {
  const used = new Set<string>();
  const wrong: string[] = [];
  for (const [window, page] of Object.entries(WINDOWS)) {
    const allowed = granted(window);
    const calls = invoked(reach(entryOf(page), true));
    for (const name of NOT_MADE[window] ?? []) calls.delete(name);
    for (const name of calls) {
      if (name.startsWith("plugin:window|")) {
        if (!allowed.has(`core:window:allow-${name.slice(14).replace(/_/g, "-")}`)) wrong.push(`${window} calls ${name} without being granted it`);
      } else if (!listed.includes(name)) wrong.push(`${window} calls ${name}, which build.rs does not list`);
      else if (!allowed.has(`allow-${name.replace(/_/g, "-")}`)) wrong.push(`${window} calls ${name} without being granted it`);
      used.add(name);
    }
    for (const permission of allowed) {
      const command = commandOf(permission);
      if (command && !calls.has(command)) wrong.push(`${window} is granted ${command} but never calls it`);
    }
  }
  for (const command of listed) if (!used.has(command)) wrong.push(`no page calls ${command}`);
  expect(wrong).toEqual([]);
});

test("the main window's first script does not carry the editor", () => {
  // The editor (CodeMirror, the languages and themes, the terminal) is fetched when a page needs it
  // (ui/src/desktop/code/later.ts); reaching it by a static import puts a megabyte in front of the window.
  const first = [...reach(entryOf("index.html"), false)].map((path) => path.replace(/\\/g, "/"));
  const heavy = first.filter((path) => /^npm:(@codemirror\/|@lezer\/|@xterm\/xterm$|web-tree-sitter|three|marked)|\/ui\/zed\/index\.ts$|\/desktop\/code\/(buffers|workbench|editing|lsp|terminal|commands|theme)\.tsx?$/.test(path));
  expect(heavy).toEqual([]);
});

/**
 * What the app tells each window (feeds::tell in app/src, app/src/feeds.rs), by the window's label.
 * A target written as a constant or a variable is read as what it holds: WINDOW is the file's own
 * window, STATE_WINDOWS the windows that show the state, and a terminal's `owner` is the main
 * window (its docked shells) or the terminal window.
 */
function emitted(): Map<string, Set<string>> {
  const sent = new Map<string, Set<string>>();
  const stateWindows = [...read("app/src/main.rs").match(/const STATE_WINDOWS: \[&str; \d+\] = \[([^\]]+)\]/)![1]!.matchAll(/"([a-z]+)"/g)].map((m) => m[1]!);
  for (const file of readdirSync(join(root, "app/src")).filter((name) => name.endsWith(".rs"))) {
    const text = read(`app/src/${file}`);
    const own = /pub const WINDOW: &str = "([a-z]+)"/.exec(text)?.[1];
    for (const [, target, event] of text.matchAll(/\btell\(\s*[^,]+,\s*([A-Za-z_"]+)\s*,\s*"([^"]+)"/g)) {
      const windows = target!.startsWith('"') ? [target!.slice(1, -1)] : target === "WINDOW" ? [own!] : target === "window" ? stateWindows : target === "owner" ? ["main", "terminal"] : [`unknown target ${target} in ${file}`];
      for (const window of windows) {
        if (!sent.has(window)) sent.set(window, new Set());
        sent.get(window)!.add(event!);
      }
    }
  }
  return sent;
}

/** The app's events a set of modules listens for: bridge.listen("x"), listenHere("x"), listenReady("x"). Tauri's own (tauri://) are left out. */
function heard(modules: Set<string>): Set<string> {
  const names = new Set<string>();
  for (const file of modules) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(/\b(?:listen|listenHere|listenReady)(?:<[^>()]*(?:<[^>()]*>)?[^>()]*>)?\(\s*"([^"]+)"/g)) if (!match[1]!.startsWith("tauri://")) names.add(match[1]!);
  }
  return names;
}

/**
 * Events the scan finds in a window's modules that the window never listens for: lib/bridge.ts
 * listens for the state only when a page subscribes to it, which the terminal window and
 * Catalina's two never do (the app sends the state only to STATE_WINDOWS).
 */
const NOT_HEARD: Record<string, string[]> = { terminal: ["state", "offline"], jarvis: ["state", "offline"], display: ["state", "offline"] };

test("every event the app sends to a window is listened for there, and every event a page listens for is sent to its window", () => {
  const sent = emitted();
  const wrong: string[] = [];
  for (const window of sent.keys()) if (!(window in WINDOWS)) wrong.push(`the app sends to a window labelled "${window}", which has no page`);
  for (const [window, page] of Object.entries(WINDOWS)) {
    const listens = heard(reach(entryOf(page), true));
    for (const name of NOT_HEARD[window] ?? []) listens.delete(name);
    const to = sent.get(window) ?? new Set<string>();
    for (const event of to) if (!listens.has(event)) wrong.push(`the app sends ${event} to ${window}, whose page does not listen for it`);
    for (const event of listens) if (!to.has(event)) wrong.push(`${window} listens for ${event}, which the app never sends it`);
    // Hearing its feed needs window_feed in the window's capability.
    if (listens.size || to.size) expect(granted(window).has("allow-window-feed"), window).toBe(true);
  }
  expect(wrong).toEqual([]);
});

test("no window can hear what the app sends another: nothing goes as an event, and only the main window has the event API", () => {
  // Tauri delivers an event sent to one window to any page that listens for every target. So the
  // app sends nothing as an event: each window is told things down a channel of its own (its feed),
  // and each terminal's output down a channel per tab, handed in by the page of the window it belongs to.
  for (const file of readdirSync(join(root, "app/src")).filter((name) => name.endsWith(".rs"))) {
    const text = read(`app/src/${file}`);
    expect(text, file).not.toMatch(/\.emit(_to|_filter)?\(/);
    expect(text, file).not.toMatch(/\bEmitter\b/);
  }
  expect(read("app/src/terminal.rs")).toMatch(/pub fn terminal_attach\([^)]*output: Channel<Value>\)/);
  expect(read("app/src/feeds.rs")).toMatch(/pub fn window_feed\([^)]*feed: Channel<Value>\)/);
  // The main window keeps the event API for Tauri's own events of its window (its title bar hears
  // it being resized, the Docker page files dropped on it). No other window has any of it.
  for (const cap of capabilities) {
    const events = cap.permissions.filter((permission) => permission.startsWith("core:event:"));
    if (cap.windows.includes("main")) expect(events.sort(), cap.identifier).toEqual(["core:event:allow-listen", "core:event:allow-unlisten"]);
    else expect(events, cap.identifier).toEqual([]);
  }
  for (const window of ["popup", "gauge", "terminal", "jarvis", "display"]) expect(granted(window).has("core:event:allow-listen"), window).toBe(false);
  // And the pages of those windows listen to no event of Tauri's own, which would need it.
  for (const [window, page] of Object.entries(WINDOWS)) {
    if (window === "main") continue;
    for (const file of reach(entryOf(page), true)) {
      if (!/\.tsx?$/.test(file)) continue;
      const text = readFileSync(file, "utf8");
      expect(text.match(/\b(?:listen|listenHere|listenReady)(?:<[^>()]*>)?\(\s*"tauri:\/\/[^"]*"/g) ?? [], `${window}: ${file}`).toEqual([]);
    }
  }
});

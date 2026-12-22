// The terminal window: one tab per program the app runs on a pseudo-terminal (see
// app/src/terminal.rs), drawn with xterm.js. The programs belong to the app, not to this page:
// reloading the page or opening the window again shows them where they are.
//
// Output arrives as numbered pieces. A tab first asks for everything kept so far, with the number
// of its last piece, and then takes only the pieces that come after it, so nothing is shown twice
// or lost while the window starts.

const $ = (id) => document.getElementById(id);
const tabs = new Map();
let active = null;

const PALETTE = {
  dark: {
    background: "#18181b", foreground: "#ececef", cursor: "#ececef", cursorAccent: "#18181b",
    selectionBackground: "rgba(107, 155, 255, 0.35)",
    black: "#27272c", red: "#ea6b74", green: "#4cb873", yellow: "#dcab4c", blue: "#6b9bff", magenta: "#b193f5", cyan: "#4fbfd1", white: "#c9c9d1",
    brightBlack: "#6d6d78", brightRed: "#f28d94", brightGreen: "#6fcf91", brightYellow: "#e9c46f", brightBlue: "#8fb3ff", brightMagenta: "#c8b2f8", brightCyan: "#7dd3e1", brightWhite: "#ffffff",
  },
  light: {
    background: "#ffffff", foreground: "#18181b", cursor: "#18181b", cursorAccent: "#ffffff",
    selectionBackground: "rgba(47, 111, 237, 0.22)",
    black: "#18181b", red: "#c9323e", green: "#177a41", yellow: "#9a6400", blue: "#2f6fed", magenta: "#7c4dda", cyan: "#0f7486", white: "#6c6c77",
    brightBlack: "#8b8b96", brightRed: "#d9505b", brightGreen: "#259155", brightYellow: "#b07a10", brightBlue: "#4f86f0", brightMagenta: "#9067e3", brightCyan: "#2a8a9b", brightWhite: "#4f4f59",
  },
};
const scheme = matchMedia("(prefers-color-scheme: dark)");
const theme = () => PALETTE[scheme.matches ? "dark" : "light"];
scheme.addEventListener("change", () => { for (const tab of tabs.values()) tab.term.options.theme = theme(); });

/**
 * The font Windows Terminal is set to comes first, then common fonts with the icons that prompt
 * themes (oh-my-posh, Starship) draw with, then the app's own monospace font.
 */
let fonts = "";
const NERD_FONTS = ["Cascadia Mono NF", "CaskaydiaMono Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono", "MesloLGS NF"];
function fontList(preferred) {
  const own = getComputedStyle(document.body).getPropertyValue("--mono").trim() || "Consolas, monospace";
  return [preferred, ...NERD_FONTS].filter(Boolean).map((name) => `"${name}"`).concat(own).join(", ");
}

// ---------------- tabs ----------------

function addTab(info) {
  if (tabs.has(info.id)) return tabs.get(info.id);
  const pane = h("div", { class: "term-pane", hidden: true });
  $("term-stage").append(pane);
  const term = new Terminal({
    fontFamily: fonts || fontList(null),
    fontSize: 13,
    cursorBlink: true,
    scrollback: 10000,
    theme: theme(),
    // The app runs the programs on Windows' ConPTY, which redraws the screen itself on resize.
    windowsPty: navigator.userAgent.includes("Windows") ? { backend: "conpty" } : undefined,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const tab = { info, term, fit, pane, seq: 0, ready: false, queue: [], alive: info.alive, el: null };
  tabs.set(info.id, tab);

  term.onData((data) => { if (tab.alive) void bridge.invoke("terminal_write", { id: info.id, data }).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (tab.alive) void bridge.invoke("terminal_resize", { id: info.id, cols, rows }).catch(() => {}); });
  term.attachCustomKeyEventHandler((event) => keys(tab, event));
  pane.addEventListener("contextmenu", (event) => { event.preventDefault(); void rightClick(tab); });

  // Everything printed before this tab was drawn, then what follows it.
  bridge.invoke("terminal_snapshot", { id: info.id }).then((snap) => {
    term.write(snap.data);
    tab.seq = snap.seq;
    tab.ready = true;
    for (const piece of tab.queue) if (piece.seq > tab.seq) { term.write(piece.data); tab.seq = piece.seq; }
    tab.queue = [];
    if (!snap.alive || tab.exit !== undefined) ended(tab, snap.exitCode ?? tab.exit);
  }).catch(() => { tab.ready = true; });
  drawTabs();
  return tab;
}

function select(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  active = id;
  for (const other of tabs.values()) other.pane.hidden = other !== tab;
  drawTabs();
  fitActive();
  tab.term.focus();
}

async function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.alive && !(await ask(`Close ${tab.info.title}?`, "The program in it is still running. Closing the tab ends it and everything it started.", "Close"))) return;
  await bridge.invoke("terminal_close", { id }).catch(() => {});
  tab.term.dispose();
  tab.pane.remove();
  tabs.delete(id);
  if (!tabs.size) return void bridge.invoke("terminal_window_close");
  if (active === id) select([...tabs.keys()].at(-1));
  else drawTabs();
}

function drawTabs() {
  fill($("term-tabs"), [...tabs.values()].map((tab) => {
    const { info } = tab;
    const close = iconButton("x", "Close (Ctrl+Shift+W)", (event) => { event.stopPropagation(); void closeTab(info.id); });
    close.tabIndex = -1;
    return h("div", {
      class: `term-tab ${active === info.id ? "on" : ""} ${tab.alive ? "" : "ended"}`, role: "tab", tabindex: 0, "aria-selected": active === info.id,
      title: `${info.command}\n${info.cwd}${tab.alive ? "" : "\nEnded"}`,
      onclick: () => select(info.id),
      onauxclick: (event) => { if (event.button === 1) void closeTab(info.id); },
      onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(info.id); } },
    }, info.provider ? agentMark(info.provider, 14) : icon("terminal", 14), h("span", { class: "title" }, info.title), h("span", { class: "term-dot", title: tab.alive ? "Running" : "Ended" }), close);
  }));
  const current = tabs.get(active);
  document.title = current ? `${current.info.title} - Switchyard terminal` : "Switchyard terminal";
}

function ended(tab, code) {
  if (!tab.alive) return;
  tab.alive = false;
  tab.term.write(`\r\n\x1b[2m${code == null || code === 0 ? "The program has ended." : `The program ended with code ${code}.`} Close this tab with Ctrl+Shift+W.\x1b[0m\r\n`);
  drawTabs();
}

let fitting = 0;
function fitActive() {
  cancelAnimationFrame(fitting);
  fitting = requestAnimationFrame(() => {
    const tab = tabs.get(active);
    if (tab && !tab.pane.hidden) try { tab.fit.fit(); } catch { /* not laid out yet */ }
  });
}
new ResizeObserver(fitActive).observe($("term-stage"));

// ---------------- copy and paste ----------------

/**
 * Keys the terminal does not pass to the program. Copying follows Windows Terminal: Ctrl+C
 * copies when text is selected and interrupts otherwise; Ctrl+V pastes. Paste is left to the
 * browser, which hands the clipboard to xterm.js as a paste, so programs see it as one.
 */
function keys(tab, event) {
  if (event.type !== "keydown") return true;
  const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
  const key = event.key.toLowerCase();
  if (ctrl && key === "c" && (event.shiftKey || tab.term.hasSelection())) {
    if (tab.term.hasSelection()) void navigator.clipboard.writeText(tab.term.getSelection()).then(() => tab.term.clearSelection()).catch(() => {});
    event.preventDefault();
    return false;
  }
  if (ctrl && key === "v") return false;
  if (ctrl && event.shiftKey && key === "w") { event.preventDefault(); void closeTab(tab.info.id); return false; }
  if (ctrl && event.shiftKey && key === "t") { event.preventDefault(); void newShell(); return false; }
  if (ctrl && key === "tab") {
    event.preventDefault();
    const ids = [...tabs.keys()];
    select(ids[(ids.indexOf(tab.info.id) + (event.shiftKey ? -1 : 1) + ids.length) % ids.length]);
    return false;
  }
  return true;
}

/** Right-click copies the selection, or pastes when nothing is selected, as in Windows Terminal. */
async function rightClick(tab) {
  if (tab.term.hasSelection()) {
    await navigator.clipboard.writeText(tab.term.getSelection()).catch(() => {});
    tab.term.clearSelection();
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (text) tab.term.paste(text);
  } catch {
    toast("Press Ctrl+V to paste.");
  }
  tab.term.focus();
}

// ---------------- the rest of the window ----------------

/** A shell in the folder of the tab that is showing. */
function newShell() {
  const tab = tabs.get(active);
  if (!tab) return;
  void attempt(() => bridge.invoke("terminal_shell", { cwd: tab.info.cwd, title: null }));
}

/** A question in the window's own style. Resolves to true when the action is chosen. */
function ask(title, text, action) {
  return new Promise((resolve) => {
    const answer = (value) => () => { overlay.remove(); resolve(value); tabs.get(active)?.term.focus(); };
    const yes = h("button", { class: "primary", onclick: answer(true) }, action);
    const dialog = h("div", { class: "dialog confirm", role: "dialog", "aria-modal": "true", "aria-labelledby": "ask-title" },
      h("div", { class: "dialog-body" }, h("h1", { id: "ask-title" }, title), h("p", { class: "muted" }, text)),
      h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: answer(false) }, "Cancel"), yes));
    const overlay = h("div", { class: "overlay", onkeydown: (event) => { if (event.key === "Escape") answer(false)(); } }, dialog);
    document.body.append(overlay);
    yes.focus();
  });
}

fill($("term-new"), icon("plus", 14));
$("term-new").addEventListener("click", newShell);
window.addEventListener("focus", () => tabs.get(active)?.term.focus());

async function start() {
  fonts = fontList((await bridge.invoke("terminal_tools").catch(() => null))?.font);
  // Listen first, then read what exists: whatever happens in between arrives as an event.
  await bridge.listen("terminal-output", ({ id, seq, data }) => {
    const tab = tabs.get(id);
    if (!tab) return;
    if (!tab.ready) return void tab.queue.push({ seq, data });
    if (seq <= tab.seq) return;
    tab.seq = seq;
    tab.term.write(data);
  });
  await bridge.listen("terminal-exit", ({ id, exitCode }) => {
    const tab = tabs.get(id);
    // Pieces still on their way are written first, so the note comes last.
    if (!tab) return;
    if (!tab.ready) tab.exit = exitCode;
    else tab.term.write("", () => ended(tab, exitCode));
  });
  await bridge.listen("terminal-added", (info) => { document.querySelector(".term-empty")?.remove(); select(addTab(info).info.id); });
  await bridge.listen("terminal-close-asked", async () => {
    const running = [...tabs.values()].filter((tab) => tab.alive).length;
    const close = await ask("Close the terminal?", `${running === 1 ? "A program is" : `${running} programs are`} still running here. Closing ends ${running === 1 ? "it" : "them"} and everything ${running === 1 ? "it" : "they"} started.`, "Close all");
    if (close) void bridge.invoke("terminal_window_close");
  });
  const list = await bridge.invoke("terminal_list");
  for (const info of list ?? []) addTab(info);
  if (list?.length) select(list.at(-1).id);
  else $("term-stage").append(h("div", { class: "term-empty" }, icon("terminal", 20), h("p", null, "No terminals are open. Open one from an agent or a task in Switchyard.")));
}

void start();

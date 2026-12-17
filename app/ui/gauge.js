// The usage gauge: a strip that stays on top of everything and shows, for each agent, how much
// of its session and weekly limit is used, and how many agents are working. Drag it anywhere;
// the arrow opens Switchyard.
const strip = document.getElementById("gauge");
let signature = "";

/** Everything in the strip except the button lets the window be dragged. */
const DRAG = { "data-tauri-drag-region": "" };

/** The two windows worth showing at this size: the short one (session) and the long one (weekly). */
function twoWindows(snapshot) {
  const windows = snapshot.windows;
  const session = windows.find((w) => w.id === "session") ?? windows[0];
  const weekly = windows.find((w) => w !== session && /week/i.test(`${w.id} ${w.label}`)) ?? windows.find((w) => w !== session);
  return [session, weekly].filter(Boolean);
}

function bar(window) {
  const used = Math.min(1, Math.max(0, window.used));
  return h("div", { class: "gauge-row", ...DRAG },
    h("div", { class: `gauge-bar ${level(used)}`, ...DRAG }, h("i", { style: { width: `${used * 100}%` } })),
    h("span", { class: "num", ...DRAG }, `${percent(used)}%`));
}

function render(state) {
  const providers = (state.usage ?? []).filter((u) => u.windows.length);
  const tasks = (state.tasks ?? []).filter((t) => t.status === "running" || t.status === "needs_approval").length;
  const outside = (state.live ?? []).filter((a) => !a.taskId && a.state === "working").length;
  const asking = (state.tasks ?? []).filter((t) => t.status === "needs_approval").length;
  const working = tasks + outside;
  const next = JSON.stringify([providers.map((u) => [u.provider, u.status, twoWindows(u).map((w) => [w.label, percent(w.used), Math.floor(((w.resetsAt ?? 0) - Date.now()) / 60000)])]), working, asking]);
  if (next === signature) return;
  signature = next;

  fill(strip,
    providers.length ? providers.map((snapshot) => {
      const shown = twoWindows(snapshot);
      const lines = shown.map((w) => `${w.label}: ${percent(w.used)}% used${w.resetsAt ? `, resets in ${formatSpan(w.resetsAt - Date.now())}` : ""}`);
      return h("div", { class: "gauge-agent", style: { opacity: snapshot.status === "ok" ? 1 : 0.55 }, ...DRAG,
        title: `${agentName(snapshot.provider)}${snapshot.status === "ok" ? "" : " (last known reading)"}\n${lines.join("\n")}` },
        agentMark(snapshot.provider, 14), h("div", { class: "gauge-bars", ...DRAG }, shown.map(bar)));
    }) : h("span", { class: "gauge-empty", ...DRAG }, "No usage yet"),
    working ? h("div", { class: `gauge-work ${asking ? "asking" : ""}`, ...DRAG, title: asking ? `${asking} waiting for your approval` : `${working} ${working === 1 ? "agent is" : "agents are"} working` },
      h("span", { class: "spinner" }), h("span", { class: "num", ...DRAG }, working)) : null,
    h("button", { class: "gauge-open", title: "Open Switchyard", "aria-label": "Open Switchyard", onclick: () => bridge.invoke("open_main", { view: asking ? "tasks" : null }) }, icon("open", 14)));
  fit();
}

/** The window is made exactly as wide as the strip, so no invisible area around it catches clicks. */
function fit() {
  const api = window.__TAURI__;
  if (!api?.window || !api?.dpi) return;
  const box = strip.getBoundingClientRect();
  void api.window.getCurrentWindow().setSize(new api.dpi.LogicalSize(Math.ceil(box.width), Math.ceil(box.height))).catch(() => {});
}

bridge.subscribe(render, () => {});
// A double click on the strip opens Switchyard too.
strip.addEventListener("dblclick", () => bridge.invoke("open_main", { view: null }));
// Reset times in the tooltips move on even when the numbers do not.
setInterval(() => { signature = ""; }, 60_000);

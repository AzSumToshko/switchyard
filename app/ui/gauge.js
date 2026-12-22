// The usage gauge: a strip that stays on top of everything and shows, for each agent, how much
// of its session and weekly limit is used, and how many agents are working. Drag it anywhere;
// the arrow opens Switchyard. A click on the working count unfolds what each agent is doing.
const strip = document.getElementById("gauge");
const panel = document.getElementById("gauge-panel");
const shell = document.getElementById("gauge-shell");
let signature = "";
let expanded = false;
let latest = { usage: [], tasks: [], live: [] };

/** Everything in the strip except the buttons lets the window be dragged. */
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

/** Everyone working right now: Switchyard's tasks and agents started elsewhere. */
function workers(state) {
  const tasks = (state.tasks ?? []).filter((t) => t.status === "running" || t.status === "needs_approval")
    .map((t) => ({ id: `task:${t.id}`, provider: t.agent, title: t.title, detail: t.status === "needs_approval" ? "Needs your approval" : activityLabel(t), asking: t.status === "needs_approval", project: baseName(t.projectRoot ?? t.worktree?.repo ?? t.cwd) }));
  const outside = (state.live ?? []).filter((a) => !a.taskId && a.state === "working")
    .map((a) => ({ id: a.id, provider: a.provider, title: a.title, detail: a.activity ?? "Working", asking: false, project: baseName(a.project || a.cwd) }));
  return [...tasks, ...outside];
}

const baseName = (path) => String(path ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";

/** The soonest moment one of the shown limits would run out at the current pace. */
const runsOut = (snapshot) => Math.min(...twoWindows(snapshot).map((w) => w.exhaustsAt ?? Infinity));

function render(state) {
  latest = state;
  const providers = (state.usage ?? []).filter((u) => u.windows.length);
  const working = workers(state);
  const asking = working.filter((w) => w.asking).length;
  const minute = Math.floor(Date.now() / 60000);
  const next = JSON.stringify([providers.map((u) => [u.provider, u.status, twoWindows(u).map((w) => [w.label, percent(w.used), w.exhaustsAt ? Math.round(w.exhaustsAt / 60000) : 0])]), working.map((w) => [w.id, w.title, w.detail]), expanded, minute]);
  if (next === signature) return;
  signature = next;

  // Parked in the lower half of the screen, the panel unfolds above the strip; otherwise below it.
  shell.classList.toggle("up", window.screenY + window.outerHeight / 2 > screen.availHeight / 2);
  fill(strip,
    providers.length ? providers.map((snapshot) => {
      const shown = twoWindows(snapshot);
      const out = runsOut(snapshot);
      const lines = shown.map((w) => `${w.label}: ${percent(w.used)}% used${w.resetsAt ? `, resets in ${formatSpan(w.resetsAt - Date.now())}` : ""}${w.exhaustsAt ? `, at this pace used up in ${formatSpan(w.exhaustsAt - Date.now())}` : ""}`);
      return h("div", { class: `gauge-agent${usageLive(snapshot) ? "" : " is-stale"}`, ...DRAG,
        title: `${agentName(snapshot.provider)}${snapshot.status === "estimated" ? " (estimated since the last reading)" : usageLive(snapshot) ? "" : " (last known reading)"}\n${lines.join("\n")}` },
        agentMark(snapshot.provider, 14), h("div", { class: "gauge-bars", ...DRAG }, shown.map(bar)),
        Number.isFinite(out) ? h("span", { class: "gauge-out num", ...DRAG }, `${formatSpan(out - Date.now())} left`) : null);
    }) : h("span", { class: "gauge-empty", ...DRAG }, "No usage yet"),
    working.length ? h("button", { class: `gauge-work ${asking ? "asking" : ""}`, title: `${asking ? `${asking} waiting for your approval. ` : ""}${working.length} ${working.length === 1 ? "agent is" : "agents are"} working. Click to see them.`, "aria-expanded": expanded,
      onclick: () => { expanded = !expanded; signature = ""; render(latest); } },
      // A still dot, not a spinner: this window is always on screen, and anything that moves in it
      // makes the whole strip redraw sixty times a second.
      h("i", { class: "gauge-dot" }), h("span", { class: "num" }, working.length)) : null,
    h("button", { class: "gauge-open", title: "Open Switchyard", "aria-label": "Open Switchyard", onclick: () => bridge.invoke("open_main", { view: asking ? "tasks" : null }) }, icon("open", 14)));

  if (!working.length) expanded = false;
  panel.hidden = !expanded;
  if (expanded) {
    fill(panel, working.slice(0, 8).map((worker) =>
      h("button", { class: "gauge-line", title: `${worker.title}\n${worker.detail}`, onclick: () => bridge.invoke("open_main", { view: worker.id.startsWith("task:") ? worker.id : "map" }) },
        agentMark(worker.provider, 14),
        h("span", { class: "gauge-line-text" }, h("b", { class: "truncate" }, worker.title), h("span", { class: `truncate ${worker.asking ? "asking" : ""}` }, `${worker.project} · ${worker.detail}`)))),
      working.length > 8 ? h("div", { class: "gauge-more" }, `and ${working.length - 8} more`) : null);
  }
  fit();
}

/** The window is made exactly as large as what it shows, so no invisible area around it catches clicks. */
function fit() {
  const box = shell.getBoundingClientRect();
  void bridge.invoke("gauge_resize", { width: Math.ceil(box.width), height: Math.ceil(box.height) });
}

/** When the daemon stops answering, the strip says so instead of freezing on the last reading. */
function offline() {
  if (signature === "offline") return;
  signature = "offline";
  expanded = false;
  panel.hidden = true;
  fill(strip,
    h("span", { class: "gauge-empty", ...DRAG, title: "The Switchyard service is not answering. It restarts by itself; open Switchyard to check." }, "Not connected"),
    h("button", { class: "gauge-open", title: "Open Switchyard", "aria-label": "Open Switchyard", onclick: () => bridge.invoke("open_main", { view: null }) }, icon("open", 14)));
  fit();
}

bridge.subscribe(render, offline);
// A double click on the strip opens Switchyard too.
strip.addEventListener("dblclick", (event) => { if (!event.target.closest("button")) void bridge.invoke("open_main", { view: null }); });

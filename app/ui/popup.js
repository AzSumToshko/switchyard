// Tray popup: limits at a glance, what is running, and the few actions worth having one click away.
const $ = (id) => document.getElementById(id);
let latest = { agents: [], tasks: [], usage: [] };
let listSignature = "";
let limitSignature = "";

const openMain = (view) => {
  void bridge.invoke("open_main", { view: view ?? null });
  void bridge.invoke("hide_popup");
};

/** The projects a quick task can start in: the ones tasks and agents have worked in, most recent first. */
function knownProjects() {
  const seen = new Map();
  const add = (path, name) => { if (path && !seen.has(path.toLowerCase())) seen.set(path.toLowerCase(), { path, name: name || path.split(/[\\/]/).filter(Boolean).pop() }); };
  let last = "";
  try { last = JSON.parse(localStorage.getItem("lastCwd")) ?? ""; } catch { last = ""; }
  for (const task of [...latest.tasks].sort((a, b) => b.createdAt - a.createdAt)) add(task.projectRoot ?? task.worktree?.repo ?? task.cwd, task.projectName);
  for (const agent of latest.live ?? []) add(agent.project, agent.projectName);
  add(last);
  return [...seen.values()].slice(0, 20);
}

function renderLimits() {
  const providers = latest.usage.filter((u) => u.windows.length);
  const signature = JSON.stringify(providers.map((u) => [u.provider, u.status, u.windows.map((w) => [percent(w.used), Math.floor(((w.resetsAt ?? 0) - Date.now()) / 60000)])]));
  if (signature === limitSignature) return;
  limitSignature = signature;
  $("limits").hidden = !providers.length;
  fill($("limits"), providers.flatMap((snapshot) =>
    snapshot.windows.slice(0, 2).map((window, index) =>
      h("div", { class: `pop-limit${usageLive(snapshot) ? "" : " is-stale"}`, title: `${agentName(snapshot.provider)} ${window.label}${window.estimated ? ` (${ESTIMATE_NOTE})` : usageLive(snapshot) ? "" : " (last known reading)"}` },
        index === 0 ? agentMark(snapshot.provider, 14) : h("span"),
        h("span", { class: "what truncate" }, window.label),
        meter(window.used, pace(window)?.elapsed, "thin"),
        h("span", { class: "num" }, `${percent(window.used)}%`),
        h("span", { class: "sub num" }, window.resetsAt ? `Resets in ${formatSpan(window.resetsAt - Date.now())}` : "")))));
}

function decide(task, allow) {
  const wanted = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  const option = task.pendingPermission.options.find((o) => wanted.includes(o.kind));
  void attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option?.optionId ?? null, askId: task.pendingPermission.id }));
}

const stopClick = (run) => (event) => {
  event.stopPropagation();
  run();
};

function taskRow(task) {
  const pending = task.pendingPermission;
  return h("div", { class: "pop-task", onclick: () => openMain(`task:${task.id}`) },
    statusIcon(task.status),
    h("div", { class: "lines" },
      h("div", { class: "title truncate" }, task.title),
      h("div", { class: "sub" }, pending
        ? h("span", { class: "truncate" }, `Asks to: ${pending.title}`)
        : [agentMark(task.agent, 13), h("span", { class: "truncate" }, [agentName(task.agent), taskModel(task)].filter(Boolean).join(" · "))])),
    pending
      ? [h("button", { class: "small primary", onclick: stopClick(() => decide(task, true)) }, "Allow"), h("button", { class: "small danger", onclick: stopClick(() => decide(task, false)) }, "Deny")]
      : isActive(task)
        ? [h("span", { class: "when" }, elapsedLabel(task)), h("button", { class: "quiet icon-button", title: "Stop this task", onclick: stopClick(() => void attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Stopping the task")) }, icon("stop", 14))]
        : h("span", { class: "when" }, formatAgo(task.endedAt ?? task.createdAt)),
  );
}

/** An agent Switchyard did not start: shown so it is not forgotten, opened on the map. */
function outsideRow(agent) {
  return h("div", { class: "pop-task", onclick: () => openMain("map"), title: `${agent.title}\n${agent.activity ?? ""}` },
    h("span", { class: "status" }, h("span", { class: "spinner" })),
    h("div", { class: "lines" },
      h("div", { class: "title truncate" }, agent.title),
      h("div", { class: "sub" }, agentMark(agent.provider, 13), h("span", { class: "truncate" }, `${(agent.project || agent.cwd).split(/[\\/]/).filter(Boolean).pop() ?? ""} · ${agent.activity ?? "Working"}`))),
    h("span", { class: "when" }, agent.kind === "subagent" ? "Sub-agent" : agent.source === "terminal" ? "Terminal" : "Zed"));
}

function render() {
  const outside = (latest.live ?? []).filter((agent) => !agent.taskId && agent.state === "working");
  const active = latest.tasks.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
  const recent = latest.tasks.filter((t) => !isActive(t)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, active.length ? 3 : 5);
  const waiting = active.filter((t) => t.status === "needs_approval").length;
  $("summary").textContent = waiting ? `${waiting} waiting for you` : active.length + outside.length ? `${active.length + outside.length} working` : "Idle";
  renderLimits();

  // Rebuilding on every tick would cancel a click in progress, so only rebuild on real changes.
  const signature = JSON.stringify([[...active, ...recent].map((t) => [t.id, t.status, t.title, t.pendingPermission?.title, taskModel(t)]), outside.map((a) => [a.id, a.title, a.activity]), Math.floor(Date.now() / 60000)]);
  if (signature !== listSignature) {
    listSignature = signature;
    fill($("tasks"),
      active.length ? [h("div", { class: "pop-label" }, "Running"), active.map(taskRow)] : null,
      outside.length ? [h("div", { class: "pop-label" }, "Working outside Switchyard"), outside.slice(0, 6).map(outsideRow)] : null,
      recent.length ? [h("div", { class: "pop-label" }, "Recent"), recent.map(taskRow)] : null,
      !active.length && !recent.length && !outside.length ? h("div", { class: "empty" }, h("p", null, "Nothing has been delegated yet.")) : null);
    $("tasks").style.display = active.length || recent.length || outside.length ? "" : "flex";
  }

  const picker = $("quick-agent");
  const ids = ["auto", ...latest.agents.filter((a) => a.enabled && a.available).map((a) => a.id)];
  if (picker.dataset.ids !== ids.join()) {
    picker.dataset.ids = ids.join();
    fill(picker, ids.map((id) => h("option", { value: id }, id === "auto" ? "Automatic" : agentName(id))));
  }
  const projects = knownProjects();
  const select = $("quick-project");
  const key = projects.map((p) => p.path).join("|");
  if (select.dataset.key !== key) {
    const chosen = select.value || localStorage.getItem("quickProject") || "";
    select.dataset.key = key;
    fill(select, projects.length ? projects.map((p) => h("option", { value: p.path, title: p.path, selected: p.path === chosen }, `in ${p.name}`)) : h("option", { value: "" }, "Choose a folder…"));
  }
}

async function quickStart() {
  const prompt = $("quick-prompt").value.trim();
  if (!prompt) return $("quick-prompt").focus();
  const cwd = $("quick-project").value;
  // Without a known folder the full form is the right place: it has the folder picker.
  if (!cwd) return openMain("new");
  localStorage.setItem("quickProject", cwd);
  const created = await attempt(() => bridge.post("/tasks", { prompt, cwd, manager: "you", agent: $("quick-agent").value }), "Task started");
  if (created) $("quick-prompt").value = "";
}

$("open-main").addEventListener("click", () => openMain());
$("quick-send").addEventListener("click", quickStart);
$("quick-prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void quickStart();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") void bridge.invoke("hide_popup");
});

bridge.subscribe((next) => {
  latest = next;
  render();
}, () => {
  // The daemon is not answering: say so rather than keep showing tasks that may have moved on.
  $("summary").textContent = "Not connected";
  listSignature = "offline";
  fill($("tasks"), h("div", { class: "pop-label" }, "Switchyard is not answering. It restarts by itself; open the main window to check."));
});
bridge.listen("popup-shown", () => $("quick-prompt").focus());

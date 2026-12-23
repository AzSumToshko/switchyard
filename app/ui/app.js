// Main window: the task tree (who manages whom), the inspector, usage and settings.
const state = {
  loaded: false,
  online: true,
  notice: null,
  agents: [],
  tasks: [],
  usage: [],
  view: "tasks",
  filter: "recent",
  project: "",
  query: "",
  selectedId: null,
  detail: null,
  builtFor: null,
  tab: "activity",
  opened: new Set(),
  budget: false,
  budgetProtect: null,
  lastDraft: null,
  plans: [],
  live: [],
  collisions: [],
};

const $ = (id) => document.getElementById(id);
const RECENT_ROOTS = 15;
const TUNABLE_OPTIONS = ["model", "effort", "reasoning_effort", "mode"];
const VIEWS = [["tasks", "Tasks", "tasks"], ["map", "Map", "graph"], ["coord", "Coordination", "coord"], ["today", "Today", "calendar"], ["history", "History", "clock"], ["schedules", "Schedules", "loop"], ["usage", "Usage", "gauge"], ["versions", "Versions", "versions"], ["cleanup", "Cleanup", "trash"], ["settings", "Settings", "sliders"]];
const NAV_GROUPS = [["", ["tasks", "map", "coord"]], ["Activity", ["today", "history"]], ["Automation", ["schedules"]], ["System", ["usage", "versions", "cleanup", "settings"]]];
const store = {
  get: (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set: (key, value) => localStorage.setItem(key, JSON.stringify(value)),
};

const baseName = (path) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
/** The project a task belongs to: its repository when it runs in an isolated copy, else its folder. */
function projectOf(task) {
  // A review runs in the reviewed task's folder, which may be an isolated copy; it belongs to that task's project.
  const reviewed = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
  return task.projectName ?? baseName(task.projectRoot ?? task.worktree?.repo ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? task.cwd);
}

// ---------------- navigation and sidebar ----------------

function setView(view) {
  state.view = view;
  for (const [id] of VIEWS) $(`page-${id}`).classList.toggle("on", id === view);
  sidebarSignature = "";
  renderSidebar();
  if (view === "usage") renderUsage(true);
  if (view === "settings") void renderSettings();
  if (view === "history") renderHistory();
  if (view === "schedules") void renderSchedules();
  if (view === "map") renderMap(true);
  if (view === "today") renderToday();
  if (view === "cleanup") renderCleanup();
  if (view === "versions") renderVersions(); // versions.js
  if (view === "coord") renderCoord(); // coord.js
}

function navigate(target) {
  if (target === "new") {
    setView("tasks");
    openNewTask();
  } else if (VIEWS.some(([id]) => id === target)) setView(target);
  else if (target?.startsWith("task:")) {
    setView("tasks");
    state.project = "";
    setFilter("all");
    select(target.slice(5));
  }
}

let sidebarSignature = "";
/** How many agents of this kind are working, counting the ones started outside Switchyard. */
const working = (agent) => agent.running + outsideAgents().filter((a) => a.provider === agent.id && a.state === "working").length;

function renderSidebar() {
  const active = state.tasks.filter((t) => isActive(t) && t.status !== "paused").length;
  const limits = state.usage.filter((u) => u.windows.length).map((u) => ({ provider: u.provider, worst: u.windows.reduce((a, b) => (b.used > a.used ? b : a)), stale: !usageLive(u) }));
  const signature = JSON.stringify([state.view, active, state.online, state.budget, state.agents.map((a) => [a.id, a.enabled, a.available, working(a)]), limits.map((l) => [l.provider, percent(l.worst.used), l.stale])]);
  if (signature === sidebarSignature) return;
  sidebarSignature = signature;

  fill($("sidebar"),
    h("div", { class: "brand" }, h("span", { class: "logo" }), "Switchyard"),
    // Eight destinations in one flat list read as eight equal things; grouped, the two that matter all day come first.
    h("nav", { "aria-label": "Sections" }, NAV_GROUPS.map(([group, ids]) => [
      group ? h("div", { class: "side-label nav-label" }, group) : null,
      VIEWS.filter(([id]) => ids.includes(id)).map(([id, label, glyph]) =>
        h("button", { class: `nav-item ${state.view === id ? "on" : ""}`, "aria-current": state.view === id ? "page" : null, title: label, onclick: () => setView(id) },
          icon(glyph), label, id === "tasks" && active ? h("span", { class: "count" }, `${active} running`) : null))])),

    h("div", { class: "side-label" }, "Agents"),
    state.agents.filter((a) => a.enabled).map((agent) =>
      h("div", { class: `side-agent ${agent.available ? "" : "off"}`, title: agent.available ? agent.description : agent.unavailableReason },
        agentMark(agent.id), h("span", { class: "truncate" }, agent.label),
        h("span", { class: "state" }, working(agent) ? `${working(agent)} working` : !agent.available ? (agent.custom ? "Not answering" : "Not installed") : "Idle"),
        working(agent) ? h("span", { class: "spinner" }) : null)),

    limits.length ? h("div", { class: "side-label" }, "Limits") : null,
    limits.map(({ provider, worst, stale }) =>
      h("div", { class: `side-limit${stale ? " is-stale" : ""}`, role: "button", tabindex: 0, title: `${worst.label}: ${percent(worst.used)}% used${stale ? " (last known)" : ""}`, onclick: () => setView("usage"), onkeydown: (event) => { if (event.key === "Enter") setView("usage"); } },
        h("span", null, agentName(provider)), meter(worst.used, null, "thin"), h("span", { class: "num" }, `${percent(worst.used)}%`))),

    state.loaded ? budgetToggle() : null,

    h("div", { class: "side-foot", title: state.online ? "The background service is running" : "The background service is not responding" },
      h("span", { class: `dot ${state.online ? "" : "off"}` }), h("span", null, state.online ? "Service running" : "Service offline")),
  );
}

// ---------------- task tree ----------------

function setFilter(filter) {
  state.filter = filter;
  const active = state.tasks.filter(isActive).length;
  fill($("filter"), [["active", "Active"], ["recent", "Recent"], ["all", "All"]].map(([id, label]) =>
    h("button", { class: id === filter ? "on" : "", "aria-pressed": id === filter, onclick: () => setFilter(id) }, label, id === "active" && active ? h("span", { class: "count" }, active) : null)));
  renderTree();
}

let projectSignature = "";

function renderProjectFilter() {
  const projects = [...new Set(state.tasks.map(projectOf))].sort((a, b) => a.localeCompare(b));
  if (state.project && !projects.includes(state.project)) state.project = "";
  const signature = `${projects.join("|")}#${state.project}`;
  if (signature === projectSignature) return;
  projectSignature = signature;
  const select = $("project");
  select.hidden = projects.length < 2;
  fill(select, h("option", { value: "" }, "All projects"), projects.map((name) => h("option", { value: name, selected: name === state.project }, name)));
}

/** Tasks to show: the filters pick tasks, and every picked task brings its ancestors with it. */
function visibleTasks() {
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  const isRoot = (t) => !t.parentId || !byId.has(t.parentId);
  const query = state.query.trim().toLowerCase();
  const inProject = (t) => !state.project || projectOf(t) === state.project;
  let picked;
  if (query) picked = state.tasks.filter((t) => inProject(t) && `${t.title}\n${t.prompt}\n${t.agent}\n${t.manager}\n${t.kind ?? ""}\n${projectOf(t)}`.toLowerCase().includes(query));
  else if (state.filter === "active") picked = state.tasks.filter((t) => inProject(t) && isActive(t));
  else if (state.filter === "all") picked = state.tasks.filter(inProject);
  else {
    const roots = state.tasks.filter((t) => isRoot(t) && inProject(t)).sort((a, b) => b.createdAt - a.createdAt);
    const keep = new Set(roots.slice(0, RECENT_ROOTS).map((t) => t.id));
    picked = state.tasks.filter((t) => {
      let root = t;
      while (root.parentId && byId.has(root.parentId)) root = byId.get(root.parentId);
      return keep.has(root.id) || (isActive(t) && inProject(t));
    });
  }
  const shown = new Set();
  for (let task of picked) {
    while (task && !shown.has(task.id)) {
      shown.add(task.id);
      task = task.parentId ? byId.get(task.parentId) : null;
    }
  }
  return state.tasks.filter((t) => shown.has(t.id));
}

function buildRows(tasks) {
  const ids = new Set(tasks.map((t) => t.id));
  const children = new Map();
  const groups = new Map();
  for (const task of tasks) {
    const nested = task.parentId && ids.has(task.parentId);
    const bucket = nested ? children : groups;
    const key = nested ? task.parentId : task.manager;
    if (!bucket.has(key)) bucket.set(key, []);
    bucket.get(key).push(task);
  }
  const rows = [];
  const walk = (task, ancestors, last) => {
    rows.push({ task, guides: [...ancestors.map((more) => (more ? "line" : "blank")), last ? "elbow" : "tee"] });
    const kids = (children.get(task.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    kids.forEach((kid, i) => walk(kid, [...ancestors, !last], i === kids.length - 1));
  };
  const newest = (list) => Math.max(...list.map((t) => t.createdAt));
  for (const [manager, roots] of [...groups].sort((a, b) => newest(b[1]) - newest(a[1]))) {
    rows.push({ group: manager, count: roots.length });
    roots.sort((a, b) => b.createdAt - a.createdAt).forEach((root, i) => walk(root, [], i === roots.length - 1));
  }
  return rows;
}

let treeSignature = "";
let rowOrder = [];

function renderTree() {
  const tree = $("tree");
  if (!state.loaded) {
    tree.style.display = "";
    return fill(tree, h("div", { class: "skeleton", "aria-label": "Loading tasks" }, [62, 48, 55, 40, 58].map((width) => h("i", { style: { width: `${width}%` } }))));
  }
  const tasks = visibleTasks();
  const signature = JSON.stringify([state.filter, state.query, state.project, state.selectedId, state.tasks.length, tasks.map((t) => [t.id, t.status, t.title, t.agent, t.parentId, t.endedAt, taskModel(t), t.worktree?.state, t.pipeline?.state, t.check?.status, t.compareId])], plansSignature());
  if (signature === treeSignature) return;
  treeSignature = signature;
  const hadFocus = tree.contains(document.activeElement) ? document.activeElement.dataset?.id : null;

  // Tasks that belong to a plan are listed under their plan, not under who started them.
  const plans = visiblePlans();
  if (!tasks.length && !plans.length) {
    rowOrder = [];
    const none = !state.tasks.length;
    const filtered = Boolean(state.query || state.project);
    fill(tree, h("div", { class: "empty" },
      none ? h("div", { class: "art", style: { "--art": "url('img/empty-tasks.svg')" } }) : null,
      h("h2", null, none ? "Nothing has been delegated yet" : filtered ? "No tasks match" : "Nothing is running"),
      h("p", null, none
        ? "Start a task here, or ask an agent in Zed to hand work to another agent. Every hand-off appears in this list as it happens."
        : filtered ? "Try a different search or project." : "Finished tasks are under Recent."),
      h("div", { class: "row" },
        !filtered ? h("button", { class: "primary", onclick: openNewTask }, icon("plus"), "New task") : null,
        filtered ? h("button", { onclick: () => { state.query = ""; state.project = ""; $("search").value = ""; projectSignature = ""; renderProjectFilter(); renderTree(); } }, "Clear filters") : null,
        !none && !filtered ? h("button", { onclick: () => setFilter("recent") }, "Show recent") : null),
    ));
    tree.style.display = "flex";
    return;
  }
  tree.style.display = "";

  const rows = buildRows(tasks.filter((t) => !t.planId));
  const renderRow = (row) => {
    if (row.group) {
      const who = row.group;
      return h("div", { class: "group-head", role: "heading", "aria-level": 2 }, agentMark(who),
        h("span", null, h("b", null, agentName(who)), who === "you" ? " started" : " delegated"),
        h("span", { class: "count" }, `${row.count} ${row.count === 1 ? "task" : "tasks"}`));
    }
    const task = row.task;
    const active = isActive(task);
    const quiet = task.status === "cancelled" || task.status === "interrupted";
    const label = `${task.title}. ${STATUS[task.status]?.label ?? task.status}. ${agentName(task.agent)}.`;
    return h("div", {
        class: `task-row ${task.id === state.selectedId ? "selected" : ""} ${quiet ? "dim" : ""} ${active ? "live" : ""}`,
        role: "button", tabindex: 0, "aria-label": label, "aria-pressed": task.id === state.selectedId, dataset: { id: task.id },
        onclick: () => select(task.id),
        onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(task.id); } },
      },
      h("div", { class: "name" },
        h("span", { class: "guides" }, row.guides.map((kind) => h("span", { class: `guide ${kind}` }))),
        statusIcon(task.status),
        h("span", { class: "title truncate", title: task.title }, task.title),
        task.kind ? h("span", { class: "kind" }, task.kind) : null,
        task.worktree?.state === "active" ? h("span", { class: "flag", title: active ? "Working in an isolated copy" : "Isolated copy, waiting to be applied or discarded" }, icon("branch", 14)) : null,
        task.pipeline ? h("span", { class: "flag", title: `Review loop with ${agentName(task.pipeline.reviewer)}: ${task.pipeline.state}` }, icon("loop", 14)) : null,
        task.compareId ? h("span", { class: "flag", title: "Part of a comparison between agents" }, icon("columns", 14)) : null,
        task.check?.status === "failed" ? h("span", { class: "kind bad", title: `The project's check failed: ${task.check.command ?? ""}` }, "check failed") : null,
        task.status === "needs_approval" ? h("span", { class: "attention" }, "Approval needed") : null),
      agentLabel(task.agent),
      h("span", { class: "model mono truncate", title: taskModel(task) ?? "" }, taskModel(task) ?? ""),
      h("span", { class: "project truncate", title: task.worktree?.repo ?? task.cwd }, projectOf(task)),
      h("span", { class: "when num", title: active ? "" : `Took ${taskElapsed(task)}` }, active ? elapsedLabel(task) : formatAgo(task.endedAt ?? task.createdAt)),
    );
  };
  fill(tree, planBlocks(renderRow), rows.map(renderRow));
  // Keyboard navigation follows what is on screen, plan steps included.
  rowOrder = [...tree.querySelectorAll(".task-row[data-id]")].map((el) => el.dataset.id);
  if (hadFocus) tree.querySelector(`.task-row[data-id="${hadFocus}"]`)?.focus();
}

function moveSelection(delta) {
  if (!rowOrder.length) return;
  const index = rowOrder.indexOf(state.selectedId);
  const next = rowOrder[Math.max(0, Math.min(rowOrder.length - 1, index < 0 ? 0 : index + delta))];
  select(next);
  const row = document.querySelector(`.task-row[data-id="${next}"]`);
  row?.scrollIntoView({ block: "nearest" });
  row?.focus();
}

// ---------------- inspector ----------------

/** The agent's own display name for a setting value ("Full access" for "agent-full-access"). */
function settingName(task, id) {
  const value = task.settings?.[id];
  if (value == null) return null;
  const choice = state.agents.find((a) => a.id === task.agent)?.choices.find((c) => c.id === id);
  return choice?.values.find((v) => v.value === value)?.name ?? value;
}

const effortName = (task) => settingName(task, "effort") ?? settingName(task, "reasoning_effort");

function select(id) {
  if (state.selectedId !== id) {
    state.detail = null;
    state.opened = new Set();
    // A finished task opens on its report: the summary of what was done is what is looked for first.
    const task = state.tasks.find((t) => t.id === id);
    if (task && !isActive(task)) state.tab = "report";
    else if (state.tab === "report") state.tab = "activity";
  }
  state.selectedId = id;
  renderTree();
  renderInspector();
  void refreshDetail();
}

function closeInspector() {
  state.selectedId = null;
  state.detail = null;
  state.builtFor = null;
  renderTree();
  renderInspector();
}

async function refreshDetail() {
  const id = state.selectedId;
  if (!id) return;
  try {
    const task = await bridge.get(`/tasks/${id}`);
    if (state.selectedId !== id) return;
    state.detail = task;
    renderInspector();
  } catch {
    if (state.selectedId === id && !state.tasks.some((t) => t.id === id)) closeInspector();
  }
}

function activityNodes(task) {
  const nodes = [];
  let tools = null;
  task.log.forEach((entry, index) => {
    if (entry.type === "tool") {
      if (!tools) nodes.push((tools = h("div", { class: "tools" })));
      const mark = entry.status === "completed" ? h("span", { class: "status ok" }, icon("check", 14))
        : entry.status === "failed" ? h("span", { class: "status bad" }, icon("x", 14))
        : isActive(task) ? h("span", { class: "spinner" }) : h("span", { class: "status idle" }, icon("slashCircle", 14));
      tools.append(h("div", { class: "tool", title: entry.text }, mark, h("span", { class: "truncate selectable" }, entry.text.replace(/\s+/g, " "))));
      return;
    }
    tools = null;
    const open = state.opened.has(index);
    const toggle = () => {
      open ? state.opened.delete(index) : state.opened.add(index);
      renderInspector();
    };
    const onKey = (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(); } };
    if (entry.type === "user") {
      const long = entry.text.length > 420 || entry.text.split("\n").length > 6;
      nodes.push(h("div", { class: `entry-user ${open ? "open" : ""}` },
        h("div", { class: "who" }, index === 0 ? `Task from ${agentName(task.manager)}` : "Follow-up"),
        h("div", { class: "text selectable" }, entry.text.trim()),
        long ? h("span", { class: "more", role: "button", tabindex: 0, onclick: toggle, onkeydown: onKey }, open ? "Show less" : "Show all") : null));
    } else if (entry.type === "text") nodes.push(h("div", { class: "selectable" }, markdown(entry.text.trim())));
    else if (entry.type === "thought") {
      nodes.push(h("div", { class: `thought ${open ? "open" : ""}`, role: "button", tabindex: 0, "aria-expanded": open, onclick: toggle, onkeydown: onKey, title: open ? "Collapse" : "Show the agent's reasoning" },
        icon(open ? "chevronDown" : "chevronRight", 14), h("span", { class: "text selectable" }, entry.text.trim().replace(/\*\*/g, ""))));
    } else if (entry.type === "error") nodes.push(h("div", { class: "entry-error selectable" }, entry.text));
    else nodes.push(h("div", { class: "note" }, entry.text));
  });
  return nodes;
}

function detailNodes(task) {
  const usage = task.usage ?? {};
  const row = (label, value) => (value == null || value === "" ? null : [h("dt", null, label), h("dd", { class: "selectable" }, value)]);
  const reviewed = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
  return [
    h("dl", { class: "props" },
      row("Agent", agentLabel(task.agent)),
      row("Managed by", agentLabel(task.manager)),
      row("Reviews", reviewed ? h("span", { class: "link", onclick: () => select(reviewed.id) }, reviewed.title) : null),
      row("Model", taskModel(task) ? h("span", { class: "mono" }, taskModel(task)) : h("span", { class: "faint" }, "Not reported yet")),
      row("Effort", effortName(task)),
      row("Mode", settingName(task, "mode")),
      row("Routing", cap(task.routeReason)),
      row("Kind", task.kind),
      row("Status", (STATUS[task.status]?.label ?? task.status) + (task.stopReason && task.stopReason !== "end_turn" ? ` (${task.stopReason})` : "")),
      row("Started", new Date(task.startedAt ?? task.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })),
      row("Duration", taskElapsed(task)),
      row("Turns", task.turns > 1 ? String(task.turns) : null),
      row("Tool calls", String(task.toolCalls)),
      row("Context", usage.used && usage.size ? [`${formatTokens(usage.used)} of ${formatTokens(usage.size)} tokens`, h("div", { class: "margin-top-6px max-width-200px" }, meter(usage.used / usage.size, null, "thin"))] : null),
      row("Tokens used", usage.totalTokens ? usage.totalTokens.toLocaleString() : null),
      row("Cost", usage.cost ? `$${usage.cost.toFixed(3)} (agent's estimate)` : null),
      row("Folder", h("span", { class: "link mono", role: "button", tabindex: 0, title: "Open in Explorer", onclick: () => openFolder(task.cwd) }, task.cwd)),
      row("Branch", task.worktree ? h("span", { class: "mono" }, task.worktree.branch) : null),
      row("Session", task.sessionId ? h("span", { class: "link mono", role: "button", tabindex: 0, title: "Copy", onclick: () => copyText(task.sessionId, "Session id copied") }, task.sessionId) : null),
      row("Check", task.check && task.check.status !== "running" ? `${cap(task.check.status)}: ${task.check.command}` : null),
      row("Commit", task.committed ? `${task.committed.sha} on ${task.committed.branch}${task.committed.pushed ? ", pushed" : ""}${task.committed.pullRequest ? ` · ${task.committed.pullRequest}` : ""}` : null),
      row("Error", task.error),
    ),
    task.plan?.length ? [h("div", { class: "section-title" }, "Plan"), h("div", { class: "plan" }, task.plan.map((item) =>
      h("div", { class: item.status }, h("span", { class: `status ${item.status === "completed" ? "ok" : "idle"}` }, item.status === "in_progress" ? h("span", { class: "spinner" }) : icon(item.status === "completed" ? "checkCircle" : "clock")), h("span", null, item.content))))] : null,
  ];
}

const openFolder = (path) => attempt(() => bridge.invoke("open_folder", { path }));

/** Reads the git diff of an isolated task once, for agents that edit through the shell and report no file changes. */
const gitDiffs = new Map();
function gitDiffNode(task) {
  if (!gitDiffs.has(task.id)) {
    gitDiffs.set(task.id, null);
    bridge.get(`/tasks/${task.id}/diff`).then((result) => { gitDiffs.set(task.id, result.diff ?? ""); bodyKey = ""; renderInspector(); }).catch(() => gitDiffs.set(task.id, ""));
  }
  const diff = gitDiffs.get(task.id);
  if (diff == null) return h("div", { class: "note" }, "Reading the changes…");
  return diff ? h("pre", { class: "md selectable diff-text" }, diff) : null;
}

function changesNodes(task) {
  const changes = task.changes ?? [];
  if (changes.length) return changes.map((change, index) => changeView(change, task.cwd, index < 3));
  const fromGit = task.worktree?.state === "active" && !isActive(task) ? gitDiffNode(task) : null;
  return fromGit ?? h("div", { class: "empty padding-30px-10px" },
    h("p", null, isActive(task) ? "No file edits yet." : "The agent reported no file edits. Edits made through shell commands are not listed here."));
}

function isolatedNode(task) {
  const copy = task.worktree;
  if (!copy) return null;
  const working = isActive(task);
  if (copy.state === "applied") return h("div", { class: "isolated" }, h("div", { class: "row" }, h("span", { class: "status ok" }, icon("checkCircle")), h("span", null, `Applied to ${baseName(copy.repo)} as uncommitted edits.`)));
  if (copy.state === "discarded") return h("div", { class: "isolated" }, h("div", { class: "row" }, h("span", { class: "status idle" }, icon("slashCircle")), h("span", null, "These changes were discarded.")));
  return h("div", { class: "isolated" },
    h("div", null,
      h("div", { class: "what" }, working ? "Working in an isolated copy" : `Isolated copy: ${copy.summary ?? "changes not recorded"}`),
      h("p", null, working
        ? `Nothing reaches ${baseName(copy.repo)} until you apply the result.`
        : `Applying adds the changes to ${baseName(copy.repo)} as uncommitted edits. It is refused if they no longer fit.`)),
    working ? null : h("div", { class: "row" },
      h("button", { class: "primary", disabled: copy.filesChanged === 0, onclick: () => settleCopy(task, "apply") }, "Apply to project"),
      h("button", { class: "danger", onclick: () => confirmAction("Discard these changes?", "The isolated copy and its branch are deleted. This cannot be undone.", "Discard", () => settleCopy(task, "discard")) }, "Discard"),
      h("span", { class: "grow" }),
      h("button", { class: "quiet", onclick: () => openFolder(copy.path) }, icon("folder"), "Open copy")));
}

async function settleCopy(task, action) {
  const done = await attempt(() => bridge.post(`/tasks/${task.id}/${action}`), action === "apply" ? `Applied to ${baseName(task.worktree.repo)}` : "Changes discarded");
  if (done) {
    gitDiffs.delete(task.id);
    void refreshDetail();
  }
}

function taskMenu(task, anchor) {
  const finished = !isActive(task);
  const original = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
  const steer = (path, body, done) => attempt(() => bridge.post(`/tasks/${task.id}/${path}`, body ?? {}), done).then((ok) => { if (ok) void refreshDetail(); return ok; });
  const asks = (task.permissions ?? state.agents.find((a) => a.id === task.agent)?.permissions) === "ask";
  const busy = task.status === "running" || task.status === "needs_approval";
  openMenu(anchor, [
    task.status === "paused" ? { label: "Resume", icon: "play", run: () => steer("unpause", {}, "Resumed") }
      : isActive(task) ? { label: "Pause", icon: "pause", hint: "Stops after the step it is on and keeps its session, to resume later", run: () => steer("pause", {}, "Paused") } : null,
    busy || task.status === "paused" ? { label: "Kill now", icon: "bolt", hint: "Ends the agent and everything it started at once, for when Stop does not work", run: () => confirmAction("Kill this task now?", "Its agent and every process it started are ended at once, mid-step. Files it was writing may be left half done.", "Kill", () => steer("kill", {}, "Killed")) } : null,
    isActive(task) || task.sessionId ? { label: asks ? "Stop asking before it acts" : "Ask me before it acts", icon: "alert", hint: asks ? "It will run commands and edit files without asking" : "It waits for your answer before commands and edits", run: () => steer("permissions", { mode: asks ? "allow" : "ask" }, asks ? "It will not ask" : "It will ask you first") } : null,
    { label: "Photograph the page", icon: "camera", hint: "A picture of the app it works on, kept with the task", run: () => steer("capture", { kind: "page" }, "Picture taken").then((ok) => { if (ok) { state.tab = "preview"; renderInspector(); } }) },
    state.screenShare ? { label: "Photograph the screen", icon: "camera", run: () => steer("capture", { kind: "screen" }, "Picture taken").then((ok) => { if (ok) { state.tab = "preview"; renderInspector(); } }) } : null,
    "-",
    { label: "Run again as a new task", icon: "refresh", run: () => runAgain(task) },
    { label: "Ask another agent to review", icon: "review", disabled: !finished, hint: finished ? "" : "Available when the task has finished", run: () => openReview(task) },
    original && task.status === "done" && task.output
      ? { label: `Send findings to ${agentName(original.agent)}`, icon: "arrowRight", disabled: isActive(original) || !original.sessionId || (original.worktree && original.worktree.state !== "active"), hint: original.worktree && original.worktree.state !== "active" ? "The reviewed task's isolated copy is closed, so it cannot continue" : "Continues the reviewed task with these findings", run: () => sendFindings(task, original) }
      : null,
    { label: "Commit this work…", icon: "commit", disabled: !finished || task.worktree?.state === "active" || task.worktree?.state === "discarded", hint: task.worktree?.state === "active" ? "Apply the isolated copy first" : "", run: () => openCommit(task) },
    "-",
    { label: "Copy the agent's report", icon: "copy", disabled: !task.output, run: () => copyText(task.output, "Report copied") },
    { label: "Copy the prompt", icon: "copy", run: () => copyText(task.prompt, "Prompt copied") },
    { label: "Save prompt as a template", icon: "plus", run: () => saveTemplate(task.prompt, task.kind) },
    { label: "Open the folder", icon: "folder", run: () => openFolder(task.cwd) },
    terminalAction(task), // terminal-open.js
  ].filter(Boolean));
}

let bodyKey = "";

function renderInspector() {
  const panel = $("inspector");
  $("splitter").hidden = !state.selectedId;
  if (!state.selectedId) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const task = state.detail ?? state.tasks.find((t) => t.id === state.selectedId);
  if (!task) return;

  // Build the frame once per task so the reply box keeps its text between refreshes.
  if (state.builtFor !== task.id) {
    state.builtFor = task.id;
    bodyKey = "";
    const reply = h("textarea", { id: "reply", rows: 1, placeholder: "Reply to continue in the same session", "aria-label": "Reply to the agent" });
    reply.addEventListener("input", () => {
      reply.style.height = "auto";
      reply.style.height = `${Math.min(140, reply.scrollHeight)}px`;
    });
    reply.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void sendReply();
      }
    });
    fill(panel,
      h("div", { class: "insp-head", id: "insp-head" }),
      h("div", { class: "insp-stats", id: "insp-stats" }),
      h("div", { id: "insp-approval" }),
      h("div", { class: "notices" }, h("div", { id: "insp-isolated" }), h("div", { id: "insp-banners" })),
      h("div", { class: "insp-tabs" }, h("div", { class: "tabs", id: "insp-tabs", role: "tablist" })),
      h("div", { class: "insp-body", id: "insp-body", role: "tabpanel" }),
      h("div", { class: "composer", id: "insp-composer" },
        h("div", { class: "working", id: "insp-working" }),
        h("div", { class: "box", id: "insp-box" }, reply, iconButton("arrowUp", "Send (Enter)", sendReply, "primary"))),
    );
  }

  const meta = STATUS[task.status] ?? { label: task.status, tone: "idle" };
  const headKey = JSON.stringify([task.id, task.status, task.compareId, task.title, taskModel(task), effortName(task), task.endedAt, Math.floor(Date.now() / 60000), Boolean(task.output), task.sessionId, task.worktree?.state]);
  if ($("insp-head").dataset.key !== headKey) {
    $("insp-head").dataset.key = headKey;
    const more = iconButton("more", "More actions", () => taskMenu(state.detail ?? task, more));
    fill($("insp-head"),
      h("div", { class: "row" },
        h("span", { class: `status ${meta.tone}` }, statusIcon(task.status), meta.label),
        h("span", { class: "faint num" }, isActive(task) ? elapsedLabel(task) : `${taskElapsed(task)} · ${formatAgo(task.endedAt ?? task.createdAt)}`),
        h("span", { class: "grow" }),
        task.compareId ? h("button", { class: "small", onclick: () => openCompare(task) }, icon("columns", 14), "Compare") : null,
        !isActive(task) && task.status === "done" ? h("button", { class: "small", onclick: () => openReview(state.detail ?? task) }, icon("review", 14), "Review") : null,
        terminalButton(state.detail ?? task),
        more,
        iconButton("x", "Close (Esc)", closeInspector)),
      h("div", { class: "title selectable", title: task.title }, task.title),
      h("div", { class: "insp-route" },
        agentLabel(task.manager), h("span", { class: "sep" }, icon("arrowRight", 14)), agentLabel(task.agent),
        taskModel(task) ? [h("span", { class: "sep" }, "·"), h("span", { class: "mono" }, taskModel(task))] : null,
        effortName(task) ? [h("span", { class: "sep" }, "·"), h("span", null, `${effortName(task)} effort`)] : null),
    );
  }

  const usage = task.usage ?? {};
  const stat = (label, value) => (value == null ? null : h("div", null, h("b", { class: "num" }, value), label));
  fill($("insp-stats"),
    stat("Tool calls", String(task.toolCalls)),
    stat("Files changed", String(task.filesChanged.length)),
    stat("Context", usage.used && usage.size ? `${Math.round((usage.used / usage.size) * 100)}%` : null),
    stat("Tokens", usage.totalTokens ? formatTokens(usage.totalTokens) : null),
    stat("Cost", usage.cost ? `$${usage.cost.toFixed(2)}` : null));

  const pending = task.pendingPermission;
  const approvalKey = pending ? `${task.id}:${pending.title}:${pending.options.map((o) => o.optionId).join()}` : "";
  if ($("insp-approval").dataset.key !== approvalKey) {
    $("insp-approval").dataset.key = approvalKey;
    fill($("insp-approval"), pending
      ? h("div", { class: "approval", role: "alert" },
          h("div", null, h("div", { class: "what" }, `${agentName(task.agent)} is asking for permission`), h("div", { class: "selectable" }, pending.title),
            pending.detail && pending.detail !== pending.title ? h("pre", { class: "approval-detail selectable" }, pending.detail) : null),
          h("div", { class: "row" }, pending.options.map((option) =>
            h("button", { class: option.kind === "allow_once" ? "primary" : option.kind.startsWith("allow") ? "" : "danger", onclick: () => attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option.optionId, askId: pending.id })) }, option.name))))
      : null);
  }

  const copyKey = task.worktree ? `${task.id}:${task.worktree.state}:${task.worktree.summary}:${isActive(task)}` : "";
  if ($("insp-isolated").dataset.key !== copyKey) {
    $("insp-isolated").dataset.key = copyKey;
    fill($("insp-isolated"), isolatedNode(task));
  }

  const bannersKey = `${task.id}:${bannerKey(task)}`;
  if ($("insp-banners").dataset.key !== bannersKey) {
    $("insp-banners").dataset.key = bannersKey;
    fill($("insp-banners"), taskBanners(task));
  }

  const pictures = Boolean(task.shots) || Boolean(task.images?.length);
  if (state.tab === "preview" && !pictures) state.tab = "activity";
  // A finished task has a report (app/ui/report.js), and a task watched while it finishes turns to it.
  if (state.tab === "report" && isActive(task)) state.tab = "activity";
  const finishedNow = state.watchedActive === task.id && !isActive(task);
  state.watchedActive = isActive(task) ? task.id : null;
  if (finishedNow && state.tab === "activity") state.tab = "report";
  const changeCount = task.changes?.length ?? task.filesChanged.length;
  fill($("insp-tabs"), [isActive(task) ? null : ["report", "Report"], ["activity", "Activity"], ["changes", "Changes", changeCount], pictures ? ["preview", "Pictures", task.images?.length] : null, ["details", "Details"], ["prompt", "Prompt"]].filter(Boolean).map(([id, label, count]) =>
    h("button", { class: state.tab === id ? "on" : "", role: "tab", "aria-selected": state.tab === id, onclick: () => { state.tab = id; renderInspector(); } }, label, count ? h("span", { class: "count" }, count) : null)));

  const body = $("insp-body");
  if (state.tab === "activity") {
    const log = task.log;
    const key = log ? `a:${task.id}:${log.length}:${log.at(-1)?.text.length ?? 0}:${log.map((e) => e.status?.[0] ?? "").join("")}:${[...state.opened].join()}:${isActive(task)}` : `a:${task.id}:loading`;
    if (key !== bodyKey) {
      const sameTask = bodyKey.startsWith(`a:${task.id}:`);
      const pinned = !sameTask || body.scrollHeight - body.scrollTop - body.clientHeight < 80;
      const top = body.scrollTop;
      bodyKey = key;
      fill(body, log ? h("div", { class: "timeline" }, activityNodes(task)) : h("div", { class: "skeleton padding-0" }, [70, 90, 55].map((width) => h("i", { style: { width: `${width}%` } }))));
      body.scrollTop = pinned ? body.scrollHeight : top;
    }
  } else {
    const key = state.tab === "report" ? `report:${task.id}:${task.status}:${task.endedAt}` : `${state.tab}:${task.id}:${task.shots?.before}:${task.shots?.after}:${task.images?.length}:${task.committed?.sha}:${task.check?.status}:${task.status}:${task.toolCalls}:${task.filesChanged.length}:${task.changes?.length}:${task.changes?.reduce((n, c) => n + c.newText.length, 0)}:${taskModel(task)}:${task.usage?.used}:${task.plan?.map((p) => p.status).join()}:${gitDiffs.get(task.id)?.length}:${task.worktree?.state}`;
    if (key !== bodyKey) {
      const fresh = !bodyKey.startsWith(`${state.tab}:${task.id}:`);
      const top = body.scrollTop;
      bodyKey = key;
      fill(body,
        state.tab === "details" ? detailNodes(task)
        : state.tab === "changes" ? (task.changes ? changesNodes(task) : h("div", { class: "note" }, "Loading…"))
        : state.tab === "preview" ? previewNodes(task)
        : state.tab === "report" ? reportNodes(task)
        : [h("div", { class: "row margin-bottom-10px" }, h("span", { class: "muted grow" }, `What ${agentName(task.manager)} asked for`), h("button", { class: "small", onclick: () => copyText((state.detail ?? task).prompt, "Prompt copied") }, icon("copy", 14), "Copy")),
           h("div", { class: "prompt-text selectable" }, task.prompt)]);
      body.scrollTop = fresh ? 0 : top;
    }
  }

  // A scheduled task has its own banner with its own buttons.
  const working = isActive(task) && task.status !== "scheduled";
  const paused = task.status === "paused";
  const busy = task.status === "running" || task.status === "needs_approval";
  const continuable = Boolean(task.sessionId) && (!task.worktree || task.worktree.state === "active");
  $("insp-composer").hidden = !working && !continuable;
  $("insp-working").hidden = !working;
  // While it works, what is typed interrupts it; while it is paused, it resumes it.
  $("insp-box").hidden = !(busy || paused || (!working && continuable));
  $("reply").placeholder = busy ? "Tell it something now: it stops, reads this and carries on" : paused ? "Resume with a message (optional)" : "Reply to continue in the same session";
  const steer = (path, done) => attempt(() => bridge.post(`/tasks/${task.id}/${path}`), done).then((ok) => { if (ok) void refreshDetail(); });
  const workingKey = working ? `${task.id}:${task.status}:${task.phase}` : "";
  if ($("insp-working").dataset.key !== workingKey) {
    $("insp-working").dataset.key = workingKey;
    fill($("insp-working"), working ? [
      paused ? h("span", { class: "status warn" }, icon("pause")) : task.status === "needs_approval" ? h("span", { class: "status warn" }, icon("alert")) : h("span", { class: "spinner" }),
      h("span", { class: "grow" }, paused ? "Paused. Its session is kept." : activityLabel(task)),
      paused ? h("button", { class: "primary small", onclick: () => steer("unpause", "Resumed") }, icon("play", 14), "Resume")
        : h("button", { class: "small", title: "Stops after the step it is on and keeps the session", onclick: () => steer("pause", "Paused") }, icon("pause", 14), "Pause"),
      h("button", { class: "danger small", onclick: () => attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Stopping the task") }, icon("stop", 14), "Stop"),
      busy || paused ? iconButton("bolt", "Kill now: ends it and everything it started at once", () => confirmAction("Kill this task now?", "Its agent and every process it started are ended at once, mid-step. Files it was writing may be left half done.", "Kill", () => steer("kill", "Killed")), "danger") : null,
    ] : null);
  }
}

async function sendReply() {
  const input = $("reply");
  const message = input.value.trim();
  const task = state.detail ?? state.tasks.find((t) => t.id === state.selectedId);
  if (!state.selectedId || (!message && task?.status !== "paused")) return;
  const route = task?.status === "paused" ? "unpause" : task?.status === "running" || task?.status === "needs_approval" ? "interrupt" : "message";
  if (await attempt(() => bridge.post(`/tasks/${state.selectedId}/${route}`, { message: message || undefined }), route === "interrupt" ? "Sent. It reads it now" : route === "unpause" ? "Resumed" : undefined)) {
    input.value = "";
    input.style.height = "auto";
    void refreshDetail();
  }
}

/** Starts the same task again. The list only carries a shortened prompt, so the full task is read first. */
async function runAgain(task) {
  const full = await attempt(() => bridge.get(`/tasks/${task.id}`));
  if (!full?.id) return;
  const created = await attempt(() => bridge.post("/tasks", {
    prompt: full.prompt, cwd: full.worktree?.repo ?? full.cwd, manager: "you", agent: full.agent, kind: full.kind, options: full.options, isolate: Boolean(full.worktree),
  }), "Started again as a new task");
  if (created?.id) select(created.id);
}

// ---------------- reviews ----------------

function reviewPrompt(task, note) {
  // Paths are given relative to the task's folder: an isolated copy's own path stops existing once it is applied.
  const relative = (file) => (file.startsWith(task.cwd) ? file.slice(task.cwd.length).replace(/^[\\/]/, "") : file);
  const files = task.filesChanged.length ? task.filesChanged.map((file) => `- ${relative(file)}`).join("\n") : "(none reported)";
  return [
    `Review the work another agent (${agentName(task.agent)}) has just done in this folder. Do not rewrite it and do not change any files: report what you find.`,
    `The task it was given:\n${task.prompt}`,
    `Its own report:\n${task.output || "(it wrote no report)"}`,
    `Files it changed:\n${files}`,
    "Check that the work does what the task asked. Look for bugs, regressions, missed requirements and anything left unfinished, and run the project's tests or build if it has them.",
    "Reply with a verdict first (ready, or needs changes), then your findings ordered by severity with file and line, then anything you could not verify.",
    note ? `Pay particular attention to: ${note}` : "",
  ].filter(Boolean).join("\n\n");
}

function openReview(task) {
  const candidates = state.agents.filter((a) => a.enabled && a.available);
  let chosen = (candidates.find((a) => a.id !== task.agent && a.kinds.includes("review")) ?? candidates.find((a) => a.id !== task.agent) ?? candidates[0])?.id;
  if (!chosen) return toast("No agent is available to review.", "error");
  const agents = h("div", { class: "choice" });
  const note = h("textarea", { rows: 2, placeholder: "Optional: what should the reviewer look at most closely?", "aria-label": "Focus of the review" });
  const draw = () => fill(agents, candidates.map((a) =>
    h("button", { class: a.id === chosen ? "on" : "", "aria-pressed": a.id === chosen, onclick: () => { chosen = a.id; draw(); } }, agentMark(a.id), a.label, a.id === task.agent ? h("span", { class: "faint" }, "(did the work)") : null)));
  draw();
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Ask for a review"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("p", { class: "muted" }, `The reviewer reads what ${agentName(task.agent)} was asked, its report and the files it changed, then reports findings without editing anything.`),
      h("div", { class: "field" }, h("span", { class: "label" }, "Reviewer"), agents),
      h("div", { class: "field" }, h("span", { class: "label" }, "Focus"), note)),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", onclick: async () => {
        const full = await attempt(() => bridge.get(`/tasks/${task.id}`));
        if (!full?.id) return;
        const created = await attempt(() => bridge.post("/tasks", {
          prompt: reviewPrompt(full, note.value.trim()), title: `Review: ${full.title}`, reviewOf: full.id, cwd: full.cwd, manager: "you", agent: chosen, kind: "review",
        }), "Review started");
        if (!created?.id) return;
        close();
        select(created.id);
      } }, "Start review")),
  ], "medium").overlay.querySelector("textarea").focus();
}

async function sendFindings(review, original) {
  const sent = await attempt(() => bridge.post(`/tasks/${original.id}/message`, {
    message: `${agentName(review.agent)} reviewed your work on this task. Address its findings, then report what you changed and anything you disagree with.\n\nReview:\n${review.output}`,
  }), `Findings sent to ${agentName(original.agent)}`);
  if (sent) select(original.id);
}

// ---------------- templates ----------------

const BUILT_IN_TEMPLATES = [
  { name: "Review my changes", kind: "review", prompt: "Review the uncommitted changes in this repository (the git diff and any untracked files). Report bugs, regressions and unfinished work, ordered by severity, with file and line. Do not change any files." },
  { name: "Polish a screen", kind: "ui", prompt: "Polish the user interface of [the screen or component]. Keep its behaviour as it is. Improve spacing, visual hierarchy and the states it is missing (hover, focus, empty, loading, error), make it work at narrow widths, and use the project's existing design tokens." },
  { name: "Write tests", kind: "", prompt: "Write tests for [the file or feature]. Cover the main paths and the edge cases, follow the style of the project's existing tests, and run them before reporting." },
  { name: "Make an image", kind: "image", prompt: "Create [describe the image] and save it as [path]. Match the project's visual style, and check the file's format and dimensions before reporting." },
];

const userTemplates = () => store.get("templates", []);

function saveTemplate(prompt, kind) {
  const text = prompt.trim();
  if (!text) return toast("Write the task first.", "error");
  const name = text.split("\n")[0].slice(0, 32).trim() + (text.length > 32 ? "…" : "");
  store.set("templates", [{ name, prompt: text, kind: kind ?? "" }, ...userTemplates().filter((t) => t.prompt !== text)].slice(0, 12));
  toast("Saved as a template");
}

// ---------------- dialogs ----------------

function openDialog(build, extraClass = "") {
  const dialog = h("div", { class: `dialog ${extraClass}`, role: "dialog", "aria-modal": "true", "aria-labelledby": "dialog-title" });
  const overlay = h("div", { class: "overlay", onmousedown: (event) => { if (event.target === overlay) close(); } }, dialog);
  let restoreFocus = () => {};
  const close = () => {
    overlay.remove();
    restoreFocus();
  };
  overlay.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } });
  fill(dialog, build(close));
  document.body.append(overlay);
  restoreFocus = trapFocus(dialog);
  return { close, overlay };
}

function confirmAction(title, text, actionLabel, run) {
  const { overlay } = openDialog((close) => [
    h("div", { class: "dialog-body" }, h("h1", { id: "dialog-title" }, title), h("p", { class: "muted" }, text)),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", id: "confirm-yes", onclick: () => { close(); void run(); } }, actionLabel)),
  ], "confirm");
  overlay.querySelector("#confirm-yes").focus();
}

function openNewTask(prefill) {
  if (document.querySelector(".overlay")) return;
  const form = { agent: "auto", kind: "", options: {}, isolate: store.get("isolate", false), loop: false, reviewer: "", rounds: 2, compare: false, rival: "", more: false, permissions: "", capture: false, screen: false };
  const kinds = [...new Set(state.agents.filter((a) => a.enabled).flatMap((a) => [...a.kinds, ...a.never]))].sort();
  const recentDirs = [...new Set(state.tasks.map((t) => t.worktree?.repo ?? t.cwd).reverse())].slice(0, 8);
  const usable = () => state.agents.filter((a) => a.enabled && a.available);
  let profiles = [];
  bridge.get("/projects").then((list) => { profiles = list; refresh(); }).catch(() => {});

  const prompt = h("textarea", { class: "prompt", "aria-label": "Task", placeholder: "What should be done? The agent starts with no other context: say what you want, which files matter, and what done looks like." });
  const firstFolder = prefill?.cwd || store.get("lastCwd", "") || (state.tasks.at(-1)?.worktree?.repo ?? state.tasks.at(-1)?.cwd ?? "");
  const folders = [firstFolder];
  const folderBox = h("div", { class: "stack gap-6px" });
  const agents = h("div", { class: "choice" });
  const options = h("div", { class: "dialog-grid" });
  const templates = h("div", { class: "templates" });
  const routeHelp = h("div", { class: "help" });
  const profileHelp = h("div", { class: "help" });
  const more = h("div", { class: "stack gap-12px" });
  const startButton = h("button", { class: "primary", onclick: () => submit() }, "Start task");
  const kindBox = h("div", { class: "templates", role: "group", "aria-label": "Kind of work" });
  const kindField = h("div", { class: "field" }, h("span", { class: "label" }, "Kind of work"), kindBox);

  /** The profile of the first folder: the deepest profile path that contains it. */
  const profileOf = (folder) => {
    const target = `${folder.toLowerCase().replace(/[\\/]+$/, "")}\\`;
    return profiles.filter((p) => target.startsWith(`${p.path.toLowerCase().replace(/[\\/]+$/, "")}\\`)).sort((a, b) => b.path.length - a.path.length)[0];
  };

  const drawFolders = () => fill(folderBox, folders.map((value, index) => {
    const input = h("input", { value, placeholder: "C:\\path\\to\\project", list: "recent-dirs", spellcheck: false, "aria-label": index ? `Folder ${index + 1}` : "Folder", oninput: () => { folders[index] = input.value; refreshHints(); } });
    return h("div", { class: "folder" }, input,
      h("button", { title: "Choose a folder", onclick: async () => { const picked = await bridge.pickFolder(input.value); if (picked) { folders[index] = picked; drawFolders(); refreshHints(); } } }, icon("folder"), "Browse"),
      // The first folder cannot be removed; an empty slot keeps its field the same width as the others.
      index ? iconButton("x", "Remove this folder", () => { folders.splice(index, 1); drawFolders(); refreshHints(); }) : folders.length > 1 ? h("span", { class: "width-32px flex-none" }) : null);
  }));

  const useTemplate = (template) => {
    prompt.value = template.prompt;
    if (template.kind && kinds.includes(template.kind)) form.kind = template.kind;
    refresh();
    prompt.focus();
    // Put the cursor on the first placeholder so it can be typed over.
    const hole = template.prompt.match(/\[[^\]]+\]/);
    if (hole) prompt.setSelectionRange(hole.index, hole.index + hole[0].length);
  };
  const drawTemplates = () => fill(templates,
    h("span", { class: "label" }, "Start from"),
    BUILT_IN_TEMPLATES.map((template) => h("button", { class: "template", onclick: () => useTemplate(template) }, template.name)),
    userTemplates().map((template) => h("button", { class: "template", title: template.prompt, onclick: () => useTemplate(template) }, template.name,
      h("span", { class: "remove", role: "button", "aria-label": `Delete template ${template.name}`, title: "Delete this template", onclick: (event) => { event.stopPropagation(); store.set("templates", userTemplates().filter((t) => t.prompt !== template.prompt)); drawTemplates(); } }, icon("x", 12)))));

  const pick = (id) => { form.agent = id; form.options = {}; refresh(); };

  const refreshHints = () => {
    const count = folders.filter((f) => f.trim()).length;
    const profile = profileOf(folders[0] ?? "");
    profileHelp.textContent = count > 1 ? `Starts ${count} tasks, one in each folder.`
      : profile ? `${profile.name}: ${[profile.notes.trim() ? "its notes are included" : "", profile.check ? `checked with ${profile.check}` : "", profile.agent && form.agent === "auto" ? `goes to ${agentName(profile.agent)} by default` : ""].filter(Boolean).join(", ") || "has a profile"}.`
      : "";
    startButton.textContent = form.compare ? "Start both" : count > 1 ? `Start ${count} tasks` : "Start task";
  };

  const refresh = () => {
    fill(kindBox, ["", ...kinds].map((k) => h("button", { class: `template ${form.kind === k ? "on" : ""}`, "aria-pressed": form.kind === k, onclick: () => { form.kind = k; refresh(); } }, k ? cap(k) : "Not specified")));
    fill(agents,
      h("button", { class: form.agent === "auto" ? "on" : "", "aria-pressed": form.agent === "auto", onclick: () => pick("auto") }, icon("spark"), "Route automatically"),
      state.agents.filter((a) => a.enabled).map((a) =>
        h("button", { class: form.agent === a.id ? "on" : "", "aria-pressed": form.agent === a.id, disabled: !a.available, title: a.available ? a.description : a.unavailableReason, onclick: () => pick(a.id) }, agentMark(a.id), a.label)));
    const chosen = state.agents.find((a) => a.id === form.agent);
    if (!chosen) {
      const specialist = state.agents.find((a) => a.available && form.kind && a.kinds.includes(form.kind));
      routeHelp.textContent = state.budget ? "Budget mode is on: work goes to the other agents where it can."
        : !form.kind ? "Choose the kind of work and Switchyard picks the agent that is set up for it."
        : specialist ? `${cap(form.kind)} work goes to ${specialist.label}.` : `No agent is set up for ${form.kind} work, so the default agent takes it.`;
      fill(options);
      options.hidden = true;
    } else {
      options.hidden = false;
      const spent = chosen.limit && chosen.limit.used >= 0.995;
      routeHelp.textContent = form.kind && chosen.never.includes(form.kind) ? `${chosen.label} is set to never receive ${form.kind} work. Change the kind or the agent.`
        : spent ? `${chosen.label} has used up its ${chosen.limit.label.toLowerCase()} limit. The task will wait and start by itself after the reset.` : chosen.description;
      const tunable = chosen.choices.filter((c) => TUNABLE_OPTIONS.includes(c.id));
      fill(options, tunable.length
        ? tunable.map((choice) => {
            const fallback = chosen.defaults[choice.id];
            const select = h("select", { onchange: () => { if (select.value) form.options[choice.id] = select.value; else delete form.options[choice.id]; } },
              h("option", { value: "" }, fallback != null ? `Default (${choice.values.find((v) => v.value === String(fallback))?.name ?? fallback})` : "Default"),
              choice.values.map((v) => h("option", { value: v.value }, v.name)));
            return h("label", { class: "field" }, h("span", { class: "label" }, choice.name), select);
          })
        : h("div", { class: "help" }, `Model and effort can be chosen here once ${chosen.label} has run a task.`));
    }

    // Reviewer and rival default to an agent other than the one doing the work.
    const others = usable().filter((a) => a.id !== form.agent);
    if (!others.some((a) => a.id === form.reviewer)) form.reviewer = (others.find((a) => a.kinds.includes("review")) ?? others[0])?.id ?? "";
    if (!others.some((a) => a.id === form.rival)) form.rival = others[0]?.id ?? "";
    const agentSelect = (value, onChange, label) => h("select", { "aria-label": label, class: "width-150px", onchange: (event) => onChange(event.target.value) }, others.map((a) => h("option", { value: a.id, selected: a.id === value }, a.label)));
    const active = [form.isolate ? "isolated copy" : "", form.loop ? "review loop" : "", form.compare ? "compare" : "", folders.length > 1 ? `${folders.length} folders` : "", form.permissions === "ask" ? "asks first" : form.permissions === "allow" ? "does not ask" : "", form.capture || form.screen ? "pictures" : ""].filter(Boolean);
    const asksByDefault = (state.agents.find((a) => a.id === form.agent)?.permissions ?? "allow") === "ask";
    fill(more,
      h("button", { class: "quiet disclosure", "aria-expanded": form.more, onclick: () => { form.more = !form.more; refresh(); } },
        icon(form.more ? "chevronDown" : "chevronRight", 14), "More options", active.length ? h("span", { class: "count" }, active.join(", ")) : null),
      form.more ? [
        h("label", { class: "check-row" }, toggle(form.isolate || form.compare, (value) => { form.isolate = value; refresh(); }, "Work in an isolated copy"),
          h("span", { class: "text" }, h("b", null, "Work in an isolated copy"),
            h("div", { class: "help" }, "The agent works on its own branch in a separate folder, and you apply the result when you have looked at it. Needs a git repository; your uncommitted changes are not part of the copy."))),
        h("div", { class: "check-row" }, toggle(form.loop, (value) => { form.loop = value; if (value) form.compare = false; refresh(); }, "Review loop"),
          h("span", { class: "text" }, h("b", null, "Review loop"),
            h("div", { class: "help" }, "When the work is done another agent reviews it, and its findings go back for fixing until the reviewer is satisfied. Runs by itself and tells you how it ended."),
            form.loop ? h("div", { class: "row margin-top-8px" }, h("span", { class: "muted" }, "Reviewed by"), agentSelect(form.reviewer, (v) => (form.reviewer = v), "Reviewer"),
              h("span", { class: "muted" }, "for up to"), h("select", { "aria-label": "Rounds", class: "width-110px", onchange: (event) => (form.rounds = Number(event.target.value)) }, [1, 2, 3].map((n) => h("option", { value: n, selected: n === form.rounds }, `${n} ${n === 1 ? "round" : "rounds"}`)))) : null)),
        h("div", { class: "check-row" }, toggle(form.compare, (value) => { form.compare = value; if (value) form.loop = false; refresh(); }, "Compare two agents"),
          h("span", { class: "text" }, h("b", null, "Compare two agents"),
            h("div", { class: "help" }, "Both do the same task in isolated copies. You look at the two results side by side and apply the one you prefer."),
            form.compare ? h("div", { class: "row margin-top-8px" }, h("span", { class: "muted" }, "Against"), agentSelect(form.rival, (v) => (form.rival = v), "Second agent")) : null)),
        h("div", { class: "check-row" }, toggle(form.permissions ? form.permissions === "ask" : asksByDefault, (value) => { form.permissions = value ? "ask" : "allow"; refresh(); }, "Ask me before it acts"),
          h("span", { class: "text" }, h("b", null, "Ask me before it acts"),
            h("div", { class: "help" }, "It waits for your answer, here or on the phone, before it runs a command or edits a file. Off: it works without asking."))),
        h("div", { class: "check-row" }, toggle(form.capture, (value) => { form.capture = value; refresh(); }, "Photograph the app"),
          h("span", { class: "text" }, h("b", null, "Photograph the app"),
            h("div", { class: "help" }, "Takes a picture of the page it works on before and after, to check the result by eye."))),
        state.screenShare ? h("div", { class: "check-row" }, toggle(form.screen, (value) => { form.screen = value; refresh(); }, "Photograph the screen when done"),
          h("span", { class: "text" }, h("b", null, "Photograph the screen when it is done"),
            h("div", { class: "help" }, "A picture of this computer's screen, kept with the task."))) : null,
        h("div", { class: "check-row" }, h("span", { class: "width-32px flex-none display-flex justify-content-center padding-top-2px" }, icon("folder")),
          h("span", { class: "text" }, h("b", null, "Run in several folders"),
            h("div", { class: "help" }, "Starts the same task once per folder, for a change you want in every project."),
            h("div", { class: "margin-top-8px" }, h("button", { class: "small", onclick: () => { folders.push(""); drawFolders(); refreshHints(); refresh(); } }, icon("plus", 14), "Add a folder")))),
      ] : null);
    refreshHints();
  };

  let closeDialog;
  let starting = false;
  const submit = async () => {
    const text = prompt.value.trim();
    const targets = [...new Set(folders.map((f) => f.trim()).filter(Boolean))];
    if (starting) return;
    if (!text) return prompt.focus();
    if (!targets.length) return toast("Choose the folder the agent should work in.", "error");
    const first = state.agents.find((a) => a.id === form.agent);
    if (form.compare && !first) return toast("To compare, choose the first agent yourself instead of routing automatically.", "error");
    if ((form.compare && !form.rival) || (form.loop && !form.reviewer)) return toast("There is no second agent available for that.", "error");
    starting = true;
    const base = { prompt: text, manager: "you", kind: form.kind || undefined, options: Object.keys(form.options).length ? form.options : undefined,
      permissions: form.permissions || undefined, capture: form.capture || undefined, screenOnFinish: form.screen || undefined };
    const group = `g${Date.now().toString(36)}`;
    const requests = form.compare
      ? [form.agent, form.rival].map((agent) => ({ ...base, cwd: targets[0], agent, isolate: true, compareId: group, options: agent === form.agent ? base.options : undefined }))
      : targets.map((cwd) => ({ ...base, cwd, agent: form.agent, isolate: form.isolate || undefined, batchId: targets.length > 1 ? group : undefined, pipeline: form.loop ? { reviewer: form.reviewer, maxRounds: form.rounds } : undefined }));
    const created = [];
    for (const request of requests) {
      const task = await attempt(() => bridge.post("/tasks", request));
      if (!task?.id) break;
      created.push(task);
    }
    starting = false;
    if (!created.length) return;
    store.set("lastCwd", targets[0]);
    store.set("isolate", form.isolate);
    closeDialog();
    setView("tasks");
    if (created.length < requests.length) toast(`${created.length} of ${requests.length} tasks started; the rest were refused.`, "error");
    else if (created.length > 1) toast(`${created.length} tasks started`);
    else if (created[0].status === "scheduled") toast("The task is waiting for the limit to reset");
    select(created[0].id);
  };

  const { overlay } = openDialog((close) => {
    closeDialog = close;
    return [
      h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "New task"), iconButton("x", "Close (Esc)", close)),
      h("div", { class: "dialog-body" },
        h("div", { class: "field" }, h("span", { class: "label" }, "Task"), prompt, templates),
        h("div", { class: "field" }, h("span", { class: "label" }, "Agent"), agents, routeHelp),
        kindField,
        h("div", { class: "field" }, h("span", { class: "label" }, "Folder"), folderBox, profileHelp),
        h("datalist", { id: "recent-dirs" }, recentDirs.map((dir) => h("option", { value: dir }))),
        options,
        more),
      h("div", { class: "dialog-foot" }, h("span", { class: "help grow" }, h("kbd", null, "Ctrl"), " ", h("kbd", null, "Enter"), " to start"),
        h("button", { class: "quiet", onclick: () => { saveTemplate(prompt.value, form.kind); drawTemplates(); } }, "Save as template"),
        h("button", { onclick: close }, "Cancel"), startButton),
    ];
  });
  overlay.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void submit(); });
  drawTemplates();
  drawFolders();
  refresh();
  prompt.focus();
  if (prefill?.prompt) {
    // Sent from the editor: the context is in place and the cursor goes above it for the instruction.
    prompt.value = prefill.prompt;
    prompt.style.minHeight = "190px";
    prompt.setSelectionRange(0, 0);
    prompt.scrollTop = 0;
  }
}

// ---------------- usage ----------------

const USAGE_STATUS = { ok: "Live", estimated: "Estimated", stale: "Last known reading", needsAuth: "Sign-in needed", error: "Unavailable", absent: "Not set up", off: "Not read" };
let usageSignature = "";

function renderUsage(force) {
  if (state.view !== "usage") return;
  const minute = (time) => Math.floor((time - Date.now()) / 60000);
  const signature = JSON.stringify([state.usage.map((u) => [u.provider, u.status, u.note, minute(u.fetchedAt), u.windows.map((w) => [w.id, percent(w.used), minute(w.resetsAt ?? 0)])]), state.tasks.length, state.tasks.filter(isActive).length]);
  if (!force && signature === usageSignature) return;
  usageSignature = signature;

  const providers = state.usage.map((snapshot) => {
    const live = usageLive(snapshot);
    const estimated = snapshot.status === "estimated";
    return h("div", { class: "provider" },
      h("div", { class: "provider-head" },
        agentMark(snapshot.provider, 20), h("h2", null, agentName(snapshot.provider)),
        snapshot.plan ? h("span", { class: "badge" }, snapshot.plan) : null,
        // How fresh the reading is sits beside the name, in the same place for every agent.
        h("span", { class: live ? "muted" : "status warn" }, !snapshot.windows.length ? USAGE_STATUS[snapshot.status]
          : estimated ? `estimated, last read ${formatAgo(snapshot.fetchedAt)}`
          : live ? (snapshot.fetchedAt ? `updated ${formatAgo(snapshot.fetchedAt)}` : "live")
          : `${USAGE_STATUS[snapshot.status]}${snapshot.fetchedAt ? `, from ${formatAgo(snapshot.fetchedAt)}` : ""}`),
        h("span", { class: "grow" })),
      snapshot.windows.map((window) => {
        const rate = pace(window);
        return h("div", { class: `limit${live ? "" : " is-stale"}` },
          h("div", null,
            h("div", { class: "name" }, window.label),
            h("div", { class: "sub num" }, window.resetsAt ? `Resets in ${formatSpan(window.resetsAt - Date.now())} · ${formatClock(window.resetsAt)}` : "")),
          meter(window.used, rate?.elapsed),
          h("div", { class: "pct num", title: window.estimated ? ESTIMATE_NOTE : null }, window.estimated ? "≈" : null, percent(window.used), h("small", null, "%")),
          rate?.text ? h("div", { class: `pace ${rate.tone}` }, rate.text) : null);
      }),
      snapshot.note || !snapshot.windows.length ? h("div", { class: "provider-note" }, snapshot.note || "No limits reported.") : null,
    );
  });

  const rows = state.agents.map((agent) => {
    const mine = state.tasks.filter((t) => t.agent === agent.id);
    if (!mine.length) return null;
    const sum = (read) => mine.reduce((total, t) => total + (read(t) ?? 0), 0);
    const cost = sum((t) => t.usage?.cost);
    return h("tr", null,
      h("td", null, agentLabel(agent.id)),
      h("td", { class: "r num" }, mine.length),
      h("td", { class: "r num" }, mine.filter((t) => t.status === "done").length),
      h("td", { class: "r num" }, mine.filter((t) => t.status === "failed").length),
      h("td", { class: "r num" }, sum((t) => t.toolCalls)),
      h("td", { class: "r num" }, formatTokens(sum((t) => t.usage?.totalTokens)) || "–"),
      h("td", { class: "r num" }, cost ? `$${cost.toFixed(2)}` : "–"),
      h("td", { class: "r num" }, formatDuration(sum((t) => (t.endedAt ?? Date.now()) - (t.startedAt ?? t.createdAt)))));
  }).filter(Boolean);

  const scroll = $("page-usage").querySelector(".page-body")?.scrollTop ?? 0;
  fill($("page-usage"),
    h("header", { class: "page-head" }, h("h1", null, "Usage"), h("span", { class: "grow" }),
      h("button", { onclick: () => attempt(async () => {
        const key = (u, w) => `${u.provider}:${w.id}`;
        const before = new Map(state.usage.flatMap((u) => u.windows.map((w) => [key(u, w), percent(w.used)])));
        state.usage = await bridge.post("/usage/refresh");
        const moved = state.usage.flatMap((u) => u.windows.filter((w) => before.has(key(u, w)) && before.get(key(u, w)) !== percent(w.used))
          .map((w) => `${agentName(u.provider)} ${w.label.toLowerCase()} ${before.get(key(u, w))}% to ${percent(w.used)}%`));
        const unread = state.usage.filter((u) => u.status !== "ok" && u.windows.length).map((u) => agentName(u.provider));
        // Say what the reading found, so a refresh that changes nothing does not look like one that did not happen.
        toast(unread.length ? `${unread.join(" and ")} could not be read just now; showing the last reading` : moved.length ? moved.slice(0, 3).join(" · ") : "Read again: nothing has changed");
        renderUsage(true);
        renderSidebar();
      }) }, icon("refresh"), "Refresh")),
    h("div", { class: "page-body padded" }, h("div", { class: "narrow" },
      state.usage.length && state.usage.every((u) => u.status === "off") ? h("div", { class: "banner-note" },
        h("div", { class: "grow" }, h("b", null, "Usage limits are not being read"),
          h("p", { class: "muted" }, "To show them, Switchyard uses the sign-in the agents' own tools saved on this computer and asks each provider for the figures. Nothing else is sent, and the sign-in never leaves this computer.")),
        h("button", { class: "primary", onclick: async () => {
          const config = await attempt(() => bridge.get("/config"));
          if (!config) return;
          config.read_usage = true;
          if (await attempt(() => bridge.post("/config", config), "Usage limits will be read")) { state.usage = await bridge.post("/usage/refresh").catch(() => state.usage); renderUsage(true); renderSidebar(); }
        } }, "Read them")) : null,
      h("section", null,
        h("div", { class: "section-head" },
          h("div", { class: "grow" }, h("h2", null, "Subscription limits"), h("p", null, "Read with each tool's own sign-in on this computer. You are notified when a limit passes 80% and 95%.")),
          h("div", { class: "legend" }, h("span", null, h("i"), "Time passed in the window"))),
        h("div", { class: "stack" }, providers)),
      insightsSection(),
      performanceSection(),
      h("section", null,
        h("div", { class: "section-head" }, h("div", null, h("h2", null, "Delegated work"), h("p", null, "Totals for the tasks in Switchyard's history."))),
        rows.length
          ? h("div", { class: "table-box" }, h("table", null,
              h("thead", null, h("tr", null, h("th", null, "Agent"), ["Tasks", "Done", "Failed", "Tool calls", "Tokens", "Cost", "Time working"].map((label) => h("th", { class: "r" }, label)))),
              h("tbody", null, rows)))
          : h("div", { class: "empty margin-0 max-width-none" },
              h("div", { class: "art", style: { "--art": "url('img/empty-usage.svg')" } }), h("p", null, "Totals appear after the first delegated task."))),
    )));
  $("page-usage").querySelector(".page-body").scrollTop = scroll;
}

// ---------------- settings ----------------

function tagInput(values, onChange, placeholder, label) {
  const box = h("div", { class: "tags" });
  const input = h("input", { spellcheck: false, "aria-label": label });
  const commit = () => {
    const value = input.value.trim().toLowerCase().replace(/,$/, "");
    input.value = "";
    if (!value || values.includes(value)) return;
    values.push(value);
    onChange();
    draw();
  };
  const draw = () => {
    fill(box, values.map((value) => h("span", { class: "tag" }, value,
      h("button", { title: `Remove ${value}`, "aria-label": `Remove ${value}`, onclick: () => { values.splice(values.indexOf(value), 1); onChange(); draw(); } }, icon("x", 12)))), input);
    input.placeholder = values.length ? "" : placeholder;
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit();
      input.focus();
    } else if (event.key === "Backspace" && !input.value && values.length) {
      values.pop();
      onChange();
      draw();
      input.focus();
    }
  });
  input.addEventListener("blur", commit);
  box.addEventListener("click", (event) => { if (event.target === box) input.focus(); });
  draw();
  return box;
}

const toggle = (checked, onChange, label) => h("span", { class: "switch" }, h("input", { type: "checkbox", role: "switch", checked, "aria-label": label, onchange: (event) => onChange(event.target.checked) }), h("i"));

function healthRows(doctor) {
  const row = (ok, title, text, action) => h("div", { class: "health-row" },
    h("span", { class: `status ${ok === true ? "ok" : ok === false ? "bad" : "idle"}` }, icon(ok === true ? "checkCircle" : ok === false ? "xCircle" : "slashCircle")),
    h("div", { class: "text" }, h("h2", null, title), h("p", { class: "selectable" }, text)), action ?? null);
  const signIn = { ok: [true, "Signed in; limits are being read."], stale: [true, "Signed in; showing the last reading."], estimated: [true, "Signed in; estimated from local use between readings."], needsAuth: [false, null], error: [false, null], absent: [null, "Not installed or never signed in."] };
  return [
    row(true, "Background service", `Version ${doctor.version}, running on port ${doctor.port}.`),
    doctor.configError ? row(false, "Settings file", doctor.configError) : null,
    row(doctor.git, "Git", doctor.git ? "Found. Tasks can run in isolated copies." : "Not found on PATH. Isolated copies are unavailable until git is installed."),
    row(doctor.zed.installed ? doctor.zed.configured : null, "Zed integration",
      !doctor.zed.installed ? "Zed's settings file was not found. Switchyard still works from this app."
        : doctor.zed.configured ? "Agents in Zed can delegate through Switchyard."
        : "Zed does not list Switchyard under context_servers, so its agents cannot delegate. Copy the entry and paste it into Zed's settings.json.",
      doctor.zed.installed && !doctor.zed.configured ? h("button", { class: "small", onclick: () => copyText(doctor.zed.snippet, "Copied. Paste it inside \"context_servers\" in Zed's settings.") }, icon("copy", 14), "Copy entry") : null),
    // An agent that simply is not installed is not a fault; anything else that stops it is.
    doctor.agents.filter((a) => a.enabled).map((agent) => row(agent.ok ? true : /not installed/i.test(agent.detail) ? null : false, `${agent.label} adapter`, agent.ok ? agent.detail : cap(agent.detail))),
    // Your own model servers (custom.js): whether each answered at its last check.
    (doctor.customModels ?? []).filter((m) => m.enabled).map((m) => {
      const [ok, text] = customHealthText({ ...m, health: { state: m.state, checkedAt: m.checkedAt, latencyMs: m.latencyMs, error: m.error } });
      return row(ok, `${m.label} (your model)`, `${m.base_url}, ${m.model}. ${text}`);
    }),
    doctor.processGuard ? row(true, "Agent processes", doctor.processGuard) : null,
    // Sleep and wake (power.js): fills itself in, since Windows takes a few seconds to say.
    wakeHealthRow(row),
    doctor.readUsage === false ? row(null, "Usage limits", "Not read. Turn on \"Read usage limits\" under Behaviour to see them.")
      : doctor.usage.map((u) => { const [ok, text] = signIn[u.status] ?? [null, u.status]; return row(ok, `${agentName(u.provider)} sign-in`, text ?? u.note ?? "Could not read the limits."); }),
  ];
}

/** How many settings differ between two copies of them. A list counts once, however many of its entries changed. */
function countChanges(before, after) {
  const plain = (value) => value && typeof value === "object" && !Array.isArray(value);
  if (!plain(before) || !plain(after)) {
    // A setting that is absent and one that is switched off or empty are the same setting.
    const empty = (value) => value == null || value === "" || (Array.isArray(value) && !value.length) || (plain(value) && !Object.keys(value).length);
    return (empty(before) && empty(after)) || JSON.stringify(before) === JSON.stringify(after) ? 0 : 1;
  }
  let count = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) count += countChanges(before[key], after[key]);
  return count;
}

async function renderSettings() {
  const page = $("page-settings");
  const [config, doctor, loadedProjects] = await Promise.all([attempt(() => bridge.get("/config")), bridge.get("/doctor").catch(() => null), bridge.get("/projects").catch(() => [])]);
  if (config) state.screenShare = config.remote?.screen === true;
  const projects = loadedProjects.map((project) => ({ ...project }));
  const projectBox = h("div", { class: "stack" });
  const drawProjects = () => fill(projectBox, projectBlocks(projects, config, () => dirty(), drawProjects));
  if (!config?.agents) {
    return fill(page, h("header", { class: "page-head" }, h("h1", null, "Settings")),
      h("div", { class: "page-body padded" }, listState("error", "The settings could not be loaded", "The background service did not answer.", { label: "Try again", icon: "refresh", run: () => void renderSettings() })));
  }
  const autostart = await bridge.invoke("autostart_get");
  const gaugeOn = await bridge.invoke("gauge_get");
  const saveNote = h("span", { class: "help grow" }, "Changes apply to tasks started after saving.");
  const save = h("button", { class: "primary", disabled: true, onclick: async () => {
    if (!(await attempt(() => bridge.post("/projects", { projects })))) return;
    if (await attempt(() => bridge.post("/config", config), "Settings saved")) void renderSettings();
  } }, "Save changes");
  // What was loaded, to tell how many settings differ from it: changing one back is no longer a change.
  const loaded = JSON.stringify({ config, projects });
  const dirty = () => {
    const changes = countChanges(JSON.parse(loaded), { config, projects });
    save.disabled = !changes;
    save.textContent = changes > 1 ? `Save ${changes} changes` : "Save changes";
    saveNote.textContent = changes ? `${changes} unsaved ${changes === 1 ? "change" : "changes"}, used by tasks started after saving.` : "Changes apply to tasks started after saving.";
    saveNote.classList.toggle("unsaved", changes > 0);
  };

  const agentBlocks = Object.entries(config.agents).map(([id, agent]) => {
    agent.options ??= {};
    const info = state.agents.find((a) => a.id === id);
    const optionIds = [...new Set([...Object.keys(agent.options), ...(info?.choices ?? []).filter((c) => TUNABLE_OPTIONS.includes(c.id)).map((c) => c.id)])];
    const block = h("div", { class: `set-agent ${agent.enabled ? "" : "off"}` });
    fill(block,
      h("div", { class: "set-agent-head" },
        agentMark(id, 18), h("h2", null, agent.label),
        h("span", { class: "muted" }, info && !info.available && agent.enabled ? cap(info.unavailableReason ?? "") : ""),
        h("span", { class: "grow" }),
        toggle(agent.enabled, (value) => { agent.enabled = value; block.classList.toggle("off", !value); dirty(); }, `Use ${agent.label}`)),
      h("div", { class: "set-agent-body" },
        h("div", { class: "field" }, h("span", { class: "label" }, "Preferred for"), tagInput(agent.kinds, dirty, "Add a kind of work", `Kinds ${agent.label} is preferred for`), h("span", { class: "help" }, "Tasks of these kinds are routed here.")),
        h("div", { class: "field" }, h("span", { class: "label" }, "Never receives"), tagInput(agent.never, dirty, "Add a kind of work", `Kinds ${agent.label} never receives`), h("span", { class: "help" }, "Refused even when the agent is named.")),
        h("label", { class: "field" }, h("span", { class: "label" }, "When it asks for permission"),
          h("select", { onchange: (event) => { agent.permissions = event.target.value; dirty(); } },
            h("option", { value: "allow", selected: agent.permissions !== "ask" }, "Approve automatically"),
            h("option", { value: "ask", selected: agent.permissions === "ask" }, "Ask me each time"))),
        optionIds.map((optionId) => {
          const choice = info?.choices.find((c) => c.id === optionId);
          const current = agent.options[optionId];
          const set = (value) => { if (value === "") delete agent.options[optionId]; else agent.options[optionId] = value; dirty(); };
          const control = choice
            ? h("select", { onchange: (event) => set(event.target.value) },
                h("option", { value: "" }, "Agent's own default"),
                choice.values.map((v) => h("option", { value: v.value, selected: String(current) === v.value }, v.name)),
                current != null && !choice.values.some((v) => v.value === String(current)) ? h("option", { value: String(current), selected: true }, `${current} (no longer offered)`) : null)
            : h("input", { value: current ?? "", spellcheck: false, oninput: (event) => set(event.target.value.trim()) });
          return h("label", { class: "field" }, h("span", { class: "label" }, `Default ${(choice?.name ?? optionId.replace(/_/g, " ")).toLowerCase()}`), control);
        })));
    return block;
  });

  const numberRow = (key, title, text) => h("label", { class: "set-row" },
    h("div", { class: "text" }, h("h2", null, title), h("p", null, text)),
    h("input", { type: "number", min: 1, value: config[key], oninput: (event) => { config[key] = Number(event.target.value); dirty(); } }));

  // Minutes where 0 means "off", so the field accepts it.
  const minutesRow = (key, title, text) => h("label", { class: "set-row" },
    h("div", { class: "text" }, h("h2", null, title), h("p", null, text)),
    h("input", { type: "number", min: 0, value: config[key] ?? 0, oninput: (event) => { config[key] = Math.max(0, Number(event.target.value) || 0); dirty(); } }));

  const scroll = page.querySelector(".page-body")?.scrollTop ?? 0;
  const section = (id, title, text, body, actions) => h("section", { id: `set-${id}`, dataset: { title } },
    h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, title), text ? h("p", null, text) : null), actions ?? null), body);
  const named = (node, id, title) => {
    if (node) { node.id = `set-${id}`; node.dataset.title = title; }
    return node;
  };
  const row = (title, text, control) => h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, title), h("p", null, text)), control);
  const sections = [
    section("agents", "Agents", "Who is on the roster and which kinds of work each one gets.", h("div", { class: "stack" }, agentBlocks)),
    section("projects", "Projects", "What agents should know about each project, and how its work is checked.", projectBox),
    section("routing", "Routing", "A task goes to the agent that was named, else by its kind, else to the default agent. An agent that has used up its limit is skipped.",
      h("div", { class: "table-box" },
        h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Default agent"), h("p", null, "Takes work that no agent is preferred for.")),
          h("select", { onchange: (event) => { config.default_agent = event.target.value; dirty(); } }, Object.entries(config.agents).map(([id, a]) => h("option", { value: id, selected: id === config.default_agent }, a.label)))),
        numberRow("max_concurrent", "Tasks at the same time", "Further tasks wait in a queue."),
        numberRow("max_depth", "Delegation depth", "With 1, a worker cannot hand work on to another agent."),
        numberRow("idle_minutes", "Keep idle workers for (minutes)", "A worker that stays loaded answers follow-ups sooner."),
        numberRow("usage_refresh_seconds", "Refresh usage every (seconds)", "How often the limits are read again. At least 15. If a provider asks for a pause, Switchyard waits as long as it says."),
        routingExtras(config, () => dirty()))),
    section("behaviour", "Behaviour", "What Switchyard does by itself. These are saved with Save changes.",
      h("div", { class: "table-box" },
        row("Continue after a usage limit", "When a task stops because its agent ran out of quota, continue it in the same session once the limit has reset, without being asked.",
          toggle(config.auto_resume !== false, (value) => { config.auto_resume = value; dirty(); }, "Continue after a usage limit")),
        row("Tell me about agents started elsewhere", "A notification when a session you started in Zed or a terminal finishes its turn, when one of its sub-agents finishes, or when one seems stuck.",
          toggle(config.notify_outside !== false, (value) => { config.notify_outside = value; dirty(); }, "Tell me about agents started elsewhere")),
        row("Read usage limits", "Shows how much of each agent's plan is used and routes around agents that ran out. To read it, Switchyard uses the sign-in the agents' own tools saved on this computer and asks each provider for the figures. Nothing else is sent, and the sign-in never leaves this computer. Off until you turn it on.",
          toggle(config.read_usage === true, (value) => { config.read_usage = value; dirty(); }, "Read usage limits")),
        minutesRow("stuck_minutes", "Tell me when a task seems stuck after (minutes)", "A task that shows no activity for this long is reported once, here and on the phone. 0 turns this off."),
        minutesRow("turn_timeout_minutes", "Stop a turn after (minutes)", "A turn that runs longer than this is stopped and marked failed, so a hung agent cannot hold a slot for ever. 0 means no limit."))),
    coordSettingsSection(config, () => dirty()), // coord.js
    named(phoneSection(config, doctor, () => dirty()), "phone", "Phone"),
    named(voiceSection(config, () => dirty()), "voice", "Voice"), // Jarvis (app/ui/jarvis.js)
    customModelsSection(section), // Custom models (app/ui/custom.js)
    toolsSection(section), // Tools for agents (app/ui/tools.js)
    section("app", "App", "These take effect at once; there is nothing to save.",
      h("div", { class: "table-box" },
        row("Start with Windows", "Opens in the notification area without a window.",
          toggle(Boolean(autostart), (value) => attempt(() => bridge.invoke("autostart_set", { enabled: value }), value ? "Switchyard will start with Windows" : "Switchyard will not start with Windows"), "Start with Windows")),
        row("Usage gauge", "A small strip that stays on top of other windows and shows each agent's session and weekly usage, and how many agents are working. Drag it where you want it; its arrow opens Switchyard.",
          toggle(Boolean(gaugeOn), (value) => attempt(() => bridge.invoke("gauge_set", { visible: value })), "Usage gauge")))),
    named(updateSection(config, doctor, () => dirty()), "updates", "Updates"),
    section("maintenance", "Maintenance", "Each of these asks before it does anything.",
      h("div", { class: "table-box" },
        row("Clear finished tasks", "Removes finished tasks from the list and from history. Tasks with unapplied isolated work are kept.",
          h("button", { onclick: () => confirmAction("Clear finished tasks?", "Their history is deleted. Files the agents wrote are not touched.", "Clear", async () => { const result = await attempt(() => bridge.post("/clear")); if (result) toast(`${result.removed} removed${result.kept ? `, ${result.kept} kept with unapplied work` : ""}`); }) }, "Clear")),
        row("Stop all tasks", "Stops every task that is running or queued.",
          h("button", { class: "danger", onclick: () => confirmAction("Stop all tasks?", "Every running and queued task is stopped. Work already written to disk stays.", "Stop all", () => attempt(() => bridge.post("/stop-all"), "Stopping all tasks")) }, "Stop all")),
        row("Restart the service", "Stops all workers and starts the background service again.",
          h("button", { onclick: () => confirmAction("Restart the service?", "Running tasks are interrupted. Use this after changing settings by hand.", "Restart", () => attempt(() => bridge.post("/shutdown"), "Restarting the service")) }, "Restart")))),
    doctor ? section("health", "Health", "What Switchyard found on this computer.", h("div", { class: "table-box" }, healthRows(doctor)),
      [h("button", { onclick: () => openFolder(doctor.home) }, icon("folder"), "Open data folder"), h("button", { onclick: () => renderSettings() }, icon("refresh"), "Check again")]) : null,
  ].filter(Boolean);
  const links = sections.map((node) => h("button", { class: "nav-item", onclick: () => node.scrollIntoView({ block: "start" }) }, node.dataset.title));
  const body = h("div", { class: "page-body padded" }, h("div", { class: "narrow" }, sections));
  // The list on the left shows which section is on screen.
  const mark = () => {
    const top = body.getBoundingClientRect().top;
    let at = 0;
    sections.forEach((node, index) => { if (node.getBoundingClientRect().top - top <= 64) at = index; });
    links.forEach((link, index) => { link.classList.toggle("on", index === at); link.setAttribute("aria-current", index === at ? "true" : "false"); });
  };
  body.addEventListener("scroll", mark, { passive: true });
  fill(page,
    h("header", { class: "page-head" }, h("h1", null, "Settings")),
    h("div", { class: "set-layout" }, h("nav", { class: "set-nav", "aria-label": "Settings sections" }, links), body),
    h("div", { class: "save-bar" }, saveNote, save),
  );
  body.scrollTop = scroll;
  drawProjects();
  mark();
}

// ---------------- wiring ----------------

function onState(next) {
  const activeBefore = state.tasks.filter(isActive).length;
  state.loaded = true;
  state.online = true;
  state.readAt = Date.now();
  state.agents = next.agents;
  state.tasks = next.tasks;
  state.usage = next.usage;
  state.notice = next.notice ?? null;
  state.budget = Boolean(next.budget);
  if (next.setup) void openSetup();
  state.plans = next.plans ?? [];
  state.live = next.live ?? [];
  state.collisions = next.collisions ?? [];
  state.coord = next.coord ?? null; // claims and clashes between agents, drawn on the map
  state.watches = next.watches ?? [];
  if (state.view === "map") renderMap();
  // Agents working outside Switchyard are not in the task list; say that they exist and where to see them.
  const outsideBusy = outsideAgents().filter((agent) => agent.state === "working").length;
  const chip = $("outside-chip");
  if (chip.dataset.count !== String(outsideBusy)) {
    chip.dataset.count = String(outsideBusy);
    chip.hidden = !outsideBusy;
    fill(chip, h("span", { class: "spinner" }), `${outsideBusy} working outside Switchyard`);
  }
  if (next.draft && next.draft.id !== state.lastDraft) {
    state.lastDraft = next.draft.id;
    void bridge.post("/draft/clear");
    document.querySelector(".overlay")?.remove();
    setView("tasks");
    openNewTask({ prompt: next.draft.prompt, cwd: next.draft.cwd });
  }
  renderBanner();
  if (state.selectedId && !state.tasks.some((t) => t.id === state.selectedId)) closeInspector();
  if (activeBefore !== state.tasks.filter(isActive).length) setFilter(state.filter);
  renderSidebar();
  renderProjectFilter();
  renderTree();
  renderUsage();
}

function renderBanner(offlineMessage) {
  const banner = $("offline");
  const text = offlineMessage ? `The background service is not responding${state.readAt ? `, so this is what was read at ${formatClock(state.readAt)}` : ""}. ${offlineMessage}` : state.notice;
  banner.hidden = !text;
  banner.className = `banner ${offlineMessage ? "" : "info"}`;
  if (text) fill(banner, icon("alert"), h("span", { class: "grow" }, text), !offlineMessage ? h("button", { class: "small", onclick: () => setView("settings") }, "Open settings") : null);
}

$("search-box").prepend(icon("search"));
fill($("new-task"), icon("plus"), "New task");
$("new-task").addEventListener("click", openNewTask);
fill($("plan-task"), icon("tasks"), "Plan");
$("plan-task").addEventListener("click", openPlan);
$("outside-chip").addEventListener("click", () => setView("map"));
$("search").addEventListener("input", (event) => {
  state.query = event.target.value;
  renderTree();
});
$("project").addEventListener("change", (event) => {
  state.project = event.target.value;
  projectSignature = "";
  renderTree();
});

// The inspector's width is the user's to set, and it is remembered.
(() => {
  const splitter = $("splitter");
  const apply = (width) => document.documentElement.style.setProperty("--insp-w", `${width}px`);
  apply(store.get("inspectorWidth", 448));
  splitter.addEventListener("pointerdown", (event) => {
    splitter.setPointerCapture(event.pointerId);
    splitter.classList.add("dragging");
    const move = (e) => apply(Math.max(360, Math.min(window.innerWidth * 0.7, window.innerWidth - e.clientX)));
    const up = () => {
      splitter.classList.remove("dragging");
      splitter.removeEventListener("pointermove", move);
      store.set("inspectorWidth", parseInt(getComputedStyle(document.documentElement).getPropertyValue("--insp-w")) || 448);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up, { once: true });
  });
  splitter.addEventListener("dblclick", () => { apply(448); store.set("inspectorWidth", 448); });
})();

document.addEventListener("keydown", (event) => {
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
  if (event.key === "n" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    return openNewTask();
  }
  if (event.key === "/" && state.view === "history" && !typing) {
    event.preventDefault();
    return $("page-history").querySelector("input[type=search]")?.focus();
  }
  if (document.querySelector(".overlay, .menu") || state.view !== "tasks") return;
  if (event.key === "/" && !typing) {
    event.preventDefault();
    $("search").focus();
  } else if (event.key === "Escape") {
    if (typing) document.activeElement.blur();
    else closeInspector();
  } else if (!typing && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    moveSelection(event.key === "ArrowDown" ? 1 : -1);
  }
});

setFilter("recent");
setView("tasks");
// Whether the screen may be photographed (Settings, Phone): offered in the task menu and the new-task dialog.
bridge.get("/config").then((config) => { state.screenShare = config?.remote?.screen === true; }).catch(() => {});
bridge.subscribe(onState, (message) => {
  state.online = false;
  renderBanner(message);
  renderSidebar();
});
bridge.listen("navigate", navigate);

// ---------------- a newer version ----------------

/**
 * Opening the window is when a newer version is offered: a dialog with what changed and a button
 * that installs it. "Later" holds for a day; the automatic install still happens once the window
 * is closed and nothing is running.
 */
async function offerUpdate() {
  if (document.querySelector(".overlay")) return;
  let update = null;
  try { update = await bridge.invoke("update_check"); } catch { return; }
  if (!update || document.querySelector(".overlay")) return;
  const later = store.get("updateLater", null);
  if (later?.version === update.version && Date.now() - later.at < 86_400_000) return;
  const notes = String(update.notes ?? "").split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 4).join(" ").slice(0, 320);
  const working = state.tasks.filter((task) => ["queued", "running", "needs_approval"].includes(task.status)).length;
  const status = h("p", { class: "muted" }, working
    ? `${working === 1 ? "A task is" : `${working} tasks are`} still running. Update when ${working === 1 ? "it has" : "they have"} finished.`
    : "It takes a moment, and Switchyard restarts by itself when it is done.");
  const { overlay } = openDialog((close) => {
    const wait = h("button", { onclick: () => { store.set("updateLater", { version: update.version, at: Date.now() }); close(); } }, "Later");
    const install = h("button", { class: "primary", id: "update-yes", onclick: async () => {
      install.disabled = wait.disabled = true;
      status.textContent = "Downloading and installing. Switchyard restarts when it is done.";
      try {
        await bridge.invoke("update_install");
      } catch (err) {
        status.textContent = String(err?.message ?? err);
        install.disabled = wait.disabled = false;
      }
    } }, "Update now");
    return [
      h("div", { class: "dialog-body" }, h("h1", { id: "dialog-title" }, `Version ${update.version} is available`),
        h("p", { class: "muted" }, `You have ${update.current}.${notes ? ` ${notes}` : ""}`), status),
      h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), wait, install),
    ];
  }, "confirm");
  overlay.querySelector("#update-yes").focus();
}
setTimeout(() => void offerUpdate(), 2500);
setInterval(() => void offerUpdate(), 4 * 3600_000);

setInterval(() => { if (state.selectedId && state.view === "tasks") void refreshDetail(); }, 1000);
// Relative times ("5m ago") go stale without a periodic redraw.
setInterval(() => { treeSignature = ""; renderTree(); }, 60_000);
if (location.hash.length > 1) setTimeout(() => navigate(decodeURIComponent(location.hash.slice(1))), 400);

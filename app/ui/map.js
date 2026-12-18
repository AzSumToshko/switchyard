// The map: every agent that is working, drawn around the project it works on.
// A project sits in the middle; the agents working on it directly branch off to either side, and
// the agents those agents started branch off further out, next to the one that started them.
// It shows Switchyard's own tasks and agents found running outside it (see src/live.ts) alike,
// and it is a place to work from: every card can be acted on, and what needs the user stands out.

/** A finished task or sub-agent stays on the map this long when the map shows "Now". */
const MAP_DONE_MS = 10 * 60_000;
/** Past this long without a sign of life, a working agent is shown as quiet. */
const MAP_QUIET_MS = 2 * 60_000;
/** A limit that runs out within this long is mentioned on the cards of the agent it belongs to. */
const MAP_LIMIT_SOON_MS = 45 * 60_000;
const CARD_W = 248;
const CARD_H = 56;
const HUB_W = 216;
const HUB_H = 76;

const MAP_STATE = {
  working: { label: "Working", tone: "" },
  asking: { label: "Needs your approval", tone: "warn" },
  queued: { label: "Queued", tone: "idle" },
  waiting: { label: "Waiting for its turn", tone: "idle" },
  stalled: { label: "No activity for a while", tone: "warn" },
  limited: { label: "Stopped by its usage limit", tone: "warn" },
  ready: { label: "Ready to apply", tone: "warn" },
  blocked: { label: "Needs attention", tone: "warn" },
  planned: { label: "Planned", tone: "idle" },
  scheduled: { label: "Scheduled", tone: "idle" },
  done: { label: "Finished", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "idle" },
  ended: { label: "Ended", tone: "idle" },
};
const TASK_STATE = { running: "working", needs_approval: "asking", queued: "queued", scheduled: "queued", done: "done", failed: "failed", cancelled: "stopped", interrupted: "stopped" };
const PLAN_STATE_ON_MAP = { running: "working", blocked: "blocked", ready: "ready" };
const SOURCE = { editor: "Zed", terminal: "Terminal", desktop: "Desktop app", switchyard: "Switchyard" };
const BUSY = new Set(["working", "asking", "queued"]);
/** States that wait for the user. */
const NEEDS = new Set(["asking", "limited", "stalled", "ready", "blocked"]);
const MAP_RANGES = [["now", "Now"], ["hour", "Last hour"], ["today", "Today"]];

const pathKey = (path) => String(path ?? "").replace(/[\\/]+$/, "").toLowerCase();
const shortFile = (path) => String(path).split(/[\\/]/).filter(Boolean).slice(-2).join("/");
const shortSpan = (ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 1 ? "now" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };

/** What the user has chosen on the map, and what it keeps between redraws. */
const mapView = {
  query: "", agent: "", only: "", focus: "",
  range: "now",
  /** 0 = fit the width by itself; anything else is a zoom the user chose. */
  zoom: 0,
  collapsed: new Set(),
  order: [],
  selected: null,
  digest: null, schedules: [], extrasAt: 0,
  els: new Map(), byKey: new Map(), projects: [],
  detail: null, panelKey: "",
};

/** Agents that are alive but were not started by Switchyard. */
function outsideAgents() {
  return (state.live ?? []).filter((agent) => !agent.taskId);
}

/** How long until an agent's limit runs out at the current pace, when that is soon. */
function limitSoon(provider, now = Date.now()) {
  const snapshot = (state.usage ?? []).find((u) => u.provider === provider && u.status === "ok");
  const ends = (snapshot?.windows ?? []).map((w) => w.exhaustsAt).filter((at) => at && at > now && at - now < MAP_LIMIT_SOON_MS);
  return ends.length ? Math.min(...ends) - now : null;
}

/** Everything the map shows, as nodes that know their parent and their project. */
function mapModel() {
  const now = Date.now();
  const since = mapView.range === "today" ? new Date(now).setHours(0, 0, 0, 0) : now - (mapView.range === "hour" ? 3_600_000 : MAP_DONE_MS);
  const nodes = new Map();
  const alias = new Map(); // a live session Switchyard started is drawn as its task
  const watched = new Set(state.watches ?? []);

  for (const task of state.tasks) {
    const ended = !isActive(task);
    const endedAt = task.endedAt ?? task.createdAt;
    // Work that waits to be applied, or that a limit stopped, stays until it is dealt with.
    const pendingWork = ended && !task.planId && task.worktree?.state === "active" && !task.worktree.pending;
    const limited = ended && Boolean(task.limitHit) && Boolean(task.sessionId);
    if (ended && endedAt < since && !pendingWork && !(limited && now - endedAt < 86_400_000)) continue;
    const reviewed = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
    nodes.set(`task:${task.id}`, {
      id: `task:${task.id}`, task, provider: task.agent, title: task.title, projectName: task.projectName,
      state: limited ? "limited" : pendingWork ? "ready" : TASK_STATE[task.status] ?? "stopped",
      detail: isActive(task) ? activityLabel(task) : pendingWork ? "Its work waits to be applied" : null,
      parent: task.parentId ? `task:${task.parentId}` : null,
      manager: task.manager, pendingWork,
      project: task.projectRoot ?? task.worktree?.repo ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? task.cwd,
      tag: task.reviewOf ? "review" : task.planId ? "plan step" : task.kind ?? null,
      source: "switchyard", startedAt: task.startedAt ?? task.createdAt, lastAt: ended ? endedAt : task.lastAt ?? now, tokens: task.usage?.totalTokens,
      files: task.filesChanged ?? [], isolated: Boolean(task.worktree),
      past: ended && now - endedAt > MAP_DONE_MS && !pendingWork && !limited,
    });
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) alias.set(agent.id, `task:${agent.taskId}`);
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) continue;
    nodes.set(agent.id, {
      id: agent.id, agent, provider: agent.provider, title: agent.title, state: agent.state, projectName: agent.projectName,
      detail: agent.activity ?? null,
      parent: agent.parentId ? alias.get(agent.parentId) ?? agent.parentId : null,
      tokens: agent.tokens,
      project: agent.project || agent.cwd, tag: agent.kind === "subagent" && agent.role && agent.role !== "general-purpose" ? agent.role : null,
      source: agent.source, startedAt: agent.kind === "subagent" ? agent.startedAt : undefined, lastAt: agent.lastAt, files: agent.files ?? [], watched: watched.has(agent.id),
    });
  }

  // A sub-agent of a session Switchyard started belongs to that task's project, not to the copy it runs in.
  for (const node of nodes.values()) {
    if (node.parent && !nodes.has(node.parent)) node.parent = null;
    if (node.parent && node.agent) {
      node.project = nodes.get(node.parent).project;
      node.projectName = nodes.get(node.parent).projectName;
    }
  }
  // A task an agent delegated from outside (say Claude in Zed, through the tools) names the agent
  // but not the session. The session of that agent working on the same project is its parent.
  const sessions = [...nodes.values()].filter((node) => node.agent?.kind === "session");
  for (const node of nodes.values()) {
    if (!node.task || node.parent || !node.manager || node.manager === "you" || node.manager === "schedule") continue;
    const from = sessions.filter((s) => s.provider === node.manager && pathKey(s.project) === pathKey(node.project)).sort((a, b) => b.lastAt - a.lastAt)[0];
    if (from) {
      node.parent = from.id;
      node.inferred = true;
    }
  }

  // A plan is drawn as a card of its own with its steps behind it, the ones not started yet included.
  const waits = [];
  for (const plan of state.plans ?? []) {
    const planState = PLAN_STATE_ON_MAP[plan.state];
    if (!planState) continue;
    const merged = plan.steps.filter((step) => step.state === "done").length;
    const planId = `plan:${plan.id}`;
    nodes.set(planId, {
      id: planId, plan, provider: null, title: plan.goal, state: planState, project: plan.projectRoot,
      detail: plan.state === "running" ? `${merged} of ${plan.steps.length} steps merged` : plan.note ?? null,
      tag: "plan", source: "switchyard", startedAt: plan.createdAt, lastAt: now, files: [],
    });
    const idOf = new Map();
    plan.steps.forEach((step, index) => {
      const taskNode = step.taskId ? nodes.get(`task:${step.taskId}`) : null;
      if (taskNode) {
        if (!taskNode.parent) taskNode.parent = planId;
        taskNode.tag = `step ${index + 1}`;
        idOf.set(step.id, taskNode.id);
      } else if (step.state === "waiting") {
        const id = `step:${plan.id}:${step.id}`;
        const after = step.dependsOn.map((dep) => plan.steps.findIndex((other) => other.id === dep) + 1).filter(Boolean);
        nodes.set(id, {
          id, step, plan, ghost: true, provider: step.agent === "auto" ? null : step.agent, title: step.title, state: "planned", parent: planId, project: plan.projectRoot,
          detail: after.length ? `Waits for step ${after.join(" and ")}` : "Starts next", tag: `step ${index + 1}`, source: "switchyard", lastAt: now, files: [],
        });
        idOf.set(step.id, id);
      }
    });
    for (const step of plan.steps) for (const dep of step.dependsOn) if (idOf.has(step.id) && idOf.has(dep)) waits.push({ from: idOf.get(dep), to: idOf.get(step.id) });
  }

  // Two agents that edited the same file a moment ago: each is marked, and says with whom.
  const clashes = [];
  for (const collision of state.collisions ?? []) {
    const ids = [...new Set(collision.agents.map((id) => alias.get(id) ?? id))].filter((id) => nodes.has(id));
    for (const id of ids) {
      const others = collision.titles.filter((_, index) => (alias.get(collision.agents[index]) ?? collision.agents[index]) !== id);
      nodes.get(id).clash = `Editing ${shortFile(collision.file)} at the same time as ${others.join(", ")}`;
    }
    if (ids.length > 1) clashes.push({ file: shortFile(collision.file), ids });
  }
  // A session whose own turn is over but whose agents are still at it is waiting for them.
  for (const node of nodes.values()) {
    if (node.state !== "waiting") continue;
    const busy = [...nodes.values()].filter((other) => other.parent === node.id && BUSY.has(other.state)).length;
    if (busy) node.detail = `Waiting for ${busy} ${busy === 1 ? "agent" : "agents"}`;
  }

  const projects = new Map();
  const projectOfPath = (path, name) => {
    const key = pathKey(path) || "(unknown)";
    if (!projects.has(key)) projects.set(key, { key, path, name: name ?? baseName(path || "Unknown folder"), nodes: [] });
    return projects.get(key);
  };
  for (const node of nodes.values()) projectOfPath(node.project, node.projectName).nodes.push(node);

  // What the day already saw: conversations that are over. They come from the day's summary, which knows the projects.
  for (const day of mapView.range === "now" ? [] : mapView.digest?.projects ?? []) {
    for (const session of day.sessions) {
      // One that is recent enough to be live is on the map already.
      if (session.lastAt < since || now - session.lastAt < 20 * 60_000) continue;
      const id = `past:${pathKey(day.path)}:${session.provider}:${session.lastAt}`;
      const node = { id, past: true, ended: true, provider: session.provider, title: session.title, state: "ended", project: day.path, detail: `${session.prompts} ${session.prompts === 1 ? "prompt" : "prompts"}`, tokens: session.tokens, source: "editor", lastAt: session.lastAt, files: [] };
      nodes.set(id, node);
      projectOfPath(day.path, day.name).nodes.push(node);
    }
  }
  // What is about to start by itself.
  for (const schedule of mapView.schedules) {
    if (!schedule.enabled || schedule.nextRunAt - now > 86_400_000) continue;
    const cwd = pathKey(schedule.cwd);
    const home = [...projects.values()].find((project) => cwd === project.key || cwd.startsWith(`${project.key}\\`) || cwd.startsWith(`${project.key}/`)) ?? projectOfPath(schedule.cwd);
    const id = `sched:${schedule.id}`;
    const node = { id, schedule, ghost: true, provider: schedule.agent === "auto" ? null : schedule.agent, title: schedule.name, state: "scheduled", project: home.path, detail: `Runs ${formatClock(schedule.nextRunAt)}`, tag: "schedule", source: "switchyard", lastAt: now, files: [] };
    nodes.set(id, node);
    home.nodes.push(node);
  }

  for (const node of nodes.values()) node.needs = NEEDS.has(node.state) || Boolean(node.clash);
  for (const project of projects.values()) project.today = (mapView.digest?.projects ?? []).find((day) => pathKey(day.path) === project.key) ?? null;
  const rank = (project) => { const at = mapView.order.indexOf(project.key); return at < 0 ? 1e6 : at; };
  const list = [...projects.values()].sort((a, b) => rank(a) - rank(b) || b.nodes.length - a.nodes.length || a.name.localeCompare(b.name));
  return { projects: list, nodes, waits, clashes };
}

/** Narrows the map to what the search box and the filters ask for. Whoever started a match stays, so it is not left hanging. */
function filterMap(model) {
  const words = mapView.query.toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = (node, project) => {
    if (mapView.agent && node.provider !== mapView.agent) return false;
    if (mapView.only === "needs" && !node.needs) return false;
    if (mapView.only === "working" && !BUSY.has(node.state)) return false;
    const text = `${node.title} ${project.name} ${node.detail ?? ""} ${node.tag ?? ""} ${(node.files ?? []).join(" ")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const filtering = Boolean(words.length || mapView.agent || mapView.only);
  const out = [];
  for (const project of model.projects) {
    if (mapView.focus && project.key !== mapView.focus) continue;
    let nodes = project.nodes;
    if (filtering) {
      const keep = new Set();
      for (const node of nodes) {
        if (!wanted(node, project)) continue;
        for (let at = node; at && !keep.has(at.id); at = at.parent ? model.nodes.get(at.parent) : null) keep.add(at.id);
      }
      nodes = nodes.filter((node) => keep.has(node.id));
      if (!nodes.length) continue;
    }
    out.push({ ...project, all: project.nodes, nodes: mapView.collapsed.has(project.key) ? [] : nodes, shown: nodes.length });
  }
  return out;
}

/**
 * Places one project's agents around it like a mind map: the project in the middle, the agents
 * working on it directly in a column on either side, and the agents those started in further
 * columns outward. Every agent gets a row of its own, so cards never overlap however many there are.
 */
function layoutProject(project) {
  const GAP_X = 56;
  const ROW = CARD_H + 16;
  const children = new Map();
  for (const node of project.nodes) {
    const parent = node.parent && project.nodes.some((other) => other.id === node.parent) ? node.parent : "hub";
    children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  // What is alive comes first, what is over or yet to come after it; a plan's steps keep their order.
  const weight = (node) => (BUSY.has(node.state) || node.needs ? 0 : node.ghost ? 2 : node.past ? 3 : 1);
  for (const list of children.values()) list.sort((a, b) => weight(a) - weight(b) || (a.tag?.startsWith("step") && b.tag?.startsWith("step") ? a.tag.localeCompare(b.tag, undefined, { numeric: true }) : a.title.localeCompare(b.title)));
  const rows = (id) => Math.max(1, (children.get(id) ?? []).reduce((sum, child) => sum + rows(child.id), 0));

  // The busiest branches go first, each to the side that is shorter so far, so the two sides balance.
  const sides = { 1: [], [-1]: [] };
  const height = { 1: 0, [-1]: 0 };
  for (const node of [...(children.get("hub") ?? [])].sort((a, b) => rows(b.id) - rows(a.id))) {
    const side = height[1] <= height[-1] ? 1 : -1;
    sides[side].push(node);
    height[side] += rows(node.id);
  }
  const placed = [];
  const edges = [];
  const place = (node, side, depth, top, from) => {
    const span = rows(node.id) * ROW;
    const x = side * (HUB_W / 2 + GAP_X + CARD_W / 2 + depth * (CARD_W + GAP_X));
    const y = top + span / 2;
    placed.push({ node, x, y });
    // The line leaves the side of the parent that faces outward and arrives at the side of the card that faces the project.
    edges.push({ node, x1: from.x + side * from.half, y1: from.y, x2: x - side * (CARD_W / 2), y2: y });
    let at = top;
    for (const child of children.get(node.id) ?? []) {
      place(child, side, depth + 1, at, { x, y, half: CARD_W / 2 });
      at += rows(child.id) * ROW;
    }
  };
  for (const side of [1, -1]) {
    let at = -(height[side] * ROW) / 2;
    for (const node of sides[side]) {
      place(node, side, 0, at, { x: 0, y: 0, half: HUB_W / 2 });
      at += rows(node.id) * ROW;
    }
  }
  // A card in a clash has the file's name beside it, on its outer side; that needs room too.
  const xs = [-HUB_W / 2, HUB_W / 2, ...placed.flatMap((item) => [item.x - CARD_W / 2 - (item.node.clash && item.x < 0 ? 104 : 0), item.x + CARD_W / 2 + (item.node.clash && item.x > 0 ? 104 : 0)])];
  const ys = [-HUB_H / 2, HUB_H / 2, ...placed.flatMap((item) => [item.y - CARD_H / 2, item.y + CARD_H / 2])];
  const box = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  return { project, placed, edges, box, width: box.right - box.left, height: box.bottom - box.top };
}

/** Lays the projects out next to one another, wrapping to the width that is there. */
function packProjects(layouts, available) {
  const gap = 56;
  const rows = [[]];
  let used = 0;
  for (const layout of layouts) {
    const row = rows.at(-1);
    if (row.length && used + layout.width + gap > available) {
      rows.push([layout]);
      used = layout.width + gap;
    } else {
      row.push(layout);
      used += layout.width + gap;
    }
  }
  let y = 40;
  let width = 0;
  for (const row of rows) {
    const rowWidth = row.reduce((sum, layout) => sum + layout.width, 0) + gap * (row.length - 1);
    const rowHeight = Math.max(...row.map((layout) => layout.height));
    let x = Math.max(40, (available - rowWidth) / 2);
    for (const layout of row) {
      // Where the project's own centre lands on the canvas.
      layout.cx = x - layout.box.left;
      layout.cy = y + (rowHeight - layout.height) / 2 - layout.box.top;
      x += layout.width + gap;
    }
    width = Math.max(width, x - gap + 40);
    y += rowHeight + gap;
  }
  return { width: Math.max(width, available), height: y - gap + 40 };
}

// ---------------- what can be done with a card ----------------

const mapPost = (path, body, done) => attempt(() => bridge.post(path, body ?? {}), done);

/** The things that can be done with an agent, most useful first. The menu, the buttons on the card and the panel all draw from this. */
function nodeActions(node) {
  const out = [];
  const task = node.task;
  const agent = node.agent;
  let folder = null;
  if (task) {
    for (const option of task.pendingPermission?.options ?? []) {
      const allow = option.kind.startsWith("allow");
      out.push({ label: option.name, icon: allow ? "check" : "x", primary: option.kind === "allow_once", danger: !allow, quick: true, run: () => mapPost(`/tasks/${task.id}/permission`, { optionId: option.optionId }) });
    }
    if (node.state === "limited") out.push({ label: "Continue", icon: "play", primary: true, quick: true, hint: "Picks the work up where the limit stopped it. If the limit has not reset yet, it waits and starts by itself.", run: () => mapPost(`/tasks/${task.id}/resume`, {}, "It will continue") });
    if (node.pendingWork) out.push({ label: "Review and apply", icon: "check", primary: true, quick: true, run: () => navigate(`task:${task.id}`) });
    out.push({ label: "Open the task", icon: "arrowRight", run: () => navigate(`task:${task.id}`) });
    if (isActive(task)) out.push({ label: "Stop", icon: "stop", danger: true, quick: true, run: () => confirmAction("Stop this task?", task.title, "Stop task", () => mapPost(`/tasks/${task.id}/cancel`, {}, "Stopping")) });
    folder = task.worktree?.path ?? task.cwd;
  } else if (agent) {
    if (agent.state === "limited") out.push({ label: "Continue in Switchyard", icon: "play", primary: true, quick: true, hint: "Picks the same session up as a Switchyard task.", run: async () => { const made = await mapPost("/live/resume", { id: agent.id }, "It will continue as a task"); if (made?.id) navigate(`task:${made.id}`); } });
    if (agent.state === "working" || agent.state === "stalled") {
      out.push(node.watched
        ? { label: "Stop telling me about it", icon: "bell", run: () => mapPost("/watch", { id: agent.id, on: false }, "You will not be told") }
        : { label: "Tell me when it stops", icon: "bell", quick: true, hint: "One notification, here and on your phone, the next time it finishes, waits for you, gets stuck or runs out of its limit.", run: () => mapPost("/watch", { id: agent.id, on: true }, "You will be told when it stops") });
    }
    if (agent.kind === "session") {
      const resume = agent.provider === "claude" ? `claude --resume ${agent.sessionId}` : `codex resume ${agent.sessionId}`;
      out.push({ label: "Copy the command that resumes it", icon: "copy", run: () => copyText(`cd "${agent.cwd}"; ${resume}`, "Command copied") });
    }
    folder = agent.cwd;
  } else if (node.plan && !node.step) {
    out.push({ label: "Open the plan", icon: "arrowRight", primary: node.needs, quick: node.needs, run: () => setView("tasks") });
  } else if (node.schedule) {
    out.push({ label: "Run it now", icon: "play", quick: true, run: async () => { const made = await mapPost(`/schedules/${node.schedule.id}/run`, {}, "Started"); if (made?.id) navigate(`task:${made.id}`); } });
    out.push({ label: "Open schedules", icon: "calendar", run: () => setView("schedules") });
  } else if (node.ended) {
    out.push({ label: "Find it in History", icon: "clock", run: () => setView("history") });
  }
  if (folder) {
    out.push("-");
    out.push({ label: "Open in Zed", icon: "open", run: () => bridge.invoke("open_in_editor", { path: folder }).catch(() => {}) });
    out.push({ label: "Open the folder", icon: "folder", run: () => bridge.invoke("open_folder", { path: folder }).catch(() => {}) });
  }
  return out;
}

function saveMapChoices() {
  store.set("mapCollapsed", [...mapView.collapsed]);
  store.set("mapOrder", mapView.order);
  store.set("mapRange", mapView.range);
  store.set("mapZoom", mapView.zoom);
}

function projectActions(project) {
  const running = project.all.filter((node) => node.task && isActive(node.task));
  const collapsed = mapView.collapsed.has(project.key);
  const keys = mapView.projects.map((p) => p.key);
  const move = (by) => {
    const at = keys.indexOf(project.key);
    const next = [...keys];
    next.splice(at, 1);
    next.splice(Math.max(0, Math.min(next.length, at + by)), 0, project.key);
    mapView.order = next;
    saveMapChoices();
    renderMap(true);
  };
  return [
    { label: "New task here", icon: "plus", quick: true, run: () => openNewTask({ cwd: project.path }) },
    { label: running.length ? `Stop all ${running.length} here` : "Nothing to stop here", icon: "stop", danger: true, disabled: !running.length, run: () => confirmAction(`Stop everything in ${project.name}?`, `${running.length} ${running.length === 1 ? "task" : "tasks"} Switchyard started. Agents started elsewhere are not touched.`, "Stop them", async () => { for (const node of running) await mapPost(`/tasks/${node.task.id}/cancel`, {}); toast("Stopping"); }) },
    "-",
    { label: collapsed ? "Show its agents" : "Hide its agents", icon: collapsed ? "chevronDown" : "chevronRight", quick: true, run: () => { collapsed ? mapView.collapsed.delete(project.key) : mapView.collapsed.add(project.key); saveMapChoices(); renderMap(true); } },
    mapView.focus === project.key ? { label: "Show all projects", icon: "graph", run: () => { mapView.focus = ""; renderMap(true); } } : { label: "Show only this project", icon: "search", run: () => { mapView.focus = project.key; renderMap(true); } },
    { label: "Move earlier", icon: "arrowUp", disabled: keys.indexOf(project.key) <= 0, run: () => move(-1) },
    { label: "Move later", icon: "arrowRight", disabled: keys.indexOf(project.key) >= keys.length - 1, run: () => move(1) },
    "-",
    { label: "Open in Zed", icon: "open", run: () => bridge.invoke("open_in_editor", { path: project.path }).catch(() => {}) },
    { label: "Open the folder", icon: "folder", run: () => bridge.invoke("open_folder", { path: project.path }).catch(() => {}) },
  ];
}

/** The few buttons that appear on a card when the pointer or the keyboard is on it. */
function quickBar(actions, anchor) {
  const quick = actions.filter((action) => action !== "-" && action.quick && !action.disabled).slice(0, 3);
  const stop = (run) => (event) => { event.stopPropagation(); run(); };
  return h("div", { class: "map-quick" },
    quick.map((action) => h("button", { class: `icon-button ${action.primary ? "primary" : action.danger ? "danger" : ""}`, title: action.hint ? `${action.label}\n${action.hint}` : action.label, "aria-label": action.label, tabindex: -1, onclick: stop(action.run) }, icon(action.icon, 14))),
    h("button", { class: "icon-button", title: "More", "aria-label": "More actions", tabindex: -1, onclick: stop(() => openMenu(anchor, actions)) }, icon("more", 14)));
}

// ---------------- drawing ----------------

let mapSignature = "";

/** The day's summary and the schedules change slowly; they are fetched now and then, not with every state. */
function loadMapExtras(force) {
  if (!force && Date.now() - mapView.extrasAt < 60_000) return;
  mapView.extrasAt = Date.now();
  Promise.all([bridge.get("/digest").catch(() => mapView.digest), bridge.get("/schedules").catch(() => mapView.schedules)]).then(([digest, schedules]) => {
    mapView.digest = digest;
    mapView.schedules = Array.isArray(schedules) ? schedules : [];
    if (state.view === "map") renderMap(true);
  });
}

function selectOnMap(id, reveal) {
  mapView.selected = id;
  for (const [key, el] of mapView.els) el.classList.toggle("selected", key === id);
  if (reveal) {
    const el = mapView.els.get(id);
    el?.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    el?.focus({ preventScroll: true });
  }
  renderMapPanel();
}

function buildMapPage(page) {
  // What was chosen last time. Read here and not when the file loads: the store is defined after this file.
  mapView.range = MAP_RANGES.some(([id]) => id === store.get("mapRange", "now")) ? store.get("mapRange", "now") : "now";
  mapView.zoom = Number(store.get("mapZoom", 0)) || 0;
  mapView.collapsed = new Set(store.get("mapCollapsed", []));
  mapView.order = store.get("mapOrder", []);
  const search = h("input", { type: "search", placeholder: "Search the map", "aria-label": "Search the map", spellcheck: false, autocomplete: "off", oninput: (event) => { mapView.query = event.target.value; renderMap(true); } });
  const zoomBy = (factor) => {
    const now = mapView.scale ?? 1;
    mapView.zoom = Math.round(Math.max(0.4, Math.min(1.5, now * factor)) * 100) / 100;
    saveMapChoices();
    renderMap(true);
  };
  const fitAll = () => {
    const body = $("map-body");
    const size = mapView.size;
    mapView.zoom = size ? Math.round(Math.max(0.4, Math.min(1, body.clientWidth / (size.natural + 16), body.clientHeight / (size.height + 16))) * 100) / 100 : 0;
    saveMapChoices();
    renderMap(true);
  };
  fill(page,
    h("header", { class: "page-head" }, h("h1", null, "Map"), h("span", { class: "faint", id: "map-count" }), h("div", { class: "map-usage", id: "map-usage" }), h("span", { class: "grow" }),
      h("div", { class: "map-zoom", role: "group", "aria-label": "Zoom" },
        iconButton("minus", "Smaller (Ctrl + scroll)", () => zoomBy(1 / 1.15)),
        h("button", { class: "quiet num", id: "map-zoom", title: "Back to the size that fits the width", onclick: () => { mapView.zoom = 0; saveMapChoices(); renderMap(true); } }, "100%"),
        iconButton("plus", "Larger (Ctrl + scroll)", () => zoomBy(1.15)),
        h("button", { class: "quiet", title: "Make everything fit in the window", onclick: fitAll }, "Fit all"))),
    h("div", { class: "page-sub map-bar" },
      h("div", { class: "tabs", id: "map-only", role: "group", "aria-label": "Which agents" }),
      h("div", { class: "tabs", id: "map-agent", role: "group", "aria-label": "Which kind of agent" }),
      h("span", { id: "map-focus" }),
      h("span", { class: "grow" }),
      h("div", { class: "map-legend" },
        h("span", null, h("i", { class: "map-dot working" }), "Working"),
        h("span", null, h("i", { class: "map-dot asking" }), "Needs you"),
        h("span", null, h("i", { class: "map-dot done" }), "Finished"),
        h("span", null, h("i", { class: "map-line" }), "Started outside Switchyard")),
      h("select", { id: "map-range", class: "map-range", "aria-label": "How far back", title: "How far back the map looks. Finished work is drawn faded.", onchange: (event) => { mapView.range = event.target.value; saveMapChoices(); loadMapExtras(true); renderMap(true); } },
        MAP_RANGES.map(([id, label]) => h("option", { value: id, selected: id === mapView.range }, label))),
      h("div", { class: "search" }, icon("search"), search)),
    h("div", { class: "map-needs", id: "map-needs", hidden: true }),
    h("div", { class: "map-wrap" },
      h("div", { class: "page-body map-body", id: "map-body" }),
      h("aside", { class: "map-panel", id: "map-panel", "aria-label": "The selected agent", hidden: true })));

  const body = $("map-body");
  new ResizeObserver(() => renderMap(true)).observe(body);
  arrowSurface(body, ".map-node, .map-hub");
  // With the panel open, moving with the keyboard shows each agent as it is reached.
  body.addEventListener("focusin", (event) => {
    const key = event.target?.dataset?.key;
    if (key && mapView.selected && mapView.byKey.has(key) && key !== mapView.selected && !key.startsWith("hub:")) selectOnMap(key);
  });
  body.addEventListener("keydown", (event) => { if (event.key === "Escape" && mapView.selected) { event.stopPropagation(); selectOnMap(null); } });
  // Ctrl and the wheel zoom; dragging the background moves the map.
  body.addEventListener("wheel", (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });
  let drag = null;
  body.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.target.closest(".map-node, .map-hub, button")) return;
    drag = { x: event.clientX, y: event.clientY, left: body.scrollLeft, top: body.scrollTop, moved: false };
    body.classList.add("dragging");
  });
  window.addEventListener("mousemove", (event) => {
    if (!drag) return;
    drag.moved ||= Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) > 4;
    body.scrollLeft = drag.left - (event.clientX - drag.x);
    body.scrollTop = drag.top - (event.clientY - drag.y);
  });
  window.addEventListener("mouseup", () => {
    // A click on the empty background lets go of the selected agent.
    if (drag && !drag.moved && mapView.selected) selectOnMap(null);
    drag = null;
    body.classList.remove("dragging");
  });
  setInterval(() => { if (state.view === "map") { loadMapExtras(); renderMap(); void refreshMapDetail(); } }, 2000);
}

/** One card of the map, made once and then only moved and refilled, so it slides to a new place instead of jumping. */
function mapCard(key, kind, seen) {
  let el = mapView.els.get(key);
  if (!el) {
    const node = () => mapView.byKey.get(key);
    el = h("div", {
      role: "button", tabindex: 0, dataset: { key },
      onclick: () => { const it = node(); if (!it) return; it.hub ? openMenu(el, projectActions(it.project)) : selectOnMap(key); },
      ondblclick: () => { const it = node(); if (it?.task) navigate(`task:${it.task.id}`); },
      oncontextmenu: (event) => { const it = node(); if (!it) return; event.preventDefault(); openMenu(el, it.hub ? projectActions(it.project) : nodeActions(it)); },
    });
    el.dataset.fresh = "1";
    mapView.els.set(key, el);
  }
  seen.add(key);
  el.dataset.kind = kind;
  return el;
}

function renderMap(force = false) {
  const page = $("page-map");
  if (!page.childElementCount) buildMapPage(page);
  const body = $("map-body");
  if (!body.clientWidth && !mapView.selected) return;
  loadMapExtras();
  const now = Date.now();
  const model = mapModel();
  const projects = filterMap(model);
  mapView.projects = projects;
  const all = projects.flatMap((project) => project.nodes);
  const everything = [...model.nodes.values()];
  const needing = everything.filter((node) => node.needs);
  const signature = JSON.stringify([body.clientWidth, mapView.zoom, mapView.query, mapView.agent, mapView.only, mapView.focus, mapView.range, [...mapView.collapsed], mapView.order, Math.floor(now / 30_000),
    projects.map((p) => [p.key, p.shown, p.today?.tasks.length, p.today?.commits.length]),
    all.map((n) => [n.id, n.state, n.detail, n.title, n.parent, n.project, n.clash, n.watched, n.files.length, n.tokens ? Math.round(n.tokens / 10_000) : 0]),
    needing.map((n) => [n.id, n.state, n.task?.pendingPermission?.title]), (state.usage ?? []).map((u) => [u.provider, u.status, u.windows.map((w) => [percent(w.used), w.exhaustsAt ? Math.round((w.exhaustsAt - now) / 60_000) : 0])])]);
  if (!force && signature === mapSignature) return;
  mapSignature = signature;

  drawMapBar(model, everything, needing);

  if (!all.length && !projects.length) {
    mapView.els.clear();
    mapView.byKey.clear();
    const filtered = everything.length > 0;
    return fill(body, h("div", { class: "empty" },
      h("h2", null, filtered ? "Nothing matches" : "No agents are working"),
      h("p", null, filtered ? "No agent on the map fits the search and the filters." : "Agents appear here while they work, whether you started them in Switchyard, in Zed or in a terminal, each next to the project it is working on."),
      h("div", { class: "row" }, filtered
        ? h("button", { onclick: () => { mapView.query = ""; mapView.agent = ""; mapView.only = ""; mapView.focus = ""; page.querySelector(".map-bar input").value = ""; renderMap(true); } }, "Show everything")
        : h("button", { class: "primary", onclick: () => navigate("new") }, icon("plus"), "New task"))));
  }

  const layouts = projects.map(layoutProject);
  const natural = Math.max(...layouts.map((layout) => layout.width)) + 80;
  // Left alone, the map is never drawn so small that its text falls under the 11px floor; a map wider than that scrolls.
  const scale = mapView.zoom || Math.max(0.85, Math.min(1, body.clientWidth / natural));
  mapView.scale = scale;
  const size = packProjects(layouts, body.clientWidth / scale);
  mapView.size = { natural, height: size.height };
  $("map-zoom").textContent = `${Math.round(scale * 100)}%`;

  if (!body.querySelector(".map-canvas")) {
    mapView.els.clear();
    fill(body, h("div", { class: "map-canvas" }, h("svg", { svg: true, class: "map-edges", "aria-hidden": "true" }), h("div", { class: "map-cards" }), h("div", { class: "map-notes" })));
  }
  const canvas = body.querySelector(".map-canvas");
  const svg = canvas.querySelector("svg");
  const holder = canvas.querySelector(".map-cards");
  Object.assign(canvas.style, { width: `${size.width}px`, height: `${size.height}px`, zoom: scale });
  svg.setAttribute("width", size.width);
  svg.setAttribute("height", size.height);

  const seen = new Set();
  const lines = [];
  const at = new Map(); // where each card's centre is, for the lines between cards
  mapView.byKey = new Map();
  for (const layout of layouts) {
    const { cx, cy, project } = layout;
    for (const edge of layout.edges) {
      const node = edge.node;
      // A gentle S-curve: level where it leaves and where it arrives, so lines into one column do not cross.
      const [x1, y1, x2, y2] = [cx + edge.x1, cy + edge.y1, cx + edge.x2, cy + edge.y2];
      const bend = (x2 - x1) / 2;
      lines.push(h("path", { svg: true, d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`, fill: "none",
        class: `map-edge ${BUSY.has(node.state) ? "busy" : ""} ${node.agent || node.inferred || node.ghost ? "outside" : ""} ${node.past ? "past" : ""}` }));
    }
    const hubKey = `hub:${project.key}`;
    const working = project.all.filter((node) => BUSY.has(node.state)).length;
    const waiting = project.all.filter((node) => node.needs).length;
    const collapsed = mapView.collapsed.has(project.key);
    const today = project.today;
    const todayText = today ? [today.tasks.length ? `${today.tasks.length} ${today.tasks.length === 1 ? "task" : "tasks"}` : "", today.commits.length ? `${today.commits.length} ${today.commits.length === 1 ? "commit" : "commits"}` : "", today.tokens ? formatTokens(today.tokens) : ""].filter(Boolean).join(" · ") : "";
    const hub = mapCard(hubKey, "hub", seen);
    mapView.byKey.set(hubKey, { hub: true, project });
    hub.className = `map-hub ${waiting ? "needs" : ""} ${collapsed ? "collapsed" : ""}`;
    Object.assign(hub.style, { left: `${cx - HUB_W / 2}px`, top: `${cy - HUB_H / 2}px`, width: `${HUB_W}px`, height: `${HUB_H}px` });
    hub.title = `${project.path}\nClick for what can be done here`;
    fill(hub, icon(collapsed ? "chevronRight" : "folder"),
      h("div", { class: "truncate" }, h("b", { class: "truncate" }, project.name),
        h("span", { class: "truncate" }, [working ? `${working} working` : `${project.all.length} ${project.all.length === 1 ? "agent" : "agents"}`, waiting ? `${waiting} ${waiting === 1 ? "needs" : "need"} you` : "", collapsed ? "hidden" : ""].filter(Boolean).join(" · ")),
        todayText ? h("span", { class: "truncate map-today", title: "Today in this project: tasks that ended, commits, tokens used" }, `Today ${todayText}`) : null),
      quickBar(projectActions(project), hub));
    at.set(hubKey, { x: cx, y: cy });

    for (const { node, x, y } of layout.placed) {
      const meta = MAP_STATE[node.state] ?? MAP_STATE.waiting;
      const actions = nodeActions(node);
      const quiet = (node.state === "working" || node.state === "asking") && node.lastAt && now - node.lastAt > MAP_QUIET_MS && !node.plan;
      const time = node.ghost ? "" : quiet ? `quiet ${shortSpan(now - node.lastAt)}` : BUSY.has(node.state) || node.state === "stalled" ? (node.startedAt ? shortSpan(now - node.startedAt) : "") : node.lastAt ? formatAgo(node.lastAt) : "";
      const soon = BUSY.has(node.state) && node.provider ? limitSoon(node.provider, now) : null;
      const files = node.files.length;
      const card = mapCard(node.id, "node", seen);
      mapView.byKey.set(node.id, node);
      card.className = `map-node ${node.state} ${node.agent || node.ended ? "outside" : ""} ${node.clash ? "clash" : ""} ${node.needs ? "needs" : ""} ${node.ghost ? "ghost" : ""} ${node.past ? "past" : ""} ${node.id === mapView.selected ? "selected" : ""}`;
      Object.assign(card.style, { left: `${cx + x - CARD_W / 2}px`, top: `${cy + y - CARD_H / 2}px`, width: `${CARD_W}px`, height: `${CARD_H}px` });
      card.title = [node.title, `${meta.label}${node.detail ? `: ${node.detail}` : ""}`, SOURCE[node.source] && !node.ghost ? `Started in ${SOURCE[node.source]}${node.isolated ? ", working in its own copy of the project" : ""}` : "",
        node.tokens ? `${formatTokens(node.tokens)} tokens used` : "", files ? `Edited: ${node.files.slice(-6).map(shortFile).join(", ")}` : "", node.clash ?? "", soon ? `${agentName(node.provider)}'s limit runs out in about ${shortSpan(soon)} at this pace` : "",
        node.watched ? "You will be told when it stops" : ""].filter(Boolean).join("\n");
      fill(card,
        node.provider ? agentMark(node.provider, 18) : h("span", { class: "map-glyph" }, icon(node.schedule ? "calendar" : "tasks", 16)),
        h("div", { class: "map-text" },
          h("div", { class: "map-top" }, h("span", { class: "map-title truncate" }, node.title), time ? h("span", { class: `map-time num ${quiet ? "warn" : ""}` }, time) : null),
          h("div", { class: "map-sub truncate" },
            h("span", { class: `status ${meta.tone}` }, node.state === "working" ? h("span", { class: "spinner" }) : h("i", { class: `map-dot ${node.state}` })),
            h("span", { class: "truncate map-doing" }, node.clash ? "Same file as another" : node.detail ?? meta.label),
            node.tag && !(node.needs && node.tag === node.task?.kind) ? h("span", { class: "kind" }, node.tag) : null,
            node.isolated && !node.task?.planId ? h("span", { class: "kind", title: "Works in its own copy of the project, so it cannot overwrite anyone" }, "copy") : null,
            files ? h("span", { class: "map-chip" }, `${files} ${files === 1 ? "file" : "files"}`) : null,
            soon ? h("span", { class: "map-chip warn" }, icon("alert", 12)) : null,
            node.watched ? h("span", { class: "map-chip" }, icon("bell", 12)) : null)),
        quickBar(actions, card));
      at.set(node.id, { x: cx + x, y: cy + y, side: x < 0 ? -1 : 1 });
    }
  }
  // A step that waits for another: a dotted arrow from the one it waits for.
  for (const wait of model.waits) {
    const [from, to] = [at.get(wait.from), at.get(wait.to)];
    if (!from || !to) continue;
    const side = to.side;
    const x = (side > 0 ? Math.max(from.x, to.x) : Math.min(from.x, to.x)) + (CARD_W / 2) * side;
    lines.push(h("path", { svg: true, class: "map-wait", fill: "none", "marker-end": "url(#map-arrow)", d: `M${x},${from.y} C${x + 28 * side},${from.y} ${x + 28 * side},${to.y} ${x + 3 * side},${to.y}` }));
  }
  // Two agents in one file: a red line between them, and the file's name on it.
  const notes = [];
  for (const clash of model.clashes) {
    const points = clash.ids.map((id) => at.get(id)).filter(Boolean);
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[0], points[i]];
      let [left, anchor] = [(a.x + b.x) / 2, ""];
      if (a.x === b.x) {
        // In one column the line bows around the outer edge, where no other line runs.
        const x = a.x + (CARD_W / 2) * a.side;
        lines.push(h("path", { svg: true, class: "map-clash", fill: "none", d: `M${x},${a.y} C${x + 26 * a.side},${a.y} ${x + 26 * a.side},${b.y} ${x},${b.y}` }));
        // The name sits on the bow, clear of the cards, reading away from them.
        left = x + 14 * a.side;
        anchor = a.side > 0 ? "after" : "before";
      } else {
        lines.push(h("path", { svg: true, class: "map-clash", fill: "none", d: `M${a.x},${a.y} L${b.x},${b.y}` }));
      }
      notes.push(h("div", { class: `map-clash-label ${anchor}`, style: { left: `${left}px`, top: `${(a.y + b.y) / 2}px` }, title: `Both edited ${clash.file} in the last ten minutes` }, clash.file));
    }
  }
  fill(canvas.querySelector(".map-notes"), notes);
  fill(svg, h("defs", { svg: true }, h("marker", { svg: true, id: "map-arrow", viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" }, h("path", { svg: true, d: "M0,0 L8,4 L0,8 z", class: "map-arrow" }))), lines);

  for (const [key, el] of mapView.els) {
    if (seen.has(key)) continue;
    el.remove();
    mapView.els.delete(key);
  }
  for (const key of seen) {
    const el = mapView.els.get(key);
    if (el.parentElement !== holder) holder.append(el);
    // A card that has just appeared fades in; one that was there slides to where it belongs.
    if (el.dataset.fresh) { el.classList.add("enter"); delete el.dataset.fresh; }
  }
  if (mapView.selected && !mapView.byKey.has(mapView.selected) && !model.nodes.has(mapView.selected)) mapView.selected = null;
  renderMapPanel();
}

/** The filters, the usage of each agent, and the strip of what waits for the user. */
function drawMapBar(model, everything, needing) {
  const busy = everything.filter((node) => BUSY.has(node.state) && !node.ghost).length;
  const outside = everything.filter((node) => node.agent).length;
  $("map-count").textContent = everything.length ? `${busy} working${outside ? ` · ${outside} started outside Switchyard` : ""}` : "";

  const now = Date.now();
  fill($("map-usage"), (state.usage ?? []).filter((u) => (u.status === "ok" || u.status === "stale") && u.windows.length).map((u) => {
    const worst = [...u.windows].sort((a, b) => b.used - a.used)[0];
    const soon = limitSoon(u.provider, now);
    return h("div", { class: `map-limit ${u.status === "stale" ? "is-stale" : ""} ${soon ? "warn" : ""}`, role: "button", tabindex: 0, onclick: () => setView("usage"),
      title: `${agentName(u.provider)}, ${worst.label.toLowerCase()}: ${percent(worst.used)}% used${soon ? `. At this pace it runs out in about ${shortSpan(soon)}` : ""}${u.status === "stale" ? " (last known reading)" : ""}` },
      agentMark(u.provider, 14), meter(worst.used, null, "thin"), h("span", { class: "num" }, soon ? `${shortSpan(soon)} left` : `${percent(worst.used)}%`));
  }));

  const tab = (holder, value, current, label, count, set) => h("button", { class: current === value ? "on" : "", "aria-pressed": current === value, onclick: () => { set(value); renderMap(true); } }, label, count ? h("span", { class: "count" }, count) : null);
  fill($("map-only"),
    tab(null, "", mapView.only, "All", 0, (v) => (mapView.only = v)),
    tab(null, "working", mapView.only, "Working", busy, (v) => (mapView.only = v)),
    tab(null, "needs", mapView.only, "Needs you", needing.length, (v) => (mapView.only = v)));
  const providers = [...new Set(everything.map((node) => node.provider).filter(Boolean))].sort();
  fill($("map-agent"), providers.length > 1 ? [tab(null, "", mapView.agent, "Any agent", 0, (v) => (mapView.agent = v)), providers.map((id) => tab(null, id, mapView.agent, agentName(id), 0, (v) => (mapView.agent = v)))] : null);
  const focused = model.projects.find((project) => project.key === mapView.focus);
  fill($("map-focus"), focused ? h("button", { class: "template on", title: "Show all projects again", onclick: () => { mapView.focus = ""; renderMap(true); } }, `Only ${focused.name}`, icon("x", 12)) : null);
  if (mapView.focus && !focused) mapView.focus = "";

  // What waits for the user, with the one thing each needs, so it can be dealt with from here.
  const strip = $("map-needs");
  strip.hidden = !needing.length;
  if (!needing.length) return;
  const step = (by) => {
    const index = needing.findIndex((node) => node.id === mapView.selected);
    const next = needing[(index + by + needing.length) % needing.length] ?? needing[0];
    const project = model.projects.find((p) => p.nodes.includes(next));
    // Whatever hides it is lifted, or stepping to it would show nothing.
    if (project && mapView.collapsed.has(project.key)) { mapView.collapsed.delete(project.key); saveMapChoices(); }
    if (mapView.focus && project && project.key !== mapView.focus) mapView.focus = "";
    mapView.selected = next.id;
    renderMap(true);
    selectOnMap(next.id, true);
  };
  fill(strip,
    h("span", { class: "status warn" }, icon("alert", 14)),
    h("b", null, `${needing.length} ${needing.length === 1 ? "needs" : "need"} you`),
    iconButton("arrowUp", "Previous one that needs you", () => step(-1), "quiet map-prev"),
    iconButton("arrowRight", "Next one that needs you", () => step(1)),
    h("div", { class: "map-needs-list" }, needing.slice(0, 3).map((node) => {
      const actions = nodeActions(node).filter((action) => action !== "-" && (action.primary || (node.state === "asking" && action.quick)));
      return h("div", { class: `map-need ${node.id === mapView.selected ? "on" : ""}` },
        h("button", { class: "quiet map-need-name", title: node.clash ?? node.task?.pendingPermission?.title ?? MAP_STATE[node.state]?.label, onclick: () => { mapView.selected = node.id; step(0); } },
          node.provider ? agentMark(node.provider, 14) : icon("tasks", 14), h("span", { class: "truncate" }, node.title),
          h("span", { class: "faint truncate" }, node.task?.pendingPermission?.title ?? (node.clash ? "same file as another agent" : MAP_STATE[node.state]?.label.toLowerCase()))),
        actions.slice(0, 2).map((action) => h("button", { class: `small ${action.primary ? "primary" : action.danger ? "danger" : ""}`, title: action.hint ?? "", onclick: action.run }, action.label)));
    }), needing.length > 3 ? h("span", { class: "faint map-more" }, `and ${needing.length - 3} more`) : null));
}

// ---------------- the panel beside the map ----------------

/** The newest steps of the selected task, read while it is selected. */
async function refreshMapDetail() {
  const node = mapView.selected ? mapView.byKey.get(mapView.selected) : null;
  if (!node?.task) { mapView.detail = null; return; }
  const id = node.task.id;
  try {
    const full = await bridge.get(`/tasks/${id}`);
    if (mapView.selected !== `task:${id}`) return;
    mapView.detail = full;
    drawMapPanelBody();
  } catch {
    // the task list will say so if it is gone
  }
}

function renderMapPanel() {
  const panel = $("map-panel");
  if (!panel) return;
  const node = mapView.selected ? mapView.byKey.get(mapView.selected) : null;
  if (!node || node.hub) {
    if (!panel.hidden) { panel.hidden = true; mapView.panelKey = ""; }
    return;
  }
  const wasHidden = panel.hidden;
  panel.hidden = false;
  // The frame is built once per agent, so what is being typed into it survives the map's refreshes.
  if (mapView.panelKey !== node.id) {
    mapView.panelKey = node.id;
    mapView.detail = null;
    const message = node.task ? h("textarea", { class: "map-message", rows: 2, placeholder: "Follow up: say what to do next", "aria-label": "Follow up" }) : null;
    const send = async () => {
      const text = message.value.trim();
      if (!text) return;
      if (await mapPost(`/tasks/${node.task.id}/message`, { message: text }, "Sent")) message.value = "";
    };
    fill(panel,
      h("div", { class: "map-panel-head" }, h("span", { id: "map-panel-mark" }), h("h2", { class: "grow truncate", id: "map-panel-title" }), iconButton("x", "Close (Esc)", () => selectOnMap(null))),
      h("div", { class: "map-panel-body", id: "map-panel-body" }),
      message ? h("div", { class: "map-panel-say", id: "map-panel-say", hidden: true }, message, h("button", { class: "small", onclick: send }, "Send")) : null,
      h("div", { class: "map-panel-foot", id: "map-panel-foot" }));
    if (message) message.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } });
    void refreshMapDetail();
  }
  drawMapPanelBody();
  if (wasHidden) renderMap(true); // the map has less room now
}

function drawMapPanelBody() {
  const node = mapView.byKey.get(mapView.selected);
  const body = $("map-panel-body");
  if (!node || !body) return;
  const now = Date.now();
  const meta = MAP_STATE[node.state] ?? MAP_STATE.waiting;
  const task = node.task;
  const agent = node.agent;
  const full = task && mapView.detail?.id === task.id ? mapView.detail : null;
  fill($("map-panel-mark"), node.provider ? agentMark(node.provider, 18) : icon(node.schedule ? "calendar" : "tasks"));
  $("map-panel-title").textContent = node.title;
  const row = (label, value) => (value ? h("div", { class: "map-fact" }, h("span", { class: "faint" }, label), value) : null);
  const asked = task ? full?.prompt ?? task.prompt : agent?.prompt ?? node.step?.prompt ?? node.schedule?.prompt ?? (node.plan && !node.step ? node.plan.goal : null);
  const steps = (full?.log ?? []).filter((entry) => entry.type === "tool" || entry.type === "info" || entry.type === "error").slice(-8);
  const pending = task?.pendingPermission;
  const scroll = body.scrollTop;
  fill(body,
    pending ? h("div", { class: "approval", role: "alert" }, h("div", null, h("div", { class: "what" }, `${agentName(task.agent)} is asking for permission`), h("div", { class: "selectable" }, pending.title))) : null,
    node.clash ? h("div", { class: "stale-note" }, icon("alert", 14), h("span", { class: "grow" }, `${node.clash}. One may overwrite the other's work.`)) : null,
    h("div", { class: "table-box map-facts" },
      row("State", h("span", { class: `status ${meta.tone}` }, (agent?.note ? `${meta.label}: ${agent.note}` : meta.label))),
      row("Doing", node.detail && BUSY.has(node.state) ? h("span", { class: "mono" }, node.detail) : null),
      row("Project", h("span", null, node.projectName ?? baseName(node.project ?? ""))),
      row("Started in", !node.ghost && SOURCE[node.source] ? h("span", null, `${SOURCE[node.source]}${node.isolated ? ", in its own copy" : ""}`) : null),
      row("Working for", node.startedAt && (BUSY.has(node.state) || node.state === "stalled") ? h("span", { class: "num" }, formatDuration(now - node.startedAt)) : null),
      row("Last activity", !node.ghost && node.lastAt ? h("span", { class: "num" }, formatAgo(node.lastAt)) : null),
      row("Runs", node.schedule ? h("span", { class: "num" }, new Date(node.schedule.nextRunAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })) : null),
      row("Tokens", node.tokens ? h("span", { class: "num" }, formatTokens(node.tokens)) : null),
      row("Model", agent?.model ?? task?.model ? h("span", { class: "mono" }, agent?.model ?? task?.model) : null),
      row("Branch", (agent?.branch && agent.branch !== "HEAD") || task?.worktree?.branch ? h("span", { class: "mono" }, agent?.branch ?? task.worktree.branch) : null),
      row("Folder", agent?.cwd || task?.cwd ? h("span", { class: "link mono", title: "Open in Explorer", onclick: () => bridge.invoke("open_folder", { path: agent?.cwd ?? task.worktree?.path ?? task.cwd }).catch(() => {}) }, agent?.cwd ?? task.worktree?.path ?? task.cwd) : null)),
    asked ? [h("h3", null, node.plan && !node.step ? "Goal" : "Asked"), h("div", { class: "map-asked selectable" }, asked)] : null,
    node.files.length ? [h("h3", null, "Files it edited"), h("div", { class: "map-files" }, node.files.slice(-12).map((file) => h("div", { class: "mono truncate", title: file }, shortFile(file))))] : null,
    steps.length ? [h("h3", null, "Latest steps"), h("div", { class: "map-steps" }, steps.map((entry) => h("div", { class: `map-step ${entry.type}` }, h("span", { class: "faint num" }, formatClock(entry.t)), h("span", { class: "truncate", title: entry.text }, entry.text))))] : null,
    full?.output && !isActive(task) ? [h("h3", null, "Answer"), h("div", { class: "map-asked selectable" }, full.output.length > 1200 ? `${full.output.slice(0, 1200)}…` : full.output)] : null,
    agent ? h("p", { class: "help" }, agent.kind === "subagent" ? "A sub-agent started by another agent. Switchyard did not start it, so it can show it but not stop or message it." : `Started outside Switchyard, so it can be watched from here but not stopped or messaged.`) : null);
  body.scrollTop = scroll;
  // A finished task with a session can be given a follow-up from here.
  const say = $("map-panel-say");
  if (say) say.hidden = !(task && !isActive(task) && task.sessionId && (!task.worktree || task.worktree.state === "active"));
  fill($("map-panel-foot"), nodeActions(node).filter((action) => action !== "-").slice(0, 5).map((action) =>
    h("button", { class: `small ${action.primary ? "primary" : action.danger ? "danger" : ""}`, title: action.hint ?? "", disabled: action.disabled, onclick: action.run }, icon(action.icon, 14), action.label)));
}

/** Details of an agent Switchyard did not start. Kept for the places that still open one by name: it selects it on the map. */
function openLiveAgent(agent) {
  if (!agent) return;
  if (state.view !== "map") setView("map");
  selectOnMap(agent.id, true);
}

// The map: every agent that is working, drawn around the project it works on.
// A project sits in the middle; the agents working on it directly branch off to either side, and
// the agents those agents started branch off further out, next to the one that started them.
// It shows Switchyard's own tasks and agents found running outside it (see src/live.ts) alike.

/** A finished task or sub-agent stays on the map this long. */
const MAP_DONE_MS = 10 * 60_000;
const CARD_W = 232;
const CARD_H = 56;
const HUB_W = 176;
const HUB_H = 64;

const MAP_STATE = {
  working: { label: "Working", tone: "" },
  asking: { label: "Needs your approval", tone: "warn" },
  queued: { label: "Queued", tone: "idle" },
  waiting: { label: "Waiting for its turn", tone: "idle" },
  stalled: { label: "No activity for a while", tone: "warn" },
  limited: { label: "Stopped by its usage limit", tone: "warn" },
  done: { label: "Finished", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "idle" },
};
const TASK_STATE = { running: "working", needs_approval: "asking", queued: "queued", scheduled: "queued", done: "done", failed: "failed", cancelled: "stopped", interrupted: "stopped" };
const SOURCE = { editor: "Zed", terminal: "Terminal", desktop: "Desktop app", switchyard: "Switchyard" };
const BUSY = new Set(["working", "asking", "queued"]);

const pathKey = (path) => String(path ?? "").replace(/[\\/]+$/, "").toLowerCase();

/** Agents that are alive but were not started by Switchyard. */
function outsideAgents() {
  return (state.live ?? []).filter((agent) => !agent.taskId);
}

/** Everything the map shows, as nodes that know their parent and their project. */
function mapModel(showFinished) {
  const now = Date.now();
  const nodes = new Map();
  const alias = new Map(); // a live session Switchyard started is drawn as its task

  for (const task of state.tasks) {
    const ended = !isActive(task);
    if (ended && (!showFinished || now - (task.endedAt ?? task.createdAt) > MAP_DONE_MS)) continue;
    const reviewed = task.reviewOf ? state.tasks.find((t) => t.id === task.reviewOf) : null;
    nodes.set(`task:${task.id}`, {
      id: `task:${task.id}`, task, provider: task.agent, title: task.title, projectName: task.projectName,
      state: TASK_STATE[task.status] ?? "stopped",
      detail: isActive(task) ? activityLabel(task) : null,
      parent: task.parentId ? `task:${task.parentId}` : null,
      manager: task.manager,
      project: task.projectRoot ?? task.worktree?.repo ?? reviewed?.projectRoot ?? reviewed?.worktree?.repo ?? task.cwd,
      tag: task.reviewOf ? "review" : task.planId ? "plan step" : task.kind ?? null,
      source: "switchyard", lastAt: task.endedAt ?? now, tokens: task.usage?.totalTokens,
    });
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) alias.set(agent.id, `task:${agent.taskId}`);
  }
  for (const agent of state.live ?? []) {
    if (agent.taskId) continue;
    if (agent.state === "done" && !showFinished) continue;
    nodes.set(agent.id, {
      id: agent.id, agent, provider: agent.provider, title: agent.title, state: agent.state, projectName: agent.projectName,
      detail: agent.activity ?? null,
      parent: agent.parentId ? alias.get(agent.parentId) ?? agent.parentId : null,
      tokens: agent.tokens,
      project: agent.project || agent.cwd, tag: agent.kind === "subagent" && agent.role && agent.role !== "general-purpose" ? agent.role : null,
      source: agent.source, lastAt: agent.lastAt,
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
  // Two agents that edited the same file a moment ago: each is marked, and says with whom.
  for (const collision of state.collisions ?? []) {
    for (const id of collision.agents) {
      const node = nodes.get(alias.get(id) ?? id);
      if (!node) continue;
      node.clash = `Editing ${collision.file.split(/[\\/]/).slice(-2).join("/")} at the same time as ${collision.titles.filter((_, index) => collision.agents[index] !== id).join(", ")}`;
    }
  }
  // A session whose own turn is over but whose agents are still at it is waiting for them.
  for (const node of nodes.values()) {
    if (node.state !== "waiting") continue;
    const busy = [...nodes.values()].filter((other) => other.parent === node.id && BUSY.has(other.state)).length;
    if (busy) node.detail = `Waiting for ${busy} ${busy === 1 ? "agent" : "agents"}`;
  }

  const projects = new Map();
  for (const node of nodes.values()) {
    const key = pathKey(node.project) || "(unknown)";
    if (!projects.has(key)) projects.set(key, { key, path: node.project, name: node.projectName ?? baseName(node.project || "Unknown folder"), nodes: [] });
    projects.get(key).nodes.push(node);
  }
  return [...projects.values()].sort((a, b) => b.nodes.length - a.nodes.length || a.name.localeCompare(b.name));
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
  for (const list of children.values()) list.sort((a, b) => Number(BUSY.has(b.state)) - Number(BUSY.has(a.state)) || a.title.localeCompare(b.title));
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
  const xs = [-HUB_W / 2, HUB_W / 2, ...placed.flatMap((item) => [item.x - CARD_W / 2, item.x + CARD_W / 2])];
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

let mapSignature = "";

function renderMap(force = false) {
  const page = $("page-map");
  if (!page.childElementCount) {
    fill(page,
      h("header", { class: "page-head" }, h("h1", null, "Map"), h("span", { class: "faint", id: "map-count" }), h("span", { class: "grow" }),
        h("div", { class: "map-legend" },
          h("span", null, h("i", { class: "map-dot working" }), "Working"),
          h("span", null, h("i", { class: "map-dot waiting" }), "Waiting"),
          h("span", null, h("i", { class: "map-dot done" }), "Finished"),
          h("span", null, h("i", { class: "map-line" }), "Started outside Switchyard")),
        h("label", { class: "row muted font-size-12px cursor-pointer", title: "Keep agents on the map for ten minutes after they finish" },
          toggle(store.get("mapFinished", true), (value) => { store.set("mapFinished", value); renderMap(true); }, "Show finished"), "Show finished")),
      h("div", { class: "page-body map-body", id: "map-body" }));
    new ResizeObserver(() => renderMap(true)).observe($("map-body"));
    arrowSurface($("map-body"), ".map-node, .map-hub");
  }
  const body = $("map-body");
  if (!body.clientWidth) return;
  const projects = mapModel(store.get("mapFinished", true));
  const all = projects.flatMap((project) => project.nodes);
  const signature = JSON.stringify([body.clientWidth, all.map((n) => [n.id, n.state, n.detail, n.title, n.parent, n.project, n.clash, n.tokens ? Math.round(n.tokens / 10_000) : 0])]);
  if (!force && signature === mapSignature) return;
  mapSignature = signature;

  const busy = all.filter((node) => BUSY.has(node.state)).length;
  const outside = all.filter((node) => node.agent).length;
  $("map-count").textContent = all.length ? `${busy} working${outside ? ` · ${outside} started outside Switchyard` : ""}` : "";
  if (!all.length) {
    return fill(body, h("div", { class: "empty" },
      h("h2", null, "No agents are working"),
      h("p", null, "Agents appear here while they work, whether you started them in Switchyard, in Zed or in a terminal, each next to the project it is working on."),
      h("div", { class: "row" }, h("button", { class: "primary", onclick: () => navigate("new") }, icon("plus"), "New task"))));
  }

  const layouts = projects.map(layoutProject);
  const widestProject = Math.max(...layouts.map((layout) => layout.width)) + 80;
  // Never drawn so small that its text falls under the 11px floor of the type scale; a map wider than that scrolls.
  const fit = Math.max(0.85, Math.min(1, body.clientWidth / widestProject));
  const size = packProjects(layouts, body.clientWidth / fit);
  const lines = [];
  const cards = [];
  for (const layout of layouts) {
    const { cx, cy, project } = layout;
    for (const edge of layout.edges) {
      const node = edge.node;
      // A gentle S-curve: level where it leaves and where it arrives, so lines into one column do not cross.
      const [x1, y1, x2, y2] = [cx + edge.x1, cy + edge.y1, cx + edge.x2, cy + edge.y2];
      const bend = (x2 - x1) / 2;
      lines.push(h("path", { svg: true, d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`, fill: "none",
        class: `map-edge ${BUSY.has(node.state) ? "busy" : ""} ${node.agent || node.inferred ? "outside" : ""}` }));
    }
    const working = project.nodes.filter((node) => BUSY.has(node.state)).length;
    cards.push(h("div", { class: "map-hub", style: { left: `${cx - HUB_W / 2}px`, top: `${cy - HUB_H / 2}px`, width: `${HUB_W}px`, height: `${HUB_H}px` }, title: `${project.path}\nClick to open it in Zed`, role: "button", tabindex: 0, dataset: { key: `hub:${project.path}` },
      onclick: () => bridge.invoke("open_in_editor", { path: project.path }).catch(() => {}) },
      icon("folder"), h("div", { class: "truncate" }, h("b", { class: "truncate" }, project.name),
        h("span", { class: "truncate" }, working ? `${working} working` : `${project.nodes.length} ${project.nodes.length === 1 ? "agent" : "agents"}`))));
    for (const { node, x, y } of layout.placed) {
      const meta = MAP_STATE[node.state] ?? MAP_STATE.waiting;
      const open = () => (node.task ? navigate(`task:${node.task.id}`) : openLiveAgent(node.agent));
      cards.push(h("div", { class: `map-node ${node.state} ${node.agent ? "outside" : ""} ${node.clash ? "clash" : ""}`, style: { left: `${cx + x - CARD_W / 2}px`, top: `${cy + y - CARD_H / 2}px`, width: `${CARD_W}px`, height: `${CARD_H}px` },
        role: "button", tabindex: 0, dataset: { key: node.id }, title: `${node.title}\n${meta.label}${node.detail ? `: ${node.detail}` : ""}\n${SOURCE[node.source] ?? ""}${node.tokens ? `\n${formatTokens(node.tokens)} tokens used` : ""}${node.clash ? `\n${node.clash}` : ""}`, onclick: open, onkeydown: (event) => { if (event.key === "Enter") open(); } },
        agentMark(node.provider, 18),
        h("div", { class: "map-text" },
          h("div", { class: "map-title truncate" }, node.title),
          h("div", { class: "map-sub truncate" },
            h("span", { class: `status ${meta.tone}` }, node.state === "working" ? h("span", { class: "spinner" }) : h("i", { class: `map-dot ${node.state}` })),
            h("span", { class: "truncate" }, node.clash ? "Same file as another agent" : node.detail ?? meta.label),
            node.tag ? h("span", { class: "kind" }, node.tag) : null,
            node.tokens ? h("span", { class: "map-tokens num" }, formatTokens(node.tokens)) : null))));
    }
  }
  // A map wider than the window is drawn smaller, down to a size that can still be read; beyond that it scrolls.
  const widest = Math.max(...layouts.map((layout) => layout.width)) + 80;
  const scale = Math.max(0.85, Math.min(1, body.clientWidth / widest));
  const scroll = [body.scrollLeft, body.scrollTop];
  // The map is redrawn as agents move on; whoever was reached with the keyboard stays reached.
  const focused = body.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  fill(body, h("div", { class: "map-canvas", style: { width: `${size.width}px`, height: `${size.height}px`, zoom: scale } },
    h("svg", { svg: true, class: "map-edges", width: size.width, height: size.height, "aria-hidden": "true" }, lines), cards));
  [body.scrollLeft, body.scrollTop] = scroll;
  if (focused) [...body.querySelectorAll("[data-key]")].find((el) => el.dataset.key === focused)?.focus({ preventScroll: true });
}

/** Details of an agent Switchyard did not start: what it is doing, where, and how to get to it. */
function openLiveAgent(agent) {
  if (!agent) return;
  const meta = MAP_STATE[agent.state] ?? MAP_STATE.waiting;
  const resume = agent.kind === "session" ? (agent.provider === "claude" ? `claude --resume ${agent.sessionId}` : `codex resume ${agent.sessionId}`) : null;
  const row = (label, value) => (value ? h("div", { class: "map-fact" }, h("span", { class: "faint" }, label), value) : null);
  openDialog((close) => [
    h("div", { class: "dialog-head" }, agentMark(agent.provider, 18), h("h1", { class: "grow truncate", id: "dialog-title" }, agent.title), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("p", { class: "muted" }, agent.kind === "subagent" ? "A sub-agent started by another agent. Switchyard did not start it, so it can show it but not stop or message it." : `A ${agentName(agent.provider)} session started in ${SOURCE[agent.source] ?? "another app"}. Switchyard did not start it, so it can show it but not stop or message it.`),
      h("div", { class: "table-box map-facts" },
        row("State", h("span", { class: `status ${meta.tone}` }, agent.note ? `${meta.label}: ${agent.note}` : meta.label)),
        row("Doing", agent.activity ? h("span", { class: "mono" }, agent.activity) : null),
        row("Last asked", agent.prompt ? h("span", { class: "selectable" }, agent.prompt) : null),
        row("Folder", h("span", { class: "link mono", title: "Open in Explorer", onclick: () => bridge.invoke("open_folder", { path: agent.cwd }).catch(() => {}) }, agent.cwd)),
        row("Branch", agent.branch && agent.branch !== "HEAD" ? h("span", { class: "mono" }, agent.branch) : null),
        row("Model", agent.model ? h("span", { class: "mono" }, agent.model) : null),
        row("Tokens used", agent.tokens ? h("span", { class: "num" }, `${formatTokens(agent.tokens)} (cache reads not counted)`) : null),
        row("Kind", agent.role ?? null),
        row("Last activity", h("span", { class: "num" }, formatAgo(agent.lastAt))))),
    h("div", { class: "dialog-foot" },
      resume ? h("span", { class: "help grow mono selectable truncate", title: "Run this in the session's folder to continue it in a terminal" }, resume) : h("span", { class: "grow" }),
      resume ? h("button", { onclick: () => copyText(`cd "${agent.cwd}"; ${resume}`, "Command copied") }, icon("copy", 14), "Copy resume command") : null,
      h("button", { onclick: () => bridge.invoke("open_in_editor", { path: agent.cwd }).catch(() => {}) }, icon("open", 14), "Open in Zed"),
      agent.state === "limited" ? h("button", { class: "primary", title: "Picks the same session up as a Switchyard task. If the limit has not reset yet, it waits and starts by itself.", onclick: async () => {
        const task = await attempt(() => bridge.post("/live/resume", { id: agent.id }), "It will continue as a task");
        if (task?.id) { close(); navigate(`task:${task.id}`); }
      } }, icon("play", 14), "Continue in Switchyard") : null,
      h("button", { class: "primary", onclick: close }, "Close")),
  ], "medium");
}

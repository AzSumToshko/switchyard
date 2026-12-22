// Coordination page: per project, who is working there right now (Switchyard's tasks and agents
// started elsewhere), the files each one claimed, where two of them reach for the same file, and
// the messages they sent each other. The user can write to one agent or to everyone in a project,
// and clear a claim that is no longer true. The daemon keeps all of it (src/coord.ts).
// Also here: the "Agent coordination" section of Settings, which installs the hooks.
ICONS.coord = ["M4.5 6.25a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z", "M11.5 13.25a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5z", "M6.25 4.5h3a2.25 2.25 0 0 1 2.25 2.25v3", "M9.75 11.5h-3A2.25 2.25 0 0 1 4.5 9.25v-3"];

const coordView = { data: null, error: null, timer: null, project: "" };
const COORD_STATE = { working: ["ok", "Working"], asking: ["warn", "Asking"], waiting: ["idle", "Waiting"], stalled: ["warn", "Stalled"], queued: ["idle", "Queued"], running: ["ok", "Working"] };
const KIND = { task: "task", session: "session", subagent: "sub-agent" };

function renderCoord() {
  const page = $("page-coord");
  if (!page.childElementCount) {
    // The box to write in is built once and never redrawn, so a refresh does not take away what is being typed.
    const to = h("select", { id: "coord-to", "aria-label": "To", class: "width-150px" });
    const text = h("input", { id: "coord-text", placeholder: "Write to the agents of this project", spellcheck: true, onkeydown: (event) => { if (event.key === "Enter") postCoord(); } });
    fill(page,
      h("header", { class: "page-head" }, h("h1", null, "Coordination"), h("span", { class: "faint", id: "coord-mode" }), h("span", { class: "grow" }),
        h("select", { id: "coord-project", "aria-label": "Project", class: "project-filter", hidden: true, onchange: (event) => { coordView.project = event.target.value; drawCoord(); } })),
      h("div", { class: "page-body padded" }, h("div", { class: "narrow" },
        h("div", { id: "coord-body", class: "stack coord-body" }),
        h("section", { id: "coord-compose", hidden: true },
          h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Write to them"),
            h("p", null, "Agents read it at their next step: Claude Code and Codex sessions through Switchyard's hooks, tasks at their next turn, others when they check their inbox."))),
          h("div", { class: "row" }, to, h("div", { class: "grow coord-text" }, text), h("button", { class: "primary", onclick: () => postCoord() }, "Send"))))));
  }
  loadCoord();
}

function loadCoord() {
  clearTimeout(coordView.timer);
  bridge.get("/coord").then((data) => {
    coordView.data = data;
    coordView.error = null;
  }).catch((err) => {
    coordView.error = String(err.message ?? err);
  }).finally(() => {
    drawCoord();
    if (state.view === "coord") coordView.timer = setTimeout(loadCoord, 3000);
  });
}

async function postCoord() {
  const project = coordProject();
  const input = $("coord-text");
  const message = input.value.trim();
  if (!project || !message) return;
  if (await attempt(() => bridge.post("/coord/post", { to: $("coord-to").value || "all", message, project: project.root }), "Sent")) {
    input.value = "";
    loadCoord();
  }
}

const clearClaim = (claim, holder) => confirmAction(`Clear the claim on ${claim.shown}?`,
  `${holder} is no longer told it holds the file, and other agents are no longer warned about it. Use this when the claim is stale.`, "Clear",
  () => attempt(() => bridge.post("/coord/clear", { id: claim.id }), "Claim cleared").then(loadCoord));

/** The project on screen: the one picked, else the busiest. */
function coordProject() {
  const projects = coordView.data?.projects ?? [];
  return projects.find((project) => project.root === coordView.project) ?? [...projects].sort((a, b) => b.peers.length - a.peers.length)[0] ?? null;
}

const untilLabel = (at) => { const minutes = Math.round((at - Date.now()) / 60_000); return minutes >= 1 ? `${minutes} min left` : "ends soon"; };

function peerRow(peer, project) {
  const [tone, label] = COORD_STATE[peer.state] ?? ["idle", cap(peer.state ?? "")];
  const clashes = project.conflicts.filter((conflict) => conflict.agents.includes(peer.id));
  return h("div", { class: `set-row coord-peer ${clashes.length ? "is-clash" : ""}`, dataset: { id: peer.id } },
    agentMark(peer.tool, 18),
    h("div", { class: "text" },
      h("h2", { class: "row" }, h("span", { class: "truncate" }, peer.title), h("span", { class: `status ${tone}` }, label), h("span", { class: "kind" }, KIND[peer.kind] ?? peer.kind), peer.isolated ? h("span", { class: "kind", title: "Works in its own copy of the project" }, "copy") : null),
      peer.activity ? h("p", { class: "truncate", title: peer.activity }, peer.activity) : null,
      clashes.map((conflict) => {
        const other = conflict.titles[conflict.agents.indexOf(peer.id) === 0 ? 1 : 0];
        return h("p", { class: "status warn" }, icon("alert", 14), conflict.kind === "claimed" ? `Claimed ${conflict.file}, as did ${other}` : conflict.agents[0] === peer.id ? `Claimed ${conflict.file}, which ${other} just edited` : `Edited ${conflict.file}, which ${other} claimed`);
      }),
      peer.claims.length ? h("div", { class: "coord-claims" }, peer.claims.map((claim) =>
        h("div", { class: "coord-claim" }, h("span", { class: "mono truncate", title: claim.pattern }, claim.shown), h("span", { class: "faint truncate grow" }, claim.reason ?? ""),
          h("span", { class: "faint num" }, untilLabel(claim.until)), h("button", { class: "small quiet", title: "Clear this claim", onclick: () => clearClaim(claim, peer.title) }, "Clear")))) : null,
      peer.files.length ? h("p", { class: "faint truncate", title: peer.files.join("\n") }, `Edited lately: ${peer.files.slice(-5).map((file) => file.split("/").pop()).join(", ")}`) : null));
}

function messageRow(message) {
  return h("div", { class: `coord-msg ${message.system ? "is-system" : ""}` },
    h("span", { class: "faint num" }, formatClock(message.at)),
    h("span", { class: "truncate", title: `${message.from} to ${message.to}` }, `${message.fromName} → ${message.toName}`),
    h("span", { class: "selectable" }, message.text));
}

function drawCoord() {
  const body = $("coord-body");
  if (!body) return;
  const data = coordView.data;
  if (coordView.error && !data) return fill(body, listState("error", "Could not read who is working", coordView.error, { label: "Try again", icon: "refresh", run: () => loadCoord() }));
  if (!data) return fill(body, listState("loading", "", "Looking at who is working."));
  const MODE = { warn: "Agents are warned before they touch another's file", ask: "You are asked before an agent touches another's file", block: "An agent cannot edit a file another one claimed" };
  $("coord-mode").textContent = MODE[data.mode] ?? "";
  const picker = $("coord-project");
  const project = coordProject();
  picker.hidden = data.projects.length < 2;
  if (document.activeElement !== picker) fill(picker, data.projects.map((one) => h("option", { value: one.root, selected: one === project }, `${one.name} (${one.peers.length})`)));
  $("coord-compose").hidden = !project;
  if (!project) {
    return fill(body, listState("empty", "Nobody is working right now", "When agents work on a project, they show up here with the files they claimed and the messages they sent each other."));
  }
  const to = $("coord-to");
  if (document.activeElement !== to) {
    const was = to.value || "all";
    fill(to, h("option", { value: "all" }, "Everyone here"), project.peers.map((peer) => h("option", { value: peer.id, selected: peer.id === was }, peer.title)));
  }
  const claims = project.peers.reduce((sum, peer) => sum + peer.claims.length, 0);
  fill(body,
    coordView.error ? staleNote(null, () => loadCoord()) : null,
    project.conflicts.length ? h("div", { class: "stale-note" }, icon("alert", 14), h("span", { class: "grow" },
      `${project.conflicts.length === 1 ? "Two agents reach" : `${project.conflicts.length} times, two agents reach`} for the same file. Each has been told who the other is.`)) : null,
    h("section", null,
      h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, `Working in ${project.name}`),
        h("p", null, `${project.peers.length} ${project.peers.length === 1 ? "agent" : "agents"}, ${claims} ${claims === 1 ? "claim" : "claims"}. A claim says "I am changing these files"; it lasts while the agent works and ends with it.`))),
      project.peers.length ? h("div", { class: "table-box" }, project.peers.map((peer) => peerRow(peer, project))) : h("div", { class: "note" }, "Nobody right now.")),
    h("section", null,
      h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Messages"), h("p", null, "What the agents told each other, and what Switchyard told them when two reached for the same file."))),
      project.messages.length ? h("div", { class: "table-box coord-msgs" }, [...project.messages].reverse().map(messageRow)) : h("div", { class: "note" }, "None yet.")));
}

// ---------------- Settings: Agent coordination ----------------

const HOOK_TOOL = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
const HOOK_STATE = { installed: ["ok", "checkCircle", "Installed"], outdated: ["warn", "alert", "Out of date"], missing: ["idle", "slashCircle", "Not installed"], unreadable: ["bad", "xCircle", "Cannot read the file"] };

/** The settings section: what an agent's hook does on a clash (saved with the rest), and the hooks per tool (at once). */
function coordSettingsSection(config, dirty) {
  const tools = h("div", { class: "table-box" }, h("div", { class: "set-row" }, h("span", { class: "spinner" })));
  const draw = (data) => fill(tools, data.tools.map((tool) => {
    const [tone, glyph, label] = HOOK_STATE[tool.state] ?? HOOK_STATE.missing;
    const name = HOOK_TOOL[tool.tool] ?? tool.tool;
    const change = (action) => confirmAction(action === "install" ? `Add Switchyard's hooks to ${name}?` : `Remove Switchyard's hooks from ${name}?`,
      `${action === "install" ? "Switchyard adds its entries to" : "Switchyard takes only its own entries out of"} ${tool.file}. Everything else in the file stays as it is, and a dated copy of the file is kept beside it.${action === "install" && tool.tool === "codex" ? " Then start Codex, type /hooks and trust them." : ""}`,
      action === "install" ? "Install" : "Remove",
      () => attempt(() => bridge.post("/coord/setup", { action, tool: tool.tool }), action === "install" ? `${name} will tell Switchyard what it edits` : `Removed from ${name}`).then((next) => next && next.tools && draw(next)));
    return h("div", { class: "set-row version-row" },
      h("div", { class: "text" },
        h("h2", { class: "row" }, agentMark(tool.tool), name, h("span", { class: `status ${tone}` }, icon(glyph, 14), label)),
        h("p", { class: "mono truncate", title: tool.file }, tool.file),
        tool.note ? h("p", null, tool.note) : null),
      h("div", { class: "row" },
        tool.found ? h("button", { class: "small quiet", onclick: () => change("remove") }, "Remove") : null,
        tool.state !== "installed" && tool.state !== "unreadable" ? h("button", { class: "small primary", onclick: () => change("install") }, tool.state === "outdated" ? "Update" : "Install") : null));
  }));
  bridge.get("/coord/setup").then(draw).catch((err) => fill(tools, h("div", { class: "set-row" }, h("p", { class: "status bad" }, `Could not read the hooks: ${err.message ?? err}`))));
  const MODES = [["warn", "Warn the agent"], ["ask", "Ask me"], ["block", "Stop the edit"]];
  return h("section", { id: "set-coord", dataset: { title: "Agent coordination" } },
    h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Agent coordination"),
      h("p", null, "Agents working on the same project see each other, claim the files they change and can message each other. With the hooks installed, agents you start in Zed, a terminal or Cursor take part too: before they edit a file another agent holds, they are told who has it."))),
    h("div", { class: "stack" },
      h("div", { class: "table-box" },
        h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "When an agent reaches for another's file"),
          h("p", null, "The agent is told who has the file either way. Ask me works in Claude Code only; elsewhere it warns. Saved with Save changes.")),
          h("select", { onchange: (event) => { config.coordination_mode = event.target.value; dirty(); } },
            MODES.map(([value, label]) => h("option", { value, selected: (config.coordination_mode ?? "warn") === value }, label))))),
      h("div", { class: "note" }, "The hooks take effect for sessions started after installing. They do not slow an agent down: if Switchyard is not running or slow to answer, the agent goes on as if they were not there."),
      tools));
}

// Versions page: the agents' own software (Claude Code, Codex, the Cursor agent and the ACP
// adapters Switchyard starts them with), what is installed against what is newest, automatic
// updates, and the models each agent offers. The daemon does the work (src/toolchain.ts).
ICONS.versions = ["M8 2.5l5.5 3L8 8.5l-5.5-3z", "M2.5 8l5.5 3 5.5-3", "M2.5 10.5l5.5 3 5.5-3"];

const versions = { data: null, error: null, loading: false, timer: null, busy: new Set(), logOpen: false };

const VERSION_STATE = {
  "up-to-date": ["ok", "checkCircle", "Up to date"],
  "update-available": ["warn", "arrowUp", "Update available"],
  updating: ["idle", null, "Updating"],
  waiting: ["warn", "clock", "Waiting"],
  failed: ["bad", "xCircle", "Update failed"],
  "not-installed": ["idle", "slashCircle", "Not installed"],
  unknown: ["idle", "checkCircle", "Installed"],
};
const METHOD = { native: "native install", npm: "npm global", zed: "Zed", "zed-npx": "Zed (npm)", switchyard: "Switchyard", installer: "Cursor installer" };

function renderVersions() {
  const page = $("page-versions");
  if (!page.childElementCount) {
    fill(page,
      h("header", { class: "page-head" }, h("h1", null, "Versions"), h("span", { class: "faint", id: "versions-checked" }), h("span", { class: "grow" }),
        h("label", { class: "row", title: "Install updates by themselves, when nothing is using the tool" }, h("span", { class: "muted" }, "Update automatically"), h("span", { id: "versions-auto" })),
        h("button", { id: "versions-check", onclick: () => checkVersions() }, icon("refresh", 14), "Check now"),
        h("button", { class: "primary", id: "versions-all", onclick: () => updateTool("all") }, "Update all")),
      h("div", { class: "page-body padded" }, h("div", { class: "narrow", id: "versions-body" })));
  }
  loadVersions();
}

function loadVersions() {
  clearTimeout(versions.timer);
  versions.loading = true;
  bridge.get("/toolchain").then((data) => {
    versions.data = data;
    versions.error = null;
  }).catch((err) => {
    versions.error = String(err.message ?? err);
  }).finally(() => {
    versions.loading = false;
    drawVersions();
    // Follow along while something is happening; otherwise a calm refresh.
    if (state.view !== "versions") return;
    const live = versions.data && (versions.data.checking || versions.data.probing || versions.data.tools.some((t) => t.state === "updating"));
    versions.timer = setTimeout(loadVersions, live ? 1500 : 15000);
  });
}

async function checkVersions() {
  versions.busy.add("check");
  drawVersions();
  try {
    versions.data = await bridge.post("/toolchain/check", {});
  } catch (err) {
    toast(`Could not check: ${err.message ?? err}`, "bad");
  }
  versions.busy.delete("check");
  loadVersions();
}

async function updateTool(tool) {
  versions.busy.add(tool);
  drawVersions();
  try {
    const result = await bridge.post("/toolchain/update", { tool });
    if (result.waiting?.length) toast(result.waiting.length === 1 && !result.started.length ? `Waiting: ${result.waiting[0].reason}. It is tried again every few minutes.` : `${result.started.length} started, ${result.waiting.length} waiting until nothing uses them.`);
    else if (!result.started?.length) toast("Everything is up to date.");
  } catch (err) {
    toast(String(err.message ?? err), "bad");
  }
  versions.busy.delete(tool);
  versions.logOpen = true;
  loadVersions();
}

function rollbackTool(tool) {
  confirmAction(`Go back to ${tool.label} ${tool.rollbackTo}?`,
    tool.kind === "adapter" ? `New tasks start ${tool.rollbackTo} again; running tasks keep the version they started with. ${tool.current} is kept and left out of automatic updates until a newer one comes out.` : `${tool.label} ${tool.rollbackTo} is installed again. ${tool.current} is left out of automatic updates until a newer one comes out.`,
    "Roll back", () => attempt(() => bridge.post("/toolchain/rollback", { tool: tool.id }), "Rolled back").then(loadVersions));
}

const setAuto = (tool, enabled) => attempt(() => bridge.post("/toolchain/auto", { tool, enabled })).then((data) => { if (data) { versions.data = data; drawVersions(); } });

const openNotes = (url) => (TAURI ? copyText(url, "Release notes link copied") : window.open(url, "_blank", "noopener"));

function versionRow(tool, globalAuto) {
  const [tone, glyph, label] = VERSION_STATE[tool.state] ?? VERSION_STATE.unknown;
  const busy = versions.busy.has(tool.id) || tool.state === "updating";
  const active = tool.installed.find((i) => i.active);
  const others = tool.installed.filter((i) => !i.active);
  const numbers = tool.state === "not-installed" ? "Not on this computer"
    : [tool.current ? `In use ${tool.current}` : "Version unknown", tool.latest ? `newest ${tool.latest}` : tool.latestError ? tool.latestError : null].filter(Boolean).join(" · ");
  const action = !tool.canUpdate ? null
    : tool.state === "not-installed" ? h("button", { class: "small", disabled: busy, onclick: () => confirmAction(`Install ${tool.label}?`, `This runs Cursor's official installer: ${tool.command}`, "Install", () => updateTool(tool.id)) }, "Install")
    : ["update-available", "failed", "waiting"].includes(tool.state) || tool.id === "cursor-cli" ? h("button", { class: `small ${tool.state === "update-available" ? "primary" : ""}`, disabled: busy, title: tool.command ? `Runs: ${tool.command}` : null, onclick: () => updateTool(tool.id) }, busy ? h("span", { class: "spinner" }) : null, tool.state === "waiting" ? "Try now" : "Update")
    : null;
  return h("div", { class: "set-row version-row" },
    h("div", { class: "text" },
      h("h2", { class: "row" }, tool.label, h("span", { class: `status ${tone}` }, tool.state === "updating" ? h("span", { class: "spinner" }) : glyph ? icon(glyph, 14) : null, label)),
      h("p", { class: "num" }, numbers),
      active ? h("p", { class: "mono truncate", title: active.path }, `${METHOD[active.method] ?? active.method} · ${active.path}`) : null,
      tool.detail ? h("p", { class: tool.state === "failed" ? "status bad" : tool.state === "waiting" ? "status warn" : "" }, tool.detail) : null,
      active?.note && active.note !== tool.detail ? h("p", null, active.note) : null,
      others.length ? h("p", { class: "faint" }, `Also here: ${others.slice(0, 4).map((i) => `${i.version ?? "?"} (${METHOD[i.method] ?? i.method})`).join(", ")}${others.length > 4 ? ` and ${others.length - 4} more` : ""}`) : null),
    // Fixed slots, so the same control sits in the same place on every row.
    h("div", { class: "version-actions" },
      tool.canUpdate && tool.state !== "not-installed" && tool.id !== "cursor-cli"
        ? h("label", { class: "row version-auto", title: globalAuto ? "Update this one automatically" : "Automatic updates are off for everything" }, h("span", { class: "note" }, "Auto"),
          h("span", { class: "switch" }, h("input", { type: "checkbox", role: "switch", checked: tool.auto, disabled: !globalAuto, "aria-label": `Update ${tool.label} automatically`, onchange: (event) => setAuto(tool.id, event.target.checked) }), h("i")))
        : h("span"),
      tool.notes ? iconButton("open", "Release notes", () => openNotes(tool.notes)) : h("span"),
      tool.rollbackTo ? h("button", { class: "small quiet", disabled: busy, title: `Go back to ${tool.rollbackTo}`, onclick: () => rollbackTool(tool) }, "Roll back") : h("span"),
      action ?? h("span")));
}

function modelsSection(models) {
  const probing = versions.data?.probing;
  return h("section", null,
    h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Models"),
        h("p", null, "What each agent offers, asked of its adapter without sending a prompt. Checked daily and after every adapter update; these are the models offered for new tasks.")),
      h("button", { class: "small", disabled: probing, onclick: () => attempt(() => bridge.post("/toolchain/models", {})).then(() => setTimeout(loadVersions, 300)) }, probing ? h("span", { class: "spinner" }) : icon("refresh", 14), probing ? "Asking…" : "Ask again")),
    h("div", { class: "table-box" }, models.map((agent) =>
      h("div", { class: "set-row" }, h("div", { class: "text" },
        h("h2", { class: "row" }, agentMark(agent.agent), agent.label, agent.adapter ? h("span", { class: "note" }, agent.adapter) : null),
        agent.models.length ? h("div", { class: "model-list" }, agent.models.map((model) =>
          h("span", { class: `model-chip${model.value === agent.current ? " is-current" : ""}`, title: [model.value, model.description].filter(Boolean).join("\n") }, model.name, model.isNew ? h("b", null, "New") : null)))
          : h("p", null, agent.error ? "" : agent.probedAt ? "It reported no models." : "Not asked yet."),
        agent.error ? h("p", { class: "status bad" }, `Last attempt failed: ${agent.error}`) : null,
        agent.probedAt ? h("p", { class: "faint" }, `Asked ${formatAgo(agent.probedAt)}${agent.current ? ` · default ${agent.current}` : ""}`) : null)))));
}

function logSection(log) {
  const entries = log.slice(-60).reverse();
  return h("section", null,
    h("div", { class: "section-head" }, h("div", { class: "grow" }, h("h2", null, "Update log"), h("p", null, "Every check, update and rollback, with what the installers printed.")),
      h("button", { class: "small quiet", "aria-expanded": versions.logOpen, onclick: () => { versions.logOpen = !versions.logOpen; drawVersions(); } }, versions.logOpen ? "Hide" : `Show (${log.length})`)),
    versions.logOpen ? (entries.length ? h("div", { class: "table-box version-log selectable" }, entries.map((entry) =>
      h("div", { class: `version-log-line is-${entry.level}` }, h("span", { class: "faint num" }, formatClock(entry.at)), h("span", { class: "faint" }, entry.tool), h("span", { class: entry.level === "out" ? "mono" : "" }, entry.text))))
      : h("div", { class: "note" }, "Nothing yet.")) : null);
}

function drawVersions() {
  const body = $("versions-body");
  if (!body) return;
  const data = versions.data;
  if (versions.error && !data) return fill(body, listState("error", "Could not read the versions", versions.error, { label: "Try again", icon: "refresh", run: () => loadVersions() }));
  if (!data || (!data.tools.length && data.checking)) return fill(body, listState("loading", "", "Looking at what is installed and what is newest."));
  const outdated = data.tools.filter((t) => t.canUpdate && t.installed.length && ["update-available", "failed", "waiting"].includes(t.state)).length;
  $("versions-checked").textContent = data.checking || versions.busy.has("check") ? "checking…" : data.checkedAt ? `checked ${formatAgo(data.checkedAt)}` : "";
  fill($("versions-auto"), h("span", { class: "switch" }, h("input", { type: "checkbox", role: "switch", checked: data.auto, "aria-label": "Update automatically", onchange: (event) => setAuto("all", event.target.checked) }), h("i")));
  $("versions-check").disabled = data.checking || versions.busy.has("check");
  const all = $("versions-all");
  all.disabled = !outdated || versions.busy.has("all");
  all.textContent = outdated ? `Update all (${outdated})` : "Update all";

  const clis = data.tools.filter((t) => t.kind === "cli");
  const adapters = data.tools.filter((t) => t.kind === "adapter");
  fill(body,
    versions.error ? staleNote(null, () => loadVersions()) : null,
    h("section", null,
      h("div", { class: "section-head" }, h("div", null, h("h2", null, "Adapters"),
        h("p", null, "What Switchyard starts each task with. Updates install beside the copy in use, so tasks already running keep theirs; new tasks take the newest. Zed's copies stay as the fallback."))),
      h("div", { class: "table-box" }, adapters.map((tool) => versionRow(tool, data.auto)))),
    h("section", null,
      h("div", { class: "section-head" }, h("div", null, h("h2", null, "Command-line tools"),
        h("p", null, `The agents as you run them yourself. One is updated only when nothing is running from it, since Windows cannot replace a program that is in use; until then it waits and is tried again. ${data.auto ? `Checked every ${data.checkHours} hours.` : "Automatic updates are off."}`))),
      h("div", { class: "table-box" }, clis.map((tool) => versionRow(tool, data.auto)))),
    modelsSection(data.models ?? []),
    logSection(data.log ?? []));
}

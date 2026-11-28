// Feature panels of the main window that sit on top of the core views in app.js:
// scheduling, checks, the review loop, comparing agents, commits, screenshots,
// usage by project, project profiles and the phone link.

// ---------------- task banners (scheduled, loop, check) ----------------

const LOOP_RUNNING = ["building", "reviewing", "fixing"];

function scheduledNode(task) {
  if (task.status !== "scheduled") return null;
  return h("div", { class: "isolated" },
    h("div", null,
      h("div", { class: "what" }, task.scheduledReason ?? "Scheduled"),
      h("p", null, `Starts by itself ${task.runAt ? `around ${formatClock(task.runAt)} (in ${formatSpan(task.runAt - Date.now())})` : "later"}.`)),
    h("div", { class: "row" },
      h("button", { class: "primary", onclick: () => attempt(() => bridge.post(`/tasks/${task.id}/start`), "Starting now") }, icon("play", 14), "Start now"),
      h("button", { class: "danger", onclick: () => attempt(() => bridge.post(`/tasks/${task.id}/cancel`), "Task cancelled") }, "Cancel")));
}

function loopNode(task) {
  const loop = task.pipeline;
  if (!loop) return null;
  const running = LOOP_RUNNING.includes(loop.state);
  const title = { building: "building", reviewing: "in review", fixing: "fixing", ready: "ready", exhausted: "out of rounds", stopped: "stopped" }[loop.state];
  const tone = loop.state === "ready" ? "ok" : loop.state === "exhausted" ? "warn" : loop.state === "stopped" ? "idle" : "";
  return h("div", { class: "isolated" },
    h("div", { class: "row" },
      h("span", { class: `status ${tone}` }, running ? h("span", { class: "spinner" }) : icon(loop.state === "ready" ? "checkCircle" : loop.state === "exhausted" ? "alert" : "slashCircle")),
      h("div", { class: "grow" },
        h("div", { class: "what" }, `Review loop with ${agentName(loop.reviewer)}: ${title}`),
        h("p", null, `${loop.round ? `Round ${loop.round} of ${loop.maxRounds} of fixes. ` : ""}${loop.note ?? ""}`)),
      loop.reviewId ? h("button", { class: "small", onclick: () => select(loop.reviewId) }, "Open review") : null,
      running ? h("button", { class: "small danger", onclick: () => attempt(() => bridge.post(`/tasks/${task.id}/stop-loop`), "Loop stopped") }, "Stop loop") : null));
}

function checkNode(task) {
  const check = task.check;
  if (!check) return null;
  const tone = check.status === "passed" ? "ok" : check.status === "failed" ? "bad" : "";
  return h("div", { class: "check-line" },
    h("span", { class: `status ${tone}` }, check.status === "running" ? h("span", { class: "spinner" }) : icon(check.status === "passed" ? "checkCircle" : "xCircle")),
    h("span", { class: "grow truncate" }, check.status === "running" ? "Running the check: " : check.status === "passed" ? "Check passed: " : "Check failed: ", h("span", { class: "mono" }, check.command)),
    check.durationMs ? h("span", { class: "faint num" }, formatDuration(check.durationMs)) : null,
    check.output ? h("button", { class: "small quiet", onclick: () => openOutput(`Check ${check.status}`, check.command, check.output) }, "Output") : null);
}

function openOutput(title, subtitle, text) {
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, title), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("div", { class: "mono muted selectable" }, subtitle),
      h("pre", { class: "output selectable" }, text)),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: () => copyText(text, "Output copied") }, icon("copy", 14), "Copy"), h("button", { class: "primary", onclick: close }, "Close")),
  ]);
}

/** Everything that sits between a task's numbers and its tabs. */
function taskBanners(task) {
  return [scheduledNode(task), loopNode(task), checkNode(task)].filter(Boolean);
}

const bannerKey = (task) => JSON.stringify([task.status, task.runAt, task.scheduledReason, task.pipeline, task.check?.status, task.check?.durationMs, Math.floor(Date.now() / 60000)]);

// ---------------- screenshots ----------------

const shotCache = new Map();

function previewNodes(task) {
  const view = (which, label) => {
    if (!task.shots?.[which]) return null;
    const key = `${task.id}:${which}:${task.turns}`;
    const img = h("img", { alt: `${label} the task`, class: "shot" });
    if (shotCache.has(key)) img.src = shotCache.get(key);
    else bridge.get(`/tasks/${task.id}/shot?which=${which}`).then((result) => { shotCache.set(key, result.dataUrl); img.src = result.dataUrl; }).catch(() => img.replaceWith(h("div", { class: "note" }, "The screenshot could not be loaded.")));
    return h("div", { class: "shot-box" }, h("div", { class: "muted" }, label), img);
  };
  const nodes = [view("before", "Before"), view("after", "After")].filter(Boolean);
  return nodes.length ? nodes : h("div", { class: "empty", style: { padding: "30px 10px" } }, h("p", null, "No screenshots for this task."));
}

// ---------------- commit ----------------

async function openCommit(task) {
  const info = await attempt(() => bridge.get(`/tasks/${task.id}/commit`));
  if (!info?.root) return;
  if (!info.files.length) return toast("None of this task's files differ from the last commit.", "error");
  const form = { branch: "current", push: false, pr: false };
  const message = h("textarea", { rows: 4, class: "mono", placeholder: "Commit message", "aria-label": "Commit message", value: task.title });
  const branchInput = h("input", { value: info.suggestedBranch, spellcheck: false, "aria-label": "New branch name" });
  const write = h("button", { class: "small", onclick: async () => {
    write.disabled = true;
    fill(write, h("span", { class: "spinner" }), "Writing…");
    const result = await attempt(() => bridge.post(`/tasks/${task.id}/commit-message`));
    if (result?.message) message.value = result.message;
    write.disabled = false;
    fill(write, icon("spark", 14), "Write it for me");
  } }, icon("spark", 14), "Write it for me");
  const options = h("div", { class: "stack", style: { gap: "10px" } });
  const draw = () => {
    if (form.branch === "current") form.pr = false;
    if (form.pr) form.push = true;
    fill(options,
      h("div", { class: "choice" },
        h("button", { class: form.branch === "current" ? "on" : "", "aria-pressed": form.branch === "current", onclick: () => { form.branch = "current"; draw(); } }, `Commit to ${info.branch}`),
        h("button", { class: form.branch === "new" ? "on" : "", "aria-pressed": form.branch === "new", onclick: () => { form.branch = "new"; draw(); } }, "Commit to a new branch")),
      form.branch === "new" ? branchInput : null,
      info.remote ? h("label", { class: "check-row" }, toggle(form.push, (value) => { form.push = value; if (!value) form.pr = false; draw(); }, "Push"), h("span", { class: "text" }, h("b", null, `Push to ${info.remote}`))) : h("div", { class: "help" }, "This repository has no remote, so the commit stays local."),
      info.remote && info.gh && form.branch === "new" ? h("label", { class: "check-row" }, toggle(form.pr, (value) => { form.pr = value; draw(); }, "Open a pull request"), h("span", { class: "text" }, h("b", null, "Open a pull request"), h("div", { class: "help" }, "Uses the GitHub CLI. The first line of the message becomes the title."))) : null);
  };
  draw();
  let busy = false;
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Commit this task's work"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("div", { class: "field" }, h("div", { class: "row" }, h("span", { class: "label grow" }, "Message"), write), message),
      h("div", { class: "field" }, h("span", { class: "label" }, `${info.files.length} ${info.files.length === 1 ? "file" : "files"} in ${baseName(info.root)}`),
        h("div", { class: "file-list selectable", style: { maxHeight: "110px", overflow: "auto" } }, info.files.map((file) => h("div", null, file))),
        h("span", { class: "help" }, "Only these files are committed. Other changes in the folder are left as they are.")),
      options),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", onclick: async () => {
        if (busy) return;
        busy = true;
        const result = await attempt(() => bridge.post(`/tasks/${task.id}/commit`, {
          message: message.value, newBranch: form.branch === "new" ? branchInput.value.trim() : undefined, push: form.push, pullRequest: form.pr,
        }));
        busy = false;
        if (!result?.committed) return;
        close();
        const done = result.committed;
        toast(done.pullRequest ? "Committed, pushed and pull request opened" : done.pushed ? `Committed ${done.sha} and pushed` : `Committed ${done.sha} on ${done.branch}`);
        void refreshDetail();
      } }, form.pr ? "Commit and open PR" : "Commit")),
  ], "medium");
  message.focus();
  message.select();
}

// ---------------- compare ----------------

function openCompare(task) {
  const rivals = state.tasks.filter((t) => t.compareId && t.compareId === task.compareId).sort((a, b) => a.createdAt - b.createdAt);
  if (rivals.length < 2) return toast("The other task of this comparison is no longer in the list.", "error");
  const columns = h("div", { class: "compare" });
  const load = async () => {
    const full = await Promise.all(rivals.map((t) => bridge.get(`/tasks/${t.id}`).catch(() => null)));
    fill(columns, full.filter(Boolean).map((t) => {
      const copy = t.worktree;
      const others = full.filter((o) => o && o.id !== t.id && o.worktree?.state === "active");
      return h("div", { class: "compare-col" },
        h("div", { class: "row" }, agentLabel(t.agent, 18), h("span", { class: "mono muted truncate grow" }, taskModel(t) ?? ""), statusIcon(t.status)),
        h("div", { class: "insp-stats", style: { padding: 0 } },
          h("div", null, h("b", { class: "num" }, taskElapsed(t)), "Time"),
          h("div", null, h("b", { class: "num" }, copy?.filesChanged ?? t.filesChanged.length), "Files"),
          h("div", null, h("b", { class: "num" }, t.usage?.totalTokens ? formatTokens(t.usage.totalTokens) : "–"), "Tokens"),
          t.check ? h("div", null, h("b", { class: t.check.status === "passed" ? "status ok" : "status bad" }, t.check.status === "passed" ? "Passed" : t.check.status === "failed" ? "Failed" : "…"), "Check") : null),
        h("div", { class: "muted" }, copy?.summary ?? ""),
        isActive(t) ? h("div", { class: "note" }, activityLabel(t))
          : copy?.state === "active" ? h("div", { class: "row" },
              h("button", { class: "primary", disabled: copy.filesChanged === 0, onclick: () => confirmAction(`Use ${agentName(t.agent)}'s version?`, `Its changes are applied to ${baseName(copy.repo)} as uncommitted edits, and the other ${others.length === 1 ? "version is" : "versions are"} discarded.`, "Apply this one", async () => {
                if (!(await attempt(() => bridge.post(`/tasks/${t.id}/apply`), `Applied ${agentName(t.agent)}'s version`))) return;
                for (const other of others) await attempt(() => bridge.post(`/tasks/${other.id}/discard`));
                dialog.close();
                select(t.id);
              }) }, "Apply this one"),
              h("button", { class: "quiet", onclick: () => { dialog.close(); select(t.id); } }, "Open task"))
          : h("div", { class: "note" }, copy ? `This version was ${copy.state}.` : ""),
        h("div", { class: "compare-body" },
          t.changes?.length ? t.changes.map((change) => changeView(change, t.cwd, false)) : h("div", { class: "note" }, "No file edits reported."),
          t.output ? [h("div", { class: "section-title" }, "Report"), h("div", { class: "selectable" }, markdown(t.output))] : null));
    }));
  };
  const dialog = openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Compare agents"), iconButton("refresh", "Refresh", load), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" }, h("p", { class: "muted selectable" }, rivals[0].title), columns),
  ], "wide");
  fill(columns, h("div", { class: "note" }, "Loading…"));
  void load();
}

// ---------------- usage by project ----------------

let insights = null;
let insightsAt = 0;

function loadInsights(force) {
  if (!force && Date.now() - insightsAt < 60_000) return;
  insightsAt = Date.now();
  bridge.get("/insights").then((result) => {
    insights = result;
    usageSignature = "";
    renderUsage(true);
    // A first scan takes a few seconds; look again shortly so the page fills in by itself.
    if (result.scanning || !result.scannedAt) setTimeout(() => loadInsights(true), 4000);
  }).catch(() => {});
}

function insightsSection() {
  loadInsights(false);
  const head = h("div", { class: "section-head" },
    h("div", { class: "grow" }, h("h2", null, "Where it went"),
      h("p", null, "The last 7 days, read from Claude Code's and Codex's own session logs on this computer. Counts every session, not only tasks started here. Cache reads are left out, since they weigh far less against a limit.")),
    insights?.scannedAt ? h("span", { class: "faint" }, insights.scanning ? "Updating…" : `Updated ${formatAgo(insights.scannedAt)}`) : null);
  if (!insights?.scannedAt) return h("section", null, head, h("div", { class: "skeleton", style: { padding: 0 } }, [80, 60, 70].map((w) => h("i", { style: { width: `${w}%` } }))));

  const total = (count) => count.fresh;
  const dayMax = Math.max(1, ...insights.days.map((d) => total(d.claude) + total(d.codex)));
  const days = h("div", { class: "days" }, insights.days.map((day) => {
    const date = new Date(`${day.date}T12:00:00`);
    const sum = total(day.claude) + total(day.codex);
    return h("div", { class: "day", title: `${date.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}\nClaude ${formatTokens(total(day.claude)) || 0} · Codex ${formatTokens(total(day.codex)) || 0}` },
      h("div", { class: "day-bar" },
        h("i", { class: "codex", style: { height: `${(total(day.codex) / dayMax) * 100}%` } }),
        h("i", { class: "claude", style: { height: `${(total(day.claude) / dayMax) * 100}%` } })),
      h("div", { class: "num" }, sum ? formatTokens(sum) : "–"),
      h("div", { class: "faint" }, date.toLocaleDateString([], { weekday: "short" })));
  }));

  const projects = insights.projects.filter((p) => total(p.claude) + total(p.codex) > 0).slice(0, 12);
  const projectMax = Math.max(1, ...projects.map((p) => total(p.claude) + total(p.codex)));
  const all = insights.projects.reduce((n, p) => n + total(p.claude) + total(p.codex), 0) || 1;
  return h("section", null, head,
    h("div", { class: "table-box", style: { padding: "16px 16px 12px" } },
      h("div", { class: "legend", style: { marginBottom: "10px" } }, h("span", null, h("i", { class: "sw claude" }), "Claude"), h("span", null, h("i", { class: "sw codex" }), "Codex"), h("span", { class: "grow" }), h("span", null, "Tokens per day")),
      days),
    h("div", { class: "table-box", style: { marginTop: "14px" } }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, "Project"), h("th", { style: { width: "34%" } }, "Share"), h("th", { class: "r" }, "Claude"), h("th", { class: "r" }, "Codex"), h("th", { class: "r" }, "Turns"), h("th", { class: "r" }, "Last active"))),
      h("tbody", null, projects.map((p) => {
        const sum = total(p.claude) + total(p.codex);
        return h("tr", { title: p.path },
          h("td", null, h("span", { class: "truncate", style: { display: "block", maxWidth: "220px" } }, p.name)),
          h("td", null, h("div", { class: "row" }, h("div", { class: "share" },
            h("i", { class: "claude", style: { width: `${(total(p.claude) / projectMax) * 100}%` } }),
            h("i", { class: "codex", style: { width: `${(total(p.codex) / projectMax) * 100}%` } })), h("span", { class: "num faint", style: { width: "34px", textAlign: "right" } }, `${Math.round((sum / all) * 100)}%`))),
          h("td", { class: "r num" }, formatTokens(total(p.claude)) || "–"),
          h("td", { class: "r num" }, formatTokens(total(p.codex)) || "–"),
          h("td", { class: "r num" }, (p.claude.turns + p.codex.turns).toLocaleString()),
          h("td", { class: "r num" }, new Date(`${p.lastActive}T12:00:00`).toLocaleDateString([], { weekday: "short", day: "numeric" })));
      })))));
}

// ---------------- budget mode ----------------

function budgetToggle() {
  const protect = state.budgetProtect ? agentName(state.budgetProtect) : "one agent";
  return h("label", { class: "side-budget", title: `Sends work to other agents where possible to save ${protect}'s limit. Details are in Settings.` },
    h("span", { class: "grow" }, "Budget mode"),
    toggle(Boolean(state.budget), async (value) => {
      const result = await attempt(() => bridge.post("/budget", { enabled: value }), value ? "Budget mode on" : "Budget mode off");
      if (result) state.budget = result.enabled;
      sidebarSignature = "";
      renderSidebar();
    }, "Budget mode"));
}

// ---------------- settings: projects, routing extras, phone ----------------

function projectBlocks(projects, config, dirty, redraw) {
  const agents = Object.entries(config.agents);
  return [
    projects.map((project, index) => {
      const field = (label, control, help) => h("label", { class: "field" }, h("span", { class: "label" }, label), control, help ? h("span", { class: "help" }, help) : null);
      const bind = (key) => ({ value: project[key] ?? "", spellcheck: false, oninput: (event) => { project[key] = event.target.value; dirty(); } });
      return h("div", { class: "set-agent" },
        h("div", { class: "set-agent-head" },
          icon("folder"), h("input", { ...bind("name"), "aria-label": "Project name", style: { maxWidth: "220px", fontWeight: 600 } }),
          h("span", { class: "mono muted truncate grow", title: project.path }, project.path),
          iconButton("x", "Remove this project", () => { projects.splice(index, 1); dirty(); redraw(); })),
        h("div", { class: "set-agent-body" },
          h("label", { class: "field", style: { gridColumn: "1 / -1" } }, h("span", { class: "label" }, "Notes for agents"),
            h("textarea", { rows: 4, ...bind("notes"), placeholder: "What every agent working here should know: conventions, how to run things, where credentials and servers are documented, what not to touch." }),
            h("span", { class: "help" }, "Added to the brief of every task in this project.")),
          field("Check command", h("input", { ...bind("check"), class: "mono", placeholder: "npm test" }), "Runs after each task, in the task's folder. Exit code 0 means it passes."),
          field("Preview for screenshots", h("input", { ...bind("preview"), placeholder: "http://localhost:3000 or index.html" }), "Captured before and after UI, frontend and design tasks."),
          field("Default agent", h("select", { onchange: (event) => { project.agent = event.target.value; dirty(); } },
            h("option", { value: "" }, "Route as usual"), agents.map(([id, a]) => h("option", { value: id, selected: project.agent === id }, a.label)))),
          h("label", { class: "check-row", style: { alignSelf: "end", paddingBottom: "6px" } }, toggle(project.isolate === true, (value) => { project.isolate = value; dirty(); }, "Isolate by default"),
            h("span", { class: "text" }, h("b", null, "Use isolated copies by default")))));
    }),
    h("div", null, h("button", { onclick: async () => {
      const picked = await bridge.pickFolder("");
      if (!picked) return;
      if (projects.some((p) => p.path.toLowerCase() === picked.toLowerCase())) return toast("That folder already has a profile.", "error");
      projects.push({ path: picked, name: baseName(picked), notes: "", check: "", agent: "", isolate: false, preview: "" });
      dirty();
      redraw();
    } }, icon("plus"), "Add a project")),
  ];
}

function routingExtras(config, dirty) {
  const agents = Object.entries(config.agents);
  const budget = config.budget;
  return [
    h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Wait for a limit to reset"), h("p", null, "A task for an agent with no quota left is held and starts by itself after the reset, instead of failing.")),
      toggle(config.wait_for_reset !== false, (value) => { config.wait_for_reset = value; dirty(); }, "Wait for a limit to reset")),
    h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Budget mode"), h("p", null, "Saves one agent's limit: work is routed to the others unless it is one of the kinds kept for that agent. Naming an agent yourself always wins.")),
      toggle(budget.enabled === true, (value) => { budget.enabled = value; dirty(); }, "Budget mode")),
    h("div", { class: "set-row", style: { alignItems: "flex-start" } },
      h("div", { class: "set-agent-body", style: { padding: 0, border: "none", flex: 1 } },
        h("label", { class: "field" }, h("span", { class: "label" }, "Agent to save"),
          h("select", { onchange: (event) => { budget.protect = event.target.value; dirty(); } }, agents.map(([id, a]) => h("option", { value: id, selected: budget.protect === id }, a.label)))),
        h("label", { class: "field" }, h("span", { class: "label" }, "Effort while saving"),
          h("select", { onchange: (event) => { budget.effort = event.target.value; dirty(); } }, [["", "Unchanged"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]].map(([value, label]) => h("option", { value, selected: (budget.effort ?? "") === value }, label)))),
        h("div", { class: "field", style: { gridColumn: "1 / -1" } }, h("span", { class: "label" }, "Kinds it still receives"), tagInput(budget.keep_kinds, dirty, "Add a kind of work", "Kinds kept for the saved agent")))),
    h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Helper agent"), h("p", null, "Does small jobs such as writing a commit message.")),
      h("select", { onchange: (event) => { config.utility_agent = event.target.value; dirty(); } }, agents.map(([id, a]) => h("option", { value: id, selected: config.utility_agent === id }, a.label)))),
  ];
}

function phoneSection(config, doctor, dirty) {
  const remote = doctor?.remote ?? {};
  return h("section", null,
    h("div", { class: "section-head" }, h("div", null, h("h2", null, "Phone"), h("p", null, "Follow tasks away from the desk. The page is served on this computer's Tailscale address only, and it can watch tasks, answer permission requests and stop a task. It cannot start tasks or change settings."))),
    h("div", { class: "table-box" },
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Phone page"),
          h("p", null, !remote.tailscale ? "Tailscale is not connected on this computer." : config.remote.enabled ? (remote.url ? "On. Open this address on a phone that is on your tailnet:" : remote.reason ?? "Save to turn it on.") : "Off."),
          config.remote.enabled && remote.url ? h("div", { class: "row", style: { marginTop: "8px" } }, h("span", { class: "mono selectable truncate", style: { maxWidth: "440px" } }, remote.url), h("button", { class: "small", onclick: () => copyText(remote.url, "Address copied") }, icon("copy", 14), "Copy")) : null),
        toggle(config.remote.enabled === true, (value) => { config.remote.enabled = value; dirty(); }, "Phone page")),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Push notifications"),
          h("p", null, "The address of an ntfy topic, on your own server or on ntfy.sh. Switchyard posts there when a task finishes, fails or needs approval; task titles are part of the message, so use a topic only you know."),
          h("div", { class: "row", style: { marginTop: "8px" } },
            h("input", { value: config.notify_url ?? "", placeholder: "https://ntfy.example.com/my-topic", spellcheck: false, "aria-label": "Notification address", oninput: (event) => { config.notify_url = event.target.value.trim(); dirty(); } }),
            h("button", { class: "small", disabled: !config.notify_url, title: "Save first, then send a test", onclick: () => attempt(() => bridge.post("/notify-test"), "Test sent") }, "Send test"))))));
}

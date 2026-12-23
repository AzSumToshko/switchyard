// Session history, schedules, plans and agent performance.

// ---------------- history ----------------

const sessionsView = { query: "", project: "", delegated: false, result: null, timer: 0, error: "" };

function loadHistory() {
  const params = new URLSearchParams({ q: sessionsView.query });
  if (sessionsView.project) params.set("project", sessionsView.project);
  if (sessionsView.delegated) params.set("delegated", "1");
  bridge.get(`/sessions?${params}`).then((result) => {
    sessionsView.result = result;
    sessionsView.readAt = Date.now();
    sessionsView.error = "";
    drawHistory();
    // The first scan of a month of logs takes a little while; fill in when it lands.
    if (result.scanning && !result.sessions.length && state.view === "history") setTimeout(loadHistory, 3000);
  }).catch((err) => {
    sessionsView.error = String(err.message ?? err);
    drawHistory();
  });
}

function renderHistory() {
  const page = $("page-history");
  if (!page.childElementCount) {
    const search = h("input", { type: "search", placeholder: "Search what you asked", "aria-label": "Search sessions", spellcheck: false, autocomplete: "off", oninput: (event) => {
      sessionsView.query = event.target.value;
      clearTimeout(sessionsView.timer);
      sessionsView.timer = setTimeout(loadHistory, 180);
    } });
    fill(page,
      h("header", { class: "page-head" }, h("h1", null, "History"), h("span", { class: "faint", id: "history-count" }), h("span", { class: "grow" }),
        h("label", { class: "row muted head-check", title: "Sessions Switchyard started are in the task list, so they are hidden here by default." },
          toggle(false, (value) => { sessionsView.delegated = value; loadHistory(); }, "Include delegated sessions"), "Include delegated"),
        h("select", { id: "history-project", class: "project-filter", "aria-label": "Project", onchange: (event) => { sessionsView.project = event.target.value; loadHistory(); } }),
        h("div", { class: "search wide" }, icon("search"), search)),
      h("div", { class: "hist-row hist-head", id: "history-head", hidden: true },
        h("span", { class: "hist-mark" }), h("span", { class: "grow" }, "Asked"), h("span", { class: "hist-meta c-project" }, "Project"),
        h("span", { class: "hist-meta c-num" }, "Prompts"), h("span", { class: "hist-meta c-num" }, "Tokens"), h("span", { class: "hist-meta c-when" }, "Last active")),
      h("div", { class: "page-body", id: "history-list" }));
    arrowList($("history-list"), ".hist-row[role=button]");
    // Down from the search box goes into the results.
    search.addEventListener("keydown", (event) => { if (event.key === "ArrowDown") { event.preventDefault(); $("history-list").querySelector(".hist-row[role=button]")?.focus(); } });
    setTimeout(() => search.focus(), 50);
  }
  loadHistory();
}

function drawHistory() {
  const list = $("history-list");
  const result = sessionsView.result;
  if (!list) return;
  $("history-head").hidden = !result?.sessions.length;
  if (sessionsView.error && !result) return fill(list, listState("error", "The history could not be read", sessionsView.error, { label: "Try again", icon: "refresh", run: loadHistory }));
  if (!result) return fill(list, listState("loading", "", "Reading your session logs…"));
  const select = $("history-project");
  const signature = result.projects.join("|");
  if (select.dataset.projects !== signature) {
    select.dataset.projects = signature;
    fill(select, h("option", { value: "" }, "All projects"), result.projects.map((name) => h("option", { value: name, selected: name === sessionsView.project }, name)));
  }
  $("history-count").textContent = result.sessions.length ? `${result.sessions.length}${result.sessions.length >= 100 ? "+" : ""} sessions` : "";
  const old = sessionsView.error ? staleNote(sessionsView.readAt, loadHistory) : null;
  const warnings = [old, ...(result.warnings ?? []).map((text) => h("div", { class: "suggestion in-page" }, h("span", { class: "status warn" }, icon("alert")), h("div", { class: "grow" }, h("p", null, text))))];
  if (!result.sessions.length) {
    return fill(list, warnings, h("div", { class: "empty" },
      h("h2", null, result.scanning ? "Reading your session logs" : sessionsView.query ? "No session matches" : "No sessions yet"),
      h("p", null, result.scanning ? "The first read of a month of logs takes a moment." : sessionsView.query ? "Every word has to appear in a session's prompts or project name." : "Sessions with Claude Code and Codex from the last 30 days appear here, wherever you started them.")));
  }
  fill(list, warnings, result.sessions.map((session) =>
    h("div", { class: "hist-row", role: "button", tabindex: 0, onclick: () => openSession(session.id) },
      h("span", { class: "hist-mark" }, agentMark(session.provider)),
      h("div", { class: "grow" },
        h("div", { class: "truncate" }, session.title),
        session.match ? h("div", { class: "hist-match truncate" }, session.match) : null),
      h("span", { class: "hist-meta c-project truncate", title: session.cwd }, session.project),
      h("span", { class: "hist-meta c-num num" }, session.turns),
      h("span", { class: "hist-meta c-num num" }, formatTokens(session.tokens) || "–"),
      h("span", { class: "hist-meta c-when num", title: new Date(session.lastAt).toLocaleString() }, formatAgo(session.lastAt)))));
}

async function openSession(id) {
  const session = await attempt(() => bridge.get(`/sessions/${encodeURIComponent(id)}`));
  if (!session?.id) return;
  const resume = session.provider === "claude" ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow truncate", id: "dialog-title" }, session.prompts[0]?.text ?? "Session"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("div", { class: "insp-route" }, agentLabel(session.provider), h("span", { class: "sep" }, "·"), h("span", { class: "link mono", title: "Open in Explorer", onclick: () => openFolder(session.cwd) }, session.cwd),
        h("span", { class: "sep" }, "·"), h("span", { class: "num" }, new Date(session.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })),
        session.tokens ? [h("span", { class: "sep" }, "·"), h("span", { class: "num" }, `${formatTokens(session.tokens)} tokens`)] : null),
      h("div", { class: "stack" }, session.prompts.map((prompt) =>
        h("div", { class: "entry-user" }, h("div", { class: "who num" }, formatClock(prompt.t)), h("div", { class: "text selectable max-height-none" }, prompt.text))))),
    h("div", { class: "dialog-foot" },
      h("span", { class: "help grow mono selectable truncate", title: "Run this in the session's folder to continue it" }, resume),
      h("button", { onclick: () => copyText(resumeCommand(session.provider, session.id, session.cwd), "Command copied") }, icon("copy", 14), "Copy resume command"),
      h("button", { onclick: () => { close(); openInTerminal({ provider: session.provider, sessionId: session.id, cwd: session.cwd, title: session.prompts[0]?.text }); } }, icon("terminal", 14), "Open in terminal"),
      h("button", { class: "primary", onclick: () => { close(); setView("tasks"); openNewTask({ prompt: session.prompts.at(-1)?.text ?? "", cwd: session.cwd }); } }, "New task from last prompt")),
  ]);
}

// ---------------- schedules ----------------

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function describeSchedule(s) {
  // Started by an event instead of the clock (src/toolbox/extras/triggers.ts).
  if (s.trigger) return { file: `When a file appears or changes: ${s.trigger.path}`, webhook: "When its web address is called", check: `When a check fails: ${s.trigger.command}`, process: `When ${s.trigger.name} starts`, window: `When a window opens: ${s.trigger.title}` }[s.trigger.type] ?? "When something happens";
  if (s.every === "hours") return `Every ${s.hours === 1 ? "hour" : `${s.hours} hours`}`;
  return `${s.every === "day" ? "Every day" : s.every === "weekdays" ? "Monday to Friday" : `Every ${WEEKDAYS[s.weekday]}`} at ${s.time}`;
}

async function renderSchedules() {
  const page = $("page-schedules");
  let failed = "";
  const schedules = await bridge.get("/schedules").catch((err) => { failed = String(err?.message ?? err); return []; });
  if (failed) {
    return fill(page, h("header", { class: "page-head" }, h("h1", null, "Schedules")),
      h("div", { class: "page-body padded" }, listState("error", "The schedules could not be loaded", failed, { label: "Try again", icon: "refresh", run: () => void renderSchedules() })));
  }
  const save = (next, message) => attempt(() => bridge.post("/schedules", { schedules: next }), message).then((ok) => { if (ok) void renderSchedules(); });
  fill(page,
    h("header", { class: "page-head" }, h("h1", null, "Schedules"), h("span", { class: "grow" }),
      h("button", { class: "primary", onclick: () => openSchedule(null, schedules, save) }, icon("plus"), "New schedule")),
    h("div", { class: "page-body padded" }, h("div", { class: "narrow" },
      schedules.length ? h("section", null,
        h("div", { class: "section-head" }, h("div", null, h("h2", null, "Recurring tasks"), h("p", null, "Each one starts a task at its time while Switchyard is running. A run is skipped if the previous one is still working."))),
        h("div", { class: "table-box" }, schedules.map((schedule) => {
          const lastTask = schedule.lastTaskId ? state.tasks.find((t) => t.id === schedule.lastTaskId) : null;
          return h("div", { class: `set-row${schedule.enabled ? "" : " is-stale"}` },
            toggle(schedule.enabled, (value) => save(schedules.map((s) => (s.id === schedule.id ? { ...s, enabled: value } : s))), `Enable ${schedule.name}`),
            h("div", { class: "text" },
              h("h2", { class: "truncate" }, schedule.name),
              h("p", { class: "truncate" }, `${describeSchedule(schedule)} · ${schedule.agent === "auto" ? "routed automatically" : agentName(schedule.agent)} · ${baseName(schedule.cwd)}`),
              h("p", { class: "num" }, !schedule.enabled ? "Paused" : schedule.trigger ? "Waiting for it to happen" : `Next run ${formatClock(schedule.nextRunAt)} (in ${formatSpan(schedule.nextRunAt - Date.now())})`,
                schedule.lastNote ? ` · ${schedule.lastNote}` : schedule.lastRunAt ? [" · last ran ", lastTask ? h("span", { class: "link", onclick: () => navigate(`task:${lastTask.id}`) }, formatAgo(schedule.lastRunAt)) : formatAgo(schedule.lastRunAt)] : null)),
            h("button", { class: "small", onclick: () => attempt(() => bridge.post(`/schedules/${schedule.id}/run`), "Started").then((task) => { if (task?.id) navigate(`task:${task.id}`); }) }, icon("play", 14), "Run now"),
            h("button", { class: "small", onclick: () => openSchedule(schedule, schedules, save) }, "Edit"),
            iconButton("x", "Delete this schedule", () => confirmAction("Delete this schedule?", `"${schedule.name}" will no longer run. Tasks it already started stay in the list.`, "Delete", () => save(schedules.filter((s) => s.id !== schedule.id), "Schedule deleted"))));
        })))
      : h("div", { class: "empty margin-top-48px" },
          h("h2", null, "No schedules yet"),
          h("p", null, "Have an agent do something on a rhythm: review the day's changes every evening, check dependencies every Monday, or run a cleanup every few hours."),
          h("div", { class: "row" }, h("button", { class: "primary", onclick: () => openSchedule(null, schedules, save) }, icon("plus"), "New schedule"))))));
}

function openSchedule(existing, all, save) {
  const draft = existing ? { ...existing } : { name: "", prompt: "", cwd: store.get("lastCwd", ""), agent: "auto", kind: "", isolate: false, every: "weekdays", time: "18:00", weekday: 1, hours: 6, enabled: true };
  const kinds = [...new Set(state.agents.filter((a) => a.enabled).flatMap((a) => [...a.kinds, ...a.never]))].sort();
  const when = h("div", { class: "row" });
  const bind = (key) => ({ value: draft[key] ?? "", spellcheck: false, oninput: (event) => (draft[key] = event.target.value) });
  const cwd = h("input", { ...bind("cwd"), placeholder: "C:\\path\\to\\project", "aria-label": "Folder" });
  const drawWhen = () => fill(when,
    h("select", { "aria-label": "How often", class: "width-180px", onchange: (event) => { draft.every = event.target.value; drawWhen(); } },
      [["day", "Every day"], ["weekdays", "Monday to Friday"], ["week", "Once a week"], ["hours", "Every few hours"]].map(([value, label]) => h("option", { value, selected: draft.every === value }, label))),
    draft.every === "week" ? h("select", { "aria-label": "Day", class: "width-140px", onchange: (event) => (draft.weekday = Number(event.target.value)) }, WEEKDAYS.map((day, index) => h("option", { value: index, selected: draft.weekday === index }, day))) : null,
    draft.every === "hours"
      ? [h("span", { class: "muted" }, "every"), h("input", { type: "number", min: 1, max: 168, value: draft.hours, class: "width-80px", "aria-label": "Hours", oninput: (event) => (draft.hours = Number(event.target.value)) }), h("span", { class: "muted" }, "hours")]
      : [h("span", { class: "muted" }, "at"), h("input", { type: "time", value: draft.time, class: "width-120px", "aria-label": "Time", oninput: (event) => (draft.time = event.target.value) })]);
  if (draft.trigger) fill(when, h("span", { class: "muted" }, describeSchedule(draft)));
  else drawWhen();
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, existing ? "Edit schedule" : "New schedule"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("label", { class: "field" }, h("span", { class: "label" }, "Name"), h("input", { ...bind("name"), placeholder: "Evening review" })),
      h("label", { class: "field" }, h("span", { class: "label" }, "Task"),
        h("textarea", { rows: 5, ...bind("prompt"), placeholder: "What should be done each time? The agent starts fresh on every run, so say everything it needs." })),
      h("div", { class: "field" }, h("span", { class: "label" }, "When"), when),
      h("div", { class: "field" }, h("span", { class: "label" }, "Folder"),
        h("div", { class: "folder" }, cwd, h("button", { onclick: async () => { const picked = await bridge.pickFolder(cwd.value); if (picked) cwd.value = draft.cwd = picked; } }, icon("folder"), "Browse"))),
      h("div", { class: "dialog-grid" },
        h("label", { class: "field" }, h("span", { class: "label" }, "Agent"),
          h("select", { onchange: (event) => (draft.agent = event.target.value) }, h("option", { value: "auto", selected: draft.agent === "auto" }, "Route automatically"),
            state.agents.filter((a) => a.enabled).map((a) => h("option", { value: a.id, selected: draft.agent === a.id }, a.label)))),
        h("label", { class: "field" }, h("span", { class: "label" }, "Kind of work"),
          h("select", { onchange: (event) => (draft.kind = event.target.value) }, h("option", { value: "" }, "Not specified"), kinds.map((k) => h("option", { value: k, selected: draft.kind === k }, cap(k)))))),
      h("label", { class: "check-row" }, toggle(draft.isolate, (value) => (draft.isolate = value), "Work in an isolated copy"),
        h("span", { class: "text" }, h("b", null, "Work in an isolated copy"), h("div", { class: "help" }, "Right for runs that change files: each result waits for you to apply it. Leave off for runs that only report.")))),
    h("div", { class: "dialog-foot" }, h("span", { class: "grow" }), h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", onclick: async () => {
        const next = existing ? all.map((s) => (s.id === existing.id ? draft : s)) : [...all, draft];
        if (await attempt(() => bridge.post("/schedules", { schedules: next }), existing ? "Schedule saved" : "Schedule added")) {
          close();
          void renderSchedules();
        }
      } }, existing ? "Save" : "Add schedule")),
  ]).overlay.querySelector("input").focus();
}

// ---------------- plans ----------------

const PLAN_STATE = { running: "Running", blocked: "Needs attention", ready: "Ready to apply", stopped: "Stopped", applied: "Applied", discarded: "Discarded" };
const plansSignature = () => JSON.stringify((state.plans ?? []).map((p) => [p.id, p.state, p.note, p.steps.map((s) => [s.state, s.taskId, s.note])]));

/** Plans shown above the task groups: everything unfinished, and applied ones from the last day. */
function visiblePlans() {
  return (state.plans ?? [])
    .filter((plan) => plan.state !== "discarded" && (plan.state !== "applied" || Date.now() - plan.createdAt < 86_400_000))
    .filter((plan) => !state.project || baseName(plan.projectRoot) === state.project)
    .filter((plan) => state.filter !== "active" || plan.state === "running" || plan.state === "blocked")
    .sort((a, b) => b.createdAt - a.createdAt);
}

function planBlocks(renderRow) {
  return visiblePlans().map((plan) => {
    const merged = plan.steps.filter((s) => s.state === "done").length;
    const act = (action, message) => attempt(() => bridge.post(`/plans/${plan.id}/${action}`), message);
    const tone = plan.state === "ready" || plan.state === "applied" ? "ok" : plan.state === "blocked" ? "warn" : "idle";
    return [
      h("div", { class: "group-head plan-head", title: plan.goal },
        icon("tasks"),
        h("span", { class: "truncate" }, h("b", null, "Plan"), ` ${plan.goal}`),
        h("span", { class: "count flex-none" }, `${merged} of ${plan.steps.length} merged`),
        h("span", { class: `status ${tone} font-size-12px` }, plan.state === "running" ? h("span", { class: "spinner" }) : null, PLAN_STATE[plan.state] ?? plan.state),
        h("span", { class: "grow" }),
        plan.state === "running" ? h("button", { class: "small", onclick: () => act("stop", "Plan stopped") }, icon("stop", 14), "Stop") : null,
        ["ready", "blocked", "stopped"].includes(plan.state) && merged ? h("button", { class: `small ${plan.state === "ready" ? "primary" : ""}`, title: `Adds the merged steps to ${baseName(plan.projectRoot)} as uncommitted edits`, onclick: () => (plan.state === "ready"
          ? act("apply", `Applied to ${baseName(plan.projectRoot)}`)
          : confirmAction("Apply an unfinished plan?", `${merged} of ${plan.steps.length} steps are merged. Only those are added to ${baseName(plan.projectRoot)}; the rest are dropped.`, "Apply what is merged", () => act("apply", "Applied"))) }, plan.state === "ready" ? "Apply to project" : "Apply what is merged") : null,
        plan.state !== "applied" ? iconButton("x", "Discard this plan", () => confirmAction("Discard this plan?", "Its copies and everything the steps wrote are deleted. Your project is not touched.", "Discard", () => act("discard", "Plan discarded"))) : null),
      plan.steps.map((step, index) => {
        const last = index === plan.steps.length - 1;
        const guides = [last ? "elbow" : "tee"];
        const task = step.taskId ? state.tasks.find((t) => t.id === step.taskId) : null;
        const stuck = step.state === "failed" || step.state === "conflict";
        const waitingOn = step.dependsOn.map((id) => id.slice(1)).join(", ");
        return [
          task ? renderRow({ task, guides }) : h("div", { class: "task-row dim cursor-default" },
            h("div", { class: "name" }, h("span", { class: "guides" }, h("span", { class: `guide ${guides[0]}` })), statusIcon("queued"),
              h("span", { class: "title truncate", title: step.prompt }, step.title), step.kind ? h("span", { class: "kind" }, step.kind) : null),
            h("span", { class: "faint step-note" }, step.note ?? (waitingOn ? `Waits for step ${waitingOn}` : "Waiting"))),
          stuck ? h("div", { class: "plan-note" },
            h("span", { class: "guides" }, h("span", { class: `guide ${last ? "blank" : "line"}` })),
            h("span", { class: "status warn" }, icon("alert", 14)),
            h("span", { class: "grow truncate", title: step.note ?? "" }, step.state === "conflict" ? "Did not merge with the other steps. " : "", step.note ?? "This step failed."),
            ["running", "blocked", "stopped"].includes(plan.state) ? h("button", { class: "small", onclick: () => attempt(() => bridge.post(`/plans/${plan.id}/retry`, { step: step.id }), "Step started again") }, icon("refresh", 14), "Retry step") : null) : null,
        ];
      }),
    ];
  });
}

function openPlan() {
  if (document.querySelector(".overlay")) return;
  const form = { goal: "", cwd: store.get("lastCwd", ""), planner: state.agents.find((a) => a.enabled && a.available && a.kinds.includes("planning"))?.id ?? state.agents.find((a) => a.enabled && a.available)?.id ?? "", steps: null, busy: false };
  const kinds = [...new Set(state.agents.filter((a) => a.enabled).flatMap((a) => a.kinds))].sort();
  const body = h("div", { class: "dialog-body" });
  const foot = h("div", { class: "dialog-foot" });
  let close;

  const draw = () => {
    if (!form.steps) {
      const goal = h("textarea", { class: "prompt", value: form.goal, "aria-label": "Goal", placeholder: "What do you want built? Describe the outcome; an agent reads the project and breaks it into steps for you to check.", oninput: (event) => (form.goal = event.target.value) });
      const cwd = h("input", { value: form.cwd, placeholder: "C:\\path\\to\\project", spellcheck: false, "aria-label": "Folder", oninput: (event) => (form.cwd = event.target.value) });
      fill(body, goal,
        h("div", { class: "field" }, h("span", { class: "label" }, "Folder"),
          h("div", { class: "folder" }, cwd, h("button", { onclick: async () => { const picked = await bridge.pickFolder(cwd.value); if (picked) cwd.value = form.cwd = picked; } }, icon("folder"), "Browse")),
          h("span", { class: "help" }, "Needs a git repository. The steps work in copies of it, and nothing reaches the project until you apply the finished plan.")),
        h("label", { class: "field max-width-280px" }, h("span", { class: "label" }, "Planned by"),
          h("select", { onchange: (event) => (form.planner = event.target.value) }, state.agents.filter((a) => a.enabled && a.available).map((a) => h("option", { value: a.id, selected: a.id === form.planner }, a.label)))));
      fill(foot, h("span", { class: "help grow" }, form.busy ? [h("span", { class: "spinner display-inline-block vertical-align-3px margin-right-8px" }), `${agentName(form.planner)} is reading the project and drafting the steps. This can take a minute or two.`] : "You can edit every step before anything runs."),
        h("button", { onclick: close }, "Cancel"),
        h("button", { class: "primary", disabled: form.busy, onclick: async () => {
          if (!form.goal.trim()) return goal.focus();
          if (!form.cwd.trim()) return toast("Choose the project folder.", "error");
          form.busy = true;
          draw();
          const result = await attempt(() => bridge.post("/plans/draft", { goal: form.goal, cwd: form.cwd.trim(), agent: form.planner }));
          form.busy = false;
          if (result?.steps) form.steps = result.steps;
          draw();
        } }, "Draft the plan"));
      if (!form.busy) goal.focus();
      return;
    }

    fill(body,
      h("p", { class: "muted" }, "Check the steps. Steps without a dependency run at the same time; two steps that touch the same files should depend on one another."),
      form.steps.map((step, index) => {
        const open = step.open === true;
        return h("div", { class: "plan-step" },
          h("div", { class: "row" },
            h("span", { class: "plan-number num" }, index + 1),
            h("input", { value: step.title, "aria-label": `Title of step ${index + 1}`, oninput: (event) => (step.title = event.target.value) }),
            h("select", { class: "width-132px flex-none", "aria-label": "Kind", onchange: (event) => (step.kind = event.target.value) }, h("option", { value: "" }, "Any kind"), kinds.map((k) => h("option", { value: k, selected: step.kind === k }, cap(k)))),
            h("select", { class: "width-132px flex-none", "aria-label": "Agent", onchange: (event) => (step.agent = event.target.value) }, h("option", { value: "auto" }, "Automatic"),
              state.agents.filter((a) => a.enabled && a.available).map((a) => h("option", { value: a.id, selected: step.agent === a.id }, a.label))),
            iconButton(open ? "chevronDown" : "chevronRight", open ? "Hide the instructions" : "Show the instructions", () => { step.open = !open; draw(); }),
            iconButton("x", "Remove this step", () => {
              form.steps.splice(index, 1);
              // Later steps shift down by one, so their numbers in other steps' dependencies do too.
              for (const other of form.steps) other.dependsOn = other.dependsOn.map((id) => Number(id.slice(1))).filter((n) => n !== index + 1).map((n) => `s${n > index + 1 ? n - 1 : n}`);
              draw();
            })),
          index > 0 ? h("div", { class: "row plan-deps" }, h("span", { class: "muted" }, "Starts after"),
            form.steps.slice(0, index).map((_, earlier) => {
              const id = `s${earlier + 1}`;
              const on = step.dependsOn.includes(id);
              return h("button", { class: `template ${on ? "on" : ""}`, "aria-pressed": on, title: form.steps[earlier].title, onclick: () => { step.dependsOn = on ? step.dependsOn.filter((d) => d !== id) : [...step.dependsOn, id]; draw(); } }, `Step ${earlier + 1}`);
            }),
            step.dependsOn.length ? null : h("span", { class: "faint" }, "nothing; it starts right away")) : null,
          open ? h("textarea", { rows: 6, value: step.prompt, "aria-label": `Instructions for step ${index + 1}`, oninput: (event) => (step.prompt = event.target.value) })
            : h("div", { class: "plan-preview", onclick: () => { step.open = true; draw(); } }, step.prompt));
      }),
      h("div", null, h("button", { class: "small", onclick: () => { form.steps.push({ title: "", prompt: "", kind: "", agent: "auto", dependsOn: [], open: true }); draw(); } }, icon("plus", 14), "Add a step")));
    fill(foot, h("button", { class: "quiet", onclick: () => { form.steps = null; draw(); } }, "Back"), h("span", { class: "grow" }), h("button", { onclick: close }, "Cancel"),
      h("button", { class: "primary", disabled: form.busy || !form.steps.length, onclick: async () => {
        form.busy = true;
        const plan = await attempt(() => bridge.post("/plans", { goal: form.goal, cwd: form.cwd.trim(), steps: form.steps.map(({ open, ...step }) => step) }), "Plan started");
        form.busy = false;
        if (!plan?.id) return;
        store.set("lastCwd", form.cwd.trim());
        close();
        setView("tasks");
      } }, `Run ${form.steps.length} ${form.steps.length === 1 ? "step" : "steps"}`));
  };

  const dialog = openDialog((closeDialog) => {
    close = closeDialog;
    return [h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Plan a larger change"), iconButton("x", "Close (Esc)", closeDialog)), body, foot];
  }, "planner");
  void dialog;
  draw();
}

// ---------------- how the agents are doing ----------------

let routingStats = null;
let routingStatsAt = 0;

function performanceSection() {
  if (Date.now() - routingStatsAt > 30_000) {
    routingStatsAt = Date.now();
    bridge.get("/stats").then((result) => { routingStats = result; usageSignature = ""; renderUsage(true); }).catch(() => {});
  }
  const stats = routingStats;
  const head = h("div", { class: "section-head" }, h("div", null, h("h2", null, "How the agents are doing"),
    h("p", null, "From the tasks in Switchyard's history. A task counts as right first time when it finished with no failed check, no fix round and no follow-up.")));
  if (!stats?.cells.length) return h("section", null, head, h("div", { class: "note" }, stats ? "No finished tasks yet." : "Loading…"));
  return h("section", null, head,
    stats.suggestions.map((suggestion) => h("div", { class: "suggestion" },
      h("span", { class: "status warn" }, icon("spark")),
      h("div", { class: "grow" }, h("b", null, `Route ${suggestion.kind} work to ${agentName(suggestion.to)}?`), h("p", null, suggestion.text)),
      h("button", { class: "small", onclick: async () => { if (await attempt(() => bridge.post("/stats/apply", { kind: suggestion.kind, to: suggestion.to }), `${cap(suggestion.kind)} work now goes to ${agentName(suggestion.to)}`)) { routingStatsAt = 0; renderUsage(true); } } }, "Change routing"))),
    h("div", { class: "table-box" }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, "Kind of work"), h("th", null, "Agent"), h("th", { class: "width-26pct" }, "Right first time"), h("th", { class: "r" }, "Tasks"), h("th", { class: "r" }, "Failed"), h("th", { class: "r" }, "Typical time"), h("th", { class: "r" }, "Typical tokens"))),
      h("tbody", null, stats.cells.map((cell) => h("tr", null,
        h("td", null, cell.kind === "unspecified" ? h("span", { class: "faint" }, "Not specified") : cap(cell.kind)),
        h("td", null, agentLabel(cell.agent)),
        h("td", null, h("div", { class: "row" }, h("div", { class: "share" }, h("i", { style: { width: `${(cell.clean / cell.tasks) * 100}%`, background: "var(--text-2)" } })), h("span", { class: "num faint width-72px text-align-right" }, `${cell.clean} of ${cell.tasks}`))),
        h("td", { class: "r num" }, cell.tasks),
        h("td", { class: "r num" }, cell.failed || "–"),
        h("td", { class: "r num" }, cell.medianMs ? formatDuration(cell.medianMs) : "–"),
        h("td", { class: "r num" }, formatTokens(cell.medianTokens) || "–")))))),
    stats.sample < 20 ? h("div", { class: "note margin-top-8px" }, `Based on ${stats.sample} tasks. Suggestions appear once two agents have each done at least four tasks of the same kind.`) : null);
}

// ---------------- phone ----------------

function phoneSection(config, doctor, dirty) {
  const remote = doctor?.remote ?? {};
  const live = config.remote.enabled && remote.url;
  const pairedText = remote.paired ? `${remote.paired} ${remote.paired === 1 ? "phone is" : "phones are"} paired.` : "No phone is paired yet.";
  return h("section", null,
    h("div", { class: "section-head" }, h("div", null, h("h2", null, "Phone"), h("p", null, "Run your agents from the phone. The page is served on this computer's Tailscale address only, to phones you pair. A paired phone can start, steer, pause, resume, stop and kill tasks, answer permission requests, read the whole conversation, see the changes and pictures, commit, and carry on conversations started elsewhere. It works in projects this computer knows and in the folders you open to it below. It cannot change settings."))),
    h("div", { class: "table-box" },
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Phone page"),
          h("p", null, !remote.tailscale ? "Tailscale is not connected on this computer." : config.remote.enabled ? (remote.url ? `On at ${remote.url}. ${pairedText}` : remote.reason ?? "Save to turn it on.") : "Off."),
          live ? h("div", { class: "row margin-top-8px" },
            h("button", { class: "small", onclick: pairPhone }, icon("plus", 14), "Pair a phone"),
            remote.paired ? h("button", { class: "small", onclick: () => confirmAction("Forget every paired phone?", "Each phone has to be paired again before it can open the page.", "Forget phones", async () => { if (await attempt(() => bridge.post("/remote/unpair"), "Phones forgotten")) void renderSettings(); }) }, "Forget paired phones") : null) : null),
        toggle(config.remote.enabled === true, (value) => { config.remote.enabled = value; dirty(); }, "Phone page")),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Push notifications"),
          h("p", null, "The address of an ntfy topic, on your own server or on ntfy.sh. Switchyard posts there when a task finishes, fails or needs approval. Task titles are part of the message, so use a server that asks for a token, or a topic only you know."),
          h("div", { class: "row margin-top-8px" },
            h("input", { value: config.notify_url ?? "", placeholder: "https://ntfy.example.com/my-topic", spellcheck: false, "aria-label": "Notification address", oninput: (event) => { config.notify_url = event.target.value.trim(); dirty(); } }),
            h("input", { type: "password", value: config.notify_token ?? "", placeholder: "Access token (optional)", autocomplete: "off", spellcheck: false, class: "max-width-220px", "aria-label": "Access token", oninput: (event) => { config.notify_token = event.target.value.trim(); dirty(); } }),
            h("button", { class: "small", disabled: !config.notify_url, title: "Save first, then send a test", onclick: () => attempt(() => bridge.post("/notify-test"), "Test sent") }, "Send test")))),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "See the screen from the phone"),
          h("p", null, "Lets a paired phone take a picture of this computer's screens when you ask, and lets tasks photograph the screen when they finish. Nothing is recorded; a picture is taken only on request. Anyone holding a paired phone can see what is on the screen, so leave this off if others use this computer.")),
        toggle(config.remote.screen === true, (value) => { config.remote.screen = value; dirty(); }, "See the screen from the phone")),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Folders open to the phone"),
          h("p", null, "Besides the projects Switchyard already knows, a phone may start tasks in these folders and the folders inside them. Nothing outside them can be chosen."),
          rootList(config, dirty))),
      h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Keep a phone paired for (days)"), h("p", null, "A phone that has not opened the page for this long has to be paired again.")),
        h("input", { type: "number", min: 1, max: 365, value: config.remote.device_days ?? 30, oninput: (event) => { config.remote.device_days = Math.min(365, Math.max(1, Number(event.target.value) || 30)); dirty(); } })),
      // Sleep and wake, and the wake relay (power.js). Saved on their own, not with Save changes.
      wakeRows(),
      remote.paired ? deviceList() : null));
}

/** The folders a phone may start tasks in, each removable, and one more added with the folder picker. */
function rootList(config, dirty) {
  config.remote.roots ??= [];
  const box = h("div", { class: "stack gap-6px margin-top-8px" });
  const draw = () => fill(box,
    config.remote.roots.map((path, index) => h("div", { class: "row" }, h("span", { class: "mono grow truncate", title: path }, path),
      iconButton("x", `Remove ${path}`, () => { config.remote.roots.splice(index, 1); dirty(); draw(); }))),
    h("div", { class: "row" }, h("button", { class: "small", onclick: async () => {
      const picked = await bridge.pickFolder("");
      if (picked && !config.remote.roots.includes(picked)) { config.remote.roots.push(picked); dirty(); draw(); }
    } }, icon("folder", 14), "Add a folder")));
  draw();
  return box;
}

/** The paired phones, each with when it was last used, and a way to forget just that one. */
function deviceList() {
  const box = h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Paired phones"), h("p", { class: "muted" }, "Loading…")));
  const draw = (devices) => fill(box, h("div", { class: "text" }, h("h2", null, "Paired phones"),
    devices.length ? h("div", { class: "stack gap-6px margin-top-8px" }, devices.map((device) => h("div", { class: "row" },
      icon("phone", 14), h("span", { class: "grow" }, device.name, device.app ? h("span", { class: "faint" }, " · app") : null, h("span", { class: "faint" }, ` · paired ${formatAgo(device.createdAt)}, last used ${formatAgo(device.lastSeen)}`)),
      h("button", { class: "small", onclick: () => confirmAction(`Forget ${device.name}?`, "It has to be paired again before it can open the page. Other phones stay paired.", "Forget", async () => {
        const left = await attempt(() => bridge.post("/remote/devices/forget", { id: device.id }), `${device.name} forgotten`);
        if (left) draw(left);
      }) }, "Forget"))))
      : h("p", null, "No phone is paired.")));
  bridge.get("/remote/devices").then(draw).catch(() => draw([]));
  return box;
}

async function pairPhone() {
  const pairing = await attempt(() => bridge.post("/remote/pair"));
  if (!pairing?.code) return;
  const base = pairing.url.split("/pair")[0];
  const left = h("span", { class: "num" });
  const tick = () => { left.textContent = pairing.expiresAt > Date.now() ? `Valid for ${formatSpan(pairing.expiresAt - Date.now())}, for one phone.` : "This code has expired. Close and make a new one."; };
  tick();
  const timer = setInterval(tick, 1000);
  const { overlay } = openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Pair a phone"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" },
      h("p", { class: "muted" }, "On a phone that is on your tailnet, open this address and type the code. The page also offers the Android app, which asks for the same address when it first starts."),
      h("div", { class: "pair-box" }, h("div", { class: "mono selectable" }, base), h("div", { class: "pair-code num selectable" }, pairing.code)),
      h("p", { class: "note" }, left)),
    h("div", { class: "dialog-foot" },
      h("button", { title: "A link that fills the code in. Send it to yourself only by a private channel.", onclick: () => copyText(pairing.url, "Link copied") }, icon("copy", 14), "Copy link with code"),
      h("span", { class: "grow" }), h("button", { class: "primary", onclick: () => { close(); void renderSettings(); } }, "Done")),
  ], "medium");
  new MutationObserver((_, observer) => { if (!overlay.isConnected) { clearInterval(timer); observer.disconnect(); } }).observe(document.body, { childList: true });
}

// ---------------- first run ----------------

let setupShown = false;

/** Shown once on a new installation: what was found, and the few choices worth making up front. */
async function openSetup() {
  if (setupShown || document.querySelector(".overlay")) return;
  setupShown = true;
  const [doctor, config] = await Promise.all([bridge.get("/doctor").catch(() => null), bridge.get("/config").catch(() => null)]);
  if (!doctor || !config?.agents) return void (setupShown = false);
  let autostart = Boolean(await bridge.invoke("autostart_get").catch(() => false));
  let ask = Object.values(config.agents).every((agent) => agent.permissions === "ask");
  let zed = doctor.zed;
  const body = h("div", { class: "dialog-body" });
  const mark = (ok) => h("span", { class: `status ${ok ? "ok" : "warn"}` }, icon(ok ? "check" : "alert", 14));
  const zedText = () => !zed.installed ? "Zed's settings were not found. Switchyard still works from this window and the command line."
    : zed.current ? "Agents in Zed can delegate through Switchyard."
    : zed.configured ? "Zed has an entry for another copy of Switchyard."
    : "Zed's agents do not have the delegation tools yet.";
  const draw = () => fill(body,
    h("p", { class: "muted" }, "Switchyard lets your coding agents hand work to each other, and shows you what each one is doing. A minute of setup:"),
    h("div", { class: "table-box" },
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Agents"),
        doctor.agents.filter((a) => a.enabled).map((a) => h("p", { class: "row" }, mark(a.ok), h("b", null, a.label), h("span", { class: "truncate" }, a.ok ? "found" : a.detail))),
        h("p", null, "Each agent uses its own sign-in. If one is missing, install it in Zed (Agent panel, External Agents) and sign in there once."))),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Zed"),
          h("p", { class: "row" }, mark(zed.current), zedText()),
          zed.installed && !zed.current ? h("p", null, "Adds one entry to Zed's settings. The previous file is kept beside it as settings.json.before-switchyard.") : null),
        zed.installed && !zed.current ? h("button", { class: "small", onclick: async () => { const result = await attempt(() => bridge.post("/setup/zed"), "Added to Zed"); if (result?.settingsPath) { zed = result; draw(); } } }, zed.configured ? "Update the entry" : "Add to Zed") : null),
      h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Ask before agents act"),
          h("p", null, "On: when a delegated agent asks for permission to do something, it waits for your answer here. Off: such requests are approved automatically, which keeps work moving but means an agent can do whatever its own settings allow. You can change this per agent in Settings.")),
        toggle(ask, (value) => { ask = value; }, "Ask before agents act")),
      h("label", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Start with Windows"), h("p", null, "Keeps Switchyard in the tray so agents can reach it at any time.")),
        toggle(autostart, (value) => { autostart = value; }, "Start with Windows"))));
  draw();
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow", id: "dialog-title" }, "Welcome to Switchyard")),
    body,
    h("div", { class: "dialog-foot" }, h("span", { class: "help grow" }, "Everything here can be changed later in Settings."),
      h("button", { class: "primary", onclick: async () => {
        for (const agent of Object.values(config.agents)) agent.permissions = ask ? "ask" : "allow";
        if (!(await attempt(() => bridge.post("/config", config)))) return;
        await bridge.invoke("autostart_set", { enabled: autostart }).catch(() => {});
        await bridge.post("/setup/done").catch(() => {});
        close();
        toast("Setup finished. Start with New task, or ask an agent in Zed to delegate.");
      } }, "Finish setup")),
  ]);
}

// ---------------- updates ----------------

function updateSection(config, doctor, dirty) {
  const status = h("p", null, `This is version ${doctor?.version ?? "?"}.`);
  const actions = h("div", { class: "row" });
  const check = h("button", { class: "small", onclick: async () => {
    check.disabled = true;
    status.textContent = "Checking…";
    try {
      const update = await bridge.invoke("update_check");
      if (!update) {
        status.textContent = `Version ${doctor?.version ?? "?"} is the newest.`;
      } else {
        status.textContent = `Version ${update.version} is available.${update.notes ? ` ${String(update.notes).split("\n")[0].slice(0, 160)}` : ""}`;
        fill(actions, h("button", { class: "small primary", onclick: async (event) => {
          event.target.disabled = true;
          status.textContent = "Downloading and installing. Switchyard restarts when it is done.";
          try {
            await bridge.invoke("update_install");
          } catch (err) {
            status.textContent = String(err?.message ?? err);
            event.target.disabled = false;
          }
        } }, `Install ${update.version}`));
      }
    } catch (err) {
      status.textContent = String(err?.message ?? err);
    }
    check.disabled = false;
  } }, icon("refresh", 14), "Check for updates");
  fill(actions, check);
  return h("section", null,
    h("div", { class: "section-head" }, h("div", null, h("h2", null, "Updates"), h("p", null, "Switchyard looks for a newer version when it starts and every few hours. Downloads are verified against the project's key before they run. The Android app updates itself from this computer, so it follows along."))),
    h("div", { class: "table-box" },
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Install updates automatically"), h("p", null, "A newer version is installed by itself when no task is running and this window is closed. Turned off, you are told about it and install it here.")),
        toggle(config.auto_update !== false, (value) => { config.auto_update = value; dirty(); }, "Install updates automatically")),
      h("div", { class: "set-row" }, h("div", { class: "text" }, h("h2", null, "Version"), status), actions)));
}


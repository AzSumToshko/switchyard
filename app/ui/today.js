// Two pages: the daily digest ("Today") and what agents left behind ("Cleanup").

// ---------------- today ----------------

const today = { date: "", digest: null, loading: false, open: new Set() };
const isoDay = (time) => { const d = new Date(time); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const shiftDay = (date, by) => { const [y, m, d] = date.split("-").map(Number); return isoDay(new Date(y, m - 1, d + by).getTime()); };

function loadToday() {
  today.loading = true;
  drawToday();
  bridge.get(`/digest?date=${today.date}`).then((digest) => { today.digest = digest; }).catch((err) => toast(String(err.message ?? err), "error")).finally(() => { today.loading = false; drawToday(); });
}

function renderToday() {
  const page = $("page-today");
  today.date ||= isoDay(Date.now());
  if (!page.childElementCount) {
    fill(page,
      h("header", { class: "page-head" }, h("h1", { id: "today-title" }, "Today"), h("span", { class: "faint", id: "today-count" }), h("span", { class: "grow" }),
        iconButton("chevronRight", "The day before", () => { today.date = shiftDay(today.date, -1); loadToday(); }, "quiet flip"),
        h("button", { class: "small", onclick: () => { today.date = isoDay(Date.now()); loadToday(); } }, "Today"),
        iconButton("chevronRight", "The day after", () => { if (today.date < isoDay(Date.now())) { today.date = shiftDay(today.date, 1); loadToday(); } }),
        h("button", { onclick: () => today.digest && copyText(digestText(today.digest), "Summary copied") }, icon("copy", 14), "Copy as text")),
      h("div", { class: "page-body padded" }, h("div", { class: "narrow", id: "today-body" })));
  }
  loadToday();
}

/** The digest as plain text, for pasting into a note or a message. */
function digestText(digest) {
  const lines = [`Agent work on ${digest.date}`, ""];
  for (const project of digest.projects) {
    lines.push(`${project.name}`);
    for (const session of project.sessions) lines.push(`  asked ${agentName(session.provider)}: ${session.title}${session.prompts > 1 ? ` (+${session.prompts - 1} more)` : ""}`);
    for (const task of project.tasks) lines.push(`  ${agentName(task.agent)} ${task.status}: ${task.title}`);
    for (const commit of project.commits) lines.push(`  commit ${commit.hash}: ${commit.subject}`);
    for (const open of project.open) lines.push(`  open: ${open}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function drawToday() {
  const body = $("today-body");
  if (!body) return;
  const isToday = today.date === isoDay(Date.now());
  const [y, m, d] = today.date.split("-").map(Number);
  $("today-title").textContent = isToday ? "Today" : new Date(y, m - 1, d).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
  const digest = today.digest?.date === today.date ? today.digest : null;
  $("today-count").textContent = digest ? `${digest.totals.sessions} ${digest.totals.sessions === 1 ? "conversation" : "conversations"} · ${digest.totals.tasks} ${digest.totals.tasks === 1 ? "task" : "tasks"} · ${digest.totals.commits} ${digest.totals.commits === 1 ? "commit" : "commits"}${digest.totals.tokens ? ` · ${formatTokens(digest.totals.tokens)} tokens` : ""}` : "";
  if (!digest) return fill(body, h("div", { class: "empty" }, h("p", null, today.loading ? "Putting the day together…" : "Nothing to show.")));
  if (!digest.projects.length) {
    return fill(body, h("div", { class: "empty", style: { marginTop: "48px" } }, h("h2", null, isToday ? "Nothing yet today" : "Nothing that day"),
      h("p", null, "Conversations with agents, tasks that finished and commits appear here, grouped by project.")));
  }
  const line = (mark, text, sub, onclick) => h("div", { class: `day-line ${onclick ? "link-row" : ""}`, onclick, role: onclick ? "button" : null, tabindex: onclick ? 0 : null },
    mark, h("span", { class: "grow truncate", title: text }, text), sub ? h("span", { class: "faint num", style: { flex: "none" } }, sub) : null);
  fill(body, digest.projects.map((project) => h("section", null,
    h("div", { class: "section-head" }, h("div", null, h("h2", null, project.name), h("p", { class: "mono truncate" }, project.path)),
      h("button", { class: "small", onclick: () => bridge.invoke("open_in_editor", { path: project.path }).catch(() => {}) }, icon("open", 14), "Open")),
    project.open.length ? h("div", { class: "suggestion", style: { alignItems: "flex-start" } }, h("span", { class: "status warn" }, icon("alert")),
      h("div", { class: "grow" }, h("b", null, "Still open"), project.open.map((text) => h("p", null, text)))) : null,
    h("div", { class: "table-box day-box" },
      project.sessions.length ? [h("div", { class: "day-label" }, "You asked"),
        project.sessions.map((session) => line(agentMark(session.provider, 14), session.title, `${session.prompts} ${session.prompts === 1 ? "prompt" : "prompts"}${session.tokens ? ` · ${formatTokens(session.tokens)}` : ""}`))] : null,
      project.tasks.length ? [h("div", { class: "day-label" }, "Tasks that ended"),
        project.tasks.map((task) => line(statusIcon(task.status), task.title, `${agentName(task.agent)} · ${formatClock(task.endedAt)}`, state.tasks.some((t) => t.id === task.id) ? () => navigate(`task:${task.id}`) : null))] : null,
      // A busy day has a hundred commits; the summary must not drown in them.
      project.commits.length ? [h("div", { class: "day-label" }, `Commits (${project.commits.length})`),
        (today.open.has(project.path) ? project.commits : project.commits.slice(0, 5)).map((commit) => line(h("span", { class: "mono faint", style: { flex: "none" } }, commit.hash), commit.subject, formatClock(commit.at))),
        project.commits.length > 5 ? h("div", { class: "day-line" }, h("button", { class: "small quiet", onclick: () => { today.open.has(project.path) ? today.open.delete(project.path) : today.open.add(project.path); drawToday(); } }, today.open.has(project.path) ? "Show fewer" : `Show all ${project.commits.length}`)) : null] : null))));
}

// ---------------- cleanup ----------------

const cleanup = { data: null, loading: false };

/** Shows the last look at once and keeps asking while a new one is under way: looking takes a while on a busy machine. */
function loadCleanup(fresh = false) {
  clearTimeout(cleanup.timer);
  bridge.get(`/leftovers${fresh ? "?fresh=1" : ""}`).then((data) => {
    cleanup.data = data;
    cleanup.loading = data.scanning;
    drawCleanup();
    if (data.scanning && state.view === "cleanup") cleanup.timer = setTimeout(() => loadCleanup(), 2000);
  }).catch((err) => toast(String(err.message ?? err), "error"));
}

function renderCleanup() {
  const page = $("page-cleanup");
  if (!page.childElementCount) {
    fill(page,
      h("header", { class: "page-head" }, h("h1", null, "Cleanup"), h("span", { class: "faint", id: "cleanup-count" }), h("span", { class: "grow" }),
        h("button", { onclick: () => loadCleanup(true) }, icon("refresh", 14), "Look again")),
      h("div", { class: "page-body padded" }, h("div", { class: "narrow", id: "cleanup-body" })));
  }
  loadCleanup();
}

function drawCleanup() {
  const body = $("cleanup-body");
  if (!body) return;
  const data = cleanup.data;
  if (!data || !data.scannedAt) return fill(body, h("div", { class: "empty" }, h("p", null, "Looking through your projects. This takes a little while when the computer is busy.")));
  const count = data.copies.length + data.servers.length;
  $("cleanup-count").textContent = `${count ? `${count} ${count === 1 ? "thing" : "things"} left behind · ` : ""}${cleanup.loading ? "looking again…" : `looked ${formatAgo(data.scannedAt)}`}`;
  const act = async (request, done) => {
    const result = await attempt(request, done);
    if (result?.copies) { cleanup.data = result; drawCleanup(); }
  };
  const byRepo = new Map();
  for (const copy of data.copies) byRepo.set(copy.repo, [...(byRepo.get(copy.repo) ?? []), copy]);

  fill(body,
    h("section", null,
      h("div", { class: "section-head" }, h("div", null, h("h2", null, "Servers still running"),
        h("p", null, "Programs that listen on a port and were started from one of your project folders, often a dev server an agent started and never stopped. Ones whose starter has ended are marked."))),
      data.servers.length ? h("div", { class: "table-box" }, data.servers.map((server) =>
        h("div", { class: "set-row" }, h("div", { class: "text" },
            h("h2", null, `${server.name.replace(/\.exe$/i, "")} on port ${server.ports.join(", ")}`, server.orphan ? h("span", { class: "kind", style: { marginLeft: "8px" } }, "nothing watching it") : null),
            h("p", { class: "truncate" }, `${baseName(server.project)}${server.startedAt ? ` · started ${formatAgo(server.startedAt)}` : ""}`),
            h("p", { class: "mono truncate", title: server.command }, server.command)),
          h("button", { class: "small danger", onclick: () => confirmAction("Stop this program?", `${server.name} (port ${server.ports.join(", ")}) and everything it started will be stopped. If you are using it, you will have to start it again.`, "Stop it",
            () => act(() => bridge.post("/leftovers/stop", { pid: server.pid }), "Stopped")) }, icon("stop", 14), "Stop"))))
        : h("div", { class: "note" }, "None found.")),
    h("section", null,
      h("div", { class: "section-head" }, h("div", null, h("h2", null, "Working copies and branches"),
        h("p", null, "Copies of your repositories that agents worked in and that nothing uses now: sub-agents' copies under .claude/worktrees, and copies of Switchyard tasks that no longer exist. Removing one deletes its folder and its branch."))),
      byRepo.size ? [...byRepo].map(([repo, copies]) => h("div", { class: "stack", style: { marginBottom: "16px" } },
        h("div", { class: "row" }, h("b", null, baseName(repo)), h("span", { class: "faint mono truncate" }, repo), h("span", { class: "grow" }),
          copies.length > 1 && copies.every((c) => !c.unmerged && !c.uncommitted) ? h("button", { class: "small", onclick: () => confirmAction(`Remove all ${copies.length}?`, "None of them holds work that is missing from your current branch.", "Remove all", async () => {
            for (const copy of copies) await bridge.post("/leftovers/remove", { repo: copy.repo, path: copy.path, branch: copy.branch }).catch(() => {});
            loadCleanup(true);
          }) }, "Remove all") : null),
        h("div", { class: "table-box" }, copies.map((copy) => {
          const risky = copy.unmerged || copy.uncommitted;
          const holds = [copy.unmerged ? `${copy.unmerged} ${copy.unmerged === 1 ? "commit" : "commits"} not in your current branch` : null, copy.uncommitted ? `${copy.uncommitted} uncommitted ${copy.uncommitted === 1 ? "file" : "files"}` : null].filter(Boolean).join(" and ");
          return h("div", { class: "set-row" }, h("div", { class: "text" },
              h("h2", { class: "mono truncate" }, copy.branch || baseName(copy.path)),
              h("p", null, copy.origin === "claude" ? "A sub-agent's copy" : "A Switchyard task's copy", copy.path ? "" : " (branch only, its folder is gone)", copy.lastChange ? ` · last changed ${formatAgo(copy.lastChange)}` : ""),
              h("p", { class: risky ? "status warn" : "" }, risky ? `Holds ${holds}.` : "Nothing in it that your current branch lacks.")),
            copy.path ? iconButton("folder", "Open the folder", () => bridge.invoke("open_folder", { path: copy.path }).catch(() => {})) : null,
            h("button", { class: `small ${risky ? "danger" : ""}`, onclick: () => confirmAction("Remove this copy?", risky ? `It holds ${holds}. That work is deleted with it and cannot be brought back.` : "Its folder and branch are deleted. It holds nothing your current branch lacks.", "Remove",
              () => act(() => bridge.post("/leftovers/remove", { repo: copy.repo, path: copy.path, branch: copy.branch }), "Removed")) }, "Remove"));
        }))))
        : h("div", { class: "note" }, "None found.")));
}

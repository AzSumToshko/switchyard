// The Report tab of a finished task (src/report.ts makes the reports): what changed and why, how
// to try it, pictures of the result, the diffs, the checks and the agent's full activity log.
// Kept in its own file; app.js only adds the tab and calls reportNodes.

/** Reports read from the daemon, per task, so switching tabs does not read them again. */
const reportCache = new Map();
/** Pictures and text fragments of reports, by task and name. */
const reportFragments = new Map();

const reportStateLabel = { pending: "Being made", building: "Being made", waiting: "Made when the loop ends", ready: "Ready", partial: "Partly made", failed: "Could not be made" };

function reportFragment(taskId, name) {
  const key = `${taskId}:${name}`;
  if (!reportFragments.has(key)) {
    reportFragments.set(key, bridge.get(`/tasks/${taskId}/report/file?name=${encodeURIComponent(name)}&as=json`).catch((err) => {
      reportFragments.delete(key);
      throw err;
    }));
  }
  return reportFragments.get(key);
}

/** Reads a task's report, and keeps reading it while it is being made. Calls `show` with each answer. */
function loadReport(taskId, show) {
  const read = () => bridge.get(`/tasks/${taskId}/report`).then((data) => {
    const before = reportCache.get(taskId);
    // A report made again has new files under the same names.
    if (before?.report?.updatedAt !== data.report?.updatedAt) for (const key of [...reportFragments.keys()]) if (key.startsWith(`${taskId}:`)) reportFragments.delete(key);
    reportCache.set(taskId, data);
    show(data);
    return data;
  });
  return read();
}

function reportNodes(task) {
  const box = h("div", { class: "report" });
  const cached = reportCache.get(task.id);
  let timer = 0;
  const show = (data) => {
    if (!box.isConnected && timer) return;
    fill(box, reportBody(task, data, () => {
      // Made again on request: follow it until it is done.
      reportCache.delete(task.id);
      fill(box, reportWaiting("Making the report…"));
      void loadReport(task.id, show).catch(() => {});
    }));
    clearTimeout(timer);
    const making = data.report && ["pending", "building"].includes(data.report.state);
    if (making) timer = setTimeout(() => { if (box.isConnected) void loadReport(task.id, show).catch(() => {}); }, 2000);
  };
  if (cached && cached.report?.taskEndedAt === task.endedAt) show(cached);
  else fill(box, reportWaiting("Reading the report…"));
  void loadReport(task.id, show).catch((err) => fill(box, h("div", { class: "empty padding-30px-10px" }, h("p", null, `The report could not be read: ${err.message ?? err}`))));
  return box;
}

const reportWaiting = (text) => h("div", { class: "empty state-loading padding-30px-10px" }, h("span", { class: "spinner" }), h("p", null, text));

function reportBody(task, data, remade) {
  const report = data.report;
  const make = (label) => h("button", { class: "small", onclick: async () => {
    if (await attempt(() => bridge.post(`/tasks/${task.id}/report/regenerate`))) remade();
  } }, icon("refresh", 14), label);
  if (!report) {
    return h("div", { class: "empty padding-30px-10px" },
      h("h2", null, "No report yet"),
      h("p", null, data.canMake ? "A report collects what changed, pictures of the result, the checks and the full activity log in one place." : "A report is made when the task finishes."),
      data.canMake ? h("div", { class: "row" }, make("Make a report")) : null);
  }
  if (report.state === "pending" || report.state === "building") {
    return [reportWaiting("Making the report…"), report.headline ? h("p", { class: "note report-center" }, report.headline) : null];
  }
  const facts = (label, value) => (value == null || value === "" ? null : [h("dt", null, label), h("dd", { class: "selectable" }, value)]);
  const failed = report.parts.filter((part) => part.state === "failed");
  const minutes = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
  return [
    h("div", { class: "report-bar" },
      h("span", { class: `status ${report.state === "ready" ? "ok" : report.state === "failed" ? "bad" : "warn"}` }, icon(report.state === "ready" ? "checkCircle" : report.state === "failed" ? "xCircle" : "alert"), reportStateLabel[report.state] ?? report.state),
      h("span", { class: "faint num" }, formatAgo(report.updatedAt)),
      h("span", { class: "grow" }),
      make("Make again"),
      iconButton("folder", "Open the report's folder", () => openFolder(report.dir)),
      iconButton("open", "Save as one HTML file", async () => {
        const saved = await attempt(() => bridge.post(`/tasks/${task.id}/report/export`));
        if (saved?.path) {
          toast(`Saved: ${saved.path.split(/[\\/]/).pop()}`);
          openFolder(saved.folder);
        }
      })),
    report.state === "waiting" ? h("p", { class: "note" }, "The task is in a review loop; the report is made again when the loop ends.") : null,
    h("div", { class: "report-headline selectable" }, report.headline),
    report.summary?.text ? h("div", { class: "report-summary selectable" }, markdown(report.summary.text)) : null,
    report.summary?.tryIt?.length ? [h("div", { class: "section-title" }, "How to try it"), h("ol", { class: "report-try selectable" }, report.summary.tryIt.map((step) => h("li", null, step)))] : null,
    h("dl", { class: "props report-facts" },
      facts("Agent", [report.agent, report.model, report.effort ? `${report.effort} effort` : ""].filter(Boolean).join(" · ")),
      facts("Took", report.durationMs ? minutes(report.durationMs) : null),
      facts("Tokens", report.tokens ? formatTokens(report.tokens) : null),
      facts("Cost", report.cost ? `$${report.cost.toFixed(2)} (agent's estimate)` : null),
      facts("Files", `${report.totals.files} changed · +${report.totals.added} −${report.totals.removed}`),
      facts("Check", report.check ? `${cap(report.check.status)}: ${report.check.command}` : null),
      facts("Summary by", report.summary?.by)),
    failed.length ? h("div", { class: "report-failed" }, icon("alert"), h("div", null, failed.map((part) => h("div", null, `${part.title}: ${part.note ?? "could not be made."}`)))) : null,
    reportPictures(task, report),
    reportChanges(task, report),
    reportChecks(task, report),
    report.commits.length ? [h("div", { class: "section-title" }, "Commits"), h("div", { class: "report-list" }, report.commits.map((c) => h("div", { class: "row" }, h("span", { class: "mono faint" }, c.sha), h("span", { class: "truncate selectable" }, c.subject))))] : null,
    reportLog(task, report),
  ];
}

function reportPictures(task, report) {
  if (!report.images.length) return null;
  const from = { before: "before", after: "after", auto: "taken for the report", agent: "attached by the agent", page: "page", screen: "screen", file: "made by the agent" };
  return [
    h("div", { class: "section-title" }, `Pictures (${report.images.length})`),
    h("div", { class: "report-gallery" }, report.images.map((image) => {
      const img = h("img", { alt: image.caption, class: "shot", title: "Click to open full size", onclick: () => img.src && openPicture(img.src, image.caption) });
      reportFragment(task.id, image.name).then((result) => { img.src = result.dataUrl; }).catch(() => img.replaceWith(h("div", { class: "note" }, "The picture could not be loaded.")));
      return h("figure", null, img, h("figcaption", { class: "note" }, image.caption, h("span", { class: "faint" }, ` · ${from[image.source] ?? image.source}`)));
    })),
  ];
}

/** The diff of one file, from the report's changes.diff, drawn the way the Changes tab draws diffs. */
function reportFileDiff(lines) {
  const body = h("div", { class: "diff selectable" });
  let oldNo = 0, newNo = 0, inHunk = false;
  for (const line of lines.slice(0, 4000)) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      body.append(h("div", { class: "diff-gap" }, line));
      continue;
    }
    // The file's header (names, modes) comes before its first hunk and is not part of the change.
    if (!inHunk) continue;
    const type = line[0];
    if (type !== " " && type !== "+" && type !== "-") continue;
    body.append(h("div", { class: `diff-line ${type === "+" ? "add" : type === "-" ? "del" : ""}` },
      h("span", { class: "no" }, type === "+" ? "" : oldNo++), h("span", { class: "no" }, type === "-" ? "" : newNo++), h("span", { class: "code" }, line)));
  }
  if (lines.length > 4000) body.append(h("div", { class: "diff-gap" }, `${lines.length - 4000} more lines in the report's folder`));
  if (!body.childElementCount) body.append(h("div", { class: "diff-gap" }, "No line changes to show."));
  return body;
}

function reportChanges(task, report) {
  if (!report.files.length) return null;
  const hasDiff = report.parts.some((part) => part.name === "changes" && part.files.some((file) => file.name === "changes.diff"));
  const sections = new Map();
  const ready = hasDiff ? reportFragment(task.id, "changes.diff").then((result) => {
    for (const chunk of result.text.split(/^(?=diff --git )/m)) {
      const name = chunk.match(/^diff --git a\/.+? b\/(.+)$/m)?.[1];
      if (name) sections.set(name, chunk.split("\n"));
    }
  }) : Promise.resolve();
  return [
    h("div", { class: "section-title" }, `Files changed (${report.files.length})`),
    report.files.map((file, index) => {
      const body = h("div", { hidden: true });
      const chevron = h("span", null, icon("chevronRight", 14));
      const open = () => {
        body.hidden = !body.hidden;
        fill(chevron, icon(body.hidden ? "chevronRight" : "chevronDown", 14));
        if (!body.hidden && !body.childElementCount) {
          fill(body, h("div", { class: "diff-gap" }, "Reading…"));
          ready.then(() => fill(body, sections.has(file.path) ? reportFileDiff(sections.get(file.path)) : h("div", { class: "diff-gap" }, "Its diff is not in the report.")))
            .catch(() => fill(body, h("div", { class: "diff-gap" }, "The diff could not be read.")));
        }
      };
      const head = h("div", { class: "change-head", role: "button", tabindex: 0, title: file.path, onclick: open, onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } } },
        chevron, h("span", { class: "truncate" }, file.path),
        h("span", { class: "counts num" },
          file.change !== "modified" ? h("span", { class: "faint" }, file.change === "added" ? "new file" : file.change) : null,
          file.added ? h("span", { class: "add" }, `+${file.added}`) : null, file.removed ? h("span", { class: "del" }, `−${file.removed}`) : null));
      const node = h("div", { class: "change" }, head, body);
      if (index === 0 && report.files.length <= 3) queueMicrotask(open);
      return node;
    }),
  ];
}

function reportChecks(task, report) {
  if (!report.check && !report.tests.length) return null;
  const tone = (outcome) => (outcome === "passed" ? "ok" : outcome === "failed" ? "bad" : "idle");
  const mark = (outcome) => icon(outcome === "passed" ? "checkCircle" : outcome === "failed" ? "xCircle" : "clock");
  const output = h("div");
  return [
    h("div", { class: "section-title" }, "Checks and tests"),
    h("div", { class: "report-list" },
      report.check ? h("div", { class: "row" }, h("span", { class: `status ${tone(report.check.status)}` }, mark(report.check.status)), h("span", { class: "grow truncate selectable" }, `Project check: ${report.check.command}`),
        h("button", { class: "small quiet", onclick: () => {
          if (output.childElementCount) return fill(output);
          reportFragment(task.id, "check.txt").then((result) => fill(output, h("pre", { class: "output selectable" }, result.text))).catch(() => toast("The check's output could not be read.", "error"));
        } }, "Output")) : null,
      output,
      report.tests.map((test) => h("div", { class: "row" }, h("span", { class: `status ${tone(test.outcome)}` }, mark(test.outcome)), h("span", { class: "grow truncate mono selectable", title: test.command }, test.command),
        h("span", { class: "faint" }, test.outcome === "unknown" ? "ran" : test.outcome)))),
  ];
}

function reportLog(task, report) {
  const part = report.parts.find((p) => p.name === "log");
  if (!part?.files.length) return null;
  const box = h("div");
  const button = h("button", { class: "small", onclick: () => {
    if (box.childElementCount) {
      fill(box);
      fill(button, icon("chevronRight", 14), "Show the activity log");
      return;
    }
    fill(box, h("div", { class: "note" }, "Reading…"));
    reportFragment(task.id, "log.md").then((result) => {
      fill(box, h("pre", { class: "output selectable report-log" }, result.text));
      fill(button, icon("chevronDown", 14), "Hide the activity log");
    }).catch(() => fill(box, h("div", { class: "note" }, "The log could not be read.")));
  } }, icon("chevronRight", 14), "Show the activity log");
  const size = part.files.reduce((n, f) => n + f.size, 0);
  return [h("div", { class: "section-title" }, "Activity log"), h("p", { class: "note report-note" }, `Every message and tool call, with what each was given, what it gave back and how long it took · ${Math.max(1, Math.round(size / 1024))} KB`), button, box];
}

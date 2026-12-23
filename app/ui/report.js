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

const reportKindLabel = { feature: "Feature", bugfix: "Bug fix", deploy: "Deploy", refactor: "Refactor", docs: "Docs", other: "Change" };
const reportLinkKind = { live: "Live", release: "Release", pr: "Pull request", preview: "Preview", other: "Link", commit: "Commit" };

/** Opens a web address in the user's own browser, through the daemon's open_for_user tool. */
const openReportLink = (url) => attempt(() => bridge.post("/tools/call/open_for_user", { args: { target: url, with: "browser" } }));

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
  const kind = report.work?.kind;
  // The diff of each file opens from the places changed as well as from the file list.
  const changes = reportChanges(task, report);
  const origin = report.origin ? `${report.origin.provider === "codex" ? "Codex" : "Claude"} session${report.origin.project ? ` in ${report.origin.project.split(/[\\/]/).filter(Boolean).pop()}` : ""}, started outside Switchyard` : "";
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
    h("div", { class: "report-head" },
      kind ? h("span", { class: "report-kind", title: report.work?.why ? `Read as ${reportKindLabel[kind].toLowerCase()}: ${report.work.why}` : "" }, reportKindLabel[kind] ?? kind) : null,
      h("div", { class: "report-headline selectable" }, report.headline)),
    origin ? h("p", { class: "note report-note" }, origin) : null,
    reportLinks(report),
    reportPictures(task, report),
    report.summary?.text ? h("div", { class: "report-summary selectable" }, markdown(report.summary.text)) : null,
    report.cause ? [h("div", { class: "section-title" }, "Cause"), h("p", { class: "selectable report-text" }, report.cause)] : null,
    kind === "bugfix" || (kind === "refactor" && report.locations?.length) ? reportLocations(report, changes.open) : null,
    reportDeploy(report),
    report.summary?.tryIt?.length ? [h("div", { class: "section-title" }, "What to test"), h("ol", { class: "report-try selectable" }, report.summary.tryIt.map((step) => h("li", null, step)))] : null,
    report.open?.length ? [h("div", { class: "section-title" }, "Left open"), h("ul", { class: "report-open selectable" }, report.open.map((item) => h("li", null, item)))] : null,
    reportOwnWords(report),
    h("dl", { class: "props report-facts" },
      facts("Agent", [report.agent, report.model, report.effort ? `${report.effort} effort` : ""].filter(Boolean).join(" · ")),
      facts("Took", report.durationMs ? minutes(report.durationMs) : null),
      facts("Tokens", report.tokens ? formatTokens(report.tokens) : null),
      facts("Cost", report.cost ? `$${report.cost.toFixed(2)} (agent's estimate)` : null),
      facts("Files", `${report.totals.files} changed · +${report.totals.added} −${report.totals.removed}`),
      facts("Check", report.check ? `${cap(report.check.status)}: ${report.check.command}` : null),
      facts("Summary by", report.summary?.by)),
    failed.length ? h("div", { class: "report-failed" }, icon("alert"), h("div", null, failed.map((part) => h("div", null, `${part.title}: ${part.note ?? "could not be made."}`)))) : null,
    reportHelpers(report),
    changes.nodes,
    report.commits.length ? [h("div", { class: "section-title" }, "Commits"), h("div", { class: "report-list" }, report.commits.map((c) => h("div", { class: "row" }, h("span", { class: "mono faint" }, c.sha), h("span", { class: "truncate selectable" }, c.subject))))] : null,
    reportChecks(task, report),
    reportCommands(report),
    reportLog(task, report),
  ];
}

/** The links the work left, the live ones first: each opens in the browser, and can be copied. */
function reportLinks(report) {
  const links = report.links ?? [];
  if (!links.length) return null;
  return h("div", { class: "report-links" }, links.map((link) =>
    h("div", { class: `report-link${link.kind === "live" ? " live" : ""}` },
      h("span", { class: "report-link-kind" }, reportLinkKind[link.kind] ?? "Link"),
      h("div", { class: "report-link-text" },
        h("button", { class: "link truncate", title: `Open ${link.url} in your browser`, onclick: () => openReportLink(link.url) }, link.label && link.label !== link.url ? link.label : link.url),
        link.label && link.label !== link.url ? h("span", { class: "faint truncate mono report-link-url selectable" }, link.url) : null),
      iconButton("copy", "Copy the address", () => copyText(link.url, "Address copied")))));
}

/** Where a bug fix (or a refactor) changed the code: each stretch of lines opens that file's diff at it. */
function reportLocations(report, openAt) {
  const locations = report.locations ?? [];
  if (!locations.length) return null;
  const byFile = new Map();
  for (const place of locations) byFile.set(place.path, [...(byFile.get(place.path) ?? []), place]);
  return [
    h("div", { class: "section-title" }, "Where it changed"),
    h("div", { class: "report-list" }, [...byFile].map(([path, places]) => h("div", { class: "row report-place" },
      h("span", { class: "mono truncate selectable", title: path }, path),
      h("span", { class: "report-place-lines" }, places.map((place) => h("button", { class: "link mono", title: `Show lines ${place.start}–${place.end} in the diff`, onclick: () => openAt(path, place.start) },
        place.start === place.end ? `${place.start}` : `${place.start}–${place.end}`)))))),
  ];
}

/** Where a deploy runs, its version and tags, and how to check that it is live. */
function reportDeploy(report) {
  const deploy = report.deploy;
  if (!deploy || (!deploy.where?.length && !deploy.tags?.length && !deploy.version && !deploy.check?.length)) return null;
  const facts = (label, value) => (value ? [h("dt", null, label), h("dd", { class: "selectable" }, value)] : null);
  return [
    h("div", { class: "section-title" }, "Where it runs"),
    h("dl", { class: "props report-deploy" },
      facts("Version", deploy.version),
      facts("Tags", deploy.tags?.join(", ")),
      facts("Runs on", deploy.where?.join("; "))),
    deploy.check?.length ? [h("div", { class: "report-subtitle" }, "How to check it is live"), h("ol", { class: "report-try selectable" }, deploy.check.map((step) => h("li", null, step)))] : null,
  ];
}

/** The agent's own last message, in full; a long one opens on request. */
function reportOwnWords(report) {
  const text = report.finalMessage?.trim();
  if (!text) return null;
  const long = text.length > 1400;
  const body = h("div", { class: `report-own selectable${long ? " clipped" : ""}` }, markdown(text));
  const more = long ? h("button", { class: "small quiet", onclick: () => {
    body.classList.toggle("clipped");
    fill(more, body.classList.contains("clipped") ? "Show all" : "Show less");
  } }, "Show all") : null;
  return [h("div", { class: "section-title" }, `In ${report.agent ?? "the agent"}'s own words`), body, more];
}

/** The tasks or sub-agents this work handed parts to, each in a line. */
function reportHelpers(report) {
  const helpers = report.helpers ?? [];
  if (!helpers.length) return null;
  return [
    h("div", { class: "section-title" }, `Helpers (${helpers.length})`),
    h("div", { class: "report-list" }, helpers.map((helper) => h("div", { class: "report-helper" },
      h("div", { class: "row" },
        helper.id ? h("button", { class: "link truncate", onclick: () => typeof select === "function" && select(helper.id) }, helper.title) : h("span", { class: "truncate" }, helper.title),
        h("span", { class: "faint" }, [helper.agent, helper.status, helper.files ? `${helper.files} ${helper.files === 1 ? "file" : "files"}` : ""].filter(Boolean).join(" · "))),
      helper.headline ? h("div", { class: "note selectable" }, helper.headline) : null))),
  ];
}

/** The commands that deployed, released, pushed or served something, with how each went. */
function reportCommands(report) {
  const commands = report.commands ?? [];
  if (!commands.length) return null;
  const tone = (outcome) => (outcome === "passed" ? "ok" : outcome === "failed" ? "bad" : "idle");
  return [
    h("div", { class: "section-title" }, "Commands that shipped or served"),
    h("div", { class: "report-list" }, commands.map((command) => {
      const output = h("div");
      return [h("div", { class: "row" },
        h("span", { class: `status ${tone(command.outcome)}` }, icon(command.outcome === "passed" ? "checkCircle" : command.outcome === "failed" ? "xCircle" : "clock")),
        h("span", { class: "grow truncate mono selectable", title: command.command }, command.command),
        command.output ? h("button", { class: "small quiet", onclick: () => fill(output, output.childElementCount ? null : h("pre", { class: "output selectable" }, command.output)) }, "Output") : null), output];
    })),
  ];
}

function reportPictures(task, report) {
  const shots = report.shots;
  if (!report.images.length) return shots?.note ? h("p", { class: "note report-shots-note" }, icon("camera", 14), shots.note) : null;
  const from = { before: "before", after: "after", auto: "taken by Switchyard", agent: "attached by the agent", page: "page", screen: "screen", file: "made by the agent" };
  return [
    h("div", { class: "section-title" }, `Screenshots (${report.images.length})`),
    h("div", { class: "report-gallery" }, report.images.map((image) => {
      const img = h("img", { alt: image.caption, class: "shot", title: "Click to open full size", onclick: () => img.src && openPicture(img.src, image.caption) });
      reportFragment(task.id, image.name).then((result) => { img.src = result.dataUrl; }).catch(() => img.replaceWith(h("div", { class: "note" }, "The picture could not be loaded.")));
      return h("figure", null, img, h("figcaption", { class: "note", title: image.caption }, image.caption, h("span", { class: "faint" }, ` · ${from[image.source] ?? image.source}`)));
    })),
    shots?.state === "taken" && shots.note ? h("p", { class: "note report-note" }, shots.note) : null,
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
    body.append(h("div", { class: `diff-line ${type === "+" ? "add" : type === "-" ? "del" : ""}`, "data-line": type === "-" ? null : newNo },
      h("span", { class: "no" }, type === "+" ? "" : oldNo++), h("span", { class: "no" }, type === "-" ? "" : newNo++), h("span", { class: "code" }, line)));
  }
  if (lines.length > 4000) body.append(h("div", { class: "diff-gap" }, `${lines.length - 4000} more lines in the report's folder`));
  if (!body.childElementCount) body.append(h("div", { class: "diff-gap" }, "No line changes to show."));
  return body;
}

/**
 * The files changed, each opening its diff. Returns the nodes and `open(path, line)`, which opens
 * one file's diff and scrolls to a line of it, for the places changed above.
 */
function reportChanges(task, report) {
  const openers = new Map();
  const open = (path, line) => openers.get(path)?.(line);
  if (!report.files.length) return { nodes: null, open };
  const hasDiff = report.parts.some((part) => part.name === "changes" && part.files.some((file) => file.name === "changes.diff"));
  const sections = new Map();
  const ready = hasDiff ? reportFragment(task.id, "changes.diff").then((result) => {
    for (const chunk of result.text.split(/^(?=diff --git )/m)) {
      const name = chunk.match(/^diff --git a\/.+? b\/(.+)$/m)?.[1];
      if (name) sections.set(name, chunk.split("\n"));
    }
  }) : Promise.resolve();
  const nodes = [
    h("div", { class: "section-title" }, `Files changed (${report.files.length})`),
    report.files.map((file, index) => {
      const body = h("div", { hidden: true });
      const chevron = h("span", null, icon("chevronRight", 14));
      const show = (wanted) => {
        if (!body.childElementCount) {
          fill(body, h("div", { class: "diff-gap" }, "Reading…"));
          return ready.then(() => fill(body, sections.has(file.path) ? reportFileDiff(sections.get(file.path)) : h("div", { class: "diff-gap" }, "Its diff is not in the report.")))
            .catch(() => fill(body, h("div", { class: "diff-gap" }, "The diff could not be read.")));
        }
        return Promise.resolve();
      };
      const toggle = () => {
        body.hidden = !body.hidden;
        fill(chevron, icon(body.hidden ? "chevronRight" : "chevronDown", 14));
        if (!body.hidden) void show();
      };
      openers.set(file.path, (line) => {
        body.hidden = false;
        fill(chevron, icon("chevronDown", 14));
        void show().then(() => {
          const row = [...body.querySelectorAll("[data-line]")].find((node) => Number(node.dataset.line) >= line);
          (row ?? body).scrollIntoView({ block: "center", behavior: "smooth" });
          if (row) {
            row.classList.add("flash");
            setTimeout(() => row.classList.remove("flash"), 1600);
          }
        });
      });
      const head = h("div", { class: "change-head", role: "button", tabindex: 0, title: file.path, onclick: toggle, onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(); } } },
        chevron, h("span", { class: "truncate" }, file.path),
        h("span", { class: "counts num" },
          file.change !== "modified" ? h("span", { class: "faint" }, file.change === "added" ? "new file" : file.change) : null,
          file.added ? h("span", { class: "add" }, `+${file.added}`) : null, file.removed ? h("span", { class: "del" }, `−${file.removed}`) : null));
      const node = h("div", { class: "change" }, head, body);
      if (index === 0 && report.files.length <= 3) queueMicrotask(toggle);
      return node;
    }),
  ];
  return { nodes, open };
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

// ---------------- reports of sessions started outside Switchyard ----------------

/** Reports of outside sessions (src/turnlog.ts), newest first, read now and then for the map and Today. */
const sessionReports = { list: [], at: 0, loading: null };

function loadSessionReports(force) {
  if (sessionReports.loading || (!force && Date.now() - sessionReports.at < 10_000)) return sessionReports.loading ?? Promise.resolve(sessionReports.list);
  sessionReports.at = Date.now();
  sessionReports.loading = bridge.get("/reports/sessions").then((data) => {
    sessionReports.list = Array.isArray(data?.reports) ? data.reports : [];
    return sessionReports.list;
  }).catch(() => sessionReports.list).finally(() => { sessionReports.loading = null; });
  return sessionReports.loading;
}

/** A session's report, over everything: it has no task to open it in. */
function openReportViewer(id, title) {
  const stub = { id, endedAt: undefined };
  openDialog((close) => [
    h("div", { class: "dialog-head" }, h("h1", { class: "grow truncate", id: "dialog-title" }, title || "Report"), iconButton("x", "Close (Esc)", close)),
    h("div", { class: "dialog-body" }, reportNodes(stub)),
  ], "report-dialog");
}

/** A line per report, each opening it. */
function sessionReportRows(list) {
  return h("div", { class: "report-list" }, list.map((brief) => h("div", { class: "row report-session-row" },
    brief.kind ? h("span", { class: "report-kind" }, reportKindLabel[brief.kind] ?? brief.kind) : null,
    h("button", { class: "link truncate grow", title: brief.headline, onclick: () => openReportViewer(brief.id, brief.title) }, brief.headline || brief.title),
    brief.pictures ? h("span", { class: "faint", title: `${brief.pictures} screenshots` }, icon("image", 14)) : null,
    brief.links?.some((link) => link.kind === "live") ? h("span", { class: "status ok", title: brief.links.find((link) => link.kind === "live").url }, "Live") : null,
    h("span", { class: "faint num" }, formatAgo(brief.at)))));
}

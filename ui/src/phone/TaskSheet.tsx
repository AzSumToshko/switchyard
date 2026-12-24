// One task: what it is doing, what it asks, the conversation, its report and pictures, and
// everything that can be done to it.
import { cap } from "../lib/format";
import { canOpenLink, linesOf, placesByFile, WORK_KIND } from "../lib/report";
import type { Made, ReportView, TaskDetail } from "./api";
import { AskCard } from "./Asks";
import { Approval, Clip, Composer, Fact, gap8, join, PictureTile, Sheet, ToggleRow, WaitList, Who } from "./parts";
import { clearPictures, picturesOf } from "./pictures";
import { saveTemplate } from "./prompts";
import { act, ask, flipExpanded, menu, openCommit, openDiff, openTask, setCompose, setOpen, written, type Open, type OpenTask, type Ui } from "./state";
import { changeAndRun, sendFindings } from "./Steering";
import { ago, count, span, STATUS, taskTone, tokens } from "./words";
import { PicturePick } from "./Writing";

const opened = (made: Made | undefined) => { if (made && made.id) void openTask(made.id); };

// ---- a finished task's report (src/report.ts): what it did, its links, the screenshots taken for it, how to try it ----
const LINK: Record<string, string> = { live: "Live", release: "Release", pr: "Pull request", preview: "On the computer", other: "Link", commit: "Commit" };

/** One link: a button that opens the browser, or only its text when it is not a secure address. A dev server's (localhost) runs on the computer, not here. */
function ReportLink({ link }: { link: NonNullable<ReportView["links"]>[number] }) {
  const lines = <><small>{LINK[link.kind] ?? "Link"}</small><b>{link.label || link.url}</b><small>{link.url}</small></>;
  const className = "link" + (link.kind === "live" ? " live" : "");
  return link.url.startsWith("https://") && canOpenLink(link.url) ? <button className={className} onClick={() => window.open(link.url, "_blank", "noopener")}>{lines}</button> : <div className={className}>{lines}</div>;
}

const Steps = ({ title, items }: { title: string; items?: string[] }) => (items?.length ? <><div className="sub">{title}</div><ol className="try">{items.map((item, index) => <li key={index}>{item}</li>)}</ol></> : null);

/** `own`: the report is the whole page (an outside session's), so it has no heading and shows every picture. */
function ReportCard({ s, t, own }: { s: Ui; t: { id: string; report?: ReportView | null }; own?: boolean }) {
  const r = t.report;
  if (!r) return null;
  const head = own ? null : <h2>Report</h2>;
  const make = () => void act("POST", "/tasks/" + t.id + "/report/regenerate", {}, "Making the report").then((result) => { if (result !== undefined) void openTask(t.id, true); });
  if (r.state === "none") return <>{head}<div className="card"><div className="m">No report was made for this task. It collects what changed, pictures of the result and the checks.</div><div className="btns"><button className="b" onClick={make}>Make a report</button></div></div></>;
  if (r.state === "pending" || r.state === "building") return <>{head}<div className="card report"><div className="t">Making the report…</div>{r.headline ? <div className="m">{r.headline}</div> : null}</div></>;
  // The pictures the task page already shows are not repeated; the ones taken for the report are.
  const pictures = (r.images || []).filter((image) => own || image.source === "auto");
  const deploy = r.deploy && (r.deploy.where?.length || r.deploy.tags?.length || r.deploy.version || r.deploy.check?.length) ? r.deploy : null;
  const places = r.work === "bugfix" || r.work === "refactor" ? placesByFile(r.locations) : [];
  const totals = r.totals || { files: 0, added: 0, removed: 0 };
  const failedTests = (r.tests || []).filter((test) => test.outcome === "failed").length;
  const facts = join([
    totals.files ? count(totals.files, "file") + " · +" + totals.added + " −" + totals.removed : "No file changes",
    r.check ? "check " + r.check.status : "",
    r.tests && r.tests.length ? count(r.tests.length, "test run") + (failedTests ? ", " + failedTests + " failed" : "") : "",
  ]);
  return (
    <>{head}
      <div className="card report">
        {r.work ? <span className="kind">{WORK_KIND[r.work]}</span> : null}
        <div className="head">{r.headline}</div>
        <div className="m">{facts}</div>
        {r.links?.length ? <div className="links">{r.links.map((link) => <ReportLink key={link.url} link={link} />)}</div> : null}
        {pictures.length ? <div className="pics">{pictures.map((image) => <PictureTile key={image.name} src={"/api/tasks/" + t.id + "/report/file?name=" + encodeURIComponent(image.name)} caption={image.caption} />)}</div>
          : r.shots?.state === "none" ? <div className="m" style={gap8}>{r.shots.note}</div> : null}
        {r.summary ? <div className="text">{r.summary}</div> : null}
        {r.cause ? <><div className="sub">Cause</div><div className="text">{r.cause}</div></> : null}
        {places.length ? <><div className="sub">Where it changed</div><div className="m places">{places.map(([path, list]) => <div key={path}>{path + ":" + list.map(linesOf).join(", ")}</div>)}</div></> : null}
        {deploy ? <><div className="sub">Where it runs</div><div className="m">{join([deploy.version ? "Version " + deploy.version : "", (deploy.tags || []).join(", "), (deploy.where || []).join("; ")])}</div><Steps title="How to check it is live" items={deploy.check} /></> : null}
        <Steps title="What to test" items={r.tryIt} />
        <Steps title="Left open" items={r.open} />
        {r.finalMessage ? <><div className="sub">{"In " + (r.agent || "the agent") + "'s own words"}</div><div className="own"><Clip s={s} name={"own" + t.id} text={r.finalMessage} /></div></> : null}
        {r.helpers?.length ? <><div className="sub">Helpers</div><div className="m">{r.helpers.map((helper, index) => <div key={index}>{helper.title + (helper.headline ? ": " + helper.headline : "")}</div>)}</div></> : null}
        {(r.failed || []).length ? <div className="m warn" style={{ marginTop: "8px" }}>{(r.failed || []).join(" ")}</div> : null}
        <div className="btns"><button className="b" onClick={() => window.open("/api/tasks/" + t.id + "/report/file?name=report.html", "_blank")}>Full report</button><button className="b quiet" onClick={make}>Make again</button></div>
      </div></>
  );
}

/** The report of a session started outside Switchyard, which has no task to show it under. */
export function ReportSheet({ s, open }: { s: Ui; open: Open & { kind: "report" } }) {
  const r = open.report;
  if (r === "loading") return <Sheet title="Report"><div className="empty">Loading…</div></Sheet>;
  if (!r) return <Sheet title="Report"><div className="empty">This report is no longer kept.</div></Sheet>;
  return <Sheet title={r.title || "Report"}><ReportCard s={s} t={{ id: open.id, report: r }} own /></Sheet>;
}

export function TaskSheet({ s, open }: { s: Ui; open: OpenTask }) {
  if (open.loading) return <Sheet title="Task"><div className="empty">Loading…</div></Sheet>;
  const state = s.state!;
  const t = open.task;
  const compose = s.compose;
  const post = (verb: string, body?: unknown, done?: string) => act("POST", `/tasks/${t.id}/${verb}`, body || {}, done).then((result) => { if (result !== undefined) void openTask(t.id, true); });
  const working = t.status === "running" || t.status === "needs_approval";
  const paused = t.status === "paused";
  const waitingCopy = Boolean(t.worktree && t.worktree.state === "active" && !t.canStop);
  const agentName = (id: string) => state.agents.find((a) => a.id === id)?.label || cap(id);
  const others = state.agents.filter((a) => a.available);

  const stopIt = () => ask("Stop this task? It finishes the step it is on and stops.", "Stop task", () => post("cancel", {}, "Stopping"));
  const pauseIt = () => void post("pause", {}, "Paused");
  // The words and the pictures go together, and are kept here when they did not arrive.
  const say = async (verb: string, text: string | undefined, done: string) => {
    const pictures = picturesOf(t.id);
    if (pictures === null || (pictures && !text && !written(t.id))) return;
    if ((await act("POST", `/tasks/${t.id}/${verb}`, { text, pictures }, done)) === undefined) return;
    setCompose(t.id, "");
    clearPictures(t.id);
    void openTask(t.id, true);
  };
  const resumeIt = () => void say("unpause", (compose[t.id] || "").trim() || undefined, "Resumed");
  const rerun = () => menu("Run it again", [
    { label: "Change the task first", run: () => changeAndRun(t) },
    { label: "With " + agentName(t.agent), tone: "go", run: () => act<Made>("POST", `/tasks/${t.id}/rerun`, {}, "Started again").then(opened) },
    ...others.filter((a) => a.id !== t.agent).map((a) => ({ label: "With " + a.label, run: () => act<Made>("POST", `/tasks/${t.id}/rerun`, { agent: a.id }, "Started with " + a.label).then(opened) }))]);
  const review = () => setOpen({ kind: "review", id: t.id, title: t.title });
  const looping = Boolean(t.pipeline && ["building", "reviewing", "fixing"].includes(t.pipeline.state));
  const endLoop = () => ask("End the review loop? The task finishes the step it is on and is not reviewed again.", "End the loop", () => post("stop-loop", {}, "The loop ends after this step"));
  const capture = (kind: "page" | "screen") => void post("capture", { kind, target: kind === "page" ? (compose["url" + t.id] || "").trim() || undefined : undefined }, kind === "screen" ? "Screen photographed" : "Page photographed");
  const send = (verb: string, done: string) => { const text = written(t.id); if (text) void say(verb, text, done); };
  // An address an agent's work gave is opened only when it is a plain https one.
  const pullRequest = t.committed?.pullRequest;

  // The one or two things that matter now, pinned at the bottom.
  const actions = t.canResume ? <button className="b go" onClick={() => void post("resume", {}, "Continuing")}>Continue the work</button>
    : paused ? <><button className="b no" onClick={stopIt}>Stop</button><button className="b go" onClick={resumeIt}>Resume</button></>
    : t.status === "scheduled" ? <><button className="b no" onClick={stopIt}>Stop</button><button className="b go" onClick={() => void post("start", {}, "Starting now")}>Start now</button></>
    : waitingCopy ? <>
        <button className="b no" onClick={() => ask("Discard this work? It cannot be brought back.", "Discard", () => post("discard", {}, "Discarded"))}>Discard</button>
        <button className="b go" onClick={() => void post("apply", {}, "Applied to the project")}>Apply to project</button></>
    : t.canStop ? <><button className="b" onClick={pauseIt}>Pause</button><button className="b no" onClick={stopIt}>Stop</button></>
    : t.reviewOf && t.status === "done" && t.output ? <button className="b go" onClick={() => void sendFindings(t)}>Send the findings back</button>
    : t.canRerun ? <button className="b" onClick={rerun}>{t.status === "failed" ? "Try again" : "Run again"}</button> : null;

  // Everything that can be done to it, in one place.
  const controls = [
    t.canPause && !paused ? <button key="pause" className="b" onClick={pauseIt}>Pause</button> : null,
    paused ? <button key="resume" className="b go" onClick={resumeIt}>Resume</button> : null,
    t.canStop ? <button key="stop" className="b no" onClick={stopIt}>Stop</button> : null,
    t.canStop && (working || paused) ? <button key="kill" className="b no" onClick={() => ask("Kill it now? Its agent and everything it started end at once, mid-step. Use this when Stop does not work.", "Kill", () => post("kill", {}, "Killed"))}>Kill now</button> : null,
    t.canRerun ? <button key="rerun" className="b" onClick={rerun}>Run again</button> : null,
    looping ? <button key="loop" className="b" onClick={endLoop}>End the review loop</button> : null,
    t.prompt.length < 8000 && !t.reviewOf && <button key="template" className="b" onClick={() => saveTemplate(t.prompt, t.kind ?? "")}>Save as template</button>,
    t.canReview ? <button key="review" className="b" onClick={review}>Have it reviewed</button> : null,
    t.changes || t.worktree ? <button key="diff" className="b" onClick={() => void openDiff(t)}>See the changes</button> : null,
    t.canCommit ? <button key="commit" className="b" onClick={() => void openCommit(t)}>Commit</button> : null,
    pullRequest ? <button key="pr" className="b" onClick={() => { if (pullRequest.startsWith("https://")) window.open(pullRequest, "_blank"); }}>Pull request</button> : null,
  ].filter(Boolean);

  // The conversation: what was said to it, what it answered, what it did. Its thinking is left out.
  const log = (t.log || []).filter((entry) => entry.type !== "thought");
  const shown = s.expanded["log" + t.id] ? log : log.slice(-30);
  const hasText = log.some((entry) => entry.type === "text");
  const chat = (
    <div className="chat">
      {log.length > shown.length ? <button className="more" onClick={() => flipExpanded("log" + t.id)}>{"Show " + (log.length - shown.length) + " earlier"}</button> : null}
      {shown.map((entry, index) => entry.type === "user" || entry.type === "text" ? <div key={log.length - shown.length + index} className={"msg " + entry.type}>{entry.text}</div>
        : <div key={log.length - shown.length + index} className={"msg " + entry.type} title={entry.text}>{(entry.type === "tool" ? (entry.status === "failed" ? "✕ " : entry.status === "completed" ? "✓ " : "… ") : "") + entry.text}</div>)}
    </div>
  );

  const pictures: [string, string][] = [
    ...(t.shots && t.shots.before ? [["/api/tasks/" + t.id + "/shot/before", "Before"] as [string, string]] : []),
    ...(t.shots && t.shots.after ? [["/api/tasks/" + t.id + "/shot/after", "After"] as [string, string]] : []),
    ...(t.images || []).slice().reverse().map((image): [string, string] => ["/api/tasks/" + t.id + "/images/" + encodeURIComponent(image.file), image.caption || image.file]),
  ];
  // Not started yet: what is written is added to its instructions (src/hub.ts, interrupt).
  const unstarted = t.status === "scheduled" && !t.turns;
  const composeLabel = unstarted ? "Add to its instructions" : working ? "Tell it something now" : paused ? "Resume with a message (optional)" : t.canMessage ? "Follow up" : "";
  const settings = join([t.model, t.effort ? t.effort + " effort" : "", t.mode]);
  const asks = t.permissions === "ask";
  const asked = <div className="card"><Clip s={s} name={"ask" + t.id} text={t.prompt} /></div>;
  return (
    <Sheet title={t.title || "Task"} actions={actions}>
      <div className={"card" + (paused ? " attn" : "")}><div className="row"><Who id={t.agent} /><div className="grow">
        <div className="t">{t.status === "scheduled" ? t.scheduledReason || "Waiting to start" : t.limitHit && !t.canStop ? "Stopped by a usage limit" : paused ? "Paused" : t.phase === "checking" ? "Running the project's check" : STATUS[t.status] || t.status}</div>
        <div className="m">{join([agentName(t.agent), t.project, t.kind, t.runAt && t.status === "scheduled" ? "starts in " + span(t.runAt - Date.now()) : ""])}</div></div>
        <span className={"dot " + taskTone(t)} /></div>
        {paused ? <div className="m" style={{ marginTop: "8px" }}>Its session is kept. Resume it as it was, or with a message saying what to do differently.</div> : null}</div>
      {t.pendingPermission ? <Approval taskId={t.id} p={t.pendingPermission} /> : null}
      {(state.asks ?? []).filter((one) => one.taskId === t.id).map((one) => <AskCard key={one.id} s={s} ask={one} bare />)}
      <WaitList waits={t.waits} agent={null} />
      {t.canResume ? <div className="card attn"><div className="t">{cap(t.agent) + " ran out of quota before it finished"}</div><div className="m">Continue it in the same session. If the limit has not reset yet, it waits and continues by itself.</div></div> : null}
      {t.error ? <div className="card"><div className="t bad">Error</div><div className="m">{t.error}</div></div> : null}
      {t.pipeline ? <div className="card"><div className="t">{"Reviewed by " + t.pipeline.reviewer}</div><div className="m">{"Round " + t.pipeline.round + " of " + t.pipeline.maxRounds + " · " + t.pipeline.state + (t.pipeline.note ? " · " + t.pipeline.note : "")}</div></div> : null}
      {t.check ? <div className="card"><div className={"t " + (t.check.status === "passed" ? "okc" : "bad")}>{"Check " + t.check.status}</div><div className="m">{t.check.command}</div>{t.check.output && t.check.status !== "passed" ? <Clip s={s} name={"check" + t.id} text={t.check.output} /> : null}</div> : null}
      {t.worktree ? <div className={"card" + (waitingCopy ? " attn" : "")}><div className="t">{t.worktree.state === "active" ? "Work waiting in an isolated copy" : "Isolated copy " + t.worktree.state}</div><div className="m">{t.worktree.summary || ""}</div></div> : null}
      {t.committed ? <div className="card"><div className="t okc">{"Committed " + t.committed.sha.slice(0, 8)}</div><div className="m">{join(["on " + t.committed.branch, t.committed.pushed ? "pushed" : "not pushed", t.committed.pullRequest ? "pull request opened" : ""])}</div></div> : null}
      {composeLabel ? <><h2>{composeLabel}</h2><Composer s={s} name={t.id} placeholder={unstarted ? "It reads this together with the task when it starts" : working ? "It stops what it is doing, reads this, and carries on" : paused ? "What to do differently, or leave it empty" : "Send a follow-up to " + agentName(t.agent)} />
        <PicturePick where={t.id} />
        {working || !paused ? <div className="btns">{unstarted ? <button className="b go" onClick={() => send("interrupt", "Added")}>Add</button> : working
          ? <button className="b go" onClick={() => send("interrupt", "Sent. It reads it now")}>Interrupt and send</button>
          : <button className="b go" onClick={() => send("message", "Sent")}>Send</button>}</div> : null}</> : null}
      <ReportCard s={s} t={t} />
      {pictures.length ? <><h2>{"Pictures (" + pictures.length + ")"}</h2><div className="pics">{pictures.map(([src, caption]) => <PictureTile key={src} src={src} caption={caption} />)}</div></> : null}
      {t.output && !hasText ? <><h2>Answer</h2><div className="card"><Clip s={s} name={"out" + t.id} text={t.output} /></div></> : null}
      {log.length ? <><h2>Conversation</h2>{chat}</> : <><h2>Asked</h2>{asked}</>}
      {t.canCapture ? <><h2>Take a picture</h2>
        <input type="url" placeholder="Page address (found by itself if empty)" value={compose["url" + t.id] || ""} aria-label="Address to photograph" onChange={(event) => setCompose("url" + t.id, event.target.value)} />
        <div className="btns"><button className="b" onClick={() => capture("page")}>The page</button>{state.screen ? <button className="b" onClick={() => capture("screen")}>The screen</button> : null}</div></> : null}
      {controls.length ? <><h2>Control</h2><div className="grid">{controls}</div></> : null}
      <h2>Settings</h2>
      <div className="card">
        {t.canStop || t.canMessage ? <ToggleRow title="Ask me before it acts" text={asks ? "It waits for your answer before it runs commands or edits files." : "It runs commands and edits files without asking."} on={asks} flip={() => void post("permissions", { mode: asks ? "allow" : "ask" }, asks ? "It will not ask" : "It will ask you first")} /> : null}
        <Fact label="Model" value={settings} /><Fact label="Used" value={tokens(t.usage && t.usage.totalTokens)} /><Fact label="Turns" value={t.turns ? String(t.turns) : ""} /><Fact label="Started" value={t.startedAt ? ago(t.startedAt) : ""} />
        <Fact label="Files" value={t.files && t.files.length ? t.files.slice(0, 12).join(", ") + (t.files.length > 12 ? " and " + (t.files.length - 12) + " more" : "") : ""} />
      </div>
      {t.children && t.children.length ? <><h2>Agents it started</h2>{t.children.map((c) => <div key={c.id} className="card tap" role="button" tabIndex={0} onClick={() => void openTask(c.id)}>
        <div className="row"><Who id={c.agent} /><div className="grow"><div className="t one">{c.title}</div><div className="m one">{(c.review ? "Review · " : "") + (STATUS[c.status] || c.status)}</div></div><span className={"dot " + taskTone(c)} /></div></div>)}</> : null}
      {t.compare && t.compare.length ? <><h2>Racing against</h2>{t.compare.map((c) => <div key={c.id} className="card tap" role="button" tabIndex={0} onClick={() => void openTask(c.id)}>
        <div className="row"><Who id={c.agent} /><div className="grow"><div className="t">{agentName(c.agent)}</div><div className="m">{STATUS[c.status] || c.status}</div></div><span className={"dot " + taskTone(c)} /></div></div>)}</> : null}
      {log.length ? <><h2>Asked</h2>{asked}</> : null}
    </Sheet>
  );
}

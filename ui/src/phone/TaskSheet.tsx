// One task: what it is doing, what it asks, the conversation, its report and pictures, and
// everything that can be done to it.
import { cap } from "../lib/format";
import type { Made, ReportView, TaskDetail } from "./api";
import { Approval, Clip, Composer, Fact, join, PictureTile, Sheet, ToggleRow, WaitList, Who } from "./parts";
import { act, ask, flipExpanded, menu, openCommit, openDiff, openTask, seenKind, setCompose, written, type OpenTask, type Ui } from "./state";
import { ago, count, span, STATUS, taskTone, tokens } from "./words";

const opened = (made: Made | undefined) => { if (made && made.id) void openTask(made.id); };

// ---- a finished task's report (src/report.ts): its summary, how to try it, and the pictures taken for it ----
function ReportCard({ t }: { t: TaskDetail }) {
  const r: ReportView | null | undefined = t.report;
  if (!r) return null;
  const make = () => void act("POST", "/tasks/" + t.id + "/report/regenerate", {}, "Making the report").then((result) => { if (result !== undefined) void openTask(t.id, true); });
  if (r.state === "none") return <><h2>Report</h2><div className="card"><div className="m">No report was made for this task. It collects what changed, pictures of the result and the checks.</div><div className="btns"><button className="b" onClick={make}>Make a report</button></div></div></>;
  if (r.state === "pending" || r.state === "building") return <><h2>Report</h2><div className="card report"><div className="t">Making the report…</div>{r.headline ? <div className="m">{r.headline}</div> : null}</div></>;
  // The pictures the task page already shows are not repeated; the ones taken for the report are.
  const own = (r.images || []).filter((image) => image.source === "auto");
  const totals = r.totals || { files: 0, added: 0, removed: 0 };
  const failedTests = (r.tests || []).filter((test) => test.outcome === "failed").length;
  const facts = join([
    totals.files ? count(totals.files, "file") + " · +" + totals.added + " −" + totals.removed : "No file changes",
    r.check ? "check " + r.check.status : "",
    r.tests && r.tests.length ? count(r.tests.length, "test run") + (failedTests ? ", " + failedTests + " failed" : "") : "",
  ]);
  return (
    <><h2>Report</h2>
      <div className="card report">
        <div className="head">{r.headline}</div>
        <div className="m">{facts}</div>
        {r.summary ? <div className="text">{r.summary}</div> : null}
        {r.tryIt && r.tryIt.length ? <><div className="sub">How to try it</div><ol className="try">{r.tryIt.map((step, index) => <li key={index}>{step}</li>)}</ol></> : null}
        {(r.failed || []).length ? <div className="m warn" style={{ marginTop: "8px" }}>{(r.failed || []).join(" ")}</div> : null}
        {own.length ? <div className="pics">{own.map((image) => <PictureTile key={image.name} src={"/api/tasks/" + t.id + "/report/file?name=" + encodeURIComponent(image.name)} caption={image.caption} />)}</div> : null}
        <div className="btns"><button className="b" onClick={() => window.open("/api/tasks/" + t.id + "/report/file?name=report.html", "_blank")}>Full report</button><button className="b quiet" onClick={make}>Make again</button></div>
      </div></>
  );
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
  const resumeIt = () => void post("unpause", { text: (compose[t.id] || "").trim() || undefined }, "Resumed").then(() => setCompose(t.id, ""));
  const rerun = () => menu("Run it again", [
    { label: "With " + agentName(t.agent), tone: "go", run: () => act<Made>("POST", `/tasks/${t.id}/rerun`, {}, "Started again").then(opened) },
    ...others.filter((a) => a.id !== t.agent).map((a) => ({ label: "With " + a.label, run: () => act<Made>("POST", `/tasks/${t.id}/rerun`, { agent: a.id }, "Started with " + a.label).then(opened) }))]);
  const review = () => menu("Who should review it?", [
    { label: "Choose automatically", tone: "go", run: () => act<Made>("POST", `/tasks/${t.id}/review`, {}, "Review started").then(opened) },
    ...others.map((a) => ({ label: a.label, run: () => act<Made>("POST", `/tasks/${t.id}/review`, { agent: a.id }, "Review started").then(opened) }))]);
  const capture = (kind: "page" | "screen") => void post("capture", { kind, target: kind === "page" ? (compose["url" + t.id] || "").trim() || undefined : undefined }, kind === "screen" ? "Screen photographed" : "Page photographed");
  // The message is sent and the box emptied, whether or not it arrived (as the page always did).
  const send = (verb: string, done: string) => { const text = written(t.id); if (text) void post(verb, { text }, done).then(() => setCompose(t.id, "")); };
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
    : t.canRerun ? <button className="b" onClick={rerun}>Run again</button> : null;

  // Everything that can be done to it, in one place.
  const controls = [
    t.canPause && !paused ? <button key="pause" className="b" onClick={pauseIt}>Pause</button> : null,
    paused ? <button key="resume" className="b go" onClick={resumeIt}>Resume</button> : null,
    t.canStop ? <button key="stop" className="b no" onClick={stopIt}>Stop</button> : null,
    t.canStop && (working || paused) ? <button key="kill" className="b no" onClick={() => ask("Kill it now? Its agent and everything it started end at once, mid-step. Use this when Stop does not work.", "Kill", () => post("kill", {}, "Killed"))}>Kill now</button> : null,
    t.canRerun ? <button key="rerun" className="b" onClick={rerun}>Run again</button> : null,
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
  const composeLabel = working ? "Tell it something now" : paused ? "Resume with a message (optional)" : t.canMessage ? "Follow up" : "";
  const settings = join([t.model, t.effort ? t.effort + " effort" : "", t.mode]);
  const asks = t.permissions === "ask";
  const asked = <div className="card"><Clip s={s} name={"ask" + t.id} text={t.prompt} /></div>;
  return (
    <Sheet title={t.title || "Task"} actions={actions}>
      <div className={"card" + (paused ? " attn" : "")}><div className="row"><Who id={t.agent} /><div className="grow">
        <div className="t">{t.status === "scheduled" ? t.scheduledReason || "Waiting to start" : t.limitHit && !t.canStop ? "Stopped by a usage limit" : paused ? "Paused" : t.phase === "checking" ? "Running the project's check" : STATUS[t.status] || t.status}</div>
        <div className="m">{join([agentName(t.agent), t.project, seenKind(open), t.runAt && t.status === "scheduled" ? "starts in " + span(t.runAt - Date.now()) : ""])}</div></div>
        <span className={"dot " + taskTone(t)} /></div>
        {paused ? <div className="m" style={{ marginTop: "8px" }}>Its session is kept. Resume it as it was, or with a message saying what to do differently.</div> : null}</div>
      {t.pendingPermission ? <Approval taskId={t.id} p={t.pendingPermission} /> : null}
      <WaitList waits={t.waits} agent={null} />
      {t.canResume ? <div className="card attn"><div className="t">{cap(t.agent) + " ran out of quota before it finished"}</div><div className="m">Continue it in the same session. If the limit has not reset yet, it waits and continues by itself.</div></div> : null}
      {t.error ? <div className="card"><div className="t bad">Error</div><div className="m">{t.error}</div></div> : null}
      {t.pipeline ? <div className="card"><div className="t">{"Reviewed by " + t.pipeline.reviewer}</div><div className="m">{"Round " + t.pipeline.round + " of " + t.pipeline.maxRounds + " · " + t.pipeline.state + (t.pipeline.note ? " · " + t.pipeline.note : "")}</div></div> : null}
      {t.check ? <div className="card"><div className={"t " + (t.check.status === "passed" ? "okc" : "bad")}>{"Check " + t.check.status}</div><div className="m">{t.check.command}</div>{t.check.output && t.check.status !== "passed" ? <Clip s={s} name={"check" + t.id} text={t.check.output} /> : null}</div> : null}
      {t.worktree ? <div className={"card" + (waitingCopy ? " attn" : "")}><div className="t">{t.worktree.state === "active" ? "Work waiting in an isolated copy" : "Isolated copy " + t.worktree.state}</div><div className="m">{t.worktree.summary || ""}</div></div> : null}
      {t.committed ? <div className="card"><div className="t okc">{"Committed " + t.committed.sha.slice(0, 8)}</div><div className="m">{join(["on " + t.committed.branch, t.committed.pushed ? "pushed" : "not pushed", t.committed.pullRequest ? "pull request opened" : ""])}</div></div> : null}
      {composeLabel ? <><h2>{composeLabel}</h2><Composer s={s} name={t.id} placeholder={working ? "It stops what it is doing, reads this, and carries on" : paused ? "What to do differently, or leave it empty" : "Send a follow-up to " + agentName(t.agent)} />
        {working || !paused ? <div className="btns">{working
          ? <button className="b go" onClick={() => send("interrupt", "Sent. It reads it now")}>Interrupt and send</button>
          : <button className="b go" onClick={() => send("message", "Sent")}>Send</button>}</div> : null}</> : null}
      <ReportCard t={t} />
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

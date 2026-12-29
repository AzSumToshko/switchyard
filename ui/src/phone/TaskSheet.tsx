// One task: what it is doing, what it asks, the conversation, its report and pictures, and
// everything that can be done to it.
import { cap, RELAYED } from "../lib/format";
import { canOpenLink, linesOf, placesByFile, WORK_KIND } from "../lib/report";
import type { Made, ReportView, TaskDetail } from "./api";
import { AskCard } from "./Asks";
import { Approval, Clip, Composer, Fact, gap8, join, PictureTile, Sheet, ToggleRow, WaitList, Who } from "./parts";
import { clearPictures, picturesOf } from "./pictures";
import { saveTemplate } from "./prompts";
import { act, ask, flipExpanded, menu, openCommit, openTask, setCompose, written, type Open, type OpenTask, type Ui } from "./state";
import { changeAndRun } from "./Steering";
import { ago, count, lasted, span, STATUS, taskTone, tokens } from "./words";
import { PicturePick } from "./Writing";
import { ChangesCard } from "./Changes";
import { FindingsCard, LoopCard, openReview, openRivals } from "./Deciding";
import { DoingNow, OwnSteps } from "./Output";
import { money, openChanges, openOutput } from "./see";
import { pressKey } from "../lib/keys";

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
function ReportCard({ s, t, own }: { s: Ui; t: { id: string; title?: string; report?: ReportView | null }; own?: boolean }) {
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
    r.durationMs ? "took " + lasted(r.durationMs) : "", tokens(r.tokens), money(r.cost),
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
        {places.length ? <><div className="sub">Where it changed</div><div className="m places">{places.map(([path, list]) => own ? <div key={path}>{path + ":" + list.map(linesOf).join(", ")}</div>
          : <button key={path} className="placelink" onClick={() => openChanges({ id: t.id, title: t.title || r.title || "" }, path)}>{path + ":" + list.map(linesOf).join(", ")}</button>)}</div></> : null}
        {deploy ? <><div className="sub">Where it runs</div><div className="m">{join([deploy.version ? "Version " + deploy.version : "", (deploy.tags || []).join(", "), (deploy.where || []).join("; ")])}</div><Steps title="How to check it is live" items={deploy.check} /></> : null}
        <Steps title="What to test" items={r.tryIt} />
        <Steps title="Left open" items={r.open} />
        {r.finalMessage ? <><div className="sub">{"In " + (r.agent || "the agent") + "'s own words"}</div><div className="own"><Clip s={s} name={"own" + t.id} text={r.finalMessage} /></div></> : null}
        {r.helpers?.length ? <><div className="sub">Helpers</div><div className="m">{r.helpers.map((helper, index) => { const id = helper.id; const text = helper.title + (helper.headline ? ": " + helper.headline : ""); return id && !own ? <button key={index} className="placelink" onClick={() => void openTask(id)}>{text}</button> : <div key={index}>{text}</div>; })}</div></> : null}
        {r.tests?.length ? <><div className="sub">Tests it ran</div><div className="m">{r.tests.map((test, index) => <div key={index}><span className={test.outcome === "failed" ? "bad" : test.outcome === "passed" ? "okc" : ""}>{test.outcome === "passed" ? "✓ " : test.outcome === "failed" ? "✕ " : "· "}</span>{(test.command || "Tests") + (test.outcome === "passed" || test.outcome === "failed" ? " " + test.outcome : "")}</div>)}</div></> : null}
        {r.commits?.length ? <><div className="sub">Commits</div><div className="m">{r.commits.map((c) => <div key={c.sha}>{c.sha.slice(0, 8) + " " + c.subject}</div>)}</div></> : null}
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
    : t.canRerun ? <button className="b" onClick={rerun}>{t.status === "failed" ? "Try again" : "Run again"}</button> : null;

  // Everything that can be done to it, in one place.
  const controls = [
    t.canPause && !paused ? <button key="pause" className="b" onClick={pauseIt}>Pause</button> : null,
    paused ? <button key="resume" className="b go" onClick={resumeIt}>Resume</button> : null,
    t.canStop ? <button key="stop" className="b no" onClick={stopIt}>Stop</button> : null,
    t.canStop && (working || paused) ? <button key="kill" className="b no" onClick={() => ask("Kill it now? Its agent and everything it started end at once, mid-step. Use this when Stop does not work.", "Kill", () => post("kill", {}, "Killed"))}>Kill now</button> : null,
    t.canRerun ? <button key="rerun" className="b" onClick={rerun}>Run again</button> : null,
    t.prompt.length < 8000 && !t.reviewOf && <button key="template" className="b" onClick={() => saveTemplate(t.prompt, t.kind ?? "")}>Save as template</button>,
    t.canReview ? <button key="review" className="b" onClick={() => openReview(t)}>Have it reviewed</button> : null,
    t.changes || t.worktree ? <button key="diff" className="b" onClick={() => openChanges(t)}>See the changes</button> : null,
    t.canCommit ? <button key="commit" className="b" onClick={() => void openCommit(t)}>Commit</button> : null,
    pullRequest ? <button key="pr" className="b" onClick={() => { if (pullRequest.startsWith("https://")) window.open(pullRequest, "_blank", "noopener"); }}>Pull request</button> : null,
  ].filter(Boolean);

  // The end of the conversation; the whole of it, with what each step did, is a page of its own (Output.tsx).
  const log = (t.log || []).filter((entry) => entry.type !== "thought");
  const shown = log.slice(-8);
  const hasText = log.some((entry) => entry.type === "text");
  const chat = (
    <div className="chat">
      {shown.map((entry, index) => entry.from ? <div key={log.length - shown.length + index} className="msg info">{"↻ " + (RELAYED[entry.from] ?? "A message from Switchyard")}</div> : entry.type === "user" || entry.type === "text" ? <div key={log.length - shown.length + index} className={"msg " + entry.type}>{entry.text}</div>
        : <div key={log.length - shown.length + index} className={"msg " + entry.type} title={entry.text}>{(entry.type === "tool" ? (entry.status === "failed" ? "✕ " : entry.status === "completed" ? "✓ " : "… ") : "") + entry.text}</div>)}
      <button className="b" onClick={() => openOutput(t)}>{t.canStop ? "Follow the whole conversation" : "Read the whole conversation"}</button>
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
  // Asking can be switched off here only for an agent the computer already lets act by itself.
  // A task started outside the app keeps asking whatever the phone says (Hub.setPermissions).
  const mayStopAsking = state.agents.find((a) => a.id === t.agent)?.permissions === "allow" && !t.outside;
  const asked = <div className="card"><Clip s={s} name={"ask" + t.id} text={t.prompt} /></div>;
  return (
    <Sheet title={t.title || "Task"} actions={actions}>
      <div className={"card" + (paused ? " attn" : "")}><div className="row"><Who id={t.agent} /><div className="grow">
        <div className="t">{t.status === "scheduled" ? t.scheduledReason || "Waiting to start" : t.limitHit && !t.canStop ? "Stopped by a usage limit" : paused ? "Paused" : t.phase === "checking" ? "Running the project's check" : t.phase === "remembering" ? "Saving what it learned" : STATUS[t.status] || t.status}</div>
        <div className="m">{join([agentName(t.agent), t.project, t.kind, t.runAt && t.status === "scheduled" ? "starts in " + span(t.runAt - Date.now()) : ""])}</div></div>
        <span className={"dot " + taskTone(t)} /></div>
        {paused ? <div className="m" style={{ marginTop: "8px" }}>Its session is kept. Resume it as it was, or with a message saying what to do differently.</div> : null}</div>
      <DoingNow t={t} />
      {/* Keyed by the request: what one request's box showed (opened, read) is not the next one's. */}
      {t.pendingPermission ? <Approval key={t.pendingPermission.id ?? t.pendingPermission.title} taskId={t.id} p={t.pendingPermission} /> : null}
      {(state.asks ?? []).filter((one) => one.taskId === t.id).map((one) => <AskCard key={one.id} s={s} ask={one} bare />)}
      <WaitList waits={t.waits} agent={null} />
      {t.canResume ? <div className="card attn"><div className="t">{cap(t.agent) + " ran out of quota before it finished"}</div><div className="m">Continue it in the same session. If the limit has not reset yet, it waits and continues by itself.</div></div> : null}
      {t.error ? <div className="card"><div className="t bad">Error</div><div className="m">{t.error}</div></div> : null}
      <LoopCard t={t} />
      <FindingsCard t={t} />
      {t.check ? <div className="card"><div className={"t " + (t.check.status === "passed" ? "okc" : "bad")}>{"Check " + t.check.status}</div><div className="m">{t.check.command}</div>{t.check.output && (t.check.status !== "passed" || s.expanded["passed" + t.id]) ? <Clip s={s} name={"check" + t.id} text={t.check.output} /> : null}
        {t.check.output && t.check.status === "passed" ? <button className="more" onClick={() => flipExpanded("passed" + t.id)}>{s.expanded["passed" + t.id] ? "Hide what it printed" : "Show what it printed"}</button> : null}</div> : null}
      {t.worktree ? <div className={"card" + (waitingCopy ? " attn" : "")}><div className="t">{t.worktree.state === "active" ? "Work waiting in an isolated copy" : "Isolated copy " + t.worktree.state}</div><div className="m">{t.worktree.summary || ""}</div></div> : null}
      {t.committed ? <div className="card"><div className="t okc">{"Committed " + t.committed.sha.slice(0, 8)}</div><div className="m">{join(["on " + t.committed.branch, t.committed.pushed ? "pushed" : "not pushed", t.committed.pullRequest ? "pull request opened" : ""])}</div></div> : null}
      {composeLabel ? <><h2>{composeLabel}</h2><Composer s={s} name={t.id} placeholder={unstarted ? "It reads this together with the task when it starts" : working ? "It stops what it is doing, reads this, and carries on" : paused ? "What to do differently, or leave it empty" : "Send a follow-up to " + agentName(t.agent)} />
        <PicturePick where={t.id} />
        {working || !paused ? <div className="btns">{unstarted ? <button className="b go" onClick={() => send("interrupt", "Added")}>Add</button> : working
          ? <button className="b go" onClick={() => send("interrupt", "Sent. It reads it now")}>Interrupt and send</button>
          : <button className="b go" onClick={() => send("message", "Sent")}>Send</button>}</div> : null}</> : null}
      <OwnSteps t={t} />
      <ReportCard s={s} t={t} />
      <ChangesCard t={t} />
      {pictures.length ? <><h2>{"Pictures (" + pictures.length + ")"}</h2><div className="pics">{pictures.map(([src, caption]) => <PictureTile key={src} src={src} caption={caption} />)}</div></> : null}
      {t.output && !hasText ? <><h2>Answer</h2><div className="card"><Clip s={s} name={"out" + t.id} text={t.output} /></div></> : null}
      {log.length ? <><h2>Conversation</h2>{chat}</> : <><h2>Asked</h2>{asked}</>}
      {t.canCapture ? <><h2>Take a picture</h2>
        <input type="url" placeholder="Page address (found by itself if empty)" value={compose["url" + t.id] || ""} aria-label="Address to photograph" onChange={(event) => setCompose("url" + t.id, event.target.value)} />
        <div className="btns"><button className="b" onClick={() => capture("page")}>The page</button>{state.screen ? <button className="b" onClick={() => capture("screen")}>The screen</button> : null}</div></> : null}
      {controls.length ? <><h2>Control</h2><div className="grid">{controls}</div></> : null}
      <h2>Settings</h2>
      <div className="card">
        {(t.canStop || t.canMessage) && (!asks || mayStopAsking) ? <ToggleRow title="Ask me before it acts" text={asks ? "It waits for your answer before it runs commands or edits files. Turning this off also approves what it is waiting for." : "It runs commands and edits files without asking."} on={asks} flip={() => void post("permissions", { mode: asks ? "allow" : "ask" }, asks ? "It will not ask" : "It will ask you first")} /> : null}
        <Fact label="Model" value={settings} /><Fact label="Used" value={join([tokens(t.usage && t.usage.totalTokens), money(t.usage?.cost)])} /><Fact label="Memory" value={t.usage?.used && t.usage.size ? Math.round((t.usage.used / t.usage.size) * 100) + "% of what it can keep in mind" : ""} />
        <Fact label="Took" value={t.startedAt ? lasted((t.endedAt || Date.now()) - t.startedAt) + (t.endedAt ? "" : " so far") : ""} /><Fact label="Steps" value={t.toolCalls ? String(t.toolCalls) : ""} /><Fact label="Chosen" value={t.routeReason} /><Fact label="Turns" value={t.turns ? String(t.turns) : ""} /><Fact label="Started" value={t.startedAt ? ago(t.startedAt) : ""} />
      </div>
      {t.children && t.children.length ? <><h2>Agents it started</h2>{t.children.map((c) => <div key={c.id} className="card tap" role="button" tabIndex={0} onClick={() => void openTask(c.id)} onKeyDown={pressKey(() => void openTask(c.id))}>
        <div className="row"><Who id={c.agent} /><div className="grow"><div className="t one">{c.title}</div><div className="m one">{(c.review ? "Review · " : "") + (STATUS[c.status] || c.status)}</div></div><span className={"dot " + taskTone(c)} /></div></div>)}</> : null}
      {t.compare && t.compare.length ? <><h2>Racing against</h2>{t.compare.map((c) => <div key={c.id} className="card tap" role="button" tabIndex={0} onClick={() => void openTask(c.id)} onKeyDown={pressKey(() => void openTask(c.id))}>
        <div className="row"><Who id={c.agent} /><div className="grow"><div className="t">{agentName(c.agent)}</div><div className="m">{STATUS[c.status] || c.status}</div></div><span className={"dot " + taskTone(c)} /></div></div>)}
        <div className="btns"><button className="b" onClick={() => openRivals(t)}>Compare side by side</button></div></> : null}
      {log.length ? <><h2>Asked</h2>{asked}</> : null}
    </Sheet>
  );
}

// The Report tab of a finished task (src/report.ts makes the reports): the kind of work, its links
// and screenshots, what changed and why, how to try it, the agent's own words, the diffs, the
// checks and the full activity log. Also shows the report of a session started outside
// Switchyard, which has no task (session-reports.tsx opens those in a dialog).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconButton } from "../../components/basics";
import { Icon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { attempt, closeDialogs, copyText, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, cap, formatAgo, formatTokens } from "../../lib/format";
import { pressKey } from "../../lib/keys";
import { canOpenLink, diffByFile, linesOf, placesByFile, WORK_KIND } from "../../lib/report";
import type { Report as TaskReport } from "../../lib/types";
import { navigate } from "../navigate";
import { openFolder } from "../state";
import { openPicture } from "./pictures";

/** What a report belongs to: a task, or a session started outside Switchyard, which is only an id. */
type ReportOwner = { id: string; endedAt?: number };
/** GET /tasks/:id/report. */
interface ReportData { report: TaskReport | null; summary?: string; canMake?: boolean }
/** GET /tasks/:id/report/file?as=json: a picture as a data address, or a text file's text. */
interface Fragment { dataUrl?: string; text?: string }

/** Reports read from the daemon, per task, so switching tabs does not read them again. */
const reportCache = new Map<string, ReportData>();
/** Pictures and text fragments of reports, by task and name. */
const reportFragments = new Map<string, Promise<Fragment>>();

const reportStateLabel: Record<string, string> = { pending: "Being made", building: "Being made", waiting: "Made when the loop ends", ready: "Ready", partial: "Partly made", failed: "Could not be made" };

function reportFragment(taskId: string, name: string): Promise<Fragment> {
  const key = `${taskId}:${name}`;
  let reading = reportFragments.get(key);
  if (!reading) {
    reading = bridge.get<Fragment>(`/tasks/${taskId}/report/file?name=${encodeURIComponent(name)}&as=json`).catch((err) => {
      reportFragments.delete(key);
      throw err;
    });
    reportFragments.set(key, reading);
  }
  return reading;
}

/** Reads a task's report. Calls `show` with the answer. */
function loadReport(taskId: string, show: (data: ReportData) => void): Promise<ReportData> {
  return bridge.get<ReportData>(`/tasks/${taskId}/report`).then((data) => {
    const before = reportCache.get(taskId);
    // A report made again has new files under the same names.
    if (before?.report?.updatedAt !== data.report?.updatedAt) for (const key of [...reportFragments.keys()]) if (key.startsWith(`${taskId}:`)) reportFragments.delete(key);
    reportCache.set(taskId, data);
    show(data);
    return data;
  });
}

type Shown = { waiting: string } | { data: ReportData } | { error: string };

/**
 * The old reportNodes. It reads the report when it is first shown, and keeps reading it while it
 * is being made. Give it a key made of the task's id, status and end, so a task that ends again
 * gets its new report.
 */
export function Report({ task }: { task: ReportOwner }) {
  const [shown, setShown] = useState<Shown>(() => {
    const cached = reportCache.get(task.id);
    return cached && cached.report?.taskEndedAt === task.endedAt ? { data: cached } : { waiting: "Reading the report…" };
  });
  const follow = useRef<(data: ReportData) => void>(() => {});
  const taskId = task.id;

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (data: ReportData) => {
      if (!mounted) return;
      setShown({ data });
      clearTimeout(timer);
      const making = data.report && ["pending", "building"].includes(data.report.state);
      if (making) timer = setTimeout(() => { if (mounted) void loadReport(taskId, show).catch(() => {}); }, 2000);
    };
    follow.current = show;
    void loadReport(taskId, show).catch((err) => { if (mounted) setShown({ error: `The report could not be read: ${(err as Error)?.message ?? err}` }); });
    return () => { mounted = false; clearTimeout(timer); };
  }, [taskId]);

  const remade = () => {
    // Made again on request: follow it until it is done.
    reportCache.delete(taskId);
    setShown({ waiting: "Making the report…" });
    void loadReport(taskId, follow.current).catch(() => {});
  };

  return (
    <div className="report">
      {"waiting" in shown ? <ReportWaiting text={shown.waiting} />
        : "error" in shown ? <div className="empty padding-30px-10px"><p>{shown.error}</p></div>
        : <ReportBody key={shown.data.report?.updatedAt ?? 0} task={task} data={shown.data} remade={remade} />}
    </div>
  );
}

function ReportWaiting({ text }: { text: string }) {
  return <div className="empty state-loading padding-30px-10px"><span className="spinner" /><p>{text}</p></div>;
}

const minutes = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

const LINK_KIND: Record<NonNullable<TaskReport["links"]>[number]["kind"], string> = { live: "Live", release: "Release", pr: "Pull request", preview: "Preview", other: "Link", commit: "Commit" };

/** Opens a web address in the user's own browser, through the daemon's open_for_user tool, which answers a refusal as text. */
const openLink = (url: string) => attempt(async () => {
  const answer = await bridge.post<{ text?: string; isError?: boolean }>("/tools/call/open_for_user", { args: { target: url, with: "browser" } });
  if (answer?.isError) throw new Error(answer.text ?? "The address could not be opened.");
});

/** A place to show in the diffs below. `n` makes asking twice for the same one count. */
interface Jump { path: string; line: number; n: number }

function ReportBody({ task, data, remade }: { task: ReportOwner; data: ReportData; remade: () => void }) {
  const report = data.report;
  const [jump, setJump] = useState<Jump | null>(null);
  const make = (label: string) => (
    <button className="small" onClick={async () => { if (await attempt(() => bridge.post(`/tasks/${task.id}/report/regenerate`))) remade(); }}><Icon name="refresh" size={14} />{label}</button>
  );
  if (!report) {
    return (
      <div className="empty padding-30px-10px">
        <h2>No report yet</h2>
        <p>{data.canMake ? "A report collects what changed, pictures of the result, the checks and the full activity log in one place." : "A report is made when the task finishes."}</p>
        {data.canMake ? <div className="row">{make("Make a report")}</div> : null}
      </div>
    );
  }
  if (report.state === "pending" || report.state === "building") {
    return <><ReportWaiting text="Making the report…" />{report.headline ? <p className="note report-center">{report.headline}</p> : null}</>;
  }
  const facts = (label: string, value: ReactNode) => (value == null || value === "" ? null : <><dt>{label}</dt><dd className="selectable">{value}</dd></>);
  const failed = report.parts.filter((part) => part.state === "failed");
  const kind = report.work?.kind;
  const project = report.origin?.project.split(/[\\/]/).filter(Boolean).pop();
  return (
    <>
      <div className="report-bar">
        <span className={`status ${report.state === "ready" ? "ok" : report.state === "failed" ? "bad" : "warn"}`}><Icon name={report.state === "ready" ? "checkCircle" : report.state === "failed" ? "xCircle" : "alert"} />{reportStateLabel[report.state] ?? report.state}</span>
        <span className="faint num">{formatAgo(report.updatedAt)}</span>
        <span className="grow" />
        {make("Make again")}
        <IconButton icon="folder" label="Open the report's folder" onClick={() => void openFolder(report.dir)} />
        <IconButton icon="open" label="Save as one HTML file" onClick={async () => {
          const saved = await attempt(() => bridge.post<{ path?: string; folder?: string }>(`/tasks/${task.id}/report/export`));
          if (saved?.path) {
            toast(`Saved: ${saved.path.split(/[\\/]/).pop()}`);
            void openFolder(saved.folder ?? "");
          }
        }} />
      </div>
      {report.state === "waiting" ? <p className="note">The task is in a review loop; the report is made again when the loop ends.</p> : null}
      <div className="report-head">
        {kind ? <span className="report-kind" title={report.work?.why ? `Read as ${WORK_KIND[kind].toLowerCase()}: ${report.work.why}` : undefined}>{WORK_KIND[kind]}</span> : null}
        <div className="report-headline selectable">{report.headline}</div>
      </div>
      {report.origin ? <p className="note report-note">{`${agentName(report.origin.provider)} session${project ? ` in ${project}` : ""}, started outside Switchyard`}</p> : null}
      <ReportLinks report={report} />
      <ReportPictures taskId={task.id} report={report} />
      {report.summary?.text ? <div className="report-summary selectable"><Markdown source={report.summary.text} /></div> : null}
      {report.cause ? <><div className="section-title">Cause</div><p className="selectable report-text">{report.cause}</p></> : null}
      {kind === "bugfix" || kind === "refactor" ? <ReportPlaces report={report} show={(path, line) => setJump((before) => ({ path, line, n: (before?.n ?? 0) + 1 }))} /> : null}
      <ReportDeploy report={report} />
      {report.summary?.tryIt?.length ? <><div className="section-title">What to test</div><ol className="report-try selectable">{report.summary.tryIt.map((step, index) => <li key={index}>{step}</li>)}</ol></> : null}
      {report.open?.length ? <><div className="section-title">Left open</div><ul className="report-open selectable">{report.open.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null}
      <ReportOwnWords report={report} />
      <dl className="props report-facts">
        {facts("Agent", [report.agent, report.model, report.effort ? `${report.effort} effort` : ""].filter(Boolean).join(" · "))}
        {facts("Took", report.durationMs ? minutes(report.durationMs) : null)}
        {facts("Tokens", report.tokens ? formatTokens(report.tokens) : null)}
        {facts("Cost", report.cost ? `$${report.cost.toFixed(2)} (agent's estimate)` : null)}
        {facts("Files", `${report.totals.files} changed · +${report.totals.added} −${report.totals.removed}`)}
        {facts("Check", report.check ? `${cap(report.check.status)}: ${report.check.command}` : null)}
        {facts("Summary by", report.summary?.by)}
      </dl>
      {failed.length ? <div className="report-failed"><Icon name="alert" /><div>{failed.map((part) => <div key={part.name}>{`${part.title}: ${part.note ?? "could not be made."}`}</div>)}</div></div> : null}
      <ReportHelpers report={report} />
      <ReportChanges taskId={task.id} report={report} jump={jump} />
      {report.commits.length ? <><div className="section-title">Commits</div><div className="report-list">{report.commits.map((c) => <div className="row" key={c.sha}><span className="mono faint">{c.sha}</span><span className="truncate selectable">{c.subject}</span></div>)}</div></> : null}
      <ReportChecks taskId={task.id} report={report} />
      <ReportCommands report={report} />
      <ReportLog taskId={task.id} report={report} />
    </>
  );
}

// ---------------- links, places, where it runs ----------------

/** The links the work left, the live ones first: each opens in the browser, and can be copied. */
function ReportLinks({ report }: { report: TaskReport }) {
  if (!report.links?.length) return null;
  return (
    <div className="report-links">
      {report.links.map((link) => {
        const named = Boolean(link.label) && link.label !== link.url;
        const text = named ? link.label : link.url;
        return (
          <div key={link.url} className={`report-link${link.kind === "live" ? " live" : ""}`}>
            <span className="report-link-kind">{LINK_KIND[link.kind] ?? "Link"}</span>
            <div className="report-link-text">
              {canOpenLink(link.url) ? <button className="link truncate" title={`Open ${link.url} in your browser`} onClick={() => void openLink(link.url)}>{text}</button>
                : <span className="truncate selectable" title="Not a secure address, so it is not opened from here. Copy it to open it yourself.">{text}</span>}
              {named ? <span className="faint truncate mono report-link-url selectable">{link.url}</span> : null}
            </div>
            <IconButton icon="copy" label="Copy the address" onClick={() => void copyText(link.url, "Address copied")} />
          </div>
        );
      })}
    </div>
  );
}

/** Where a bug fix or a refactor changed the code: each stretch of lines opens that file's diff at it. */
function ReportPlaces({ report, show }: { report: TaskReport; show: (path: string, line: number) => void }) {
  if (!report.locations?.length) return null;
  return (
    <>
      <div className="section-title">Where it changed</div>
      <div className="report-list">
        {placesByFile(report.locations).map(([path, places]) => (
          <div className="row report-place" key={path}>
            <span className="mono truncate selectable" title={path}>{path}</span>
            <span className="report-place-lines">{places.map((place, index) => <button key={index} className="link mono" title={`Show lines ${linesOf(place)} in the diff`} onClick={() => show(path, place.start)}>{linesOf(place)}</button>)}</span>
          </div>
        ))}
      </div>
    </>
  );
}

/** Where a deploy runs, its version and tags, and how to check that it is live. */
function ReportDeploy({ report }: { report: TaskReport }) {
  const deploy = report.deploy;
  if (!deploy || (!deploy.where?.length && !deploy.tags?.length && !deploy.version && !deploy.check?.length)) return null;
  const facts = (label: string, value: string | undefined) => (value ? <><dt>{label}</dt><dd className="selectable">{value}</dd></> : null);
  return (
    <>
      <div className="section-title">Where it runs</div>
      {deploy.version || deploy.tags?.length || deploy.where?.length ? <dl className="props report-deploy">{facts("Version", deploy.version)}{facts("Tags", deploy.tags?.join(", "))}{facts("Runs on", deploy.where?.join("; "))}</dl> : null}
      {deploy.check?.length ? <><div className="report-subtitle">How to check it is live</div><ol className="report-try selectable">{deploy.check.map((step, index) => <li key={index}>{step}</li>)}</ol></> : null}
    </>
  );
}

/** Longer than this, the agent's own words start folded. */
const LONG_MESSAGE = 1400;

/** The agent's own last message, in full; a long one opens on request. */
function ReportOwnWords({ report }: { report: TaskReport }) {
  const text = report.finalMessage?.trim() ?? "";
  const long = text.length > LONG_MESSAGE;
  const [folded, setFolded] = useState(long);
  if (!text) return null;
  return (
    <>
      <div className="section-title">{`In ${report.agent || "the agent"}'s own words`}</div>
      <div className={`report-own selectable${folded ? " clipped" : ""}`}><Markdown source={text} /></div>
      {long ? <button className="small quiet" aria-expanded={!folded} onClick={() => setFolded(!folded)}>{folded ? "Show all" : "Show less"}</button> : null}
    </>
  );
}

/** The tasks or sub-agents this work handed parts to, each in a line. */
function ReportHelpers({ report }: { report: TaskReport }) {
  if (!report.helpers?.length) return null;
  return (
    <>
      <div className="section-title">{`Helpers (${report.helpers.length})`}</div>
      <div className="report-list">
        {report.helpers.map((helper, index) => {
          const id = helper.id;
          return (
            <div className="report-helper" key={index}>
              <div className="row">
                {id ? <button className="link truncate" onClick={() => { closeDialogs(); navigate(`task:${id}`); }}>{helper.title}</button> : <span className="truncate">{helper.title}</span>}
                <span className="faint">{[helper.agent, helper.status, helper.files ? `${helper.files} ${helper.files === 1 ? "file" : "files"}` : ""].filter(Boolean).join(" · ")}</span>
              </div>
              {helper.headline ? <div className="note selectable">{helper.headline}</div> : null}
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---------------- pictures ----------------

const PICTURE_FROM: Record<string, string> = { before: "before", after: "after", auto: "taken by Switchyard", agent: "attached by the agent", page: "page", screen: "screen", file: "made by the agent" };

function ReportPicture({ taskId, image }: { taskId: string; image: TaskReport["images"][number] }) {
  const [src, setSrc] = useState<string | undefined>(undefined);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    let gone = false;
    reportFragment(taskId, image.name).then((result) => { if (!gone) setSrc(result.dataUrl); }).catch(() => { if (!gone) setBroken(true); });
    return () => { gone = true; };
  }, [taskId, image.name]);
  return (
    <figure>
      {broken ? <div className="note">The picture could not be loaded.</div>
        : <img alt={image.caption} className="shot" role="button" tabIndex={0} title="Click to open full size" src={src} onClick={() => { if (src) openPicture(src, image.caption); }} onKeyDown={pressKey(() => { if (src) openPicture(src, image.caption); })} />}
      <figcaption className="note" title={image.caption}>{image.caption}<span className="faint">{` · ${PICTURE_FROM[image.source] ?? image.source}`}</span></figcaption>
    </figure>
  );
}

function ReportPictures({ taskId, report }: { taskId: string; report: TaskReport }) {
  const shots = report.shots;
  // Without pictures, the report says why there are none.
  if (!report.images.length) return shots?.note ? <p className="note report-shots-note"><Icon name="camera" size={14} />{shots.note}</p> : null;
  return (
    <>
      <div className="section-title">{`Screenshots (${report.images.length})`}</div>
      <div className="report-gallery">{report.images.map((image) => <ReportPicture key={image.name} taskId={taskId} image={image} />)}</div>
      {shots?.state === "taken" && shots.note ? <p className="note report-note">{shots.note}</p> : null}
    </>
  );
}

// ---------------- changes ----------------

/** The diff of one file, from the report's changes.diff, drawn the way the Changes tab draws diffs. */
function ReportFileDiff({ lines }: { lines: string[] }) {
  const rows = useMemo(() => {
    const out: ReactNode[] = [];
    let oldNo = 0, newNo = 0, inHunk = false;
    lines.slice(0, 4000).forEach((line, index) => {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldNo = Number(hunk[1]);
        newNo = Number(hunk[2]);
        inHunk = true;
        return void out.push(<div key={index} className="diff-gap">{line}</div>);
      }
      // The file's header (names, modes) comes before its first hunk and is not part of the change.
      if (!inHunk) return;
      const type = line[0];
      if (type !== " " && type !== "+" && type !== "-") return;
      out.push(<div key={index} data-line={type === "-" ? undefined : newNo} className={`diff-line ${type === "+" ? "add" : type === "-" ? "del" : ""}`}><span className="no">{type === "+" ? "" : oldNo++}</span><span className="no">{type === "-" ? "" : newNo++}</span><span className="code">{line}</span></div>);
    });
    if (lines.length > 4000) out.push(<div key="more" className="diff-gap">{`${lines.length - 4000} more lines in the report's folder`}</div>);
    if (!out.length) out.push(<div key="none" className="diff-gap">No line changes to show.</div>);
    return out;
  }, [lines]);
  return <div className="diff selectable">{rows}</div>;
}

/** The report's changes.diff, cut into one piece per file: being read, read, or not readable. */
type Sections = "reading" | "failed" | Map<string, string[]>;

function ReportFile({ file, sections, startOpen, jump }: { file: TaskReport["files"][number]; sections: Sections; startOpen: boolean; jump: Jump | null }) {
  const [open, setOpen] = useState(startOpen);
  const body = useRef<HTMLDivElement>(null);
  const shown = useRef(0);
  // One of the places changed was chosen: the file opens, and once its diff is drawn that line is
  // scrolled to and marked for a moment. Each choice is carried out once.
  useEffect(() => {
    if (!jump || shown.current === jump.n || sections === "reading") return;
    if (!open) return setOpen(true);
    shown.current = jump.n;
    const row = [...(body.current?.querySelectorAll<HTMLElement>("[data-line]") ?? [])].find((node) => Number(node.dataset.line) >= jump.line);
    (row ?? body.current)?.scrollIntoView({ block: "center", behavior: "smooth" });
    if (!row) return;
    // Marked on the element itself: drawing thousands of lines again for one outline would be felt.
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1600);
  }, [jump, open, sections]);
  const toggle = () => setOpen((value) => !value);
  const lines = typeof sections === "string" ? undefined : sections.get(file.path);
  return (
    <div className="change">
      <div className="change-head" role="button" tabIndex={0} title={file.path} onClick={toggle} onKeyDown={pressKey(toggle)}>
        <span><Icon name={open ? "chevronDown" : "chevronRight"} size={14} /></span><span className="truncate">{file.path}</span>
        <span className="counts num">
          {file.change !== "modified" ? <span className="faint">{file.change === "added" ? "new file" : file.change}</span> : null}
          {file.added ? <span className="add">{`+${file.added}`}</span> : null}{file.removed ? <span className="del">{`−${file.removed}`}</span> : null}
        </span>
      </div>
      <div hidden={!open} ref={body}>
        {!open ? null : sections === "reading" ? <div className="diff-gap">Reading…</div>
          : sections === "failed" ? <div className="diff-gap">The diff could not be read.</div>
          : lines ? <ReportFileDiff lines={lines} /> : <div className="diff-gap">Its diff is not in the report.</div>}
      </div>
    </div>
  );
}

function ReportChanges({ taskId, report, jump }: { taskId: string; report: TaskReport; jump: Jump | null }) {
  const hasDiff = report.parts.some((part) => part.name === "changes" && part.files.some((file) => file.name === "changes.diff"));
  const [sections, setSections] = useState<Sections>(hasDiff ? "reading" : () => new Map());
  useEffect(() => {
    if (!hasDiff) return;
    let gone = false;
    reportFragment(taskId, "changes.diff").then((result) => { if (!gone) setSections(diffByFile(result.text ?? "")); }).catch(() => { if (!gone) setSections("failed"); });
    return () => { gone = true; };
  }, [taskId, hasDiff]);
  if (!report.files.length) return null;
  return (
    <>
      <div className="section-title">{`Files changed (${report.files.length})`}</div>
      {report.files.map((file, index) => <ReportFile key={file.path} file={file} sections={sections} startOpen={index === 0 && report.files.length <= 3} jump={jump?.path === file.path ? jump : null} />)}
    </>
  );
}

// ---------------- checks and the log ----------------

const tone = (outcome: string) => (outcome === "passed" ? "ok" : outcome === "failed" ? "bad" : "idle");
const mark = (outcome: string) => <Icon name={outcome === "passed" ? "checkCircle" : outcome === "failed" ? "xCircle" : "clock"} />;

function ReportChecks({ taskId, report }: { taskId: string; report: TaskReport }) {
  const [output, setOutput] = useState<string | null>(null);
  if (!report.check && !report.tests.length) return null;
  return (
    <>
      <div className="section-title">Checks and tests</div>
      <div className="report-list">
        {report.check ? (
          <div className="row"><span className={`status ${tone(report.check.status)}`}>{mark(report.check.status)}</span><span className="grow truncate selectable">{`Project check: ${report.check.command}`}</span>
            <button className="small quiet" onClick={() => {
              if (output != null) return setOutput(null);
              reportFragment(taskId, "check.txt").then((result) => setOutput(result.text ?? "")).catch(() => toast("The check's output could not be read.", "error"));
            }}>Output</button>
          </div>
        ) : null}
        <div>{output != null ? <pre className="output selectable">{output}</pre> : null}</div>
        {report.tests.map((test, index) => (
          <div className="row" key={index}><span className={`status ${tone(test.outcome)}`}>{mark(test.outcome)}</span><span className="grow truncate mono selectable" title={test.command}>{test.command}</span>
            <span className="faint">{test.outcome === "unknown" ? "ran" : test.outcome}</span></div>
        ))}
      </div>
    </>
  );
}

/** One command that deployed, released, pushed or served something, with what it printed on request. */
function CommandLine({ command }: { command: NonNullable<TaskReport["commands"]>[number] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="row"><span className={`status ${tone(command.outcome)}`}>{mark(command.outcome)}</span><span className="grow truncate mono selectable" title={command.command}>{command.command}</span>
        {command.output ? <button className="small quiet" aria-expanded={open} onClick={() => setOpen(!open)}>Output</button> : null}</div>
      {open ? <pre className="output selectable">{command.output}</pre> : null}
    </>
  );
}

function ReportCommands({ report }: { report: TaskReport }) {
  if (!report.commands?.length) return null;
  return <><div className="section-title">Commands that shipped or served</div><div className="report-list">{report.commands.map((command, index) => <CommandLine key={index} command={command} />)}</div></>;
}

function ReportLog({ taskId, report }: { taskId: string; report: TaskReport }) {
  const [log, setLog] = useState<"closed" | "reading" | "failed" | { text: string }>("closed");
  const part = report.parts.find((p) => p.name === "log");
  if (!part?.files.length) return null;
  const toggle = () => {
    if (log !== "closed") return setLog("closed");
    setLog("reading");
    reportFragment(taskId, "log.md").then((result) => setLog({ text: result.text ?? "" })).catch(() => setLog("failed"));
  };
  const size = part.files.reduce((n, f) => n + f.size, 0);
  const read = typeof log === "object";
  return (
    <>
      <div className="section-title">Activity log</div>
      <p className="note report-note">{`Every message and tool call, with what each was given, what it gave back and how long it took · ${Math.max(1, Math.round(size / 1024))} KB`}</p>
      <button className="small" onClick={toggle}><Icon name={read ? "chevronDown" : "chevronRight"} size={14} />{read ? "Hide the activity log" : "Show the activity log"}</button>
      <div>{log === "reading" ? <div className="note">Reading…</div> : log === "failed" ? <div className="note">The log could not be read.</div> : read ? <pre className="output selectable report-log">{log.text}</pre> : null}</div>
    </>
  );
}

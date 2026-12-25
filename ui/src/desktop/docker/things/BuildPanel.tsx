// Everything about one build: why it failed when it did, its steps with what each took and which
// came from the cache, how it was asked for, and its log. One that is running fills in as it goes.
import { useMemo, useState } from "react";
import { IconButton, Tabs } from "../../../components/basics";
import { Icon } from "../../../components/icons";
import { copyText, openMenu } from "../../../components/overlay";
import { formatDuration } from "../../../lib/format";
import { useNow } from "../../../lib/store";
import { send } from "../actions";
import { closeRow, setTab, useDocker, type BuildDetail } from "../data";
import { JsonTree } from "../detail/JsonTree";
import { JobBar } from "../Jobs";
import { Copy, Facts, Inspector, PanelHead, Section } from "../parts";
import { Age, moment, TextView, useAnswer, Waiting } from "./common";
import { stepName, stepsOf, useJobLog, type BuildEntry, type Step } from "./builds";
import { BuildGlyph, buildMenu, STATUS_WORDS } from "./build-parts";
import { newBuild } from "./NewBuild";

type Part = "overview" | "log" | "raw";
const isPath = (text: string): boolean => /^(?:[a-z]:[\\/]|\/|\\\\)/i.test(text);

const STATES: Record<Step["state"], [icon: "checkCircle" | "xCircle" | "slashCircle" | "bolt" | null, word: string]> = { running: [null, "Under way"], done: ["checkCircle", "Done"], cached: ["bolt", "From the cache"], error: ["xCircle", "Failed"], canceled: ["slashCircle", "Stopped"] };
function StepRow({ step, most, over }: { step: Step; most: number; /** The build has ended: a step that never said so has not either. */ over: boolean }) {
  const [open, setOpen] = useState(step.state === "error");
  const { place, text } = stepName(step.name);
  const state = step.state === "running" && over ? "canceled" : step.state;
  const [icon, word] = STATES[state];
  return (
    <li className={`dk-step ${state} ${open ? "open" : ""}`}>
      <button className="quiet" disabled={!step.lines.length} aria-expanded={step.lines.length ? open : undefined} title={`${word}\n${step.name}`} onClick={() => setOpen(!open)}>
        <span className="glyph">{icon ? <Icon name={icon} size={14} /> : <span className="spinner" />}</span>
        <span className="line truncate">{text}{place ? <span className="faint">{place}</span> : null}</span>
        <span className="num size">{state === "cached" ? "Cached" : step.ms === null ? "" : step.ms < 10_000 ? `${(step.ms / 1000).toFixed(1)}s` : formatDuration(step.ms)}</span>
        <span className="dk-fill" aria-hidden="true"><i style={{ width: `${step.ms && state !== "cached" ? Math.max(3, (step.ms / most) * 100) : 0}%` }} /></span>
      </button>
      {open && step.lines.length ? <pre className="selectable">{step.lines.slice(-200).join("\n")}</pre> : null}
    </li>
  );
}

const Elapsed = ({ since }: { since: number }) => <span className="num">{formatDuration(useNow() - since)}</span>;

export function BuildPanel({ entry }: { entry: BuildEntry }) {
  const wanted = useDocker((state) => state.tab.build) as Part | undefined;
  const live = entry.status === "running";
  const followed = useJobLog(entry.job?.id);
  // Without a job of ours (docker build in a terminal), the record is read again while it grows.
  const answer = useAnswer<BuildDetail>(entry.build ? `/docker/builds/detail?ref=${encodeURIComponent(entry.build.ref)}` : null, { stamp: entry.status, every: live && !entry.job ? 2000 : 0 });
  const { data } = answer;
  const log = (live ? followed || data?.log : data?.log || followed) ?? "";
  const error = data?.error || (entry.job?.state === "failed" ? entry.job.error : "");
  const steps = useMemo(() => stepsOf(log), [log]);
  const most = Math.max(1, ...steps.map((step) => step.ms ?? 0));
  const close = () => closeRow("builds");
  const parts: { id: Part; label: string }[] = [{ id: "overview", label: "Overview" }, { id: "log", label: "Log" }, ...(data ? [{ id: "raw" as const, label: "Raw" }] : [])];
  const tab = parts.some((part) => part.id === wanted) ? wanted! : "overview";
  return (
    <Inspector label={`Build of ${entry.name}`} close={close}>
      <PanelHead glyph={<BuildGlyph status={entry.status} />} title={entry.name} close={close}
        sub={<><span className={entry.status === "error" ? "bad-text" : ""}>{STATUS_WORDS[entry.status]}</span><span className="num">{live ? <Elapsed since={entry.createdAt} /> : entry.duration === null ? "" : formatDuration(entry.duration)}</span><Age at={entry.createdAt} /></>}
        actions={<>{live && entry.job ? <button className="small dk-panel-act" onClick={() => void send("/jobs/cancel", { id: entry.job!.id })}><Icon name="stop" size={14} />Stop</button> : null}<IconButton icon="more" label="More" onClick={(event) => openMenu(event.currentTarget, buildMenu(entry))} /></>} />
      {live && entry.job ? <JobBar job={entry.job} /> : null}
      <Tabs variant="navigation" label="About this build" items={parts} value={tab} onChange={(id) => setTab("build", id)} />
      {tab === "log" ? <div className="dk-panel-body">{log ? <TextView text={log} what="Log copied" end={live} /> : answer.busy || live ? <div className="dk-pad"><Waiting of={answer} lines={9} /></div> : <p className="quiet-words">There is no log of it.</p>}</div>
        : tab === "raw" ? <div className="dk-panel-body"><JsonTree value={data!.raw} name="build" /></div> : (
          <div className="dk-panel-body padded dk-lined">
            {error ? <div className="dk-failure" role="alert"><header><Icon name="alert" /><strong className="grow">Why it failed</strong><button className="quiet small" onClick={() => void copyText(error, "Error copied")}><Icon name="copy" size={14} />Copy</button></header><pre className="selectable">{error}</pre></div> : null}
            {steps.length ? <Section title="Steps" count={steps.length}><ol className="dk-steps">{steps.map((step) => <StepRow key={step.id} step={step} most={most} over={!live} />)}</ol></Section> : live ? <p className="faint">Its first step has not begun.</p> : null}
            {data ? (
              <Section title="How it was asked for" action={isPath(data.context) ? <button className="small" onClick={() => newBuild({ folder: data.context, dockerfile: data.dockerfile === "Dockerfile" ? "" : data.dockerfile, tag: /^[\w./:-]+$/.test(entry.name) && !/dockerfile$/i.test(entry.name) ? entry.name : "" })}><Icon name="hammer" size={14} />Build again</button> : null}>
                <Facts rows={[["Folder", data.context ? <Copy text={data.context} what="Path copied" /> : ""], ["Dockerfile", data.dockerfile], ["For", data.platforms.join(", ")], ["Began", moment(entry.createdAt)], ["From the cache", entry.steps ? `${entry.cached} of ${entry.steps} steps` : ""], ["Id", <Copy text={data.ref} what="Id copied" />]]} />
              </Section>
            ) : entry.build ? <Waiting of={answer} /> : null}
          </div>
        )}
    </Inspector>
  );
}
